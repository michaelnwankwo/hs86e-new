/**
 * Server-only wallet store. Never import from client components.
 * All access goes through Supabase service-role key + SECURITY DEFINER RPCs.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getEnv, hasSupabase } from "@/lib/env";

export type WalletRow = {
  id: string;
  user_id: number;
  currency: string;
  available_minor: number;
  pending_out_minor: number;
  status: "active" | "frozen" | "closed";
  created_at: string;
  updated_at: string;
};

export type LedgerRow = {
  public_id: string;
  direction: "credit" | "debit";
  kind: string;
  amount_minor: number;
  balance_after_minor: number | null;
  status: string;
  ref: string;
  gateway_ref: string | null;
  note: string | null;
  created_at: string;
};

let cached: SupabaseClient | null = null;
export function supabaseAdmin(): SupabaseClient | null {
  if (!hasSupabase()) return null;
  if (cached) return cached;
  const env = getEnv();
  cached = createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cached;
}

/**
 * Wallet RPC failure with the Postgres function name and the raw provider
 * message, so /api/checkout can log and report the real cause instead of a
 * generic "checkout unavailable" banner.
 */
export class WalletRpcError extends Error {
  readonly code: string;
  readonly fn: string;

  constructor(code: string, fn: string, message: string) {
    super(message);
    this.name = "WalletRpcError";
    this.code = code;
    this.fn = fn;
  }
}

/** RPC wrapper — returns parsed JSON body cast to `T`. Throws on rpc errors. */
async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const db = supabaseAdmin();
  if (!db) {
    throw new WalletRpcError(
      "wallet_not_configured",
      fn,
      "Supabase is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)",
    );
  }
  const { data, error } = await db.rpc(fn, args);
  if (error) {
    throw new WalletRpcError("wallet_rpc_failed", fn, `${fn} failed: ${error.message}`);
  }
  return data as T;
}

export async function getOrCreateWallet(userId: number): Promise<WalletRow> {
  return rpc<WalletRow>("hs86e_get_or_create_wallet", { p_user_id: userId });
}

export async function createDepositIntent(userId: number, amountMinor: number, ref: string, ttlSeconds = 1800) {
  return rpc<{ ok: boolean; error?: string; intentId?: string; ref?: string; amountMinor?: number; expiresAt?: string }>(
    "hs86e_create_deposit_intent",
    { p_user_id: userId, p_amount_minor: amountMinor, p_ref: ref, p_ttl_seconds: ttlSeconds },
  );
}

export async function settleDeposit(intentId: string, gatewayRef: string) {
  return rpc<{ ok: boolean; duplicate?: boolean; error?: string; ref?: string; availableMinor?: number; status?: string }>(
    "hs86e_settle_deposit",
    { p_intent_id: intentId, p_gateway_ref: gatewayRef },
  );
}

export async function reserveWithdrawal(input: {
  userId: number;
  amountMinor: number;
  feeMinor: number;
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  ref: string;
}) {
  return rpc<{ ok: boolean; error?: string; ref?: string; netMinor?: number; feeMinor?: number; availableMinor?: number }>(
    "hs86e_reserve_withdrawal",
    {
      p_user_id: input.userId,
      p_amount_minor: input.amountMinor,
      p_fee_minor: input.feeMinor,
      p_bank_code: input.bankCode,
      p_bank_name: input.bankName,
      p_account_number: input.accountNumber,
      p_account_name: input.accountName,
      p_ref: input.ref,
    },
  );
}

export async function settleWithdrawal(ref: string, outcome: "paid" | "reversed") {
  return rpc<{ ok: boolean; duplicate?: boolean; error?: string; status?: string; availableMinor?: number }>(
    "hs86e_settle_withdrawal",
    { p_ref: ref, p_outcome: outcome },
  );
}

const LEDGER_STATUSES = ["completed", "pending", "failed", "reversed", "disputed"] as const;
export type LedgerStatus = (typeof LEDGER_STATUSES)[number];

/** Recent ledger rows for a user's liability account (customer-visible history). */
export async function listLedger(userId: number, limit = 50, beforeIso?: string, statuses?: LedgerStatus[]) {
  const db = supabaseAdmin();
  if (!db) throw new Error("supabase_not_configured");
  const filter = statuses && statuses.length > 0 ? statuses.filter((s) => (LEDGER_STATUSES as readonly string[]).includes(s)) : [...LEDGER_STATUSES];
  let query = db
    .from("ledger_entries")
    .select("public_id, direction, kind, amount_minor, balance_after_minor, status, ref, gateway_ref, note, created_at")
    .eq("user_id", userId)
    .eq("account", "customer-liability")
    .in("status", filter)
    .order("created_at", { ascending: false })
    .order("public_id", { ascending: false })
    .limit(limit);
  if (beforeIso) query = query.lt("created_at", beforeIso);
  const { data, error } = await query;
  if (error) throw new Error(`ledger_list failed: ${error.message}`);
  return (data ?? []) as LedgerRow[];
}

/**
 * The columns every wallet read needs. Never extend this list with a column
 * whose migration might not be applied yet: settlement paths call this from the
 * Flutterwave webhook, and a missing column here used to turn a paid deposit
 * into a 500 before hs86e_settle_deposit could credit the wallet.
 */
const DEPOSIT_INTENT_CORE_COLUMNS = "id, wallet_id, amount_minor, ref, status, expires_at, gateway_ref";
/** Optional receipt columns added by 20261206150000_email_notifications.sql. */
const DEPOSIT_INTENT_PAYER_COLUMNS = "payer_email, payer_name";

export interface DepositIntentRow {
  id: string;
  wallet_id: string;
  amount_minor: number;
  ref: string;
  status: string;
  expires_at: string;
  gateway_ref: string | null;
  /** Null until migration 20261206150000 is applied. */
  payer_email?: string | null;
  /** Null until migration 20261206150000 is applied. */
  payer_name?: string | null;
}

/**
 * PostgREST/Supabase error shapes for "this column/table does not exist yet":
 *  42703        undefined_column (raw Postgres)
 *  PGRST204     column not found in the schema cache
 * Messages are checked too because the JS client flattens some of these.
 */
export function isMissingSchemaError(error: { code?: string | null; message?: string | null } | null): boolean {
  if (!error) return false;
  const code = (error.code ?? "").toUpperCase();
  const message = (error.message ?? "").toLowerCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    message.includes("does not exist") ||
    message.includes("could not find the") ||
    message.includes("schema cache")
  );
}

let payerColumnsWarned = false;

/**
 * Read a deposit intent by ref.
 *
 * Schema-tolerant by design: the payer columns are OPTIONAL (they only address
 * the receipt email). If the email migration has not been applied to the live
 * database, this retries once without them instead of throwing — the webhook
 * must still settle the deposit. A genuine outage (no Supabase, network, bad
 * credentials) still throws, so the caller can answer 500 and be retried.
 */
export async function findDepositIntentByRef(ref: string): Promise<DepositIntentRow | null> {
  const db = supabaseAdmin();
  if (!db) throw new Error("supabase_not_configured");

  const select = (columns: string) => db.from("deposit_intents").select(columns).eq("ref", ref).maybeSingle();

  const primary = await select(`${DEPOSIT_INTENT_CORE_COLUMNS}, ${DEPOSIT_INTENT_PAYER_COLUMNS}`);
  if (!primary.error) return primary.data as DepositIntentRow | null;

  if (!isMissingSchemaError(primary.error)) {
    throw new Error(`intent_lookup failed: ${primary.error.message}`);
  }

  if (!payerColumnsWarned) {
    payerColumnsWarned = true;
    console.warn(
      JSON.stringify({
        ns: "wallet",
        outcome: "payer_columns_missing",
        detail:
          "deposit_intents.payer_email/payer_name are absent; deposit settlement continues without receipt addressing. Apply supabase/migrations/20261206150000_email_notifications.sql.",
      }),
    );
  }

  const fallback = await select(DEPOSIT_INTENT_CORE_COLUMNS);
  if (fallback.error) throw new Error(`intent_lookup failed: ${fallback.error.message}`);
  if (!fallback.data) return null;
  const row = fallback.data as unknown as DepositIntentRow;
  return { ...row, payer_email: null, payer_name: null };
}

/**
 * Capture who paid for a deposit intent, so the settlement webhook (which has
 * no user session) can address the receipt. Written when the intent is created.
 *
 * Best-effort by contract: a pending migration (missing columns) is reported as
 * `stored: false` instead of throwing, so starting a top-up never depends on the
 * email schema. Real faults still throw for the caller's `.catch()`.
 */
export async function setDepositPayer(
  ref: string,
  input: { email?: string | null; name?: string | null },
): Promise<{ stored: boolean }> {
  const db = supabaseAdmin();
  if (!db) return { stored: false };
  const { error } = await db
    .from("deposit_intents")
    .update({ payer_email: input.email ?? null, payer_name: input.name ?? null })
    .eq("ref", ref);
  if (!error) return { stored: true };
  if (isMissingSchemaError(error)) return { stored: false };
  throw new Error(`deposit_payer_update failed: ${error.message}`);
}

export async function recordProviderEvent(input: { provider: string; eventId: string; signatureOk: boolean; payload: unknown }) {
  const db = supabaseAdmin();
  if (!db) throw new Error("supabase_not_configured");
  const { data, error } = await db
    .from("provider_events")
    .upsert(
      {
        provider: input.provider,
        event_id: input.eventId,
        signature_ok: input.signatureOk,
        payload: input.payload as Record<string, unknown>,
        status: "received",
      },
      { onConflict: "provider,event_id", ignoreDuplicates: true },
    )
    .select("id, status")
    .maybeSingle();
  if (error) throw new Error(`provider_event insert failed: ${error.message}`);
  // data is null when the event already existed (duplicate delivery) — that's fine.
  return data;
}

/**
 * Current inbox state for one provider event, or null if it was never seen.
 * Used to acknowledge an already-settled delivery immediately instead of
 * re-running a provider round-trip that cannot change the outcome.
 */
export async function providerEventStatus(eventId: string, provider = "flutterwave") {
  const db = supabaseAdmin();
  if (!db) throw new Error("supabase_not_configured");
  const { data, error } = await db
    .from("provider_events")
    .select("status, last_error")
    .eq("provider", provider)
    .eq("event_id", eventId)
    .maybeSingle();
  if (error) throw new Error(`provider_event lookup failed: ${error.message}`);
  return data as { status: "received" | "processed" | "ignored" | "failed"; last_error: string | null } | null;
}

export async function markProviderEvent(eventId: string, provider: string, status: "processed" | "ignored" | "failed", lastError?: string) {
  const db = supabaseAdmin();
  if (!db) throw new Error("supabase_not_configured");
  const { error } = await db
    .from("provider_events")
    .update({ status, last_error: lastError ?? null, processed_at: new Date().toISOString(), attempts: 1 })
    .eq("provider", provider)
    .eq("event_id", eventId);
  if (error) throw new Error(`provider_event update failed: ${error.message}`);
}

export async function findCompletedDepositByRef(ref: string) {
  const db = supabaseAdmin();
  if (!db) throw new Error("supabase_not_configured");
  const { data, error } = await db
    .from("ledger_entries")
    .select("public_id, amount_minor, balance_after_minor, created_at")
    .eq("ref", ref)
    .eq("kind", "deposit")
    .eq("account", "customer-liability")
    .eq("status", "completed")
    .maybeSingle();
  if (error) throw new Error(`deposit_receipt failed: ${error.message}`);
  return data;
}

// ---------- Create-event submissions (/create) ----------
export type EventSubmissionInput = {
  userId: number;
  email: string | null;
  title: string;
  category: string | null;
  description: string;
  venueName: string | null;
  venueAddress: string | null;
  city: string | null;
  startsAt: string;   // ISO
  endsAt: string | null;
  tickets: Array<{ name: string; priceMinor: number; quantity: number | null }>;
  feeMinor: number;
  ref: string;
};

export async function createEventSubmission(input: EventSubmissionInput) {
  return rpc<{ ok: boolean; error?: string; submissionId?: string; ref?: string; availableMinor?: number; status?: string }>(
    "hs86e_create_event_submission",
    {
      p_user_id: input.userId,
      p_email: input.email,
      p_title: input.title,
      p_category: input.category,
      p_description: input.description,
      p_venue_name: input.venueName,
      p_venue_address: input.venueAddress,
      p_city: input.city,
      p_starts_at: input.startsAt,
      p_ends_at: input.endsAt,
      p_tickets: input.tickets,
      p_fee_minor: input.feeMinor,
      p_ref: input.ref,
    },
  );
}

export type EventSubmissionRow = {
  id: string;
  title: string;
  category: string | null;
  status: string;
  fee_minor: number;
  fee_ref: string | null;
  starts_at: string;
  created_at: string;
};

export async function listEventSubmissions(userId: number, limit = 10) {
  const db = supabaseAdmin();
  if (!db) throw new Error("supabase_not_configured");
  const { data, error } = await db
    .from("event_submissions")
    .select("id, title, category, status, fee_minor, fee_ref, starts_at, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`event_submissions_list failed: ${error.message}`);
  return (data ?? []) as EventSubmissionRow[];
}

export async function debitWalletForOrder(input: {
  userId: number;
  amountMinor: number;
  orderRef: string;
  description: string;
}) {
  return rpc<{ ok: boolean; duplicate?: boolean; error?: string; availableMinor?: number }>(
    "hs86e_debit_wallet_for_order",
    {
      p_user_id: input.userId,
      p_amount_minor: input.amountMinor,
      p_order_ref: input.orderRef,
      p_description: input.description,
    },
  );
}
