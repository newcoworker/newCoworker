-- Booking capacity: staff and equipment, platform-wide.
--
-- Borrowed from BizBlasts, which already books this way:
--   * staff_members + services_staff_members: a person can hold one
--     appointment at a time (AvailabilityService#booking_conflict_exists?).
--   * services.spots / max_bookings: the same offering can be sold N times
--     in one slot (experience services).
--   * products.rental_quantity_available: identical equipment is a counted
--     pool, and overlapping bookings consume it (RentalAvailabilityService).
--   * external calendar conflicts block the staff member they belong to,
--     not the whole catalog (fetch_external_calendar_conflicts).
--
-- A meeting with no requirements keeps today's rule: one booking occupies
-- the slot, and Google/Microsoft free/busy still decides. A meeting that
-- names resources is limited by those quantities instead. Our own calendar
-- events are not a second copy of that count: the hold rows are. An event
-- we did not write (the owner's own busy time) still blocks the location,
-- and a staff member's own calendar blocks only that person.
--
-- A business may have more than one booking page (two brands, one
-- coworker). The original page stays is_primary so every existing reader
-- of "the" page keeps working. Meeting types point at a page so each link
-- shows only that brand's services.

alter table public.booking_pages
  add column if not exists is_primary boolean not null default false,
  add column if not exists brand_name text;

-- One page per business today, so this marks that page primary.
update public.booking_pages
set is_primary = true
where is_primary = false;

create unique index if not exists uq_booking_pages_one_primary
  on public.booking_pages (business_id)
  where is_primary;

drop index if exists public.uq_booking_pages_business;

alter table public.booking_pages
  drop constraint if exists booking_pages_brand_name_len_chk,
  add constraint booking_pages_brand_name_len_chk
    check (brand_name is null or char_length(brand_name) between 1 and 80)
    not valid;

alter table public.booking_meeting_types
  add column if not exists page_id uuid
    references public.booking_pages(id) on delete cascade;

update public.booking_meeting_types t
set page_id = p.id
from public.booking_pages p
where p.business_id = t.business_id
  and p.is_primary
  and t.page_id is null;

create index if not exists idx_booking_meeting_types_page
  on public.booking_meeting_types (page_id);

create table if not exists public.booking_resources (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  -- equipment: a counted pool (5 red-light beds). staff: a person, or a
  -- pool of interchangeable people when employee_id is null.
  kind text not null,
  quantity integer not null,
  employee_id uuid references public.ai_flow_team_members(id) on delete set null,
  -- Integrations busy-source ref. When set, that account's busy time
  -- blocks this resource only, not every service.
  calendar_ref text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint booking_resources_kind_chk check (kind in ('equipment', 'staff')),
  constraint booking_resources_quantity_chk check (quantity between 1 and 500),
  constraint booking_resources_name_len_chk check (char_length(name) between 1 and 80),
  -- A linked employee is one person. A pool (no employee) carries the count.
  constraint booking_resources_named_staff_qty_chk
    check (employee_id is null or (kind = 'staff' and quantity = 1)),
  constraint booking_resources_equipment_unlinked_chk
    check (kind <> 'equipment' or employee_id is null)
);

create unique index if not exists uq_booking_resources_business_name
  on public.booking_resources (business_id, lower(name));

create index if not exists idx_booking_resources_business
  on public.booking_resources (business_id);

alter table public.booking_resources enable row level security;

grant select, insert, update, delete on table public.booking_resources to service_role;

create table if not exists public.booking_service_requirements (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  meeting_type_id uuid not null references public.booking_meeting_types(id) on delete cascade,
  resource_id uuid not null references public.booking_resources(id) on delete cascade,
  quantity integer not null,
  created_at timestamptz not null default now(),
  constraint booking_service_requirements_quantity_chk check (quantity between 1 and 500)
);

create unique index if not exists uq_booking_service_requirements_pair
  on public.booking_service_requirements (meeting_type_id, resource_id);

create index if not exists idx_booking_service_requirements_resource
  on public.booking_service_requirements (resource_id);

alter table public.booking_service_requirements enable row level security;

grant select, insert, update, delete on table public.booking_service_requirements to service_role;

create table if not exists public.booking_resource_holds (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  dedupe_id uuid not null references public.calendar_booking_dedupe(id) on delete cascade,
  resource_id uuid not null references public.booking_resources(id) on delete cascade,
  quantity integer not null,
  start_at timestamptz not null,
  end_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint booking_resource_holds_quantity_chk check (quantity between 1 and 500),
  constraint booking_resource_holds_window_chk check (end_at > start_at)
);

create index if not exists idx_booking_resource_holds_resource_window
  on public.booking_resource_holds (resource_id, start_at, end_at);

create index if not exists idx_booking_resource_holds_dedupe
  on public.booking_resource_holds (dedupe_id);

alter table public.booking_resource_holds enable row level security;

grant select, insert, update, delete on table public.booking_resource_holds to service_role;

-- Claim the resources a meeting needs for [p_start, p_end). Locks the
-- resource rows so two visitors cannot both take the last machine.
-- No requirements: stamps the meeting on the ledger and inserts nothing,
-- which is how a page without this feature keeps booking.
create or replace function public.claim_booking_resource_holds(
  p_business_id uuid,
  p_dedupe_id uuid,
  p_meeting_type_id uuid,
  p_start timestamptz,
  p_end timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_meeting_business uuid;
  v_short_name text;
begin
  if p_end <= p_start then
    return jsonb_build_object('ok', false, 'reason', 'invalid_window');
  end if;

  select business_id into v_meeting_business
  from public.booking_meeting_types
  where id = p_meeting_type_id;

  if v_meeting_business is null or v_meeting_business <> p_business_id then
    return jsonb_build_object('ok', false, 'reason', 'unknown_meeting');
  end if;

  if not exists (
    select 1 from public.calendar_booking_dedupe
    where id = p_dedupe_id and business_id = p_business_id
  ) then
    return jsonb_build_object('ok', false, 'reason', 'missing_booking');
  end if;

  update public.calendar_booking_dedupe
  set meeting_type_id = p_meeting_type_id
  where id = p_dedupe_id;

  -- Lock every resource this meeting names, in id order, so two claims
  -- that share a machine cannot deadlock.
  perform 1
  from public.booking_resources r
  where r.id in (
    select q.resource_id
    from public.booking_service_requirements q
    where q.meeting_type_id = p_meeting_type_id
  )
  order by r.id
  for update;

  select r.name
  into v_short_name
  from public.booking_service_requirements q
  join public.booking_resources r on r.id = q.resource_id
  where q.meeting_type_id = p_meeting_type_id
    and (
      r.active = false
      or r.business_id <> p_business_id
      or q.quantity > r.quantity
      or q.quantity + coalesce((
        select sum(h.quantity)
        from public.booking_resource_holds h
        where h.resource_id = r.id
          and h.dedupe_id <> p_dedupe_id
          and h.start_at < p_end
          and h.end_at > p_start
      ), 0) > r.quantity
    )
  order by r.name
  limit 1;

  if v_short_name is not null then
    return jsonb_build_object(
      'ok', false,
      'reason', 'resource_short',
      'resource', v_short_name
    );
  end if;

  delete from public.booking_resource_holds where dedupe_id = p_dedupe_id;

  insert into public.booking_resource_holds (
    business_id, dedupe_id, resource_id, quantity, start_at, end_at
  )
  select p_business_id, p_dedupe_id, q.resource_id, q.quantity, p_start, p_end
  from public.booking_service_requirements q
  where q.meeting_type_id = p_meeting_type_id;

  return jsonb_build_object(
    'ok', true,
    'constrained', exists (
      select 1 from public.booking_service_requirements
      where meeting_type_id = p_meeting_type_id
    )
  );
end;
$$;

grant execute on function public.claim_booking_resource_holds(uuid, uuid, uuid, timestamptz, timestamptz)
  to service_role;

-- Move an existing booking's holds onto a new window, refusing when the
-- new window does not have the quantity. A booking with no holds is a
-- no-op so unconstrained meetings reschedule exactly as before.
create or replace function public.move_booking_resource_holds(
  p_dedupe_id uuid,
  p_start timestamptz,
  p_end timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_short_name text;
begin
  if p_end <= p_start then
    return jsonb_build_object('ok', false, 'reason', 'invalid_window');
  end if;

  if not exists (
    select 1 from public.booking_resource_holds where dedupe_id = p_dedupe_id
  ) then
    return jsonb_build_object('ok', true, 'constrained', false);
  end if;

  perform 1
  from public.booking_resources r
  where r.id in (
    select h.resource_id from public.booking_resource_holds h
    where h.dedupe_id = p_dedupe_id
  )
  order by r.id
  for update;

  select r.name
  into v_short_name
  from public.booking_resource_holds mine
  join public.booking_resources r on r.id = mine.resource_id
  where mine.dedupe_id = p_dedupe_id
    and (
      r.active = false
      or mine.quantity + coalesce((
        select sum(h.quantity)
        from public.booking_resource_holds h
        where h.resource_id = r.id
          and h.dedupe_id <> p_dedupe_id
          and h.start_at < p_end
          and h.end_at > p_start
      ), 0) > r.quantity
    )
  order by r.name
  limit 1;

  if v_short_name is not null then
    return jsonb_build_object(
      'ok', false,
      'reason', 'resource_short',
      'resource', v_short_name
    );
  end if;

  update public.booking_resource_holds
  set start_at = p_start, end_at = p_end
  where dedupe_id = p_dedupe_id;

  return jsonb_build_object('ok', true, 'constrained', true);
end;
$$;

grant execute on function public.move_booking_resource_holds(uuid, timestamptz, timestamptz)
  to service_role;
