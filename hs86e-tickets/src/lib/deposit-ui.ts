/**
 * Deposit UI pause gate (client bundle).
 *
 * Set NEXT_PUBLIC_WALLET_DEPOSITS_UI=false in Netlify (Production scope) to
 * hide the "Add money" CTAs and show a paused notice instead - a SIDE station,
 * not a money-path lock:
 *   - Withdrawals keep working (balances/ledger untouched).
 *   - The deposits API (/api/wallet/deposit) still works server-side; use
 *     WALLET_FREEZE=true if you also want to STOP new deposits at the API.
 *   - Refund/settle flow unchanged; FLW-verified intents still settle.
 *
 * Unset (or anything other than "false") = today's behaviour.
 * Toggle back on: set the var to "true" (or delete it) -> Clear cache & deploy.
 * NEXT_PUBLIC_* is inlined at BUILD time, so a redeploy/clear-cache is required.
 */
export function depositsPausedUI(): boolean {
  return (process.env.NEXT_PUBLIC_WALLET_DEPOSITS_UI ?? "").trim().toLowerCase() === "false";
}
