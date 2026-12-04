import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { requireAccountSession } from "@/lib/account-session";
import { supabaseAdmin } from "@/lib/wallet/store";

function verifyAdminPin(pin: string): boolean {
  const expected = process.env.ADMIN_WITHDRAWAL_PIN?.trim() ?? "";
  const actual = pin.trim();
  if (!expected || !actual) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(req: Request) {
  const auth = await requireAccountSession();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const pin = req.headers.get("x-admin-pin") ?? "";
  if (!verifyAdminPin(pin)) {
    return NextResponse.json({ error: "Invalid admin PIN" }, { status: 403 });
  }
  const db = supabaseAdmin();
  if (!db) {
    return NextResponse.json({ error: "Database unavailable" }, { status: 503 });
  }
  const { data, error } = await db
    .from("withdrawal_requests")
    .select("id, wallet_id, public_id, amount_minor, fee_minor, net_minor, bank_code, bank_name, account_number, account_name, status, created_at, updated_at")
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ withdrawals: data ?? [] });
}