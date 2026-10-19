-- Headline deal dollars for the analytics card.
--
-- Counts already come from exact head requests. Sums do not: aggregate
-- selects stay disabled on the Data API, so a value_cents.sum() read fails
-- and the card hides. This function adds the cents in SQL instead.
-- A won deal counts only when won_at is inside the window. The open book
-- is every open or under-contract deal, any age. Null amounts are skipped.

create or replace function public.deals_value_sums(
  p_business_id uuid,
  p_since timestamptz
)
returns table (
  won_value_cents bigint,
  open_value_cents bigint
)
language sql
stable
security invoker
set search_path = public
as $$
  select
    coalesce(sum(value_cents) filter (
      where status = 'won' and won_at >= p_since
    ), 0)::bigint as won_value_cents,
    coalesce(sum(value_cents) filter (
      where status in ('open', 'under_contract')
    ), 0)::bigint as open_value_cents
  from public.deals
  where business_id = p_business_id;
$$;

grant execute on function public.deals_value_sums(uuid, timestamptz) to service_role;
