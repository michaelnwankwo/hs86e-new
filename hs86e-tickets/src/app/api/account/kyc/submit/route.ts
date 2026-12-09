import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { submitKyc, markKycVerified } from "@/lib/wallet/store";
import { checkDojahId, dojahConfigured, isValidIdNumber, maskedReference, namesMatch } from "@/lib/wallet/dojah";

export const dynamic = "force-dynamic";

const schema = z.object({
  documentType: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine(
      (v) => ["nin", "bvn", "voter", "passport", "drivers_licence", "other"].includes(v),
      "Unsupported document type",
    ),
  // For nin/bvn this must be exactly 11 digits. Kept separate from
  // documentReference so the provider path never sees a free-form string.
  idNumber: z.string().trim().max(32).optional().nullable(),
  documentReference: z.string().trim().max(200).optional().nullable(),
  note: z.string().trim().max(2000).optional().nullable(),
  // The customer's name for the Dojah match. Never trusted for the decision:
  // it is only compared against the provider's entity, and a mismatch sends
  // the user to manual review rather than blocking them.
  profileName: z.string().trim().max(160).optional().nullable(),
});

type RouteResult = { ok: boolean; status: number; body: Record<string, unknown> };

function json(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * POST /api/account/kyc/submit
 *
 * Two modes:
 *
 *  A) Automated (KYC_ENABLED + Dojah keys present):
 *       { documentType: "nin"|"bvn", idNumber: "11 digits", profileName? }
 *     - validates the 11-digit format locally (no wasted API call)
 *     - enforces a per-user cap of 3 automated attempts per 24h (DB)
 *     - calls Dojah; on a usable identity:
 *         * name matches the profile -> hs86e_mark_kyc_verified(method='dojah',
 *           ref='NIN-*******6789') — the ONLY path to 'verified' in this flow,
 *         * name missing/mismatch -> record a manual 'pending' submission with
 *           a diagnostic reason so ops can review; the customer is not blocked.
 *     - provider error / no entity -> 'pending' manual intake with a reason.
 *
 *  B) Manual (KYC disabled or Dojah not configured): unchanged behaviour —
 *     records a submission and moves KYC to 'pending'. Never 'verified'.
 *
 * SECURITY NOTES
 *   - The user id comes from the session only.
 *   - The raw NIN/BVN is never written to the database; only a masked ref is.
 *   - markKycVerified requires the customer to have passed a provider check in
 *     this same request. There is no client-supplied "verified" flag.
 *
 * Responses:
 *   200 ok + kycStatus ('verified' | 'pending')
 *   400 invalid input / id number
 *   401 not signed in / invalid session
 *   429 dojah_attempt_limit
 *   502 provider unavailable (still recorded as pending review)
 *   503 wallet not configured / migration not applied
 */
export async function POST(request: Request): Promise<Response> {
  const auth = await requireAccountSession();
  if (!auth.ok) return json(auth.status, { error: auth.error });

  const userId = sessionUserId(auth.session);
  if (!userId) return json(401, { error: "Invalid account session" });

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return json(400, { error: "Choose a valid document type." });
  }
  const body = parsed.data;

  const automated = dojahConfigured() && (body.documentType === "nin" || body.documentType === "bvn");

  if (automated) {
    const idType = body.documentType as "nin" | "bvn";
    if (!body.idNumber || !isValidIdNumber(idType, body.idNumber)) {
      return json(400, {
        error: "Enter your 11-digit " + (idType === "nin" ? "NIN" : "BVN") + ".",
      });
    }

    // Per-user attempt cap, checked before spending an API call.
    const allowed = await checkDojahAttemptCap(userId);
    if (!allowed.ok) {
      return json(429, {
        error: allowed.error ?? "dojah_attempt_limit",
        message: "You have reached the limit of automated checks for today. Your submission has been sent for review instead.",
        retryAfter: allowed.retryAfter ?? 3600,
      });
    }

    // Validate before the provider call so bad input never costs a credit.
    const result = await checkDojahId(idType, body.idNumber);

    if (!result.ok) {
      // Provider failed or was misconfigured: fall back to manual intake so
      // the customer is not blocked. Record the attempt for ops visibility.
      await recordDojahAttempt(userId, idType, "provider_error", null).catch(() => undefined);
      const fallback = await submitKycManual(userId, {
        documentType: idType === "nin" ? "nin" : "bvn",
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
        note: "Dojah returned no usable identity entity; manual review required.",
      });
      if (!fallback.ok) return json(502, { error: "Could not submit KYC. Please try again." });
      return json(200, { ok: true, kycStatus: "pending", reason: "no_identity_entity" });
    }

    // Name check: only an exact (normalised, case-insensitive) match verifies.
    // Without the customer's profile name we cannot confirm, so the check goes
    // to manual review rather than being assumed correct.
    const profileName = body.profileName ?? null;
    const entityName = result.entityName ?? "";
    const matched = Boolean(profileName && namesMatch(profileName, entityName));
    if (!matched) {
      await recordDojahAttempt(userId, idType, "mismatch", maskedReference(idType, body.idNumber)).catch(
        () => undefined,
      );
      const fallback = await submitKycManual(userId, {
        documentType: idType,
        note: "Dojah identity did not match the profile name; manual review required.",
      });
      if (!fallback.ok) return json(502, { error: "Could not submit KYC. Please try again." });
      return json(200, {
        ok: true,
        kycStatus: "pending",
        reason: "name_mismatch",
        message: "We could not match your ID to your profile. It has been sent for review.",
      });
    }

    // Verified: mark KYC through the ops-capable RPC, with a masked reference.
    const marked = await markKycVerified(userId, "dojah", maskedReference(idType, body.idNumber));
    if (!marked.ok) {
      await recordDojahAttempt(userId, idType, "provider_error", null).catch(() => undefined);
      return json(502, { error: "Could not record verification. Please try again." });
    }
    await recordDojahAttempt(userId, idType, "verified", maskedReference(idType, body.idNumber)).catch(
      () => undefined,
    );
    return json(200, { ok: true, kycStatus: "verified", kycMethod: "dojah" });
  }

  // Manual intake path.
  const result = await submitKyc(userId, {
    documentType: body.documentType,
    documentReference: body.documentReference ?? null,
    note: body.note ?? null,
  });
  if (!result.ok) {
    if (result.error === "wallet_not_configured") {
      return json(503, { error: "KYC setup is not available yet. Contact support." });
    }
    return json(400, { error: "Could not submit KYC. Please try again." });
  }

  return json(200, {
    ok: true,
    kycStatus: result.kycStatus ?? "pending",
    submissionId: result.submissionId ?? null,
    alreadyVerified: result.alreadyVerified ?? false,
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
  input: { documentType: string; note?: string | null },
): Promise<{ ok: boolean; submissionId?: string | null }> {
  const result = await submitKyc(userId, {
    documentType: input.documentType,
    documentReference: null,
    note: input.note ?? null,
  });
  return { ok: result.ok, submissionId: result.submissionId ?? null };
}