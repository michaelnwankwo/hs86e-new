"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";

type AuthAwareShellProps = {
  children: ReactNode;
  header: ReactNode;
  footer: ReactNode;
  bottomNav: ReactNode;
};

const AUTH_PATHS = new Set(["/login", "/signup"]);

/**
 * APP SHELL — the single owner of horizontal gutters and bottom-nav clearance.
 *
 * Root layout hands every route to this shell, so page-level components only
 * ever declare their *internal* rhythm (space-y-*, gap-*) — never `px-*` page
 * gutters, `max-w-*` page widths, or bottom padding. That keeps the two offset
 * panels (e.g. full-bleed /games) aligned with every standard page and makes
 * "the floating dock overlaps the last card" impossible by construction:
 *
 *   <main>   px-4 sm:px-6 lg:px-8  (+ max-w-* and space-y-* per route)
 *   <footer> same gutters + pb-28 sm:pb-32 lg:pb-24 → the dock clearance.
 *
 * Clearance lives on the footer because it is the LAST element in the shell:
 * one owner means the nav can never overlap the final card, and there is no
 * double 7rem+7rem gap from clearing on both <main> and <footer>.
 *
 * `overflow-x-hidden` at the shell level guarantees no page can introduce
 * horizontal scroll (100vw full-bleed sections are clipped, not scrolled).
 */
const AUTH_PATHS_MAIN_CLASS =
  "flex min-h-[100dvh] w-full items-center justify-center px-4 py-10 sm:px-6";

export function AuthAwareShell({
  children,
  header,
  footer,
  bottomNav,
}: AuthAwareShellProps) {
  const pathname = usePathname();
  const normalizedPath = pathname?.replace(/\/+$/, "") || "/";
  const isAuthPage = AUTH_PATHS.has(normalizedPath);

  return (
    <div className="flex w-full flex-col overflow-x-hidden">
      {!isAuthPage ? header : null}
      <main
        className={
          isAuthPage
            ? AUTH_PATHS_MAIN_CLASS
            : "w-full flex-1 px-4 pb-4 pt-4 sm:px-6 sm:pb-6 sm:pt-6 lg:px-8 lg:pb-8 lg:pt-8"
        }
        style={
          isAuthPage
            ? {
                backgroundColor: "#0B0E14",
                backgroundImage:
                  "radial-gradient(ellipse at top, rgba(212, 175, 55,  0.10), transparent 56%)",
              }
            : undefined
        }
      >
        {isAuthPage ? <div className="w-full max-w-md">{children}</div> : children}
      </main>
      {!isAuthPage ? footer : null}
      {!isAuthPage ? bottomNav : null}
    </div>
  );
}
