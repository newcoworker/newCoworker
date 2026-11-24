-- ---------------------------------------------------------------------------
-- aiflow_sms_trigger_watermarks: durable per-flow watermark for the
-- missed-SMS-trigger sweep (src/lib/ai-flows/sms-trigger-health.ts).
--
-- The sweep stamps notBeforeMs once per flow on its first sweep so matches
-- from before monitoring started never alert. The previous storage (an
-- info-level system_logs row, event aiflow_sms_trigger_watermark) was
-- deleted after 30 days by system_logs_prune, so a real miss inside the
-- 24 hour window at prune time was silently hidden when the sweep
-- re-stamped at now. This table is never pruned: one row per
-- (business_id, flow_id), upserted once and never overwritten.
-- ---------------------------------------------------------------------------

create table public.aiflow_sms_trigger_watermarks (
  business_id uuid not null references public.businesses(id) on delete cascade,
  flow_id uuid not null references public.ai_flows(id) on delete cascade,
  not_before_ms bigint not null,
  not_before_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (business_id, flow_id)
);

alter table public.aiflow_sms_trigger_watermarks enable row level security;

drop policy if exists "Service role manages aiflow_sms_trigger_watermarks"
  on public.aiflow_sms_trigger_watermarks;
create policy "Service role manages aiflow_sms_trigger_watermarks"
  on public.aiflow_sms_trigger_watermarks for all
  using (auth.role() = 'service_role');

grant select, insert, update, delete
  on table public.aiflow_sms_trigger_watermarks to service_role;

-- Backfill: copy the newest watermark per flow from system_logs before the
-- sweep switches to this table, so the first sweep after deploy does not
-- re-stamp at now and hide misses. Only rows whose flow still exists in
-- ai_flows and whose payload values are present and valid. Malformed rows
-- (bad uuid, non-numeric ms, unparsable timestamp) are skipped; the sweep
-- re-stamps those flows on its next pass, the same as before.
insert into public.aiflow_sms_trigger_watermarks
  (business_id, flow_id, not_before_ms, not_before_at)
select distinct on (w.business_id, w.flow_id)
  w.business_id,
  w.flow_id,
  w.not_before_ms,
  w.not_before_at
from (
  select
    s.business_id,
    (s.payload->>'flow_id')::uuid as flow_id,
    (s.payload->>'not_before_ms')::bigint as not_before_ms,
    (s.payload->>'not_before_at')::timestamptz as not_before_at,
    s.created_at
  from public.system_logs s
  where s.event = 'aiflow_sms_trigger_watermark'
    and s.business_id is not null
    and (s.payload->>'flow_id') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    and (s.payload->>'not_before_ms') ~ '^-?[0-9]+$'
    and (s.payload->>'not_before_at') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})?$'
) w
join public.ai_flows f on f.id = w.flow_id
order by w.business_id, w.flow_id, w.created_at desc
on conflict do nothing;
