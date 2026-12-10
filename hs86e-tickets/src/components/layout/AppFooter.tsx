import { BRAND } from "@/lib/constants";

/**
 * Global footer. Gutters mirror <main> exactly (px-4 sm:px-6 lg:px-8) so the
 * legal line stays optically aligned with page content.
 *
 * Bottom clearance lives HERE, not on <main>: the footer is the last thing in
 * the shell, so this padding is what guarantees the floating bottom navigation
 * never sits on top of the final card/button — on any route, at any length.
 *   mobile  pb-28  (7rem)  — dock + safe-area inset
 *   tablet  pb-32  (8rem)
 *   desktop pb-24  (6rem)  — dock is narrower, more slack available
 */
export function AppFooter() {
  return (
    <footer className="w-full px-4 pb-28 pt-8 text-center text-[11px] uppercase tracking-[0.16em] text-ink-dim sm:px-6 sm:pb-32 lg:px-8 lg:pb-24">
      {BRAND.legalName} · {BRAND.documentId}
    </footer>
  );
}
