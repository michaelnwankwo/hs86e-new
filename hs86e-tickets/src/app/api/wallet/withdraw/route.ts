import { NextResponse } from "next/server";
import { z } from "zod";
import { walletEnabled, walletFrozen, twoFaEnabled } from "@/lib/env";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { rateLimit, clientIp } from "@/lib/rate-limit";
import { MIN_WITHDRAWAL_MINOR, withdrawalFeeMinor } from "@/lib/wallet/money";
import { mintWalletRef } from "@/lib/wallet/idempotency";
import {
  consumeTotpChallenge,
  createTwoFaChallenge,
  getKycState,
  getTotpState,
  reserveWithdrawal,
  smsSendAllowed,
  recordSmsSend,
  storeTwoFaCode,
  twoFaChallengeInfo,
  verifyTwoFaCode,
} from "@/lib/wallet/store";
import { generateOtp, hashOtp } from "@/lib/wallet/otp";
import { sendTermiiSms } from "@/lib/wallet/termii";
import { decryptSecret, keyFromEnv } from "@/lib/wallet/totp-cipher";
import { verifyTotp } from "@/lib/wallet/totp";
import { resolveFlutterwaveAccount } from "@/services/payments/flutterwave";
import { findBankByCode, isFlutterwaveBankCode } from "@/services/payments/banks";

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
    // Flutterwave codes are 3-4 digits, or 5-6 for fintechs ("999992" OPay).
    bankCode: z.string().trim().regex(/^\d{3,6}$/, "Choose your bank from the list"),
    bankName: z.string().min(1).max(80),
    accountNumber: z.string().regex(/^\d{10}$/, "NUBAN must be 10 digits"),
    accountName: z.string().min(1).max(120),
    // Both are present together only on the second (verify + reserve) step.
    challengeId: z.string().uuid().optional(),
    code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code").optional(),
    /** Optional channel choice on step 1, and "try another method" later. */
    channel: z.enum(["email", "sms", "totp"]).optional(),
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

  // ---- Bank integrity: reject a code the picker could not have produced. ----
  // This is the server-side half of the dropdown. A client that skips the UI
  // still cannot store a code Flutterwave will refuse at payout time.
  if (!isFlutterwaveBankCode(body.bankCode)) {
    return NextResponse.json(
      { error: "invalid_bank_code", message: "Choose your bank from the list." },
      { status: 400 },
    );
  }
  const bank = await findBankByCode(body.bankCode);
  if (!bank) {
    return NextResponse.json(
      {
        error: "unknown_bank_code",
        message: "That bank is not on the current list. Choose your bank from the list and try again.",
      },
      { status: 400 },
    );
  }

  // Trust the catalogue for the name; the label the browser sent is only used
  // when the catalogue is the offline fallback and has no entry for this code.
  const bankName = bank.name;
  const normalised = { ...body, bankName };

  // ---- Account resolve: catch a mismatched bank + account NOW, not at payout.
  // Only on the final step (when a challenge code is present) so we do not
  // spend an API call before the customer has even asked for a code.
  if (body.challengeId && body.code) {
    const resolved = await resolveFlutterwaveAccount({
      accountBank: body.bankCode,
      accountNumber: body.accountNumber,
    });
    if (!resolved.ok && resolved.reason === "not_found") {
      // Funds were never reserved, so this is a clean retry for the customer.
      return NextResponse.json(
        {
          error: "account_resolve_failed",
          message: `We could not confirm that account number with ${bank.name}. Check the 10-digit number and that you picked the right bank, then try again.`,
          bankName: bank.name,
          accountNumber: body.accountNumber,
        },
        { status: 422 },
      );
    }
  }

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
    return finalizeWithdrawal(userId, normalised);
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
      bankName,
      accountNumber: body.accountNumber,
      accountName: body.accountName,
      ref,
      requireKyc: true,
    });
    return mapReservation(reserved, ref);
  }

  const ip = clientIp(request);
  // Honour an explicit choice, then the saved method, then email. A channel
  // that is not usable (no phone for SMS, no seed for TOTP) is never chosen.
  const channel = resolveChannel(kyc, body.channel);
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
    available: availableChannels(kyc),
  });
}

/** Which channels this account can use right now. Drives the modal switcher. */
function availableChannels(kyc: Awaited<ReturnType<typeof getKycState>>) {
  return {
    email: true,
    sms: Boolean(kyc?.phoneE164),
    totp: Boolean(kyc?.hasTotpSecret),
  };
}

// ---------------------------------------------------------------------------

async function verifyChallenge(
  userId: number,
  challengeId: string,
  code: string,
  amountMinor: number,
): Promise<{ ok: boolean; error?: string }> {
  // Read the channel from the row, never from the browser: a request cannot
  // dodge the email/SMS hash check by claiming "totp".
  const info = await twoFaChallengeInfo(challengeId);
  if (!info.ok) return { ok: false, error: info.error ?? "challenge_not_found" };
  if (info.action !== "withdraw_2fa") return { ok: false, error: "wrong_challenge" };
  if (info.amountMinor !== amountMinor) return { ok: false, error: "amount_mismatch" };

  if (info.channel === "totp") {
    const seed = await readTotpSeed(userId);
    if (!seed.ok) return { ok: false, error: seed.error };
    const matched = await verifyTotp(seed.secret, code);
    const consumed = await consumeTotpChallenge(challengeId, matched);
    if (!consumed.ok) return { ok: false, error: consumed.error ?? "invalid_code" };
    if (consumed.action !== "withdraw_2fa") return { ok: false, error: "wrong_challenge" };
    return { ok: true };
  }

  const res = await verifyTwoFaCode(challengeId, code);
  if (!res.ok) return { ok: false, error: res.error ?? "invalid_code" };
  if (res.action !== "withdraw_2fa") return { ok: false, error: "wrong_challenge" };
  // The challenge is bound to the amount the customer first requested. A code
  // lifted from a smaller withdrawal cannot be used for a larger one.
  if (res.amountMinor !== amountMinor) return { ok: false, error: "amount_mismatch" };
  return { ok: true };
}

/** Decrypt the enrolled TOTP seed. Fails closed when the key or seed is absent. */
async function readTotpSeed(
  userId: number,
): Promise<{ ok: true; secret: string } | { ok: false; error: string }> {
  const key = keyFromEnv();
  if (!key) return { ok: false, error: "totp_not_configured" };
  const state = await getTotpState(userId);
  if (!state?.totpSecretEnc) return { ok: false, error: "totp_not_enrolled" };
  try {
    return { ok: true, secret: decryptSecret(state.totpSecretEnc, key) };
  } catch {
    return { ok: false, error: "totp_not_configured" };
  }
}

/**
 * The channel the user is actually set up to use. Email is the fallback:
 * it needs no enrolment. SMS needs a verified phone; TOTP needs an enrolled
 * secret. If the stored method is not usable, we fall back rather than fail
 * the whole withdrawal.
 */
function resolveChannel(
  kyc: Awaited<ReturnType<typeof getKycState>>,
  requested?: "sms" | "email" | "totp",
): "sms" | "email" | "totp" {
  const usable = availableChannels(kyc);
  if (requested && usable[requested]) return requested;
  if (kyc?.twoFaMethod === "sms" && usable.sms) return "sms";
  if (kyc?.twoFaMethod === "totp" && usable.totp) return "totp";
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
  // Authenticator app: nothing is sent and no code is stored. The customer
  // reads the code from their own app; the challenge is consumed on match.
  if (channel === "totp") return { ok: true };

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
      const error =
        reserved.kycStatus === "pending"
          ? "kyc_pending"
          : reserved.kycStatus === "rejected"
            ? "kyc_rejected"
            : "kyc_required";
      return NextResponse.json(
        { error, kycStatus: reserved.kycStatus },
        { status: error === "kyc_pending" ? 409 : 403 },
      );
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

