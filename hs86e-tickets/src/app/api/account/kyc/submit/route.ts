import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { submitKyc, markKycVerified } from "@/lib/wallet/store";
import { checkDojahId, dojahConfigured, isValidIdNumber, maskedReference, namesMatch } from "@/lib/wallet/dojah";
import { buildEvidence } from "@/lib/wallet/kyc-evidence";

export const dynamic = "force-dynamic";

/**
 * Customer KYC submission.
 *
 * EVIDENCE RULE (the accidental-click fix)
 *   A submission must carry at least one piece of evidence:
 *     - a valid 11-digit NIN or BVN, and/or
 *     - an uploaded slip already stored in the private kyc-documents bucket.
 *   The old client posted { documentType: "other" } with nothing else, which
 *   wrote an empty row and flipped the wallet to 'pending' on a single stray
 *   click. 'other' is no longer an accepted type, and the DB function
 *   (hs86e_submit_kyc) independently refuses a request with no evidence, so a
 *   future caller cannot regress this.
 *
 * IDENTITY BINDING
 *   The name used for the Dojah match comes from the session
 *   (requireAccountSession → session.user.name), never from the request body.
 *   The body used to carry `profileName`, which meant anyone who knew an
 *   11-digit NIN and its registered name could auto-verify against somebody
 *   else's identity. There is no client-supplied field for it any more.
 *
 * MASKED REFERENCES
 *   The raw number is never persisted. Even when Dojah is disabled the masked
 *   reference ("NIN-*******6789") is stored, so ops can see which ID was
 *   offered instead of receiving an evidence-free row.
 *
 * Responses:
 *   200 ok + kycStatus ('verified' | 'pending')
 *   400 invalid input / no evidence / bad id number
 *   401 not signed in
 *   429 dojah_attempt_limit
 *   502 provider unavailable (submission still recorded for review)
 *   503 wallet not configured
 */
const schema = z.object({
  documentType: z.enum(["nin", "bvn"]),
  // Raw 11 digits, optional when a slip is attached. Kept separate from the
  // stored reference so the provider path never sees a free-form string.
  idNumber: z
    .string()
    .trim()
    .max(32)
    .optional()
    .nullable()
    .transform((v) => (v ? v.replace(/\D/g, "") : "")),
  // Object path returned by POST /api/account/kyc/upload. Shape-checked again
  // in SQL against the caller's own user id.
  documentPath: z.string().trim().max(200).optional().nullable(),
  documentMime: z.string().trim().max(100).optional().nullable(),
  documentBytes: z.number().int().positive().max(8 * 1024 * 1024).optional().nullable(),
  note: z.string().trim().max(2000).optional().nullable(),
});

function json(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request): Promise<Response> {
  const auth = await requireAccountSession();
  if (!auth.ok) return json(auth.status, { error: auth.error });

  const userId = sessionUserId(auth.session);
  if (!userId) return json(401, { error: "Invalid account session" });

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return json(400, {
      error: "unsupported_document_type",
      message: "Choose NIN or BVN, then enter your number or upload a slip.",
    });
  }
  const body = parsed.data;
  const idType = body.documentType;
  const idLabel = idType === "nin" ? "NIN" : "BVN";

  // ---- Evidence assembly -------------------------------------------------
  const hasNumber = Boolean(body.idNumber);
  if (hasNumber && !isValidIdNumber(idType, body.idNumber ?? "")) {
    return json(400, {
      error: "invalid_id_number",
      message: `Enter your 11-digit ${idLabel}.`,
    });
  }

  const documentPath = body.documentPath ?? null;
  if (documentPath) {
    // Cheap shape check here; the authoritative ownership check is in SQL.
    if (!documentPath.startsWith(`${userId}/`)) {
      return json(400, { error: "invalid_document_path", message: "That document could not be attached." });
    }
  }

  if (!hasNumber && !documentPath) {
    return json(400, {
      error: "no_evidence",
      message: `Enter your 11-digit ${idLabel} or upload a photo of your slip, then try again.`,
    });
  }

  // The masked reference is stored either way — including when Dojah is off.
  const evidence = hasNumber ? buildEvidence(idType, body.idNumber ?? "") : null;
  const maskedRef = evidence?.idReference ?? null;

  const documentFields = {
    documentPath,
    documentMime: body.documentMime ?? null,
    documentBytes: body.documentBytes ?? null,
  };

  // ---- Path A: automated provider check --------------------------------
  // Only attempted when a number was supplied AND the provider is configured.
  const automated = dojahConfigured() && Boolean(evidence);

  if (automated && evidence) {
    const allowed = await checkDojahAttemptCap(userId);
    if (!allowed.ok) {
      // Over the cap: fall back to the manual queue rather than dead-ending
      // the customer. The reason is recorded so ops know why it is there.
      const fallback = await submitKycManual(userId, {
        documentType: idType,
        idType,
        idReference: maskedRef,
        ...documentFields,
        note: `Automated check cap reached; manual review required.`,
      });
      if (!fallback.ok) return json(502, { error: "Could not submit KYC. Please try again." });
      return json(200, {
        ok: true,
        kycStatus: "pending",
        submissionId: fallback.submissionId ?? null,
        reason: "dojah_attempt_limit",
        message: "You have reached today's limit of automated checks, so your submission has been sent for review.",
      });
    }

    const result = await checkDojahId(idType, evidence.idDigits);

    if (!result.ok) {
      await recordDojahAttempt(userId, idType, "provider_error", null).catch(() => undefined);
      const fallback = await submitKycManual(userId, {
        documentType: idType,
        idType,
        idReference: maskedRef,
        ...documentFields,
        note: `Dojah ${result.error}; manual review required.`,
      });
      if (!fallback.ok) return json(502, { error: "Could not submit KYC. Please try again." });
      return json(200, {
        ok: true,
        kycStatus: "pending",
        submissionId: fallback.submissionId ?? null,
        reason: "provider_unavailable",
      });
    }

    if (!result.verified) {
      await recordDojahAttempt(userId, idType, "provider_error", null).catch(() => undefined);
      const fallback = await submitKycManual(userId, {
        documentType: idType,
        idType,
        idReference: maskedRef,
        ...documentFields,
        note: "Dojah returned no usable identity entity; manual review required.",
      });
      if (!fallback.ok) return json(502, { error: "Could not submit KYC. Please try again." });
      return json(200, { ok: true, kycStatus: "pending", reason: "no_identity_entity" });
    }

    // Name match against the SESSION name — never a body field.
    const profileName = auth.session.user.name;
    const entityName = result.entityName ?? "";
    const matched = Boolean(profileName && namesMatch(profileName, entityName));
    if (!matched) {
      await recordDojahAttempt(userId, idType, "mismatch", maskedRef).catch(() => undefined);
      const fallback = await submitKycManual(userId, {
        documentType: idType,
        idType,
        idReference: maskedRef,
        ...documentFields,
        note: "Dojah identity did not match the account name; manual review required.",
      });
      if (!fallback.ok) return json(502, { error: "Could not submit KYC. Please try again." });
      return json(200, {
        ok: true,
        kycStatus: "pending",
        reason: "name_mismatch",
        message: "We could not match that ID to your account name. It has been sent for review.",
      });
    }

    const marked = await markKycVerified(userId, "dojah", maskedRef ?? "");
    if (!marked.ok) {
      await recordDojahAttempt(userId, idType, "provider_error", null).catch(() => undefined);
      return json(502, { error: "Could not record verification. Please try again." });
    }
    await recordDojahAttempt(userId, idType, "verified", maskedRef).catch(() => undefined);
    return json(200, { ok: true, kycStatus: "verified", kycMethod: "dojah" });
  }

  // ---- Path B: manual intake (KYC_ENABLED off, or slip only) ------------
  const result = await submitKycManual(userId, {
    documentType: idType,
    idType: evidence ? idType : null,
    idReference: maskedRef,
    ...documentFields,
    note: body.note ?? null,
  });
  if (!result.ok) {
    if (result.error === "wallet_not_configured") {
      return json(503, { error: "KYC setup is not available yet. Contact support." });
    }
    if (result.error === "no_evidence") {
      return json(400, {
        error: "no_evidence",
        message: `Enter your 11-digit ${idLabel} or upload a photo of your slip.`,
      });
    }
    if (result.error === "unmasked_reference" || result.error === "invalid_evidence") {
      return json(400, { error: "invalid_id_number", message: `Enter your 11-digit ${idLabel}.` });
    }
    if (result.error === "invalid_document_path" || result.error === "invalid_document_mime" || result.error === "invalid_document_size") {
      return json(400, { error: "invalid_document", message: "That document could not be accepted. Try another file." });
    }
    return json(400, { error: "Could not submit KYC. Please try again." });
  }

  return json(200, {
    ok: true,
    kycStatus: result.kycStatus ?? "pending",
    submissionId: result.submissionId ?? null,
    alreadyVerified: result.alreadyVerified ?? false,
    // Tells the UI whether a human will now look at this.
    manualReview: true,
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type AttemptResult = { ok: boolean; error?: string; retryAfter?: number };

async function checkDojahAttemptCap(userId: number): Promise<AttemptResult> {
  const { supabaseAdmin } = await import("@/lib/wallet/store");
  const db = supabaseAdmin();
  if (!db) return { ok: false, error: "wallet_not_configured" };
  const { data, error } = await db.rpc("hs86e_dojah_attempt_allowed", { p_user_id: userId });
  if (error) return { ok: false, error: "attempt_check_failed" };
  const row = data as { ok: boolean; error?: string; retryAfter?: number } | null;
  return { ok: row?.ok === true, error: row?.error, retryAfter: row?.retryAfter };
}

async function recordDojahAttempt(
  userId: number,
  idType: "nin" | "bvn",
  outcome: "verified" | "mismatch" | "provider_error" | "rate_limited",
  providerRef: string | null,
): Promise<void> {
  const { supabaseAdmin } = await import("@/lib/wallet/store");
  const db = supabaseAdmin();
  if (!db) return;
  await db.rpc("hs86e_dojah_record_attempt", {
    p_user_id: userId,
    p_id_type: idType,
    p_outcome: outcome,
    p_provider_ref: providerRef,
  });
}

async function submitKycManual(
  userId: number,
  input: {
    documentType: "nin" | "bvn";
    idType: "nin" | "bvn" | null;
    idReference: string | null;
    documentPath: string | null;
    documentMime: string | null;
    documentBytes: number | null;
    note?: string | null;
  },
): Promise<{
  ok: boolean;
  error?: string;
  submissionId?: string | null;
  kycStatus?: "unverified" | "pending" | "verified" | "rejected";
  alreadyVerified?: boolean;
}> {
  const result = await submitKyc(userId, {
    // Always "nin" or "bvn" — the customer's choice in the modal. The old
    // catch-all "other" (which carried no evidence) is gone.
    documentType: input.documentType,
    documentReference: input.idReference,
    idType: input.idType,
    idReference: input.idReference,
    documentPath: input.documentPath,
    documentMime: input.documentMime,
    documentBytes: input.documentBytes,
    note: input.note ?? null,
  }).catch((err: unknown) => ({
    ok: false as const,
    error: err instanceof Error ? err.message : "submit_failed",
  }));
  return {
    ok: result.ok,
    error: "error" in result ? result.error : undefined,
    submissionId: "submissionId" in result ? result.submissionId ?? null : null,
    kycStatus: "kycStatus" in result ? result.kycStatus : undefined,
    alreadyVerified: "alreadyVerified" in result ? result.alreadyVerified : undefined,
  };
}
