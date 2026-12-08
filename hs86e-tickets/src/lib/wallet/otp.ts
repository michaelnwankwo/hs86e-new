/**
 * One-time code generation + hashing for the wallet 2FA challenges.
 *
 * Server-only. Uses `node:crypto` (available in the Next/Netlify runtime).
 * The 6-digit code is generated with a CSPRNG, not `Math.random`.
 *
 * Storage rule: only the SHA-256 hash of the code is ever persisted (the
 * migration stores `code_hash`). A database read cannot reveal a live code.
 */
import { createHash, randomInt, timingSafeEqual } from "node:crypto";

export const OTP_DIGITS = 6;
export const OTP_TTL_SECONDS = 300; // 5 minutes, matches the migration
export const OTP_MAX_ATTEMPTS = 5;

/** Uniformly distributed 0..999999 string, zero-padded to 6 digits. */
export function generateOtp(): string {
  // randomInt is rejection-sampled, so no modulo bias.
  return String(randomInt(0, 1_000_000)).padStart(OTP_DIGITS, "0");
}

/** SHA-256 of the code, hex-encoded. The migration compares this. */
export function hashOtp(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

/** Constant-time comparison of two hex hashes (defence in depth). */
export function safeHashEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (ab.length !== bb.length || ab.length === 0) return false;
  return timingSafeEqual(ab, bb);
}
