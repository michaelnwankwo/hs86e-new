/**
 * Exactly-once guard for transactional email.
 *
 * A settled payment can trigger the same notification several times:
 *   * Flutterwave/Stripe redeliver a webhook that already succeeded;
 *   * /api/wallet/deposits/[ref]/verify races the webhook for one deposit;
 *   * /api/checkout finalizes an order that the gateway webhook also settles.
 *
 * Settlement itself is idempotent, but "send receipt" is an external side
 * effect, so it needs its own key. Callers derive a DETERMINISTIC key from the
 * settled object (never a random id), and this module INSERTs it before the
 * provider call:
 *
 *   insert ... on conflict (dedupe_key) do nothing returning id
 *     -> row returned  = we own this send, proceed
 *     -> null          = already sent/in flight, skip
 *
 * That INSERT is atomic in Postgres, so two concurrent webhook functions
 * cannot both send. `email_notifications` doubles as the audit log.
 *
 * Degraded mode: when Supabase is not configured (or the table is missing)
 * a process-local Set still suppresses replays within one instance; the send
 * proceeds rather than dropping a receipt a customer paid for. Every degraded
 * claim is logged with `dedupe_backend: "memory"`.
 */
import { supabaseAdmin } from "@/lib/wallet/store";
import { logEmail, maskEmail } from "./mailer";

export type NotificationKind = "deposit_receipt" | "order_receipt" | "ticket_delivery";

export interface ClaimInput {
  dedupeKey: string;
  kind: NotificationKind;
  recipient?: string | null;
  orderId?: number | null;
  meta?: Record<string, unknown>;
  /** Admin-initiated resend: re-open the row instead of skipping it. */
  force?: boolean;
}

export type ClaimReason = "new" | "duplicate" | "degraded" | "forced";

export interface ClaimResult {
  claimed: boolean;
  reason: ClaimReason;
}

/** Per-instance fallback claim set (serverless: one instance, one Set). */
const memoryClaims = new Set<string>();
const MEMORY_LIMIT = 2_000;

function remember(key: string) {
  if (memoryClaims.size >= MEMORY_LIMIT) memoryClaims.clear();
  memoryClaims.add(key);
}

export async function claimNotification(input: ClaimInput): Promise<ClaimResult> {
  const key = input.dedupeKey.trim().slice(0, 200);
  if (!key) return { claimed: false, reason: "duplicate" };

  const db = supabaseAdmin();
  if (db) {
    try {
      if (input.force) {
        const { error } = await db.from("email_notifications").upsert(
          {
            dedupe_key: key,
            kind: input.kind,
            recipient: input.recipient ?? null,
            order_id: input.orderId ?? null,
            status: "sending",
            provider: "resend",
            last_error: null,
            updated_at: new Date().toISOString(),
            meta: (input.meta ?? {}) as Record<string, unknown>,
          },
          { onConflict: "dedupe_key" },
        );
        if (error) throw new Error(error.message);
        remember(key);
        logEmail("claim", { key, reason: "forced", to: maskEmail(input.recipient ?? "") });
        return { claimed: true, reason: "forced" };
      }

      const { data, error } = await db
        .from("email_notifications")
        .upsert(
          {
            dedupe_key: key,
            kind: input.kind,
            recipient: input.recipient ?? null,
            order_id: input.orderId ?? null,
            status: "sending",
            provider: "resend",
            attempts: 1,
            meta: (input.meta ?? {}) as Record<string, unknown>,
          },
          { onConflict: "dedupe_key", ignoreDuplicates: true },
        )
        .select("id")
        .maybeSingle();

      if (error) throw new Error(error.message);
      if (data) return { claimed: true, reason: "new" };

      // Row exists. Only sent (or fresh sending) suppresses.
      // Failed or stale sending must be reclaimable.
      const { data: existing } = await db
        .from("email_notifications")
        .select("status, attempts, updated_at")
        .eq("dedupe_key", key)
        .maybeSingle();
      const staleSending =
        existing?.status === "sending" &&
        existing.updated_at &&
        Date.now() - new Date(existing.updated_at).getTime() > 10 * 60 * 1000;
      if (existing?.status === "failed" || staleSending) {
        await db
          .from("email_notifications")
          .update({
            status: "sending",
            attempts: (existing.attempts ?? 1) + 1,
            last_error: null,
            updated_at: new Date().toISOString(),
          })
          .eq("dedupe_key", key);
        remember(key);
        logEmail("claim", { key, reason: "retry_failed" });
        return { claimed: true, reason: "new" };
      }

      logEmail("skipped", { code: "duplicate_suppressed", key });
      return { claimed: false, reason: "duplicate" };
    } catch (err) {
      logEmail("dedupe_degraded", {
        key,
        message: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      });
      // fall through to the in-process guard
    }
  }

  if (!input.force && memoryClaims.has(key)) {
    logEmail("skipped", { code: "duplicate_suppressed", key, dedupeBackend: "memory" });
    return { claimed: false, reason: "duplicate" };
  }
  remember(key);
  logEmail("claim", { key, reason: "degraded", dedupeBackend: "memory" });
  return { claimed: true, reason: "degraded" };
}

export type FinishStatus = "sent" | "failed" | "skipped";

/** Close the audit row. Best-effort: never throws, never blocks a settlement. */
export async function finishNotification(
  dedupeKey: string,
  status: FinishStatus,
  info: { providerMessageId?: string | null; error?: string | null; meta?: Record<string, unknown> } = {},
): Promise<void> {
  const key = dedupeKey.trim().slice(0, 200);
  if (!key) return;
  if (status === "failed") memoryClaims.delete(key);
  const db = supabaseAdmin();
  if (!db) return;
  try {
    const { error } = await db
      .from("email_notifications")
      .update({
        status,
        provider_message_id: info.providerMessageId ?? null,
        last_error: info.error ? info.error.slice(0, 300) : null,
        sent_at: status === "sent" ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
        ...(info.meta ? { meta: info.meta as Record<string, unknown> } : {}),
      })
      .eq("dedupe_key", key);
    if (error) {
      logEmail("audit_update_failed", { key, message: error.message.slice(0, 200) });
    }
  } catch (err) {
    logEmail("audit_update_failed", {
      key,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    });
  }
}

/** Deterministic keys — one shape per settled object, used by every caller. */
export const dedupeKey = {
  depositReceipt: (ref: string) => `receipt:deposit:${ref}`,
  orderReceipt: (orderId: number) => `receipt:order:${orderId}`,
  ticketDelivery: (orderId: number) => `tickets:order:${orderId}`,
};
