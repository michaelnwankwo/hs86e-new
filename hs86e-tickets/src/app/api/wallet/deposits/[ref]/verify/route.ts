import { NextResponse } from "next/server";
import { z } from "zod";
import { walletEnabled } from "@/lib/env";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { rateLimit } from "@/lib/rate-limit";
import { emailBudget, runWithinBudget } from "@/lib/email/deadline";
import { notifyDepositSettled, type DeliveryResult } from "@/lib/email/notifications";
import { verifyFlutterwaveTransaction } from "@/services/payments/flutterwave";
import {
  findDepositIntentByRef,
  findCompletedDepositByRef,
  getOrCreateWallet,
  recordProviderEvent,
  markProviderEvent,
  settleDeposit,
} from "@/lib/wallet/store";

export const dynamic = "force-dynamic";

const REF_PATTERN = /^WLT-DEPOSIT-[A-Z0-9]{6,40}$/;
const BodySchema = z.object({
  transactionId: z.union([z.string().min(1).max(32), z.number().int().positive()]).optional(),
});

/**
 * Return-verify fallback (missed/delayed webhook insurance).
 *
 * Query params from the Flutterwave redirect are NEVER trusted as proof of
 * payment. Settlement happens ONLY after re-fetching the transaction from
 * Flutterwave's API with FLW_SECRET_KEY and matching it against the server-side
 * deposit intent (status=successful, tx_ref === intent ref, amount and
 * currency exact). The same idempotent hs86e_settle_deposit RPC used by the
 * webhook is called, so webhook vs return-verify can never double-credit.
 */
export async function POST(request: Request, context: { params: Promise<{ ref: string }> }) {
  const started = Date.now();
  const auth = await requireAccountSession();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!walletEnabled()) return NextResponse.json({ error: "Wallet is not enabled yet" }, { status: 403 });

  const limited = rateLimit(`wallet:deposit-verify:${auth.session.user.id}`, 30, 60 * 60 * 1000);
  if (!limited.ok) return NextResponse.json({ error: "Too many attempts. Try again later." }, { status: 429 });

  const id = sessionUserId(auth.session);
  if (!id) return NextResponse.json({ error: "Invalid account session" }, { status: 401 });

  const { ref } = await context.params;
  if (!REF_PATTERN.test(ref)) return NextResponse.json({ error: "Invalid deposit reference" }, { status: 400 });

  const parsed = BodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request body" }, { status: 400 });

  try {
    const intent = await findDepositIntentByRef(ref);
    if (!intent) return NextResponse.json({ error: "Deposit not found" }, { status: 404 });
    const w = await getOrCreateWallet(id);
    if (intent.wallet_id !== w.id) return NextResponse.json({ error: "Deposit not found" }, { status: 404 });

    // Already settled (by webhook or an earlier verify) - report success idempotently.
    if (intent.status === "completed") {
      const receipt = await findCompletedDepositByRef(ref);
      return NextResponse.json({ ref, status: "completed", receiptId: receipt?.public_id ?? null, duplicate: true });
    }

    const txId = parsed.data.transactionId;
    if (txId === undefined) {
      return NextResponse.json({ ref, status: intent.status }); // no hint, no settlement, no error
    }

    const eventId = `flw-${txId}`;
    const verified = await verifyFlutterwaveTransaction(txId);
    const status = String(verified?.status ?? "").toLowerCase();
    const txRef = String(verified?.tx_ref ?? "");
    const amountMinor = Math.round(Number(verified?.amount ?? 0) * 100);
    const currencyOk = String(verified?.currency ?? "").toUpperCase() === "NGN";

    const matches =
      status === "successful" && txRef === ref && currencyOk && amountMinor === intent.amount_minor;

    if (!matches) {
      await recordProviderEvent({
        provider: "flutterwave",
        eventId,
        signatureOk: true,
        payload: { source: "return.verify", transaction_id: String(txId), status, tx_ref: txRef },
      }).catch(() => {});
      await markProviderEvent(eventId, "flutterwave", "ignored", `return_verify_failed:${status}:${txRef}`).catch(() => {});
      return NextResponse.json({ ref, status: "pending", note: "verification_failed" });
    }

    const result = await settleDeposit(intent.id, `flw_${verified?.id ?? txId}`);
    if (!result.ok) {
      await recordProviderEvent({
        provider: "flutterwave",
        eventId,
        signatureOk: true,
        payload: { source: "return.verify", transaction_id: String(txId) },
      }).catch(() => {});
      await markProviderEvent(eventId, "flutterwave", "failed", result.error ?? "settle_failed").catch(() => {});
      return NextResponse.json({ error: result.error ?? "Settlement failed" }, { status: 409 });
    }
    await recordProviderEvent({
      provider: "flutterwave",
      eventId,
      signatureOk: true,
      payload: { source: "return.verify", transaction_id: String(txId) },
    }).catch(() => {});
    await markProviderEvent(eventId, "flutterwave", "processed").catch(() => {});

    // Receipt email. Keyed by the deposit ref, so if the webhook also settles
    // this same deposit only one of the two paths actually sends.
    //
    // The wallet is already credited above; email runs on what is left of the
    // request budget and can never throw, so a mail fault cannot turn a
    // successful settlement into a 503 that the client reads as "not credited".
    if (!result.duplicate) {
      const budget = emailBudget(started);
      const fallback: DeliveryResult = { sent: false, reason: "budget_exceeded" };
      try {
        const delivered = await runWithinBudget(
          notifyDepositSettled({
            ref,
            amountMinor: intent.amount_minor,
            gatewayRef: `flw_${verified?.id ?? txId}`,
            payerEmail: intent.payer_email ?? null,
            payerName: intent.payer_name ?? null,
            balanceAfterMinor: result.availableMinor ?? null,
          }),
          budget,
          fallback,
        );
        if (!delivered.sent) {
          console.log(
            JSON.stringify({
              ns: "email",
              outcome: "return_verify_email_skipped",
              ref,
              reason: delivered.reason,
              budgetMs: Math.round(budget),
            }),
          );
        }
      } catch (err) {
        console.warn(
          "[hs86e] deposit receipt email failed (settlement unaffected):",
          err instanceof Error ? err.message : err,
        );
      }
    }

    return NextResponse.json({ ref, status: "completed", duplicate: result.duplicate ?? false });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown";
    console.error("[hs86e] deposit return-verify failed:", message);
    return NextResponse.json({ error: "Deposit verification unavailable" }, { status: 503 });
  }
}
