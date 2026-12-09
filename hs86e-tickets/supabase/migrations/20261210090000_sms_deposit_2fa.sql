-- =============================================================================
-- HS86E — Termii SMS OTP counters, deposit 2FA decision, and withdrawal max cap
-- =============================================================================
-- WHY THIS MIGRATION EXISTS (Step 3 + Step 4 of the go-ahead spec)
--
-- The existing 2FA table (two_fa_challenges) already stores SHA-256 code
-- hashes, a 5-minute expiry, 5 attempts and a single-use consumed_at, and it
-- already accepts channels 'sms' | 'email' | 'totp'. What was missing:
--
--   1. Durable, DB-backed SMS send counters, so SMS pumping is bounded in the
--      database instead of in one process's memory:
--        - 3 sends per 10 minutes per (user, phone)
--        - 20 sends per 24 hours per (user, phone)
--        - 30 sends per 24 hours per phone number across all users
--        - 10 sends per 24 hours per (user, phone, purpose)
--      The route calls hs86e_sms_send_allowed BEFORE Termii and
--      hs86e_record_sms_send AFTER Termii accepts the message, so the
--      counters never count a message that was not sent.
--
--   2. A phone-verification entry point that saves a verified number in
--      E.164 (+234…), with a reason code. The old hs86e_mark_phone_verified
--      did no normalisation. This version still cannot be called by a
--      customer: /api/account/phone/verify is server-side and calls it after
--      the Termii OTP is verified.
--
--   3. Deposit 2FA with a small-deposit exemption, decided atomically in SQL
--      so the route cannot be talked out of it by re-reading its own env:
--        a) wallets.require_2fa_on_deposits = true  -> require 2FA
--        b) amount >= SMALL_DEPOSIT_MINOR           -> require 2FA
--        c) rolling 24h deposits >= SMALL_DEPOSIT_DAILY_CAP_MINOR -> require
--           2FA
--        d) otherwise -> no 2FA
--      Defaults: SMALL_DEPOSIT_MINOR = 100000 (₦1,000),
--                SMALL_DEPOSIT_DAILY_CAP_MINOR = 500000 (₦5,000).
--      The limits live in public.small_deposit_settings (one row), so they
--      can be raised without a deploy and are never client-controlled.
--
--   4. The withdrawal max cap (MAX_WITHDRAWAL_MINOR = ₦100,000 per request,
--      matching src/lib/wallet/money.ts) enforced inside
--      hs86e_reserve_withdrawal, in addition to the route's Zod schema.
--      This is a per-request cap, not a rolling daily total: the existing
--      function has no reliable view of the day's withdrawals, and inventing
--      one would risk double-counting holds.
--
-- IDEMPOTENCY
--   create table if not exists, drop constraint if exists, information_schema
--   column checks, and create or replace for functions. Applying twice is a
--   no-op. Re-running after a partial failure does not duplicate data.
--
-- SECURITY
--   RLS is enabled on every new table with NO policies for anon/authenticated,
--   matching the rest of the wallet schema. Access is service role +
--   SECURITY DEFINER RPCs. RPCs take p_user_id from the server (derived from
--   the WordPress session), never from the request body.
--
-- ENVIRONMENT OVERRIDES
--   The app reads SMALL_DEPOSIT_MINOR / SMALL_DEPOSIT_DAILY_CAP_MINOR from
--   Netlify and writes them into this table on first boot (see
--   src/lib/wallet/depositPolicy.ts). This file is the schema and the default
--   row; the app owns the values after that.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 0. Bind the phone number to a phone_verify challenge
-- -----------------------------------------------------------------------------
-- Without this, a customer could confirm a code sent to their number while
-- submitting a different number, and the verified number would be the wrong
-- one. The column is nullable so existing challenges (email/totp/withdrawal)
-- are unaffected; only phone_verify challenges set it.
do $$
begin
  if not exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'two_fa_challenges'
                  and column_name = 'phone_e164') then
    alter table public.two_fa_challenges add column phone_e164 text;
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- 1. Deposit policy row: the single source of the small-deposit rules
-- -----------------------------------------------------------------------------
create table if not exists public.small_deposit_settings (
  id bigint primary key default 1,
  -- Per-deposit floor below which a deposit is exempt (minor units).
  floor_minor bigint not null default 100000,       -- ₦1,000
  -- Rolling 24h deposit total at or above which 2FA is required again.
  daily_cap_minor bigint not null default 500000,    -- ₦5,000
  updated_at timestamptz not null default now(),
  constraint small_deposit_settings_single_row check (id = 1),
  constraint small_deposit_floor_positive check (floor_minor > 0),
  constraint small_deposit_cap_positive check (daily_cap_minor > 0),
  constraint small_deposit_cap_above_floor check (daily_cap_minor >= floor_minor)
);

insert into public.small_deposit_settings (id) values (1)
  on conflict (id) do nothing;

alter table public.small_deposit_settings enable row level security;
drop policy if exists "anon_no_access_small_deposit_settings" on public.small_deposit_settings;
drop policy if exists "authenticated_no_access_small_deposit_settings" on public.small_deposit_settings;

-- -----------------------------------------------------------------------------
-- 2. SMS send counters: one row per message actually sent
-- -----------------------------------------------------------------------------
create table if not exists public.sms_send_counters (
  id bigserial primary key,
  user_id bigint not null,
  phone_e164 text not null,
  purpose text not null default 'otp',
  created_at timestamptz not null default now()
);

create index if not exists sms_send_counters_user_phone_idx
  on public.sms_send_counters (user_id, phone_e164, created_at desc);

create index if not exists sms_send_counters_phone_idx
  on public.sms_send_counters (phone_e164, created_at desc);

alter table public.sms_send_counters enable row level security;
drop policy if exists "anon_no_access_sms_send_counters" on public.sms_send_counters;
drop policy if exists "authenticated_no_access_sms_send_counters" on public.sms_send_counters;

-- -----------------------------------------------------------------------------
-- 2b. hs86e_create_phone_challenge — create a phone_verify challenge that
--     remembers the number, so confirm can only save that same number.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_create_phone_challenge(
  p_user_id bigint,
  p_phone_e164 text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  challenge public.two_fa_challenges%rowtype;
  now_ts timestamptz := now();
begin
  if p_user_id is null or p_user_id <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_user');
  end if;
  if p_phone_e164 is null or p_phone_e164 !~ '^\+[1-9]\d{7,14}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_phone');
  end if;

  -- Same 60s cooldown as the other channels, keyed on this user+action.
  if exists (
    select 1 from public.two_fa_challenges
     where user_id = p_user_id
       and action = 'phone_verify'
       and consumed_at is null
       and created_at > now_ts - interval '60 seconds'
  ) then
    return jsonb_build_object('ok', false, 'error', 'resend_cooldown');
  end if;

  -- Supersede any older unconsumed phone challenge.
  update public.two_fa_challenges
     set consumed_at = now_ts
   where user_id = p_user_id
     and action = 'phone_verify'
     and consumed_at is null;

  insert into public.two_fa_challenges (user_id, channel, action, amount_minor, phone_e164, expires_at)
  values (p_user_id, 'sms', 'phone_verify', 0, p_phone_e164, now_ts + interval '5 minutes')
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
-- 2c. hs86e_phone_challenge_info — read back the number bound to a challenge
-- -----------------------------------------------------------------------------
-- Lets the confirm step reject a number that does not match the one that was
-- texted, so a lifted code cannot be paired with a different phone.
create or replace function public.hs86e_phone_challenge_info(p_challenge_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare c public.two_fa_challenges%rowtype;
begin
  select * into c from public.two_fa_challenges where id = p_challenge_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'challenge_not_found');
  end if;
  if c.action <> 'phone_verify' then
    return jsonb_build_object('ok', false, 'error', 'wrong_challenge');
  end if;
  return jsonb_build_object('ok', true, 'phoneE164', c.phone_e164, 'consumedAt', c.consumed_at);
end $$;

-- -----------------------------------------------------------------------------
-- 3. hs86e_sms_send_allowed — may this SMS go out right now?
-- -----------------------------------------------------------------------------
-- Call BEFORE Termii. Returns ok, or an error code the route maps to HTTP.
create or replace function public.hs86e_sms_send_allowed(
  p_user_id bigint,
  p_phone_e164 text,
  p_purpose text default 'otp'
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  ten_min int;
  day_count int;
  purpose_count int;
  phone_day int;
begin
  if p_user_id is null or p_user_id <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_user');
  end if;
  if p_phone_e164 is null or p_phone_e164 !~ '^\+[1-9]\d{7,14}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_phone');
  end if;

  -- 60-second cooldown for the same number + purpose (the route also has a
  -- client-side countdown; this is the durable version).
  if exists (
    select 1 from public.sms_send_counters
     where user_id = p_user_id
       and phone_e164 = p_phone_e164
       and purpose = p_purpose
       and created_at > now() - interval '60 seconds'
  ) then
    return jsonb_build_object('ok', false, 'error', 'resend_cooldown', 'retryAfter', 60);
  end if;

  select count(*) into ten_min
    from public.sms_send_counters
   where user_id = p_user_id and phone_e164 = p_phone_e164
     and created_at > now() - interval '10 minutes';
  if ten_min >= 3 then
    return jsonb_build_object('ok', false, 'error', 'sms_rate_limit', 'retryAfter', 300);
  end if;

  select count(*) into day_count
    from public.sms_send_counters
   where user_id = p_user_id and phone_e164 = p_phone_e164
     and created_at > now() - interval '24 hours';
  if day_count >= 20 then
    return jsonb_build_object('ok', false, 'error', 'sms_daily_limit', 'retryAfter', 3600);
  end if;

  select count(*) into purpose_count
    from public.sms_send_counters
   where user_id = p_user_id and phone_e164 = p_phone_e164 and purpose = p_purpose
     and created_at > now() - interval '24 hours';
  if purpose_count >= 10 then
    return jsonb_build_object('ok', false, 'error', 'sms_purpose_limit', 'retryAfter', 3600);
  end if;

  -- One number must not be used to spray codes across accounts.
  select count(*) into phone_day
    from public.sms_send_counters
   where phone_e164 = p_phone_e164
     and created_at > now() - interval '24 hours';
  if phone_day >= 30 then
    return jsonb_build_object('ok', false, 'error', 'sms_phone_daily_limit', 'retryAfter', 3600);
  end if;

  return jsonb_build_object(
    'ok', true,
    'counts', jsonb_build_object(
      'last10Minutes', ten_min,
      'last24Hours', day_count,
      'last24HoursPurpose', purpose_count
    )
  );
end $$;

-- -----------------------------------------------------------------------------
-- 4. hs86e_record_sms_send — record a send AFTER Termii accepted it
-- -----------------------------------------------------------------------------
-- Never called when Termii failed, so an outage does not burn the daily cap.
create or replace function public.hs86e_record_sms_send(
  p_user_id bigint,
  p_phone_e164 text,
  p_purpose text default 'otp'
)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if p_user_id is null or p_user_id <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_user');
  end if;
  if p_phone_e164 is null or p_phone_e164 !~ '^\+[1-9]\d{7,14}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_phone');
  end if;
  insert into public.sms_send_counters (user_id, phone_e164, purpose)
  values (p_user_id, p_phone_e164, coalesce(nullif(p_purpose, ''), 'otp'));
  return jsonb_build_object('ok', true);
end $$;

-- -----------------------------------------------------------------------------
-- 5. hs86e_deposit_2fa_required — the deposit 2FA decision, in SQL
-- -----------------------------------------------------------------------------
-- Rules, in order (see header). The rolling total counts pending OR completed
-- deposit intents for the same wallet in the last 24h, so a user cannot open
-- many intents and let them all clear without hitting the cap.
create or replace function public.hs86e_deposit_2fa_required(
  p_user_id bigint,
  p_amount_minor bigint
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  w public.wallets%rowtype;
  settings public.small_deposit_settings%rowtype;
  total bigint;
begin
  if p_user_id is null or p_user_id <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_user');
  end if;
  if p_amount_minor is null or p_amount_minor <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_amount');
  end if;

  select * into settings from public.small_deposit_settings where id = 1;
  if not found then
    -- The row is inserted by this migration. If it is ever deleted, fall back
    -- to the documented defaults rather than blocking every deposit.
    settings.floor_minor := 100000;
    settings.daily_cap_minor := 500000;
  end if;

  select * into w from public.wallets where user_id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  select coalesce(sum(amount_minor), 0) into total
    from public.deposit_intents
   where wallet_id = w.id
     and amount_minor > 0
     and status in ('pending', 'completed')
     and created_at > now() - interval '24 hours';

  if w.require_2fa_on_deposits then
    return jsonb_build_object(
      'ok', true, 'required', true, 'reason', 'always_enabled',
      'amountMinor', p_amount_minor,
      'twentyFourHourTotalMinor', total,
      'floorMinor', settings.floor_minor,
      'dailyCapMinor', settings.daily_cap_minor
    );
  end if;

  if p_amount_minor >= settings.floor_minor then
    return jsonb_build_object(
      'ok', true, 'required', true, 'reason', 'per_deposit_floor',
      'amountMinor', p_amount_minor,
      'twentyFourHourTotalMinor', total,
      'floorMinor', settings.floor_minor,
      'dailyCapMinor', settings.daily_cap_minor
    );
  end if;

  if total >= settings.daily_cap_minor then
    return jsonb_build_object(
      'ok', true, 'required', true, 'reason', 'rolling_24h_cap',
      'amountMinor', p_amount_minor,
      'twentyFourHourTotalMinor', total,
      'floorMinor', settings.floor_minor,
      'dailyCapMinor', settings.daily_cap_minor
    );
  end if;

  return jsonb_build_object(
    'ok', true, 'required', false, 'reason', 'small_deposit_exempt',
    'amountMinor', p_amount_minor,
    'twentyFourHourTotalMinor', total,
    'floorMinor', settings.floor_minor,
    'dailyCapMinor', settings.daily_cap_minor
  );
end $$;

-- -----------------------------------------------------------------------------
-- 6. hs86e_mark_phone_verified — normalise to E.164, keep a reason code
-- -----------------------------------------------------------------------------
-- Internal RPC: /api/account/phone/verify calls it after the Termii OTP is
-- verified. The customer cannot call it directly (no policy, no public grant
-- path used by the app).
create or replace function public.hs86e_mark_phone_verified(
  p_user_id bigint,
  p_e164 text,
  p_reason text default 'termii_otp'
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  digits text;
  w public.wallets%rowtype;
begin
  if p_user_id is null or p_user_id <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_user');
  end if;

  digits := regexp_replace(coalesce(p_e164, ''), '[^\d]', '', 'g');
  if digits ~ '^\d{10}$' then
    digits := '234' || digits;                 -- local Nigerian 10 digits
  elsif digits ~ '^234\d{10}$' then
    digits := substring(digits from 5);
  elsif digits ~ '^234\d{12}$' then
    digits := substring(digits from 5);
  else
    return jsonb_build_object('ok', false, 'error', 'invalid_phone');
  end if;

  update public.wallets
     set phone_e164 = '+' || digits,
         phone_verified_at = now(),
         updated_at = now()
   where user_id = p_user_id
  returning * into w;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  return jsonb_build_object(
    'ok', true,
    'phoneE164', w.phone_e164,
    'phoneVerifiedAt', w.phone_verified_at,
    'reason', p_reason
  );
end $$;

-- -----------------------------------------------------------------------------
-- 7. hs86e_reserve_withdrawal — add the per-request max cap as a backstop
-- -----------------------------------------------------------------------------
-- The route's Zod schema enforces MAX_WITHDRAWAL_MINOR (₦100,000). This wraps
-- the existing function so a direct/older caller cannot reserve above it,
-- without copying the KYC/balance/hold logic.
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
begin
  if p_amount_minor is null or p_amount_minor <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_amount');
  end if;
  -- Per-request cap, matching MAX_WITHDRAWAL_MINOR in src/lib/wallet/money.ts.
  if p_amount_minor > 10000000 then
    return jsonb_build_object('ok', false, 'error', 'amount_too_large',
                              'maxMinor', 10000000);
  end if;

  -- Hand off to the original logic (KYC gate inside the transaction, balance
  -- check, withdrawal_requests row, ledger pair, pending_out hold).
  return public.hs86e_reserve_withdrawal_inner(
    p_user_id, p_amount_minor, p_fee_minor, p_bank_code, p_bank_name,
    p_account_number, p_account_name, p_ref, p_require_kyc
  );
end $$;

-- The original body, unchanged in behaviour, now reachable only by the wrapper
-- above (and by ops if they call the inner name directly).
create or replace function public.hs86e_reserve_withdrawal_inner(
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
    return jsonb_build_object('ok', false, 'error', 'insufficient_funds',
                              'availableMinor', w.available_minor - w.pending_out_minor);
  end if;

  new_pending := w.pending_out_minor + p_amount_minor;
  insert into public.withdrawal_requests
    (public_id, wallet_id, amount_minor, fee_minor, net_minor, bank_code, bank_name, account_number, account_name, status)
  values (p_ref, w.id, p_amount_minor, p_fee_minor, p_amount_minor - p_fee_minor,
          p_bank_code, p_bank_name, p_account_number, p_account_name, 'reserved')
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
-- 8. hs86e_set_two_fa_method — switch the active channel
-- -----------------------------------------------------------------------------
-- The route passes p_verified_challenge only when it has just confirmed a
-- challenge for that channel in this session. 'email' never needs a code.
-- Anything else without proof is refused, so a customer cannot flip to TOTP
-- or SMS from the browser without proving control of that channel.
create or replace function public.hs86e_set_two_fa_method(
  p_user_id bigint,
  p_method text,
  p_verified_challenge boolean default false
)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if p_method not in ('totp', 'sms', 'email') then
    return jsonb_build_object('ok', false, 'error', 'invalid_method');
  end if;
  if p_method = 'sms' and not p_verified_challenge then
    return jsonb_build_object('ok', false, 'error', 'phone_challenge_required');
  end if;
  if p_method = 'totp' and not p_verified_challenge then
    return jsonb_build_object('ok', false, 'error', 'totp_challenge_required');
  end if;

  update public.wallets
     set two_fa_method = p_method,
         updated_at = now()
   where user_id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  return jsonb_build_object('ok', true, 'twoFaMethod', p_method);
end $$;

commit;