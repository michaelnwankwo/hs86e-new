/**
 * Currency + money normalization for WordPress/WooCommerce data.
 *
 * A WooCommerce store that switches its currency (USD → NGN) can keep stale
 * currency strings in the Store API payload / object cache, and some plugins
 * return a symbol (₦, $) or a blank value instead of an ISO-4217 code. The
 * wallet guard (`event.currency !== "NGN"`) then rejects a perfectly valid
 * Naira event. Everything that reaches checkout is normalized here so an
 * NGN/₦ event is recognised as NGN.
 */

const SYMBOLS: Record<string, string> = {
  "\u20A6": "NGN", // ₦
  N: "NGN",
  NAIRA: "NGN",
  NAIRAS: "NGN",
  NGR: "NGN",
  $: "USD",
  "US$": "USD",
  USD$: "USD",
  DOLLAR: "USD",
  DOLLARS: "USD",
  "\u00A3": "GBP", // £
  "\u20AC": "EUR", // €
  "\u20B5": "GHS",
  "GH\u20B5": "GHS",
  "GH\u00A2": "GHS",
  R: "ZAR",
  KSH: "KES",
  KES: "KES",
};

const ISO_CODE = /^[A-Z]{3}$/;

/**
 * Resolve a currency from a WooCommerce payload to an uppercase ISO code.
 * Symbols, names and blank values map to the fallback (NGN, the store default).
 * Unknown but well-formed codes are preserved — never silently re-denominated.
 */
export function normalizeCurrency(raw: unknown, fallback = "NGN"): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.normalize("NFKC").replace(/[\s\u00a0]+/g, "").toUpperCase();
  if (!cleaned) return fallback;
  const symbol = SYMBOLS[cleaned];
  if (symbol) return symbol;
  return ISO_CODE.test(cleaned) ? cleaned : fallback;
}

/** True when a currency resolves to Naira. */
export function isNaira(raw: unknown): boolean {
  return normalizeCurrency(raw, "") === "NGN";
}

/**
 * Parse a human/plugin formatted decimal amount: "1,500.00", "₦1 500",
 * "1.234,56", 2500. Returns NaN when no number is present.
 */
export function parseDecimalAmount(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw !== "string") return NaN;

  let text = raw
    .normalize("NFKC")
    .replace(/[\s\u00a0]/g, "")
    .replace(/[^0-9.,+-]/g, "");
  if (!text) return NaN;

  const lastComma = text.lastIndexOf(",");
  const lastDot = text.lastIndexOf(".");

  if (lastComma >= 0 && lastDot >= 0) {
    // "1.234,56" (decimal comma) vs "1,234.56" (decimal point).
    text = lastComma > lastDot ? text.replace(/\./g, "").replace(",", ".") : text.replace(/,/g, "");
  } else if (lastComma >= 0) {
    const decimals = text.length - lastComma - 1;
    text = decimals > 0 && decimals <= 2 ? text.replace(",", ".") : text.replace(/,/g, "");
  }

  const value = Number(text);
  return Number.isFinite(value) ? value : NaN;
}

/**
 * WooCommerce Store API returns prices as integer strings in *minor* units
 * ("25000" + currency_minor_unit 2 = ₦250.00). Cached or third-party payloads
 * sometimes return major units ("250.00"); those carry a separator and are
 * treated as major so a ₦1 tier never renders as ₦0.01.
 */
export function parseMinorAmount(raw: unknown, minorUnit: unknown): number {
  const value = parseDecimalAmount(raw);
  if (!Number.isFinite(value)) return 0;

  const unit =
    typeof minorUnit === "number" && Number.isInteger(minorUnit) && minorUnit >= 0 && minorUnit <= 3
      ? minorUnit
      : 2;
  if (unit === 0) return value;

  const text = typeof raw === "string" ? raw : String(raw);
  const looksMajor = typeof raw === "number" || /[.,]/.test(text);
  if (looksMajor) return value;
  return value / 10 ** unit;
}

/** Round a major-unit money value to 2 decimals without float drift. */
export function roundMoney(amount: number): number {
  return Math.round(amount * 100) / 100;
}
