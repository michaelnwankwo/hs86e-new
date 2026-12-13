-- =============================================================================
-- HS86E — fix 2FA code verification on Supabase.
--
-- WHY: `hs86e_verify_two_fa_code` hashed the submitted code with
-- `digest(p_code, 'sha256')` while running with `set search_path = public`.
-- On Supabase pgcrypto lives in the `extensions` schema, so `digest` was not
-- on the search path. Every call raised "function digest(text, unknown) does
-- not exist", the route returned a 500, and the customer saw
-- "Could not confirm the code. Try again." with a code that was correct.
--
-- FIX: the app now sends the SHA-256 hash it already computes in Node
-- (src/lib/wallet/otp.ts). The database no longer needs pgcrypto. The compare
-- stays byte-wise over the whole hash, and expiry, attempt caps and single use
-- are unchanged.
--
-- Also adds:
--   * purpose = 'totp' on authenticator-app challenges (no code is emailed).
--   * hs86e_two_fa_challenge_info  — read the channel/purpose server-side.
--   * hs86e_consume_two_fa_totp    — consume a TOTP challenge after the app
--                                    verified the RFC 6238 code.
--
-- Idempotent: safe to run twice.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. Create challenge — same signature, stamps the purpose for TOTP.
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
  purpose_value text;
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

  purpose_value := case when p_channel = 'totp' then 'totp' else 'code' end;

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

  -- 60-second resend cooldown for sent codes. TOTP sends nothing, so it is
  -- exempt: the code lives in the customer's app and cannot be sprayed.
  if p_channel <> 'totp' then
    select max(created_at) into recent_send
      from public.two_fa_challenges
     where user_id = p_user_id
       and action = p_action
       and channel = p_channel
       and consumed_at is null;
    if recent_send is not null and recent_send > now_ts - interval '60 seconds' then
      return jsonb_build_object('ok', false, 'error', 'resend_cooldown');
    end if;
  end if;

  if p_channel <> 'totp' then
    insert into public.two_fa_rate_limits(user_id, action, channel, ip)
    values (p_user_id, p_action, p_channel, p_ip);
  end if;

  -- Supersede any previous unconsumed challenge for this (user, action).
  update public.two_fa_challenges
     set consumed_at = now_ts
   where user_id = p_user_id
     and action = p_action
     and consumed_at is null;

  insert into public.two_fa_challenges
    (user_id, channel, action, amount_minor, purpose, ip, expires_at)
  values (p_user_id, p_channel, p_action, p_amount_minor, purpose_value, p_ip, now_ts + interval '5 minutes')
  returning * into challenge;

  return jsonb_build_object(
    'ok', true,
    'challengeId', challenge.id,
    'channel', challenge.channel,
    'purpose', challenge.purpose,
    'expiresAt', challenge.expires_at,
    'maxAttempts', challenge.max_attempts
  );
end $$;

-- -----------------------------------------------------------------------------
-- 2. Verify a code. The parameter is now a hex SHA-256 hash from the app.
--    Signature types (uuid, text) are unchanged, but the name changes, and
--    Postgres cannot rename an input parameter with CREATE OR REPLACE, so the
--    old function is dropped first.
-- -----------------------------------------------------------------------------
drop function if exists public.hs86e_verify_two_fa_code(uuid, text);

create function public.hs86e_verify_two_fa_code(
  p_challenge_id uuid,
  p_code_hash text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  c public.two_fa_challenges%rowtype;
  submitted text;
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
  if c.channel = 'totp' then
    -- Authenticator challenges carry no stored code. Use the TOTP RPC.
    return jsonb_build_object('ok', false, 'error', 'wrong_challenge');
  end if;

  submitted := lower(trim(coalesce(p_code_hash, '')));

  -- Byte-wise comparison over the whole 64-char hash. A wrong length, an
  -- empty value, or any differing byte fails; no early exit.
  if length(submitted) <> 64
     or not coalesce((
       select bool_and(
         (get_byte(decode(submitted, 'hex'), i)) = (get_byte(decode(c.code_hash, 'hex'), i))
       )
       from generate_series(0, 31) as g(i)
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

  -- Single use: consume and clear the hash.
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

grant execute on function public.hs86e_verify_two_fa_code(uuid, text) to service_role;

-- -----------------------------------------------------------------------------
-- 3. Challenge info — lets the route read the channel without trusting the
--    browser. Returns no secret material.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_two_fa_challenge_info(p_challenge_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare c public.two_fa_challenges%rowtype;
begin
  select * into c from public.two_fa_challenges where id = p_challenge_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'challenge_not_found');
  end if;
  return jsonb_build_object(
    'ok', true,
    'action', c.action,
    'channel', c.channel,
    'purpose', c.purpose,
    'amountMinor', c.amount_minor,
    'expiresAt', c.expires_at,
    'consumed', c.consumed_at is not null
  );
end $$;

-- -----------------------------------------------------------------------------
-- 4. Consume a TOTP challenge. The route verifies the RFC 6238 code against
--    the decrypted seed and passes the result here; this function owns expiry,
--    the attempt cap and single use, so two parallel requests cannot both win.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_consume_two_fa_totp(
  p_challenge_id uuid,
  p_matched boolean
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare c public.two_fa_challenges%rowtype;
begin
  select * into c from public.two_fa_challenges where id = p_challenge_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'challenge_not_found');
  end if;
  if c.channel <> 'totp' then
    return jsonb_build_object('ok', false, 'error', 'wrong_challenge');
  end if;
  if c.consumed_at is not null then
    return jsonb_build_object('ok', false, 'error', 'challenge_consumed');
  end if;
  if c.expires_at < now() then
    return jsonb_build_object('ok', false, 'error', 'challenge_expired');
  end if;

  if not coalesce(p_matched, false) then
    update public.two_fa_challenges
       set attempts = attempts + 1,
           last_error = 'totp_mismatch'
     where id = c.id;
    if c.attempts + 1 >= c.max_attempts then
      update public.two_fa_challenges set consumed_at = now() where id = c.id;
      return jsonb_build_object('ok', false, 'error', 'too_many_attempts');
    end if;
    return jsonb_build_object('ok', false, 'error', 'invalid_code');
  end if;

  update public.two_fa_challenges
     set consumed_at = now()
   where id = c.id;

  return jsonb_build_object(
    'ok', true,
    'action', c.action,
    'amountMinor', c.amount_minor,
    'channel', c.channel
  );
end $$;

commit;
