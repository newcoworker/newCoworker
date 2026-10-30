-- One aggregate for drip pacing.
--
-- Each enrollment used to read every queued step-0 row (the whole context
-- JSON) to find the latest slot. A bulk batch then did that once per new
-- run. This returns only the max slot and the count.
--
-- The slot rule matches dripAnchorInstantMs in
-- supabase/functions/_shared/ai_flows/drip_pacing.ts:
--   a follow-up hold is not an anchor,
--   a drip_slot_at marker wins over earliest_claim_at,
--   a legacy row with no marker anchors on earliest_claim_at.
-- Queued step 0 only. Canceled, failed, done, and later steps are out.

create or replace function public.ai_flow_try_timestamptz(p_value text)
returns timestamptz
language plpgsql
immutable
security invoker
set search_path = public
as $$
begin
  if p_value is null or p_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' then
    return null;
  end if;
  return p_value::timestamptz;
exception
  when others then
    return null;
end;
$$;

create or replace function public.ai_flow_drip_anchor(
  p_flow_id uuid,
  p_business_id uuid
)
returns table (anchor timestamptz, queued_count integer)
language sql
stable
security invoker
set search_path = public
as $$
  select
    max(slot) as anchor,
    count(slot)::integer as queued_count
  from (
    select
      case
        when public.ai_flow_try_timestamptz(r.context->>'follow_up_hold_until') is not null
          then null
        else coalesce(
          public.ai_flow_try_timestamptz(r.context->>'drip_slot_at'),
          r.earliest_claim_at
        )
      end as slot
    from public.ai_flow_runs r
    where r.flow_id = p_flow_id
      and r.business_id = p_business_id
      and r.status = 'queued'
      and r.current_step = 0
  ) s;
$$;

grant execute on function public.ai_flow_try_timestamptz(text) to service_role;
grant execute on function public.ai_flow_drip_anchor(uuid, uuid) to service_role;

-- Queued first sends only, so the aggregate does not walk a flow's history.
create index if not exists ai_flow_runs_drip_anchor_idx
  on public.ai_flow_runs (business_id, flow_id)
  where status = 'queued' and current_step = 0;
