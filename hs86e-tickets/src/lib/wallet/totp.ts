/**
 * TOTP helper — base32 encode/decode and RFC 6238 (SHA-1, 6 digits, 30s).
 *
 * Used server-side to generate a seed and to verify the enrolled code, and
 * client-side (base32 + otpauth URI) to render the QR.
 *
 * No external dependency: the standard library is enough for the subset of
 * RFC 4648 base32 and RFC 6238 we need.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Encode bytes as base32 (RFC 4648, no padding). */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decode base32 (case-insensitive, tolerant of padding). */
export function base32Decode(input: string): Uint8Array {
  const clean = input.replace(/=+$/, "").toUpperCase();
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("Invalid base32 character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

/** Cryptographically random 20-byte seed (160 bits, RFC 4226). */
export function generateTotpSeed(): string {
  const bytes = new Uint8Array(20);
  // WebCrypto is available in Node 18+/browsers.
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    // Fallback for exotic runtimes; Node always has crypto.getRandomValues.
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return base32Encode(bytes);
}

/** otpauth:// URI for a QR code. */
export function totpUri(secret: string, account: string, issuer = "HS86E"): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&period=30&digits=6&algorithm=SHA1`;
}

/** HMAC-SHA1 via WebCrypto (async, works in Node and browsers). */
async function hmacSha1(keyBytes: Uint8Array, msgBytes: Uint8Array): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    keyBytes as BufferSource,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, msgBytes as BufferSource);
  return new Uint8Array(sig);
}

function counterBytes(counter: bigint): Uint8Array {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setBigUint64(0, counter, false); // big-endian
  return new Uint8Array(buf);
}

/**
 * RFC 6238 dynamic truncation: return the 6-digit code for a step.
 * `step` is the 30-second counter.
 */
export async function totpCode(secretBase32: string, step: bigint): Promise<string> {
  const key = base32Decode(secretBase32);
  const mac = await hmacSha1(key, counterBytes(step));
  const offset = mac[19] & 0x0f;
  const binary =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

/**
 * Verify a code against the secret for the current ±1 step.
 * Returns true when any window matches (RFC 6238 allows one step of slack).
 */
export async function verifyTotp(secretBase32: string, code: string): Promise<boolean> {
  const normalized = code.replace(/\D/g, "");
  if (normalized.length !== 6) return false;
  const now = Math.floor(Date.now() / 1000);
  const current = BigInt(Math.floor(now / 30));
  for (let delta = -1; delta <= 1; delta += 1) {
    const expected = await totpCode(secretBase32, current + BigInt(delta));
    if (timingSafeEqualStr(expected, normalized)) return true;
  }
  return false;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
