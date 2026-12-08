import { NextResponse } from "next/server";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { twoFaEnabled } from "@/lib/env";
import { totpEnroll, totpEnable, getTotpState } from "@/lib/wallet/store";
import { generateTotpSeed, totpUri, verifyTotp } from "@/lib/wallet/totp";

export const dynamic = "force-dynamic";

/**
 * Encrypt/decrypt the TOTP seed at rest.
 *
 * The migration stores `wallets.totp_secret_enc` as text. We encrypt with
 * AES-256-GCM using TOTP_ENCRYPTION_SECRET (32 bytes, base64). When the key is
 * missing we fail closed — enrollment is refused rather than storing a
 * plaintext secret.
 */

function keyFromEnv(): Buffer {
  const value = process.env.TOTP_ENCRYPTION_SECRET ?? "";
  if (!value) throw new Error("TOTP_ENCRYPTION_SECRET is not set");
  const buf = Buffer.from(value, "base64");
  if (buf.length !== 32) throw new Error("TOTP_ENCRYPTION_SECRET must be 32 bytes (base64)");
  return buf;
}

function encryptSecret(secret: string): string {
  const key = keyFromEnv();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}.${tag.toString("base64")}.${enc.toString("base64")}`;
}

function decryptSecret(payload: string): string {
  const [ivB64, tagB64, dataB64] = payload.split(".");
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("malformed ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", keyFromEnv(), Buffer.from(ivB64, "base64"));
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
 */
export async function POST(request: Request) {
  if (!twoFaEnabled()) {
    return NextResponse.json({ error: "2FA is not enabled" }, { status: 403 });
  }
  const auth = await requireAccountSession();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const userId = sessionUserId(auth.session);
  if (!userId) return NextResponse.json({ error: "Invalid account session" }, { status: 401 });

  const body = (await request.json().catch(() => ({}))) as { action?: string; code?: string };

  try {
    if (body.action === "begin") {
      const current = await getTotpState(userId);
      if (current?.twoFaMethod === "totp") {
        return NextResponse.json({ error: "already_enabled" }, { status: 409 });
      }
      const seed = generateTotpSeed();
      await totpEnroll(userId, encryptSecret(seed));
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
      const seed = decryptSecret(current.totpSecretEnc);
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
    console.error("[hs86e] totp setup failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "totp_unavailable" }, { status: 500 });
  }
}
