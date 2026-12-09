import { NextResponse } from "next/server";
import { z } from "zod";
import { walletEnabled, walletFrozen, twoFaEnabled } from "@/lib/env";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { rateLimit, clientIp } from "@/lib/rate-limit";
import { MIN_WITHDRAWAL_MINOR, withdrawalFeeMinor } from "@/lib/wallet/money";
import { mintWalletRef } from "@/lib/wallet/idempotency";
import {
  createTwoFaChallenge,
  getKycState,
  reserveWithdrawal,
  smsSendAllowed,
  recordSmsSend,
  storeTwoFaCode,
  verifyTwoFaCode,
} from "@/lib/wallet/store";
import { generateOtp, hashOtp } from "@/lib/wallet/otp";
import { sendTermiiSms } from "@/lib/wallet/termii";

export const dynamic = "force-dynamic";

/**
 * Manual-approval withdrawal queue. Reserves funds immediately (double-entry
 * hold); ops reviews and pays externally (Flutterwave transfer in the
 * dashboard) then marks the request paid/reversed via an ops-only path.
 *
 * Money-flow guards (all server-side):
 *  1. KYC gate — `hs86e_reserve_withdrawal` receives `p_require_kyc = true`
 *     and enforces `kyc_status = 'verified'` inside the same transaction that
 *     holds the funds, so a route that forgets the check cannot bypass it.
 *  2. Action-level 2FA — every withdrawal requires a fresh challenge bound to
 *     the exact amount. Email OTP is the default channel and needs no prior
 *     TOTP enrolment, so a KYC-verified user can withdraw on their very first
 *     withdrawal. Termii SMS and TOTP reuse the same challenge/verify pair.
 *  3. Per-user attempt cap (in-memory, per instance) on top of the durable
 *     SQL caps on challenge creation.
 *
 * Two-step protocol (one endpoint, no client-held tokens):
 *   POST /api/wallet/withdraw { amountMinor, bankCode, bankName,
 *                              accountNumber, accountName }
 *     -> 200 { ok:true, step:"2fa", challengeId, channel, expiresAt }
 *     -> 403 { error:"kyc_required" | "kyc_rejected" }
 *     -> 409 { error:"kyc_pending" }
 *
 *   POST /api/wallet/withdraw { ...same body, challengeId, code }
 *     -> 200 { ok:true, step:"reserved", ref, netMinor, feeMinor }
 *     -> 401 on a bad/expired/used code (challenge burned on success)
 */
const BodySchema = z
  .object({
    amountMinor: z.number().int().min(MIN_WITHDRAWAL_MINOR),
    bankCode: z.string().min(1).max(10),
    bankName: z.string().min(1).max(80),
    accountNumber: z.string().regex(/^\d{10}$/, "NUBAN must be 10 digits"),
    accountName: z.string().min(1).max(120),
    // Both are present together only on the second (verify + reserve) step.
    challengeId: z.string().uuid().optional(),
    code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code").optional(),
  })
  .refine((v) => Boolean(v.challengeId) === Boolean(v.code), {
    message: "A challenge and its code are required together",
  });

export async function POST(request: Request) {
  const auth = await requireAccountSession();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!walletEnabled()) return NextResponse.json({ error: "Wallet is not enabled yet" }, { status: 403 });
  if (walletFrozen()) return NextResponse.json({ error: "Wallet is frozen for maintenance" }, { status: 423 });

  const userId = sessionUserId(auth.session);
  if (!userId) return NextResponse.json({ error: "Invalid account session" }, { status: 401 });

  const parsed = BodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid withdrawal request", issues: parsed.error.issues.map((i) => i.message) },
      { status: 400 },
    );
  }
  const body = parsed.data;

  const require2fa = twoFaEnabled();

  // ---- KYC gate: evaluated before any money is reserved. ----
  const kyc = await getKycState(userId);
  if (!kyc) {
    return NextResponse.json({ error: "Wallet is not ready. Please try again." }, { status: 409 });
  }
  if (kyc.kycStatus === "rejected") {
    return NextResponse.json({ error: "kyc_rejected", kycStatus: kyc.kycStatus }, { status: 403 });
  }
  if (kyc.kycStatus === "pending") {
    return NextResponse.json({ error: "kyc_pending", kycStatus: kyc.kycStatus }, { status: 409 });
  }
  if (kyc.kycStatus !== "verified") {
    return NextResponse.json({ error: "kyc_required", kycStatus: kyc.kycStatus }, { status: 403 });
  }

  if (require2fa) {
    const limited = rateLimit(`wallet:2fa:${userId}`, 8, 15 * 60 * 1000);
    if (!limited.ok) {
      return NextResponse.json(
        { error: "Too many 2FA attempts. Try again later." },
        { status: 429, headers: { "Retry-After": "900" } },
      );
    }
  }

  // ---- Step 2: verify the challenge, then reserve in the same call. ----
  if (body.challengeId && body.code) {
    const verified = await verifyChallenge(userId, body.challengeId, body.code, body.amountMinor);
    if (!verified.ok) {
      return NextResponse.json(
        { error: verified.error, challengeId: body.challengeId },
        { status: 401 },
      );
    }
    return finalizeWithdrawal(userId, body);
  }

  // ---- Step 1: KYC verified, so issue a fresh 2FA challenge. ----
  if (!require2fa) {
    // 2FA is off in this deployment. KYC alone gates the withdrawal; the RPC
    // still receives requireKyc so the gate cannot be dropped later.
    const ref = mintWalletRef("WLT-WD");
    const reserved = await reserveWithdrawal({
      userId,
      amountMinor: body.amountMinor,
      feeMinor: withdrawalFeeMinor(body.amountMinor),
      bankCode: body.bankCode,
      bankName: body.bankName,
      accountNumber: body.accountNumber,
      accountName: body.accountName,
      ref,
      requireKyc: true,
    });
    return mapReservation(reserved, ref);
  }

  const ip = clientIp(request);
  // Honour the user's active method, falling back to email when the chosen
  // channel is not usable (no verified phone for SMS, no secret for TOTP).
  const channel = await resolveChannel(kyc);
  const created = await createTwoFaChallenge(userId, "withdraw_2fa", channel, body.amountMinor, ip);
  if (!created.ok) {
    const status = created.error === "resend_cooldown" ? 429 : 400;
    return NextResponse.json(
      { error: created.error ?? "could_not_create_challenge" },
      { status, headers: created.error === "resend_cooldown" ? { "Retry-After": "60" } : undefined },
    );
  }

  const sent = await sendChallengeCode(created, auth.session.user, kyc, channel, userId);
  if (!sent.ok) {
    console.error("[hs86e] 2FA challenge delivery failed:", sent.error);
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

async function verifyChallenge(
  userId: number,
  challengeId: string,
  code: string,
  amountMinor: number,
): Promise<{ ok: boolean; error?: string }> {
  const res = await verifyTwoFaCode(challengeId, code);
  if (!res.ok) return { ok: false, error: res.error ?? "invalid_code" };
  if (res.action !== "withdraw_2fa") return { ok: false, error: "wrong_challenge" };
  // The challenge is bound to the amount the customer first requested. A code
  // lifted from a smaller withdrawal cannot be used for a larger one.
  if (res.amountMinor !== amountMinor) return { ok: false, error: "amount_mismatch" };
  return { ok: true };
}

/**
 * The channel the user is actually set up to use. Email is the fallback:
 * it needs no enrolment. SMS needs a verified phone; TOTP needs an enrolled
 * secret. If the stored method is not usable, we fall back rather than fail
 * the whole withdrawal.
 */
async function resolveChannel(
  kyc: Awaited<ReturnType<typeof getKycState>>,
): Promise<"sms" | "email" | "totp"> {
  if (kyc?.twoFaMethod === "sms" && kyc.phoneE164) return "sms";
  if (kyc?.twoFaMethod === "totp" && kyc.hasTotpSecret) return "totp";
  return "email";
}

/** Creates a challenge, stores its hash, and delivers the plaintext code. */
async function sendChallengeCode(
  challenge: { challengeId: string; expiresAt: string },
  user: { email: string },
  kyc: Awaited<ReturnType<typeof getKycState>>,
  channel: "sms" | "email" | "totp",
  userId: number,
): Promise<{ ok: boolean; error?: string }> {
  const code = generateOtp();
  const stored = await storeTwoFaCode(challenge.challengeId, hashOtp(code));
  if (!stored.ok) return { ok: false, error: stored.error ?? "store_failed" };

  if (channel === "sms") {
    const phone = kyc?.phoneE164;
    if (!phone) return { ok: false, error: "no_verified_phone" };

    // Per-number rate limit before Termii (3 per 10 min, 20 per day).
    const allowed = await smsSendAllowed(userId, phone, "withdraw_2fa");
    if (!allowed.ok) {
      return { ok: false, error: allowed.error ?? "sms_rate_limit" };
    }

    const sent = await sendTermiiSms({
      to: phone.slice(1), // Termii wants international format without "+"
      message: `HS86E withdrawal code: ${code}. It expires in 5 minutes. Do not share it.`,
    });
    if (!sent.ok) {
      console.error(JSON.stringify({ ns: "withdraw-2fa", outcome: "send_failed", error: sent.error }));
      return { ok: false, error: sent.error };
    }

    // Record only after Termii accepts, so an outage does not burn the cap.
    await recordSmsSend(userId, phone, "withdraw_2fa").catch((err) => {
      console.error("[hs86e] could not record withdrawal SMS:", err instanceof Error ? err.message : err);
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
    subject: "HS86E withdrawal code",
    text:
      `Your HS86E withdrawal code is ${code}. It expires in 5 minutes and can be used once. ` +
      `If you did not request this, ignore this email — no withdrawal was made.`,
    html:
      `<p>Your HS86E withdrawal code is <strong style="font-size:20px;letter-spacing:2px">${code}</strong>.</p>` +
      `<p>It expires in 5 minutes and can be used once. If you did not request this, ignore this email — no withdrawal was made.</p>`,
  });
  if (!result.ok) throw new Error(result.code);
}

function finalizeWithdrawal(
  userId: number,
  body: { amountMinor: number; bankCode: string; bankName: string; accountNumber: string; accountName: string },
) {
  const ref = mintWalletRef("WLT-WD");
  return reserveWithdrawal({
    userId,
    amountMinor: body.amountMinor,
    feeMinor: withdrawalFeeMinor(body.amountMinor),
    bankCode: body.bankCode,
    bankName: body.bankName,
    accountNumber: body.accountNumber,
    accountName: body.accountName,
    ref,
    requireKyc: true,
  }).then((reserved) => mapReservation(reserved, ref));
}

function mapReservation(
  reserved: Awaited<ReturnType<typeof reserveWithdrawal>>,
  ref: string,
) {
  if (!reserved.ok) {
    if (reserved.error === "kyc_required") {
      return NextResponse.json({ error: "kyc_required", kycStatus: reserved.kycStatus }, { status: 403 });
    }
    const status = reserved.error === "insufficient_funds" ? 409 : 400;
    return NextResponse.json(
      { error: reserved.error, availableMinor: reserved.availableMinor },
      { status },
    );
  }
  return NextResponse.json({
    ok: true,
    step: "reserved",
    ref,
    netMinor: reserved.netMinor,
    feeMinor: reserved.feeMinor,
    status: "reserved",
    message: "Withdrawal queued for review. Funds are held and will be paid out or returned within 1–3 business days.",
  });
}

