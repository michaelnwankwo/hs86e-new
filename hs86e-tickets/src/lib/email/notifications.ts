/**
 * Notification orchestration — the only place settlement code talks to email.
 *
 * Every function here:
 *   1. returns normally under all circumstances (never throws, never rejects),
 *   2. is bounded by the mailer's 8 s timeout,
 *   3. claims a deterministic dedupe key before sending, so webhook retries and
 *      return-verify/webhook races cannot duplicate a receipt or ticket email,
 *   4. records the outcome in `email_notifications` for audit.
 *
 * Callers therefore do `await notify…(…);` with no try/catch and no risk of
 * turning a settled payment into a 500.
 */
import { parseDecimalAmount } from "@/lib/currency";
import { appUrl, isDemoMode } from "@/lib/env";
import type { IssuedTicket } from "@/lib/types";
import { findCompletedDepositByRef } from "@/lib/wallet/store";
import { getOrder } from "@/services/wp/woocommerce";
import { ensureIssuedTickets } from "@/services/tickets/issue";
import { emailConfigured, formatMoney, logEmail, maskEmail, minorToMajor } from "./mailer";
import { claimNotification, dedupeKey, finishNotification, type NotificationKind } from "./idempotency";
import { renderReceiptEmail } from "./templates/receipt";
import { renderTicketEmail } from "./templates/tickets";

export interface DeliveryResult {
  sent: boolean;
  /** "sent" | "duplicate" | "email_not_configured" | "no_recipient" | <resend code> */
  reason: string;
}

interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const CHANNEL_LABELS: Record<string, string> = {
  wallet: "HS86E Wallet balance",
  flutterwave: "Flutterwave",
  stripe: "Stripe card payment",
  free: "Free ticket (no charge)",
  demo: "Demo checkout",
};

function channelLabel(channel: string): string {
  return CHANNEL_LABELS[channel.toLowerCase()] || channel;
}

/** Claim → render → send → close the audit row. Never throws. */
async function deliver(input: {
  key: string;
  kind: NotificationKind;
  to: string;
  orderId?: number | null;
  force?: boolean;
  render: () => RenderedEmail;
}): Promise<DeliveryResult> {
  if (!emailConfigured()) {
    logEmail("skipped", { code: "email_not_configured", key: input.key });
    return { sent: false, reason: "email_not_configured" };
  }

  let claim;
  try {
    claim = await claimNotification({
      dedupeKey: input.key,
      kind: input.kind,
      recipient: input.to,
      orderId: input.orderId ?? null,
      force: input.force,
    });
  } catch {
    claim = { claimed: true, reason: "degraded" as const };
  }
  if (!claim.claimed) return { sent: false, reason: "duplicate" };

  let rendered: RenderedEmail;
  try {
    rendered = input.render();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logEmail("failed", { code: "template_render_failed", key: input.key, message: message.slice(0, 160) });
    await finishNotification(input.key, "failed", { error: "template_render_failed" });
    return { sent: false, reason: "template_render_failed" };
  }

  const { sendEmail } = await import("./mailer");
  const result = await sendEmail({
    to: input.to,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    idempotencyKey: input.key,
  });

  await finishNotification(input.key, result.ok ? "sent" : "failed", {
    providerMessageId: result.ok ? result.id : null,
    error: result.ok ? null : result.code,
  });

  return { sent: result.ok, reason: result.ok ? "sent" : result.code };
}

/* ---------------------------------------------------------------------------
 * 1. Wallet deposit receipt
 * ------------------------------------------------------------------------- */

export async function notifyDepositSettled(input: {
  ref: string;
  amountMinor: number;
  gatewayRef: string;
  payerEmail?: string | null;
  payerName?: string | null;
  balanceAfterMinor?: number | null;
}): Promise<DeliveryResult> {
  try {
    const to = (input.payerEmail ?? "").trim();
    const key = dedupeKey.depositReceipt(input.ref);
    if (!to) {
      logEmail("skipped", { code: "no_recipient", key, kind: "deposit_receipt" });
      return { sent: false, reason: "no_recipient" };
    }

    // Best-effort: gives the template the receipt ID and balance written by the
    // settlement RPC. A missing read never blocks the email.
    const receipt = await findCompletedDepositByRef(input.ref).catch(() => null);
    const balanceMinor =
      typeof input.balanceAfterMinor === "number"
        ? input.balanceAfterMinor
        : typeof receipt?.balance_after_minor === "number"
          ? receipt.balance_after_minor
          : null;

    return await deliver({
      key,
      kind: "deposit_receipt",
      to,
      render: () =>
        renderReceiptEmail({
          buyerName: input.payerName ?? "",
          variant: "deposit",
          amount: minorToMajor(input.amountMinor),
          currency: "NGN",
          channel: `${channelLabel("flutterwave")} — wallet top-up`,
          references: [
            { label: "Deposit reference", value: input.ref },
            { label: "Flutterwave transaction", value: input.gatewayRef },
            ...(receipt?.public_id ? [{ label: "Receipt ID", value: receipt.public_id }] : []),
          ],
          paidAt: new Date(),
          balanceAfter: balanceMinor == null ? null : minorToMajor(balanceMinor),
          appUrl: appUrl(),
        }),
    });
  } catch (err) {
    logEmail("failed", {
      code: "deposit_receipt_failed",
      message: (err instanceof Error ? err.message : String(err)).slice(0, 160),
    });
    return { sent: false, reason: "notify_failed" };
  }
}

/* ---------------------------------------------------------------------------
 * 2. Order receipt + 3. ticket delivery
 * ------------------------------------------------------------------------- */

interface OrderContext {
  orderId: number;
  to: string;
  buyerName: string;
  orderKey: string | null;
  currency: string;
  total: number | null;
  eventName: string;
  lines: { label: string; quantity: number; amount: number | null }[];
  tickets: IssuedTicket[];
}

async function loadOrderContext(orderId: number): Promise<OrderContext | null> {
  const order = await getOrder(orderId);
  const to = (order.billing?.email || "").trim();
  if (!to) return null;

  // Passes must exist for the ticket email. Issuance is idempotent, and a
  // minting hiccup must not suppress the receipt — hence the catch.
  const tickets = await ensureIssuedTickets(orderId).catch((err) => {
    logEmail("issued_tickets_unavailable", {
      orderId,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 160),
    });
    return [] as IssuedTicket[];
  });

  const lines = (order.line_items ?? []).map((item) => ({
    label: String(item.name || "Ticket"),
    quantity: Number(item.quantity || 1),
    amount: Number.isFinite(parseDecimalAmount((item as { total?: string }).total))
      ? parseDecimalAmount((item as { total?: string }).total)
      : null,
  }));

  const total = parseDecimalAmount(order.total);
  const buyerName =
    [order.billing?.first_name, order.billing?.last_name].filter(Boolean).join(" ").trim() || "there";

  return {
    orderId,
    to,
    buyerName,
    orderKey: order.order_key ? String(order.order_key) : null,
    currency: String(order.currency || "NGN"),
    total: Number.isFinite(total) ? total : null,
    eventName: tickets[0]?.eventName || lines[0]?.label || "HS86E Event",
    lines,
    tickets,
  };
}

function receiptFor(ctx: OrderContext, paymentRef: string, channel: string): RenderedEmail {
  return renderReceiptEmail({
    buyerName: ctx.buyerName,
    variant: "order",
    amount: ctx.total ?? 0,
    currency: ctx.currency,
    lines: ctx.lines,
    channel: channelLabel(channel),
    references: [
      { label: "Order reference", value: `#${ctx.orderId}` },
      { label: "Payment reference", value: paymentRef },
    ],
    paidAt: new Date(),
    orderId: ctx.orderId,
    appUrl: appUrl(),
  });
}

function ticketEmailFor(ctx: OrderContext): RenderedEmail {
  return renderTicketEmail({
    buyerName: ctx.buyerName,
    orderId: ctx.orderId,
    orderKey: ctx.orderKey,
    eventName: ctx.eventName,
    eventVenue: ctx.tickets[0]?.venueName ?? null,
    eventStartsAt: ctx.tickets[0]?.startsAt ?? null,
    currency: ctx.currency,
    total: ctx.total,
    tickets: ctx.tickets.map((ticket) => ({
      ticketId: ticket.ticketId,
      tier: ticket.tier,
      passIndex: ticket.passIndex,
      passTotal: ticket.passTotal,
      attendeeName: ticket.attendeeName,
      qrPayload: ticket.qrPayload ?? null,
    })),
    appUrl: appUrl(),
  });
}

/**
 * Called by every settlement path that confirms a ticket order:
 * /api/checkout (wallet + free), /api/webhooks/stripe, flw-webhook order branch.
 *
 * Both emails are attempted independently: a failed receipt must not stop the
 * ticket delivery, and vice versa.
 */
export async function notifyOrderSettled(input: {
  orderId: number;
  paymentRef: string;
  channel: string;
}): Promise<{ receipt: DeliveryResult; tickets: DeliveryResult }> {
  const skipped: DeliveryResult = { sent: false, reason: "skipped" };
  try {
    if (isDemoMode()) {
      logEmail("skipped", { code: "demo_mode", orderId: input.orderId });
      return { receipt: skipped, tickets: skipped };
    }

    const ctx = await loadOrderContext(input.orderId);
    if (!ctx) {
      logEmail("skipped", { code: "no_recipient", orderId: input.orderId, kind: "order_receipt" });
      return { receipt: { sent: false, reason: "no_recipient" }, tickets: skipped };
    }

    const receipt = await deliver({
      key: dedupeKey.orderReceipt(ctx.orderId),
      kind: "order_receipt",
      to: ctx.to,
      orderId: ctx.orderId,
      render: () => receiptFor(ctx, input.paymentRef, input.channel),
    });

    let tickets: DeliveryResult;
    if (ctx.tickets.length === 0) {
      logEmail("skipped", { code: "no_tickets", orderId: ctx.orderId, kind: "ticket_delivery" });
      tickets = { sent: false, reason: "no_tickets" };
    } else {
      tickets = await deliver({
        key: dedupeKey.ticketDelivery(ctx.orderId),
        kind: "ticket_delivery",
        to: ctx.to,
        orderId: ctx.orderId,
        render: () => ticketEmailFor(ctx),
      });
    }

    logEmail("order_notified", {
      orderId: ctx.orderId,
      to: maskEmail(ctx.to),
      receipt: receipt.reason,
      tickets: tickets.reason,
      ticketCount: ctx.tickets.length,
      total: ctx.total == null ? null : formatMoney(ctx.total, ctx.currency),
    });

    return { receipt, tickets };
  } catch (err) {
    logEmail("failed", {
      code: "order_notify_failed",
      orderId: input.orderId,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 160),
    });
    return { receipt: skipped, tickets: skipped };
  }
}

/**
 * Admin / buyer initiated resend. Bypasses the dedupe skip by re-opening the
 * same row (audit keeps one entry per order, with the attempt count/time).
 * Rate limiting lives in the route, not here.
 */
export async function resendTicketsForOrder(
  orderId: number,
): Promise<{ result: DeliveryResult; ticketCount: number; recipient: string | null }> {
  try {
    if (isDemoMode()) return { result: { sent: false, reason: "demo_mode" }, ticketCount: 0, recipient: null };
    const ctx = await loadOrderContext(orderId);
    if (!ctx) return { result: { sent: false, reason: "no_recipient" }, ticketCount: 0, recipient: null };
    if (ctx.tickets.length === 0) {
      return { result: { sent: false, reason: "no_tickets" }, ticketCount: 0, recipient: maskEmail(ctx.to) };
    }
    const result = await deliver({
      key: dedupeKey.ticketDelivery(ctx.orderId),
      kind: "ticket_delivery",
      to: ctx.to,
      orderId: ctx.orderId,
      force: true,
      render: () => ticketEmailFor(ctx),
    });
    return { result, ticketCount: ctx.tickets.length, recipient: maskEmail(ctx.to) };
  } catch (err) {
    logEmail("failed", {
      code: "ticket_resend_failed",
      orderId,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 160),
    });
    return { result: { sent: false, reason: "resend_failed" }, ticketCount: 0, recipient: null };
  }
}
