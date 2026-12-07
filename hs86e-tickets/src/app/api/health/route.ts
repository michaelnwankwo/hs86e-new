import { NextResponse } from "next/server";
import { emailConfigured } from "@/lib/email/mailer";
import { getEnvIssues, getEnvSafe, hasFooEventsAuth, hasScanSecret, hasWooCommerce, isDemoMode, walletEnabled } from "@/lib/env";
import { flutterwaveWebhookSecret, flutterwaveWebhookSecretSource } from "@/services/payments/flutterwave";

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
    /** Which env var supplied it (name only, never the value). */
    flutterwaveWebhookEnvVar: flutterwaveWebhookSecretSource(),
    flutterwaveWebhookSchemes: ["verif-hash", "flutterwave-signature"],
    /** Deployed commit, so "is the fix live?" is answerable from outside. */
    commit: process.env.COMMIT_REF ?? null,
    wallet: walletEnabled(),
    scanAuth: hasScanSecret(),
    /** Receipts are best-effort and never gate a payment; "missing" is not an outage. */
    email: emailConfigured() ? "configured" : "missing",
  });
}
