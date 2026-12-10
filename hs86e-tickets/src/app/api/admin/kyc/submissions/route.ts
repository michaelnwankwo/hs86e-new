import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { kycPendingQueue, supabaseAdmin } from "@/lib/wallet/store";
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
 * GET /api/admin/kyc/submissions
 *
 * The KYC review queue. Same x-admin-pin gate as the withdrawal endpoints —
 * this deliberately reuses the existing admin auth rather than inventing a
 * second scheme, even though a shared PIN means no per-admin attribution.
 *
 * Document access: each row with a slip gets a 5-minute signed URL. The bucket
 * is private (`public = false`), so this signed URL is the ONLY way to read a
 * slip, and it expires. Rows without a document return documentUrl: null.
 *
 * Never returned: the raw NIN/BVN. Only the masked reference that the customer
 * route already persisted (e.g. "NIN-*******6789").
 */
export async function GET(req: Request) {
  const pin = req.headers.get("x-admin-pin") ?? "";
  if (!verifyAdminPin(pin)) {
    return NextResponse.json({ error: "Invalid admin PIN" }, { status: 403 });
  }

  const url = new URL(req.url);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 200);
  const offset = Math.max(Number(url.searchParams.get("offset") ?? 0) || 0, 0);

  let queue: Awaited<ReturnType<typeof kycPendingQueue>>;
  try {
    queue = await kycPendingQueue(limit, offset);
  } catch {
    return NextResponse.json({ error: "Could not load the KYC queue" }, { status: 503 });
  }

  const db = supabaseAdmin();
  const rows = await Promise.all(
    queue.rows.map(async (row) => {
      let documentUrl: string | null = null;
      if (row.documentPath && db) {
        const { data } = await db.storage.from(KYC_BUCKET).createSignedUrl(row.documentPath, 300);
        documentUrl = data?.signedUrl ?? null;
      }
      return { ...row, documentUrl };
    }),
  );

  return NextResponse.json(
    { submissions: rows, count: rows.length },
    { headers: { "Cache-Control": "no-store" } },
  );
}
