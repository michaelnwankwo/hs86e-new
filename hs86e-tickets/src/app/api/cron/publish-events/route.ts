import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/wallet/store";

export const dynamic = "force-dynamic";

async function publishToWordPress(ev: {
  id: string;
  title: string;
  description: string;
  flyer_url?: string | null;
  gallery_urls?: string[] | null;
  tickets?: Array<{ name?: string; priceMinor?: number }>;
}) {
  const baseUrl = process.env.WP_BASE_URL?.replace(/\/$/, "");
  const key = process.env.WC_CONSUMER_KEY;
  const secret = process.env.WC_CONSUMER_SECRET;
  if (!baseUrl || !key || !secret) {
    throw new Error("WordPress/WooCommerce credentials not configured");
  }

  const firstPrice = ev.tickets?.[0]?.priceMinor ? Math.round(ev.tickets[0].priceMinor / 100) : 0;
  const auth = Buffer.from(`${key}:${secret}`).toString("base64");
  const payload: Record<string, unknown> = {
    name: ev.title,
    type: "simple",
    status: "publish",
    regular_price: String(firstPrice),
    description: ev.description,
    short_description: ev.description.slice(0, 160),
    virtual: true,
  };
  const gallery = Array.isArray(ev.gallery_urls)
    ? ev.gallery_urls.filter((url): url is string => typeof url === "string" && Boolean(url))
    : [];
  const images = [...new Set([ev.flyer_url, ...gallery].filter((url): url is string => Boolean(url)))];
  if (images.length > 0) {
    payload.images = images.map((src) => ({ src }));
  }

  const res = await fetch(`${baseUrl}/wp-json/wc/v3/products`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as { id?: number; message?: string };
  if (!res.ok || !data.id) {
    throw new Error(data.message || `WP publish failed (${res.status})`);
  }
  return data.id;
}

export async function POST() {
  const db = supabaseAdmin();
  if (!db) {
    return NextResponse.json({ error: "Database unavailable" }, { status: 503 });
  }

  const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { data: due, error } = await db
    .from("event_submissions")
    .select("id, title, description, flyer_url, gallery_urls, tickets, status, wp_product_id")
    .in("status", ["submitted", "pending"])
    .lte("created_at", cutoff)
    .is("wp_product_id", null)
    .limit(10);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const results: Array<{ id: string; ok: boolean; wpProductId?: number; error?: string }> = [];
  for (const ev of due ?? []) {
    try {
      const wpId = await publishToWordPress(ev);
      await db
        .from("event_submissions")
        .update({ status: "published", wp_product_id: wpId })
        .eq("id", ev.id);
      results.push({ id: ev.id, ok: true, wpProductId: wpId });
    } catch (err) {
      results.push({
        id: ev.id,
        ok: false,
        error: err instanceof Error ? err.message : "Publish failed",
      });
    }
  }

  return NextResponse.json({ processed: results.length, results });
}

export async function GET() {
  return POST();
}
