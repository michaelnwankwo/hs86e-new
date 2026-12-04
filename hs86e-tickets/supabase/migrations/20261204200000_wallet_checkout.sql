-- Atomic, idempotent wallet debit for ticket checkout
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
  v_new_balance bigint;
begin
  if p_amount_minor <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_amount');
  end if;

  -- Idempotency check: if this order_ref was already debited, return success
  select * into v_existing
    from public.ledger_entries
   where ref = p_order_ref
     and kind = 'ticket_purchase'
   limit 1;

  if found then
    select * into v_wallet from public.wallets where id = v_existing.wallet_id;
    return jsonb_build_object(
      'ok', true,
      'duplicate', true,
      'availableMinor', v_wallet.available_minor
    );
  end if;

  select * into v_wallet
    from public.wallets
   where user_id = p_user_id
     for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  if v_wallet.available_minor < p_amount_minor then
    return jsonb_build_object(
      'ok', false,
      'error', 'insufficient_balance',
      'availableMinor', v_wallet.available_minor
    );
  end if;

  v_new_balance := v_wallet.available_minor - p_amount_minor;

  update public.wallets
     set available_minor = v_new_balance,
         updated_at = now()
   where id = v_wallet.id;

  insert into public.ledger_entries (
    wallet_id,
    kind,
    direction,
    amount_minor,
    balance_after_minor,
    status,
    ref,
    description
  ) values (
    v_wallet.id,
    'ticket_purchase',
    'debit',
    p_amount_minor,
    v_new_balance,
    'completed',
    p_order_ref,
    p_description
  );

  return jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'availableMinor', v_new_balance
  );
end;
$$;
