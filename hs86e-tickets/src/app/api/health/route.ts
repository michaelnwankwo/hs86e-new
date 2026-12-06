import { NextResponse } from "next/server";
import { getEnvIssues, getEnvSafe, hasFooEventsAuth, hasScanSecret, hasWooCommerce, isDemoMode, walletEnabled } from "@/lib/env";
import { flutterwaveWebhookSecret } from "@/services/payments/flutterwave";

export const dynamic = "force-dynamic";

export async function GET() {
  const env = getEnvSafe();
  const configIssues = getEnvIssues();
  return NextResponse.json({
    ok: true,
    configOk: configIssues === null,
    configIssues,
    brand: "HS86E",
    demo: isDemoMode(),
    wordpress: Boolean(env.WP_BASE_URL),
    woocommerce: hasWooCommerce(),
    fooevents: hasFooEventsAuth(),
    stripe: Boolean(env.STRIPE_SECRET_KEY),
    flutterwave: Boolean(env.FLW_SECRET_KEY),
    /** Webhook secret configured? A missing hash makes every delivery 503 (not 401). */
    flutterwaveWebhook: flutterwaveWebhookSecret() ? "configured" : "missing",
    flutterwaveWebhookSchemes: ["verif-hash", "flutterwave-signature"],
    wallet: walletEnabled(),
    scanAuth: hasScanSecret(),
  });
}
