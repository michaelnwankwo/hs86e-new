import { NextResponse } from "next/server";
import { verifyStaffPin } from "@/lib/auth";
import { requireAccountSession } from "@/lib/account-session";
import { supabaseAdmin } from "@/lib/wallet/store";

export async function GET(req: Request) {
  const session = await requireAccountSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const pin = req.headers.get("x-staff-pin") ?? "";
  if (!(await verifyStaffPin(pin))) {
    return NextResponse.json({ error: "Invalid staff PIN" }, { status: 403 });
  }
  const db = supabaseAdmin();
  if (!db) {
    return NextResponse.json({ error: "Database unavailable" }, { status: 503 });
  }
  const { data, error } = await db
    .from("withdrawal_requests")
    .select("id, user_id, ref, amount_minor, fee_minor, net_minor, bank_code, bank_name, account_number, account_name, status, created_at, settled_at")
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ withdrawals: data ?? [] });
}
