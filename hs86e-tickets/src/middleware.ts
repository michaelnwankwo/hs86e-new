import { NextResponse, type NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { STAFF_COOKIE } from "@/lib/constants";

const PROTECTED_API = [/^\/api\/scan\/validate/, /^\/api\/scan\/attendees/];
const WEBHOOK_API = /^\/api\/webhooks(\/|$)/;

function secret() {
  const value = process.env.SCAN_JWT_SECRET;
  if (!value) return null;
  return new TextEncoder().encode(value);
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  /*
   * Webhook traffic is never auth-gated and never answered with a 3xx.
   *
   * Flutterwave treats ANY non-200 response - redirects included - as a failed
   * delivery, and a redirect leaves its log with no final status at all, which
   * is what renders as "Response code: Not available" / "Pending" forever.
   * Next.js normally answers `/api/webhooks/flutterwave-wallet/` with a 308 to
   * the no-slash form; the rewrite below resolves it in place instead, so the
   * canonical route handles the request and replies 200.
   */
  if (WEBHOOK_API.test(pathname)) {
    if (pathname.length > 1 && pathname.endsWith("/")) {
      // `new URL` mutates href correctly; `nextUrl.clone()` keeps the original
      // (slashed) href, which would re-issue the very redirect we are avoiding.
      const url = new URL(request.url);
      url.pathname = pathname.replace(/\/+$/, "");
      return NextResponse.rewrite(url);
    }
    return NextResponse.next();
  }

  /*
   * `skipTrailingSlashRedirect` is enabled in next.config so the rewrite above
   * can run. Other paths keep Next.js's original behaviour: one 308 to the
   * canonical no-slash URL.
   */
  if (pathname.length > 1 && pathname.endsWith("/")) {
    const url = new URL(request.url);
    url.pathname = pathname.replace(/\/+$/, "");
    return NextResponse.redirect(url, 308);
  }

  const needsAuth = PROTECTED_API.some((re) => re.test(pathname));
  if (!needsAuth) return NextResponse.next();

  const token = request.cookies.get(STAFF_COOKIE)?.value;
  const key = secret();
  if (!token || !key) {
    return NextResponse.json({ error: "Staff session required" }, { status: 401 });
  }

  try {
    const { payload } = await jwtVerify(token, key);
    if (payload.role !== "door_staff") {
      return NextResponse.json({ error: "Staff session required" }, { status: 401 });
    }
  } catch {
    return NextResponse.json({ error: "Staff session expired" }, { status: 401 });
  }

  return NextResponse.next();
}

export const config = {
  /*
   * `_next/static`, image optimisation, the service worker and static asset
   * extensions are excluded so middleware only runs for documents, API routes
   * and scanner pages.
   */
  matcher: [
    "/api/scan/:path*",
    "/scan/:path*",
    "/api/webhooks/:path*",
    "/((?!_next/static|_next/image|favicon.ico|sw.js|manifest.webmanifest|.*\\.[a-zA-Z0-9]+$).*)",
  ],
};
