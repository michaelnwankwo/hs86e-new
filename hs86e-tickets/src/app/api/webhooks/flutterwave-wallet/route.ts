import { NextResponse } from "next/server";
import { walletEnabled, getEnv } from "@/lib/env";
import { verifyFlutterwaveHash, verifyFlutterwaveTransaction } from "@/services/payments/flutterwave";
import {
  findDepositIntentByRef,
  recordProviderEvent,
  settleDeposit,
  markProviderEvent,
} from "@/lib/wallet/store";

export const dynamic = "force-dynamic";

/**
 * Flutterwave wallet deposit webhook - hardened.
 *
 * Contract for Flutterwave delivery retries:
 *   401  only for genuinely invalid verif-hash (their retry WILL stop attack loops that way;
 *        invalid requests never mutate state beyond a signature_ok=false inbox row, best effort).
 *   200  acknowledged: settled, duplicate replay, or DETERMINISTIC non-retryable outcome
 *        (unsupported event, status mismatch, amount/currency mismatch, unknown intent,
 *        wallet disabled, frozen). These are recorded in provider_events as "ignored".
 *   400  signed, but the payload shape is unusable (bad JSON / no transaction id / no event).
 *   500  infrastructure fault (Supabase/Flutterwave API) - Flutterwave's retry IS wanted here.
 *
 * Settlement is replay-safe end to end: provider_events unique(provider,event_id)
 * inbox-before-ack, and hs86e_settle_deposit locks the intent row and returns
 * duplicate=true on completed intents.
 */

const MAX_BODY_BYTES = 262_144; // 256 KB - FLW event payloads are tiny; bigger means trouble
const REF_PREFIX = "WLT-DEPOSIT-";

type WebhookEnvelope = { event?: string; data?: { id?: number | string; tx_ref?: string } };

function log(outcome: string, fields: Record<string, unknown> = {}) {
  // One-line structured diagnostic, grep-friendly, NEVER logs secrets/hashes.
  console.log(JSON.stringify({ ns: "wallet-webhook", outcome, ...fields }));
}

export async function POST(request: Request) {
  // ---- 1. Signature gate (verif-hash never logged; trimmed both sides) ----
  const hash = (request.headers.get("verif-hash") ?? "").trim();
  const signatureOk = verifyFlutterwaveHash(hash || null);

  // ---- 2. Read the raw body ONCE (size-capped), parse defensively ----
  let rawText = "";
  let body: WebhookEnvelope | null = null;
  try {
    rawText = await request.text();
  } catch {
    rawText = "";
  }
  if (rawText.length > MAX_BODY_BYTES) {
    log("body_too_large", { size: rawText.length });
    return NextResponse.json({ error: "Request body too large" }, { status: 400 });
  }
  if (rawText) {
    try {
      body = JSON.parse(rawText) as WebhookEnvelope;
    } catch {
      log("body_parse_failed", { size: rawText.length });
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }
  }
  const txId = body?.data?.id ?? null;
  const eventName = String(body?.event ?? "").toLowerCase();
  const candidateEventId = txId != null ? `flw-${txId}` : null;

  // ---- 3. Signature rejected? Best-effort security inbox, then stop ----
  if (!signatureOk) {
    log("rejected_signature", {
      suppliedLen: hash.length,
      expectedConfigured: Boolean(getEnv().FLW_WEBHOOK_HASH),
      candidate: candidateEventId ?? "none",
    });
    if (candidateEventId) {
      try {
        await recordProviderEvent({ provider: "flutterwave", eventId: candidateEventId, signatureOk: false, payload: body ?? {} });
        await markProviderEvent(candidateEventId, "flutterwave", "ignored", "bad_signature");
      } catch {
        // inbox is best-effort on unsigned traffic
      }
    }
    return NextResponse.json({ error: "Invalid verif-hash" }, { status: 401 });
  }

  // ---- 4. Inbox BEFORE any settlement (idempotent; infra fault = retry wanted) ----
  if (candidateEventId) {
    try {
      await recordProviderEvent({ provider: "flutterwave", eventId: candidateEventId, signatureOk: true, payload: body ?? {} });
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown";
      log("inbox_unavailable", { eventId: candidateEventId, error: message });
      return NextResponse.json({ error: "Webhook inbox unavailable" }, { status: 500 });
    }
  }

  // ---- 5. Event-type gate ----
  if (!eventName) {
    log("missing_event", { eventId: candidateEventId });
    return NextResponse.json({ error: "Missing event type" }, { status: 400 });
  }
  if (eventName !== "charge.completed") {
    log("ignored_event", { eventId: candidateEventId, event: eventName });
    if (candidateEventId) {
      await markProviderEvent(candidateEventId, "flutterwave", "ignored", `unsupported_event:${eventName}`).catch(() => {});
    }
    return NextResponse.json({ received: true, ignored: true, reason: "unsupported_event" }, { status: 200 });
  }
  if (txId == null || !candidateEventId) {
    log("missing_transaction_id", {});
    return NextResponse.json({ error: "Missing transaction id" }, { status: 400 });
  }
  const eventId = candidateEventId;

  try {
    // ---- 6. Server-side re-verification with Flutterwave (payload is never trusted) ----
    const verified = await verifyFlutterwaveTransaction(txId);
    const status = String(verified?.status ?? "").toLowerCase();
    const txRef = String(verified?.tx_ref ?? "");

    if (status !== "successful" || !txRef.startsWith(REF_PREFIX)) {
      log("ignored_status_or_ref", { eventId, status, txRef });
      await markProviderEvent(eventId, "flutterwave", "ignored", `status:${status}`).catch(() => {});
      return NextResponse.json({ received: true, ignored: true, reason: "status_or_ref" }, { status: 200 });
    }

    const intent = await findDepositIntentByRef(txRef);
    if (!intent) {
      log("intent_not_found", { eventId, ref: txRef });
      await markProviderEvent(eventId, "flutterwave", "ignored", "intent_not_found").catch(() => {});
      return NextResponse.json({ received: true, ignored: true, reason: "intent_not_found" }, { status: 200 });
    }

    const expectedKobo = Math.round(Number(verified.amount) * 100);
    const currencyOk = String(verified.currency ?? "").toUpperCase() === "NGN";
    if (!currencyOk || expectedKobo !== intent.amount_minor) {
      log("intent_mismatch", { eventId, expected: intent.amount_minor, actual: expectedKobo, currency: verified.currency });
      await markProviderEvent(eventId, "flutterwave", "ignored", `mismatch:${expectedKobo}vs${intent.amount_minor}:${verified.currency}`).catch(() => {});
      return NextResponse.json({ received: true, ignored: true, reason: "amount_or_currency_mismatch" }, { status: 200 });
    }

    if (!walletEnabled()) {
      log("frozen_or_disabled", { eventId });
      await markProviderEvent(eventId, "flutterwave", "ignored", "wallet_disabled").catch(() => {});
      return NextResponse.json({ received: true, frozen: true }, { status: 200 });
    }

    // ---- 7. Settle (row-locked; replay = duplicate:true) ----
    const result = await settleDeposit(intent.id, `flw_${verified.id}`);
    if (!result.ok) {
      log("settle_failed", { eventId, error: result.error });
      await markProviderEvent(eventId, "flutterwave", "failed", result.error ?? "settle_failed").catch(() => {});
      return NextResponse.json({ error: result.error ?? "Settlement failed" }, { status: 500 });
    }
    log("settled", { eventId, duplicate: Boolean(result.duplicate), ref: result.ref });
    await markProviderEvent(eventId, "flutterwave", "processed").catch(() => {});
    return NextResponse.json({ received: true, ref: result.ref, duplicate: result.duplicate ?? false }, { status: 200 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown";
    log("error", { eventId, error: message });
    try {
      await markProviderEvent(eventId, "flutterwave", "failed", message.slice(0, 200)).catch(() => {});
    } catch {
      // inbox is best-effort on the way out
    }
    return NextResponse.json({ error: "Wallet webhook processing failed" }, { status: 500 });
  }
}
