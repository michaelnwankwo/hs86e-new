/**
 * Durable ticket persistence — Supabase as the authority, local file as a
 * non-fatal fallback.
 *
 * WHY
 *   `services/tickets/ledger.ts` and `services/tickets/wp-fallback.ts` both
 *   write to `.data/*.json` with fs.writeFileSync. On Netlify Functions that
 *   directory is read-only, so those ledgers degrade to an in-memory mirror
 *   that dies with the instance. For *issuance* that is a nuisance; for *gate
 *   admission* it is the duplicate guard, so losing it means a cold start can
 *   admit the same screenshot twice.
 *
 * DESIGN
 *   Supabase (`issued_tickets`, `ticket_checkins`) is the single source of
 *   truth whenever it is reachable. The JSON files stay exactly as they were,
 *   used only:
 *     · for local development without Supabase, and
 *     · as a best-effort fallback if a Supabase call fails.
 *
 *   The admission check is a PRIMARY-KEY INSERT on `ticket_checkins`. The
 *   insert IS the compare-and-swap: one caller wins, everyone else gets a
 *   conflict. That is atomic across instances and survives cold starts.
 *
 * FAILURE POLICY
 *   Nothing here throws. A missing/unreachable Supabase returns a typed
 *   "unavailable" result so the caller can fall back, and the degradation is
 *   logged once per process rather than on every scan (a gate with flaky
 *   network must not drown its own logs).
 */

import { supabaseAdmin } from "@/lib/wallet/store";
import type { IssuedTicket, TicketStatus } from "@/lib/types";

/** Column-safe projection of an IssuedTicket. Presentation secrets are excluded. */
type TicketPayload = Omit<IssuedTicket, "totpSeed" | "holder">;

type Row = {
  ticket_id: string;
  order_id: number;
  order_key: string | null;
  event_id: string | null;
  attendee_email: string | null;
  assigned_email: string | null;
  status: TicketStatus;
  checked_in_at: string | null;
  payload: TicketPayload;
  created_at?: string;
  updated_at?: string;
};

let warnedUnavailable = false;
function warnOnce(what: string, detail?: unknown) {
  if (warnedUnavailable) return;
  warnedUnavailable = true;
  console.warn(
    `[hs86e] Durable ticket store unavailable (${what}) — falling back to the local ledger. ` +
      `Gate duplicate protection is instance-scoped until Supabase is reachable.`,
    detail instanceof Error ? detail.message : detail,
  );
}

function db() {
  return supabaseAdmin();
}

function normaliseEmail(value: string | null | undefined): string {
  return (value || "").trim().toLowerCase();
}

/** Strip fields that must never be persisted verbatim. */
function toPayload(ticket: IssuedTicket): TicketPayload {
  const { totpSeed: _seed, holder: _holder, ...rest } = ticket;
  return {
    ...rest,
    attendeeEmail: normaliseEmail(rest.attendeeEmail) || rest.attendeeEmail,
    purchaserEmail: rest.purchaserEmail ? normaliseEmail(rest.purchaserEmail) : rest.purchaserEmail,
    assignedEmail: rest.assignedEmail ? normaliseEmail(rest.assignedEmail) : rest.assignedEmail,
  } as TicketPayload;
}

/** Rebuild an IssuedTicket from a row, keeping live columns authoritative. */
function fromRow(row: Row): IssuedTicket {
  return {
    ...(row.payload as IssuedTicket),
    ticketId: row.ticket_id,
    orderId: Number(row.order_id),
    orderKey: row.order_key ?? row.payload?.orderKey ?? "",
    eventId: row.event_id ?? row.payload?.eventId ?? "",
    attendeeEmail: row.attendee_email ?? row.payload?.attendeeEmail ?? "",
    assignedEmail: row.assigned_email ?? row.payload?.assignedEmail ?? "",
    status: row.status,
    checkedInAt: row.checked_in_at ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// Issuance mirror
// ---------------------------------------------------------------------------

/**
 * Upsert minted passes so any instance can resolve them after a cold start.
 * Returns true when Supabase accepted the write.
 */
export async function persistIssuedTickets(tickets: IssuedTicket[]): Promise<boolean> {
  if (tickets.length === 0) return true;
  const client = db();
  if (!client) {
    warnOnce("not configured");
    return false;
  }
  const rows = tickets
    .filter((t) => t.ticketId)
    .map((t) => ({
      ticket_id: t.ticketId,
      order_id: t.orderId,
      order_key: t.orderKey ?? null,
      event_id: t.eventId ?? null,
      attendee_email: normaliseEmail(t.attendeeEmail) || null,
      assigned_email: normaliseEmail(t.assignedEmail ?? t.attendeeEmail) || null,
      status: t.status,
      checked_in_at: t.checkedInAt ?? null,
      payload: toPayload(t),
      updated_at: new Date().toISOString(),
    }));

  if (rows.length === 0) return true;

  const { error } = await client
    .from("issued_tickets")
    .upsert(rows, { onConflict: "ticket_id" });
  if (error) {
    warnOnce("upsert issued_tickets", error);
    return false;
  }
  return true;
}

/** Fetch one pass from any instance. */
export async function getIssuedTicket(ticketId: string): Promise<IssuedTicket | null> {
  const client = db();
  if (!client) return null;
  const { data, error } = await client
    .from("issued_tickets")
    .select("*")
    .eq("ticket_id", ticketId)
    .maybeSingle();
  if (error) {
    warnOnce("select issued_tickets", error);
    return null;
  }
  return data ? fromRow(data as Row) : null;
}

/** All passes for an order (sibling/pass-index maths). */
export async function getIssuedTicketsForOrder(orderId: number): Promise<IssuedTicket[]> {
  const client = db();
  if (!client) return [];
  const { data, error } = await client
    .from("issued_tickets")
    .select("*")
    .eq("order_id", orderId)
    .order("ticket_id", { ascending: true });
  if (error) {
    warnOnce("select issued_tickets by order", error);
    return [];
  }
  return (data ?? []).map((row) => fromRow(row as Row));
}

/** All passes for an event (scanner manifest / offline download). */
export async function getIssuedTicketsForEvent(eventId: string): Promise<IssuedTicket[]> {
  const client = db();
  if (!client) return [];
  const { data, error } = await client
    .from("issued_tickets")
    .select("*")
    .eq("event_id", eventId);
  if (error) {
    warnOnce("select issued_tickets by event", error);
    return [];
  }
  return (data ?? []).map((row) => fromRow(row as Row));
}

/** All passes held by, assigned to, or bought by an email — the account wallet view. */
export async function getIssuedTicketsForEmail(email: string): Promise<IssuedTicket[]> {
  const client = db();
  if (!client) return [];
  const normalised = email.trim().toLowerCase();
  if (!normalised) return [];
  // Separate eq filters avoid PostgREST `or` parsing issues with plus
  // addresses. Matching columns AND payload covers rows written by older
  // versions, and the purchaser lookup keeps transferred passes in the
  // buyer's account after a cold start.
  const queries = [
    client.from("issued_tickets").select("*").eq("assigned_email", normalised),
    client.from("issued_tickets").select("*").eq("attendee_email", normalised),
    client.from("issued_tickets").select("*").eq("payload->>purchaserEmail", normalised),
    client.from("issued_tickets").select("*").eq("payload->>assignedEmail", normalised),
    client.from("issued_tickets").select("*").eq("payload->>attendeeEmail", normalised),
  ];
  const results = await Promise.all(queries);
  const firstError = results.find((result) => result.error)?.error ?? null;
  if (firstError) warnOnce("select issued_tickets by email", firstError);
  const found = new Map<string, IssuedTicket>();
  const collect = (rows: unknown) => {
    if (!Array.isArray(rows)) return;
    for (const row of rows as Row[]) {
      if (!row?.ticket_id) continue;
      found.set(row.ticket_id, fromRow(row));
    }
  };
  for (const result of results) {
    if (result.error) continue;
    collect(result.data);
  }
  // Legacy rows may carry mixed-case emails. Fall back to an exact
  // case-insensitive match when nothing was found (escaping LIKE wildcards so
  // an underscore in an address cannot match another customer).
  if (found.size === 0) {
    const escaped = normalised.replace(/([\\%_])/g, "\\$1");
    const legacy = await Promise.all([
      client.from("issued_tickets").select("*").ilike("assigned_email", escaped),
      client.from("issued_tickets").select("*").ilike("attendee_email", escaped),
      client.from("issued_tickets").select("*").ilike("payload->>purchaserEmail", escaped),
      client.from("issued_tickets").select("*").ilike("payload->>assignedEmail", escaped),
      client.from("issued_tickets").select("*").ilike("payload->>attendeeEmail", escaped),
    ]);
    for (const result of legacy) {
      if (result.error) continue;
      collect(result.data);
    }
  }
  return [...found.values()];
}

// ---------------------------------------------------------------------------
// Admission — the duplicate guard
// ---------------------------------------------------------------------------

export type ClaimInput = {
  ticketId: string;
  eventId?: string;
  deviceId?: string;
  checkedInAt: string;
  attendeeName?: string;
  eventName?: string;
  source: "local_ledger" | "wp_sync" | "signature_fallback";
  wpSyncPending?: boolean;
  wpDetail?: string;
};

export type ClaimResult =
  | { status: "claimed"; previous: null }
  /** Somebody already admitted this pass — `previous` is that admission. */
  | { status: "already"; previous: { checkedInAt: string; deviceId?: string | null } }
  /** Supabase unreachable; the caller must decide on a local fallback. */
  | { status: "unavailable" };

/**
 * Atomically claim admission for a pass.
 *
 * Implemented as a primary-key INSERT (not "read then write"): a conflict means
 * another instance already admitted it. This is the whole point of the fix —
 * it works across cold starts and across concurrent lambdas.
 */
export async function claimAdmission(input: ClaimInput): Promise<ClaimResult> {
  const client = db();
  if (!client) {
    warnOnce("not configured (claim)");
    return { status: "unavailable" };
  }

  const row = {
    ticket_id: input.ticketId,
    checked_in_at: input.checkedInAt,
    device_id: input.deviceId ?? null,
    event_id: input.eventId ?? null,
    attendee_name: input.attendeeName ?? null,
    event_name: input.eventName ?? null,
    source: input.source,
    wp_sync_pending: Boolean(input.wpSyncPending),
    wp_detail: input.wpDetail ?? null,
  };

  const { error } = await client.from("ticket_checkins").insert(row);

  if (!error) {
    // Mirror the status onto the ticket row (best-effort; the checkin row is
    // the authority, this keeps /api/tickets and the wallet showing "Checked In").
    await client
      .from("issued_tickets")
      .update({ status: "Checked In", checked_in_at: input.checkedInAt, updated_at: new Date().toISOString() })
      .eq("ticket_id", input.ticketId)
      .then(() => undefined, () => undefined);
    return { status: "claimed", previous: null };
  }

  // 23505 = unique_violation: the pass was already claimed.
  if (error.code === "23505") {
    const { data } = await client
      .from("ticket_checkins")
      .select("checked_in_at, device_id")
      .eq("ticket_id", input.ticketId)
      .maybeSingle();
    const prev = data as { checked_in_at?: string; device_id?: string | null } | null;
    return {
      status: "already",
      previous: {
        checkedInAt: prev?.checked_in_at ?? input.checkedInAt,
        deviceId: prev?.device_id ?? null,
      },
    };
  }

  warnOnce("insert ticket_checkins", error);
  return { status: "unavailable" };
}

/** Read-only admission lookup (used before deciding what to do). */
export async function getAdmission(
  ticketId: string,
): Promise<{ checkedInAt: string; deviceId?: string | null } | null> {
  const client = db();
  if (!client) return null;
  const { data, error } = await client
    .from("ticket_checkins")
    .select("checked_in_at, device_id")
    .eq("ticket_id", ticketId)
    .maybeSingle();
  if (error) return null;
  const row = data as { checked_in_at?: string; device_id?: string | null } | null;
  if (!row?.checked_in_at) return null;
  return { checkedInAt: row.checked_in_at, deviceId: row.device_id ?? null };
}

/** Update the ticket row's status without claiming admission (transfers/cancels). */
export async function updateTicketRow(
  ticketId: string,
  patch: { status?: TicketStatus; checkedInAt?: string | null },
): Promise<boolean> {
  const client = db();
  if (!client) return false;
  const { error } = await client
    .from("issued_tickets")
    .update({
      ...(patch.status ? { status: patch.status } : {}),
      ...(patch.checkedInAt !== undefined ? { checked_in_at: patch.checkedInAt } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq("ticket_id", ticketId);
  if (error) {
    warnOnce("update issued_tickets", error);
    return false;
  }
  return true;
}

/** Flip wp_sync_pending to false once WordPress has accepted the check-in. */
export async function markAdmissionSynced(ticketId: string): Promise<boolean> {
  const client = db();
  if (!client) return false;
  const { error } = await client
    .from("ticket_checkins")
    .update({ wp_sync_pending: false })
    .eq("ticket_id", ticketId);
  if (error) {
    warnOnce("update ticket_checkins", error);
    return false;
  }
  return true;
}

/** Pending WP reconciliations, for /api/scan/wp-sync. */
export async function listPendingAdmissions(): Promise<
  Array<{ ticketId: string; eventId: string | null; checkedInAt: string; deviceId: string | null }>
> {
  const client = db();
  if (!client) return [];
  const { data, error } = await client
    .from("ticket_checkins")
    .select("ticket_id, event_id, checked_in_at, device_id")
    .eq("wp_sync_pending", true)
    .order("checked_in_at", { ascending: true })
    .limit(200);
  if (error) {
    warnOnce("select pending ticket_checkins", error);
    return [];
  }
  return (data ?? []).map((r) => {
    const row = r as { ticket_id: string; event_id: string | null; checked_in_at: string; device_id: string | null };
    return {
      ticketId: row.ticket_id,
      eventId: row.event_id,
      checkedInAt: row.checked_in_at,
      deviceId: row.device_id,
    };
  });
}
