/**
 * Nigerian phone normalisation (shared by the SMS/2FA routes and Termii).
 *
 * Accepted: 08031234567 (11 digits, leading 0), 8031234567 (10 digits),
 *           2348031234567 / +2348031234567 (13 digits, country code),
 *           002348031234567 (00 prefix), and formatted input like
 *           "0803 123 4567".
 * Rejected: any other length, non-Nigerian country codes, or a 234 prefix
 *           not followed by exactly 10 digits (avoids prefix duplication).
 *
 * Returns E.164 with a leading "+", e.g. "+2348031234567".
 */
export function toNigerianE164(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, "");
  if (!digits) return null;

  let n = digits;
  if (n.startsWith("00")) n = n.slice(2);

  if (n.startsWith("234")) {
    // Country code present: must be exactly 10 following digits.
    return /^234\d{10}$/.test(n) ? `+${n}` : null;
  }

  // Nigerian mobile numbers are 10 digits, optionally written with a leading 0.
  // If it already starts with 0 and is 11 digits, the 0 is the trunk prefix.
  if (n.startsWith("0")) {
    if (n.length !== 11) return null;
    n = `234${n.slice(1)}`;
  } else if (n.length === 10) {
    n = `234${n}`;
  } else {
    return null;
  }

  return /^234\d{10}$/.test(n) ? `+${n}` : null;
}

/** Last-4 masking for logs and UI. Never returns the full number. */
export function maskPhone(raw: string | null | undefined): string {
  const e164 = toNigerianE164(raw ?? "");
  if (!e164) return "***";
  return `${e164.slice(0, -4)}***${e164.slice(-4)}`;
}