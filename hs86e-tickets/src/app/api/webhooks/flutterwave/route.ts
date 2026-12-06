import { NextResponse } from "next/server";
import { handleFlutterwaveWebhook } from "@/lib/payments/flw-webhook";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Flutterwave webhook - legacy ticket-order URL.
 *
 * Kept so an existing dashboard URL keeps working, but it no longer rejects
 * wallet top-ups: it delegates to the same dispatcher as
 * `/api/webhooks/flutterwave-wallet`, which routes by `tx_ref`
 * (`hs86e-<orderId>-…` = order, `WLT-DEPOSIT-…` = wallet).
 */
export async function POST(request: Request) {
  try {
    return await handleFlutterwaveWebhook(request, "webhooks/flutterwave");
  } catch (err) {
    console.error("[hs86e] /api/webhooks/flutterwave recovered from unexpected failure:", err);
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
  }
}

export async function GET() {
  return NextResponse.json(
    { ok: true, service: "flutterwave-webhook", accepts: ["POST"], canonicalUrl: "/api/webhooks/flutterwave" },
    { status: 200, headers: { "cache-control": "no-store", "x-hs86e-webhook": "flutterwave" } },
  );
}

export async function HEAD() {
  return new NextResponse(null, {
    status: 200,
    headers: { "cache-control": "no-store", "x-hs86e-webhook": "flutterwave" },
  });
}
