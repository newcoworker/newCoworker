-- Replace one business's iCal busy rows in one transaction.
--
-- The previous app path deleted every iCal row, then inserted the new set
-- as separate calls. A failure in the middle left booked times looking free.
-- This function loads the new set first. Only then does it remove rows that
-- are absent from that set and upsert the rest. A failure rolls the removal
-- back, so the previous rows stay.
--
-- The caller sends at most 1000 rows and unique external ids. Visits that
-- have not ended come first. distinct on is a backstop so a repeated id
-- cannot abort the write.

create or replace function public.replace_setmore_ical_blocks(
  p_business_id uuid,
  p_blocks jsonb
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if p_blocks is null or pg_catalog.jsonb_typeof(p_blocks) <> 'array' then
    raise exception 'setmore ical blocks must be a json array';
  end if;

  create temporary table setmore_ical_incoming (
    external_id text primary key,
    status text not null,
    starts_at timestamptz not null,
    ends_at timestamptz not null,
    title text,
    customer_name text,
    customer_email text,
    customer_phone text,
    service_name text,
    staff_name text
  ) on commit drop;

  insert into setmore_ical_incoming (
    external_id,
    status,
    starts_at,
    ends_at,
    title,
    customer_name,
    customer_email,
    customer_phone,
    service_name,
    staff_name
  )
  select distinct on (b.external_id)
    b.external_id,
    b.status,
    b.starts_at,
    b.ends_at,
    b.title,
    b.customer_name,
    b.customer_email,
    b.customer_phone,
    b.service_name,
    b.staff_name
  from pg_catalog.jsonb_to_recordset(p_blocks) as b(
    external_id text,
    status text,
    starts_at timestamptz,
    ends_at timestamptz,
    title text,
    customer_name text,
    customer_email text,
    customer_phone text,
    service_name text,
    staff_name text
  )
  where b.external_id is not null
    and char_length(pg_catalog.btrim(b.external_id)) between 1 and 300
    and b.status in ('active', 'cancelled')
    and b.ends_at > b.starts_at
  order by b.external_id, b.starts_at;

  delete from public.setmore_busy_blocks as busy
  where busy.business_id = p_business_id
    and busy.source = 'ical'
    and not exists (
      select 1
      from setmore_ical_incoming as incoming
      where incoming.external_id = busy.external_id
    );

  insert into public.setmore_busy_blocks (
    business_id,
    source,
    external_id,
    status,
    starts_at,
    ends_at,
    title,
    customer_name,
    customer_email,
    customer_phone,
    service_name,
    staff_name,
    updated_at
  )
  select
    p_business_id,
    'ical',
    incoming.external_id,
    incoming.status,
    incoming.starts_at,
    incoming.ends_at,
    incoming.title,
    incoming.customer_name,
    incoming.customer_email,
    incoming.customer_phone,
    incoming.service_name,
    incoming.staff_name,
    pg_catalog.now()
  from setmore_ical_incoming as incoming
  on conflict (business_id, source, external_id) do update
  set
    status = excluded.status,
    starts_at = excluded.starts_at,
    ends_at = excluded.ends_at,
    title = excluded.title,
    customer_name = excluded.customer_name,
    customer_email = excluded.customer_email,
    customer_phone = excluded.customer_phone,
    service_name = excluded.service_name,
    staff_name = excluded.staff_name,
    updated_at = pg_catalog.now();
end;
$$;

comment on function public.replace_setmore_ical_blocks(uuid, jsonb) is
  'Replace one business iCal busy rows in one statement. A failure leaves the previous rows in place.';

revoke all on function public.replace_setmore_ical_blocks(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.replace_setmore_ical_blocks(uuid, jsonb) to service_role;
