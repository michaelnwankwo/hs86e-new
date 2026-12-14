import { NextResponse } from "next/server";
import { getNgBanks } from "@/services/payments/banks";

export const dynamic = "force-dynamic";

/**
 * Public bank catalogue for the withdrawal picker.
 *
 * The Flutterwave secret key is read on the server only; the browser receives
 * nothing but `{ code, name }` pairs, which are public information anyway.
 *
 * Availability: no account session is required. The list is identical for every
 * visitor, contains no personal data, and gating it behind auth would mean a
 * customer who is mid-withdrawal gets an empty dropdown if their session
 * expires. The heavy lifting (caching, rate of upstream calls) is handled
 * inside `getNgBanks`, so this endpoint cannot be used to hammer Flutterwave.
 */
export async function GET() {
  const { banks, live } = await getNgBanks();

  return NextResponse.json(
    {
      banks,
      // `live: false` is not an error — it means the curated fallback is in use.
      live,
      count: banks.length,
    },
    {
      headers: {
        // Cache at the edge for an hour, let it serve stale for a day while
        // revalidating. Matches the 12h in-process TTL without hammering origin.
        "Cache-Control": "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400",
      },
    },
  );
}
