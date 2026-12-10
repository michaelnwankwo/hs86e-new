import { randomUUID } from "crypto";
import { NextResponse } from "next/server";
import { requireAccountSession, sessionUserId } from "@/lib/account-session";
import { supabaseAdmin } from "@/lib/wallet/store";
import { KYC_ALLOWED_MIME, KYC_BUCKET, KYC_MAX_BYTES, kycDocumentPath, sniffMime } from "@/lib/wallet/kyc-evidence";

export const dynamic = "force-dynamic";

/**
 * POST /api/account/kyc/upload
 *
 * Stores one ID slip in the PRIVATE kyc-documents bucket and returns the object
 * path. The client then submits that path to /api/account/kyc/submit.
 *
 * ORDERING
 *   Upload first, then submit. If the submit fails the object is an orphan
 *   (best-effort deleted below), which is far safer than a submission row
 *   pointing at a document that was never stored.
 *
 * WHY THIS DOES NOT COPY /api/create-event/upload
 *   That route targets the public `event-media` bucket and returns a
 *   getPublicUrl() link. Applying the same shape here would publish NIN/BVN
 *   slips on a guessable CDN URL. This route is private-only: no public URL is
 *   ever constructed, and admins get 5-minute signed URLs from the admin API.
 *
 * VALIDATION, IN ORDER
 *   1. session            (401)
 *   2. file present       (400)
 *   3. declared MIME in the allow-list (400)
 *   4. size <= 4 MiB      (413)  — before reading the body into memory
 *   5. magic bytes match the declared MIME (400) — `file.type` is spoofable
 *
 * Responses:
 *   200 { ok, path, mime, bytes }
 *   400 missing / wrong type / bytes disagree with the declared type
 *   401 not signed in
 *   413 too large
 *   503 storage not configured
 */
export async function POST(req: Request) {
  const auth = await requireAccountSession();
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  const userId = sessionUserId(auth.session);
  if (!userId) return NextResponse.json({ error: "Invalid session" }, { status: 401 });

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "Could not read the upload." }, { status: 400 });
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Choose a photo or PDF of your slip." }, { status: 400 });
  }

  const declared = (file.type || "").toLowerCase();
  if (!KYC_ALLOWED_MIME[declared]) {
    return NextResponse.json(
      { error: "unsupported_type", message: "Upload a JPG, PNG, WebP image or a PDF." },
      { status: 400 },
    );
  }

  // Check the declared size before pulling the body into memory.
  if (file.size > KYC_MAX_BYTES) {
    return NextResponse.json(
      {
        error: "too_large",
        message: `That file is ${(file.size / 1024 / 1024).toFixed(1)}MB. The limit is 4MB.`,
      },
      { status: 413 },
    );
  }
  if (file.size === 0) {
    return NextResponse.json({ error: "empty_file", message: "That file is empty." }, { status: 400 });
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  if (buffer.byteLength > KYC_MAX_BYTES) {
    return NextResponse.json({ error: "too_large", message: "That file is over 4MB." }, { status: 413 });
  }

  // The bits must agree with the browser's claim. A .zip renamed to .pdf does not.
  const sniffed = sniffMime(buffer);
  if (!sniffed || sniffed !== declared) {
    return NextResponse.json(
      {
        error: "type_mismatch",
        message: "That file does not look like a JPG, PNG, WebP or PDF. Try another file.",
      },
      { status: 400 },
    );
  }

  const db = supabaseAdmin();
  if (!db) {
    return NextResponse.json({ error: "Storage is not available yet." }, { status: 503 });
  }

  const path = kycDocumentPath(userId, randomUUID(), sniffed);
  const { error } = await db.storage.from(KYC_BUCKET).upload(path, buffer, {
    contentType: sniffed,
    upsert: false,
    // No cacheControl: private bucket, short-lived access only.
  });
  if (error) {
    return NextResponse.json(
      { error: "upload_failed", message: "Could not store that file. Try again." },
      { status: 500 },
    );
  }

  return NextResponse.json(
    { ok: true, path, mime: sniffed, bytes: buffer.byteLength },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * DELETE /api/account/kyc/upload?path=<object path>
 *
 * Removes a slip the customer picked and then replaced, so abandoned uploads
 * do not accumulate. Scoped to the caller's own prefix — a customer can never
 * delete another customer's object even with a guessed path.
 */
export async function DELETE(req: Request) {
  const auth = await requireAccountSession();
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  const userId = sessionUserId(auth.session);
  if (!userId) return NextResponse.json({ error: "Invalid session" }, { status: 401 });

  const path = new URL(req.url).searchParams.get("path") ?? "";
  if (!path.startsWith(`${userId}/`) || path.includes("..")) {
    return NextResponse.json({ error: "Invalid path" }, { status: 400 });
  }

  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ error: "Storage is not available yet." }, { status: 503 });

  // Best-effort: a failed delete is not worth blocking the customer on.
  const { error } = await db.storage.from(KYC_BUCKET).remove([path]);
  return NextResponse.json(
    { ok: !error },
    { headers: { "Cache-Control": "no-store" } },
  );
}
