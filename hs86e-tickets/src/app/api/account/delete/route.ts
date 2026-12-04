import { NextResponse } from "next/server";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { supabaseAdmin } from "@/lib/wallet/store";

export async function POST() {
  const auth = await requireAccountSession();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const userId = sessionUserId(auth.session);
  const db = supabaseAdmin();
  if (db) {
    await db.from("deposit_intents").delete().eq("user_id", userId);
    await db.from("wallet_accounts").delete().eq("user_id", userId);
  }
  const res = NextResponse.json({ ok: true });
  res.cookies.set("hs86e_session", "", { httpOnly: true, sameSite: "lax", path: "/", maxAge: 0 });
  return res;
}
