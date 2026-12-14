import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { settleWithdrawal, supabaseAdmin } from "@/lib/wallet/store";
import {
  FlutterwaveTransferError,
  initiateFlutterwaveTransfer,
  resolveFlutterwaveAccount,
} from "@/services/payments/flutterwave";
import { findBankByCode } from "@/services/payments/banks";

function verifyAdminPin(pin: string): boolean {
  const expected = process.env.ADMIN_WITHDRAWAL_PIN?.trim() ?? "";
  const actual = pin.trim();
  if (!expected || !actual) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(
  req: Request,
  context: { params: Promise<{ ref: string }> },
) {
  const pin = req.headers.get("x-admin-pin") ?? "";
  if (!(await verifyAdminPin(pin))) {
    return NextResponse.json({ error: "Invalid admin PIN" }, { status: 403 });
  }
  const { ref } = await context.params;
  if (!ref) {
    return NextResponse.json({ error: "Missing withdrawal reference" }, { status: 400 });
  }
  let body: { action?: string };
  try {
    body = (await req.json()) as { action?: string };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const action = body.action;
  if (action !== "approve" && action !== "reject") {
    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  }
  const db = supabaseAdmin();
  if (!db) {
    return NextResponse.json({ error: "Database unavailable" }, { status: 503 });
  }
  const { data: row, error: fetchErr } = await db
    .from("withdrawal_requests")
    .select("public_id, net_minor, bank_code, bank_name, account_number, account_name, status")
    .eq("public_id", ref)
    .maybeSingle();
  if (fetchErr) {
    return NextResponse.json({ error: fetchErr.message }, { status: 500 });
  }
  if (!row) {
    return NextResponse.json({ error: "Withdrawal not found" }, { status: 404 });
  }
  if (row.status !== "reserved") {
    return NextResponse.json({ error: `Withdrawal is already ${row.status}` }, { status: 409 });
  }
  if (action === "reject") {
    try {
      const settled = await settleWithdrawal(ref, "reversed");
      if (!settled.ok) {
        return NextResponse.json(
          { error: `Could not reverse ${ref}: ${settled.error ?? "settlement failed"}. The withdrawal is still ${row.status}.` },
          { status: 500 },
        );
      }
      return NextResponse.json({ ok: true, outcome: "reversed", settled });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "settlement RPC failed";
      return NextResponse.json({ error: `Could not reverse ${ref}: ${msg}` }, { status: 502 });
    }
  }

  // Validate before the payout call so a bad stored value comes back as a clear
  // 400 that names the field, not a generic provider failure.
  const bankCode = String(row.bank_code ?? "").trim();
  const accountNumber = String(row.account_number ?? "").trim();
  if (!/^\d{3,6}$/.test(bankCode)) {
    // Only possible on records created before the bank picker shipped, when the
    // customer typed a bank name into the code field. The picker cannot produce
    // this, so the fix is a fresh request rather than an admin-side patch.
    return NextResponse.json(
      {
        error: `This withdrawal was created before the bank list was added, and its saved bank code "${bankCode || "(empty)"}" is not a Flutterwave code. It cannot be paid by transfer. Reject it so the funds return to the customer's wallet, then ask them to request the withdrawal again — they will now pick the bank from the list.`,
        stage: "legacy_record",
        legacyRecord: true,
      },
      { status: 400 },
    );
  }

  // Name the bank for the admin, and warn when the stored code is not one we
  // recognise — that usually means a stale or hand-typed code.
  const knownBank = await findBankByCode(bankCode);
  const storedName = String(row.bank_name ?? "").trim();
  const bankLabel = knownBank?.name || storedName || `code ${bankCode}`;
  if (!/^\d{10}$/.test(accountNumber)) {
    return NextResponse.json(
      {
        error: `The saved account number "${accountNumber || "(empty)"}" is not a 10-digit NUBAN. Ask the customer for a correct account number, then reject and re-request the withdrawal.`,
      },
      { status: 400 },
    );
  }
  const amountNaira = Math.round(Number(row.net_minor) / 100);
  if (!Number.isFinite(amountNaira) || amountNaira <= 0) {
    return NextResponse.json(
      { error: `The saved net amount (${String(row.net_minor)} kobo) is not a valid payout amount. Fix the request before you pay.` },
      { status: 400 },
    );
  }

  // Resolve first: Flutterwave's /transfers reports a bank/account mismatch as a
  // bare "Account resolve failed", which tells an admin nothing actionable.
  const resolved = await resolveFlutterwaveAccount({ accountBank: bankCode, accountNumber });
  if (!resolved.ok && resolved.reason === "not_found") {
    return NextResponse.json(
      {
        error:
          `Flutterwave could not resolve account ${accountNumber} at ${bankLabel}. ` +
          `The customer's bank details do not match, so the payout was not attempted and no money moved. ` +
          `Reject this request (funds return to their wallet) and ask them to submit it again with the bank picked from the list.`,
        stage: "resolve",
        bankName: bankLabel,
        bankCode,
        providerMessage: resolved.message,
      },
      { status: 422 },
    );
  }

  let transfer: Awaited<ReturnType<typeof initiateFlutterwaveTransfer>>;
  try {
    transfer = await initiateFlutterwaveTransfer({
      accountBank: bankCode,
      accountNumber,
      amountNaira,
      reference: String(row.public_id),
    });
  } catch (err) {
    if (err instanceof FlutterwaveTransferError) {
      return NextResponse.json(
        {
          error: `${err.message} The withdrawal is still reserved; no money left the wallet.`,
          stage: "provider",
          providerStatus: err.providerStatus,
          providerMessage: err.providerMessage,
          completeMessage: err.completeMessage,
        },
        { status: 502 },
      );
    }
    const msg = err instanceof Error ? err.message : "Transfer failed";
    return NextResponse.json(
      { error: `Could not reach Flutterwave: ${msg}. The withdrawal is still reserved; no money left the wallet.`, stage: "provider" },
      { status: 502 },
    );
  }

  // The money has left Flutterwave. A settle failure must not look retryable:
  // a second click would send the payout again.
  try {
    const settled = await settleWithdrawal(ref, "paid");
    if (!settled.ok) {
      return NextResponse.json(
        {
          error: `Flutterwave accepted the transfer (id ${transfer.id}) but ${ref} was not marked paid: ${settled.error ?? "settlement failed"}. Do NOT retry the transfer; reconcile the request in the Flutterwave dashboard.`,
          stage: "settle",
          transfer,
        },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, outcome: "paid", transfer, settled });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "settlement RPC failed";
    return NextResponse.json(
      {
        error: `Flutterwave accepted the transfer (id ${transfer.id}) but marking ${ref} paid failed: ${msg}. Do NOT retry the transfer; reconcile the request in the Flutterwave dashboard.`,
        stage: "settle",
        transfer,
      },
      { status: 500 },
    );
  }
}