/**
 * Termii SMS client — server-only.
 *
 * WHY THIS EXISTS
 *   Sends the 6-digit OTP for the 'sms' 2FA channel and phone verification.
 *   The client is deliberately dumb: it builds the request, calls Termii once,
 *   and returns a boolean plus a redacted error code. It never logs the code,
 *   the full phone number, or the API key.
 *
 * REQUEST SHAPE (per the spec)
 *   POST {TERMII_BASE_URL}/api/sms/send
 *   {
 *     to: "2348012345678",          // international, no leading +
 *     from: TERMII_SENDER_ID,
 *     sms: "<message>",
 *     type: "plain",
 *     channel: "dnd",
 *     api_key: TERMII_API_KEY
 *   }
 *
 * NUMBER NORMALISATION
 *   Nigerian numbers are normalised to international format without "+":
 *   08031234567 -> 2348031234567, 2348031234567 -> 2348031234567,
 *   +2348031234567 -> 2348031234567. Anything else is rejected before the
 *   request is built, so a bad number never spends a Termii credit.
 *
 * ENVIRONMENT (see .env.example)
 *   TERMII_API_KEY    required
 *   TERMII_BASE_URL   default https://v3.api.termii.com
 *   TERMII_SENDER_ID  required (trimmed, exact approved sender ID)
 */

const DEFAULT_BASE_URL = "https://v3.api.termii.com";

export type TermiiSendResult =
  | { ok: true; providerMessageId: string | null }
  | { ok: false; error: string; retryAfterSeconds?: number };

/** True when the SMS channel can be used at all (keys + sender present). */
export function hasTermiiConfig(): boolean {
  return Boolean(
    process.env.TERMII_API_KEY &&
      process.env.TERMII_SENDER_ID &&
      process.env.TERMII_BASE_URL !== "", // empty string means "use default"
  );
}

export function termiiBaseUrl(): string {
  const raw = (process.env.TERMII_BASE_URL ?? "").trim().replace(/\/+$/, "");
  return raw || DEFAULT_BASE_URL;
}

export function termiiSenderId(): string {
  return (process.env.TERMII_SENDER_ID ?? "").trim();
}

import { maskPhone, toNigerianE164 as toTermiiRecipient } from "@/lib/wallet/phone";

export async function sendTermiiSms(input: {
  to: string;
  senderId?: string;
  message: string;
  channel?: "plain" | "dnd";
  apiKey?: string;
  baseUrl?: string;
}): Promise<TermiiSendResult> {
  const apiKey = input.apiKey ?? process.env.TERMII_API_KEY ?? "";
  const senderId = input.senderId ?? termiiSenderId();
  if (!apiKey) return { ok: false, error: "termii_not_configured" };
  if (!senderId) return { ok: false, error: "termii_sender_missing" };

  const recipient = toTermiiRecipient(input.to);
  if (!recipient) return { ok: false, error: "invalid_phone" };

  const base = input.baseUrl ?? termiiBaseUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  try {
    const res = await fetch(`${base}/api/sms/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        to: recipient,
        from: senderId,
        sms: input.message,
        type: "plain",
        channel: input.channel ?? "dnd",
        api_key: apiKey,
      }),
      signal: controller.signal,
    });

    if (res.status === 429) {
      const retry = Number(res.headers.get("retry-after") ?? "60");
      return { ok: false, error: "termii_rate_limited", retryAfterSeconds: Number.isFinite(retry) ? retry : 60 };
    }
    if (!res.ok) {
      // Redact the body: Termii echoing the request can include the phone.
      console.error(JSON.stringify({ ns: "termii", outcome: "http_error", status: res.status }));
      return { ok: false, error: `termii_http_${res.status}` };
    }

    const data = (await res.json().catch(() => ({}))) as {
      messageId?: unknown;
      data?: { id?: unknown } | null;
    };
    const id =
      (typeof data?.messageId === "string" && data.messageId) ||
      (typeof data?.data?.id === "string" && data.data.id) ||
      null;
    return { ok: true, providerMessageId: id };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { ok: false, error: "termii_timeout" };
    }
    console.error(JSON.stringify({ ns: "termii", outcome: "network_error" }));
    return { ok: false, error: "termii_network_error" };
  } finally {
    clearTimeout(timer);
  }
}