-- Settle existing AI chat grants against prior windows' uncovered overflow.
--
-- clear_additional_pack_expiry() only nulls a date. It does not change
-- credit_micros. BA Fitness bought $15.00 during the Sep 18 2026 window and
-- spent 22,181,233 micros in that window. Those grants were already past
-- their old dates, so clearing the date made the full 15,000,000 micros
-- spendable again. FIFO says that window's overflow (12,181,233) is paid
-- from the oldest grant first, leaving 2,818,767.
--
-- chat_pay_down_prior_overflow already does that for a newly inserted grant.
-- This migration runs it for every live grant, oldest purchase first, and
-- counts pack use already recorded on a charge so a second pass cannot pay
-- the same overflow twice. chat_active_credit_micros then drops pack use
-- from windows that have closed, and leaves this window's attribution in
-- the fuse cap.

create or replace function public.chat_pay_down_prior_overflow(
  p_business_id uuid,
  p_grant_id uuid
)
returns void
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_window timestamptz;
  v_tier text;
  v_base bigint;
  v_left bigint;
  v_paid numeric;
  v_uncovered bigint;
  v_take bigint;
  r record;
begin
  select g.credit_micros
  into v_left
  from public.chat_spend_credit_grants g
  where g.id = p_grant_id
    and g.business_id = p_business_id
    and g.voided_at is null
  for update;

  if v_left is null or v_left <= 0 then
    return;
  end if;

  select b.window_start into v_window
  from public.billing_window_bounds(p_business_id) b;

  select b.tier into v_tier from public.businesses b where b.id = p_business_id;
  v_base := case when v_tier = 'starter' then 5000000 else 10000000 end;

  for r in
    select s.period_start, s.spend_micros
    from public.owner_chat_model_spend s
    where s.business_id = p_business_id
      and s.period_start < v_window
    order by s.period_start asc
  loop
    exit when v_left <= 0;
    -- Pack units already charged to this window, whether a previous paydown
    -- wrote them or the spend path attributed them. Counting both stops a
    -- new pack from paying overflow an older pack already covered.
    select coalesce(sum((e->>'units')::numeric), 0)
    into v_paid
    from public.usage_meter_charges c
    cross join lateral jsonb_array_elements(c.grant_debits) e
    where c.business_id = p_business_id
      and c.resource = 'chat'
      and c.status = 'settled'
      and c.window_start = r.period_start;

    v_uncovered := greatest(0, r.spend_micros - v_base - v_paid::bigint);
    v_take := least(v_left, v_uncovered);
    if v_take <= 0 then
      continue;
    end if;

    update public.chat_spend_credit_grants g
    set credit_micros = g.credit_micros - v_take
    where g.id = p_grant_id;

    insert into public.usage_meter_charges (
      business_id, resource, window_start, units, plan_units, overage_units,
      grant_debits, source
    ) values (
      p_business_id,
      'chat',
      r.period_start,
      v_take,
      0,
      0,
      jsonb_build_array(jsonb_build_object('grant_id', p_grant_id, 'units', v_take)),
      'overflow_paydown'
    );

    v_left := v_left - v_take;
  end loop;
end;
$function$;

-- grants: none (chat_pay_down_prior_overflow): security definer helper, called from settle_chat_prior_overflow and apply_chat_credit_grant_from_checkout

create or replace function public.chat_active_credit_micros(p_business_id uuid)
returns bigint
language sql
stable
security definer
set search_path to 'pg_catalog', 'public'
as $function$
  select coalesce(sum(greatest(0,
    g.credit_micros - coalesce((
      select sum((e->>'units')::numeric)
      from public.usage_meter_charges c
      cross join lateral jsonb_array_elements(c.grant_debits) e
      where c.business_id = p_business_id
        and c.resource = 'chat'
        and c.status = 'settled'
        and c.source <> 'overflow_paydown'
        and c.window_start < (select b.window_start from public.billing_window_bounds(p_business_id) b)
        and (e->>'grant_id')::uuid = g.id
    ), 0)::bigint
  )), 0)::bigint
  from public.chat_spend_credit_grants g
  where g.business_id = p_business_id
    and g.voided_at is null
    and g.credit_micros > 0
    and (g.expires_at is null or g.expires_at > now());
$function$;

grant execute on function public.chat_active_credit_micros(uuid) to service_role;

create or replace function public.usage_allowance_snapshot(
  p_business_id uuid,
  p_resource text
)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_pos jsonb;
  v_start timestamptz;
  v_end timestamptz;
  v_cap numeric;
  v_untracked numeric;
  v_charge_units numeric;
  v_charge_plan numeric;
  v_charge_pack numeric;
  v_charge_over numeric;
  v_sent numeric;
  v_plan_used numeric;
  v_pack_used numeric;
  v_overage numeric;
  v_consumed numeric;
  v_charged_packs numeric;
  v_explained numeric;
  v_legacy_over numeric;
  v_packs jsonb;
  v_tier text;
  v_base numeric;
  v_spend numeric;
  v_credit numeric;
begin
  if p_resource = 'sms' then
    v_pos := public.sms_meter_position(p_business_id);
    v_start := (v_pos->>'window_start')::timestamptz;
    v_end := (v_pos->>'window_end')::timestamptz;
    v_cap := nullif(v_pos->>'plan_cap', '')::numeric;
    v_untracked := (v_pos->>'untracked')::numeric;
    v_charge_units := (v_pos->>'charge_units')::numeric;
    v_charge_plan := (v_pos->>'charge_plan')::numeric;
    v_charge_pack := (v_pos->>'charge_pack')::numeric;
    v_charge_over := (v_pos->>'charge_over')::numeric;
    v_sent := v_untracked + v_charge_units;

    if v_cap is null then
      v_plan_used := v_sent;
      v_pack_used := 0;
      v_overage := 0;
    else
      select coalesce(sum(g.texts_purchased - g.texts_remaining), 0)
      into v_consumed
      from public.sms_bonus_grants g
      where g.business_id = p_business_id
        and g.voided_at is null;

      select coalesce(sum(c.units - c.plan_units - c.overage_units), 0)
      into v_charged_packs
      from public.usage_meter_charges c
      where c.business_id = p_business_id
        and c.resource = 'sms'
        and c.status = 'settled';

      v_legacy_over := greatest(0, v_untracked - v_cap);
      v_explained := least(
        v_legacy_over,
        greatest(0, v_consumed - v_charged_packs)
      );
      v_plan_used := least(v_untracked, v_cap) + v_charge_plan;
      v_pack_used := v_explained + v_charge_pack;
      v_overage := (v_legacy_over - v_explained) + v_charge_over;
    end if;

    select coalesce(jsonb_agg(row_to_json(p)::jsonb order by p.purchased_at, p.id), '[]'::jsonb)
    into v_packs
    from (
      select
        g.id,
        g.texts_purchased as purchased,
        g.texts_remaining as remaining,
        g.expires_at,
        g.purchased_at,
        coalesce((
          select sum((e->>'units')::numeric)
          from public.usage_meter_charges c
          cross join lateral jsonb_array_elements(c.grant_debits) e
          where c.business_id = p_business_id
            and c.resource = 'sms'
            and c.status = 'settled'
            and c.created_at >= v_start
            and c.created_at < v_end
            and (e->>'grant_id')::uuid = g.id
        ), 0) as debited_this_window
      from public.sms_bonus_grants g
      where g.business_id = p_business_id
        and g.voided_at is null
        and (g.expires_at is null or g.expires_at > now())
    ) p;

    return jsonb_build_object(
      'resource', 'sms',
      'window_start', (v_start at time zone 'utc')::date,
      'window_start_at', v_start,
      'window_end_at', v_end,
      'plan_cap', v_cap,
      'plan_used', v_plan_used,
      'pack_used', v_pack_used,
      'overage_units', v_overage,
      'sent_units', v_sent,
      'packs', coalesce(v_packs, '[]'::jsonb)
    );
  end if;

  if p_resource = 'chat' then
    select b.window_start, b.window_end into v_start, v_end
    from public.billing_window_bounds(p_business_id) b;

    select b.tier into v_tier from public.businesses b where b.id = p_business_id;
    v_base := case when v_tier = 'starter' then 5000000 else 10000000 end;

    select coalesce(s.spend_micros, 0)
    into v_spend
    from public.owner_chat_model_spend s
    where s.business_id = p_business_id
      and s.period_start = v_start;
    v_spend := coalesce(v_spend, 0);

    -- Fuse ceiling: post-paydown balance, minus pack use from windows that
    -- have already closed. Current-window attribution stays out so the cap
    -- does not shrink while this period's spend is still climbing.
    v_credit := public.chat_active_credit_micros(p_business_id);

    -- Same ceiling the fuse uses: base plus the post-paydown balance.
    -- Pack rows below show what each grant still has after attributed use.
    v_plan_used := least(v_spend, v_base);
    v_overage := greatest(0, v_spend - v_base - v_credit);
    v_pack_used := greatest(0, v_spend - v_base - v_overage);

    select coalesce(jsonb_agg(row_to_json(p)::jsonb order by p.purchased_at, p.id), '[]'::jsonb)
    into v_packs
    from (
      select
        g.id,
        g.credit_micros_purchased as purchased,
        greatest(0, g.credit_micros - coalesce((
          select sum((e->>'units')::numeric)
          from public.usage_meter_charges c
          cross join lateral jsonb_array_elements(c.grant_debits) e
          where c.business_id = p_business_id
            and c.resource = 'chat'
            and c.status = 'settled'
            and c.source <> 'overflow_paydown'
            and (e->>'grant_id')::uuid = g.id
        ), 0)) as remaining,
        g.expires_at,
        g.purchased_at,
        coalesce((
          select sum((e->>'units')::numeric)
          from public.usage_meter_charges c
          cross join lateral jsonb_array_elements(c.grant_debits) e
          where c.business_id = p_business_id
            and c.resource = 'chat'
            and c.status = 'settled'
            and c.window_start = v_start
            and (e->>'grant_id')::uuid = g.id
        ), 0) as debited_this_window
      from public.chat_spend_credit_grants g
      where g.business_id = p_business_id
        and g.voided_at is null
        and (g.expires_at is null or g.expires_at > now())
        and g.credit_micros > 0
    ) p;

    return jsonb_build_object(
      'resource', 'chat',
      'window_start', (v_start at time zone 'utc')::date,
      'window_start_at', v_start,
      'window_end_at', v_end,
      'plan_cap', v_base,
      'plan_used', v_plan_used,
      'pack_used', coalesce(v_pack_used, 0),
      'overage_units', coalesce(v_overage, 0),
      'sent_units', v_spend,
      'packs', coalesce(v_packs, '[]'::jsonb)
    );
  end if;

  if p_resource = 'voice' then
    select b.window_start, b.window_end into v_start, v_end
    from public.billing_window_bounds(p_business_id) b;

    select u.tier_cap_seconds, u.committed_included_seconds
    into v_cap, v_plan_used
    from public.voice_billing_period_usage u
    where u.business_id = p_business_id
      and u.stripe_period_start >= v_start - interval '2 days'
      and u.stripe_period_start < v_end
    order by u.stripe_period_start desc
    limit 1;

    select coalesce(jsonb_agg(row_to_json(p)::jsonb order by p.purchased_at, p.id), '[]'::jsonb)
    into v_packs
    from (
      select
        g.id,
        g.seconds_purchased as purchased,
        g.seconds_remaining as remaining,
        g.expires_at,
        g.purchased_at,
        0::numeric as debited_this_window
      from public.voice_bonus_grants g
      where g.business_id = p_business_id
        and g.voided_at is null
        and (g.expires_at is null or g.expires_at > now())
    ) p;

    return jsonb_build_object(
      'resource', 'voice',
      'window_start', (v_start at time zone 'utc')::date,
      'window_start_at', v_start,
      'window_end_at', v_end,
      'plan_cap', v_cap,
      'plan_used', coalesce(v_plan_used, 0),
      'pack_used', 0,
      'overage_units', 0,
      'sent_units', coalesce(v_plan_used, 0),
      'packs', coalesce(v_packs, '[]'::jsonb)
    );
  end if;

  return jsonb_build_object('resource', p_resource, 'reason', 'unknown_resource');
end;
$function$;


grant execute on function public.usage_allowance_snapshot(uuid, text) to service_role;

-- grants: service_role (settle_chat_prior_overflow): idempotent FIFO settlement of live chat grants
create or replace function public.settle_chat_prior_overflow()
returns void
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  r record;
begin
  for r in
    select g.business_id, g.id
    from public.chat_spend_credit_grants g
    where g.voided_at is null
      and g.credit_micros > 0
    order by g.business_id, g.purchased_at asc, g.id asc
  loop
    perform public.chat_pay_down_prior_overflow(r.business_id, r.id);
  end loop;
end;
$function$;

grant execute on function public.settle_chat_prior_overflow() to service_role;

select public.settle_chat_prior_overflow();
