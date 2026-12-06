/**
 * Server-side QR codes for ticket emails.
 *
 * Why not reuse `qrcode.react`? It renders SVG, and Gmail (and several other
 * clients) strip SVG and `data:` images from email. `qrcode-generator` is a
 * zero-dependency encoder that emits a GIF data URL, which every mail client
 * renders — and its output is real, scannable QR.
 *
 * The image is served by `/api/tickets/qr`, which is STATELESS: the payload and
 * an HMAC over it travel in the URL. That means a QR still renders when the
 * request lands on a different serverless instance than the one that sent the
 * email (the ticket ledger is per-instance on Netlify), and the route can never
 * be used to encode arbitrary attacker data — only payloads signed with the
 * app's ticket key are accepted.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import qrcode from "qrcode-generator";
import { getEnvSafe } from "@/lib/env";

const MAX_PAYLOAD_LENGTH = 512;

/** Same key precedence as src/lib/ticket-token.ts. */
function hmacKeys(): string[] {
  const env = getEnvSafe();
  const keys: string[] = [];
  if (env.TICKET_HMAC_SECRET) keys.push(env.TICKET_HMAC_SECRET);
  if (env.SCAN_JWT_SECRET) keys.push(env.SCAN_JWT_SECRET);
  return [...new Set(keys.filter((k) => typeof k === "string" && k.length >= 24))];
}

/** HMAC-SHA256(payload) as base64url, truncated to 22 chars like ticket sigs. */
export function signQrPayload(payload: string): string | null {
  const key = hmacKeys()[0];
  if (!key || !payload) return null;
  return createHmac("sha256", key).update(payload).digest("base64url").slice(0, 22);
}

export function verifyQrPayload(payload: string, signature: string): boolean {
  if (!payload || !signature || payload.length > MAX_PAYLOAD_LENGTH) return false;
  const keys = hmacKeys();
  if (keys.length === 0) return false;
  const left = Buffer.from(signature);
  return keys.some((key) => {
    const expected = createHmac("sha256", key).update(payload).digest("base64url").slice(0, 22);
    const right = Buffer.from(expected);
    return left.length === right.length && timingSafeEqual(left, right);
  });
}

export function encodePayloadParam(payload: string): string {
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodePayloadParam(value: string): string | null {
  if (!value || value.length > 900) return null;
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    return decoded && decoded.length <= MAX_PAYLOAD_LENGTH ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * QR as GIF bytes. GIF (not SVG/PNG) is the format `qrcode-generator` can emit
 * without a canvas or extra dependency, and it is universally supported in
 * email clients.
 */
export function qrGif(payload: string, cellSize = 7, margin = 4): Buffer | null {
  if (!payload || payload.length > MAX_PAYLOAD_LENGTH) return null;
  try {
    const code = qrcode(0, "M");
    code.addData(payload);
    code.make();
    const dataUrl = code.createDataURL(cellSize, margin);
    const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
    const buffer = Buffer.from(base64, "base64");
    return buffer.length > 0 ? buffer : null;
  } catch {
    return null;
  }
}

/**
 * Absolute, signed image URL for an email `<img src>`.
 * Returns null when no signing key is configured or the ticket has no payload,
 * so callers render the printed ticket code instead of a broken image.
 */
export function qrImageUrl(appUrl: string, payload: string | null | undefined): string | null {
  if (!payload) return null;
  const signature = signQrPayload(payload);
  if (!signature) return null;
  const base = appUrl.replace(/\/$/, "");
  return `${base}/api/tickets/qr?p=${encodePayloadParam(payload)}&s=${encodeURIComponent(signature)}`;
}
