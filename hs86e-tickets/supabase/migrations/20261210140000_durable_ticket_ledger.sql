-- =============================================================================
-- HS86E — Durable ticket ledger + gate check-in CAS
--
-- WHY THIS MIGRATION EXISTS (gate-day risk)
--   Issued tickets and gate redemptions were persisted to
--   `.data/issued-tickets.json` and `.data/wp-fallback-checkins.json` with
--   fs.writeFileSync. On Netlify Functions that directory is read-only, so both
--   ledgers silently degraded to an IN-MEMORY, PER-INSTANCE mirror.
--
--   Consequences at a gate:
--     * a cold start lost the "Checked In" state, so a re-scanned
--       screenshot could be admitted again on a different instance;
--     * two concurrent instances each kept their own admission set.
--
--   WordPress/FooEvents cannot be the authority here: its check-in write
--   returns HTTP 403 (capability gap) and the app is expected to admit on
--   HMAC/TOTP verification. That made the *local* ledger the only duplicate
--   guard — the weakest possible place.
--
-- WHAT THIS ADDS
--   public.issued_tickets   — server-side mirror of every minted pass, so
--                             /api/tickets and the scanner can resolve a ticket
--                             on ANY instance after a cold start.
--   public.ticket_checkins  — the admission authority. `ticket_id` is the
--                             PRIMARY KEY, so a second check-in for the same
--                             pass cannot be inserted; the insert itself is the
--                             compare-and-swap.
--
--   The JSON files remain as a local-dev convenience only. Supabase is the
--   authority when it is reachable; when it is NOT, the app degrades to the
--   previous local behaviour and logs it (see durable-store.ts).
--
-- SECURITY
--   RLS enabled with NO anon/authenticated policies, exactly like every other
--   wallet/ticket table. All access is service-role only, from server code.
--   No QR seed is stored: `totpSeed` is derived at presentation time.
--
-- IDEMPOTENCY
--   create table/index if not exists. Re-running is a no-op.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. Mirror of minted passes.
--
--    `payload` holds the IssuedTicket JSON minus presentation-only secrets, so
--    the row can be rehydrated into the existing IssuedTicket shape without
--    changing any consumer. status / checked_in_at are duplicated as columns
--    because the gate filters and updates on them.
-- -----------------------------------------------------------------------------
create table if not exists public.issued_tickets (
  ticket_id text primary key,
  order_id bigint not null,
  order_key text,
  event_id text,
  attendee_email text,
  assigned_email text,
  status text not null default 'Not Checked In',
  checked_in_at timestamptz,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Scanner manifest lookups are by event; wallet lookups are by order.
create index if not exists issued_tickets_order_idx
  on public.issued_tickets (order_id);
create index if not exists issued_tickets_event_idx
  on public.issued_tickets (event_id);
create index if not exists issued_tickets_assigned_idx
  on public.issued_tickets (lower(assigned_email));

alter table public.issued_tickets enable row level security;
drop policy if exists "anon_no_access_issued_tickets" on public.issued_tickets;
drop policy if exists "authenticated_no_access_issued_tickets" on public.issued_tickets;

-- -----------------------------------------------------------------------------
-- 2. Admission ledger — the duplicate guard.
--
--    PRIMARY KEY (ticket_id) IS the CAS. The scanner inserts with
--    ON CONFLICT DO NOTHING; a returned row means "you won the race and this
--    pass is now admitted", no row means "somebody already admitted it".
--    This is atomic across instances and survives cold starts, which is
--    exactly what the filesystem ledger could not do.
--
--    `source` records how admission was justified:
--      local_ledger       — the pass was found in issued_tickets
--      wp_sync            — WordPress/FooEvents confirmed it
--      signature_fallback — WP refused (403) but the QR HMAC/TOTP verified
-- -----------------------------------------------------------------------------
create table if not exists public.ticket_checkins (
  ticket_id text primary key,
  checked_in_at timestamptz not null default now(),
  device_id text,
  event_id text,
  attendee_name text,
  event_name text,
  source text not null default 'local_ledger'
    check (source in ('local_ledger', 'wp_sync', 'signature_fallback')),
  wp_sync_pending boolean not null default false,
  wp_detail text,
  created_at timestamptz not null default now()
);

create index if not exists ticket_checkins_event_idx
  on public.ticket_checkins (event_id, checked_in_at desc);
create index if not exists ticket_checkins_pending_idx
  on public.ticket_checkins (wp_sync_pending)
  where wp_sync_pending = true;

alter table public.ticket_checkins enable row level security;
drop policy if exists "anon_no_access_ticket_checkins" on public.ticket_checkins;
drop policy if exists "authenticated_no_access_ticket_checkins" on public.ticket_checkins;

-- -----------------------------------------------------------------------------
-- 3. Convenience read: the door's "who is already inside" view for an event.
--    Not used by the hot path (which is the PK insert), but handy for ops and
--    for /api/scan/wp-sync reconciliation.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_event_checkins(p_event_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare rows jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'ticketId', c.ticket_id,
           'checkedInAt', c.checked_in_at,
           'deviceId', c.device_id,
           'source', c.source,
           'wpSyncPending', c.wp_sync_pending
         ) order by c.checked_in_at desc), '[]'::jsonb)
    into rows
    from public.ticket_checkins c
   where p_event_id is null or c.event_id = p_event_id;
  return jsonb_build_object('ok', true, 'checkins', rows);
end $$;

commit;
