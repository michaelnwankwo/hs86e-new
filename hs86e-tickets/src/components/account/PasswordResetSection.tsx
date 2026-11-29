"use client";

import Link from "next/link";
import { useId, useState } from "react";

/**
 * Account-page password reset — compact button + toggleable "i" info panel.
 * Mirrors the login page's "Forgot password?" flow exactly: the reset action
 * is a same-origin GET to /api/account/lost-password, which 303-redirects to
 * WordPress core's native lost-password form. No secrets/tokens ever touch the
 * client; WordPress owns the email step and the actual password update.
 *
 * The 12+ character guidance lives in the hidden info panel (sign-up enforces
 * 12 on its side; WP's reset screen enforces WP's rules — hard enforcement
 * needs WP-side validation). The info panel is hidden by default and only
 * toggled by the "i" button (keyboard: Enter/Space toggles, Escape closes).
 */
export function PasswordResetSection({ email }: { email: string }) {
  const [open, setOpen] = useState(false);
  const infoId = useId();

  return (
    <section
      aria-labelledby="password-reset-heading"
      className="rounded-2xl border border-gold/20 bg-surface-raised/70 px-4 py-4 backdrop-blur-md sm:px-5"
    >
      {/* Button-first row: stacks naturally at 375–430px, one line on desktop. */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 id="password-reset-heading" className="font-display text-base text-ink sm:text-lg">
            Password
          </h2>
          <p className="text-xs text-ink-muted">Reset via a secure email link</p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Link
            href="/api/account/lost-password"
            className="inline-flex min-h-11 items-center justify-center rounded-xl border border-gold/30 px-4 text-sm font-semibold text-gold transition-colors hover:border-gold/60 hover:bg-gold/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60"
          >
            Reset password
          </Link>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }}
            aria-label={open ? "Hide password reset details" : "Show password reset details"}
            aria-expanded={open}
            aria-controls={infoId}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-gold/30 text-gold transition-colors hover:border-gold/60 hover:bg-gold/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
              <line x1="12" y1="10.8" x2="12" y2="16.2" strokeLinecap="round" />
              <line x1="12" y1="7.6" x2="12" y2="7.7" strokeLinecap="round" strokeWidth="2.4" />
            </svg>
          </button>
        </div>
      </div>

      {/* Hidden by default — rendered only while the "i" toggle is open. */}
      {open ? (
        <div
          id={infoId}
          role="region"
          aria-label="Password reset details"
          className="mt-3 w-full rounded-xl border border-gold/15 bg-[#0b0b0b]/60 p-4"
        >
          <p className="text-xs leading-5 text-ink-muted">
            We&apos;ll email a reset link to{" "}
            <span className="break-words font-semibold text-ink">{email}</span>. The link works once and expires shortly.
            The reset page itself is hosted by WordPress — the same one the sign-in page&apos;s
            &quot;Forgot password?&quot; link uses.
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs leading-5 text-ink-muted/90">
            <li>Choose a new password of at least 12 characters (same strength as sign-up).</li>
            <li>After resetting, sign in again with the new password on any device.</li>
            <li>If the reset page fails to load (e.g. a 404), contact support instead of retrying.</li>
          </ul>
        </div>
      ) : null}
    </section>
  );
}
