import { NextResponse } from "next/server";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { getKycState, markPhoneVerified, phoneChallengeInfo, smsSendAllowed, recordSmsSend, storeTwoFaCode, verifyTwoFaCode } from "@/lib/wallet/store";
import { generateOtp, hashOtp } from "@/lib/wallet/otp";
import { hasTermiiConfig, sendTermiiSms } from "@/lib/wallet/termii";
import { maskPhone, toNigerianE164 } from "@/lib/wallet/phone";

export const dynamic = "force-dynamic";

/**
 * POST /api/account/phone/verify
 * Body: { action: "send" | "confirm", phone?: string, challengeId?: string, code?: string }
 *
 * Phone verification + SMS OTP challenge lifecycle. The session is the only
 * source of identity.
 *
 *   send   → creates a challenge, stores only its SHA-256, sends a Termii SMS,
 *            records the send in the SMS counter table AFTER Termii accepts it.
 *   confirm → verifies the code, then saves the number via
 *            hs86e_mark_phone_verified (E.164) and returns the new state.
 *
 * The number is part of the challenge: the send step stores it in
 * wallets.phone_e164 only after confirmation, so the confirm step re-checks
 * that the caller sends the same number that was texted. Because the challenge
 * itself is server-side and single-use, a code lifted elsewhere cannot be
 * paired with a different number.
 *
 * Errors:
 *   400 invalid input / wrong phone
 *   401 invalid_code / too_many_attempts / challenge_expired / challenge_consumed
 *   429 resend_cooldown / sms_rate_limit / sms_daily_limit
 *   502 could_not_send_code
 *   503 termii_not_configured
 */
export async function POST(request: Request) {
  const auth = await requireAccountSession();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const userId = sessionUserId(auth.session);
  if (!userId) return NextResponse.json({ error: "Invalid account session" }, { status: 401 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  const action = body.action;
  if (action === "send") return handleSend(userId, body);
  if (action === "confirm") return handleConfirm(userId, body);
  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}


async function handleSend(userId: number, body: Record<string, unknown>) {
  const rawPhone = typeof body.phone === "string" ? body.phone : "";
  const e164 = toNigerianE164(rawPhone);
  if (!e164) {
    return NextResponse.json({ error: "Enter a valid Nigerian phone number." }, { status: 400 });
  }
  if (!hasTermiiConfig()) {
    return NextResponse.json(
      { error: "SMS verification is not enabled yet. Use email verification for now." },
      { status: 503 },
    );
  }

  // Rate gate before anything is sent.
  const allowed = await smsSendAllowed(userId, e164, "phone_verify");
  if (!allowed.ok) {
    const retryAfter = allowed.retryAfter ?? 600;
    return NextResponse.json(
      { error: allowed.error ?? "sms_rate_limit" },
      { status: 429, headers: { "Retry-After": String(retryAfter) } },
    );
  }

  // The challenge is bound to this number, so the code can only ever be
  // confirmed against the number that was texted.
  const { createPhoneChallenge } = await import("@/lib/wallet/store");
  const created = await createPhoneChallenge(userId, e164);
  if (!created.ok) {
    const status = created.error === "resend_cooldown" ? 429 : 400;
    return NextResponse.json(
      { error: created.error ?? "could_not_create_challenge" },
      { status, headers: created.error === "resend_cooldown" ? { "Retry-After": "60" } : undefined },
    );
  }

  if (!created.challengeId) {
    return NextResponse.json({ error: "could_not_create_challenge" }, { status: 400 });
  }

  const code = generateOtp();
  const stored = await storeTwoFaCode(created.challengeId, hashOtp(code));
  if (!stored.ok) {
    return NextResponse.json({ error: stored.error ?? "could_not_store_code" }, { status: 400 });
  }

  // Send the SMS. The code is never logged.
  const sent = await sendTermiiSms({
    to: e164.slice(1), // Termii wants international without "+"
    message: `HS86E verification code: ${code}. It expires in 5 minutes. Do not share it.`,
  });
  if (!sent.ok) {
    console.error(JSON.stringify({ ns: "phone-verify", outcome: "send_failed", error: sent.error }));
    return NextResponse.json(
      { error: "could_not_send_code", challengeId: created.challengeId },
      { status: 502 },
    );
  }

  // Record only after Termii accepted the message.
  await recordSmsSend(userId, e164, "phone_verify").catch((err) => {
    console.error("[hs86e] could not record SMS send:", err instanceof Error ? err.message : err);
  });

  return NextResponse.json({
    ok: true,
    challengeId: created.challengeId,
    channel: "sms",
    expiresAt: created.expiresAt,
    phone: maskPhone(e164),
  });
}

async function handleConfirm(userId: number, body: Record<string, unknown>) {
  const challengeId = typeof body.challengeId === "string" ? body.challengeId : "";
  const code = typeof body.code === "string" ? body.code : "";
  if (!/^\d{6}$/.test(code)) {
    return NextResponse.json({ error: "Enter the 6-digit code" }, { status: 400 });
  }
  if (!challengeId) {
    return NextResponse.json({ error: "challengeId required" }, { status: 400 });
  }

  const verified = await verifyTwoFaCode(challengeId, code);
  if (!verified.ok) {
    const status = verified.error === "too_many_attempts" ? 429 : 401;
    return NextResponse.json({ error: verified.error ?? "invalid_code" }, { status });
  }
  if (verified.action !== "phone_verify") {
    return NextResponse.json({ error: "wrong_challenge" }, { status: 400 });
  }
  // Binding is enforced above: the code must belong to the same number that
  // was texted, verified from the database, not from the request body.

  // The number must equal the one bound to the challenge (read back from the
  // DB). A code from another number cannot be used to verify this one.
  const phone = typeof body.phone === "string" ? body.phone : "";
  const e164 = toNigerianE164(phone);
  if (!e164) {
    return NextResponse.json({ error: "Enter the same phone number you used to request the code." }, { status: 400 });
  }

  const bound = await phoneChallengeInfo(challengeId);
  if (!bound.ok) {
    return NextResponse.json({ error: bound.error ?? "challenge_not_found" }, { status: 400 });
  }
  if (bound.phoneE164 !== e164) {
    return NextResponse.json(
      { error: "This code was sent to a different number. Request a new code." },
      { status: 400 },
    );
  }

  const marked = await markPhoneVerified(userId, e164, "termii_otp");
  if (!marked.ok) {
    return NextResponse.json({ error: marked.error ?? "could_not_save_phone" }, { status: 400 });
  }

  const state = await getKycState(userId);
  return NextResponse.json({
    ok: true,
    phoneE164: marked.phoneE164 ?? e164,
    phoneVerifiedAt: state?.phoneVerifiedAt ?? null,
    twoFaMethod: state?.twoFaMethod ?? null,
  });
}