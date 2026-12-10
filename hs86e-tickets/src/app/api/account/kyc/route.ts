import { NextResponse } from "next/server";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { getKycState, getLatestKycSubmission } from "@/lib/wallet/store";

export const dynamic = "force-dynamic";

/**
 * GET /api/account/kyc
 * Returns the signed-in customer's KYC/2FA state so the Account page can show
 * a "Verify ID" prompt and a Phone & 2FA setup panel.
 *
 * Read-only. No secret material (TOTP seed, hashes) is ever returned — only
 * booleans such as whether a TOTP secret exists.
 */
export async function GET() {
  const auth = await requireAccountSession();
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "no-store" } },
    );
  }
  const userId = sessionUserId(auth.session);
  if (!userId) {
    return NextResponse.json({ error: "Invalid account session" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }

  const kyc = await getKycState(userId);
  if (!kyc) {
    return NextResponse.json({ error: "Wallet is not ready" }, { status: 409, headers: { "Cache-Control": "no-store" } });
  }

  // The newest submission, so the card can show which ID is on file and
  // whether a slip was attached — without ever exposing the raw number or a
  // document URL. Failures here must not break the whole panel.
  const latest = await getLatestKycSubmission(userId).catch(() => null);

  return NextResponse.json(
    {
      ok: true,
      kycStatus: kyc.kycStatus,
      kycVerifiedAt: kyc.kycVerifiedAt,
      kycRejectedAt: kyc.kycRejectedAt ?? null,
      // Shown verbatim to the customer when status is 'rejected'.
      kycRejectionReason: kyc.kycRejectionReason ?? null,
      kycSubmission: latest
        ? {
            id: latest.id,
            idType: latest.idType,
            // Masked form only, e.g. "NIN-*******6789".
            idReference: latest.idReference,
            hasDocument: latest.hasDocument,
            status: latest.status,
            submittedAt: latest.submittedAt,
            reviewedAt: latest.reviewedAt,
          }
        : null,
      phoneE164: kyc.phoneE164,
      phoneVerifiedAt: kyc.phoneVerifiedAt,
      twoFaMethod: kyc.twoFaMethod,
      require2faOnDeposits: kyc.require2faOnDeposits,
      hasTotpSecret: kyc.hasTotpSecret,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
