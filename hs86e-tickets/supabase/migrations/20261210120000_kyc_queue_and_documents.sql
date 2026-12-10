-- =============================================================================
-- HS86E — KYC review queue + private document storage
--
-- WHY THIS MIGRATION EXISTS
--   The customer KYC intake (20261209140000_kyc_customer_submit.sql) writes
--   rows into public.kyc_submissions, but NOTHING in the app ever read that
--   table and hs86e_mark_kyc_rejected had no caller at all. A customer who
--   submitted KYC moved to kyc_status = 'pending' ("Under review") and stayed
--   there forever: there was no ops surface to approve or reject, and the
--   rejected branch kept no reason, so the customer could not be told why.
--
--   This migration closes that loop. It adds:
--     * evidence columns on kyc_submissions (masked ID reference + a private
--       storage object path — never a raw national ID number),
--     * wallets.kyc_rejection_reason so a rejection has a human-readable cause,
--     * the private `kyc-documents` Storage bucket (public = false),
--     * hs86e_kyc_pending_queue — the admin read side,
--     * hs86e_kyc_decide — the admin write side, which updates the submission
--       row AND the wallet in ONE transaction (the old design could not),
--     * an extended hs86e_submit_kyc that enforces "minimum evidence" so an
--       empty submission can never reach 'pending' again.
--
-- WHAT IS DELIBERATELY NOT STORED
--   The raw 11-digit NIN/BVN never reaches the database. The customer route
--   passes a masked reference such as 'NIN-*******6789' (see
--   src/lib/wallet/dojah.ts → maskedReference). Documents live in a private
--   bucket and are only reachable through short-lived signed URLs minted by
--   the service role.
--
-- IDEMPOTENCY
--   create table/index if not exists, add column if not exists, create or
--   replace function, and the bucket insert uses on conflict do update. Re-
--   running this file is a no-op apart from refreshing function bodies.
--
-- SECURITY
--   RLS stays enabled with NO anon/authenticated policies — exactly like every
--   other wallet table. All reads/writes go through the service role plus
--   SECURITY DEFINER functions. Every p_user_id comes from the server session,
--   never from a request body.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. Evidence columns on the intake log.
--
--    id_type / id_reference: which document and the MASKED reference only.
--    document_path / _mime / _bytes: private storage object metadata. The path
--    is always '<user_id>/<uuid>.<ext>' and hs86e_submit_kyc rejects any path
--    that does not start with the caller's own user id, so a crafted request
--    cannot attach somebody else's object to its own submission.
-- -----------------------------------------------------------------------------
alter table public.kyc_submissions add column if not exists id_type text;
alter table public.kyc_submissions add column if not exists id_reference text;
alter table public.kyc_submissions add column if not exists document_path text;
alter table public.kyc_submissions add column if not exists document_mime text;
alter table public.kyc_submissions add column if not exists document_bytes bigint;

-- Rein in id_type to the two values the product actually supports.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'kyc_submissions_id_type_check'
  ) then
    alter table public.kyc_submissions
      add constraint kyc_submissions_id_type_check
      check (id_type is null or id_type in ('nin', 'bvn'));
  end if;
end $$;

-- Fast "what is waiting for a human" scan; the queue orders by created_at asc.
create index if not exists kyc_submissions_open_idx
  on public.kyc_submissions (created_at asc)
  where status in ('submitted', 'in_review');

-- -----------------------------------------------------------------------------
-- 2. Rejection reason on the wallet.
--
--    hs86e_mark_kyc_rejected already accepted p_reason and threw it away. The
--    customer UI can now say WHY, instead of "contact support" with no cause.
-- -----------------------------------------------------------------------------
alter table public.wallets add column if not exists kyc_rejection_reason text;

-- -----------------------------------------------------------------------------
-- 3. Private Storage bucket for ID slips.
--
--    public = false is the whole point. The existing 'event-media' bucket is
--    public because event flyers are marketing assets; a NIN/BVN slip is
--    regulated personal data and must never sit behind a guessable public URL.
--    Access is service-role only, and admins see a 5-minute signed URL.
--
--    file_size_limit and allowed_mime_types are enforced by Storage itself in
--    addition to the route's checks — belt and braces, because the route is
--    the only writer today but should not be the only guard.
--
--    4 MiB: Netlify's synchronous function payload ceiling is 6 MB and binary
--    bodies are base64-encoded (+33%), which puts the real limit near 4.5 MB.
--    A 5 MB app-level limit would pass locally and fail in production.
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'kyc-documents',
  'kyc-documents',
  false,
  4194304,
  array['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
)
on conflict (id) do update
  set public = false,
      file_size_limit = 4194304,
      allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

-- No storage.objects policies are created on purpose. RLS is enabled on that
-- table by Supabase, and with no policy the anon/authenticated roles get
-- nothing; the service role bypasses RLS. This is the same model the wallet
-- tables use, and it means a leaked client key still cannot read a slip.

-- -----------------------------------------------------------------------------
-- 4. hs86e_submit_kyc — extended with evidence + minimum-evidence enforcement.
--
--    The old 4-argument version is dropped so PostgREST cannot pick the wrong
--    overload. The new parameters all have defaults, so named-argument calls
--    that omit them still resolve.
--
--    Hard rules enforced here (not just in the route, so a future caller
--    cannot regress them):
--      * no evidence at all              -> 'no_evidence', nothing written
--      * id_type given without reference -> 'invalid_evidence'
--      * reference without a valid type  -> 'invalid_evidence'
--      * document_path outside the caller's own prefix -> 'invalid_document_path'
--      * 'other' is no longer accepted as a document type
-- -----------------------------------------------------------------------------
drop function if exists public.hs86e_submit_kyc(bigint, text, text, text);

create or replace function public.hs86e_submit_kyc(
  p_user_id bigint,
  p_document_type text,
  p_document_reference text default null,
  p_note text default null,
  p_id_type text default null,
  p_id_reference text default null,
  p_document_path text default null,
  p_document_mime text default null,
  p_document_bytes bigint default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  w public.wallets%rowtype;
  sub public.kyc_submissions%rowtype;
  normalized_ref text;
  normalized_type text;
  normalized_note text;
  normalized_id_type text;
  normalized_id_ref text;
  normalized_path text;
  normalized_mime text;
  normalized_bytes bigint;
  has_number boolean;
  has_document boolean;
begin
  if p_user_id is null or p_user_id <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_user');
  end if;

  normalized_type := coalesce(nullif(btrim(p_document_type), ''), 'other');
  normalized_ref := nullif(btrim(coalesce(p_document_reference, '')), '');
  normalized_note := nullif(btrim(coalesce(p_note, '')), '');
  normalized_id_type := nullif(btrim(coalesce(p_id_type, '')), '');
  normalized_id_ref := nullif(btrim(coalesce(p_id_reference, '')), '');
  normalized_path := nullif(btrim(coalesce(p_document_path, '')), '');
  normalized_mime := nullif(btrim(coalesce(p_document_mime, '')), '');
  normalized_bytes := p_document_bytes;

  -- A document type of 'other' used to be the only thing the app ever sent,
  -- which is how an empty submission reached 'pending'. Refuse it now.
  if normalized_type = 'other' then
    return jsonb_build_object('ok', false, 'error', 'unsupported_document_type');
  end if;

  has_number := normalized_id_type is not null or normalized_id_ref is not null;
  has_document := normalized_path is not null;

  -- Minimum evidence: a masked ID reference, a document, or both. Never
  -- neither — this is the accidental-click fix at the data layer.
  if not has_number and not has_document then
    return jsonb_build_object('ok', false, 'error', 'no_evidence');
  end if;

  if has_number then
    if normalized_id_type is null or normalized_id_type not in ('nin', 'bvn') then
      return jsonb_build_object('ok', false, 'error', 'invalid_evidence');
    end if;
    -- The routed value is already masked ('NIN-*******6789'). Guard against a
    -- caller that tries to persist a raw 11-digit number instead.
    if normalized_id_ref is null or normalized_id_ref ~ '^[0-9]{11}$' then
      return jsonb_build_object('ok', false, 'error', 'unmasked_reference');
    end if;
    if length(normalized_id_ref) > 32 then
      return jsonb_build_object('ok', false, 'error', 'invalid_evidence');
    end if;
  end if;

  if has_document then
    -- Object paths are always minted as '<user_id>/<uuid>.<ext>'. Anything
    -- else is either a bug or an attempt to attach another user's slip.
    if normalized_path not like (p_user_id::text || '/%') then
      return jsonb_build_object('ok', false, 'error', 'invalid_document_path');
    end if;
    if normalized_mime is not null and normalized_mime not in
       ('image/jpeg', 'image/png', 'image/webp', 'application/pdf') then
      return jsonb_build_object('ok', false, 'error', 'invalid_document_mime');
    end if;
    if normalized_bytes is not null and (normalized_bytes <= 0 or normalized_bytes > 4194304) then
      return jsonb_build_object('ok', false, 'error', 'invalid_document_size');
    end if;
  end if;

  select * into w from public.wallets where user_id = p_user_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  if w.kyc_status = 'verified' then
    return jsonb_build_object('ok', true, 'already_verified', true, 'kycStatus', 'verified');
  end if;

  if w.kyc_status = 'pending' then
    -- Already under review: append an intake row (the customer may be adding a
    -- corrected document) without resetting the active review.
    insert into public.kyc_submissions
      (user_id, document_type, document_reference, note, status,
       id_type, id_reference, document_path, document_mime, document_bytes)
    values
      (p_user_id, left(normalized_type, 64), left(normalized_ref, 200), left(normalized_note, 2000), 'in_review',
       normalized_id_type, normalized_id_ref, normalized_path, normalized_mime, normalized_bytes)
    returning * into sub;
    return jsonb_build_object(
      'ok', true,
      'submissionId', sub.id,
      'kycStatus', 'pending',
      'appended_to_existing', true
    );
  end if;

  -- unverified or rejected: a fresh review request.
  insert into public.kyc_submissions
    (user_id, document_type, document_reference, note, status,
     id_type, id_reference, document_path, document_mime, document_bytes)
  values
    (p_user_id, left(normalized_type, 64), left(normalized_ref, 200), left(normalized_note, 2000), 'submitted',
     normalized_id_type, normalized_id_ref, normalized_path, normalized_mime, normalized_bytes)
  returning * into sub;

  -- A fresh submission clears the stale rejection state. The old code left
  -- kyc_rejected_at set forever, so a resubmitting customer looked rejected.
  update public.wallets
     set kyc_status = 'pending',
         kyc_rejected_at = null,
         kyc_rejection_reason = null,
         updated_at = now()
   where user_id = p_user_id;

  return jsonb_build_object(
    'ok', true,
    'submissionId', sub.id,
    'kycStatus', 'pending'
  );
end $$;

-- -----------------------------------------------------------------------------
-- 5. hs86e_kyc_pending_queue — the admin READ side.
--
--    Returns the OPEN review queue (submissions still awaiting a decision),
--    oldest first so nothing starves, joined to the wallet so the reviewer can
--    see the customer's current status and their masked reference. One row per
--    submission rather than per customer on purpose: a customer can attach
--    several pieces of evidence, and ops needs the history.
--
--    The caller (admin route) layers the signed document URL on top — this
--    function returns only the object path, never a URL.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_kyc_pending_queue(
  p_limit integer default 50,
  p_offset integer default 0
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  capped_limit integer;
  rows jsonb;
begin
  capped_limit := least(greatest(coalesce(p_limit, 50), 1), 200);

  select coalesce(jsonb_agg(row_json order by created_at asc), '[]'::jsonb)
    into rows
    from (
      select
        jsonb_build_object(
          'submissionId', s.id,
          'userId', s.user_id,
          'documentType', s.document_type,
          'idType', s.id_type,
          'idReference', s.id_reference,
          'documentPath', s.document_path,
          'documentMime', s.document_mime,
          'documentBytes', s.document_bytes,
          'hasDocument', s.document_path is not null,
          'note', s.note,
          'submissionStatus', s.status,
          'submittedAt', s.created_at,
          'walletKycStatus', w.kyc_status,
          'kycVerifiedAt', w.kyc_verified_at,
          'kycMethod', w.kyc_method
        ) as row_json,
        s.created_at
        from public.kyc_submissions s
        join public.wallets w on w.user_id = s.user_id
       where s.status in ('submitted', 'in_review')
       order by s.created_at asc
       limit capped_limit offset greatest(coalesce(p_offset, 0), 0)
    ) q;

  return jsonb_build_object('ok', true, 'rows', rows);
end $$;

-- -----------------------------------------------------------------------------
-- 6. hs86e_kyc_decide — the admin WRITE side.
--
--    Approve or reject one submission, updating the submission row and the
--    wallet in the SAME transaction. This is the atomicity the previous design
--    lacked: kyc_submissions.status was never written back by anything, so a
--    decided review stayed in the queue forever.
--
--    Approve  -> wallets.kyc_status='verified', kyc_method='manual'
--                (a valid hs86e_mark_kyc_verified method), and every other open
--                submission for the customer is closed as 'approved' — they are
--                evidence for the same decision.
--    Reject   -> wallets.kyc_status='rejected' + kyc_rejection_reason, and open
--                siblings are closed as 'rejected' too.
--
--    p_reviewed_by is recorded verbatim. With today's single shared admin PIN
--    the route honestly passes 'admin-pin'; if named admin credentials ever
--    land, only the route changes.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_kyc_decide(
  p_submission_id uuid,
  p_action text,
  p_reason text default null,
  p_reviewed_by text default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  sub public.kyc_submissions%rowtype;
  reviewer text;
  reason text;
begin
  if p_submission_id is null then
    return jsonb_build_object('ok', false, 'error', 'invalid_submission');
  end if;
  if p_action is null or p_action not in ('approve', 'reject') then
    return jsonb_build_object('ok', false, 'error', 'invalid_action');
  end if;

  reviewer := nullif(btrim(coalesce(p_reviewed_by, '')), '');
  reason := left(nullif(btrim(coalesce(p_reason, '')), ''), 500);

  if p_action = 'reject' and reason is null then
    return jsonb_build_object('ok', false, 'error', 'reason_required');
  end if;

  -- Lock the row so two admins cannot decide the same submission concurrently.
  select * into sub from public.kyc_submissions where id = p_submission_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'submission_not_found');
  end if;
  if sub.status in ('approved', 'rejected') then
    return jsonb_build_object('ok', false, 'error', 'already_decided', 'status', sub.status);
  end if;

  if p_action = 'approve' then
    update public.kyc_submissions
       set status = 'approved',
           reviewed_at = now(),
           reviewed_by = reviewer,
           updated_at = now()
     where id = sub.id;

    -- Close the customer's other open evidence rows — same decision.
    update public.kyc_submissions
       set status = 'approved',
           reviewed_at = now(),
           reviewed_by = reviewer,
           updated_at = now()
     where user_id = sub.user_id
       and id <> sub.id
       and status in ('submitted', 'in_review');

    update public.wallets
       set kyc_status = 'verified',
           kyc_verified_at = now(),
           kyc_method = 'manual',
           kyc_rejected_at = null,
           kyc_rejection_reason = null,
           updated_at = now()
     where user_id = sub.user_id;
    if not found then
      return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
    end if;

    return jsonb_build_object(
      'ok', true,
      'kycStatus', 'verified',
      'kycMethod', 'manual',
      'submissionId', sub.id,
      'userId', sub.user_id
    );
  end if;

  update public.kyc_submissions
     set status = 'rejected',
         reviewed_at = now(),
         reviewed_by = reviewer,
         updated_at = now()
   where id = sub.id;

  update public.kyc_submissions
     set status = 'rejected',
         reviewed_at = now(),
         reviewed_by = reviewer,
         updated_at = now()
   where user_id = sub.user_id
     and id <> sub.id
     and status in ('submitted', 'in_review');

  update public.wallets
     set kyc_status = 'rejected',
         kyc_rejected_at = now(),
         kyc_rejection_reason = reason,
         updated_at = now()
   where user_id = sub.user_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  return jsonb_build_object(
    'ok', true,
    'kycStatus', 'rejected',
    'submissionId', sub.id,
    'userId', sub.user_id,
    'reason', reason
  );
end $$;

-- -----------------------------------------------------------------------------
-- 7. Body of the "pending" state, for the customer-facing GET.
--
--    The customer is told what is outstanding without exposing review internals:
--    whether a document is attached, and the masked reference that is on file.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_kyc_latest_submission(p_user_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  sub public.kyc_submissions%rowtype;
begin
  if p_user_id is null or p_user_id <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_user');
  end if;

  select * into sub
    from public.kyc_submissions
   where user_id = p_user_id
   order by created_at desc
   limit 1;

  if not found then
    return jsonb_build_object('ok', true, 'submission', null);
  end if;

  return jsonb_build_object('ok', true, 'submission', jsonb_build_object(
    'id', sub.id,
    'documentType', sub.document_type,
    'idType', sub.id_type,
    'idReference', sub.id_reference,
    'hasDocument', sub.document_path is not null,
    'status', sub.status,
    'submittedAt', sub.created_at,
    'reviewedAt', sub.reviewed_at
  ));
end $$;

-- -----------------------------------------------------------------------------
-- 8. Expose the rejection reason through the existing status RPC.
--
--    hs86e_kyc_status is replaced with a superset of its own return shape: the
--    same keys plus kycRejectionReason and kycRejectedAt. Existing callers keep
--    working because nothing they read was removed or renamed.
-- -----------------------------------------------------------------------------
create or replace function public.hs86e_kyc_status(p_user_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w public.wallets%rowtype;
begin
  select * into w from public.wallets where user_id = p_user_id;
  if not found then
    return jsonb_build_object(
      'ok', true, 'kycStatus', 'unverified', 'needsPhone', false, 'twoFaMethod', null,
      'kycRejectedAt', null, 'kycRejectionReason', null
    );
  end if;
  return jsonb_build_object(
    'ok', true,
    'kycStatus', w.kyc_status,
    'kycVerifiedAt', w.kyc_verified_at,
    'kycRejectedAt', w.kyc_rejected_at,
    'kycRejectionReason', w.kyc_rejection_reason,
    'kycMethod', w.kyc_method,
    'phoneE164', w.phone_e164,
    'phoneVerifiedAt', w.phone_verified_at,
    'twoFaMethod', w.two_fa_method,
    'require2faOnDeposits', w.require_2fa_on_deposits,
    'hasTotpSecret', w.totp_secret_enc is not null
  );
end $$;

commit;
