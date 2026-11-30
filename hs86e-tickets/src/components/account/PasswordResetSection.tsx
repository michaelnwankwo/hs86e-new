"use client";

import Link from "next/link";
import { useId } from "react";

/**
 * Account-page "Reset password" — underlined action (matches "Install app").
 * Same same-origin GET as the login page's "Forgot password?" link:
 *   /api/account/lost-password -> 303 -> WordPress core lost-password form.
 * WordPress owns the email + new-password step; no secrets touch the client.
 *
 * 12+ character rule: surfaced to assistive tech via aria-describedby (sr-only)
 * and as a hover title — hard enforcement stays server-side (WordPress).
 * There is intentionally NO info toggle/panel; only the two actions remain.
 */

const actionTextClass =
  "inline-flex min-h-11 items-center rounded-md px-0.5 text-left text-[15px] font-semibold text-gold underline decoration-gold/50 decoration-2 underline-offset-8 transition-colors hover:text-gold-champagne hover:decoration-gold-champagne focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60";

export function PasswordResetSection() {
  const hintId = useId();

  return (
    <>
      <Link
        href="/api/account/lost-password"
        className={actionTextClass}
        aria-describedby={hintId}
        title="Reset link is emailed from WordPress. New password must be at least 12 characters."
      >
        Reset password
      </Link>
      <span id={hintId} className="sr-only">
        We email a reset link via WordPress. The new password must be at least 12 characters.
      </span>
    </>
  );
}
