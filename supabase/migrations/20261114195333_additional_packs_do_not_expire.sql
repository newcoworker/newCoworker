-- Additional packs do not expire.
--
-- SMS packs, purchased AI chat credit, bundled membership AI credit, and
-- voice packs are extra balance on top of the monthly plan. Only that plan
-- allowance resets when the billing window rolls. A pack stays until its
-- unused units are spent or the grant is voided.
--
-- How expiry worked before this file: readers hid a row with
-- `expires_at > now()`. They did not zero the remaining balance. A grant
-- could be past its date and still hold texts, seconds, or micros.
--
-- clear_additional_pack_expiry() is the backfill. It is in this migration
-- so a deploy applies it. It has not been run against production by hand.
--
-- What it does to a row:
--   * Not voided, and remaining balance is still above zero (including a
--     date that is already in the past, and including a future date such as
--     the BA Fitness 2,000-text SMS pack dated 2026-12-08): expires_at and
--     any billing-pause hold are cleared. The remaining number is not
--     changed. An already-expired grant with leftover units becomes
--     spendable again, because those units were never deleted. A future
--     date such as 2026-12-08 simply stops being an end date. Unused units
--     stay unused.
--   * Remaining is already zero: the row is left alone. Spent balance is
--     not put back, and a past expires_at on an empty grant stays put.
--   * voided_at is set: the row is left alone, even if some units remain.
--     A refund or dispute is not an expiry, and this does not un-void it.
--
-- New grants ignore the expires_at argument and store null. Callers may
-- still pass a timestamp. It is not saved.

alter table public.sms_bonus_grants
  alter column expires_at drop not null;

alter table public.voice_bonus_grants
  alter column expires_at drop not null;

comment on column public.sms_bonus_grants.expires_at is
  'Null means this additional SMS pack does not expire. Only the monthly plan allowance resets.';

comment on column public.voice_bonus_grants.expires_at is
  'Null means this additional voice pack does not expire. Only the monthly plan allowance resets.';

comment on column public.chat_spend_credit_grants.expires_at is
  'Null means this additional AI credit pack does not expire. Purchased and bundled membership credit are the same. Only the monthly plan allowance resets.';

-- grants: none (clear_additional_pack_expiry): security definer helper. The
-- migration calls it once. Tests may call it. It never increases a balance.
create or replace function public.clear_additional_pack_expiry()
returns void
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
begin
  update public.sms_bonus_grants g
  set expires_at = null,
      pause_held_expires_at = null
  where g.voided_at is null
    and g.texts_remaining > 0
    and (g.expires_at is not null or g.pause_held_expires_at is not null);

  update public.voice_bonus_grants g
  set expires_at = null,
      pause_held_expires_at = null
  where g.voided_at is null
    and g.seconds_remaining > 0
    and (g.expires_at is not null or g.pause_held_expires_at is not null);

  update public.chat_spend_credit_grants g
  set expires_at = null,
      pause_held_expires_at = null
  where g.voided_at is null
    and g.credit_micros > 0
    and (g.expires_at is not null or g.pause_held_expires_at is not null);
end;
$function$;

grant execute on function public.clear_additional_pack_expiry() to service_role;

select public.clear_additional_pack_expiry();

-- ---------------------------------------------------------------------------
-- New grants store no expiry. The argument is kept so existing callers work.
-- ---------------------------------------------------------------------------
create or replace function public.apply_sms_bonus_grant_from_checkout(
  p_business_id uuid,
  p_checkout_session_id text,
  p_texts_purchased integer,
  p_expires_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_id uuid;
  v_texts numeric := greatest(0, coalesce(p_texts_purchased, 0));
begin
  if p_checkout_session_id is null or length(trim(p_checkout_session_id)) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'missing_session_id');
  end if;
  if v_texts <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_texts');
  end if;

  if not exists (
    select 1
    from public.subscriptions s
    where s.business_id = p_business_id
      and s.status = 'active'
      and s.stripe_subscription_id is not null
  ) then
    return jsonb_build_object('ok', false, 'reason', 'no_active_subscription');
  end if;

  -- p_expires_at is ignored. Additional packs do not expire.
  insert into public.sms_bonus_grants (
    business_id,
    stripe_checkout_session_id,
    texts_purchased,
    texts_remaining,
    expires_at
  )
  values (p_business_id, trim(p_checkout_session_id), v_texts, v_texts, null)
  on conflict (stripe_checkout_session_id) do nothing
  returning id into v_id;

  if v_id is not null then
    return jsonb_build_object('ok', true, 'grant_id', v_id, 'duplicate', false);
  end if;

  select id into v_id
  from public.sms_bonus_grants
  where stripe_checkout_session_id = trim(p_checkout_session_id)
  limit 1;

  return jsonb_build_object('ok', true, 'grant_id', v_id, 'duplicate', true);
end;
$function$;

grant execute on function public.apply_sms_bonus_grant_from_checkout(uuid, text, integer, timestamptz) to service_role;

create or replace function public.apply_voice_bonus_grant_from_checkout(
  p_business_id uuid,
  p_checkout_session_id text,
  p_seconds_purchased integer,
  p_expires_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_id uuid;
  v_sec int := greatest(0, coalesce(p_seconds_purchased, 0));
begin
  if p_checkout_session_id is null or length(trim(p_checkout_session_id)) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'missing_session_id');
  end if;
  if v_sec <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_seconds');
  end if;

  if not exists (
    select 1
    from public.subscriptions s
    where s.business_id = p_business_id
      and s.status = 'active'
      and s.stripe_subscription_id is not null
  ) then
    return jsonb_build_object('ok', false, 'reason', 'no_active_subscription');
  end if;

  -- p_expires_at is ignored. Additional packs do not expire.
  insert into public.voice_bonus_grants (
    business_id,
    stripe_checkout_session_id,
    seconds_purchased,
    seconds_remaining,
    expires_at
  )
  values (p_business_id, trim(p_checkout_session_id), v_sec, v_sec, null)
  on conflict (stripe_checkout_session_id) do nothing
  returning id into v_id;

  if v_id is not null then
    return jsonb_build_object('ok', true, 'grant_id', v_id, 'duplicate', false);
  end if;

  select id into v_id
  from public.voice_bonus_grants
  where stripe_checkout_session_id = trim(p_checkout_session_id)
  limit 1;

  return jsonb_build_object('ok', true, 'grant_id', v_id, 'duplicate', true);
end;
$function$;

grant execute on function public.apply_voice_bonus_grant_from_checkout(uuid, text, integer, timestamptz) to service_role;

-- ---------------------------------------------------------------------------
-- Voice reads and debits treat a null expiry as still available.
-- Oldest purchase first. The monthly included pool still resets on the window.
-- ---------------------------------------------------------------------------
create or replace function public.voice_bonus_seconds_available(p_business_id uuid)
returns integer
language sql
stable
security definer
set search_path to 'pg_catalog', 'public'
as $function$
  select coalesce(sum(g.seconds_remaining), 0)::integer
  from public.voice_bonus_grants g
  where g.business_id = p_business_id
    and g.voided_at is null
    and (g.expires_at is null or g.expires_at > now());
$function$;

grant execute on function public.voice_bonus_seconds_available(uuid) to service_role;

create or replace function public.consume_voice_bonus_seconds(p_business_id uuid, p_take integer)
returns integer
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  r record;
  remaining int := greatest(0, p_take);
  chunk int;
  took int := 0;
begin
  if remaining <= 0 then
    return 0;
  end if;
  for r in
    select id, seconds_remaining
    from public.voice_bonus_grants
    where business_id = p_business_id
      and voided_at is null
      and (expires_at is null or expires_at > now())
      and seconds_remaining > 0
    order by purchased_at asc, id asc
    for update
  loop
    exit when remaining <= 0;
    chunk := least(r.seconds_remaining, remaining);
    update public.voice_bonus_grants
    set seconds_remaining = seconds_remaining - chunk
    where id = r.id;
    took := took + chunk;
    remaining := remaining - chunk;
  end loop;
  return took;
end;
$function$;

grant execute on function public.consume_voice_bonus_seconds(uuid, integer) to service_role;

create or replace function public.consume_voice_bonus_from_allocations(
  p_business_id uuid,
  p_allocations jsonb,
  p_take integer
)
returns integer
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  remaining int := greatest(0, p_take);
  took int := 0;
  i int;
  n int;
  elem jsonb;
  gid uuid;
  allot int;
  cap int;
  chunk int;
  sv int;
begin
  if remaining <= 0 or p_allocations is null or jsonb_typeof(p_allocations) <> 'array' then
    return 0;
  end if;
  n := jsonb_array_length(p_allocations);
  if n is null or n <= 0 then
    return 0;
  end if;
  for i in 0 .. n - 1 loop
    exit when remaining <= 0;
    elem := p_allocations->i;
    if elem is null or jsonb_typeof(elem) <> 'object' then
      continue;
    end if;
    begin
      gid := (elem->>'grant_id')::uuid;
    exception
      when invalid_text_representation then continue;
    end;
    if gid is null then
      continue;
    end if;
    allot := greatest(0, coalesce((elem->>'seconds')::int, 0));
    cap := least(remaining, allot);
    if cap <= 0 then
      continue;
    end if;
    select seconds_remaining into sv
    from public.voice_bonus_grants
    where id = gid and business_id = p_business_id
      and voided_at is null
      and (expires_at is null or expires_at > now())
    for update;
    if not found or sv <= 0 then
      continue;
    end if;
    chunk := least(cap, sv);
    update public.voice_bonus_grants
    set seconds_remaining = seconds_remaining - chunk
    where id = gid;
    took := took + chunk;
    remaining := remaining - chunk;
  end loop;
  return took;
end;
$function$;

grant execute on function public.consume_voice_bonus_from_allocations(uuid, jsonb, integer) to service_role;

create or replace function public.voice_reserve_for_call(
  p_business_id uuid,
  p_call_control_id text,
  p_tier text,
  p_max_concurrent integer,
  p_stripe_period_start timestamptz,
  p_tier_cap_seconds integer,
  p_min_grant_seconds integer default 60,
  p_max_grant_seconds integer default 900
)
returns jsonb
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_committed int;
  v_reserved_sum int;
  v_in_flight int;
  v_remaining int;
  v_from_inc int;
  v_from_bon int;
  v_grant int;
  v_bonus_pool int;
  v_bonus_inflight int;
  v_need int;
  v_row public.voice_reservations%rowtype;
  v_alloc jsonb := '[]'::jsonb;
  v_left int;
  gr record;
  v_inflight_gr int;
  v_eff int;
  chunk int;
begin
  if p_tier is null or p_tier not in ('starter', 'standard', 'enterprise') then
    return jsonb_build_object('ok', false, 'reason', 'invalid_tier');
  end if;

  if p_tier_cap_seconds is null or p_tier_cap_seconds < 0
     or p_max_concurrent is null or p_max_concurrent < 1
     or p_min_grant_seconds is null or p_min_grant_seconds < 1
     or p_max_grant_seconds is null or p_max_grant_seconds < p_min_grant_seconds then
    return jsonb_build_object('ok', false, 'reason', 'invalid_limits');
  end if;

  if p_tier <> 'enterprise' and p_tier_cap_seconds > 1000000 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_limits');
  end if;

  insert into public.business_voice_quota_lock (business_id) values (p_business_id)
  on conflict (business_id) do nothing;

  perform 1 from public.business_voice_quota_lock where business_id = p_business_id for update;

  select * into v_row from public.voice_reservations where call_control_id = p_call_control_id;
  if found then
    if v_row.state in ('pending_answer', 'active') then
      return jsonb_build_object(
        'ok', true,
        'duplicate', true,
        'grant_seconds', v_row.reserved_total_seconds,
        'reservation_id', v_row.id
      );
    end if;
  end if;

  select coalesce(committed_included_seconds, 0) into v_committed
  from public.voice_billing_period_usage
  where business_id = p_business_id and stripe_period_start = p_stripe_period_start;

  if not found then
    v_committed := 0;
    insert into public.voice_billing_period_usage (business_id, stripe_period_start, tier_cap_seconds, committed_included_seconds)
    values (p_business_id, p_stripe_period_start, p_tier_cap_seconds, 0)
    on conflict (business_id, stripe_period_start) do nothing;
  end if;

  select coalesce(sum(reserved_included_seconds), 0) into v_reserved_sum
  from public.voice_reservations
  where business_id = p_business_id
    and state in ('pending_answer', 'active')
    and stripe_period_start_key = p_stripe_period_start;

  select count(*)::int into v_in_flight
  from public.voice_reservations
  where business_id = p_business_id and state in ('pending_answer', 'active');

  if v_in_flight >= p_max_concurrent then
    return jsonb_build_object('ok', false, 'reason', 'concurrent_limit');
  end if;

  v_remaining := p_tier_cap_seconds - v_committed - v_reserved_sum;
  v_from_inc := least(p_max_grant_seconds, greatest(0, v_remaining));
  v_from_bon := 0;

  select coalesce(sum(seconds_remaining), 0) into v_bonus_pool
  from public.voice_bonus_grants
  where business_id = p_business_id
    and voided_at is null
    and (expires_at is null or expires_at > now());

  select coalesce(sum(reserved_bonus_seconds), 0) into v_bonus_inflight
  from public.voice_reservations
  where business_id = p_business_id and state in ('pending_answer', 'active');

  v_bonus_pool := greatest(0, v_bonus_pool - v_bonus_inflight);

  if v_from_inc < p_max_grant_seconds and v_bonus_pool > 0 then
    v_need := p_max_grant_seconds - v_from_inc;
    v_from_bon := least(v_need, v_bonus_pool);
  end if;

  v_grant := v_from_inc + v_from_bon;

  if v_grant < p_min_grant_seconds then
    return jsonb_build_object(
      'ok', false,
      'reason', 'quota_exhausted',
      'remaining_seconds', v_remaining,
      'bonus_seconds_available', v_bonus_pool
    );
  end if;

  v_left := v_from_bon;
  if v_left > 0 then
    for gr in
      select id, seconds_remaining
      from public.voice_bonus_grants
      where business_id = p_business_id
        and voided_at is null
        and (expires_at is null or expires_at > now())
        and seconds_remaining > 0
      order by purchased_at asc, id asc
      for update
    loop
      exit when v_left <= 0;
      select coalesce(sum((je.chunk->>'seconds')::int), 0) into v_inflight_gr
      from public.voice_reservations vr
      cross join lateral jsonb_array_elements(vr.bonus_grant_allocations) as je(chunk)
      where vr.business_id = p_business_id
        and vr.state in ('pending_answer', 'active')
        and vr.bonus_grant_allocations is not null
        and jsonb_typeof(vr.bonus_grant_allocations) = 'array'
        and (je.chunk->>'grant_id')::uuid = gr.id;

      v_eff := gr.seconds_remaining - v_inflight_gr;
      if v_eff <= 0 then
        continue;
      end if;
      chunk := least(v_left, v_eff);
      v_alloc := v_alloc || jsonb_build_array(
        jsonb_build_object('grant_id', gr.id, 'seconds', chunk)
      );
      v_left := v_left - chunk;
    end loop;
  end if;

  if v_from_bon > 0 and v_left > 0 then
    return jsonb_build_object(
      'ok', false,
      'reason', 'quota_exhausted',
      'remaining_seconds', v_remaining,
      'bonus_seconds_available', v_bonus_pool
    );
  end if;

  insert into public.voice_reservations (
    business_id,
    call_control_id,
    state,
    reserved_total_seconds,
    stripe_period_start_key,
    reserved_included_seconds,
    reserved_bonus_seconds,
    bonus_grant_allocations
  ) values (
    p_business_id,
    p_call_control_id,
    'pending_answer',
    v_grant,
    p_stripe_period_start,
    v_from_inc,
    v_from_bon,
    case when v_from_bon > 0 then v_alloc else null end
  )
  returning * into v_row;

  return jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'grant_seconds', v_grant,
    'reservation_id', v_row.id
  );
exception
  when unique_violation then
    select * into v_row from public.voice_reservations where call_control_id = p_call_control_id;
    return jsonb_build_object(
      'ok', true,
      'duplicate', true,
      'grant_seconds', v_row.reserved_total_seconds,
      'reservation_id', v_row.id
    );
end;
$function$;

grant execute on function public.voice_reserve_for_call(uuid, text, text, integer, timestamptz, integer, integer, integer) to service_role;

create or replace function public.voice_check_availability(
  p_business_id uuid,
  p_max_concurrent integer,
  p_stripe_period_start timestamptz,
  p_tier_cap_seconds integer,
  p_min_grant_seconds integer default 60,
  p_platform_max_outbound integer default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_committed int;
  v_reserved_sum int;
  v_in_flight int;
  v_platform_outbound int;
  v_remaining int;
  v_from_inc int;
  v_bonus_pool int;
  v_bonus_inflight int;
  v_grant int;
begin
  if p_tier_cap_seconds is null or p_tier_cap_seconds < 0
     or p_max_concurrent is null or p_max_concurrent < 1
     or p_min_grant_seconds is null or p_min_grant_seconds < 1 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_limits');
  end if;

  if p_platform_max_outbound is not null and p_platform_max_outbound > 0 then
    select count(*)::int into v_platform_outbound
    from public.voice_reservations
    where direction = 'outbound' and state in ('pending_answer', 'active');

    if v_platform_outbound >= p_platform_max_outbound then
      return jsonb_build_object(
        'ok', false,
        'reason', 'platform_capacity',
        'outbound_in_flight', v_platform_outbound
      );
    end if;
  end if;

  select count(*)::int into v_in_flight
  from public.voice_reservations
  where business_id = p_business_id and state in ('pending_answer', 'active');

  if v_in_flight >= p_max_concurrent then
    return jsonb_build_object('ok', false, 'reason', 'concurrent_limit', 'in_flight', v_in_flight);
  end if;

  select coalesce(committed_included_seconds, 0) into v_committed
  from public.voice_billing_period_usage
  where business_id = p_business_id and stripe_period_start = p_stripe_period_start;
  if not found then
    v_committed := 0;
  end if;

  select coalesce(sum(reserved_included_seconds), 0) into v_reserved_sum
  from public.voice_reservations
  where business_id = p_business_id
    and state in ('pending_answer', 'active')
    and stripe_period_start_key = p_stripe_period_start;

  v_remaining := p_tier_cap_seconds - v_committed - v_reserved_sum;
  v_from_inc := greatest(0, v_remaining);

  select coalesce(sum(seconds_remaining), 0) into v_bonus_pool
  from public.voice_bonus_grants
  where business_id = p_business_id
    and voided_at is null
    and (expires_at is null or expires_at > now());

  select coalesce(sum(reserved_bonus_seconds), 0) into v_bonus_inflight
  from public.voice_reservations
  where business_id = p_business_id and state in ('pending_answer', 'active');

  v_bonus_pool := greatest(0, v_bonus_pool - v_bonus_inflight);

  v_grant := v_from_inc + v_bonus_pool;
  if v_grant < p_min_grant_seconds then
    return jsonb_build_object(
      'ok', false,
      'reason', 'quota_exhausted',
      'remaining_seconds', v_remaining,
      'bonus_seconds_available', v_bonus_pool
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'remaining_seconds', v_remaining,
    'bonus_seconds_available', v_bonus_pool,
    'in_flight', v_in_flight
  );
end;
$function$;

grant execute on function public.voice_check_availability(uuid, integer, timestamptz, integer, integer, integer) to service_role;

-- ---------------------------------------------------------------------------
-- A billing pause no longer parks pack expiry. Packs do not expire.
-- Priority-support coverage still freezes, because that clock is not a pack.
-- Thaw clears any pack hold left from the old pause behavior and does not
-- write an expiry back.
-- ---------------------------------------------------------------------------
create or replace function public.freeze_billing_pause_entitlements(
  p_business_id uuid,
  p_paused_at timestamptz
)
returns void
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_hold timestamptz;
begin
  if p_business_id is null or p_paused_at is null then
    return;
  end if;

  v_hold := p_paused_at + interval '100 years';

  if exists (
    select 1
    from public.priority_support_subscriptions ps
    where ps.business_id = p_business_id
      and ps.status <> 'canceled'
  ) then
    update public.businesses b
    set priority_support_pause_held_until = b.priority_support_until,
        priority_support_pause_sentinel = v_hold,
        priority_support_until = v_hold
    where b.id = p_business_id
      and b.priority_support_pause_held_until is null
      and b.priority_support_until is not null
      and b.priority_support_until > p_paused_at;
  end if;
end;
$function$;

create or replace function public.thaw_billing_pause_entitlements(
  p_business_id uuid,
  p_paused_at timestamptz,
  p_resumed_at timestamptz
)
returns void
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_resumed timestamptz := coalesce(p_resumed_at, now());
  v_shift interval := greatest(interval '0 seconds', v_resumed - coalesce(p_paused_at, v_resumed));
begin
  if p_business_id is null then
    return;
  end if;

  update public.voice_bonus_grants g
  set expires_at = null,
      pause_held_expires_at = null
  where g.business_id = p_business_id
    and g.pause_held_expires_at is not null;

  update public.sms_bonus_grants g
  set expires_at = null,
      pause_held_expires_at = null
  where g.business_id = p_business_id
    and g.pause_held_expires_at is not null;

  update public.chat_spend_credit_grants g
  set expires_at = null,
      pause_held_expires_at = null
  where g.business_id = p_business_id
    and g.pause_held_expires_at is not null;

  update public.businesses b
  set priority_support_until = case
        when b.priority_support_pause_sentinel is not null
         and b.priority_support_until = b.priority_support_pause_sentinel
        then b.priority_support_pause_held_until + v_shift
        else b.priority_support_until
      end,
      priority_support_pause_held_until = null,
      priority_support_pause_sentinel = null
  where b.id = p_business_id
    and (
      b.priority_support_pause_held_until is not null
      or b.priority_support_pause_sentinel is not null
    );
end;
$function$;

grant execute on function public.freeze_billing_pause_entitlements(uuid, timestamptz) to service_role;
grant execute on function public.thaw_billing_pause_entitlements(uuid, timestamptz, timestamptz) to service_role;
