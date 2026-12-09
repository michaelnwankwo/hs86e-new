-- =============================================================================
-- HS86E — customer-facing KYC *submission* entry point
--
-- WHY THIS MIGRATION EXISTS
--   The KYC gate (hs86e_reserve_withdrawal) refuses to reserve funds unless
--   wallets.kyc_status = 'verified', but nothing let a *customer* start the
--   process. The only path that set 'verified' was hs86e_mark_kyc_verified,
--   whose own comment says it is "called only by an admin/ops path ... never
--   by the customer". So a real customer had no way in: the withdraw UI told
--   them to "complete your account page's ID verification" and that page had
--   no such action.
--
-- WHAT THIS ADDS (and deliberately does NOT add)
--   * public.kyc_submissions: an append-only record of a customer submitting
--     KYC evidence. It is the intake log for ops/review.
--   * hs86e_submit_kyc: SECURITY DEFINER RPC the customer can call. It records
--     the submission and can ONLY move kyc_status to 'pending'. It never
--     reaches 'verified' and never validates/accepts an ID by itself — there
--     is no KYC provider wired in, so a self-service "verified" would be a
--     security hole. 'verified' still requires the ops RPC
--     (hs86e_mark_kyc_verified) or a real provider callback.
--
-- INTAKE SEMANTICS
--   Each submit call appends one intake row (a submission is an event, not a
--   mutable record) and moves KYC to 'pending'. Re-submitting while already
--   'pending' appends an 'in_review' row with a pointer to the new evidence
--   rather than resetting an active review. There is no auto-dedup: ops can
--   see the full history and decide what counts. The route itself does not
--   auto-retry; the client disables the button while in flight.
--
-- SECURITY
--   RLS is enabled with NO policies for anon/authenticated, exactly like every
--   other wallet table. All access is via the service role + SECURITY DEFINER
--   RPC. The RPC trusts only the user_id the server derives from the session —
--   there is no user-supplied identity parameter.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. Intake table
-- -----------------------------------------------------------------------------
create table if not exists public.kyc_submissions (
  id uuid primary key default gen_random_uuid(),
  user_id bigint not null,
  -- Which document the customer is offering. Free-form but constrained so
  -- ops/review has something predictable; the app maps UI values to these.
  document_type text not null default 'other',
  -- Customer-supplied reference for the document (e.g. last 4 of a national
  -- ID, or an ops-provided token). Never stores the document itself or a full
  -- national ID number.
  document_reference text,
  -- Free-text note from the customer. Bounded length on the client and below.
  note text,
  status text not null default 'submitted'
    check (status in ('submitted', 'in_review', 'approved', 'rejected')),
  reviewed_at timestamptz,
  reviewed_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists kyc_submissions_user_created_idx
  on public.kyc_submissions (user_id, created_at desc);

create index if not exists kyc_submissions_status_idx
  on public.kyc_submissions (status, created_at desc);

-- RLS on, no policies: the service role bypasses it; client roles cannot read
-- or write this table directly.
alter table public.kyc_submissions enable row level security;

drop policy if exists "anon_no_access_kyc_submissions" on public.kyc_submissions;
drop policy if exists "authenticated_no_access_kyc_submissions" on public.kyc_submissions;

-- -----------------------------------------------------------------------------
-- 2. hs86e_submit_kyc — the customer entry point.
--
-- p_user_id is supplied by the server from the authenticated session, never
-- from the request body. This function:
--   * rejects when there is no wallet (nothing to submit for),
--   * appends a submission row,
--   * moves kyc_status 'unverified' -> 'pending' (or 'rejected' -> 'pending'
--     when a customer resubmits after a rejection).
--   * is a hard no-op for 'verified' customers (returns already_verified).
-- It can never set 'verified'.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_submit_kyc(
  p_user_id bigint,
  p_document_type text,
  p_document_reference text,
  p_note text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  w public.wallets%rowtype;
  sub public.kyc_submissions%rowtype;
  normalized_ref text;
  normalized_type text;
  normalized_note text;
begin
  if p_user_id is null or p_user_id <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_user');
  end if;

  normalized_type := coalesce(nullif(btrim(p_document_type), ''), 'other');
  normalized_ref := nullif(btrim(coalesce(p_document_reference, '')), '');
  normalized_note := nullif(btrim(coalesce(p_note, '')), '');

  select * into w from public.wallets where user_id = p_user_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  if w.kyc_status = 'verified' then
    return jsonb_build_object('ok', true, 'already_verified', true, 'kycStatus', 'verified');
  end if;

  if w.kyc_status = 'pending' then
    -- Already under review: append an intake note rather than resetting the
    -- review queue. Still useful if the customer is adding a corrected doc.
    insert into public.kyc_submissions
      (user_id, document_type, document_reference, note, status)
    values
      (p_user_id, left(normalized_type, 64), left(normalized_ref, 200), left(normalized_note, 2000), 'in_review')
    returning * into sub;
    return jsonb_build_object(
      'ok', true,
      'submissionId', sub.id,
      'kycStatus', 'pending',
      'appended_to_existing', true
    );
  end if;

  -- unverified or rejected: this is a fresh review request.
  insert into public.kyc_submissions
    (user_id, document_type, document_reference, note, status)
  values
    (p_user_id, left(normalized_type, 64), left(normalized_ref, 200), left(normalized_note, 2000), 'submitted')
  returning * into sub;

  update public.wallets
     set kyc_status = 'pending',
         updated_at = now()
   where user_id = p_user_id;

  return jsonb_build_object(
    'ok', true,
    'submissionId', sub.id,
    'kycStatus', 'pending'
  );
end $$;

commit;
