-- =============================================================================
-- HS86E — Dojah automated NIN/BVN verification: attempt counters
-- =============================================================================
-- WHY
--   /api/account/kyc/submit can call Dojah. A paid API must not be spammable
--   and a customer must not be able to loop automated checks. This migration
--   adds a durable per-user attempt counter and a per-user attempt cap.
--
-- WHAT IT ADDS
--   * public.dojah_attempts: one row per automated check attempt.
--   * public.hs86e_dojah_attempt_allowed: returns ok when the user is under
--     the cap (default 3 automated attempts), and records nothing yet (the
--     route records AFTER the provider call).
--   * public.hs86e_dojah_record_attempt: appends a row after the call, with
--     the outcome and a masked reference. The raw NIN/BVN is never stored.
--
-- IDEMPOTENCY
--   create table if not exists + create or replace. Re-running is a no-op.
--
-- SECURITY
--   RLS enabled with NO anon/authenticated policies. Access is service role +
--   SECURITY DEFINER RPCs. p_user_id comes from the server session, never the
--   request body.
-- =============================================================================

begin;

create table if not exists public.dojah_attempts (
  id bigserial primary key,
  user_id bigint not null,
  id_type text not null check (id_type in ('nin', 'bvn')),
  outcome text not null check (outcome in ('verified', 'mismatch', 'provider_error', 'rate_limited')),
  provider_ref text, -- masked provider reference, if any
  created_at timestamptz not null default now()
);

create index if not exists dojah_attempts_user_idx
  on public.dojah_attempts (user_id, created_at desc);

alter table public.dojah_attempts enable row level security;
drop policy if exists "anon_no_access_dojah_attempts" on public.dojah_attempts;
drop policy if exists "authenticated_no_access_dojah_attempts" on public.dojah_attempts;

-- Default cap: 3 automated Dojah attempts per user. Ops can raise this with an
-- UPDATE; the app reads no cap from the environment.
create or replace function public.hs86e_dojah_attempt_allowed(p_user_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  attempts int;
  cap int;
begin
  if p_user_id is null or p_user_id <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_user');
  end if;

  select count(*) into attempts
    from public.dojah_attempts
   where user_id = p_user_id
     and created_at > now() - interval '24 hours';

  cap := 3;
  if attempts >= cap then
    return jsonb_build_object(
      'ok', false,
      'error', 'dojah_attempt_limit',
      'retryAfter', 3600,
      'attempts', attempts,
      'cap', cap
    );
  end if;

  return jsonb_build_object('ok', true, 'attempts', attempts, 'cap', cap);
end $$;

-- Record after the provider call. Never stores the raw number.
create or replace function public.hs86e_dojah_record_attempt(
  p_user_id bigint,
  p_id_type text,
  p_outcome text,
  p_provider_ref text default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if p_user_id is null or p_user_id <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_user');
  end if;
  if p_id_type not in ('nin', 'bvn') then
    return jsonb_build_object('ok', false, 'error', 'invalid_id_type');
  end if;
  if p_outcome not in ('verified', 'mismatch', 'provider_error', 'rate_limited') then
    return jsonb_build_object('ok', false, 'error', 'invalid_outcome');
  end if;

  insert into public.dojah_attempts (user_id, id_type, outcome, provider_ref)
  values (p_user_id, p_id_type, p_outcome, nullif(btrim(coalesce(p_provider_ref, '')), ''));
  return jsonb_build_object('ok', true);
end $$;

commit;