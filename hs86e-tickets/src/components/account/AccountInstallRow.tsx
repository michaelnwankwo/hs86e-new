"use client";

import { useState } from "react";
import { useInstallPrompt } from "@/components/pwa/InstallPromptContext";

/**
 * Account-page "Install app" — same ultra-clean format as the Reset password
 * row: left-aligned underlined text action, no card, no border, no icon badge.
 *
 * Behavior mirrors the full InstallAppCard (which stays untouched for /wallet):
 *   - Already installed / running standalone → renders nothing.
 *   - Native prompt available (canPrompt)   → opens the browser install prompt.
 *   - iOS                                   → toggles the inline Share→Add to
 *                                             Home Screen instructions.
 *   - Otherwise (no prompt event yet)       → toggles an inline browser-menu
 *                                             hint. Both tips render inline,
 *                                             below the button, only on tap.
 * (The global PWAInstallButton / IosInstallBanner are not mounted anywhere,
 * so fallback guidance is handled here and never invisible.)
 */

const actionTextClass =
  "inline-flex min-h-11 items-center rounded-md px-0.5 text-left text-[15px] font-semibold text-gold underline decoration-gold/50 decoration-2 underline-offset-8 transition-colors hover:text-gold-champagne hover:decoration-gold-champagne focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60";

export function AccountInstallRow() {
  const { standalone, installed, canPrompt, isIOS, install } = useInstallPrompt();
  const [tip, setTip] = useState<"none" | "ios" | "generic">("none");

  if (standalone || installed) return null;

  const handleClick = () => {
    if (canPrompt) {
      void install();
      return;
    }
    if (isIOS) {
      setTip((v) => (v === "ios" ? "none" : "ios"));
      return;
    }
    setTip((v) => (v === "generic" ? "none" : "generic"));
  };

  return (
    <div className="flex flex-col items-start">
      {/* Row 2 — same format as Reset password, directly below it */}
      <button type="button" onClick={handleClick} className={actionTextClass}>
        Install app
      </button>

      {/* Only shown after a tap, when no native prompt exists */}
      {tip === "ios" ? (
        <p role="status" className="mt-1 max-w-xs text-xs leading-5 text-ink-muted">
          On iPhone: tap <span className="font-semibold text-gold-champagne">Share</span>, then{" "}
          <span className="font-semibold text-gold-champagne">Add to Home Screen</span>.
        </p>
      ) : null}
      {tip === "generic" ? (
        <p role="status" className="mt-1 max-w-xs text-xs leading-5 text-ink-muted">
          Use your browser menu → <span className="font-semibold text-gold-champagne">Install app / Add to Home Screen</span>.
        </p>
      ) : null}
    </div>
  );
}
