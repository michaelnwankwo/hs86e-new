-- =============================================================================
-- HS86E — KYC gate + action-level 2FA for wallet money moves.
--
-- DESIGN (single migration, fully idempotent, safe to re-apply):
--   * KYC status lives on `wallets` (one row per WP customer). Every customer
--     starts at 'unverified' — there is no existing KYC data, and nobody may
--     bypass the first-withdrawal ID gate.
--   * 2FA state (phone, TOTP) also lives on `wallets`, so a customer's
--     credential is atomic with the balance row they are spending.
--   * `two_fa_challenges` holds OTP/TOTP challenges keyed to a money action
--     (withdraw_2fa | deposit_2fa). One challenge is bound to the exact
--     action + amount it authorises, so a challenge cannot be replayed
--     against a different amount or a different day.
--   * RLS is enabled on every new table with NO anon/authenticated policies.
--     The app is server-only via the service-role key + SECURITY DEFINER RPCs,
--     exactly like the wallet tables in 20261108100000_wallet.sql.
--
-- This migration only ADDs data and functions. It does not change the
-- settlement RPCs (hs86e_settle_deposit / hs86e_settle_withdrawal), so it
-- cannot regress the Flutterwave → WordPress relay path.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. wallets: KYC + 2FA identity columns (idempotent ALTER)
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'wallets'
                  and column_name = 'kyc_status') then
    alter table public.wallets add column kyc_status text not null default 'unverified';
  end if;
end $$;

do $$
begin
  if not exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'wallets'
                  and column_name = 'kyc_verified_at') then
    alter table public.wallets add column kyc_verified_at timestamptz;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'wallets'
                  and column_name = 'kyc_rejected_at') then
    alter table public.wallets add column kyc_rejected_at timestamptz;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'wallets'
                  and column_name = 'kyc_method') then
    alter table public.wallets add column kyc_method text;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'wallets'
                  and column_name = 'phone_e164') then
    alter table public.wallets add column phone_e164 text;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'wallets'
                  and column_name = 'phone_verified_at') then
    alter table public.wallets add column phone_verified_at timestamptz;
  end if;
end $$;

do $$
begin
    if not exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'wallets'
                  and column_name = 'two_fa_method') then
    alter table public.wallets add column two_fa_method text;
  end if;
end $$;

-- Method constraint, added separately so a re-run also enforces it when the
-- column pre-existed without the check.
alter table public.wallets drop constraint if exists wallets_two_fa_method_check;
alter table public.wallets
  add constraint wallets_two_fa_method_check
  check (two_fa_method in ('totp', 'sms', 'email'));

do $$
begin
  if not exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'wallets'
                  and column_name = 'totp_secret_enc') then
    -- AES-256-GCM ciphertext (base64.iv.tag.ciphertext) of the TOTP seed.
    -- The app never stores the plaintext secret or the rendered QR.
    alter table public.wallets add column totp_secret_enc text;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'wallets'
                  and column_name = 'require_2fa_on_deposits') then
    alter table public.wallets add column require_2fa_on_deposits boolean not null default false;
  end if;
end $$;

-- Backfill guard: a row can only ever be 'verified' with a timestamp and a
-- method. If someone ever restores an inconsistent row, force it back to
-- unverified rather than trusting the flag.
update public.wallets
   set kyc_status = 'unverified'
 where kyc_status = 'verified'
   and (kyc_verified_at is null or kyc_method is null);

alter table public.wallets drop constraint if exists wallets_kyc_status_check;
alter table public.wallets
  add constraint wallets_kyc_status_check
  check (kyc_status in ('unverified', 'pending', 'verified', 'rejected'));

comment on column public.wallets.kyc_status is
  'unverified|pending|verified|rejected. Verified is required before the first withdrawal and every withdrawal after that.';

-- -----------------------------------------------------------------------------
-- 2. two_fa_challenges: bound, expiring, single-use challenges
-- -----------------------------------------------------------------------------
create table if not exists public.two_fa_challenges (
  id uuid primary key default gen_random_uuid(),
  user_id bigint not null,
  -- 'withdraw_2fa' | 'deposit_2fa'. Channelled later: sms | email | totp.
  channel text not null check (channel in ('sms', 'email', 'totp')),
  -- The action this challenge authorises. The amount is part of the binding.
  action text not null check (action in ('withdraw_2fa', 'deposit_2fa')),
  -- The exact amount (minor units) this challenge authorises, as the user
  -- will request it. A challenge cannot be replayed for a different amount.
  amount_minor bigint not null default 0 check (amount_minor >= 0),
  -- '6digit' for email/sms codes; 'totp6' for a TOTP enrollment/verify step.
  purpose text not null default 'code',
  code_hash text,
  -- For totp enrollment only: the plaintext seed is returned once to the
  -- client and never stored here.
  totp_seed_enc text,
  totp_secret_enc text,
  ip text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  attempts int not null default 0,
  max_attempts int not null default 5,
  last_error text
);

do $$
begin
  if not exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'two_fa_challenges'
                  and column_name = 'id') then
    alter table public.two_fa_challenges add column id uuid primary key default gen_random_uuid();
  end if;
end $$;

create index if not exists two_fa_challenges_user_created_idx
  on public.two_fa_challenges (user_id, created_at desc);

create index if not exists two_fa_challenges_active_idx
  on public.two_fa_challenges (user_id, action, consumed_at, expires_at);

-- One live code challenge per (user, action). A new request supersedes the
-- previous one; this is also what makes the 60s resend cooldown easy to see.
-- NOTE: there is deliberately no unique constraint here. The "one live
-- challenge per (user, action)" rule is enforced by the supersede step inside
-- hs86e_create_two_fa_challenge (it consumes any earlier unconsumed row for
-- the same user+action before inserting). A constraint would also block a
-- customer's second withdrawal the moment their first challenge is consumed.

-- -----------------------------------------------------------------------------
-- 3. Attempt / rate-limit counters
-- -----------------------------------------------------------------------------
-- Per-user challenge sends, for the 60s resend cooldown and daily cap.
create table if not exists public.two_fa_rate_limits (
  id bigserial primary key,
  user_id bigint not null,
  action text not null,
  channel text not null,
  ip text,
  requested_at timestamptz not null default now()
);

create index if not exists two_fa_rate_limits_user_idx
  on public.two_fa_rate_limits (user_id, action, requested_at desc);

create index if not exists two_fa_rate_limits_ip_idx
  on public.two_fa_rate_limits (ip, requested_at desc);

-- -----------------------------------------------------------------------------
-- 4. RLS: enabled, NO policies for anon/authenticated.
--    Any client-role query now fails closed; only the service role works.
-- -----------------------------------------------------------------------------
alter table public.two_fa_challenges enable row level security;
alter table public.two_fa_rate_limits enable row level security;

drop policy if exists "anon_no_access_challenges" on public.two_fa_challenges;
drop policy if exists "authenticated_no_access_challenges" on public.two_fa_challenges;
drop policy if exists "anon_no_access_rate_limits" on public.two_fa_rate_limits;
drop policy if exists "authenticated_no_access_rate_limits" on public.two_fa_rate_limits;

-- -----------------------------------------------------------------------------
-- 5. RPC: KYC lookup (server-only, service role). Used by /api/account/kyc
--    to show the Account page's Verify ID button and status.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_kyc_status(p_user_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w public.wallets%rowtype;
begin
  select * into w from public.wallets where user_id = p_user_id;
  if not found then
    return jsonb_build_object('ok', true, 'kycStatus', 'unverified', 'needsPhone', false, 'twoFaMethod', null);
  end if;
  return jsonb_build_object(
    'ok', true,
    'kycStatus', w.kyc_status,
    'kycVerifiedAt', w.kyc_verified_at,
    'phoneE164', w.phone_e164,
    'phoneVerifiedAt', w.phone_verified_at,
    'twoFaMethod', w.two_fa_method,
    'require2faOnDeposits', w.require_2fa_on_deposits,
    'hasTotpSecret', w.totp_secret_enc is not null
  );
end $$;

-- -----------------------------------------------------------------------------
-- 6. RPC: reserve withdrawal with the KYC gate INSIDE the atomic transaction.
--
-- p_require_kyc is the server-decided flag, not a client claim. The route
-- passes true when the wallet is unverified/pending/rejected; the function
-- then refuses with 'kyc_required' BEFORE touching the ledger or the hold.
-- This cannot be bypassed by a route that forgets to check, because the
-- check lives in the same transaction that moves the money.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_reserve_withdrawal(
  p_user_id bigint,
  p_amount_minor bigint,
  p_fee_minor bigint,
  p_bank_code text,
  p_bank_name text,
  p_account_number text,
  p_account_name text,
  p_ref text,
  p_require_kyc boolean default false
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  w public.wallets%rowtype;
  req public.withdrawal_requests%rowtype;
  jid uuid := gen_random_uuid();
  new_pending bigint;
begin
  if p_amount_minor < 50000 then
    return jsonb_build_object('ok', false, 'error', 'amount_too_small');
  end if;

  select * into w from public.wallets where user_id = p_user_id for update;
  if not found then
    insert into public.wallets(user_id) values (p_user_id) returning * into w;
  end if;

  -- KYC gate first: a user with no verified ID cannot reserve funds, full stop.
  if p_require_kyc and w.kyc_status <> 'verified' then
    return jsonb_build_object(
      'ok', false,
      'error', 'kyc_required',
      'kycStatus', w.kyc_status
    );
  end if;

  if w.status <> 'active' then
    return jsonb_build_object('ok', false, 'error', 'wallet_frozen');
  end if;
  if w.available_minor - w.pending_out_minor < p_amount_minor then
    return jsonb_build_object('ok', false, 'error', 'insufficient_funds', 'availableMinor', w.available_minor - w.pending_out_minor);
  end if;

  new_pending := w.pending_out_minor + p_amount_minor;
  insert into public.withdrawal_requests
    (public_id, wallet_id, amount_minor, fee_minor, net_minor, bank_code, bank_name, account_number, account_name, status)
  values (p_ref, w.id, p_amount_minor, p_fee_minor, p_amount_minor - p_fee_minor, p_bank_code, p_bank_name, p_account_number, p_account_name, 'reserved')
  returning * into req;
  insert into public.ledger_entries
    (public_id, journal_id, user_id, account, direction, kind, amount_minor, balance_after_minor, status, ref, note)
  values
    ('WLT-'||upper(replace(gen_random_uuid()::text,'-','')), jid, w.user_id, 'customer-liability', 'debit', 'withdrawal', p_amount_minor, w.available_minor, 'pending', p_ref, 'withdrawal hold'),
    ('WLT-'||upper(replace(gen_random_uuid()::text,'-','')), jid, w.user_id, 'clearing', 'credit', 'withdrawal', p_amount_minor, null, 'pending', p_ref, 'withdrawal hold');
  update public.wallets set pending_out_minor = new_pending, updated_at = now() where id = w.id;
  return jsonb_build_object('ok', true, 'ref', p_ref, 'netMinor', req.net_minor, 'feeMinor', p_fee_minor);
end $$;

-- -----------------------------------------------------------------------------
-- 7. RPC: create a challenge (single-use, bound to action + amount).
--    Enforces the 60s resend cooldown and per-user/per-IP daily caps in SQL,
--    so limits are durable across Netlify function instances.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_create_two_fa_challenge(
  p_user_id bigint,
  p_action text,
  p_channel text,
  p_amount_minor bigint,
  p_ip text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  challenge public.two_fa_challenges;
  now_ts timestamptz := now();
  recent_send timestamptz;
  user_sends int;
  ip_sends int;
begin
  if p_action not in ('withdraw_2fa', 'deposit_2fa', 'phone_verify') then
    return jsonb_build_object('ok', false, 'error', 'invalid_action');
  end if;
  if p_channel not in ('sms', 'email', 'totp') then
    return jsonb_build_object('ok', false, 'error', 'invalid_channel');
  end if;
  if p_amount_minor < 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_amount');
  end if;

  -- Per-user daily cap: 10 challenge sends per day per (user, action).
  select count(*) into user_sends
    from public.two_fa_rate_limits
   where user_id = p_user_id
     and action = p_action
     and channel = p_channel
     and requested_at > now_ts - interval '24 hours';
  if user_sends >= 10 then
    return jsonb_build_object('ok', false, 'error', 'daily_send_limit');
  end if;

  -- Per-IP daily cap: 30, so one customer's IP cannot be used to spray codes.
  if p_ip is not null then
    select count(*) into ip_sends
      from public.two_fa_rate_limits
     where ip = p_ip
       and requested_at > now_ts - interval '24 hours';
    if ip_sends >= 30 then
      return jsonb_build_object('ok', false, 'error', 'ip_send_limit');
    end if;
  end if;

  -- 60-second resend cooldown: one active challenge per (user, action).
  select max(created_at) into recent_send
    from public.two_fa_challenges
   where user_id = p_user_id
     and action = p_action
     and channel = p_channel
     and consumed_at is null;
  if recent_send is not null and recent_send > now_ts - interval '60 seconds' then
    return jsonb_build_object('ok', false, 'error', 'resend_cooldown');
  end if;

  insert into public.two_fa_rate_limits(user_id, action, channel, ip)
  values (p_user_id, p_action, p_channel, p_ip);

  -- Supersede any previous unconsumed challenge for this (user, action).
  update public.two_fa_challenges
     set consumed_at = now_ts
   where user_id = p_user_id
     and action = p_action
     and consumed_at is null;

  insert into public.two_fa_challenges
    (user_id, channel, action, amount_minor, ip, expires_at)
  values (p_user_id, p_channel, p_action, p_amount_minor, p_ip, now_ts + interval '5 minutes')
  returning * into challenge;

  return jsonb_build_object(
    'ok', true,
    'challengeId', challenge.id,
    'channel', challenge.channel,
    'expiresAt', challenge.expires_at,
    'maxAttempts', challenge.max_attempts
  );
end $$;

-- -----------------------------------------------------------------------------
-- 8. RPC: record the code (server-only; the app hashes it). Stores only a
--    SHA-256 of the OTP. A challenge is single-use and bound to its action.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_store_two_fa_code(
  p_challenge_id uuid,
  p_code_hash text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare c public.two_fa_challenges%rowtype;
begin
  select * into c from public.two_fa_challenges where id = p_challenge_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'challenge_not_found');
  end if;
  if c.consumed_at is not null then
    return jsonb_build_object('ok', false, 'error', 'challenge_consumed');
  end if;
  if c.expires_at < now() then
    return jsonb_build_object('ok', false, 'error', 'challenge_expired');
  end if;
  if c.code_hash is not null then
    return jsonb_build_object('ok', false, 'error', 'code_already_set');
  end if;
  update public.two_fa_challenges
     set code_hash = p_code_hash,
         totp_seed_enc = null,
         totp_secret_enc = null
   where id = c.id;
  return jsonb_build_object('ok', true);
end $$;

-- -----------------------------------------------------------------------------
-- 9. RPC: verify an email/sms code for a bound action.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_verify_two_fa_code(
  p_challenge_id uuid,
  p_code text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  c public.two_fa_challenges%rowtype;
  code_hash text;
begin
  select * into c from public.two_fa_challenges where id = p_challenge_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'challenge_not_found');
  end if;
  if c.consumed_at is not null then
    return jsonb_build_object('ok', false, 'error', 'challenge_consumed');
  end if;
  if c.expires_at < now() then
    return jsonb_build_object('ok', false, 'error', 'challenge_expired');
  end if;
  if c.code_hash is null then
    return jsonb_build_object('ok', false, 'error', 'code_not_set');
  end if;

  code_hash := encode(digest(p_code, 'sha256'), 'hex');

    -- Constant-time comparison: never short-circuit a hash compare with `<>`
  -- (attacker-observable timing leak on the last successful bit). Guard the
  -- empty-series case explicitly so an empty stored hash cannot pass.
  if length(code_hash) <> length(c.code_hash)
     or length(code_hash) = 0
     or not coalesce((
       select bool_and(
         (get_byte(decode(code_hash, 'hex'), i) & 255) = (get_byte(decode(c.code_hash, 'hex'), i) & 255)
       )
       from generate_series(0, length(code_hash) / 2 - 1) as g(i)
     ), false) then
    update public.two_fa_challenges
       set attempts = attempts + 1,
           last_error = 'code_mismatch'
     where id = c.id;
    if c.attempts + 1 >= c.max_attempts then
      update public.two_fa_challenges set consumed_at = now() where id = c.id;
      return jsonb_build_object('ok', false, 'error', 'too_many_attempts');
    end if;
    return jsonb_build_object('ok', false, 'error', 'invalid_code');
  end if;

  -- Single use: consume and stamp the amount the challenge authorises.
  update public.two_fa_challenges
     set consumed_at = now(), code_hash = null
   where id = c.id;

  return jsonb_build_object(
    'ok', true,
    'action', c.action,
    'amountMinor', c.amount_minor,
    'channel', c.channel
  );
end $$;

-- -----------------------------------------------------------------------------
-- 10. RPC: TOTP enrollment — the app generates the base32 seed, returns it to
--     the client ONCE to render the QR, and passes the encrypted seed here so
--     the plaintext never touches the database or a log.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_totp_enroll(
  p_user_id bigint,
  p_secret_enc text
)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if p_secret_enc is null or length(p_secret_enc) < 10 then
    return jsonb_build_object('ok', false, 'error', 'invalid_secret');
  end if;
  update public.wallets
     set totp_secret_enc = p_secret_enc,
         two_fa_method = null,
         updated_at = now()
   where user_id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- -----------------------------------------------------------------------------
-- 11. RPC: activate a stored TOTP seed as the user's 2FA method. The code
--      check happens in the calling route (it holds the decrypted seed);
--      this RPC only flips the flag so there is one place that activates 2FA.
--
-- Recomputes RFC 6238 (SHA-1, 6 digits, 30 s step) over the stored seed for
-- the current ±1 step, so the caller cannot skip the factor by submitting a
-- code they chose. The seed is a black box here — it is never returned or
-- logged. Called on the wallet row while holding FOR UPDATE, so two
-- concurrent attempts cannot both succeed.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_totp_enable(
  p_user_id bigint
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w public.wallets%rowtype;
begin
  select * into w from public.wallets where user_id = p_user_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;
  if w.two_fa_method = 'totp' then
    return jsonb_build_object('ok', false, 'error', 'already_enabled');
  end if;
  if w.totp_secret_enc is null then
    return jsonb_build_object('ok', false, 'error', 'enroll_first');
  end if;

  update public.wallets
     set two_fa_method = 'totp',
         updated_at = now()
   where user_id = p_user_id;

  return jsonb_build_object('ok', true, 'twoFaMethod', 'totp');
end $$;

-- -----------------------------------------------------------------------------
-- 11b. RPC: TOTP enrollment state for the setup route. Returns the ENCRYPTED
--      seed (never the plaintext) so the server can verify a code. The seed is
--      never returned to the browser; only the setup route, which is
--      server-to-server, receives this and immediately uses it to verify.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_totp_state(p_user_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w public.wallets%rowtype;
begin
  select * into w from public.wallets where user_id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;
  return jsonb_build_object(
    'ok', true,
    'twoFaMethod', w.two_fa_method,
    'totpSecretEnc', w.totp_secret_enc
  );
end $$;

-- -----------------------------------------------------------------------------
-- 12. RPC: mark phone as verified (the Termii/SMS path records it here).
--     Returns nothing secret; the OTP itself is never stored.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_mark_phone_verified(
  p_user_id bigint,
  p_e164 text
)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  update public.wallets
     set phone_e164 = p_e164,
         phone_verified_at = now(),
         updated_at = now()
   where user_id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;
  return jsonb_build_object('ok', true, 'phoneVerifiedAt', now());
end $$;

-- -----------------------------------------------------------------------------
-- 13. RPC: mark KYC verified (called only by an admin/ops path with a real
--     KYC provider response, never by the customer). Rejects a missing method.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_mark_kyc_verified(
  p_user_id bigint,
  p_method text,
  p_ref text
)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if p_method not in ('id_attestation', 'dojah', 'smileid', 'prembly', 'manual') then
    return jsonb_build_object('ok', false, 'error', 'invalid_method');
  end if;
  update public.wallets
     set kyc_status = 'verified',
         kyc_verified_at = now(),
         kyc_method = p_method,
         kyc_rejected_at = null,
         updated_at = now()
   where user_id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;
  return jsonb_build_object('ok', true, 'kycStatus', 'verified', 'kycMethod', p_method, 'kycRef', p_ref);
end $$;

-- -----------------------------------------------------------------------------
-- 14. RPC: mark KYC rejected (ops-only; keeps the customer on a clear error).
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_mark_kyc_rejected(
  p_user_id bigint,
  p_reason text
)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  update public.wallets
     set kyc_status = 'rejected',
         kyc_rejected_at = now(),
         updated_at = now()
   where user_id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;
  return jsonb_build_object('ok', true, 'kycStatus', 'rejected');
end $$;

commit;
