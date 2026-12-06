/**
 * Shared responsive email shell.
 *
 * Table-based with inline styles only: Outlook (Word renderer) ignores
 * flexbox/grid and most `<style>` blocks, so the markup follows the same
 * pattern as the existing transfer email in services/notify/transfer-mail.ts —
 * dark card, gold accents, single column that reflows on mobile.
 */
import { escapeHtml } from "../mailer";

export interface LayoutRow {
  label: string;
  value: string;
  /** Emphasise the value (totals, balances). */
  strong?: boolean;
}

export interface LayoutSection {
  heading?: string;
  rows: LayoutRow[];
}

export interface LayoutInput {
  preheader: string;
  eyebrow: string;
  title: string;
  intro?: string;
  sections?: LayoutSection[];
  /** Optional highlighted panel (amount paid, balance after). */
  highlight?: { label: string; value: string; note?: string };
  /** Pre-built rows injected between the sections and the CTA (ticket cards). */
  customHtml?: string;
  cta?: { label: string; href: string };
  footnote?: string;
  /** Plain-text mirror of the same content. */
  textLines: string[];
}

const GOLD = "#D4AF37";
const CREAM = "#F5D68D";
const INK = "#0B0E14";
const CARD = "#161B22";
const BODY = "#94A3B8";
const WHITE = "#F8FAFC";
const MUTED = "#64748B";

export function renderLayout(input: LayoutInput): { html: string; text: string } {
  const rows = (input.sections ?? [])
    .map((section) => {
      const heading = section.heading
        ? `<tr><td style="padding:20px 0 8px;font-size:11px;letter-spacing:0.18em;text-transform:uppercase;color:${GOLD};">${escapeHtml(
            section.heading,
          )}</td></tr>`
        : "";
      const body = section.rows
        .map(
          (row) => `<tr>
            <td style="padding:7px 0;border-bottom:1px solid rgba(148,163,184,0.12);color:${BODY};font-size:14px;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">${escapeHtml(
              row.label,
            )}</td>
            <td align="right" style="padding:7px 0;border-bottom:1px solid rgba(148,163,184,0.12);color:${
              row.strong ? CREAM : WHITE
            };font-size:14px;font-weight:${row.strong ? "700" : "500"};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">${escapeHtml(
              row.value,
            )}</td>
          </tr>`,
        )
        .join("");
      return `${heading}${body}`;
    })
    .join("");

  const highlight = input.highlight
    ? `<tr><td style="padding:22px 0 6px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:rgba(212,175,55,0.09);border:1px solid rgba(212,175,55,0.3);border-radius:16px;">
            <tr><td align="center" style="padding:20px 16px;">
              <div style="font-size:11px;letter-spacing:0.2em;text-transform:uppercase;color:${GOLD};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">${escapeHtml(
                input.highlight.label,
              )}</div>
              <div style="padding-top:8px;font-size:32px;line-height:1.1;color:${CREAM};font-family:Georgia,'Times New Roman',serif;">${escapeHtml(
                input.highlight.value,
              )}</div>
              ${
                input.highlight.note
                  ? `<div style="padding-top:8px;font-size:12px;color:${BODY};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">${escapeHtml(
                      input.highlight.note,
                    )}</div>`
                  : ""
              }
            </td></tr>
          </table>
        </td></tr>`
    : "";

  const cta = input.cta
    ? `<tr><td align="center" style="padding:24px 0 4px;">
          <a href="${escapeHtml(input.cta.href)}" style="display:inline-block;background:#043927;color:${WHITE};text-decoration:none;padding:14px 26px;border-radius:12px;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-weight:600;font-size:15px;border:1px solid rgba(212,175,55,0.35);">${escapeHtml(
            input.cta.label,
          )}</a>
        </td></tr>`
    : "";

  const footnote = input.footnote
    ? `<tr><td style="padding-top:20px;color:${MUTED};font-size:12px;line-height:1.6;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">${input.footnote}</td></tr>`
    : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="color-scheme" content="dark light" />
  <title>${escapeHtml(input.title)}</title>
</head>
<body style="margin:0;padding:0;background:${INK};">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(
    input.preheader,
  )}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${INK};padding:32px 14px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:${CARD};border:1px solid rgba(212,175,55,0.25);border-radius:20px;">
        <tr><td style="padding:28px 26px 26px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            <tr><td style="font-size:11px;letter-spacing:0.22em;text-transform:uppercase;color:${GOLD};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">Hot Since 86 Entertainment</td></tr>
            <tr><td style="padding-top:6px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:${MUTED};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">${escapeHtml(
              input.eyebrow,
            )}</td></tr>
            <tr><td style="padding-top:14px;font-size:26px;line-height:1.25;color:${WHITE};font-family:Georgia,'Times New Roman',serif;">${escapeHtml(
              input.title,
            )}</td></tr>
            ${
              input.intro
                ? `<tr><td style="padding-top:12px;color:${BODY};font-size:14px;line-height:1.65;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">${escapeHtml(
                    input.intro,
                  )}</td></tr>`
                : ""
            }
            ${highlight}
            <tr><td style="padding-top:8px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>
            </td></tr>
            ${input.customHtml ? `<tr><td>${input.customHtml}</td></tr>` : ""}
            ${cta}
            ${footnote}
          </table>
        </td></tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;">
        <tr><td align="center" style="padding:18px 8px 0;color:${MUTED};font-size:11px;line-height:1.6;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">
          HS86E Tickets · Hot Since 86 Entertainment<br />
          This is an automated message about a payment you made. Replies are not monitored.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  const text = [
    "HOT SINCE 86 ENTERTAINMENT",
    input.title,
    "",
    ...input.textLines,
    ...(input.cta ? ["", `${input.cta.label}: ${input.cta.href}`] : []),
    "",
    "HS86E Tickets — automated message. Replies are not monitored.",
  ].join("\n");

  return { html, text };
}
