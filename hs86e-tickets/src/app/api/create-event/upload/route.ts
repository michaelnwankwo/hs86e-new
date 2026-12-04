import { randomUUID } from "crypto";
import { NextResponse } from "next/server";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { supabaseAdmin } from "@/lib/wallet/store";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const auth = await requireAccountSession();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const userId = sessionUserId(auth.session);
  if (!userId) return NextResponse.json({ error: "Invalid session" }, { status: 401 });

  const form = await req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Missing file" }, { status: 400 });
  }
  if (!file.type.startsWith("image/")) {
    return NextResponse.json({ error: "Only image files are allowed" }, { status: 400 });
  }
  if (file.size > 5 * 1024 * 1024) {
    return NextResponse.json({ error: "Image must be under 5MB" }, { status: 400 });
  }

  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ error: "Storage unavailable" }, { status: 503 });

  const ext = file.name.split(".").pop()?.toLowerCase() || "jpg";
  const path = `${userId}/${randomUUID()}.${ext}`;
  const buffer = Buffer.from(await file.arrayBuffer());

  const { error } = await db.storage.from("event-media").upload(path, buffer, {
    contentType: file.type,
    upsert: false,
  });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const { data } = db.storage.from("event-media").getPublicUrl(path);
  return NextResponse.json({ url: data.publicUrl });
}