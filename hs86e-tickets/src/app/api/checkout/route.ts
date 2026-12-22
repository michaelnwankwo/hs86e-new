import { NextResponse } from "next/server";
import { z } from "zod";
import { CHECKOUT_RATE_MAX, CHECKOUT_RATE_WINDOW_MS } from "@/lib/constants";
import { appUrl, hasFlutterwave, hasStripe, hasWooCommerce, isDemoMode, walletEnabled, walletFrozen } from "@/lib/env";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { CheckoutError, safeDetail, upstreamStatus } from "@/lib/checkout-error";
import { normalizeCurrency, parseDecimalAmount, roundMoney } from "@/lib/currency";
import { notifyOrderSettled } from "@/lib/email/notifications";
import { debitWalletForOrder } from "@/lib/wallet/store";
import { clientIp, rateLimit } from "@/lib/rate-limit";
import { getEvent } from "@/services/catalog";
import { createDemoOrder } from "@/services/demo/store";
import { completeOrder, createPendingOrder } from "@/services/wp/woocommerce";
import { ensureIssuedTickets } from "@/services/tickets/issue";
import { createStripeCheckoutSession } from "@/services/payments/stripe";
import { createFlutterwavePayment } from "@/services/payments/flutterwave";

const bodySchema = z.object({
  eventSlug: z.string().min(1),
  variationId: z.string().min(1),
  quantity: z.coerce.number().int().min(1).max(10),
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().email(),
  phone: z.string().trim().min(7).max(24),
  gateway: z.enum(["stripe", "flutterwave", "wallet"]),
});

/** Currencies Flutterwave can charge on this store (identifier of intent only). */
const FLUTTERWAVE_CURRENCIES = new Set([
  "NGN",
  "USD",
  "GBP",
  "EUR",
  "KES",
  "GHS",
  "ZAR",
  "UGX",
  "TZS",
  "RWF",
  "XAF",
  "XOF",
  "EGP",
  "MAD",
]);

const NO_STORE = { "Cache-Control": "no-store, max-age=0" } as const;

/**
 * Checkout settles, mints passes and now hands off receipts/ticket emails
 * inside the request; the extra headroom keeps a slow mail provider from
 * turning an already-paid order into a platform timeout.
 */
export const maxDuration = 60;

type PendingOrder = { id: number; orderKey: string; currency?: string; total?: string; status?: string };

function errorResponse(error: unknown, requestId: string) {
  if (error instanceof CheckoutError) {
    console.warn(
      `[hs86e] checkout ${requestId} → ${error.status} ${error.code}: ${error.message}${
        error.detail ? ` | ${error.detail}` : ""
      }`,
    );
    return NextResponse.json(
      { error: error.message, code: error.code, detail: error.detail, requestId },
      { status: error.status, headers: NO_STORE },
    );
  }
  // Genuinely unexpected: keep the friendly banner, but attach a code + request
  // id (and a redacted detail) so the failure is traceable instead of invisible.
  console.error(`[hs86e] checkout ${requestId} recovered from unexpected failure:`, error);
  return NextResponse.json(
    {
      error: "Checkout is temporarily unavailable. Please try again shortly.",
      code: "checkout_internal_error",
      detail: safeDetail(error),
      requestId,
    },
    { status: 503, headers: NO_STORE },
  );
}

function orderFailure(error: unknown): CheckoutError {
  const status = upstreamStatus(error);
  const detail = safeDetail(error);
  if (status === 401 || status === 403) {
    return new CheckoutError(
      502,
      "woocommerce_auth_failed",
      "Ticket sales are temporarily unavailable: the ticketing store rejected our order request. Please try again shortly.",
      detail,
    );
  }
  return new CheckoutError(
    502,
    "woocommerce_order_failed",
    "We couldn't reserve your tickets in the ticketing store. Please try again in a moment.",
    detail,
  );
}

/**
 * Complete the WooCommerce order, then mint passes. A paid wallet debit must
 * never be lost to a minting hiccup, so pass issuance failures are logged and
 * retried by /api/tickets on the success page instead of failing the response.
 */
async function finalizeOrder(order: PendingOrder, paymentRef: string, requestId: string, channel: string) {
  try {
    await completeOrder(order.id, paymentRef);
  } catch (error) {
    console.error(`[hs86e] checkout ${requestId} order ${order.id} paid (${paymentRef}) but completion failed:`, error);
    throw new CheckoutError(
      502,
      "order_settlement_failed",
      `Your payment was recorded (order #${order.id}) but the ticketing store did not confirm it. Please do not pay again — retry in a minute or contact support with this order number.`,
      safeDetail(error),
    );
  }
  try {
    await ensureIssuedTickets(order.id);
  } catch (error) {
    console.error(`[hs86e] checkout ${requestId} order ${order.id} paid but pass issuance failed:`, error);
  }
  // Receipt + ticket delivery happen here, server-side, at settlement time —
  // never from the success page. Both are idempotent and non-throwing: an email
  // problem must not fail a checkout whose money already moved.
  await notifyOrderSettled({ orderId: order.id, paymentRef, channel });
}

export async function POST(request: Request) {
  const requestId = `chk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    return await handleCheckout(request, requestId);
  } catch (err) {
    return errorResponse(err, requestId);
  }
}

async function handleCheckout(request: Request, requestId: string) {
  // Throttle order creation to blunt checkout spam / order-ID flooding.
  const ip = clientIp(request);
  const limited = rateLimit(`checkout:${ip}`, CHECKOUT_RATE_MAX, CHECKOUT_RATE_WINDOW_MS);
  if (!limited.ok) {
    return NextResponse.json(
      { error: "Too many checkout attempts. Wait and try again.", code: "rate_limited", requestId },
      { status: 429, headers: { ...NO_STORE, "Retry-After": "900" } },
    );
  }

  const json = await request.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid checkout payload", code: "invalid_payload", issues: parsed.error.flatten(), requestId },
      { status: 400, headers: NO_STORE },
    );
  }

  const input = parsed.data;
  const event = await getEvent(input.eventSlug);
  if (!event) {
    throw new CheckoutError(404, "event_not_found", "This event is no longer available.");
  }
  const variation = event.variations.find((v) => v.id === input.variationId);
  if (!variation) {
    throw new CheckoutError(
      404,
      "tier_not_found",
      "That ticket tier is no longer available. Refresh the event page and pick a tier again.",
      `event=${event.id} tier=${input.variationId}`,
    );
  }
  if (variation.stock !== null && variation.stock < input.quantity) {
    throw new CheckoutError(409, "insufficient_stock", "Not enough tickets remaining for that tier.");
  }

  // WordPress/WooCommerce currency normalization: NGN/₦/naira (and a stale
  // "USD" left over from the currency switch) all resolve to one ISO code.
  const currency = normalizeCurrency(event.currency, "NGN");
  const tierCurrency = normalizeCurrency(variation.currency || currency, currency);
  if (tierCurrency !== currency) {
    throw new CheckoutError(
      409,
      "currency_mismatch",
      `This ticket tier is priced in ${tierCurrency} while the event is listed in ${currency}. The organiser needs to re-save the tier price in ${currency}.`,
      `event=${event.id} tier=${variation.id}`,
    );
  }

  const price = Number(variation.price);
  if (!Number.isFinite(price) || price < 0) {
    throw new CheckoutError(
      409,
      "invalid_price",
      "This ticket's price could not be read from the ticketing store. Please refresh the event page.",
      `tier=${variation.id} price=${String(variation.price)}`,
    );
  }
  const amount = roundMoney(price * input.quantity);
  if (!Number.isFinite(amount) || amount < 0) {
    throw new CheckoutError(409, "invalid_amount", "This ticket's total could not be calculated. Please refresh the event page.");
  }
  const description = `${event.name} · ${variation.name} × ${input.quantity}`;
  const redirectTo = (order: PendingOrder) =>
    `${appUrl()}/checkout/success?order=${order.id}&key=${order.orderKey}`;

  // ---- Demo mode: no WordPress order, no wallet money movement. ----
  if (isDemoMode()) {
    const order = createDemoOrder({
      email: input.email,
      name: input.name,
      phone: input.phone,
      eventSlug: event.slug,
      variationId: variation.id,
      quantity: input.quantity,
      gateway: input.gateway === "wallet" ? "flutterwave" : input.gateway,
    });
    return NextResponse.json(
      {
        orderId: order.id,
        orderKey: order.orderKey,
        gateway: input.gateway === "wallet" ? "flutterwave" : input.gateway,
        redirectUrl: `${appUrl()}/checkout/simulate?order=${order.id}&key=${order.orderKey}&gateway=${input.gateway}`,
        currency,
        demo: true,
        requestId,
      },
      { headers: NO_STORE },
    );
  }

  if (!hasWooCommerce()) {
    throw new CheckoutError(
      503,
      "woocommerce_not_configured",
      "Ticket sales are not configured yet: WooCommerce REST credentials are missing.",
    );
  }

  // ---- Gateway preconditions, BEFORE any WordPress order is created. ----
  let walletUserId: number | null = null;
  let walletAmountMinor = 0;

  // Resolve the signed-in account once. Guests still check out normally; the
  // session is only required for wallet payment. When present, the WooCommerce
  // order is linked to the customer ID and carries the account email so passes
  // bought in this app always show in the account wallet.
  const sessionResult = await requireAccountSession();
  const accountSession = sessionResult.ok ? sessionResult.session : null;
  const accountUserId = accountSession ? sessionUserId(accountSession) : 0;
  const accountEmail = accountSession?.user.email.trim().toLowerCase() || undefined;

  if (input.gateway === "wallet") {
    if (!walletEnabled() || walletFrozen()) {
      throw new CheckoutError(
        503,
        walletFrozen() ? "wallet_frozen" : "wallet_disabled",
        "Wallet payments are currently unavailable. Please pay with Flutterwave instead.",
      );
    }
    if (currency !== "NGN") {
      throw new CheckoutError(
        400,
        "wallet_currency_unsupported",
        `Your wallet balance can only pay for Naira (NGN) events — this event is priced in ${currency}.`,
      );
    }
    if (!sessionResult.ok) {
      throw sessionResult.status === 401
        ? new CheckoutError(401, "wallet_sign_in_required", "Sign in to pay with your wallet balance.")
        : new CheckoutError(
            503,
            "account_service_unavailable",
            "We couldn't verify your account session. Sign in again or pay with Flutterwave.",
            sessionResult.error,
          );
    }
    const userId = sessionUserId(sessionResult.session);
    if (!userId) {
      throw new CheckoutError(401, "wallet_invalid_session", "Your account session is invalid. Sign in again to use your wallet.");
    }
    walletUserId = userId;
    walletAmountMinor = Math.round(amount * 100);
    if (amount > 0 && walletAmountMinor <= 0) {
      throw new CheckoutError(400, "invalid_amount", "This ticket's price is below the smallest chargeable amount.");
    }
  }

  if (input.gateway === "stripe") {
    if (!hasStripe()) {
      throw new CheckoutError(503, "stripe_not_configured", "Card payments are not configured yet. Please pay with Flutterwave.");
    }
    if (currency === "NGN") {
      // Stripe does not support NGN — surface it instead of a 503 banner.
      throw new CheckoutError(
        400,
        "stripe_currency_unsupported",
        "Stripe cannot charge Naira (NGN). Choose Flutterwave or your wallet for this event.",
      );
    }
  }

  if (input.gateway === "flutterwave") {
    if (!hasFlutterwave()) {
      throw new CheckoutError(503, "flutterwave_not_configured", "Flutterwave is not configured yet. Please try again later.");
    }
    if (!FLUTTERWAVE_CURRENCIES.has(currency)) {
      throw new CheckoutError(
        400,
        "flutterwave_currency_unsupported",
        `Flutterwave cannot charge ${currency} on this store.`,
      );
    }
  }

  // ---- Real WooCommerce order ----
  let order: PendingOrder;
  try {
    order = await createPendingOrder({
      event,
      variationId: variation.id,
      quantity: input.quantity,
      name: input.name,
      email: input.email,
      phone: input.phone,
      gateway: input.gateway === "wallet" ? "flutterwave" : input.gateway,
      customerId: accountUserId > 0 ? accountUserId : undefined,
      accountEmail,
    });
  } catch (error) {
    throw orderFailure(error);
  }

  const orderCurrency = normalizeCurrency(order.currency, currency);
  if (orderCurrency !== currency) {
    throw new CheckoutError(
      409,
      "currency_mismatch",
      `The ticketing store created this order in ${orderCurrency}, but the event is priced in ${currency}. The organiser needs to re-save the tier price in ${currency}.`,
      `order=${order.id} requested=${currency} store=${orderCurrency}`,
    );
  }
  const orderTotal = parseDecimalAmount(order.total);
  if (Number.isFinite(orderTotal) && Math.abs(orderTotal - amount) > 0.01) {
    console.warn(
      `[hs86e] checkout ${requestId} order ${order.id}: WooCommerce total ${order.total} differs from computed ${amount} ${currency}`,
    );
  }

  // Free tier: complete immediately, no gateway.
  if (amount === 0) {
    await finalizeOrder(order, `free_${order.id}`, requestId, "free");
    return NextResponse.json(
      {
        orderId: order.id,
        orderKey: order.orderKey,
        gateway: input.gateway,
        redirectUrl: redirectTo(order),
        currency,
        requestId,
      },
      { headers: NO_STORE },
    );
  }

  // ---- Wallet: atomic Supabase debit, then settle + mint ----
  if (input.gateway === "wallet" && walletUserId !== null) {
    let debit: { ok: boolean; duplicate?: boolean; error?: string; availableMinor?: number };
    try {
      debit = await debitWalletForOrder({
        userId: walletUserId,
        amountMinor: walletAmountMinor,
        orderRef: `WLT-ORD-${order.id}`,
        description,
      });
    } catch (error) {
      // The RPC/database failed — say so, and tell the buyer no money moved.
      throw new CheckoutError(
        503,
        "wallet_service_error",
        "Your wallet could not be charged right now, so no money was taken. Please try again in a moment or pay with Flutterwave.",
        safeDetail(error),
      );
    }

    if (!debit.ok) {
      const failure = debit.error ?? "unknown";
      const mapped: Record<string, { status: number; code: string; message: string }> = {
        insufficient_balance: {
          status: 400,
          code: "insufficient_funds",
          message: "Insufficient wallet balance for this order. Top up in Wallet or pay with Flutterwave.",
        },
        wallet_not_found: {
          status: 409,
          code: "wallet_missing",
          message: "No wallet is linked to this account yet. Open Wallet once, then retry.",
        },
        wallet_not_active: {
          status: 423,
          code: "wallet_inactive",
          message: "This wallet is not active. Please contact support.",
        },
        invalid_amount: {
          status: 400,
          code: "invalid_amount",
          message: "This order amount is not chargeable.",
        },
        invalid_order_ref: {
          status: 500,
          code: "invalid_order_ref",
          message: "The order reference is invalid. Please retry checkout.",
        },
      };
      const known = mapped[failure] ?? {
        status: 502,
        code: "wallet_debit_failed",
        message: "Wallet payment failed. No money was taken.",
      };
      throw new CheckoutError(known.status, known.code, known.message, `wallet=${failure} order=${order.id}`);
    }

    await finalizeOrder(order, `wallet:${order.id}`, requestId, "wallet");
    return NextResponse.json(
      {
        orderId: order.id,
        orderKey: order.orderKey,
        gateway: "wallet",
        redirectUrl: redirectTo(order),
        currency,
        requestId,
      },
      { headers: NO_STORE },
    );
  }

  if (input.gateway === "stripe") {
    let session: { url: string };
    try {
      session = await createStripeCheckoutSession({
        orderId: order.id,
        orderKey: order.orderKey,
        email: input.email,
        name: input.name,
        amount,
        currency,
        description,
      });
    } catch (error) {
      throw new CheckoutError(
        502,
        "stripe_error",
        "Stripe could not open a payment page. Please try again or pay with Flutterwave.",
        safeDetail(error),
      );
    }
    return NextResponse.json(
      {
        orderId: order.id,
        orderKey: order.orderKey,
        gateway: "stripe",
        redirectUrl: session.url,
        currency,
        requestId,
      },
      { headers: NO_STORE },
    );
  }

  let payment: { url: string };
  try {
    payment = await createFlutterwavePayment({
      orderId: order.id,
      orderKey: order.orderKey,
      email: input.email,
      name: input.name,
      phone: input.phone,
      amount,
      currency,
      description,
    });
  } catch (error) {
    throw new CheckoutError(
      502,
      "flutterwave_error",
      "Flutterwave could not open a payment page. Please try again in a moment.",
      safeDetail(error),
    );
  }
  return NextResponse.json(
    {
      orderId: order.id,
      orderKey: order.orderKey,
      gateway: "flutterwave",
      redirectUrl: payment.url,
      currency,
      requestId,
    },
    { headers: NO_STORE },
  );
}
