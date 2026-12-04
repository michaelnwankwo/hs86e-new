import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { requireAccountSession } from "@/lib/account-session";
import { settleWithdrawal, supabaseAdmin } from "@/lib/wallet/store";
import { initiateFlutterwaveTransfer } from "@/services/payments/flutterwave";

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
  const auth = await requireAccountSession();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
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
    .select("public_id, net_minor, bank_code, account_number, status")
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
    const settled = await settleWithdrawal(ref, "reversed");
    return NextResponse.json({ ok: true, outcome: "reversed", settled });
  }
  const amountNaira = Math.round(Number(row.net_minor) / 100);
  if (!Number.isFinite(amountNaira) || amountNaira <= 0) {
    return NextResponse.json({ error: "Invalid net withdrawal amount" }, { status: 400 });
  }
  const transfer = await initiateFlutterwaveTransfer({
    accountBank: String(row.bank_code),
    accountNumber: String(row.account_number),
    amountNaira,
    reference: String(row.public_id),
  });
  const settled = await settleWithdrawal(ref, "paid");
  return NextResponse.json({ ok: true, outcome: "paid", transfer, settled });
}