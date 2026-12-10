"use client";

import { useEffect } from "react";

/**
 * Lock page scroll while an overlay is open.
 *
 * Reference-counted so two overlays can never fight over `body.style.overflow`
 * (open modal A → open modal B → close B must NOT unlock the page while A is
 * still on screen). The previous value is restored on the last release, and
 * the scrollbar's width is compensated so the page behind the overlay does not
 * shift sideways when the classic scrollbar disappears.
 */
let locks = 0;
let previousOverflow = "";
let previousPaddingRight = "";

export function useScrollLock(active: boolean) {
  useEffect(() => {
    if (!active) return;

    if (locks === 0) {
      const body = document.body;
      previousOverflow = body.style.overflow;
      previousPaddingRight = body.style.paddingRight;
      const scrollbar = window.innerWidth - document.documentElement.clientWidth;
      body.style.overflow = "hidden";
      if (scrollbar > 0) body.style.paddingRight = `${scrollbar}px`;
    }
    locks += 1;

    return () => {
      locks -= 1;
      if (locks === 0) {
        const body = document.body;
        body.style.overflow = previousOverflow;
        body.style.paddingRight = previousPaddingRight;
      }
    };
  }, [active]);
}
