import { NextResponse } from "next/server";
import { flutterwaveWebhookSecret } from "@/services/payments/flutterwave";
import { SETTLEMENT_EMAIL_DEADLINE_MS } from "@/lib/email/deadline";
import { emailConfigured } from "@/lib/email/mailer";
import { RELAY_HEADER, handleFlutterwaveWebhook } from "@/lib/payments/flw-webhook";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Flutterwave webhook - wallet deposits AND ticket orders.
 *
 * Flutterwave accounts have one webhook URL, so this route and
 * `/api/webhooks/flutterwave` both delegate to the same dispatcher; whichever
 * URL is configured in the dashboard settles either kind of `tx_ref`.
 *
 * Delivery requirements handled here:
 *   - HTTP 200 only; ANY 3xx/4xx/5xx is a failed delivery and is retried
 *     (the reason a trailing-slash or http:// URL shows "Response code:
 *     Not available" forever - the 308 never becomes a final response).
 *   - Signature: v3 `verif-hash` or v4 `flutterwave-signature` (HMAC-SHA256).
 *   - Replay-safe: `provider_events` unique(provider, event_id) inbox plus the
 *     row-locked `hs86e_settle_deposit` RPC, so a resent webhook never
 *     double-credits a wallet.
 */
export async function POST(request: Request) {
  try {
    return await handleFlutterwaveWebhook(request, "webhooks/flutterwave-wallet");
  } catch (err) {
    console.error("[hs86e] flutterwave-wallet webhook recovered from unexpected failure:", err);
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
  }
}

/**
 * Diagnostic probe. Flutterwave only POSTs, but a GET/HEAD here must answer 200
 * (not 405) so a URL check in the dashboard, an uptime monitor or `curl` proves
 * the route exists and is reachable before blaming the payload.
 */
function probe() {
  return NextResponse.json(
    {
      ok: true,
      service: "flutterwave-webhook",
      accepts: ["POST"],
      signature: flutterwaveWebhookSecret() ? "configured" : "missing",
      signatureSchemes: ["verif-hash", "flutterwave-signature"],
      canonicalUrl: "/api/webhooks/flutterwave-wallet",
      acceptedEvents: ["charge.completed", "charge.successful", "charge.success"],
      /**
       * A WordPress relay in front of this route echoes its own marker here, so
       * `relayed: true` in a log line proves the delivery came through
       * hotsince86ent.com rather than from Flutterwave directly.
       */
      relayHeader: RELAY_HEADER,
      /**
       * Receipts are downstream of settlement and can never fail a webhook, so
       * "missing" here explains absent emails without implying a delivery fault.
       */
      email: emailConfigured() ? "configured" : "missing",
      /** Email work is abandoned this many ms after handler entry. */
      emailBudgetMs: SETTLEMENT_EMAIL_DEADLINE_MS,
      /** Netlify injects COMMIT_REF at build time: one curl proves which push is live. */
      commit: process.env.COMMIT_REF ?? null,
    },
    { status: 200, headers: { "cache-control": "no-store", "x-hs86e-webhook": "flutterwave" } },
  );
}

export async function GET() {
  return probe();
}

export async function HEAD() {
  return new NextResponse(null, {
    status: 200,
    headers: { "cache-control": "no-store", "x-hs86e-webhook": "flutterwave" },
  });
}
