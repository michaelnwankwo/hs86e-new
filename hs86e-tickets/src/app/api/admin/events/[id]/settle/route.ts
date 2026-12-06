import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/wallet/store";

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
  context: { params: Promise<{ id: string }> },
) {
  const pin = req.headers.get("x-admin-pin") ?? "";
  if (!verifyAdminPin(pin)) return NextResponse.json({ error: "Invalid admin PIN" }, { status: 403 });

  const { id } = await context.params;
  const body = (await req.json().catch(() => ({}))) as { action?: string };
  if (body.action !== "approve" && body.action !== "reject" && body.action !== "remove") {
    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  }

  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ error: "Database unavailable" }, { status: 503 });

  if (body.action === "remove") {
    const { error: delErr } = await db.from("event_submissions").delete().eq("id", id);
    if (delErr) return NextResponse.json({ error: delErr.message }, { status: 500 });
    return NextResponse.json({ ok: true, status: "removed" });
  }
  const nextStatus = body.action === "approve" ? "approved" : "rejected";
  const { error } = await db.from("event_submissions").update({ status: nextStatus }).eq("id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true, status: nextStatus });
}