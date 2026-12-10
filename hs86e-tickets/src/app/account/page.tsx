import type { Metadata } from "next";

/**
 * /account — alias route for the signed-in customer account surface.
 *
 * The bottom navigation, the service worker and old bookmarks all treat
 * /account and /dashboard as the same destination, but only /dashboard had a
 * route file, so /account 404'd. Re-exporting the server page keeps ONE source
 * of truth for the identity & two-factor panel (no duplicated markup to drift).
 */
export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Account | Hot Since 86",
  description: "View your tickets, order history and wallet details.",
  robots: { index: false, follow: false },
};

export { default } from "../dashboard/page";
