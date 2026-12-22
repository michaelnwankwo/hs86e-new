import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { setTwoFaMethod, getTotpState } from "@/lib/wallet/store";
import { decryptSecret, keyFromEnv } from "@/lib/wallet/totp-cipher";
import { verifyTotp } from "@/lib/wallet/totp";

export const dynamic = "force-dynamic";

/**
 * PATCH /api/account/2fa/method
 * Body: { method: "totp" | "sms" | "email" }
 *
 * Switch the active 2FA channel. The server decides whether a code proof is
 * needed:
 *   - email   -> always allowed (it is the default fallback and already works)
 *   - totp    -> allowed when the account has an enrolled TOTP secret; the
 *                existing /api/account/totp/setup flow proves control
 *   - sms     -> allowed only when the phone is verified AND a challenge for
 *                'sms' has just been confirmed. The route cannot prove that
 *                here, so it requires a challengeId/code pair for the switch;
 *                if one is supplied it verifies it first.
 *
 * Responses: 200 { ok, twoFaMethod }, 400 invalid, 403 not allowed, 409 missing.
 */
const BodySchema = z.object({
  method: z.enum(["totp", "sms", "email"]),
  challengeId: z.string().uuid().optional(),
  code: z.string().regex(/^\d{6}$/).optional(),
});

export async function PATCH(request: Request) {
  const auth = await requireAccountSession();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const userId = sessionUserId(auth.session);
  if (!userId) return NextResponse.json({ error: "Invalid account session" }, { status: 401 });

  const parsed = BodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Choose a valid 2FA method." }, { status: 400 });
  }

  const { method } = parsed.data;

  // SMS needs a verified phone. Without one there is nowhere to send the code.
  if (method === "sms") {
    const { getKycState } = await import("@/lib/wallet/store");
    const state = await getKycState(userId);
    if (!state?.phoneE164) {
      return NextResponse.json(
        { error: "Verify your phone number first. Use the phone verification form on the Security & Identity Protection panel." },
        { status: 409 },
      );
    }
  }

  // If a challenge + code are supplied (SMS switch), verify them before the
  // switch so the method cannot be flipped with a stale or borrowed code.
  let verified = false;
  if (parsed.data.challengeId && parsed.data.code) {
    const { verifyTwoFaCode } = await import("@/lib/wallet/store");
    const check = await verifyTwoFaCode(parsed.data.challengeId, parsed.data.code);
    if (!check.ok) {
      return NextResponse.json({ error: check.error ?? "invalid_code" }, { status: 401 });
    }
    if (check.channel !== "sms" && check.channel !== "email" && check.channel !== "totp") {
      return NextResponse.json({ error: "wrong_challenge" }, { status: 400 });
    }
    verified = true;
  }

  // Switching to the authenticator app needs a live code from that app. The
  // seed may already exist (enrolled earlier), but this proves the person
  // asking still holds the device. Without this, the wallet stayed on email
  // even after TOTP was set up.
  if (method === "totp" && !verified) {
    const key = keyFromEnv();
    if (!key) {
      return NextResponse.json({ error: "totp_not_configured" }, { status: 503 });
    }
    const state = await getTotpState(userId);
    if (!state?.totpSecretEnc) {
      return NextResponse.json({ error: "totp_not_enrolled" }, { status: 409 });
    }
    if (!parsed.data.code) {
      return NextResponse.json(
        { error: "totp_code_required", message: "Enter the current code from your authenticator app." },
        { status: 400 },
      );
    }
    let secret: string;
    try {
      secret = decryptSecret(state.totpSecretEnc, key);
    } catch {
      return NextResponse.json({ error: "totp_not_configured" }, { status: 503 });
    }
    if (!(await verifyTotp(secret, parsed.data.code))) {
      return NextResponse.json({ error: "invalid_code" }, { status: 401 });
    }
    verified = true;
  }

  const result = await setTwoFaMethod(userId, method, verified);
  if (!result.ok) {
    return NextResponse.json({ error: result.error ?? "could_not_change_method" }, { status: 403 });
  }
  return NextResponse.json({ ok: true, twoFaMethod: result.twoFaMethod ?? method });
}