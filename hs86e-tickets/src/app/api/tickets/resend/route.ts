import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAccountSession } from "@/lib/account-session";
import { resendTicketsForOrder } from "@/lib/email/notifications";
import { clientIp, rateLimit } from "@/lib/rate-limit";
import { getOrder } from "@/services/wp/woocommerce";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store, max-age=0" } as const;

const BodySchema = z.object({
  orderId: z.coerce.number().int().positive(),
  /** Checkout order key — proof of purchase for a guest who is not signed in. */
  orderKey: z.string().trim().min(6).max(80).optional(),
});

function adminPinOk(pin: string): boolean {
  const expected = (process.env.ADMIN_WITHDRAWAL_PIN ?? "").trim();
  const actual = (pin ?? "").trim();
  if (!expected || !actual) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Resend the ticket-delivery email for one order.
 *
 * Authorization (any one is sufficient):
 *   - `x-admin-pin` matches ADMIN_WITHDRAWAL_PIN (same gate as /admin API),
 *   - a signed-in account whose verified email is the order's billing email,
 *   - the unguessable checkout order key that was issued to the buyer.
 *
 * A resend is deliberately allowed to re-send an email that was already
 * delivered (that is the point — a typo'd address or a deleted inbox), so it
 * re-opens the same `email_notifications` row instead of being suppressed by
 * the dedupe claim. Abuse is bounded by the rate limit below.
 *
 * This route never returns 500: the notification layer catches transport
 * errors and reports them as structured outcomes.
 */
export async function POST(request: Request) {
  const parsed = BodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "A valid orderId is required", code: "invalid_payload" },
      { status: 400, headers: NO_STORE },
    );
  }
  const { orderId, orderKey } = parsed.data;

  let identity = `ip:${clientIp(request)}`;
  let authorized = adminPinOk(request.headers.get("x-admin-pin") ?? "");
  let authorization = authorized ? "admin" : "";

  if (!authorized) {
    const auth = await requireAccountSession();
    const sessionEmail = auth.ok ? auth.session.user.email.trim().toLowerCase() : "";
    if (auth.ok) identity = `user:${auth.session.user.id}`;

    // Neither a session nor an order key: answer without touching WooCommerce,
    // so a caller cannot probe which order numbers exist.
    if (!auth.ok && !orderKey) {
      return NextResponse.json(
        { error: "Sign in as the buyer, or supply the order key from your receipt.", code: "not_authorized" },
        { status: 403, headers: NO_STORE },
      );
    }

    let order: Awaited<ReturnType<typeof getOrder>> | null = null;
    try {
      order = await getOrder(orderId);
    } catch {
      return NextResponse.json(
        { error: "Tickets are temporarily unavailable. Please try again shortly.", code: "order_lookup_failed" },
        { status: 503, headers: NO_STORE },
      );
    }

    const billingEmail = String(order?.billing?.email || "").trim().toLowerCase();
    const keyMatches = Boolean(orderKey) && String(order?.order_key || "") === orderKey;

    if (sessionEmail && billingEmail && sessionEmail === billingEmail) {
      authorized = true;
      authorization = "buyer_session";
    } else if (keyMatches) {
      authorized = true;
      authorization = "order_key";
    }
  }

  if (!authorized) {
    return NextResponse.json(
      { error: "Sign in as the buyer, or supply the order key from your receipt.", code: "not_authorized" },
      { status: 403, headers: NO_STORE },
    );
  }

  // 5 resends per identity per hour — enough for a typo, useless for spam.
  const limited = rateLimit(`tickets:resend:${identity}`, 5, 60 * 60 * 1000);
  if (!limited.ok) {
    return NextResponse.json(
      { error: "Too many resend requests. Try again later.", code: "rate_limited" },
      { status: 429, headers: { ...NO_STORE, "Retry-After": "3600" } },
    );
  }

  const { result, ticketCount, recipient } = await resendTicketsForOrder(orderId);
  const body = {
    ok: result.sent,
    sent: result.sent,
    reason: result.reason,
    orderId,
    ticketCount,
    recipient,
    authorization,
  };

  if (result.sent) return NextResponse.json(body, { status: 200, headers: NO_STORE });

  // Map outcomes to an honest status without ever using 500.
  const status =
    result.reason === "no_tickets" || result.reason === "no_recipient"
      ? 404
      : result.reason === "email_not_configured" || result.reason === "demo_mode"
        ? 503
        : 502;

  return NextResponse.json(
    { ...body, error: `Ticket email was not sent (${result.reason})` },
    { status, headers: NO_STORE },
  );
}
