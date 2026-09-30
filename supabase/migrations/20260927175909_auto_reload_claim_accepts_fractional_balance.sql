-- SMS usage is weighted, so the balance that triggers auto-reload is often a
-- fraction of a text (5.4 units left). The claim stored that snapshot in a
-- bigint column and took p_balance_units as bigint, so the database rejected the
-- call with "invalid input syntax for type bigint" before the function body
-- ran. The pack was never bought, the next send was refused, and the owner
-- was told texting was paused while a reload was the thing that should have
-- happened. Voice seconds and chat micros are already whole numbers; flooring
-- the snapshot loses nothing they need.
--
-- CREATE OR REPLACE cannot change an argument type, so the old signature is
-- dropped first. The ledger column stays bigint: the stored snapshot is the
-- whole units remaining at the trigger, which is what a human reads.

drop function if exists public.usage_pack_auto_reload_claim(
  uuid, text, text, integer, bigint, bigint, integer, text
);

create function public.usage_pack_auto_reload_claim(
  p_business_id uuid,
  p_category text,
  p_pack_id text,
  p_amount_cents integer,
  p_balance_units numeric,
  p_threshold_units bigint,
  p_platform_max_cents integer default null,
  p_currency text default 'usd'
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  r public.usage_pack_auto_reload_rules%rowtype;
  v_now timestamptz := now();
  -- The tenant's billing-anchored window, not the calendar month, so the
  -- ceiling covers exactly one allowance period.
  v_month text := to_char(public.billing_usage_window_start(p_business_id), 'YYYY-MM-DD');
  v_spent integer;
  v_charges integer;
  v_limit bigint;
  v_key text;
  v_event_id bigint;
  -- Whole units for the ledger. trunc toward zero, then clamp at zero so a
  -- negative float from a caller cannot land in the snapshot.
  v_balance bigint := greatest(0, trunc(coalesce(p_balance_units, 0)))::bigint;
begin
  select * into r
  from public.usage_pack_auto_reload_rules
  where business_id = p_business_id and category = p_category
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no_settings');
  end if;

  -- A ceiling pause belongs to the window that set it, so release it when the
  -- window has rolled. Without this the `paused_at` check below short-circuits
  -- before the key is ever compared: one ceiling hit disabled auto-reload
  -- permanently, until the tenant happened to re-save their settings. The
  -- counters reset here too, because this IS the rollover for this rule.
  --
  -- Only the ceiling pause clears. `authentication_required` means the card
  -- needs the tenant to act, and no amount of waiting fixes that.
  if r.paused_at is not null
     and r.paused_reason = 'monthly_limit_reached'
     and r.month_key is distinct from v_month then
    update public.usage_pack_auto_reload_rules
    set paused_at = null,
        paused_reason = null,
        month_key = v_month,
        month_spent_cents = 0,
        month_charges = 0,
        updated_at = v_now
    where business_id = p_business_id and category = p_category;
    r.paused_at := null;
    r.paused_reason := null;
    r.month_key := v_month;
    r.month_spent_cents := 0;
    r.month_charges := 0;
  end if;

  if not r.enabled or r.paused_at is not null then
    return jsonb_build_object('ok', false, 'reason', 'disabled');
  end if;

  -- Window rollover resets both counters inside the same lock.
  if r.month_key is distinct from v_month then
    v_spent := 0;
    v_charges := 0;
  else
    v_spent := r.month_spent_cents;
    v_charges := r.month_charges;
  end if;

  -- Tenant ceiling clamped by the platform ceiling. Either may be null.
  v_limit := least(
    coalesce(r.monthly_limit_cents::bigint, 9223372036854775807),
    coalesce(p_platform_max_cents::bigint, 9223372036854775807)
  );

  if v_spent::bigint + p_amount_cents::bigint > v_limit then
    update public.usage_pack_auto_reload_rules
    set month_key = v_month,
        month_spent_cents = v_spent,
        month_charges = v_charges,
        paused_at = v_now,
        paused_reason = 'monthly_limit_reached',
        updated_at = v_now
    where business_id = p_business_id and category = p_category;
    return jsonb_build_object('ok', false, 'reason', 'monthly_limit');
  end if;

  v_key := p_business_id::text || ':' || p_category || ':' ||
    floor(extract(epoch from v_now) / greatest(1, r.cooldown_minutes * 60))::bigint::text;

  insert into public.usage_pack_auto_reload_events (
    business_id, category, pack_id, amount_cents, currency,
    balance_units_at_trigger, threshold_units, status, attempt_key
  )
  values (
    p_business_id, p_category, p_pack_id, p_amount_cents, coalesce(p_currency, 'usd'),
    v_balance, p_threshold_units, 'pending', v_key
  )
  on conflict (attempt_key) do nothing
  returning id into v_event_id;

  if v_event_id is null then
    return jsonb_build_object('ok', false, 'reason', 'already_claimed');
  end if;

  -- Reserve the budget BEFORE charging. A failed charge refunds it in the
  -- settle RPC; a crashed run leaks at most one slot, which is the safe
  -- direction to fail.
  update public.usage_pack_auto_reload_rules
  set month_key = v_month,
      month_spent_cents = v_spent + p_amount_cents,
      month_charges = v_charges + 1,
      in_flight_at = v_now,
      last_attempt_at = v_now,
      updated_at = v_now
  where business_id = p_business_id and category = p_category;

  return jsonb_build_object('ok', true, 'event_id', v_event_id, 'attempt_key', v_key);
end;
$$;

revoke execute on function public.usage_pack_auto_reload_claim(
  uuid, text, text, integer, numeric, bigint, integer, text
) from public;
grant execute on function public.usage_pack_auto_reload_claim(
  uuid, text, text, integer, numeric, bigint, integer, text
) to service_role;
