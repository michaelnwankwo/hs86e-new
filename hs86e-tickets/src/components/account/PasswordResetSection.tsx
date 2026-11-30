"use client";

import Link from "next/link";
import { useId, useState } from "react";

/**
 * Account-page password reset — ultra-clean, left-aligned.
 * Underlined text action + circular "i" toggle; the info panel is
 * HIDDEN BY DEFAULT and only rendered while the toggle is open.
 *
 * The reset action is a same-origin GET to /api/account/lost-password, which
 * 303-redirects to WordPress core's native lost-password form — the exact
 * contract used by the login page's "Forgot password?" link. WordPress owns
 * the email step and the password update; no secrets/tokens touch the client.
 *
 * 12+ character guidance lives in the hidden panel. Hard enforcement of the
 * 12+ rule stays on the WordPress side (client-side can only advise).
 */

const actionTextClass =
  "inline-flex min-h-11 items-center rounded-md px-0.5 text-left text-[15px] font-semibold text-gold underline decoration-gold/50 decoration-2 underline-offset-8 transition-colors hover:text-gold-champagne hover:decoration-gold-champagne focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60";

export function PasswordResetSection({ email }: { email: string }) {
  const [open, setOpen] = useState(false);
  const infoId = useId();

  return (
    <div className="flex flex-col items-start">
      {/* Row 1 — left-aligned underline action + circular "i" toggle */}
      <div className="flex items-center gap-2.5">
        <Link href="/api/account/lost-password" className={actionTextClass}>
          Reset password
        </Link>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }}
          aria-label={open ? "Hide password reset details" : "Show password reset details"}
          aria-expanded={open}
          aria-controls={infoId}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-gold/40 text-gold transition-colors hover:border-gold-champagne hover:text-gold-champagne focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className="h-5 w-5" aria-hidden="true">
            <circle cx="12" cy="12" r="9.2" />
            <line x1="12" y1="10.9" x2="12" y2="16.3" strokeLinecap="round" />
            <line x1="12" y1="7.6" x2="12" y2="7.7" strokeLinecap="round" strokeWidth="2.3" />
          </svg>
        </button>
      </div>

      {/* Hidden by default — rendered only while the "i" toggle is open */}
      {open ? (
        <div
          id={infoId}
          role="region"
          aria-label="Password reset details"
          className="mt-1 w-full max-w-md border-l-2 border-gold/30 pl-3"
        >
          <p className="text-xs leading-5 text-ink-muted">
            We&apos;ll email a reset link to{" "}
            <span className="break-words font-semibold text-ink">{email}</span>. The link works once and expires
            shortly. The reset page itself is hosted by WordPress — the same one the sign-in page&apos;s
            &quot;Forgot password?&quot; link uses.
          </p>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-xs leading-5 text-ink-muted/90">
            <li>Choose a new password of at least 12 characters (same strength as sign-up).</li>
            <li>After resetting, sign in again with the new password on any device.</li>
            <li>If the reset page fails to load (e.g. a 404), contact support instead of retrying.</li>
          </ul>
        </div>
      ) : null}
    </div>
  );
}
