import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { kycDecide, supabaseAdmin } from "@/lib/wallet/store";
import { KYC_BUCKET } from "@/lib/wallet/kyc-evidence";

function verifyAdminPin(pin: string): boolean {
  const expected = process.env.ADMIN_WITHDRAWAL_PIN?.trim() ?? "";
  const actual = pin.trim();
  if (!expected || !actual) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * POST /api/admin/kyc/submissions/[id]/settle
 *
 * Approve or reject one pending KYC submission.
 *
 *   { action: "approve" }
 *   { action: "reject", reason: "The slip is unreadable — please re-upload." }
 *
 * hs86e_kyc_decide does the real work in ONE transaction: it closes the
 * submission row(s) AND moves wallets.kyc_status. Approving sets method
 * 'manual'; rejecting stores the reason, which the customer then sees instead
 * of a bare "needs attention".
 *
 * On a reject, any slip attached to the decided submissions is deleted from the
 * private bucket: keeping a rejected ID image is a liability with no upside.
 * That deletion is best-effort and never fails the request.
 *
 * Responses:
 *   200 { ok, kycStatus, submissionId, userId }
 *   400 invalid action / missing reason / bad id
 *   403 invalid PIN
 *   404 submission not found
 *   409 already decided
 *   503 database unavailable
 */
export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  const pin = req.headers.get("x-admin-pin") ?? "";
  if (!verifyAdminPin(pin)) {
    return NextResponse.json({ error: "Invalid admin PIN" }, { status: 403 });
  }

  const { id } = await context.params;
  if (!id || !/^[0-9a-fA-F-]{36}$/.test(id)) {
    return NextResponse.json({ error: "Invalid submission id" }, { status: 400 });
  }

  let body: { action?: string; reason?: string };
  try {
    body = (await req.json()) as { action?: string; reason?: string };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const action = body.action;
  if (action !== "approve" && action !== "reject") {
    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  }

  const reason = (body.reason ?? "").trim();
  if (action === "reject" && reason.length < 4) {
    return NextResponse.json(
      { error: "reason_required", message: "Give the customer a reason for the rejection." },
      { status: 400 },
    );
  }

  // With one shared PIN there is no real per-admin identity. Record that
  // honestly rather than inventing a name in the audit trail.
  const reviewedBy = "admin-pin";

  let result: Awaited<ReturnType<typeof kycDecide>>;
  try {
    result = await kycDecide(id, action, action === "reject" ? reason : null, reviewedBy);
  } catch {
    return NextResponse.json({ error: "Database unavailable" }, { status: 503 });
  }

  if (!result.ok) {
    const status =
      result.error === "submission_not_found"
        ? 404
        : result.error === "already_decided"
          ? 409
          : result.error === "reason_required"
            ? 400
            : 400;
    return NextResponse.json(
      { error: result.error ?? "Could not record the decision" },
      { status },
    );
  }

  // Rejected evidence is deleted; approved evidence is kept as the record that
  // justified a 'verified' wallet. Best-effort only.
  if (action === "reject") {
    const db = supabaseAdmin();
    if (db) {
      const { data } = await db
        .from("kyc_submissions")
        .select("document_path")
        .eq("user_id", result.userId ?? 0)
        .not("document_path", "is", null);
      const paths = (data ?? [])
        .map((r: { document_path: string | null }) => r.document_path)
        .filter((p): p is string => Boolean(p));
      if (paths.length > 0) {
        await db.storage.from(KYC_BUCKET).remove(paths).catch(() => undefined);
      }
    }
  }

  return NextResponse.json(
    {
      ok: true,
      kycStatus: result.kycStatus,
      kycMethod: result.kycMethod ?? null,
      submissionId: result.submissionId,
      userId: result.userId,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
