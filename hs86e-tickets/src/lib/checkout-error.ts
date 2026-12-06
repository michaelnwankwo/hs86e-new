/**
 * Checkout failures that carry a machine-readable code and an HTTP status.
 *
 * `/api/checkout` used to answer every unexpected throw with the same generic
 * "Checkout is temporarily unavailable" banner, which hid the real cause
 * (a broken wallet RPC, a WordPress credential rejection, an unsupported
 * currency, …). Known failures are raised as CheckoutError with a diagnostic
 * code; only genuinely unexpected throws fall back to the generic banner.
 */
export class CheckoutError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: string;

  constructor(status: number, code: string, message: string, detail?: string) {
    super(message);
    this.name = "CheckoutError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

const SECRET_PATTERNS: RegExp[] = [
  /\b(?:ck|cs|sk|pk)_(?:test_|live_)?[A-Za-z0-9]{6,}/g,
  /\bconsumer_(?:key|secret)=[^&\s]+/gi,
  /\bBearer\s+[A-Za-z0-9._-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /\bFLWSECK[-_A-Za-z0-9]+/gi,
  /\bsb_secret_[A-Za-z0-9_-]+/gi,
  /\bservice_role[^,;\s]*/gi,
];

/**
 * Short, redacted description of an upstream error for the response body and
 * server log. Never returns a credential even if the provider echoes one.
 */
export function safeDetail(error: unknown, max = 280): string | undefined {
  const raw =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (!raw) return undefined;
  let text = raw;
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, "[redacted]");
  text = text.replace(/\s+/g, " ").trim();
  return text.slice(0, max) || undefined;
}

/** HTTP status attached by the WordPress/WooCommerce axios wrapper, if any. */
export function upstreamStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown })?.status;
  return typeof status === "number" ? status : undefined;
}
