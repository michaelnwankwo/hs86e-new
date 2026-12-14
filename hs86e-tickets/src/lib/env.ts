import { z } from "zod";

const optionalUrl = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim().replace(/\/$/, "") : undefined));

const optionalString = z
  .string()
  .optional()
  .transform((v) => {
    if (!v) return undefined;
    const trimmed = v.trim().replace(/^["']|["']$/g, "").trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

/** Optional secret that must be at least 24 chars when provided (defense in depth). */
const optionalSecret = optionalString.refine((v) => v === undefined || v.length >= 24, {
  message: "must be at least 24 characters when set",
});

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  NEXT_PUBLIC_APP_URL: z.string().default("http://localhost:3000"),
  DEMO_MODE: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  WP_BASE_URL: optionalUrl,
  WC_CONSUMER_KEY: optionalString,
  WC_CONSUMER_SECRET: optionalString,
  WP_APP_USER: optionalString,
  /**
   * WordPress Application Password (Users → Profile → Application Passwords).
   * ALL whitespace is stripped: Netlify/paste can introduce spaces, newlines
   * or tabs, and anything left inside the value is baked verbatim into the
   * Base64 Basic token — WordPress only ignores plain spaces on its side,
   * so stray newlines/tabs otherwise cause silent 401 "invalid application
   * password" rejections.
   */
  WP_APP_PASSWORD: optionalString.transform((v) => v?.replace(/\s+/g, "") || undefined),

  STRIPE_SECRET_KEY: optionalString,
  STRIPE_WEBHOOK_SECRET: optionalString,
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: optionalString,

  FLW_SECRET_KEY: optionalString,
  FLW_WEBHOOK_HASH: optionalString,
  /** Alias for FLW_WEBHOOK_HASH - the name Flutterwave's own webhook samples use. */
  FLW_SECRET_HASH: optionalString,
  NEXT_PUBLIC_FLW_PUBLIC_KEY: optionalString,

  SCAN_STAFF_PIN: optionalString,
  SCAN_STAFF_PIN_HASH: optionalString,
  /**
   * Optional at the schema layer so a missing/short secret NEVER crashes page
   * renders (the old `.min(24)` hard requirement threw inside Server Components
   * and produced the production "Server-side exception (digest)" error page).
   * The door-scanner auth boundary enforces it instead — see requireScanSecret()
   * in src/lib/auth.ts — failing closed when it is absent.
   */
  SCAN_JWT_SECRET: optionalString.refine((v) => v === undefined || v.length >= 24, {
    message: "SCAN_JWT_SECRET must be at least 24 characters when set",
  }),
  /** Dedicated key for QR HMAC signing. Falls back to SCAN_JWT_SECRET when unset
   *  (old passes stay valid; verification tries every configured key). */
  TICKET_HMAC_SECRET: optionalSecret,
  SCAN_DEFAULT_EVENT_ID: optionalString,
  REVALIDATE_SECRET: optionalString,
  RESEND_API_KEY: optionalString,
  /** Legacy sender name; EMAIL_FROM wins when both are set. */
  RESEND_FROM: optionalString,
  /** Transactional sender, e.g. `HS86E Tickets <tickets@hotsince86ent.com>`. */
  EMAIL_FROM: optionalString,
  /** Reply-To for receipts (replies are otherwise unmonitored). */
  EMAIL_REPLY_TO: optionalString,

  /** WooCommerce product category slug that holds event tickets. Empty = auto-detect FooEvents products. */
  WC_CATEGORY_SLUG: optionalString,
  /** When true, list every published product if no event-tickets category / FooEvents meta is found. */
  WC_INCLUDE_ALL_PRODUCTS: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  /**
   * Flag-gated email verification. Default false — existing behaviour is
   * preserved until the WordPress activation plugin is deployed and this is
   * explicitly enabled in Netlify (WP contract: see hs86e-stage2-terminal-commands.md §6).
   */
  EMAIL_VERIFICATION_REQUIRED: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),
  /** Wallet subsystem. Feature-flagged and fail-closed: nothing moves money until explicitly enabled. */
  WALLET_ENABLED: z.string().optional().transform((v) => v === "true" || v === "1"),
  WALLET_FREEZE: z.string().optional().transform((v) => v === "true" || v === "1"),
  /**
   * Action-level 2FA for withdrawals. Default true (secure-by-default) once
   * this ships: a withdrawal without a fresh challenge is refused. Email OTP
   * is the default channel; TOTP and Termii SMS reuse the same challenge
   * table. Set false only for a controlled rollback.
   */
  TWO_FA_ENABLED: z.string().optional().transform((v) => (v === undefined ? true : v === "true" || v === "1")),
  /** Deposit 2FA small-deposit floor (kobo). Default ₦1,000. */
  SMALL_DEPOSIT_MINOR: z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === "") return undefined;
      const n = Number(v);
      return Number.isInteger(n) && n > 0 ? n : undefined;
    }),
  /** Rolling 24h deposit cap (kobo) that re-triggers 2FA. Default ₦5,000. */
  SMALL_DEPOSIT_DAILY_CAP_MINOR: z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === "") return undefined;
      const n = Number(v);
      return Number.isInteger(n) && n > 0 ? n : undefined;
    }),
  /** KYC automated ID verification (Dojah). Off by default. */
  KYC_ENABLED: z.string().optional().transform((v) => v === "true" || v === "1"),
  DOJAH_APP_ID: optionalString,
  DOJAH_SECRET_KEY: optionalString,
  DOJAH_BASE_URL: optionalUrl,
  /**
   * Optional outbound HTTP proxy for Flutterwave calls (Fixie).
   *
   * Flutterwave can require a static egress IP for transfers, which Netlify
   * Functions cannot provide. Setting FIXIE_URL routes outbound payment calls
   * through the proxy so the allow-listed IP is the proxy's. Unset = direct,
   * which is correct for fixed-IP hosts and local development.
   */
  FIXIE_URL: optionalUrl,
  /** Termii SMS. Off when the key or sender ID is missing. */
  TERMII_API_KEY: optionalString,
  TERMII_BASE_URL: optionalUrl,
  TERMII_SENDER_ID: optionalString,
  CREATE_PUBLISH_FEE_MINOR: z.string().optional().transform((v) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : undefined;
  }),
  SUPABASE_URL: optionalString,
  SUPABASE_SERVICE_ROLE_KEY: optionalString,
  /** When false, guest orders are NOT auto-matched by billing email (claim-flow required instead). */
  TICKET_GUEST_EMAIL_MATCH: z.string().optional().transform((v) => v !== "false" && v !== "0"),
});

export type AppEnv = z.infer<typeof schema>;

let cached: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (cached && process.env.NODE_ENV === "production") return cached;
  const parsed = schema.safeParse({
    NODE_ENV: process.env.NODE_ENV,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    DEMO_MODE: process.env.DEMO_MODE,
    WP_BASE_URL: process.env.WP_BASE_URL,
    WC_CONSUMER_KEY: process.env.WC_CONSUMER_KEY,
    WC_CONSUMER_SECRET: process.env.WC_CONSUMER_SECRET,
    WP_APP_USER: process.env.WP_APP_USER,
    WP_APP_PASSWORD: process.env.WP_APP_PASSWORD,
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
    NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,
    FLW_SECRET_KEY: process.env.FLW_SECRET_KEY,
    FLW_WEBHOOK_HASH: process.env.FLW_WEBHOOK_HASH,
    FLW_SECRET_HASH: process.env.FLW_SECRET_HASH,
    NEXT_PUBLIC_FLW_PUBLIC_KEY: process.env.NEXT_PUBLIC_FLW_PUBLIC_KEY,
    SCAN_STAFF_PIN: process.env.SCAN_STAFF_PIN,
    SCAN_STAFF_PIN_HASH: process.env.SCAN_STAFF_PIN_HASH,
    SCAN_JWT_SECRET: process.env.SCAN_JWT_SECRET,
    TICKET_HMAC_SECRET: process.env.TICKET_HMAC_SECRET,
    SCAN_DEFAULT_EVENT_ID: process.env.SCAN_DEFAULT_EVENT_ID,
    REVALIDATE_SECRET: process.env.REVALIDATE_SECRET,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    RESEND_FROM: process.env.RESEND_FROM,
    EMAIL_FROM: process.env.EMAIL_FROM,
    EMAIL_REPLY_TO: process.env.EMAIL_REPLY_TO,
    WC_CATEGORY_SLUG: process.env.WC_CATEGORY_SLUG,
    WC_INCLUDE_ALL_PRODUCTS: process.env.WC_INCLUDE_ALL_PRODUCTS,
    EMAIL_VERIFICATION_REQUIRED: process.env.EMAIL_VERIFICATION_REQUIRED,
    WALLET_ENABLED: process.env.WALLET_ENABLED,
    WALLET_FREEZE: process.env.WALLET_FREEZE,
    TWO_FA_ENABLED: process.env.TWO_FA_ENABLED,
    SMALL_DEPOSIT_MINOR: process.env.SMALL_DEPOSIT_MINOR,
    SMALL_DEPOSIT_DAILY_CAP_MINOR: process.env.SMALL_DEPOSIT_DAILY_CAP_MINOR,
    KYC_ENABLED: process.env.KYC_ENABLED,
    DOJAH_APP_ID: process.env.DOJAH_APP_ID,
    DOJAH_SECRET_KEY: process.env.DOJAH_SECRET_KEY,
    DOJAH_BASE_URL: process.env.DOJAH_BASE_URL,
    FIXIE_URL: process.env.FIXIE_URL,
    TERMII_API_KEY: process.env.TERMII_API_KEY,
    TERMII_BASE_URL: process.env.TERMII_BASE_URL,
    TERMII_SENDER_ID: process.env.TERMII_SENDER_ID,
    CREATE_PUBLISH_FEE_MINOR: process.env.CREATE_PUBLISH_FEE_MINOR,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    TICKET_GUEST_EMAIL_MATCH: process.env.TICKET_GUEST_EMAIL_MATCH,
  });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment: ${issues}`);
  }
  cached = parsed.data;
  return cached;
}

/**
 * Degraded configuration used whenever the process environment fails schema
 * validation (e.g. a secret is set but malformed). Everything optional becomes
 * undefined so the app behaves as "unconfigured" instead of crashing — pages
 * render their fallback UI and API routes answer with structured JSON errors.
 */
function fallbackEnv(): AppEnv {
  let nodeEnv: AppEnv["NODE_ENV"] = "development";
  if (process.env.NODE_ENV === "production" || process.env.NODE_ENV === "test") {
    nodeEnv = process.env.NODE_ENV;
  }
  return schema.parse({ NODE_ENV: nodeEnv, NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL });
}

let warnedFallback = false;
let safeCached: AppEnv | null = null;

/**
 * Fail-soft environment accessor. NEVER throws — safe for Server Components,
 * metadata generation, and any request-time code path that must always render.
 */
export function getEnvSafe(): AppEnv {
  if (safeCached && process.env.NODE_ENV === "production") return safeCached;
  try {
    const env = getEnv();
    safeCached = env;
    return env;
  } catch (err) {
    if (!warnedFallback) {
      warnedFallback = true;
      console.warn(
        `[hs86e] Environment validation failed — running with degraded config. ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
    const env = fallbackEnv();
    safeCached = env;
    return env;
  }
}

/**
 * Human-readable description of the configuration problem, or null when the
 * environment is valid. Used for health checks and graceful UI messaging.
 */
export function getEnvIssues(): string | null {
  try {
    getEnv();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function hasWooCommerce() {
  const env = getEnvSafe();
  return Boolean(env.WP_BASE_URL && env.WC_CONSUMER_KEY && env.WC_CONSUMER_SECRET);
}

export function hasFooEventsAuth() {
  const env = getEnvSafe();
  return Boolean(env.WP_BASE_URL && env.WP_APP_USER && env.WP_APP_PASSWORD);
}

export function isDemoMode() {
  return getEnvSafe().DEMO_MODE;
}

export function hasStripe() {
  return getEnvSafe().STRIPE_SECRET_KEY !== undefined;
}

export function hasFlutterwave() {
  return getEnvSafe().FLW_SECRET_KEY !== undefined;
}

/** True when a usable door-scanner signing secret (>= 24 chars) is configured. */
export function hasScanSecret() {
  const secret = getEnvSafe().SCAN_JWT_SECRET;
  return typeof secret === "string" && secret.length >= 24;
}

export function appUrl() {
  return getEnvSafe().NEXT_PUBLIC_APP_URL.replace(/\/$/, "");
}

/** True when a usable Supabase service client can be created (server-only). */
export function hasSupabase() {
  const env = getEnvSafe();
  return Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
}

/** Flag-gated email verification. Default false — behaviour is unchanged until the WP plugin ships and this is set. */
export function emailVerificationRequired() {
  return getEnvSafe().EMAIL_VERIFICATION_REQUIRED === true;
}

/** Wallet master switch. Default false — money routes fail closed. */
export function walletEnabled() {
  return getEnvSafe().WALLET_ENABLED === true;
}

/** Read-only freeze: wallet routes answer but no money moves. */
export function walletFrozen() {
  return getEnvSafe().WALLET_FREEZE === true;
}

/** Action-level 2FA for withdrawals. Default true (secure-by-default). */
export function twoFaEnabled() {
  return getEnvSafe().TWO_FA_ENABLED === true;
}

/**
 * Small-deposit policy for deposit 2FA. The DB row remains authoritative
 * once written; these defaults are only the first-run values used by
 * ensureDepositPolicy.
 */
export const DEFAULT_SMALL_DEPOSIT_MINOR = 100_000; // ₦1,000
export const DEFAULT_SMALL_DEPOSIT_DAILY_CAP_MINOR = 500_000; // ₦5,000 / 24h

export function smallDepositFloorMinor(): number {
  return getEnvSafe().SMALL_DEPOSIT_MINOR ?? DEFAULT_SMALL_DEPOSIT_MINOR;
}

export function smallDepositDailyCapMinor(): number {
  return getEnvSafe().SMALL_DEPOSIT_DAILY_CAP_MINOR ?? DEFAULT_SMALL_DEPOSIT_DAILY_CAP_MINOR;
}

/** KYC automated ID verification is on only when explicitly enabled. */
export function kycEnabled() {
  return getEnvSafe().KYC_ENABLED === true;
}

/** Termii SMS channel is usable when a key and a sender ID are present. */
export function termiiConfigured() {
  const env = getEnvSafe();
  return Boolean(env.TERMII_API_KEY && env.TERMII_SENDER_ID);
}

/** Publishing fee for /create (minor units). Default ₦5,000 — override with CREATE_PUBLISH_FEE_MINOR. */
export const DEFAULT_CREATE_PUBLISH_FEE_MINOR = 500_000;
export function createPublishFeeMinor() {
  return getEnvSafe().CREATE_PUBLISH_FEE_MINOR ?? DEFAULT_CREATE_PUBLISH_FEE_MINOR;
}

/** When false, guest orders are not auto-matched to accounts by email. */
export function guestEmailMatchEnabled() {
  return getEnvSafe().TICKET_GUEST_EMAIL_MATCH !== false;
}
