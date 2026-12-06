/**
 * Ticket delivery email — sent once per paid order, after passes exist.
 *
 * Every pass carries:
 *   - its unique Ticket Code (the pass ID used at the door),
 *   - a scannable QR. The QR image is served by /api/tickets/qr from a
 *     stateless, HMAC-signed URL, so it renders even when the email is opened
 *     days later on a different serverless instance than the one that sent it.
 *     If no signing key is configured the template omits the image and the
 *     printed code remains the fallback — never a broken image.
 *   - a direct pass link and one "View / Download tickets" button back to the
 *     buyer's wallet on https://hs86eapp.netlify.app.
 */
import { escapeHtml, formatDateTime, formatMoney } from "../mailer";
import { qrImageUrl } from "../qr";
import { renderLayout } from "./layout";

export interface TicketEmailPass {
  ticketId: string;
  tier: string;
  passIndex?: number;
  passTotal?: number;
  attendeeName?: string;
  qrPayload?: string | null;
}

export interface TicketEmailInput {
  buyerName: string;
  orderId: number;
  orderKey?: string | null;
  eventName: string;
  eventVenue?: string | null;
  eventStartsAt?: string | null;
  currency?: string | null;
  total?: number | null;
  tickets: TicketEmailPass[];
  appUrl: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

function passLabel(pass: TicketEmailPass): string {
  if (pass.passIndex && pass.passTotal) return `Pass ${pass.passIndex} of ${pass.passTotal}`;
  return "Pass";
}

export function renderTicketEmail(input: TicketEmailInput): RenderedEmail {
  const base = input.appUrl.replace(/\/$/, "");
  const buyer = (input.buyerName || "there").trim();
  const eventName = input.eventName || "Your HS86E event";
  const when = formatDateTime(input.eventStartsAt);
  const walletHref = input.orderKey
    ? `${base}/tickets?order=${input.orderId}&key=${encodeURIComponent(input.orderKey)}`
    : `${base}/tickets`;

  const subject = `Your tickets · ${eventName}`;

  const cards = input.tickets
    .map((pass) => {
      const qr = qrImageUrl(base, pass.qrPayload ?? null);
      const passHref = `${base}/tickets?ticketId=${encodeURIComponent(pass.ticketId)}`;
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;background:#0F1319;border:1px solid rgba(212,175,55,0.22);border-radius:16px;">
        <tr><td style="padding:18px 18px 6px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td style="font-size:11px;letter-spacing:0.18em;text-transform:uppercase;color:#D4AF37;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">${escapeHtml(
                passLabel(pass),
              )}</td>
              <td align="right" style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#64748B;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">${escapeHtml(
                pass.tier || "General",
              )}</td>
            </tr>
          </table>
        </td></tr>
        ${
          qr
            ? `<tr><td align="center" style="padding:10px 18px 4px;">
                 <img src="${escapeHtml(qr)}" width="196" height="196" alt="QR code for ticket ${escapeHtml(
                   pass.ticketId,
                 )}" style="display:block;width:196px;height:196px;background:#FFFFFF;border-radius:12px;padding:10px;" />
               </td></tr>`
            : ""
        }
        <tr><td align="center" style="padding:12px 18px 4px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:15px;letter-spacing:0.06em;color:#F5D68D;">${escapeHtml(
          pass.ticketId,
        )}</td></tr>
        <tr><td align="center" style="padding:2px 18px 6px;font-size:11px;letter-spacing:0.16em;text-transform:uppercase;color:#64748B;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">Ticket code</td></tr>
        ${
          pass.attendeeName
            ? `<tr><td align="center" style="padding:0 18px 10px;font-size:13px;color:#94A3B8;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">${escapeHtml(
                pass.attendeeName,
              )}</td></tr>`
            : ""
        }
        <tr><td align="center" style="padding:0 18px 18px;">
          <a href="${escapeHtml(passHref)}" style="display:inline-block;color:#F8FAFC;text-decoration:none;padding:9px 16px;border-radius:10px;border:1px solid rgba(212,175,55,0.35);font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:13px;font-weight:600;">Open this pass</a>
        </td></tr>
      </table>`;
    })
    .join("");

  const summaryRows = [
    { label: "Event", value: eventName, strong: true },
    ...(when ? [{ label: "Date & time", value: when }] : []),
    ...(input.eventVenue ? [{ label: "Venue", value: input.eventVenue }] : []),
    { label: "Attendee", value: buyer },
    { label: "Order", value: `#${input.orderId}` },
    {
      label: input.tickets.length === 1 ? "Ticket" : "Tickets",
      value: `${input.tickets.length} × ${input.tickets[0]?.tier || "General"}`,
    },
    ...(typeof input.total === "number" && Number.isFinite(input.total)
      ? [{ label: "Total paid", value: formatMoney(input.total, input.currency || "NGN"), strong: true }]
      : []),
  ];

  const { html, text } = renderLayout({
    preheader: `${input.tickets.length} ticket${input.tickets.length === 1 ? "" : "s"} for ${eventName}`,
    eyebrow: "Your tickets are ready",
    title: "You're on the list",
    intro: `Hi ${buyer}, your payment cleared and your ${
      input.tickets.length === 1 ? "pass is" : "passes are"
    } below. Show the QR at the door — a screenshot works, but the live pass in your wallet is always the safest.`,
    sections: [{ heading: "Event details", rows: summaryRows }],
    customHtml: cards,
    cta: { label: "View / Download tickets", href: walletHref },
    footnote:
      "Each pass is valid for one entry. If you transferred a pass, the new holder's QR is the only valid one — the old code is void. Lost this email? Open the ticket wallet and enter your order number with its checkout key.",
    textLines: [
      `Hi ${buyer},`,
      "",
      `Event: ${eventName}`,
      ...(when ? [`When: ${when}`] : []),
      ...(input.eventVenue ? [`Venue: ${input.eventVenue}`] : []),
      `Order: #${input.orderId}`,
      "",
      ...input.tickets.flatMap((pass) => [
        `${passLabel(pass)} — ${pass.tier || "General"}`,
        `Ticket code: ${pass.ticketId}`,
        `Open pass: ${base}/tickets?ticketId=${encodeURIComponent(pass.ticketId)}`,
        "",
      ]),
      "Show the QR code (or the code above) at the door.",
    ],
  });

  return { subject, html, text };
}
