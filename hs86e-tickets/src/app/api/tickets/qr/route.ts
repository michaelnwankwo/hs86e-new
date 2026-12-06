import { NextResponse } from "next/server";
import { decodePayloadParam, qrGif, verifyQrPayload } from "@/lib/email/qr";

export const dynamic = "force-dynamic";

/**
 * Renders the QR image embedded in ticket-delivery emails.
 *
 * The URL carries the signed ticket payload (`p`) and an HMAC over it (`s`), so
 * this route is stateless: it works on any serverless instance, even though the
 * ticket ledger lives in memory per instance, and it can never be used to
 * encode arbitrary data — only payloads signed with TICKET_HMAC_SECRET (or the
 * SCAN_JWT_SECRET fallback) are accepted.
 *
 * GIF is used because it renders in every mail client (Gmail strips SVG and
 * `data:` images). The response is immutable: the same signed payload always
 * produces the same bytes.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const payload = decodePayloadParam(searchParams.get("p") ?? "");
  const signature = searchParams.get("s") ?? "";

  if (!payload || !signature || !verifyQrPayload(payload, signature)) {
    return NextResponse.json({ error: "Invalid QR reference" }, { status: 404 });
  }

  // Only ticket payloads: signed static passes (HS86.<id>.<nonce>.<sig>) or a
  // bare ticket id. Anything else was not minted by this app.
  if (!payload.startsWith("HS86.") && !/^[A-Za-z0-9._:-]{4,120}$/.test(payload)) {
    return NextResponse.json({ error: "Invalid QR reference" }, { status: 404 });
  }

  const gif = qrGif(payload);
  if (!gif) {
    return NextResponse.json({ error: "QR generation failed" }, { status: 500 });
  }

  return new NextResponse(new Uint8Array(gif), {
    status: 200,
    headers: {
      "Content-Type": "image/gif",
      "Content-Length": String(gif.length),
      // Signed, content-addressed: identical payload => identical bytes.
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
