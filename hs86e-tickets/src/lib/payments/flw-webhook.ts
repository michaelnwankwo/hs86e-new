import { NextResponse } from "next/server";
import { emailBudget, runWithinBudget } from "@/lib/email/deadline";
import { notifyDepositSettled, notifyOrderSettled, type DeliveryResult } from "@/lib/email/notifications";
import { isDemoMode } from "@/lib/env";
import { ensureIssuedTickets } from "@/services/tickets/issue";
import { verifyFlutterwaveRequest, verifyFlutterwaveTransaction } from "@/services/payments/flutterwave";
import {
  findDepositIntentByRef,
  markProviderEvent,
  providerEventStatus,
  recordProviderEvent,
  settleDeposit,
} from "@/lib/wallet/store";

/**
 * Shared Flutterwave webhook dispatcher.
 *
 * WHY THIS EXISTS
 * ---------------
 * A Flutterwave account has exactly ONE webhook URL (Settings -> Webhooks).
 * Every event on the account - ticket orders AND wallet top-ups - is POSTed to
 * that single URL. The app used to expose two independent handlers, each of
 * which rejected the other's transactions (400/500), so whichever URL was not
 * configured could never settle. Both routes now call this dispatcher, which
 * routes by `tx_ref`:
 *
 *   WLT-DEPOSIT-…      -> wallet deposit settlement (hs86e_settle_deposit)
 *   hs86e-<orderId>-…  -> WooCommerce order completion
 *   anything else      -> acknowledged and ignored (200)
 *
 * RESPONSE CONTRACT (Flutterwave marks ANY non-200, including 3xx, as failed;
 * requests time out after 60s):
 *   200  acknowledged - settled, duplicate replay, or a deterministic
 *        non-retryable outcome (unknown ref, unsupported event, amount or
 *        currency mismatch, wallet frozen). Recorded in provider_events.
 *   400  signed but unusable payload (bad JSON, missing event or tx id).
 *   401  signed request with a wrong secret hash / signature.
 *   503  the signature secret is not configured - NOT 401, because 401 makes
 *        the delivery log look like an attack while the real problem is config.
 *   500  infrastructure fault (Supabase / Flutterwave API) - retry wanted.
 *
 * Settlement is replay-safe: provider_events has unique(provider, event_id),
 * the inbox row is written before any settlement, and hs86e_settle_deposit
 * locks the intent row and returns duplicate=true for an already-completed one.
 */

const MAX_BODY_BYTES = 262_144; // 256 KB - FLW payloads are tiny
/** Netlify sets COMMIT_REF at build time; it ties a log line to a deployment. */
const BUILD = process.env.COMMIT_REF ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "dev";
/**
 * Set by the WordPress relay (mu-plugin `hs86e-flw-webhook-relay.php`) when a
 * delivery arrives via https://hotsince86ent.com instead of directly from
 * Flutterwave. Diagnostic only - the signature check below is what authenticates
 * a request, so forging this header changes nothing.
 */
export const RELAY_HEADER = "x-hs86e-relay";
const DEPOSIT_PREFIX = "WLT-DEPOSIT-";
const ORDER_REF = /^hs86e-(\d+)-/;
const SUPPORTED_EVENTS = new Set(["charge.completed", "charge.successful", "charge.success"]);

/**
 * Settlement refusals that no retry can change.
 *
 * `hs86e_settle_deposit` answers `ok:false` for these deterministically, so
 * replying 500 ("retry me") makes Flutterwave redeliver forever: the delivery
 * log stays Failed on every attempt and the money is never credited, because
 * the same refusal is returned each time. They are acknowledged as ignored
 * (200) with the reason recorded in provider_events instead.
 *
 * An expired intent is the trap: the TTL only closes the checkout window, it
 * does not mean the provider took no money. Migration
 * 20261207000000_settle_paid_expired_deposit.sql makes a paid-but-expired
 * intent settle normally; until it is applied `intent_expired` lands here and
 * is logged as `deposit_paid_after_intent_expiry` for manual crediting.
 */
const DETERMINISTIC_SETTLE_ERRORS = new Set([
  "intent_expired",
  "intent_not_pending",
  "intent_not_found",
  "wallet_frozen",
  "wallet_not_active",
  "insufficient_balance",
]);

type FlwEnvelope = {
  event?: string;
  type?: string;
  data?: {
    id?: number | string;
    tx_ref?: string;
    status?: string;
    amount?: number;
    currency?: string;
  };
};

function log(outcome: string, fields: Record<string, unknown> = {}) {
  // One structured line per delivery, grep-friendly. Never logs the secret.
  console.log(JSON.stringify({ ns: "flw-webhook", outcome, build: BUILD, ...fields }));
}

function reply(body: Record<string, unknown>, status: number) {
  return NextResponse.json(body, {
    status,
    headers: { "cache-control": "no-store", "x-hs86e-webhook": "flutterwave" },
  });
}

/**
 * Run notification email work without ever affecting the webhook response.
 *
 * Contract:
 *   * called ONLY after settlement has committed (money first, always);
 *   * capped by the handler's remaining email budget, so the provider still
 *     receives its 200 inside the platform's function timeout;
 *   * swallows throws and late rejections and logs one structured line.
 *
 * `notifyDepositSettled`/`notifyOrderSettled` already never throw; this is the
 * second layer, because a settled payment must never become a 500 + retry loop
 * over a mail provider, a template, or an unmigrated audit table.
 */
async function emailWithin<T>(
  started: number,
  label: string,
  work: () => Promise<T>,
  fallback: T,
  extra: Record<string, unknown> = {},
): Promise<T> {
  const budget = emailBudget(started);
  try {
    const value = await runWithinBudget(work(), budget, fallback);
    log(value === fallback ? "email_skipped" : "email_completed", {
      label,
      budgetMs: Math.round(budget),
      ...extra,
    });
    return value;
  } catch (err) {
    log("email_failed", {
      label,
      error: (err instanceof Error ? err.message : "unknown").slice(0, 160),
      budgetMs: Math.round(budget),
      ...extra,
    });
    return fallback;
  }
}

const EMAIL_BUDGET_FALLBACK: DeliveryResult = { sent: false, reason: "budget_exceeded" };

async function settleOrIgnore(eventId: string | null, reason: string, extra: Record<string, unknown> = {}) {
  log("ignored", { eventId: eventId ?? "none", reason, ...extra });
  // No real transaction id means there is no inbox row to update - never write
  // a synthetic `flw-unknown` id that would collide across unrelated events.
  if (eventId) await markProviderEvent(eventId, "flutterwave", "ignored", reason).catch(() => {});
  return reply({ received: true, ignored: true, reason }, 200);
}

export async function handleFlutterwaveWebhook(request: Request, route: string): Promise<NextResponse> {
  const started = Date.now();
  const relayed = request.headers.get(RELAY_HEADER)?.slice(0, 64) ?? null;

  // ---- 1. Read the raw body ONCE (size-capped). Signatures are over raw bytes,
  //         so the text is parsed afterwards and never re-serialized. ----
  let rawText = "";
  try {
    rawText = await request.text();
  } catch {
    rawText = "";
  }
  if (rawText.length > MAX_BODY_BYTES) {
    log("body_too_large", { route, size: rawText.length });
    return reply({ error: "Request body too large" }, 400);
  }

  let body: FlwEnvelope | null = null;
  if (rawText) {
    try {
      body = JSON.parse(rawText) as FlwEnvelope;
    } catch {
      log("body_parse_failed", { route, size: rawText.length });
      return reply({ error: "Invalid JSON payload" }, 400);
    }
  }

  const txId = body?.data?.id ?? null;
  const eventId = txId != null ? `flw-${txId}` : null;
  const eventName = String(body?.event ?? body?.type ?? "").toLowerCase();

  // ---- 2. Signature gate: v3 `verif-hash` (secret itself) or v4
  //         `flutterwave-signature` (base64 HMAC-SHA256 of the raw body). ----
  const verified = verifyFlutterwaveRequest({
    rawBody: rawText,
    verifHash: request.headers.get("verif-hash"),
    signature: request.headers.get("flutterwave-signature"),
    signatureAlt: request.headers.get("x-flutterwave-signature"),
  });

  if (verified.scheme === "none") {
    // Misconfiguration, not an attack: 503 tells Flutterwave to retry and tells
    // the operator exactly what to fix (FLW_WEBHOOK_HASH / FLW_SECRET_HASH).
    log("signature_not_configured", { route, eventId: eventId ?? "none" });
    return reply(
      { error: "Webhook signature is not configured", code: "webhook_signature_not_configured" },
      503,
    );
  }

  if (!verified.ok) {
    log("rejected_signature", {
      route,
      scheme: verified.scheme,
      eventId: eventId ?? "none",
      suppliedVerifHash: Boolean(request.headers.get("verif-hash")),
      suppliedSignature: Boolean(request.headers.get("flutterwave-signature")),
      relayed,
    });
    if (eventId) {
      try {
        await recordProviderEvent({ provider: "flutterwave", eventId, signatureOk: false, payload: body ?? {} });
        await markProviderEvent(eventId, "flutterwave", "ignored", "bad_signature");
      } catch {
        // inbox is best-effort on unsigned traffic
      }
    }
    return reply({ error: "Invalid webhook signature", code: "invalid_signature" }, 401);
  }

  // ---- 3. Inbox BEFORE settlement (audit + fast duplicate ack) ----
  // NEVER fatal. The inbox is dedupe/audit; settlement is already idempotent
  // (unique ledger ref + row-locked hs86e_settle_deposit), so refusing the
  // delivery here would leave a PAID deposit uncredited and retried forever
  // over a table that only exists to record the delivery. A genuine Supabase
  // outage still surfaces: the settlement RPC below throws and answers 500.
  if (eventId) {
    try {
      await recordProviderEvent({
        provider: "flutterwave",
        eventId,
        signatureOk: true,
        payload: { source: route, ...(body ?? {}) },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown";
      log("inbox_degraded", { route, eventId, error: message.slice(0, 160) });
    }
  }

  // ---- 4. Already settled? Acknowledge in full immediately. ----
  // A resent delivery of a processed event cannot change anything, and this is
  // the exact case the dashboard "Resend webhook" button produces on a
  // historical charge. Answering from the inbox keeps the response deterministic
  // and milliseconds fast, instead of spending part of the 60s delivery budget
  // on a provider re-verification that returns the same answer.
  if (eventId) {
    try {
      const prior = await providerEventStatus(eventId);
      if (prior?.status === "processed") {
        log("duplicate_ack", { route, eventId, relayed, ms: Date.now() - started });
        return reply({ received: true, duplicate: true }, 200);
      }
    } catch {
      // Inbox read is best-effort: fall through to the full verified path.
    }
  }

  // ---- 5. Shape gates ----
  if (!eventName) {
    log("missing_event", { route, eventId: eventId ?? "none" });
    return reply({ error: "Missing event type", code: "missing_event" }, 400);
  }
  if (!SUPPORTED_EVENTS.has(eventName)) {
    return settleOrIgnore(eventId, `unsupported_event:${eventName}`, { route, event: eventName });
  }
  if (txId == null || !eventId) {
    log("missing_transaction_id", { route, event: eventName });
    return reply({ error: "Missing transaction id", code: "missing_transaction_id" }, 400);
  }

  // ---- 6. Server-side re-verification. The payload is never trusted. ----
  // A failure here is a provider/config fault, not a payload fault: answer 503
  // with its own code so the delivery log distinguishes "our key or network is
  // broken, retry" from a settlement fault, and mark the inbox row accordingly.
  let tx: Awaited<ReturnType<typeof verifyFlutterwaveTransaction>>;
  try {
    tx = await verifyFlutterwaveTransaction(txId);
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown";
    log("provider_verify_failed", { route, eventId, relayed, error: message, ms: Date.now() - started });
    await markProviderEvent(eventId, "flutterwave", "failed", `provider_verify:${message}`.slice(0, 200)).catch(
      () => {},
    );
    return reply(
      { error: "Flutterwave verification unavailable", code: "provider_verify_unavailable" },
      503,
    );
  }

  try {
    const status = String(tx?.status ?? "").toLowerCase();
    const txRef = String(tx?.tx_ref ?? "");
    const amountMinor = Math.round(Number(tx?.amount ?? 0) * 100);
    const currency = String(tx?.currency ?? "").toUpperCase();

    if (status !== "successful") {
      return settleOrIgnore(eventId, `status:${status || "unknown"}`, { route, ref: txRef });
    }

    // ---- 7a. Wallet deposit ----
    if (txRef.startsWith(DEPOSIT_PREFIX)) {
      const intent = await findDepositIntentByRef(txRef);
      if (!intent) {
        return settleOrIgnore(eventId, "intent_not_found", { route, ref: txRef });
      }
      if (currency !== "NGN" || amountMinor !== intent.amount_minor) {
        return settleOrIgnore(eventId, `mismatch:${amountMinor}vs${intent.amount_minor}:${currency}`, {
          route,
          ref: txRef,
        });
      }

      const result = await settleDeposit(intent.id, `flw_${tx?.id ?? txId}`);
      if (!result.ok) {
        const error = result.error ?? "settle_failed";
        const deterministic = DETERMINISTIC_SETTLE_ERRORS.has(error);
        if (error === "intent_expired") {
          // Money was taken but the checkout window had closed. Either the
          // migration below is not applied yet, or it needs a human; never a
          // silent no-op.
          log("deposit_paid_after_intent_expiry", { route, eventId, ref: txRef, intentId: intent.id });
        }
        log(deterministic ? "settle_refused" : "settle_failed", {
          route,
          eventId,
          ref: txRef,
          error,
        });
        await markProviderEvent(eventId, "flutterwave", deterministic ? "ignored" : "failed", error).catch(
          () => {},
        );
        // A 500 here means "retry", and a deterministic refusal is identical on
        // every retry: the delivery log would stay red forever while the wallet
        // stays uncredited. Acknowledge with the reason recorded instead.
        return reply(
          { received: true, ignored: true, error, code: deterministic ? "settle_refused" : "settle_failed" },
          deterministic ? 200 : 500,
        );
      }
      log("settled", {
        route,
        eventId,
        duplicate: Boolean(result.duplicate),
        ref: result.ref,
        relayed,
        ms: Date.now() - started,
      });
      await markProviderEvent(eventId, "flutterwave", "processed").catch(() => {});

      // ---- 7a-2. Receipt email: STRICTLY after the wallet credit committed ----
      // hs86e_settle_deposit has returned, the ledger row exists and the inbox
      // row is already "processed", so nothing below can change the balance.
      // Claimed by deposit ref (idempotent), time-budgeted and exception-proof.
      await emailWithin(
        started,
        "deposit_receipt",
        () =>
          notifyDepositSettled({
            ref: result.ref ?? txRef,
            amountMinor: intent.amount_minor,
            gatewayRef: `flw_${tx?.id ?? txId}`,
            payerEmail: intent.payer_email ?? null,
            payerName: intent.payer_name ?? null,
            balanceAfterMinor: result.availableMinor ?? null,
          }),
        EMAIL_BUDGET_FALLBACK,
        { eventId, ref: result.ref ?? txRef },
      );

      return reply({ received: true, kind: "deposit", ref: result.ref, duplicate: result.duplicate ?? false }, 200);
    }

    // ---- 7b. Ticket order ----
    const orderMatch = ORDER_REF.exec(txRef);
    if (!orderMatch) {
      return settleOrIgnore(eventId, "unknown_ref", { route, ref: txRef });
    }
    const orderId = Number(orderMatch[1]);
    if (!Number.isFinite(orderId) || orderId <= 0) {
      return settleOrIgnore(eventId, "invalid_order_ref", { route, ref: txRef });
    }

    if (isDemoMode()) {
      const { completeDemoOrder } = await import("@/services/demo/store");
      completeDemoOrder(orderId, `flw_${tx?.id ?? txId}`);
      log("settled_demo", { route, eventId, orderId });
      await markProviderEvent(eventId, "flutterwave", "processed").catch(() => {});
      return reply({ received: true, kind: "order", demo: true, orderId }, 200);
    }

    const { completeOrder, getOrder } = await import("@/services/wp/woocommerce");
    let total = Number.NaN;
    try {
      const order = await getOrder(orderId);
      total = Number(order?.total);
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown";
      log("order_lookup_failed", { route, eventId, orderId, error: message });
      await markProviderEvent(eventId, "flutterwave", "failed", `order_lookup:${message}`).catch(() => {});
      return reply({ error: "Order lookup failed", code: "order_lookup_failed" }, 500);
    }
    if (Number.isFinite(total) && Math.abs(total - Number(tx?.amount ?? 0)) > 0.5) {
      return settleOrIgnore(eventId, `order_amount_mismatch:${total}vs${tx?.amount}`, { route, orderId });
    }

    await completeOrder(orderId, `flw_${tx?.id ?? txId}`);
    log("settled", { route, eventId, orderId, ms: Date.now() - started, relayed });
    await markProviderEvent(eventId, "flutterwave", "processed").catch(() => {});

    // Mint passes here (not only on the success page) so the delivery email can
    // include every QR even when the buyer closes the tab after paying.
    await ensureIssuedTickets(orderId).catch((err) => {
      log("issue_failed", { route, orderId, error: err instanceof Error ? err.message : "unknown" });
    });

    // Receipt + ticket email, after completeOrder() has committed the order.
    await emailWithin(
      started,
      "order_receipt_and_tickets",
      () =>
        notifyOrderSettled({
          orderId,
          paymentRef: `flw_${tx?.id ?? txId}`,
          channel: "flutterwave",
        }),
      { receipt: EMAIL_BUDGET_FALLBACK, tickets: EMAIL_BUDGET_FALLBACK },
      { eventId, orderId },
    );

    return reply({ received: true, kind: "order", orderId }, 200);
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown";
    log("error", { route, eventId, error: message, ms: Date.now() - started });
    await markProviderEvent(eventId, "flutterwave", "failed", message.slice(0, 200)).catch(() => {});
    return reply({ error: "Webhook processing failed", code: "webhook_processing_failed" }, 500);
  }
}
