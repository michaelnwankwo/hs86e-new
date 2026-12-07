/**
 * Time budget for post-settlement email work.
 *
 * WHY THIS EXISTS
 * ---------------
 * Settlement code runs inside a synchronous serverless function that a payment
 * provider is timing (Flutterwave: 60 s, Netlify synchronous Next.js functions:
 * 10 s on Free, 26 s on Pro). Email is an external network call with its own
 * 5 s timeout, and a ticket order can send two of them. Awaiting both unbounded
 * could push the handler past the platform cap: the function is killed, the
 * provider never receives the 200, and - even though the money settled - the
 * delivery shows as failed and is retried forever.
 *
 * So every caller does:
 *
 *   const budget = emailBudget(startedAt);   // ms left for email
 *   await runWithinBudget(notifyDepositSettled(...), budget, fallback);
 *
 * The deposit/order is already committed before this runs, so a skipped or
 * timed-out email never affects money. Worst case one receipt is late, which is
 * strictly better than a webhook that never acknowledges.
 */

/**
 * Wall-clock ms from handler entry after which email work is abandoned. Chosen
 * below Netlify's 10 s synchronous ceiling to leave room for the response.
 */
export const SETTLEMENT_EMAIL_DEADLINE_MS = 7_500;

/** Below this there is not enough time to be worth starting a network call. */
export const MIN_EMAIL_BUDGET_MS = 750;

/** Milliseconds left for email work, never negative. */
export function emailBudget(startedAt: number, deadlineMs: number = SETTLEMENT_EMAIL_DEADLINE_MS): number {
  return Math.max(0, deadlineMs - (Date.now() - startedAt));
}

/**
 * Race `work` against the budget. Never throws:
 *  - resolves with the work result when it finishes in time;
 *  - resolves with `fallback` when the budget runs out (the work keeps running
 *    in the background and any late rejection is swallowed).
 */
export async function runWithinBudget<T>(work: Promise<T>, budgetMs: number, fallback: T): Promise<T> {
  // Attach a handler immediately so a late rejection can never surface as an
  // unhandled rejection after this function has already returned.
  work.catch(() => {});

  if (budgetMs < MIN_EMAIL_BUDGET_MS) return fallback;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), budgetMs);
  });

  try {
    return await Promise.race([work, guard]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
