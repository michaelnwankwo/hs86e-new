/**
 * Transactional email transport (Resend).
 *
 * Server-only. NEVER import from a client component.
 *
 * Contract:
 *  - sendEmail() NEVER throws and never returns a rejected promise. A payment
 *    that has already settled must not fail (or 500 to Flutterwave/Stripe)
 *    because an email provider is slow, rate limited or misconfigured.
 *  - Failures are returned as a structured `code` and logged as one
 *    grep-friendly JSON line (`ns: "email"`).
 *  - The API key is never logged. Recipient addresses are masked in logs.
 *
 * The project already sends transfer emails through Resend
 * (src/services/notify/transfer-mail.ts); this module is the shared client so
 * every email path uses the same sender, timeout and error shape.
 */
import { getEnvSafe } from "@/lib/env";

const RESEND_ENDPOINT = "https://api.resend.com/emails";
/**
 * Resend's own p99 is a few hundred ms; this cap only matters when the provider
 * hangs. Two emails are sent during settlement (receipt + tickets), so the worst
 * case adds 2 × this to a checkout or webhook response.
 */
const SEND_TIMEOUT_MS = 5_000;
const FALLBACK_FROM = "HS86E Tickets <tickets@hotsince86ent.com>";

export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  /**
   * Forwarded to Resend as Idempotency-Key. Our own database claim is the
   * real guard; this is a second line of defence inside the provider retry
   * window.
   */
  idempotencyKey?: string;
}

export type SendEmailResult =
  | { ok: true; id: string | null }
  | { ok: false; code: string; message: string };

/** The envelope sender. EMAIL_FROM wins; RESEND_FROM is the legacy name. */
export function fromAddress(): string {
  const env = getEnvSafe();
  return env.EMAIL_FROM || env.RESEND_FROM || FALLBACK_FROM;
}

/** True when a Resend key is present. Absence is a skip, never an error. */
export function emailConfigured(): boolean {
  const key = getEnvSafe().RESEND_API_KEY;
  return typeof key === "string" && key.trim().length > 8;
}

export function logEmail(outcome: string, fields: Record<string, unknown> = {}) {
  try {
    console.log(JSON.stringify({ ns: "email", outcome, ...fields }));
  } catch {
    // Logging must never be the thing that breaks a settlement.
  }
}

/** `ada@example.com` -> `a***@example.com` — enough to debug, nothing to leak. */
export function maskEmail(address: string): string {
  const value = (address || "").trim();
  const at = value.lastIndexOf("@");
  if (at <= 0) return value ? "***" : "";
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const head = local.slice(0, 1);
  return `${head}***@${domain}`;
}

export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const to = (input.to || "").trim();
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    logEmail("skipped", { code: "invalid_recipient", to: maskEmail(to) });
    return { ok: false, code: "invalid_recipient", message: "Recipient address is missing or malformed" };
  }

  if (!emailConfigured()) {
    logEmail("skipped", { code: "email_not_configured", to: maskEmail(to), subject: input.subject });
    return {
      ok: false,
      code: "email_not_configured",
      message: "RESEND_API_KEY is not set",
    };
  }

  const env = getEnvSafe();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
        ...(input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey.slice(0, 255) } : {}),
      },
      body: JSON.stringify({
        from: fromAddress(),
        to: [to],
        subject: input.subject,
        html: input.html,
        text: input.text,
        ...(input.replyTo ? { reply_to: input.replyTo } : {}),
      }),
      signal: controller.signal,
    });

    const raw = await res.text().catch(() => "");
    if (!res.ok) {
      // Resend answers {"statusCode":422,"name":"validation_error","message":"..."}.
      // Keep only the short machine fields — never echo the key or the payload.
      let name = "";
      let message = "";
      try {
        const parsed = JSON.parse(raw) as { name?: string; message?: string };
        name = String(parsed.name ?? "");
        message = String(parsed.message ?? "");
      } catch {
        message = raw.slice(0, 160);
      }
      const code = `resend_http_${res.status}${name ? `_${name}` : ""}`.slice(0, 80);
      logEmail("failed", { code, to: maskEmail(to), httpStatus: res.status, message: message.slice(0, 200) });
      return { ok: false, code, message: message.slice(0, 200) || `Resend returned ${res.status}` };
    }

    let id: string | null = null;
    try {
      id = (JSON.parse(raw) as { id?: string }).id ?? null;
    } catch {
      id = null;
    }
    logEmail("sent", { to: maskEmail(to), id, subject: input.subject });
    return { ok: true, id };
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    const code = aborted ? "resend_timeout" : "resend_network_error";
    const message = err instanceof Error ? err.message : String(err);
    logEmail("failed", { code, to: maskEmail(to), message: message.slice(0, 200) });
    return { ok: false, code, message: message.slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------------------------------------------------------------------
 * Formatting helpers shared by every template.
 * ------------------------------------------------------------------------- */

const CURRENCY_ALIASES: Record<string, string> = {
  "₦": "NGN",
  NGN: "NGN",
  NAIRA: "NGN",
  $: "USD",
  USD: "USD",
  "£": "GBP",
  GBP: "GBP",
  "€": "EUR",
  EUR: "EUR",
  "GH₵": "GHS",
  GHS: "GHS",
};

function isoCurrency(raw: string | null | undefined, fallback = "NGN"): string {
  const key = (raw || "").normalize("NFKC").replace(/\s+/g, "").toUpperCase();
  if (CURRENCY_ALIASES[key]) return CURRENCY_ALIASES[key];
  return /^[A-Z]{3}$/.test(key) ? key : fallback;
}

/** "₦12,500.00" / "$25.00" — symbol-led, the way the app renders prices. */
export function formatMoney(amount: number, currency: string | null | undefined): string {
  const code = isoCurrency(currency);
  const value = Number.isFinite(amount) ? amount : 0;
  try {
    return new Intl.NumberFormat(code === "NGN" ? "en-NG" : "en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value);
  } catch {
    return `${code} ${value.toFixed(2)}`;
  }
}

/** Naira minor units (wallet) -> major units. */
export function minorToMajor(minor: number | null | undefined): number {
  const value = Number(minor);
  return Number.isFinite(value) ? value / 100 : 0;
}

/** Event/paid timestamps are West Africa Time (Lagos) unless stated. */
export function formatDateTime(value: string | Date | null | undefined, timeZone = "Africa/Lagos"): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return `${new Intl.DateTimeFormat("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone,
    }).format(date)} ${timeZone === "Africa/Lagos" ? "WAT" : timeZone}`;
  } catch {
    return date.toISOString();
  }
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
