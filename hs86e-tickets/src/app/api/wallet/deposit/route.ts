import { NextResponse } from "next/server";
import { z } from "zod";
import axios from "axios";
import { appUrl, getEnv, walletEnabled, walletFrozen } from "@/lib/env";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { rateLimit, clientIp } from "@/lib/rate-limit";
import { MAX_DEPOSIT_MINOR, MIN_DEPOSIT_MINOR } from "@/lib/wallet/money";
import { mintWalletRef } from "@/lib/wallet/idempotency";
import {
  createDepositIntent,
  createTwoFaChallenge,
  depositNeeds2fa,
  getKycState,
  setDepositPayer,
  storeTwoFaCode,
  verifyTwoFaCode,
} from "@/lib/wallet/store";
import { generateOtp, hashOtp } from "@/lib/wallet/otp";
import { sendTermiiSms } from "@/lib/wallet/termii";
import { smsSendAllowed, recordSmsSend } from "@/lib/wallet/store";

export const dynamic = "force-dynamic";

/**
 * POST /api/wallet/deposit
 *
 * Two-step 2FA flow before a Flutterwave intent exists:
 *
 *   Step 1 (no challengeId/code)
 *     -> decide 2FA (DB policy: floor + rolling 24h cap)
 *     -> if required: create a challenge bound to the exact amount, store the
 *        hash, deliver via the user's active channel (sms | email | totp)
 *     -> 200 { ok:true, step:"2fa", challengeId, channel, expiresAt }
 *     -> 200 { ok:true, step:"no_2fa", ref, url }   (small-deposit exemption)
 *
 *   Step 2 (challengeId + code)
 *     -> verify the code against the amount-bound challenge
 *     -> create the intent + Flutterwave link
 *     -> 200 { ok:true, step:"no_2fa"|"2fa", ref, url, expiresAt }
 *
 * Guards:
 *   - The exemption uses the DB policy (SMALL_DEPOSIT_MINOR / rolling cap),
 *     not a client-supplied flag.
 *   - The challenge is bound to the exact amount, so a code from a ₦100 top-up
 *     cannot pay a ₦100,000 top-up.
 *   - Fail-closed: if the policy cannot be read, 2FA is required.
 *   - Unknown channels fall back to email; the account panel is the source of
 *     the user's choice.
 */

const BodySchema = z
  .object({
    amountMinor: z.number().int().min(MIN_DEPOSIT_MINOR).max(MAX_DEPOSIT_MINOR),
    challengeId: z.string().uuid().optional(),
    code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code").optional(),
  })
  .refine((v) => Boolean(v.challengeId) === Boolean(v.code), {
    message: "A challenge and its code are required together",
  });

type Channel = "sms" | "email" | "totp";

export async function POST(request: Request) {
  const auth = await requireAccountSession();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!walletEnabled()) return NextResponse.json({ error: "Wallet is not enabled yet" }, { status: 403 });
  if (walletFrozen()) return NextResponse.json({ error: "Wallet is frozen for maintenance" }, { status: 423 });

  const id = sessionUserId(auth.session);
  if (!id) return NextResponse.json({ error: "Invalid account session" }, { status: 401 });

  const limited = rateLimit(`wallet:deposit:${id}`, 10, 60 * 60 * 1000);
  if (!limited.ok) {
    const retryAfter = Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 1000));
    return NextResponse.json({ error: "Too many deposit attempts. Try again later." }, { status: 429, headers: { "Retry-After": String(retryAfter) } });
  }

  const parsed = BodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Amount must be between ₦100 and ₦5,000,000", issues: parsed.error.issues.map((i) => i.message) }, { status: 400 });
  }
  const body = parsed.data;

  const kyc = await getKycState(id);
  if (!kyc) return NextResponse.json({ error: "Wallet is not ready. Please try again." }, { status: 409 });

  // ---- Step 2: verify the challenge, then create the intent. ----
  if (body.challengeId && body.code) {
    const verified = await verifyDepositChallenge(id, body.challengeId, body.code, body.amountMinor);
    if (!verified.ok) {
      return NextResponse.json({ error: verified.error, challengeId: body.challengeId }, { status: 401 });
    }
    return startDepositIntent(id, auth.session.user, body.amountMinor, (verified.channel ?? "email") as Channel);
  }

  // ---- Step 1: decide whether 2FA is needed. ----
  const decision = await depositNeeds2fa(id, body.amountMinor);
  if (!decision.ok) {
    // Fail closed. Never create an intent without the check.
    return NextResponse.json(
      { error: "could_not_check_2fa", detail: decision.error },
      { status: 503 },
    );
  }

  if (!decision.required) {
    // Small-deposit exemption: no code, straight to the payment link.
    return startDepositIntent(id, auth.session.user, body.amountMinor, "none");
  }

  const ip = clientIp(request);
  const channel = await pickChannel(id, kyc);
  const created = await createTwoFaChallenge(id, "deposit_2fa", channel, body.amountMinor, ip);
  if (!created.ok) {
    const status = created.error === "resend_cooldown" ? 429 : 400;
    return NextResponse.json(
      { error: created.error ?? "could_not_create_challenge" },
      { status, headers: created.error === "resend_cooldown" ? { "Retry-After": "60" } : undefined },
    );
  }

  const sent = await deliverDepositCode(created, id, auth.session.user, channel);
  if (!sent.ok) {
    return NextResponse.json(
      { error: "could_not_send_2fa", challengeId: created.challengeId, channel },
      { status: 502 },
    );
  }

  return NextResponse.json({
    ok: true,
    step: "2fa",
    challengeId: created.challengeId,
    channel,
    expiresAt: created.expiresAt,
  });
}

// ---------------------------------------------------------------------------

type AuthUser = { email: string; name: string };

async function pickChannel(userId: number, kyc: Awaited<ReturnType<typeof getKycState>>): Promise<Channel> {
  // The account panel's method picker sets two_fa_method. If it says sms but
  // the phone is unverified, fall back to email rather than sending to a
  // number the customer has not proven.
  if (kyc?.twoFaMethod === "sms" && kyc.phoneE164) return "sms";
  if (kyc?.twoFaMethod === "totp" && kyc.hasTotpSecret) return "totp";
  return "email";
}

async function deliverDepositCode(
  challenge: { challengeId: string; expiresAt: string },
  userId: number,
  user: AuthUser,
  channel: Channel,
): Promise<{ ok: boolean; error?: string }> {
  const code = generateOtp();
  const stored = await storeTwoFaCode(challenge.challengeId, hashOtp(code));
  if (!stored.ok) return { ok: false, error: stored.error ?? "store_failed" };

  if (channel === "sms") {
    // SMS deposits need a verified phone; without one the route should have
    // chosen email, so this is a defensive guard.
    const state = await getKycState(userId);
    if (!state?.phoneE164) {
      return { ok: false, error: "no_verified_phone" };
    }
    const allowed = await smsSendAllowed(userId, state.phoneE164, "deposit_2fa");
    if (!allowed.ok) {
      return { ok: false, error: allowed.error ?? "sms_rate_limit" };
    }
    const sent = await sendTermiiSms({
      to: state.phoneE164.slice(1),
      message: `HS86E deposit code: ${code}. It expires in 5 minutes. Do not share it.`,
    });
    if (!sent.ok) {
      console.error(JSON.stringify({ ns: "deposit-2fa", outcome: "send_failed", error: sent.error }));
      return { ok: false, error: sent.error };
    }
    await recordSmsSend(userId, state.phoneE164, "deposit_2fa").catch((err) => {
      console.error("[hs86e] could not record deposit SMS:", err instanceof Error ? err.message : err);
    });
    return { ok: true };
  }

  try {
    await sendEmailCode(user.email, code);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "send_failed" };
  }
  return { ok: true };
}

async function sendEmailCode(to: string, code: string): Promise<void> {
  const { sendEmail } = await import("@/lib/email/mailer");
  const result = await sendEmail({
    to,
    subject: "HS86E deposit code",
    text:
      `Your HS86E deposit code is ${code}. It expires in 5 minutes and can be used once. ` +
      `If you did not request this, ignore this email — no deposit was started.`,
    html:
      `<p>Your HS86E deposit code is <strong style="font-size:20px;letter-spacing:2px">${code}</strong>.</p>` +
      `<p>It expires in 5 minutes and can be used once. If you did not request this, ignore this email — no deposit was started.</p>`,
  });
  if (!result.ok) throw new Error(result.code);
}

/**
 * Verify a deposit challenge. The challenge is bound to the amount the customer
 * first requested; a code from a different amount is rejected.
 */
async function verifyDepositChallenge(
  userId: number,
  challengeId: string,
  code: string,
  amountMinor: number,
): Promise<{ ok: boolean; error?: string; channel?: string }> {
  const verified = await verifyTwoFaCode(challengeId, code);
  if (!verified.ok) return { ok: false, error: verified.error ?? "invalid_code" };
  if (verified.action !== "deposit_2fa") return { ok: false, error: "wrong_challenge" };
  if (verified.amountMinor !== amountMinor) return { ok: false, error: "amount_mismatch" };
  return { ok: true, channel: verified.channel };
}

/**
 * Create the intent and the Flutterwave link. Called on both the exempt and
 * the verified path so the money-moving code has one entry point.
 */
async function startDepositIntent(
  userId: number,
  user: AuthUser,
  amountMinor: number,
  channel: Channel | "none",
) {
  const ref = mintWalletRef("WLT-DEPOSIT");
  try {
    const intent = await createDepositIntent(userId, amountMinor, ref);
    if (!intent.ok) {
      return NextResponse.json({ error: intent.error ?? "Could not create deposit intent" }, { status: 409 });
    }

    // The settlement webhook has no session, so the receipt address is stored
    // with the intent now. Best-effort: never blocks the top-up.
    await setDepositPayer(ref, { email: user.email, name: user.name }).catch((err) => {
      console.warn("[hs86e] could not store deposit payer contact:", err instanceof Error ? err.message : err);
    });

    const secret = getEnv().FLW_SECRET_KEY;
    if (!secret) {
      return NextResponse.json({ error: "Deposit provider is not configured" }, { status: 503 });
    }
    const { data } = await axios.post(
      "https://api.flutterwave.com/v3/payments",
      {
        tx_ref: ref,
        amount: amountMinor / 100,
        currency: "NGN",
        redirect_url: `${appUrl()}/wallet?wallet=deposit&ref=${encodeURIComponent(ref)}`,
        customer: { email: user.email, name: user.name },
        customizations: {
          title: "HS86E Wallet Top-up",
          description: "Add money to your HS86E Wallet",
          logo: `${appUrl()}/logohs86e.jpg`,
        },
        meta: { wallet: true, intent_id: intent.intentId, user_id: userId },
      },
      { headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, timeout: 18_000 },
    );

    const link = data?.data?.link as string | undefined;
    if (!link) throw new Error("Flutterwave did not return a payment link");
    return NextResponse.json(
      { ok: true, step: "no_2fa", ref, url: link, expiresAt: intent.expiresAt, channel: channel === "none" ? "email" : channel },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.error("[hs86e] wallet deposit intent failed:", err);
    return NextResponse.json({ error: "Could not start deposit. Please try again." }, { status: 502 });
  }
}
