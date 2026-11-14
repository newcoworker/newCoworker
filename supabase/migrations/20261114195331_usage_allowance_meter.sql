-- Durable allowance meter for SMS, chat credit, and voice packs.
--
-- One read, usage_allowance_snapshot, is what the plan card, the Messaging
-- and AI usage panel, and the ops usage-review email all use. A second
-- formula in TypeScript is how those three drifted (raw ledger vs plan-plus
-- what packs paid vs cap plus pack remaining).
--
-- Each new SMS reservation fills the plan cap first, then debits packs in
-- expiry order (earliest expiry, then oldest purchase) for the exact unit
-- count the ledger stores. A send that crosses the cap is split. It is not
-- dumped entirely on the plan, and it is not rounded to a whole text on the
-- pack while the ledger keeps the fraction. If the remainder does not fit,
-- try_reserve_sms_outbound_slot refuses and writes nothing. The operational
-- meter (STOP / HELP / START, and the one sms_cap_reached alert) still
-- sends: the uncovered tail is overage on that same charge.
--
-- The charge row is the per-send attribution. sms_outbound_log copies it
-- when the insert names meter_charge_id. Coworker replies have no outbound
-- log row; their charge is the attribution.
--
-- Release refunds the grants on THAT charge. It does not guess the
-- earliest-expiring pack.
--
-- Window bounds are timestamps. daily_usage is still keyed by a date, so a
-- send between UTC midnight and the period anchor used to sit in the old
-- period's running total and then again in the new period once the date
-- became the window start. Charges are included only when created_at is
-- inside [window_start, window_end). Date-bucket rows that have no charge
-- (usage from before this meter, or a test seed) still count, but a charge
-- on the anchor morning is subtracted out of the new period.
--
-- No backfill. Existing daily_usage rows are not rewritten. Until a window
-- is made entirely of charges, overflow that no charge explains is matched
-- against pack consumption the grant rows already show, and whatever is
-- left is overage. That is one formula, not three.
--
-- Chat credit packs:
--   A new purchase pays prior billing windows' uncovered overflow first
--   (oldest window first) and only the leftover raises the current cap.
--   Consumption of the current window is attributed on a charge. The grant
--   balance used for the fuse stays the post-paydown amount, because the
--   fuse compares cumulative spend with base plus that balance. Decrementing
--   the same micros a second time would trip the fuse early.
--   Additional packs do not expire. The following migration stores a null
--   expires_at and clears expiry on unused balances. Only the monthly plan
--   allowance resets with the billing window.
--
-- Voice already reserves included seconds first, then bonus grants, and
-- stores the split on voice_reservations (bonus_grant_allocations). Pack
-- debit order is oldest purchase first. Voice settlement is not
-- re-implemented here.

-- ---------------------------------------------------------------------------
-- Ledger
-- ---------------------------------------------------------------------------
create table if not exists public.usage_meter_charges (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  resource text not null,
  created_at timestamptz not null default now(),
  window_start timestamptz not null,
  units numeric not null,
  plan_units numeric not null,
  overage_units numeric not null,
  grant_debits jsonb not null default '[]'::jsonb,
  status text not null default 'settled',
  refunded_at timestamptz,
  source text not null,
  constraint usage_meter_charges_resource_chk
    check (resource in ('sms', 'voice', 'chat')),
  constraint usage_meter_charges_status_chk
    check (status in ('settled', 'refunded')),
  constraint usage_meter_charges_units_chk
    check (units >= 0 and plan_units >= 0 and overage_units >= 0),
  constraint usage_meter_charges_split_chk
    check (plan_units + overage_units <= units)
);

create index if not exists usage_meter_charges_window_idx
  on public.usage_meter_charges (business_id, resource, status, created_at);

alter table public.usage_meter_charges enable row level security;

drop policy if exists "Service role manages usage_meter_charges" on public.usage_meter_charges;
create policy "Service role manages usage_meter_charges"
  on public.usage_meter_charges for all
  using (auth.role() = 'service_role');

grant select, insert, update, delete on table public.usage_meter_charges to service_role;

comment on table public.usage_meter_charges is
  'Per-consumption allowance split. Plan units, then pack debits in expiry order, then overage. Refunds point at this row.';

-- When itemized charges began. The snapshot does not rewrite older rows.
create table if not exists public.usage_meter_epochs (
  resource text primary key,
  started_at timestamptz not null
);

alter table public.usage_meter_epochs enable row level security;

drop policy if exists "Service role manages usage_meter_epochs" on public.usage_meter_epochs;
create policy "Service role manages usage_meter_epochs"
  on public.usage_meter_epochs for all
  using (auth.role() = 'service_role');

grant select, insert, update, delete on table public.usage_meter_epochs to service_role;

insert into public.usage_meter_epochs (resource, started_at)
values ('sms', now()), ('chat', now()), ('voice', now())
on conflict (resource) do nothing;

-- Pack balances must accept the same fractions the ledger stores (MMS is 2.2).
-- The server refuses to change the type of a column named in a trigger's
-- UPDATE OF list (SQLSTATE 0A000). trg_auto_reload_stamp_sms_bonus, from
-- 20260822070521, is AFTER UPDATE OF texts_remaining. Drop it, widen both
-- columns, then create that same trigger again. These three statements stay
-- in this file so the migration transaction covers all of them: a failure
-- rolls the drop back. The trigger function is unchanged. It only reads
-- NEW.business_id and stamps the SMS auto-reload rule. No view, and no
-- other trigger, names texts_purchased or texts_remaining.
drop trigger if exists trg_auto_reload_stamp_sms_bonus on public.sms_bonus_grants;

alter table public.sms_bonus_grants
  alter column texts_purchased type numeric,
  alter column texts_remaining type numeric;

create trigger trg_auto_reload_stamp_sms_bonus
  after update of texts_remaining on public.sms_bonus_grants
  for each row execute function public.usage_pack_auto_reload_stamp_sms();

-- Additional packs do not expire. Null means no expiry. The next migration
-- drops NOT NULL on the SMS and voice columns and clears existing dates
-- on unused balances.
alter table public.chat_spend_credit_grants
  alter column expires_at drop not null;

comment on column public.chat_spend_credit_grants.expires_at is
  'Null means this additional pack does not expire. Only the monthly plan allowance resets.';

-- Attribution copied onto the outbound log when the writer has the charge id.
-- Coworker replies are not in this table; their usage_meter_charges row is
-- the attribution.
alter table public.sms_outbound_log
  add column if not exists text_units numeric,
  add column if not exists plan_units numeric,
  add column if not exists pack_units numeric,
  add column if not exists overage_units numeric,
  add column if not exists meter_charge_id uuid;

-- ---------------------------------------------------------------------------
-- Window bounds (timestamp, not a date)
-- ---------------------------------------------------------------------------
-- grants: none (billing_window_bounds): security definer helper, called from
-- the allowance snapshot and the SMS meter. The date wrapper below is the
-- response shape cap-alert keys already store.
create or replace function public.billing_window_bounds(p_business_id uuid)
returns table (window_start timestamptz, window_end timestamptz)
language plpgsql
stable
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_anchor timestamptz;
  v_anchor_utc timestamp;
  v_now_utc timestamp := (now() at time zone 'utc');
  v_n int;
  v_start_utc timestamp;
  v_changeover constant timestamp := timestamp '2026-08-21 00:00:00';
begin
  select s.stripe_current_period_start
  into v_anchor
  from public.subscriptions s
  where s.business_id = p_business_id
  order by s.created_at desc
  limit 1;

  if v_anchor is null or (v_anchor at time zone 'utc') >= v_now_utc then
    -- No anchor, or an anchor still in the future. A future date would make
    -- every sum empty and the tenant would send uncapped. The calendar month
    -- is what this tenant was measured against before the anchor exists.
    v_start_utc := date_trunc('month', v_now_utc);
  else
    v_anchor_utc := (v_anchor at time zone 'utc');
    v_n := greatest(
      0,
      ((date_part('year', v_now_utc) - date_part('year', v_anchor_utc)) * 12
        + (date_part('month', v_now_utc) - date_part('month', v_anchor_utc)))::int
    );
    while v_n > 0 and (v_anchor_utc + make_interval(months => v_n)) > v_now_utc loop
      v_n := v_n - 1;
    end loop;
    v_start_utc := v_anchor_utc + make_interval(months => v_n);
    -- Same one-time floor as sms_billing_window_start. After 2026-09-30 it
    -- does not bind for a live tenant. Kept so a clock behind that date
    -- (a fresh test stack) does not put the start in the future.
    if v_now_utc::date >= date '2026-08-21' then
      v_start_utc := greatest(v_start_utc, v_changeover);
    end if;
  end if;

  window_start := v_start_utc at time zone 'utc';
  window_end := (v_start_utc + interval '1 month') at time zone 'utc';
  return next;
end;
$function$;

create or replace function public.sms_billing_window_start(p_business_id uuid)
returns date
language sql
stable
security definer
set search_path to 'pg_catalog', 'public'
as $function$
  select ((public.billing_window_bounds(p_business_id)).window_start at time zone 'utc')::date;
$function$;

grant execute on function public.sms_billing_window_start(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- SMS cap, commit, release
-- ---------------------------------------------------------------------------
-- grants: none (sms_effective_cap): security definer helper, called only from the allowance meter
create or replace function public.sms_effective_cap(p_business_id uuid)
returns bigint
language plpgsql
stable
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_tier text;
  v_ent jsonb;
  v_phone text;
  v_timezone text;
  v_limit bigint;
begin
  select b.tier, b.enterprise_limits, b.phone, b.timezone
  into v_tier, v_ent, v_phone, v_timezone
  from public.businesses b
  where b.id = p_business_id;

  if v_tier is null then
    return null;
  end if;

  v_limit := public.monthly_sms_cap_for_business(v_tier, v_ent);

  if v_tier <> 'enterprise'
     and public.business_phone_country(v_phone, v_timezone) = 'MX' then
    v_limit := least(coalesce(v_limit, 100::bigint), 100::bigint);
  end if;

  return v_limit;
end;
$function$;

-- grants: none (sms_meter_position): security definer helper, called only from the allowance meter
-- Position of the current SMS window. untracked is date-bucket usage that
-- has no charge (older sends, or a seeded daily_usage row). The end date is
-- included because the hours before the anchor on the renewal date are still
-- this window. Timestamp filters then keep only charges inside
-- [window_start, window_end). Charges on the anchor morning of the start
-- date belong to the previous window and are removed from this one even
-- though their usage_date equals the new window's date.
create or replace function public.sms_meter_position(p_business_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_start timestamptz;
  v_end timestamptz;
  v_start_date date;
  v_end_date date;
  v_daily numeric;
  v_on_dates numeric;
  v_charge_units numeric;
  v_charge_plan numeric;
  v_charge_pack numeric;
  v_charge_over numeric;
  v_cap bigint;
begin
  select b.window_start, b.window_end
  into v_start, v_end
  from public.billing_window_bounds(p_business_id) b;

  v_start_date := (v_start at time zone 'utc')::date;
  v_end_date := (v_end at time zone 'utc')::date;
  v_cap := public.sms_effective_cap(p_business_id);

  select coalesce(sum(du.sms_text_units), 0)
  into v_daily
  from public.daily_usage du
  where du.business_id = p_business_id
    and du.usage_date >= v_start_date
    and du.usage_date <= v_end_date;

  select
    coalesce(sum(c.units), 0),
    coalesce(sum(c.units) filter (
      where c.created_at >= v_start and c.created_at < v_end
    ), 0),
    coalesce(sum(c.plan_units) filter (
      where c.created_at >= v_start and c.created_at < v_end
    ), 0),
    coalesce(sum(c.units - c.plan_units - c.overage_units) filter (
      where c.created_at >= v_start and c.created_at < v_end
    ), 0),
    coalesce(sum(c.overage_units) filter (
      where c.created_at >= v_start and c.created_at < v_end
    ), 0)
  into v_on_dates, v_charge_units, v_charge_plan, v_charge_pack, v_charge_over
  from public.usage_meter_charges c
  where c.business_id = p_business_id
    and c.resource = 'sms'
    and c.status = 'settled'
    and (c.created_at at time zone 'utc')::date >= v_start_date
    and (c.created_at at time zone 'utc')::date <= v_end_date;

  return jsonb_build_object(
    'window_start', v_start,
    'window_end', v_end,
    'window_start_date', v_start_date,
    'plan_cap', v_cap,
    'untracked', greatest(0, v_daily - v_on_dates),
    'charge_units', v_charge_units,
    'charge_plan', v_charge_plan,
    'charge_pack', v_charge_pack,
    'charge_over', v_charge_over
  );
end;
$function$;

-- grants: none (sms_commit_meter): security definer helper, called only from try_reserve and the operational meter
create or replace function public.sms_commit_meter(
  p_business_id uuid,
  p_text_units numeric,
  p_mode text
)
returns jsonb
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_tier text;
  v_units numeric;
  v_pos jsonb;
  v_cap numeric;
  v_untracked numeric;
  v_plan_used numeric;
  v_room numeric;
  v_plan numeric;
  v_rest numeric;
  v_left numeric;
  v_overage numeric;
  v_pack numeric;
  v_take numeric;
  v_debits jsonb := '[]'::jsonb;
  v_source text;
  v_charge_id uuid;
  v_start timestamptz;
  v_start_date date;
  v_today date;
  gr record;
begin
  v_units := greatest(1, coalesce(p_text_units, 1));
  v_today := (now() at time zone 'utc')::date;

  select b.tier
  into v_tier
  from public.businesses b
  where b.id = p_business_id
  for update;

  if v_tier is null then
    return jsonb_build_object('ok', false, 'reason', 'no_business', 'counted', false);
  end if;

  v_pos := public.sms_meter_position(p_business_id);
  v_start := (v_pos->>'window_start')::timestamptz;
  v_start_date := (v_pos->>'window_start_date')::date;
  v_untracked := (v_pos->>'untracked')::numeric;
  v_cap := nullif(v_pos->>'plan_cap', '')::numeric;

  if v_cap is null then
    v_plan := v_units;
    v_pack := 0;
    v_overage := 0;
    v_source := 'plan';
  else
    v_plan_used := least(v_untracked, v_cap) + (v_pos->>'charge_plan')::numeric;
    v_room := greatest(0, v_cap - v_plan_used);
    v_plan := least(v_units, v_room);
    v_rest := v_units - v_plan;
    v_left := v_rest;

    if v_left > 0 then
      for gr in
        select g.id, g.texts_remaining
        from public.sms_bonus_grants g
        where g.business_id = p_business_id
          and g.voided_at is null
          and (g.expires_at is null or g.expires_at > now())
          and g.texts_remaining > 0
        order by g.purchased_at asc, g.id asc
        for update
      loop
        exit when v_left <= 0.000001;
        v_take := least(v_left, gr.texts_remaining);
        if v_take <= 0 then
          continue;
        end if;
        v_debits := v_debits || jsonb_build_array(
          jsonb_build_object('grant_id', gr.id, 'units', v_take)
        );
        v_left := v_left - v_take;
      end loop;
    end if;

    if v_left <= 0.000001 then
      v_left := 0;
    end if;

    if v_left > 0 and p_mode = 'refuse' then
      return jsonb_build_object(
        'ok', false,
        'counted', false,
        'reason', 'monthly_sms_limit',
        'window_start', v_start_date
      );
    end if;

    v_overage := v_left;
    v_pack := v_rest - v_overage;

    if v_pack > 0 and v_plan = 0 and v_overage = 0 then
      v_source := 'bonus';
    elsif v_plan > 0 and v_pack = 0 and v_overage = 0 then
      v_source := 'plan';
    elsif v_overage > 0 and v_plan = 0 and v_pack = 0 then
      v_source := 'overage';
    else
      v_source := 'split';
    end if;

    for gr in
      select (value->>'grant_id')::uuid as grant_id, (value->>'units')::numeric as units
      from jsonb_array_elements(v_debits)
    loop
      update public.sms_bonus_grants g
      set texts_remaining = g.texts_remaining - gr.units
      where g.id = gr.grant_id
        and g.business_id = p_business_id;
    end loop;
  end if;

  insert into public.usage_meter_charges (
    business_id, resource, window_start, units, plan_units, overage_units,
    grant_debits, source
  ) values (
    p_business_id, 'sms', v_start, v_units, v_plan, v_overage, v_debits,
    case when p_mode = 'refuse' then 'reserve' else 'operational' end
  )
  returning id into v_charge_id;

  insert into public.daily_usage (
    business_id, usage_date, voice_minutes_used, sms_sent, sms_text_units,
    calls_made, peak_concurrent_calls, updated_at
  ) values (
    p_business_id, v_today, 0, 1, v_units, 0, 0, now()
  )
  on conflict (business_id, usage_date) do update set
    sms_sent = public.daily_usage.sms_sent + 1,
    sms_text_units = public.daily_usage.sms_text_units + excluded.sms_text_units,
    updated_at = now();

  return jsonb_build_object(
    'ok', true,
    'counted', true,
    'source', v_source,
    'charge_id', v_charge_id,
    'plan_units', v_plan,
    'pack_units', v_pack,
    'overage_units', v_overage,
    'text_units', v_units,
    'window_start', v_start_date,
    'grant_debits', v_debits
  );
end;
$function$;

-- try_reserve_sms_outbound_slot: destination gate, then the shared commit.
create or replace function public.try_reserve_sms_outbound_slot(
  p_business_id uuid,
  p_text_units numeric default 1,
  p_destination_e164 text default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_commit jsonb;
  v_dest_country text;
  v_new_country boolean := false;
  v_denylist text[] := array['CU', 'KP', 'SO', 'SL', 'GN', 'GW', 'ST'];
begin
  if p_destination_e164 is not null then
    v_dest_country := public.sms_destination_country(p_destination_e164);
    if v_dest_country is null then
      return jsonb_build_object('ok', false, 'reason', 'destination_unknown');
    end if;
    if v_dest_country = any (v_denylist) then
      return jsonb_build_object('ok', false, 'reason', 'destination_blocked');
    end if;
    if v_dest_country not in ('US', 'CA') then
      if (
        select count(*)
        from public.sms_destination_events e
        where e.business_id = p_business_id
          and e.country = v_dest_country
          and e.sent_at > now() - interval '1 hour'
      ) >= 20 then
        return jsonb_build_object(
          'ok', false,
          'reason', 'destination_velocity',
          'destination_country', v_dest_country
        );
      end if;
      if v_dest_country <> 'MX' then
        v_new_country := not exists (
          select 1
          from public.sms_destination_events e
          where e.business_id = p_business_id
            and e.country = v_dest_country
        );
      end if;
    end if;
  end if;

  v_commit := public.sms_commit_meter(p_business_id, p_text_units, 'refuse');
  if coalesce((v_commit->>'ok')::boolean, false) is not true then
    return v_commit;
  end if;

  if v_dest_country is not null and v_dest_country not in ('US', 'CA') then
    insert into public.sms_destination_events (business_id, country)
    values (p_business_id, v_dest_country);
    if v_new_country then
      insert into public.system_logs (business_id, source, level, event, message, payload)
      values (
        p_business_id,
        'sms_meter',
        'warn',
        'sms_first_send_to_country',
        'First outbound SMS to a new destination country: ' || v_dest_country,
        jsonb_build_object('country', v_dest_country)
      );
    end if;
  end if;

  return v_commit || jsonb_build_object(
    'destination_country', v_dest_country,
    'new_destination_country', v_new_country
  );
end;
$function$;

create or replace function public.meter_sms_operational_send(
  p_business_id uuid,
  p_text_units numeric default 1
)
returns jsonb
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_commit jsonb;
begin
  v_commit := public.sms_commit_meter(p_business_id, p_text_units, 'overage');
  if coalesce((v_commit->>'counted')::boolean, false) is not true then
    return jsonb_build_object(
      'counted', false,
      'reason', coalesce(v_commit->>'reason', 'not_counted')
    );
  end if;
  return v_commit;
end;
$function$;

drop function if exists public.release_sms_outbound_slot(uuid, boolean, numeric);

create or replace function public.release_sms_outbound_slot(
  p_business_id uuid,
  p_refund_bonus boolean default false,
  p_text_units numeric default 1,
  p_charge_id uuid default null
)
returns void
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_units numeric := greatest(1, coalesce(p_text_units, 1));
  v_today date := (now() at time zone 'utc')::date;
  v_charge_date date;
  v_charge public.usage_meter_charges%rowtype;
  v_updated int;
  elem record;
begin
  if p_charge_id is null then
    select c.id
    into p_charge_id
    from public.usage_meter_charges c
    where c.business_id = p_business_id
      and c.resource = 'sms'
      and c.status = 'settled'
      and c.units = v_units
    order by c.created_at desc
    limit 1;
  end if;

  if p_charge_id is not null then
    select *
    into v_charge
    from public.usage_meter_charges c
    where c.id = p_charge_id
      and c.business_id = p_business_id
      and c.resource = 'sms'
      and c.status = 'settled'
    for update;

    if found then
      for elem in
        select (value->>'grant_id')::uuid as grant_id, (value->>'units')::numeric as units
        from jsonb_array_elements(v_charge.grant_debits)
      loop
        update public.sms_bonus_grants g
        set texts_remaining = least(
          g.texts_purchased,
          g.texts_remaining + elem.units
        )
        where g.id = elem.grant_id
          and g.business_id = p_business_id;
      end loop;

      -- Decrement the day the charge was written. A release after UTC
      -- midnight must not take the units off today's row when today
      -- already has its own sends.
      v_charge_date := (v_charge.created_at at time zone 'utc')::date;
      update public.daily_usage du
      set
        sms_sent = greatest(0, du.sms_sent - 1),
        sms_text_units = greatest(0, du.sms_text_units - v_charge.units),
        updated_at = now()
      where du.business_id = p_business_id
        and du.usage_date = v_charge_date
        and du.sms_sent > 0;
      get diagnostics v_updated = row_count;

      if v_updated = 0 then
        update public.daily_usage du
        set
          sms_sent = greatest(0, du.sms_sent - 1),
          sms_text_units = greatest(0, du.sms_text_units - v_charge.units),
          updated_at = now()
        where du.ctid = (
          select ctid
          from public.daily_usage
          where business_id = p_business_id
            and sms_sent > 0
            and usage_date >= v_today - 2
          order by usage_date desc
          limit 1
          for update
        );
      end if;

      update public.usage_meter_charges
      set status = 'refunded', refunded_at = now()
      where id = v_charge.id;
      return;
    end if;
  end if;

  -- No charge row (a send metered before this table existed). Keep the old
  -- shape so a release still undoes the ledger. Bonus goes back to the
  -- earliest-expiring grant only in that legacy case.
  update public.daily_usage du
  set
    sms_sent = greatest(0, du.sms_sent - 1),
    sms_text_units = greatest(0, du.sms_text_units - v_units),
    updated_at = now()
  where du.business_id = p_business_id
    and du.usage_date = v_today
    and du.sms_sent > 0;
  get diagnostics v_updated = row_count;

  if v_updated = 0 then
    update public.daily_usage du
    set
      sms_sent = greatest(0, du.sms_sent - 1),
      sms_text_units = greatest(0, du.sms_text_units - v_units),
      updated_at = now()
    where du.ctid = (
      select ctid
      from public.daily_usage
      where business_id = p_business_id
        and sms_sent > 0
        and usage_date >= v_today - 2
      order by usage_date desc
      limit 1
      for update
    );
  end if;

  if p_refund_bonus then
    update public.sms_bonus_grants g
    set texts_remaining = least(g.texts_purchased, g.texts_remaining + round(v_units))
    where g.id = (
      select g2.id
      from public.sms_bonus_grants g2
      where g2.business_id = p_business_id
        and g2.voided_at is null
        and (g2.expires_at is null or g2.expires_at > now())
      order by g2.purchased_at asc, g2.id asc
      limit 1
      for update
    );
  end if;
end;
$function$;

grant execute on function public.try_reserve_sms_outbound_slot(uuid, numeric, text) to service_role;
grant execute on function public.meter_sms_operational_send(uuid, numeric) to service_role;
grant execute on function public.release_sms_outbound_slot(uuid, boolean, numeric, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- Shared read
-- ---------------------------------------------------------------------------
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

    select coalesce(sum(g.credit_micros), 0)
    into v_credit
    from public.chat_spend_credit_grants g
    where g.business_id = p_business_id
      and g.voided_at is null
      and g.credit_micros > 0
      and (g.expires_at is null or g.expires_at > now());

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

create or replace function public.sms_billing_window_usage(p_business_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_snap jsonb;
  v_start date;
  v_sms bigint;
  v_calls bigint;
begin
  v_snap := public.usage_allowance_snapshot(p_business_id, 'sms');
  v_start := (v_snap->>'window_start')::date;

  select
    coalesce(sum(du.sms_sent), 0)::bigint,
    coalesce(sum(du.calls_made), 0)::bigint
  into v_sms, v_calls
  from public.daily_usage du
  where du.business_id = p_business_id
    and du.usage_date >= v_start;

  return v_snap || jsonb_build_object(
    'window_start', v_start,
    'sms_sent', v_sms,
    'sms_text_units', coalesce((v_snap->>'sent_units')::numeric, 0),
    'calls_made', v_calls
  );
end;
$function$;

grant execute on function public.sms_billing_window_usage(uuid) to service_role;

drop function if exists public.sms_bonus_texts_remaining(uuid);

create or replace function public.sms_bonus_texts_remaining(p_business_id uuid)
returns numeric
language sql
stable
security definer
set search_path to 'pg_catalog', 'public'
as $function$
  select coalesce(sum(g.texts_remaining), 0)
  from public.sms_bonus_grants g
  where g.business_id = p_business_id
    and g.voided_at is null
    and (g.expires_at is null or g.expires_at > now());
$function$;

grant execute on function public.sms_bonus_texts_remaining(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- Chat: null expiry is "does not expire", pay down prior windows, attribute
-- ---------------------------------------------------------------------------
create or replace function public.chat_active_credit_micros(p_business_id uuid)
returns bigint
language sql
stable
security definer
set search_path to 'pg_catalog', 'public'
as $function$
  select coalesce(sum(g.credit_micros), 0)::bigint
  from public.chat_spend_credit_grants g
  where g.business_id = p_business_id
    and g.voided_at is null
    and g.credit_micros > 0
    and (g.expires_at is null or g.expires_at > now());
$function$;

grant execute on function public.chat_active_credit_micros(uuid) to service_role;

-- grants: none (chat_pay_down_prior_overflow): security definer helper, called only from apply_chat_credit_grant_from_checkout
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
    select coalesce(sum((e->>'units')::numeric), 0)
    into v_paid
    from public.usage_meter_charges c
    cross join lateral jsonb_array_elements(c.grant_debits) e
    where c.business_id = p_business_id
      and c.resource = 'chat'
      and c.status = 'settled'
      and c.source = 'overflow_paydown'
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

-- grants: none (chat_attribute_increment): security definer helper, called only from the chat spend RPCs
create or replace function public.chat_attribute_increment(
  p_business_id uuid,
  p_period_start timestamptz,
  p_cost_micros bigint,
  p_cap_micros bigint
)
returns void
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_credit bigint;
  v_base numeric;
  v_tier text;
  v_prev numeric;
  v_plan numeric;
  v_left numeric;
  v_take numeric;
  v_room numeric;
  v_already numeric;
  v_debits jsonb := '[]'::jsonb;
  v_overage numeric;
  gr record;
begin
  if coalesce(p_cost_micros, 0) <= 0 then
    return;
  end if;

  v_credit := public.chat_active_credit_micros(p_business_id);
  v_base := p_cap_micros - v_credit;
  if v_base <= 0 then
    select b.tier into v_tier from public.businesses b where b.id = p_business_id;
    v_base := case when v_tier = 'starter' then 5000000 else 10000000 end;
  end if;

  select coalesce(s.spend_micros, 0) - p_cost_micros
  into v_prev
  from public.owner_chat_model_spend s
  where s.business_id = p_business_id
    and s.period_start = p_period_start;
  v_prev := greatest(0, coalesce(v_prev, 0));

  v_plan := least(p_cost_micros::numeric, greatest(0, v_base - least(v_prev, v_base)));
  v_left := p_cost_micros::numeric - v_plan;

  if v_left > 0 then
    for gr in
      select g.id, g.credit_micros
      from public.chat_spend_credit_grants g
      where g.business_id = p_business_id
        and g.voided_at is null
        and g.credit_micros > 0
        and (g.expires_at is null or g.expires_at > now())
      order by g.purchased_at asc, g.id asc
      for update
    loop
      exit when v_left <= 0;
      select coalesce(sum((e->>'units')::numeric), 0)
      into v_already
      from public.usage_meter_charges c
      cross join lateral jsonb_array_elements(c.grant_debits) e
      where c.business_id = p_business_id
        and c.resource = 'chat'
        and c.status = 'settled'
        and c.source <> 'overflow_paydown'
        and (e->>'grant_id')::uuid = gr.id;

      v_room := greatest(0, gr.credit_micros - v_already);
      v_take := least(v_left, v_room);
      if v_take <= 0 then
        continue;
      end if;
      v_debits := v_debits || jsonb_build_array(
        jsonb_build_object('grant_id', gr.id, 'units', v_take)
      );
      v_left := v_left - v_take;
    end loop;
  end if;

  v_overage := greatest(0, v_left);
  insert into public.usage_meter_charges (
    business_id, resource, window_start, units, plan_units, overage_units,
    grant_debits, source
  ) values (
    p_business_id,
    'chat',
    p_period_start,
    p_cost_micros,
    v_plan,
    v_overage,
    v_debits,
    'spend'
  );
end;
$function$;

create or replace function public.apply_chat_credit_grant_from_checkout(
  p_business_id uuid,
  p_checkout_session_id text,
  p_credit_micros bigint,
  p_expires_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_id uuid;
  v_micros bigint := greatest(0, p_credit_micros);
begin
  if p_checkout_session_id is null or length(trim(p_checkout_session_id)) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'missing_session_id');
  end if;
  if v_micros <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_credit');
  end if;

  if not exists (
    select 1
    from subscriptions s
    where s.business_id = p_business_id
      and s.status = 'active'
      and s.stripe_subscription_id is not null
  ) then
    return jsonb_build_object('ok', false, 'reason', 'no_active_subscription');
  end if;

  insert into chat_spend_credit_grants (
    business_id,
    stripe_checkout_session_id,
    credit_micros_purchased,
    credit_micros,
    expires_at
  )
  -- p_expires_at is ignored. Additional packs do not expire.
  values (p_business_id, trim(p_checkout_session_id), v_micros, v_micros, null)
  on conflict (stripe_checkout_session_id) do nothing
  returning id into v_id;

  if v_id is not null then
    -- Prior windows first. What remains is the current cap. A replay must
    -- not pay the overflow down twice, so this runs only for a new row.
    perform public.chat_pay_down_prior_overflow(p_business_id, v_id);
    perform public.owner_chat_release_fuse_after_credit_pack(p_business_id);
    return jsonb_build_object('ok', true, 'grant_id', v_id, 'duplicate', false);
  end if;

  select id into v_id
  from chat_spend_credit_grants
  where stripe_checkout_session_id = trim(p_checkout_session_id)
  limit 1;

  return jsonb_build_object('ok', true, 'grant_id', v_id, 'duplicate', true);
end;
$function$;

grant execute on function public.apply_chat_credit_grant_from_checkout(uuid, text, bigint, timestamptz) to service_role;

create or replace function public.owner_chat_record_spend(
  p_business_id uuid,
  p_period_start timestamptz,
  p_cost_micros bigint,
  p_cap_micros bigint,
  p_model text default null,
  p_surface text default null,
  p_prompt_tokens bigint default 0,
  p_output_tokens bigint default 0,
  p_prompt_audio_tokens bigint default 0,
  p_output_audio_tokens bigint default 0,
  p_pricing_source text default 'exact'
)
returns table (spend_micros bigint, turn_count integer, fuse_newly_tripped boolean)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_was_tripped boolean;
  v_new_total bigint;
  v_new_count integer;
  v_now_tripped boolean;
begin
  perform pg_advisory_xact_lock(hashtext(p_business_id::text));

  insert into owner_chat_model_spend (business_id, period_start, spend_micros, turn_count, updated_at)
  values (p_business_id, p_period_start, greatest(p_cost_micros, 0), 1, now())
  on conflict (business_id, period_start) do update
    set spend_micros = owner_chat_model_spend.spend_micros + greatest(p_cost_micros, 0),
        turn_count = owner_chat_model_spend.turn_count + 1,
        updated_at = now()
  returning
    owner_chat_model_spend.spend_micros,
    owner_chat_model_spend.turn_count,
    (owner_chat_model_spend.fuse_tripped_at is not null)
  into v_new_total, v_new_count, v_was_tripped;

  if greatest(p_cost_micros, 0) > 0 then
    perform public.chat_attribute_increment(
      p_business_id,
      p_period_start,
      greatest(p_cost_micros, 0),
      p_cap_micros
    );
  end if;

  v_now_tripped := public.owner_chat_sync_spend_fuse(
    p_business_id,
    p_period_start,
    v_new_total - greatest(p_cost_micros, 0),
    v_new_total,
    p_cap_micros,
    coalesce(v_was_tripped, false)
  );

  if p_model is not null and greatest(p_cost_micros, 0) > 0 then
    insert into gemini_spend_events (
      business_id, surface, model,
      prompt_tokens, output_tokens, prompt_audio_tokens, output_audio_tokens,
      cost_micros, pricing_source
    ) values (
      p_business_id, coalesce(p_surface, 'unknown'), p_model,
      greatest(coalesce(p_prompt_tokens, 0), 0),
      greatest(coalesce(p_output_tokens, 0), 0),
      greatest(coalesce(p_prompt_audio_tokens, 0), 0),
      greatest(coalesce(p_output_audio_tokens, 0), 0),
      greatest(p_cost_micros, 0),
      case when p_pricing_source in ('exact', 'estimate', 'override')
           then p_pricing_source else 'exact' end
    );
  end if;

  spend_micros := v_new_total;
  turn_count := v_new_count;
  fuse_newly_tripped := v_now_tripped;
  return next;
end;
$function$;

grant execute on function public.owner_chat_record_spend(uuid, timestamptz, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text) to service_role;

create or replace function public.owner_chat_ai_settle(
  p_business_id uuid,
  p_period_start timestamptz,
  p_call_control_id text,
  p_actual_micros bigint,
  p_cap_micros bigint,
  p_model text default null,
  p_surface text default null,
  p_prompt_tokens bigint default 0,
  p_output_tokens bigint default 0,
  p_prompt_audio_tokens bigint default 0,
  p_output_audio_tokens bigint default 0,
  p_pricing_source text default 'exact'
)
returns table (spend_micros bigint, fuse_newly_tripped boolean)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_was_tripped boolean;
  v_new_total bigint;
  v_now_tripped boolean;
begin
  perform pg_advisory_xact_lock(hashtext(p_business_id::text));

  update owner_chat_spend_reservations
    set state = 'settled', reserved_micros = 0, updated_at = now()
    where call_control_id = p_call_control_id;

  if coalesce(p_actual_micros, 0) <= 0 then
    select coalesce(s.spend_micros, 0), (s.fuse_tripped_at is not null)
      into v_new_total, v_was_tripped
      from owner_chat_model_spend s
      where s.business_id = p_business_id and s.period_start = p_period_start;
    v_new_total := coalesce(v_new_total, 0);
    if v_was_tripped and v_new_total < p_cap_micros then
      perform public.owner_chat_sync_spend_fuse(
        p_business_id,
        p_period_start,
        v_new_total,
        v_new_total,
        p_cap_micros,
        true
      );
    end if;
    spend_micros := v_new_total;
    fuse_newly_tripped := false;
    return next;
    return;
  end if;

  insert into owner_chat_model_spend (business_id, period_start, spend_micros, turn_count, updated_at)
  values (p_business_id, p_period_start, p_actual_micros, 1, now())
  on conflict (business_id, period_start) do update
    set spend_micros = owner_chat_model_spend.spend_micros + p_actual_micros,
        turn_count = owner_chat_model_spend.turn_count + 1,
        updated_at = now()
  returning
    owner_chat_model_spend.spend_micros,
    (owner_chat_model_spend.fuse_tripped_at is not null)
  into v_new_total, v_was_tripped;

  perform public.chat_attribute_increment(
    p_business_id,
    p_period_start,
    p_actual_micros,
    p_cap_micros
  );

  v_now_tripped := public.owner_chat_sync_spend_fuse(
    p_business_id,
    p_period_start,
    v_new_total - p_actual_micros,
    v_new_total,
    p_cap_micros,
    coalesce(v_was_tripped, false)
  );

  if p_model is not null then
    insert into gemini_spend_events (
      business_id, surface, model,
      prompt_tokens, output_tokens, prompt_audio_tokens, output_audio_tokens,
      cost_micros, pricing_source
    ) values (
      p_business_id, coalesce(p_surface, 'vps_voice_live'), p_model,
      greatest(coalesce(p_prompt_tokens, 0), 0),
      greatest(coalesce(p_output_tokens, 0), 0),
      greatest(coalesce(p_prompt_audio_tokens, 0), 0),
      greatest(coalesce(p_output_audio_tokens, 0), 0),
      p_actual_micros,
      case when p_pricing_source in ('exact', 'estimate', 'override')
           then p_pricing_source else 'exact' end
    );
  end if;

  spend_micros := v_new_total;
  fuse_newly_tripped := v_now_tripped;
  return next;
end;
$function$;

grant execute on function public.owner_chat_ai_settle(uuid, timestamptz, text, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text) to service_role;

-- ---------------------------------------------------------------------------
-- Copy the charge split onto sms_outbound_log when the writer has the id
-- ---------------------------------------------------------------------------
-- grants: none (sms_outbound_log_apply_meter): trigger function, never called as an RPC
create or replace function public.sms_outbound_log_apply_meter()
returns trigger
language plpgsql
security definer
set search_path to 'pg_catalog', 'public'
as $function$
declare
  c public.usage_meter_charges%rowtype;
begin
  if new.meter_charge_id is null then
    return new;
  end if;
  select * into c from public.usage_meter_charges where id = new.meter_charge_id;
  if not found then
    return new;
  end if;
  new.text_units := c.units;
  new.plan_units := c.plan_units;
  new.overage_units := c.overage_units;
  new.pack_units := greatest(0, c.units - c.plan_units - c.overage_units);
  return new;
end;
$function$;

drop trigger if exists sms_outbound_log_apply_meter on public.sms_outbound_log;
create trigger sms_outbound_log_apply_meter
  before insert or update of meter_charge_id on public.sms_outbound_log
  for each row execute function public.sms_outbound_log_apply_meter();
