/**
 * Server-only wallet store. Never import from client components.
 * All access goes through Supabase service-role key + SECURITY DEFINER RPCs.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getEnv, hasSupabase } from "@/lib/env";
import { hashOtp } from "@/lib/wallet/otp";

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
  /**
   * Server-computed. True when this caller has not established a verified
   * KYC status. The RPC enforces the gate atomically, so even if a future
   * route forgets to check KYC, a request with this flag set still cannot
   * reserve funds.
   */
  requireKyc: boolean;
}) {
  return rpc<{ ok: boolean; error?: string; ref?: string; netMinor?: number; feeMinor?: number; availableMinor?: number; kycStatus?: string }>(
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
      p_require_kyc: input.requireKyc,
    },
  );
}

// ---------- KYC + 2FA (server-only RPCs; challenge secrets never cross the wire) ----------

export type KycStatus = "unverified" | "pending" | "verified" | "rejected";

export interface KycState {
  kycStatus: KycStatus;
  kycVerifiedAt: string | null;
  /** Set when ops rejected the customer; paired with kycRejectionReason. */
  kycRejectedAt: string | null;
  /** Human-readable cause of the rejection, shown to the customer. */
  kycRejectionReason: string | null;
  phoneE164: string | null;
  phoneVerifiedAt: string | null;
  twoFaMethod: "totp" | "sms" | "email" | null;
  require2faOnDeposits: boolean;
  hasTotpSecret: boolean;
}

export async function getKycState(userId: number): Promise<KycState | null> {
  const row = await rpc<{
    ok: boolean;
    kycStatus: KycStatus;
    kycVerifiedAt: string | null;
    kycRejectedAt: string | null;
    kycRejectionReason: string | null;
    phoneE164: string | null;
    phoneVerifiedAt: string | null;
    twoFaMethod: KycState["twoFaMethod"];
    require2faOnDeposits: boolean;
    hasTotpSecret: boolean;
  }>("hs86e_kyc_status", { p_user_id: userId });
  return row as unknown as KycState;
}

/** The customer's most recent submission, or null when they never submitted. */
export interface KycLatestSubmission {
  id: string;
  documentType: string;
  idType: "nin" | "bvn" | null;
  /** Masked only — e.g. "NIN-*******6789". Never a raw 11-digit number. */
  idReference: string | null;
  hasDocument: boolean;
  status: "submitted" | "in_review" | "approved" | "rejected";
  submittedAt: string;
  reviewedAt: string | null;
}

export async function getLatestKycSubmission(userId: number): Promise<KycLatestSubmission | null> {
  const row = await rpc<{ ok: boolean; submission: KycLatestSubmission | null }>(
    "hs86e_kyc_latest_submission",
    { p_user_id: userId },
  );
  return row?.submission ?? null;
}

/** One open review item, as returned by hs86e_kyc_pending_queue. */
export interface KycQueueRow {
  submissionId: string;
  userId: number;
  documentType: string;
  idType: "nin" | "bvn" | null;
  idReference: string | null;
  /** Private storage object path; the route turns this into a signed URL. */
  documentPath: string | null;
  documentMime: string | null;
  documentBytes: number | null;
  hasDocument: boolean;
  note: string | null;
  submissionStatus: string;
  submittedAt: string;
  walletKycStatus: KycStatus;
  kycVerifiedAt: string | null;
  kycMethod: string | null;
}

/** Admin read side: the open KYC review queue, oldest first. */
export async function kycPendingQueue(
  limit = 50,
  offset = 0,
): Promise<{ ok: boolean; rows: KycQueueRow[] }> {
  const row = await rpc<{ ok: boolean; rows: KycQueueRow[] }>("hs86e_kyc_pending_queue", {
    p_limit: limit,
    p_offset: offset,
  });
  return { ok: row?.ok ?? false, rows: row?.rows ?? [] };
}

/**
 * Admin write side: approve or reject one submission.
 *
 * Updates the submission row and the wallet in one transaction, so a decided
 * review can never linger in the queue. Approving records method 'manual'
 * (a valid hs86e_mark_kyc_verified method); rejecting requires a reason, which
 * the customer then sees.
 */
export async function kycDecide(
  submissionId: string,
  action: "approve" | "reject",
  reason: string | null,
  reviewedBy: string,
): Promise<{
  ok: boolean;
  error?: string;
  kycStatus?: KycStatus;
  kycMethod?: string;
  submissionId?: string;
  userId?: number;
}> {
  return rpc<{
    ok: boolean;
    error?: string;
    kycStatus?: KycStatus;
    kycMethod?: string;
    submissionId?: string;
    userId?: number;
  }>("hs86e_kyc_decide", {
    p_submission_id: submissionId,
    p_action: action,
    p_reason: reason,
    p_reviewed_by: reviewedBy,
  });
}

/** Actions the challenge table can carry. 'phone_verify' is new (SMS phone check). */
export type TwoFaAction = "withdraw_2fa" | "deposit_2fa" | "phone_verify";

/** Creates a single-use challenge bound to an action + amount. Caller hashes the code separately. */
export async function createTwoFaChallenge(
  userId: number,
  action: TwoFaAction,
  channel: "sms" | "email" | "totp",
  amountMinor: number,
  ip: string | null,
): Promise<{ ok: true; challengeId: string; channel: string; expiresAt: string; maxAttempts: number } | { ok: false; error?: string }> {
  const row = await rpc<{ ok: boolean; challengeId?: string; channel?: string; expiresAt?: string; maxAttempts?: number; error?: string }>(
    "hs86e_create_two_fa_challenge",
    { p_user_id: userId, p_action: action, p_channel: channel, p_amount_minor: amountMinor, p_ip: ip },
  );
  if (!row.ok || !row.challengeId || !row.expiresAt) {
    return { ok: false, error: row.error ?? "challenge_failed" };
  }
  return {
    ok: true,
    challengeId: row.challengeId,
    channel: row.channel ?? channel,
    expiresAt: row.expiresAt,
    maxAttempts: row.maxAttempts ?? 5,
  };
}

/** Create a phone_verify challenge bound to a number (see SQL). */
export async function createPhoneChallenge(
  userId: number,
  phoneE164: string,
): Promise<{ ok: boolean; challengeId?: string; channel?: string; expiresAt?: string; maxAttempts?: number; error?: string }> {
  return rpc<{ ok: boolean; challengeId?: string; channel?: string; expiresAt?: string; maxAttempts?: number; error?: string }>(
    "hs86e_create_phone_challenge",
    { p_user_id: userId, p_phone_e164: phoneE164 },
  );
}

export async function phoneChallengeInfo(
  challengeId: string,
): Promise<{ ok: boolean; phoneE164?: string | null; error?: string }> {
  const row = await rpc<{ ok: boolean; phoneE164?: string | null; error?: string }>(
    "hs86e_phone_challenge_info",
    { p_challenge_id: challengeId },
  );
  return { ok: row.ok, phoneE164: row.phoneE164 ?? null, error: row.error };
}

export async function storeTwoFaCode(challengeId: string, codeHash: string): Promise<{ ok: boolean; error?: string }> {
  return rpc<{ ok: boolean; error?: string }>("hs86e_store_two_fa_code", { p_challenge_id: challengeId, p_code_hash: codeHash });
}

/**
 * Verify an emailed/texted code.
 *
 * The browser's 6 digits are hashed here, in Node, and only the hex digest is
 * sent to the database. The SQL compare therefore needs no pgcrypto — the old
 * version called `digest()` with a `public`-only search_path and failed on
 * Supabase, where pgcrypto lives in `extensions`.
 */
export async function verifyTwoFaCode(
  challengeId: string,
  code: string,
): Promise<{ ok: boolean; error?: string; action?: TwoFaAction; amountMinor?: number; channel?: string }> {
  return rpc<{ ok: boolean; error?: string; action?: TwoFaAction; amountMinor?: number; channel?: string }>(
    "hs86e_verify_two_fa_code",
    { p_challenge_id: challengeId, p_code_hash: hashOtp(code) },
  );
}

/** Channel/purpose of a challenge, read server-side (the browser is not trusted). */
export interface TwoFaChallengeInfo {
  ok: boolean;
  error?: string;
  action?: TwoFaAction;
  channel?: "sms" | "email" | "totp";
  purpose?: string;
  amountMinor?: number;
  expiresAt?: string;
  consumed?: boolean;
}

export async function twoFaChallengeInfo(challengeId: string): Promise<TwoFaChallengeInfo> {
  return rpc<TwoFaChallengeInfo>("hs86e_two_fa_challenge_info", { p_challenge_id: challengeId });
}

/**
 * Consume a TOTP challenge after the route verified the app code.
 * Expiry, the attempt cap and single use are enforced in SQL.
 */
export async function consumeTotpChallenge(
  challengeId: string,
  matched: boolean,
): Promise<{ ok: boolean; error?: string; action?: TwoFaAction; amountMinor?: number; channel?: string }> {
  return rpc<{ ok: boolean; error?: string; action?: TwoFaAction; amountMinor?: number; channel?: string }>(
    "hs86e_consume_two_fa_totp",
    { p_challenge_id: challengeId, p_matched: matched },
  );
}

export interface TotpState {
  ok: boolean;
  twoFaMethod: "totp" | "sms" | "email" | null;
  /** Encrypted seed — server-side only, never returned to the browser. */
  totpSecretEnc: string | null;
}

export async function getTotpState(userId: number): Promise<TotpState | null> {
  return rpc<{ ok: boolean; twoFaMethod: "totp" | "sms" | "email" | null; totpSecretEnc: string | null }>(
    "hs86e_totp_state",
    { p_user_id: userId },
  );
}

/** Records a verified TOTP enrollment (seed stored encrypted by the caller). */
export async function totpEnroll(userId: number, secretEnc: string): Promise<{ ok: boolean; error?: string }> {
  return rpc<{ ok: boolean; error?: string }>("hs86e_totp_enroll", { p_user_id: userId, p_secret_enc: secretEnc });
}

/**
 * Flips two_fa_method to 'totp' after the caller has verified a code against
 * the stored seed. The code itself is verified by the caller (the TOTP setup
 * route recomputes RFC 6238 with the decrypted seed); this RPC only records
 * the activation and cannot be called to skip a code because it requires the
 * caller to have first written the seed via totpEnroll and the route to have
 * checked the code in the same request.
 */
export async function totpEnable(userId: number): Promise<{ ok: boolean; error?: string; twoFaMethod?: string }> {
  return rpc<{ ok: boolean; error?: string; twoFaMethod?: string }>("hs86e_totp_enable", { p_user_id: userId });
}

/**
 * Switch the active 2FA method. Server-only and code-gated: the route must
 * have just verified a challenge for that channel, so a customer cannot set
 * 'sms' or 'totp' without proving control of that channel. 'email' is the
 * fallback and needs no code.
 */
export async function setTwoFaMethod(
  userId: number,
  method: "totp" | "sms" | "email",
  verifiedChallenge: boolean,
): Promise<{ ok: boolean; error?: string; twoFaMethod?: string }> {
  return rpc<{ ok: boolean; error?: string; twoFaMethod?: string }>("hs86e_set_two_fa_method", {
    p_user_id: userId,
    p_method: method,
    p_verified_challenge: verifiedChallenge,
  });
}

/**
 * Save a phone number after its Termii OTP was verified. Normalises to
 * E.164 and stores phone_verified_at. Never returns the raw number to logs.
 */
export async function markPhoneVerified(
  userId: number,
  e164: string,
  reason = "termii_otp",
): Promise<{ ok: boolean; error?: string; phoneE164?: string | null }> {
  const row = await rpc<{ ok: boolean; error?: string; phoneE164?: string | null }>(
    "hs86e_mark_phone_verified",
    { p_user_id: userId, p_e164: e164, p_reason: reason },
  );
  return { ok: row.ok, error: row.error, phoneE164: row.phoneE164 ?? null };
}

/**
 * Deposit 2FA decision, read from the database policy row (not the app's
 * env). Fail-closed: any error means "2FA required".
 */
export async function depositNeeds2fa(
  userId: number,
  amountMinor: number,
): Promise<{ ok: boolean; required: boolean; reason?: string; error?: string }> {
  try {
    const row = await rpc<{ ok: boolean; required?: boolean; reason?: string; error?: string }>(
      "hs86e_deposit_2fa_required",
      { p_user_id: userId, p_amount_minor: amountMinor },
    );
    if (!row.ok) return { ok: false, required: true, error: row.error ?? "policy_unavailable" };
    return { ok: true, required: row.required === true, reason: row.reason };
  } catch (err) {
    // Missing migration/function: fail closed rather than skip 2FA.
    const message = err instanceof Error ? err.message : String(err);
    const code = err instanceof WalletRpcError ? err.code : "wallet_rpc_failed";
    if (code === "wallet_not_configured" || /does not exist|schema cache|pgrst20[12]/i.test(message)) {
      return { ok: false, required: true, error: "migration_not_applied" };
    }
    return { ok: false, required: true, error: "policy_unavailable" };
  }
}

/** Create the single policy row from the deploy env if it does not exist yet. */
export async function ensureDepositPolicy(): Promise<void> {
  const db = supabaseAdmin();
  if (!db) throw new WalletRpcError("policy_not_configured", "small_deposit_settings", "Supabase is not configured");
  const { data, error } = await db
    .from("small_deposit_settings")
    .select("floor_minor, daily_cap_minor")
    .eq("id", 1)
    .maybeSingle();
  if (error) throw new WalletRpcError("policy_read_failed", "small_deposit_settings", error.message);
  if (data) return;
  const { error: insertError } = await db
    .from("small_deposit_settings")
    .upsert(
      {
        id: 1,
        floor_minor: Number(process.env.SMALL_DEPOSIT_MINOR ?? 100_000),
        daily_cap_minor: Number(process.env.SMALL_DEPOSIT_DAILY_CAP_MINOR ?? 500_000),
      },
      { onConflict: "id" },
    );
  if (insertError) {
    throw new WalletRpcError("policy_write_failed", "small_deposit_settings", insertError.message);
  }
}

/** May this SMS go out right now? Call before Termii. */
export async function smsSendAllowed(
  userId: number,
  phoneE164: string,
  purpose = "otp",
): Promise<{ ok: boolean; error?: string; retryAfter?: number }> {
  const row = await rpc<{ ok: boolean; error?: string; retryAfter?: number }>(
    "hs86e_sms_send_allowed",
    { p_user_id: userId, p_phone_e164: phoneE164, p_purpose: purpose },
  );
  return { ok: row.ok, error: row.error, retryAfter: row.retryAfter };
}

/** Record a send AFTER Termii accepted it (never on failure). */
export async function recordSmsSend(
  userId: number,
  phoneE164: string,
  purpose = "otp",
): Promise<{ ok: boolean; error?: string }> {
  const row = await rpc<{ ok: boolean; error?: string }>(
    "hs86e_record_sms_send",
    { p_user_id: userId, p_phone_e164: phoneE164, p_purpose: purpose },
  );
  return { ok: row.ok, error: row.error };
}

export async function markKycVerified(userId: number, method: string, ref: string): Promise<{ ok: boolean; error?: string; kycStatus?: string; kycMethod?: string }> {
  return rpc<{ ok: boolean; error?: string; kycStatus?: string; kycMethod?: string }>("hs86e_mark_kyc_verified", {
    p_user_id: userId,
    p_method: method,
    p_ref: ref,
  });
}

/**
 * Records a KYC submission for the signed-in customer.
 *
 * This is an INTAKE action only: it appends a submission row and can move KYC
 * to 'pending'. It can never set 'verified' — there is no KYC provider wired
 * in, so self-service verification would let anyone bypass the gate. A real
 * 'verified' still comes from hs86e_mark_kyc_verified (ops) or a provider.
 */
export async function submitKyc(
  userId: number,
  input: {
    documentType: string;
    documentReference?: string | null;
    note?: string | null;
    /** 'nin' | 'bvn' when the customer supplied (or uploaded a slip of) an ID. */
    idType?: "nin" | "bvn" | null;
    /** MASKED reference only, e.g. "NIN-*******6789". Never the raw number. */
    idReference?: string | null;
    /** Private storage object path "<userId>/<uuid>.<ext>", if a slip exists. */
    documentPath?: string | null;
    documentMime?: string | null;
    documentBytes?: number | null;
  },
): Promise<{ ok: boolean; error?: string; submissionId?: string; kycStatus?: KycStatus; alreadyVerified?: boolean; appendedToExisting?: boolean }> {
  const row = await rpc<{
    ok: boolean;
    error?: string;
    submissionId?: string;
    kycStatus?: KycStatus;
    already_verified?: boolean;
    appended_to_existing?: boolean;
  }>(
    "hs86e_submit_kyc",
    {
      p_user_id: userId,
      p_document_type: input.documentType,
      p_document_reference: input.documentReference ?? null,
      p_note: input.note ?? null,
      p_id_type: input.idType ?? null,
      p_id_reference: input.idReference ?? null,
      p_document_path: input.documentPath ?? null,
      p_document_mime: input.documentMime ?? null,
      p_document_bytes: input.documentBytes ?? null,
    },
  );
  return {
    ok: row.ok,
    error: row.error,
    submissionId: row.submissionId,
    kycStatus: row.kycStatus,
    alreadyVerified: row.already_verified ?? false,
    appendedToExisting: row.appended_to_existing ?? false,
  };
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
  flyerUrl?: string | null;
  galleryUrls?: string[];
  tickets: Array<{ name: string; priceMinor: number; quantity: number | null }>;
  feeMinor: number;
  ref: string;
};

export async function createEventSubmission(input: EventSubmissionInput) {
  const result = await rpc<{ ok: boolean; error?: string; submissionId?: string; ref?: string; availableMinor?: number; status?: string }>(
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

  // The RPC books the fee and creates the row atomically. Artwork is attached
  // in a second step so an older database function cannot block submissions.
  const flyerUrl = input.flyerUrl?.trim() || null;
  const galleryUrls = input.galleryUrls ?? [];
  if (result.ok && result.submissionId && (flyerUrl || galleryUrls.length > 0)) {
    const db = supabaseAdmin();
    if (db) {
      const { error } = await db
        .from("event_submissions")
        .update({ flyer_url: flyerUrl, gallery_urls: galleryUrls })
        .eq("id", result.submissionId);
      if (error) {
        console.error("[hs86e] could not save event artwork:", error.message);
      }
    }
  }

  return result;
}

export type EventSubmissionRow = {
  id: string;
  title: string;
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
    .select("id, title, status, fee_minor, fee_ref, starts_at, created_at")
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