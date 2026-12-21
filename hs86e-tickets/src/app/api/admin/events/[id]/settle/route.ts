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

function wcAuthHeader(): string {
  const key = process.env.WC_CONSUMER_KEY;
  const secret = process.env.WC_CONSUMER_SECRET;
  if (!key || !secret) throw new Error("WooCommerce credentials not configured");
  return `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`;
}

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const pin = req.headers.get("x-admin-pin") ?? "";
  if (!verifyAdminPin(pin)) {
    return NextResponse.json({ error: "Invalid admin PIN" }, { status: 403 });
  }

  const { id } = await context.params;
  const body = (await req.json().catch(() => ({}))) as { action?: string };
  if (body.action !== "approve" && body.action !== "reject" && body.action !== "remove") {
    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  }

  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ error: "Database unavailable" }, { status: 503 });

  const { data: ev, error: fetchErr } = await db
    .from("event_submissions")
    .select("id, title, description, flyer_url, gallery_urls, tickets, wp_product_id")
    .eq("id", id)
    .maybeSingle();

  if (fetchErr) return NextResponse.json({ error: fetchErr.message }, { status: 500 });
  if (!ev) return NextResponse.json({ error: "Event not found" }, { status: 404 });

  const baseUrl = process.env.WP_BASE_URL?.replace(/\/$/, "");

  if (body.action === "remove") {
    if (ev.wp_product_id && baseUrl) {
      await fetch(`${baseUrl}/wp-json/wc/v3/products/${ev.wp_product_id}?force=true`, {
        method: "DELETE",
        headers: { Authorization: wcAuthHeader() },
      }).catch(() => {});
    }
    const { error: delErr } = await db.from("event_submissions").delete().eq("id", id);
    if (delErr) return NextResponse.json({ error: delErr.message }, { status: 500 });
    return NextResponse.json({ ok: true, status: "removed" });
  }

  if (body.action === "reject") {
    const { error } = await db.from("event_submissions").update({ status: "rejected" }).eq("id", id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, status: "rejected" });
  }

  if (!baseUrl) return NextResponse.json({ error: "WP_BASE_URL not configured" }, { status: 500 });
  let wpId = ev.wp_product_id as number | null;
  if (!wpId) {
    const tickets = Array.isArray(ev.tickets) ? (ev.tickets as Array<{ priceMinor?: number }>) : [];
    const firstPrice = tickets[0]?.priceMinor ? Math.round(tickets[0].priceMinor / 100) : 0;
    const payload: Record<string, unknown> = {
      name: ev.title,
      type: "simple",
      status: "publish",
      regular_price: String(firstPrice),
      description: ev.description ?? "",
      short_description: String(ev.description ?? "").slice(0, 160),
      virtual: true,
    };
    const gallery = Array.isArray(ev.gallery_urls)
      ? (ev.gallery_urls as unknown[]).filter((url): url is string => typeof url === "string" && Boolean(url))
      : [];
    const images = [...new Set([ev.flyer_url, ...gallery].filter((url): url is string => Boolean(url)))];
    if (images.length > 0) payload.images = images.map((src) => ({ src }));

    const wpRes = await fetch(`${baseUrl}/wp-json/wc/v3/products`, {
      method: "POST",
      headers: { Authorization: wcAuthHeader(), "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const wpData = (await wpRes.json()) as { id?: number; message?: string };
    if (!wpRes.ok || !wpData.id) {
      return NextResponse.json({ error: wpData.message || `WordPress publish failed (${wpRes.status})` }, { status: 502 });
    }
    wpId = wpData.id;
  }

  const { error: upErr } = await db
    .from("event_submissions")
    .update({ status: "published", wp_product_id: wpId })
    .eq("id", id);

  if (upErr) return NextResponse.json({ error: upErr.message }, { status: 500 });
  return NextResponse.json({ ok: true, status: "published", wpProductId: wpId });
}
