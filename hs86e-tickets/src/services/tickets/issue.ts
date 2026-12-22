import { hasFooEventsAuth, hasWooCommerce } from "@/lib/env";
import { annotatePasses } from "@/lib/ticket-payload";
import { mintTicketId } from "@/lib/ticket-id";
import { mintQrNonce, signTicketPayload } from "@/lib/ticket-token";
import type { IssuedTicket } from "@/lib/types";
import { fetchTicketsForOrder } from "@/services/wp/fooevents";
import { addOrderMeta, getOrder, type WcOrderSummary } from "@/services/wp/woocommerce";
import { ticketsForOrder, upsertIssuedTickets } from "./ledger";
import { getIssuedTicketsForOrder, persistIssuedTickets } from "./durable-store";

const META_KEY = "_hs86e_issued_tickets";

function parseStored(raw: unknown): IssuedTicket[] {
  if (!raw) return [];
  try {
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    return Array.isArray(value) ? (value as IssuedTicket[]).filter((t) => t.ticketId) : [];
  } catch {
    return [];
  }
}

function sealPass(
  ticket: IssuedTicket,
  email: string,
): IssuedTicket {
  const owner = email.trim().toLowerCase();
  const qrToken = ticket.qrToken || mintQrNonce();
  const qrPayload = ticket.qrPayload || signTicketPayload(ticket.ticketId, qrToken);
  return {
    ...ticket,
    purchaserEmail: ticket.purchaserEmail || owner,
    assignedEmail: ticket.assignedEmail || owner,
    qrToken,
    qrPayload,
  };
}

export function mintPassBatch(input: {
  quantity: number;
  orderId: number;
  orderKey: string;
  name: string;
  email: string;
  /** Account owner when the order was placed while signed in. Defaults to the buyer email. */
  ownerEmail?: string;
  phone: string;
  eventId: string;
  eventName: string;
  eventSlug: string;
  venueName: string;
  startsAt: string;
  tier: string;
}): IssuedTicket[] {
  const qty = Math.max(1, Math.min(10, input.quantity));
  const email = input.email.trim().toLowerCase();
  const owner = (input.ownerEmail || email).trim().toLowerCase();
  return annotatePasses(
    Array.from({ length: qty }, (_, index) => {
      const ticketId = mintTicketId(input.orderId, index, input.orderKey);
      const qrToken = mintQrNonce();
      return sealPass(
        {
          ticketId,
          attendeeName: input.name,
          attendeeEmail: email,
          attendeePhone: input.phone,
          tier: input.tier,
          eventId: input.eventId,
          eventName: input.eventName,
          eventSlug: input.eventSlug,
          venueName: input.venueName,
          startsAt: input.startsAt,
          status: "Not Checked In",
          orderId: input.orderId,
          orderKey: input.orderKey,
          passIndex: index + 1,
          passTotal: qty,
          purchaserEmail: owner,
          assignedEmail: owner,
          qrToken,
          qrPayload: signTicketPayload(ticketId, qrToken),
          holder: true,
        },
        owner,
      );
    }),
  );
}

export async function ensureIssuedTickets(
  orderId: number,
  knownOrder?: WcOrderSummary,
): Promise<IssuedTicket[]> {
  if (hasWooCommerce()) {
    // Account history already fetched the order summary. Reuse it to avoid a
    // second WooCommerce round-trip when the summary has the fields we need.
    const order =
      knownOrder && knownOrder.order_key && Array.isArray(knownOrder.line_items)
        ? knownOrder
        : await getOrder(orderId);
    const qty = Math.max(
      1,
      (order.line_items ?? []).reduce((sum, item) => sum + Number(item.quantity || 1), 0),
    );
    const name =
      [order.billing?.first_name, order.billing?.last_name].filter(Boolean).join(" ") || "Guest";
    const eventName = order.line_items?.[0]?.name || "HS86E Event";
    const email = (order.billing?.email || "").trim().toLowerCase();
    // Orders placed while signed in carry the account email in meta. Own the
    // passes by that account even when the attendee/billing email differs.
    const accountEmail = String(
      order.meta_data?.find((m) => m.key === "_hs86e_account_email")?.value || "",
    )
      .trim()
      .toLowerCase();
    const ownerEmail = accountEmail || email;

    // Durable row first: on Netlify the local ledger is per-instance, so after
    // a cold start this is the only place the existing passes still exist.
    const metaTickets = parseStored(order.meta_data?.find((m) => m.key === META_KEY)?.value);
    let tickets = await getIssuedTicketsForOrder(orderId).catch(() => []);
    const fromDurable = tickets.length > 0;
    if (tickets.length === 0) tickets = ticketsForOrder(orderId);
    if (tickets.length === 0) tickets = metaTickets;

    if (tickets.length < qty && hasFooEventsAuth()) {
      try {
        const minted = await fetchTicketsForOrder(orderId);
        if (minted.length > tickets.length) tickets = minted;
      } catch {
        // local mint fills remaining seats
      }
    }

    if (tickets.length < qty) {
      // Fill only the missing seats. Existing passes keep their QR token
      // instead of being rotated when a partial row set is repaired.
      const generated = mintPassBatch({
        quantity: qty,
        orderId,
        orderKey: order.order_key ?? "",
        name,
        email,
        ownerEmail,
        phone: order.billing?.phone || "",
        eventId: "",
        eventName,
        eventSlug: "",
        venueName: "",
        startsAt: "",
        tier: "Regular",
      });
      const existingIds = new Set(tickets.map((ticket) => ticket.ticketId));
      tickets = [...tickets, ...generated.filter((ticket) => !existingIds.has(ticket.ticketId))].slice(
        0,
        qty,
      );
    }

    const unique = annotatePasses(tickets).slice(0, qty).map((ticket) => ({
      ...ticket,
      purchaserEmail: ticket.purchaserEmail || ownerEmail || ticket.attendeeEmail,
      assignedEmail:
        !fromDurable && accountEmail
          ? accountEmail
          : ticket.assignedEmail || ticket.attendeeEmail || ownerEmail,
    }));
    upsertIssuedTickets(unique);
    // Durable mirror is authoritative. Only fall back to the WooCommerce order
    // meta backup when Supabase did not accept the write; otherwise a best-effort
    // meta write runs without delaying the account response.
    const persisted = await persistIssuedTickets(unique).catch(() => false);
    if (!persisted) {
      await addOrderMeta(orderId, META_KEY, JSON.stringify(unique)).catch(() => undefined);
    } else if (metaTickets.length === 0) {
      void addOrderMeta(orderId, META_KEY, JSON.stringify(unique)).catch(() => undefined);
    }
    return unique;
  }

  const durable = await getIssuedTicketsForOrder(orderId).catch(() => []);
  return annotatePasses(durable.length > 0 ? durable : ticketsForOrder(orderId));
}
