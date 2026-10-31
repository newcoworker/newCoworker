-- The finish estimate needs the earliest queued drip slot, not only the
-- latest. CREATE OR REPLACE cannot add a column to RETURNS TABLE, so the
-- function is dropped and created again with the same argument list.
-- The slot rule is unchanged: a follow-up hold is not a slot, a marker
-- wins, and a legacy row anchors on earliest_claim_at.

drop function if exists public.ai_flow_drip_anchor(uuid, uuid);

create function public.ai_flow_drip_anchor(
  p_flow_id uuid,
  p_business_id uuid
)
returns table (anchor timestamptz, queued_count integer, first_slot timestamptz)
language sql
stable
security invoker
set search_path = public
as $$
  select
    max(slot) as anchor,
    count(slot)::integer as queued_count,
    min(slot) as first_slot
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

grant execute on function public.ai_flow_drip_anchor(uuid, uuid) to service_role;
