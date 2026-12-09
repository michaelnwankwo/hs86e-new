import { NextResponse } from "next/server";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { twoFaEnabled } from "@/lib/env";
import { totpEnroll, totpEnable, getTotpState, WalletRpcError } from "@/lib/wallet/store";
import { generateTotpSeed, totpUri, verifyTotp } from "@/lib/wallet/totp";

export const dynamic = "force-dynamic";

/**
 * Encrypt/decrypt the TOTP seed at rest.
 *
 * The migration stores `wallets.totp_secret_enc` as text. We encrypt with
 * AES-256-GCM using TOTP_ENCRYPTION_SECRET (32 bytes, base64). When the key is
 * missing we fail closed — enrollment is refused rather than storing a
 * plaintext secret.
 *
 * The key is read straight from process.env (it is intentionally NOT part of
 * the zod schema, so a malformed value cannot break env parsing globally).
 */

/**
 * Returns the 32-byte key, or null when it is not configured. Kept separate so
 * callers can tell "missing key" apart from "the RPC/database failed" and give
 * the customer an actionable message instead of one generic error.
 */
function keyFromEnv(): Buffer | null {
  const value = process.env.TOTP_ENCRYPTION_SECRET ?? "";
  if (!value) return null;
  const buf = Buffer.from(value, "base64");
  if (buf.length !== 32) return null;
  return buf;
}

function isConfigError(err: unknown): boolean {
  if (err instanceof WalletRpcError) {
    // Supabase is not configured at all → the wallet stack is not deployed.
    if (err.code === "wallet_not_configured") return true;
    // An unknown function (PostgREST PGRST201 / "function does not exist") or
    // missing table (PGRST202 / "does not exist") means the migration has not
    // been applied, which is the usual cause on a fresh deploy.
    const detail = err.message.toLowerCase();
    return (
      detail.includes("pgrst201") ||
      detail.includes("pgrst202") ||
      detail.includes("does not exist") ||
      detail.includes("schema cache") ||
      detail.includes("could not find the function")
    );
  }
  return false;
}

/** Maps a real failure to a stable client code + a log line that keeps the detail. */
function failToClient(
  error: unknown,
  fallback: "totp_unavailable" | "totp_not_configured",
): NextResponse {
  if (isConfigError(error)) {
    console.error(
      JSON.stringify({
        ns: "totp-setup",
        outcome: "not_configured",
        message: error instanceof Error ? error.message : String(error),
        hint: "Apply supabase/migrations/20261208120000_kyc_2fa.sql and set TOTP_ENCRYPTION_SECRET (32-byte base64).",
      }),
    );
    return NextResponse.json(
      { error: "totp_not_configured", hint: "Setup is not enabled yet. Contact support if this keeps happening." },
      { status: 503 },
    );
  }
  console.error("[hs86e] totp setup failed:", error instanceof Error ? error.message : error);
  return NextResponse.json({ error: fallback }, { status: 500 });
}

function encryptSecret(secret: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}.${tag.toString("base64")}.${enc.toString("base64")}`;
}

function decryptSecret(payload: string, key: Buffer): string {
  const [ivB64, tagB64, dataB64] = payload.split(".");
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("malformed ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

/**
 * POST /api/account/totp/setup
 * Body: { action: "begin" | "confirm", code?: string }
 *
 * begin   → generate a fresh seed, return it once (base32, for the QR), and
 *           store it encrypted with two_fa_method = null (not yet active).
 * confirm → verify `code` against the stored seed (server recomputes RFC 6238)
 *           and only then flip two_fa_method to 'totp'.
 *
 * Error contract:
 *   401 invalid_session / 403 not enabled
 *   409 already_enabled          (already has TOTP)
 *   400 enroll_first / invalid_code
 *   503 totp_not_configured      (env/migration missing — actionable)
 *   500 totp_unavailable         (genuine transient failure)
 *
 * The `hint` above is deliberately generic and never includes the key.
 */
export async function POST(request: Request) {
  if (!twoFaEnabled()) {
    return NextResponse.json({ error: "2FA is not enabled" }, { status: 403 });
  }
  const auth = await requireAccountSession();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const userId = sessionUserId(auth.session);
  if (!userId) return NextResponse.json({ error: "Invalid account session" }, { status: 401 });

  // Fail fast with a clear, actionable message instead of a bare 500 when the
  // TOTP encryption key is not deployed. The key value is never echoed.
  const key = keyFromEnv();
  if (!key) {
    console.error(
      JSON.stringify({
        ns: "totp-setup",
        outcome: "missing_encryption_key",
        detail: process.env.TOTP_ENCRYPTION_SECRET ? "key set but not 32 base64 bytes" : "TOTP_ENCRYPTION_SECRET unset",
      }),
    );
    return NextResponse.json(
      {
        error: "totp_not_configured",
        hint: "Setup is not enabled on this account. Contact support if this keeps happening.",
      },
      { status: 503 },
    );
  }

  const body = (await request.json().catch(() => ({}))) as { action?: string; code?: string };

  try {
    if (body.action === "begin") {
      const current = await getTotpState(userId);
      if (current?.twoFaMethod === "totp") {
        return NextResponse.json({ error: "already_enabled" }, { status: 409 });
      }
      const seed = generateTotpSeed();
      await totpEnroll(userId, encryptSecret(seed, key));
      return NextResponse.json({
        ok: true,
        secret: seed,
        otpauth: totpUri(seed, `hs86e-${userId}`),
      });
    }

    if (body.action === "confirm") {
      const current = await getTotpState(userId);
      if (!current?.totpSecretEnc) {
        return NextResponse.json({ error: "enroll_first" }, { status: 400 });
      }
      if (!body.code || !/^\d{6}$/.test(body.code)) {
        return NextResponse.json({ error: "invalid_code" }, { status: 400 });
      }
      const seed = decryptSecret(current.totpSecretEnc, key);
      const ok = await verifyTotp(seed, body.code);
      if (!ok) {
        return NextResponse.json({ error: "invalid_code" }, { status: 401 });
      }
      const res = await totpEnable(userId);
      if (!res.ok) return NextResponse.json({ error: res.error ?? "could_not_enable" }, { status: 400 });
      return NextResponse.json({ ok: true, twoFaMethod: "totp" });
    }

    return NextResponse.json({ error: "invalid_action" }, { status: 400 });
  } catch (err) {
    return failToClient(err, "totp_unavailable");
  }
}
