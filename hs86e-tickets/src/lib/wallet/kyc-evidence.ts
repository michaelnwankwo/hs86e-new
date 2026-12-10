/**
 * Server-only KYC evidence helpers.
 *
 * WHY THIS EXISTS
 *   The Verify ID modal accepts two kinds of evidence: a typed 11-digit NIN/BVN
 *   and an optional slip/document upload. Both the customer submit route and
 *   the upload route need the same rules (what counts as evidence, what a
 *   document path looks like, which MIME types and sizes are allowed), so the
 *   rules live here once instead of drifting between routes.
 *
 * WHAT IS NEVER STORED
 *   The raw 11-digit number. Callers persist `maskedReference()` output only
 *   (e.g. "NIN-*******6789"); the raw value exists in memory long enough to
 *   call Dojah and is then dropped.
 */

import { maskedReference, type IdType } from "@/lib/wallet/dojah";

/** Private Storage bucket for ID slips. `public = false` in the migration. */
export const KYC_BUCKET = "kyc-documents";

/**
 * 4 MiB, not 5.
 *
 * Netlify runs API routes as synchronous functions with a 6 MB buffered
 * payload ceiling, and binary bodies travel base64-encoded (+33%). A 5 MB
 * limit therefore passes locally and fails intermittently in production.
 */
export const KYC_MAX_BYTES = 4 * 1024 * 1024;

/** Extension per accepted MIME type. The extension is derived, never trusted. */
export const KYC_ALLOWED_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

export type KycEvidence = {
  idType: IdType;
  /** Raw digits — used for the provider call only, never persisted. */
  idDigits: string;
  /** "NIN-*******6789" — the only form that reaches the database. */
  idReference: string;
};

/** Strict 11-digit NIN/BVN. Kept in step with dojah.isValidIdNumber. */
export function isValidIdDigits(value: string): boolean {
  return /^\d{11}$/.test(value);
}

/**
 * Build the masked evidence record for a typed number.
 * Returns null when the value is not a valid 11-digit number, so a caller can
 * treat "no number" and "bad number" identically when a slip is present.
 */
export function buildEvidence(idType: IdType, rawValue: string): KycEvidence | null {
  const digits = rawValue.replace(/\D/g, "");
  if (!isValidIdDigits(digits)) return null;
  return { idType, idDigits: digits, idReference: maskedReference(idType, digits) };
}

/**
 * Object path for a user's slip: "<userId>/<uuid>.<ext>".
 *
 * The `<userId>/` prefix is load-bearing: hs86e_submit_kyc rejects any document
 * path that does not start with the caller's own id, so a crafted submit body
 * cannot attach somebody else's object to its own submission.
 */
export function kycDocumentPath(userId: number, uuid: string, mime: string): string {
  const ext = KYC_ALLOWED_MIME[mime] ?? "bin";
  return `${userId}/${uuid}.${ext}`;
}

/**
 * Verify the bytes are really the type the client claimed.
 *
 * `file.type` comes from the browser and is trivially spoofed, so a PDF-only
 * policy enforced on that header alone is decorative. Magic-byte sniffing is
 * cheap and closes the "rename a .zip to .pdf" hole.
 */
export function sniffMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return "application/pdf";
  }
  return null;
}

/** Human label for a document type, for notes and admin display. */
export function documentTypeFor(idType: IdType): "nin" | "bvn" {
  return idType;
}
