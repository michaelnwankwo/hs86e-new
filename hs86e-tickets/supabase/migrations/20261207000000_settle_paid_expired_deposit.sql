-- HS86E — a PAID deposit must always credit, even if the intent expired first.
-- Apply with: npx supabase db push   (or paste into the Supabase SQL editor)
--
-- WHY THIS EXISTS
-- ---------------
-- hs86e_settle_deposit (20261108100000_wallet.sql) refused to settle any intent
-- whose expires_at had passed:
--
--   if i.expires_at < now() then
--     update public.deposit_intents set status = 'expired' where id = i.id;
--     return jsonb_build_object('ok', false, 'error', 'intent_expired');
--
-- The Flutterwave webhook treated ok:false as HTTP 500, so this is a dead end:
--   * the customer's money was taken by Flutterwave and never credited;
--   * every retry (and every manual "Resend webhook") answered 500
--     "intent_expired" again — the deposit cannot settle by retrying, ever.
-- A 30-minute intent TTL is a checkout window, not evidence that no payment
-- arrived; a slow transfer, a delayed webhook or a manual resend all land here.
--
-- SAFETY
-- ------
-- The webhook re-verifies the transaction with Flutterwave first (status
-- successful, tx_ref matches THIS intent, amount and currency exact) and only
-- then calls this function, so no unpaid intent can be credited through this
-- path. Everything else is unchanged: the intent row is locked FOR UPDATE, the
-- ledger insert keeps unique(ref, account) as a second guard, and a replay
-- returns duplicate=true without moving money again.
--
-- Idempotent: safe to run more than once.

create or replace function public.hs86e_settle_deposit(p_intent_id uuid, p_gateway_ref text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  i public.deposit_intents%rowtype; w public.wallets%rowtype;
  jid uuid := gen_random_uuid(); new_available bigint; v_late boolean;
begin
  select * into i from public.deposit_intents where id = p_intent_id for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'intent_not_found'); end if;
  if i.status = 'completed' then
    return jsonb_build_object('ok', true, 'duplicate', true, 'ref', i.ref);
  end if;
  -- 'expired' settles too: the provider took the money, expiry only closed the
  -- checkout window. 'failed' / 'disputed' are still refused (a human decides).
  if i.status not in ('pending', 'expired') then
    return jsonb_build_object('ok', false, 'error', 'intent_not_pending', 'status', i.status);
  end if;
  v_late := (i.status = 'expired');

  select * into w from public.wallets where id = i.wallet_id for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'wallet_not_found'); end if;
  if w.status <> 'active' then
    return jsonb_build_object('ok', false, 'error', 'wallet_frozen', 'status', w.status);
  end if;

  new_available := w.available_minor + i.amount_minor;
  insert into public.ledger_entries
    (public_id, journal_id, user_id, account, direction, kind, amount_minor, balance_after_minor, status, ref, gateway_ref)
  values
    ('WLT-'||upper(replace(gen_random_uuid()::text,'-','')) , jid, w.user_id, 'customer-liability', 'credit', 'deposit', i.amount_minor, new_available, 'completed', i.ref, p_gateway_ref),
    ('WLT-'||upper(replace(gen_random_uuid()::text,'-','')) , jid, w.user_id, 'clearing', 'debit', 'deposit', i.amount_minor, null, 'completed', i.ref, p_gateway_ref);
  update public.wallets set available_minor = new_available, updated_at = now() where id = w.id;
  update public.deposit_intents set status = 'completed', gateway_ref = p_gateway_ref where id = i.id;
  return jsonb_build_object(
    'ok', true,
    'ref', i.ref,
    'availableMinor', new_available,
    'late', v_late
  );
end $$;

comment on function public.hs86e_settle_deposit(uuid, text) is
  'Settles a verified Flutterwave deposit exactly once. Also accepts an expired intent, because expiry closes the checkout window without refunding money the provider already took.';
