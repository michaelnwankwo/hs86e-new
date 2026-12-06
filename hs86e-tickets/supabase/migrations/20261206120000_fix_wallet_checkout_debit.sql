-- HOTFIX: hs86e_debit_wallet_for_order always raised on first call.
--
-- The 20261204200000_wallet_checkout.sql version inserted into
-- (wallet_id, … , description) on public.ledger_entries. That table has no
-- wallet_id and no description column, and requires public_id, journal_id,
-- user_id and account (NOT NULL, no defaults). Every wallet checkout therefore
-- failed inside the RPC, /api/checkout rethrew it, and customers saw the
-- generic "Checkout is temporarily unavailable. Please try again shortly."
-- banner after the USD → NGN switch.
--
-- This replaces the function with a correct, double-entry, idempotent debit:
--   debit  customer-liability  (the customer's wallet liability)
--   credit revenue             (ticket income)
-- Apply with: npx supabase db push   (or paste into the Supabase SQL editor)
-- and confirm `select proname from pg_proc where proname = 'hs86e_debit_wallet_for_order';`

create or replace function public.hs86e_debit_wallet_for_order(
  p_user_id bigint,
  p_amount_minor bigint,
  p_order_ref text,
  p_description text default 'Ticket purchase'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_wallet public.wallets%rowtype;
  v_existing public.ledger_entries%rowtype;
  v_journal uuid := gen_random_uuid();
  v_new_balance bigint;
  v_available bigint;
begin
  if p_amount_minor is null or p_amount_minor <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_amount');
  end if;
  if p_order_ref is null or length(btrim(p_order_ref)) = 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_order_ref');
  end if;

  -- Serialize per wallet so two concurrent checkouts cannot overdraw.
  select * into v_wallet
    from public.wallets
   where user_id = p_user_id
     for update;

  if not found then
    insert into public.wallets(user_id) values (p_user_id)
    on conflict (user_id) do nothing;

    select * into v_wallet
      from public.wallets
     where user_id = p_user_id
       for update;
  end if;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  if v_wallet.status <> 'active' then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_active', 'status', v_wallet.status);
  end if;

  -- Idempotency: an order ref can only be debited once.
  select * into v_existing
    from public.ledger_entries
   where ref = p_order_ref
     and account = 'customer-liability'
     and kind = 'ticket_purchase'
   limit 1;

  if found then
    return jsonb_build_object(
      'ok', true,
      'duplicate', true,
      'availableMinor', greatest(v_wallet.available_minor - v_wallet.pending_out_minor, 0)
    );
  end if;

  v_available := v_wallet.available_minor - v_wallet.pending_out_minor;
  if v_available < p_amount_minor then
    return jsonb_build_object(
      'ok', false,
      'error', 'insufficient_balance',
      'availableMinor', greatest(v_available, 0)
    );
  end if;

  v_new_balance := v_wallet.available_minor - p_amount_minor;

  update public.wallets
     set available_minor = v_new_balance,
         updated_at = now()
   where id = v_wallet.id;

  insert into public.ledger_entries (
    public_id,
    journal_id,
    user_id,
    account,
    direction,
    kind,
    amount_minor,
    balance_after_minor,
    status,
    ref,
    note
  ) values
    (
      'WLT-' || upper(replace(gen_random_uuid()::text, '-', '')),
      v_journal,
      v_wallet.user_id,
      'customer-liability',
      'debit',
      'ticket_purchase',
      p_amount_minor,
      v_new_balance,
      'completed',
      p_order_ref,
      coalesce(p_description, 'Ticket purchase')
    ),
    (
      'WLT-' || upper(replace(gen_random_uuid()::text, '-', '')),
      v_journal,
      v_wallet.user_id,
      'revenue',
      'credit',
      'ticket_purchase',
      p_amount_minor,
      null,
      'completed',
      p_order_ref,
      coalesce(p_description, 'Ticket purchase')
    );

  return jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'availableMinor', v_new_balance
  );
end;
$$;

comment on function public.hs86e_debit_wallet_for_order(bigint, bigint, text, text)
  is 'Atomic idempotent wallet debit for ticket checkout (double-entry: customer-liability debit / revenue credit).';
