/**
 * AES-256-GCM helpers for the TOTP seed at rest.
 *
 * Server-only. The key is TOTP_ENCRYPTION_SECRET (32 bytes, base64). When the
 * key is missing or the wrong size every caller fails closed, so a seed is
 * never stored or read in plaintext.
 *
 * `keyFromEnv` is read straight from process.env, not the zod schema, so a
 * malformed value cannot break env parsing for the whole app.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export function keyFromEnv(): Buffer | null {
  const value = process.env.TOTP_ENCRYPTION_SECRET ?? "";
  if (!value) return null;
  const buf = Buffer.from(value, "base64");
  if (buf.length !== 32) return null;
  return buf;
}

export function encryptSecret(secret: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}.${tag.toString("base64")}.${enc.toString("base64")}`;
}

export function decryptSecret(payload: string, key: Buffer): string {
  const [ivB64, tagB64, dataB64] = payload.split(".");
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("malformed ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}
