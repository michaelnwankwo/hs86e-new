import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import {
  callWordPressCustomer,
  CUSTOMER_SESSION_COOKIE,
  noStoreHeaders,
  parseAccountSession,
} from "@/lib/customer-account-proxy";
import { guestEmailMatchEnabled, hasWooCommerce } from "@/lib/env";
import { ensureIssuedTickets } from "@/services/tickets/issue";
import { allLedgerTickets, presentForViewer, upsertIssuedTickets } from "@/services/tickets/ledger";
import { getIssuedTicketsForEmail, persistIssuedTickets } from "@/services/tickets/durable-store";
import { listOrdersForBillingEmail, listOrdersForCustomer, type WcOrderSummary } from "@/services/wp/woocommerce";
import type { IssuedTicket } from "@/lib/types";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 60;

/**
 * Tickets for the *signed-in* account only.
 *  1. Supabase durable ledger (survives serverless cold starts).
 *  2. Local issued-ticket ledger, matched against the session identity.
 *  3. WooCommerce orders with `customer` = authenticated WP user ID.
 *  4. WooCommerce orders with `billing.email` = the session's own email.
 */
export async function GET() {
  const jar = await cookies();
  const token = jar.get(CUSTOMER_SESSION_COOKIE)?.value;
  if (!token) {
    return NextResponse.json({ error: "Sign in required" }, { status: 401, headers: noStoreHeaders() });
  }

  let upstream: unknown;
  try {
    upstream = await callWordPressCustomer("session", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (status === 401) {
      return NextResponse.json({ error: "Session expired" }, { status: 401, headers: noStoreHeaders() });
    }
    return NextResponse.json(
      { error: "Account service is temporarily unavailable" },
      { status: 503, headers: noStoreHeaders() },
    );
  }

  const session = parseAccountSession(upstream);
  if (!session) {
    return NextResponse.json(
      { error: "Account service returned invalid profile data" },
      { status: 502, headers: noStoreHeaders() },
    );
  }

  // Session context only.
  const viewerEmail = session.user.email.trim().toLowerCase();
  const userId = Number(session.user.id);

  const found = new Map<string, IssuedTicket>();
  const orderIds = new Set<number>();
  const orderCounts = new Map<number, number>();
  const durableIds = new Set<string>();

  function addTicket(ticket: IssuedTicket | null | undefined) {
    if (!ticket?.ticketId) return;
    if (found.has(ticket.ticketId)) return;
    found.set(ticket.ticketId, ticket);
    const ticketOrderId = Number(ticket.orderId);
    if (Number.isSafeInteger(ticketOrderId) && ticketOrderId > 0) {
      orderIds.add(ticketOrderId);
      orderCounts.set(ticketOrderId, (orderCounts.get(ticketOrderId) ?? 0) + 1);
    }
  }

  // Durable rows first: on Netlify the local ledger is per-instance, so a cold
  // start would otherwise show an empty wallet for passes bought minutes ago.
  for (const ticket of await getIssuedTicketsForEmail(viewerEmail).catch(() => [])) {
    if (!ticket.ticketId) continue;
    durableIds.add(ticket.ticketId);
    addTicket(ticket);
  }

  for (const ticket of allLedgerTickets()) {
    if (!ticket.ticketId) continue;
    const purchaser = String(ticket.purchaserEmail || ticket.attendeeEmail || "").trim().toLowerCase();
    const assigned = String(ticket.assignedEmail || ticket.attendeeEmail || "").trim().toLowerCase();
    const ownOrder = orderIds.has(Number(ticket.orderId));
    if (ownOrder || purchaser === viewerEmail || assigned === viewerEmail) {
      addTicket(ticket);
    }
  }

  if (hasWooCommerce()) {
    const lookups: Array<{ label: string; run: () => Promise<WcOrderSummary[]> }> = [];
    if (Number.isSafeInteger(userId) && userId > 0) {
      lookups.push({ label: "customer", run: () => listOrdersForCustomer(userId) });
    }
    // Guest-checkout orders with the session's own billing email.
    // INTERIM: soft identity link; emails are not verified today. Set TICKET_GUEST_EMAIL_MATCH=false
    // to disable until the WP plugin verifies ownership or a signed claim-flow ships.
    if (guestEmailMatchEnabled()) {
      lookups.push({ label: "billing-email", run: () => listOrdersForBillingEmail(viewerEmail) });
    }

    const results = await Promise.allSettled(lookups.map((lookup) => lookup.run()));
    const ordersById = new Map<number, WcOrderSummary>();
    results.forEach((result, index) => {
      const label = lookups[index]?.label ?? "order";
      if (result.status === "rejected") {
        console.error(`[hs86e] /api/account/tickets: WooCommerce ${label} lookup failed:`, result.reason);
        return;
      }
      for (const order of result.value) {
        const status = String(order.status || "").toLowerCase();
        if (status !== "completed" && status !== "processing") continue;
        const id = Number(order.id);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        if (!ordersById.has(id)) ordersById.set(id, order);
      }
    });

    const orderQuantity = (order: WcOrderSummary) =>
      Math.max(1, (order.line_items ?? []).reduce((sum, item) => sum + Number(item.quantity || 1), 0));

    // Load/re-issue an order when the passes already found are fewer than the
    // quantity bought. A partial durable row set must never hide extra passes.
    const pendingOrders = [...ordersById.values()].filter(
      (order) => (orderCounts.get(Number(order.id)) ?? 0) < orderQuantity(order),
    );
    let cursor = 0;
    const workerCount = Math.min(4, pendingOrders.length);
    async function worker() {
      while (cursor < pendingOrders.length) {
        const order = pendingOrders[cursor++];
        const id = Number(order.id);
        if ((orderCounts.get(id) ?? 0) >= orderQuantity(order)) continue;
        try {
          for (const ticket of await ensureIssuedTickets(id, order)) addTicket(ticket);
        } catch (err) {
          console.error(`[hs86e] /api/account/tickets: issuing for order ${id} failed:`, err);
        }
      }
    }
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  const tickets = [...found.values()].sort((a, b) => {
    const byOrder = (b.orderId || 0) - (a.orderId || 0);
    if (byOrder !== 0) return byOrder;
    return (a.passIndex || 1) - (b.passIndex || 1);
  });
  if (tickets.length > 0) {
    upsertIssuedTickets(tickets);
    // Backfill passes discovered from WooCommerce or the local ledger.
    const backfill = tickets.filter((ticket) => !durableIds.has(ticket.ticketId));
    if (backfill.length > 0) await persistIssuedTickets(backfill).catch(() => false);
  }

  const presented = presentForViewer(tickets, viewerEmail);

  return NextResponse.json(
    { status: "ok", count: presented.length, tickets: presented },
    { headers: noStoreHeaders() },
  );
}
