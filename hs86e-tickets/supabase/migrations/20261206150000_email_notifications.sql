-- HS86E transactional email — idempotency + audit (Phase 4).
-- Apply with: npx supabase db push   (or paste into the Supabase SQL editor)
--
-- WHY THIS TABLE EXISTS
-- ---------------------
-- Receipts and ticket-delivery emails are triggered from settlement code that
-- can genuinely run twice for one payment:
--   * Flutterwave/Stripe retry a webhook that timed out after settlement;
--   * the return-verify fallback races the webhook for the same transaction;
--   * /api/checkout and the success-page probe can both finalize an order.
-- Money settlement is already idempotent (hs86e_settle_deposit /
-- hs86e_debit_wallet_for_order / WooCommerce _hs86e_processed_events), but
-- sending email is an external side effect with no natural key — so it needs
-- one. `dedupe_key` is deterministic per event, e.g.
--   receipt:deposit:WLT-DEPOSIT-XXXX
--   receipt:order:123
--   tickets:order:123
-- The sender INSERTs the key first and only proceeds when the INSERT actually
-- created the row (unique violation => a send is already in flight/done).
-- That is atomic in Postgres, so two concurrent settlements cannot both send.
--
-- Access model: server-only via the service-role key. RLS enabled with NO
-- policies — the browser never reads or writes this table.

create extension if not exists pgcrypto;

create table if not exists public.email_notifications (
  id uuid primary key default gen_random_uuid(),
  -- Deterministic idempotency key (unique => at most one send per event).
  dedupe_key text not null unique,
  -- deposit_receipt | order_receipt | ticket_delivery
  kind text not null,
  recipient text,
  order_id bigint,
  -- 'sending' is written before the provider call; a crashed send stays visible.
  status text not null default 'sending' check (status in ('sending', 'sent', 'failed', 'skipped')),
  provider text not null default 'resend',
  provider_message_id text,
  attempts int not null default 1,
  last_error text,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists email_notifications_order_idx
  on public.email_notifications (order_id, created_at desc);
create index if not exists email_notifications_created_idx
  on public.email_notifications (created_at desc);
create index if not exists email_notifications_status_idx
  on public.email_notifications (status, created_at desc);

alter table public.email_notifications enable row level security;

comment on table public.email_notifications is
  'One row per transactional email attempt. dedupe_key makes receipts/ticket emails exactly-once across webhook retries and return-verify races.';

-- ---------------------------------------------------------------------------
-- Wallet deposit receipts need the payer's address. deposit_intents is keyed
-- by wallet, not email, and the webhook runs with no user session — so the
-- address is captured when the intent is created (/api/wallet/deposit).
-- ---------------------------------------------------------------------------
alter table public.deposit_intents add column if not exists payer_email text;
alter table public.deposit_intents add column if not exists payer_name text;
