import Link from "next/link";
import { MailCheck } from "lucide-react";

/**
 * Account-page password reset. Intentionally mirrors the login page's
 * "Forgot password?" flow: it points at the same same-origin API route
 * (/api/account/lost-password), which 303-redirects to WordPress core's
 * native lost-password form. No secrets or tokens are handled by the client;
 * WordPress owns the email step and the actual password update.
 *
 * The new password is chosen on the WordPress reset screen. Advise at least
 * 12 characters there (same strength as sign-up). Hard enforcement requires
 * WP-side validation — e.g. a password-policy plugin, or the hs86e-wallet
 * /customer/lost-password endpoint once it ships.
 */
export function PasswordResetSection({ email }: { email: string }) {
  return (
    <section aria-labelledby="password-reset-heading" className="rounded-2xl border border-gold/20 bg-surface-raised/70 p-5 backdrop-blur-md">
      <div className="flex items-center gap-2">
        <MailCheck className="h-5 w-5 text-gold" aria-hidden />
        <h2 id="password-reset-heading" className="font-display text-lg text-ink">Password</h2>
      </div>
      <p className="mt-2 text-sm leading-6 text-ink-muted">
        Use the same secure flow as the &quot;Forgot password?&quot; link on the sign-in page. We&apos;ll email a reset link to{" "}
        <span className="font-semibold text-ink">{email}</span>. The link works once and expires shortly.
      </p>
      <ul className="mt-3 list-disc space-y-1 pl-5 text-xs leading-5 text-ink-muted/90">
        <li>The reset page is hosted by WordPress — the same one the sign-in page sends you to.</li>
        <li>Choose a new password of at least 12 characters (same strength as sign-up).</li>
        <li>After resetting, sign in again with the new password on any device.</li>
      </ul>
      <Link
        href="/api/account/lost-password"
        className="mt-4 inline-flex min-h-11 items-center justify-center rounded-xl border border-gold/30 px-4 text-sm font-semibold text-gold transition-colors hover:border-gold/60 hover:bg-gold/10"
      >
        Send me a reset link
      </Link>
      <p className="mt-3 text-xs text-ink-muted/80">
        Link doesn&apos;t work? The reset page lives on our WordPress site — if it fails to load, contact support instead of retrying.
      </p>
    </section>
  );
}
