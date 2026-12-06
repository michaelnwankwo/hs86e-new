/**
 * Payment receipt email — one template for both settlement families:
 *
 *   variant "deposit"  wallet top-up via Flutterwave (WLT-DEPOSIT-…)
 *   variant "order"    ticket order (wallet / Flutterwave / Stripe / free)
 *
 * Deliberately data-driven: the caller passes already-formatted strings for
 * money and dates, so this file stays free of settlement logic and cannot
 * accidentally trigger a provider call while rendering.
 */
import { escapeHtml, formatDateTime, formatMoney } from "../mailer";
import { renderLayout } from "./layout";

export interface ReceiptLine {
  label: string;
  quantity?: number;
  /** Line total in major units, when the store returned one. */
  amount?: number | null;
}

export interface ReceiptInput {
  buyerName: string;
  variant: "deposit" | "order";
  /** Major units (₦12,500.00 -> 12500). */
  amount: number;
  currency: string;
  lines?: ReceiptLine[];
  /** How the money arrived: "Wallet balance", "Flutterwave", "Stripe". */
  channel: string;
  references: { label: string; value: string }[];
  paidAt: string | Date;
  balanceAfter?: number | null;
  orderId?: number | null;
  appUrl: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export function renderReceiptEmail(input: ReceiptInput): RenderedEmail {
  const isDeposit = input.variant === "deposit";
  const amountText = formatMoney(input.amount, input.currency);
  const paidAt = formatDateTime(input.paidAt);
  const buyer = (input.buyerName || "there").trim();

  const subject = isDeposit
    ? `Wallet top-up confirmed · ${amountText}`
    : input.orderId
      ? `Payment receipt · ${amountText} · Order #${input.orderId}`
      : `Payment receipt · ${amountText}`;

  const itemRows =
    !isDeposit && input.lines && input.lines.length > 0
      ? input.lines.map((line) => ({
          label: line.quantity && line.quantity > 1 ? `${line.label} × ${line.quantity}` : line.label,
          value:
            typeof line.amount === "number" && Number.isFinite(line.amount)
              ? formatMoney(line.amount, input.currency)
              : "Included",
        }))
      : [];

  const sections = [
    {
      heading: isDeposit ? "Top-up" : "Order",
      rows: [
        ...itemRows,
        { label: "Amount paid", value: amountText, strong: true },
        ...(isDeposit && typeof input.balanceAfter === "number"
          ? [{ label: "Wallet balance now", value: formatMoney(input.balanceAfter, input.currency), strong: true }]
          : []),
        { label: "Payment method", value: input.channel },
        ...(input.orderId && !isDeposit ? [{ label: "Order number", value: `#${input.orderId}` }] : []),
        ...(paidAt ? [{ label: "Date", value: paidAt }] : []),
      ],
    },
    {
      heading: "Reference",
      rows: input.references
        .filter((ref) => ref.value)
        .map((ref) => ({ label: ref.label, value: ref.value })),
    },
  ].filter((section) => section.rows.length > 0);

  const { html, text } = renderLayout({
    preheader: `${amountText} received — ${isDeposit ? "wallet top-up" : `order #${input.orderId ?? ""}`}`,
    eyebrow: isDeposit ? "Wallet deposit receipt" : "Ticket purchase receipt",
    title: isDeposit ? "Your wallet has been topped up" : "Payment received — thank you",
    intro: isDeposit
      ? `Hi ${buyer}, we've added ${amountText} to your HS86E wallet. The balance below is live and ready to spend on tickets.`
      : `Hi ${buyer}, we've received ${amountText} for your tickets. Your passes are on their way in a separate email.`,
    highlight: { label: "Amount paid", value: amountText },
    sections,
    cta: {
      label: isDeposit ? "Open my wallet" : "View my tickets",
      href: isDeposit ? `${input.appUrl.replace(/\/$/, "")}/wallet` : `${input.appUrl.replace(/\/$/, "")}/tickets`,
    },
    footnote: `Keep this receipt — the reference above is what support needs if you ever query this payment.`,
    textLines: [
      `Hi ${buyer},`,
      "",
      isDeposit
        ? `Your HS86E wallet top-up of ${amountText} was successful.`
        : `We received ${amountText} for order #${input.orderId ?? ""}.`,
      ...(typeof input.balanceAfter === "number"
        ? [`Wallet balance now: ${formatMoney(input.balanceAfter, input.currency)}`]
        : []),
      `Payment method: ${input.channel}`,
      ...(paidAt ? [`Date: ${paidAt}`] : []),
      "",
      ...input.references.filter((r) => r.value).map((r) => `${r.label}: ${r.value}`),
    ],
  });

  return { subject, html, text };
}

/** Short plain-text summary used in structured logs (never the full body). */
export function receiptSummary(input: ReceiptInput): string {
  return `${input.variant}:${escapeHtml(String(input.orderId ?? "wallet"))}:${input.amount}:${input.currency}`;
}
