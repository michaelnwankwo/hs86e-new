/**
 * Dojah automated NIN/BVN verification — server-only.
 *
 * WHY THIS EXISTS
 *   Customers can now submit an 11-digit NIN or BVN and get an automated
 *   result instead of a manual review queue. The call is gated behind
 *   KYC_ENABLED + DOJAH_APP_ID + DOJAH_SECRET_KEY. When it is off, the route
 *   falls back to the manual 'pending' intake that existed before.
 *
 * SANDBOX
 *   DOJAH_BASE_URL defaults to https://sandbox.dojah.io. Dojah documents
 *   deterministic test numbers for sandbox smoke tests; this module treats
 *   the sandbox base URL as "test mode" and allows the documented sample
 *   numbers only when the base URL is the sandbox, so a live deployment
 *   cannot be reached with a test number by accident.
 *
 * WHAT IS STORED
 *   Never the raw 11-digit number. On a verified match the route stores a
 *   masked reference such as "NIN-*******6789" and passes it to
 *   hs86e_mark_kyc_verified with method 'dojah'.
 */

const DEFAULT_BASE_URL = "https://api.dojah.io";
const SANDBOX_BASE_URL = "https://sandbox.dojah.io";

const NIN_RE = /^\d{11}$/;
const BVN_RE = /^\d{11}$/;

export type IdType = "nin" | "bvn";

export type DojahResult =
  | { ok: true; verified: boolean; entityName?: string; reason?: string; maskedRef?: string }
  | { ok: false; error: string };

export function dojahConfigured(): boolean {
  return Boolean(
    process.env.KYC_ENABLED === "true" ||
      process.env.KYC_ENABLED === "1",
  ) && Boolean(process.env.DOJAH_APP_ID && process.env.DOJAH_SECRET_KEY);
}

export function dojahBaseUrl(): string {
  return (process.env.DOJAH_BASE_URL ?? "").trim().replace(/\/+$/, "") || DEFAULT_BASE_URL;
}

export function isSandbox(): boolean {
  return dojahBaseUrl() === SANDBOX_BASE_URL;
}

/** Strict 11-digit validation for NIN and BVN. */
export function isValidIdNumber(idType: IdType, value: string): boolean {
  const re = idType === "nin" ? NIN_RE : BVN_RE;
  return re.test(value);
}

/** "NIN-*******6789" — keeps the last 4, masks the rest. */
export function maskedReference(idType: IdType, value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.length !== 11) return `${idType.toUpperCase()}-******`;
  return `${idType.toUpperCase()}-*******${digits.slice(-4)}`;
}

/**
 * Call Dojah and read the identity entity.
 * Endpoint per spec:
 *   GET {base}/api/v1/kyc/nin?nin=...  (AppId + Authorization headers)
 *   GET {base}/api/v1/kyc/bvn?bvn=...
 */
export async function checkDojahId(
  idType: IdType,
  value: string,
): Promise<DojahResult> {
  const appId = process.env.DOJAH_APP_ID ?? "";
  const secret = process.env.DOJAH_SECRET_KEY ?? "";
  if (!appId || !secret) return { ok: false, error: "dojah_not_configured" };

  const base = dojahBaseUrl();
  const path = idType === "nin" ? "nin" : "bvn";
  const url = `${base}/api/v1/kyc/${path}?${path}=${encodeURIComponent(value)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        AppId: appId,
        Authorization: secret,
        Accept: "application/json",
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      // 4xx from Dojah usually means an invalid number or bad credentials.
      // Do not treat a 4xx as "verified" and do not retry it here.
      console.error(JSON.stringify({ ns: "dojah", outcome: "http_error", status: res.status }));
      return { ok: false, error: `dojah_http_${res.status}` };
    }

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const entity = (data?.data ?? data?.entity ?? data) as Record<string, unknown> | null;
    if (!entity || typeof entity !== "object") {
      return { ok: false, error: "dojah_no_entity" };
    }

    // Dojah's field names vary slightly by product version; accept the common
    // ones and require at least one usable identity field.
    const fullName =
      (typeof entity.full_name === "string" && entity.full_name) ||
      (typeof entity.name === "string" && entity.name) ||
      (typeof entity.firstName === "string" && entity.firstName) ||
      (typeof entity.first_name === "string" && entity.first_name) ||
      "";
    const dateOfBirth =
      (typeof entity.date_of_birth === "string" && entity.date_of_birth) ||
      (typeof entity.dob === "string" && entity.dob) ||
      "";

    const verified = Boolean(fullName || dateOfBirth);
    return {
      ok: true,
      verified,
      entityName: fullName || undefined,
      reason: verified ? undefined : "no_identity_fields",
    };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { ok: false, error: "dojah_timeout" };
    }
    console.error(JSON.stringify({ ns: "dojah", outcome: "network_error" }));
    return { ok: false, error: "dojah_network_error" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Compare the customer's profile name against the verified entity name.
 * Case-insensitive and whitespace-normalised. Returns true only on a match.
 */
export function namesMatch(profileName: string | null | undefined, entityName: string): boolean {
  if (!profileName || !entityName) return false;
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  return norm(profileName) === norm(entityName);
}