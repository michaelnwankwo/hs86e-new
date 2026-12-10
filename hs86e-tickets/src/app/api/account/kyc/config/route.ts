import { NextResponse } from "next/server";
import { requireAccountSession } from "@/lib/account-session";
import { dojahConfigured } from "@/lib/wallet/dojah";

export const dynamic = "force-dynamic";

/**
 * GET /api/account/kyc/config
 *
 * Tells the Verify ID modal whether an 11-digit number will be checked
 * instantly (Dojah live) or queued for manual review. Purely presentational:
 * only the button copy and the supporting sentence change. No keys, no
 * provider internals and nothing about the signed-in customer are returned.
 *
 * The submit route independently decides what actually happens, so a stale or
 * spoofed response here can never change behaviour — only wording.
 */
export async function GET() {
  const auth = await requireAccountSession();
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const autoVerify = dojahConfigured();

  return NextResponse.json(
    {
      ok: true,
      autoVerify,
      // What the customer can expect from a valid number right now.
      numberMode: autoVerify ? "instant" : "review",
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
