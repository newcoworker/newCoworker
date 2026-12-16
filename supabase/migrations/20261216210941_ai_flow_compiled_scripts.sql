-- Saved deterministic plans for stable AiFlows.
--
-- A flow that repeats the same extract or classify shape can skip the model
-- on the happy path. The plan is JSON data: field labels and owner-authored
-- category words, executed by the worker's existing extract and classify
-- checks. It is not source code and it is never eval'd.
--
-- ai_flow_compiled_scripts: one plan per flow definition hash. A definition
-- edit is a new hash. Only a run whose definition matches the flow row
-- invalidates the previous plan, so an in-flight run of the old definition
-- cannot wipe the new one. Repeated fallbacks invalidate the plan so the
-- next runs use the model again.
--
-- ai_flow_compile_traces: recent model results used to prove a plan. Lead
-- text lives here, so end-user erasure deletes matching rows. `stale` drops
-- a trace out of the next compile after the plan it trained is invalidated.

create table if not exists public.ai_flow_compiled_scripts (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  flow_id uuid not null references public.ai_flows(id) on delete cascade,
  definition_hash text not null check (char_length(definition_hash) between 32 and 128),
  script jsonb not null,
  status text not null default 'active' check (status in ('active', 'invalidated')),
  hit_count integer not null default 0 check (hit_count >= 0),
  fallback_count integer not null default 0 check (fallback_count >= 0),
  tokens_saved bigint not null default 0 check (tokens_saved >= 0),
  latency_saved_ms bigint not null default 0 check (latency_saved_ms >= 0),
  llm_latency_ms_total bigint not null default 0 check (llm_latency_ms_total >= 0),
  llm_latency_samples integer not null default 0 check (llm_latency_samples >= 0),
  last_fallback_reason text,
  invalidated_reason text,
  invalidated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (flow_id, definition_hash)
);

create index if not exists ai_flow_compiled_scripts_business_idx
  on public.ai_flow_compiled_scripts (business_id, flow_id);

create unique index if not exists ai_flow_compiled_scripts_one_active_idx
  on public.ai_flow_compiled_scripts (flow_id)
  where status = 'active';

create table if not exists public.ai_flow_compile_traces (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  flow_id uuid not null references public.ai_flows(id) on delete cascade,
  run_id uuid references public.ai_flow_runs(id) on delete set null,
  definition_hash text not null check (char_length(definition_hash) between 32 and 128),
  step_id text not null check (char_length(step_id) between 1 and 60),
  step_type text not null check (
    step_type in (
      'extract_text',
      'browse_extract',
      'email_extract',
      'browse_action',
      'classify'
    )
  ),
  source_text text,
  output jsonb not null default '{}'::jsonb,
  stale boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists ai_flow_compile_traces_flow_hash_idx
  on public.ai_flow_compile_traces (flow_id, definition_hash, created_at desc);

create index if not exists ai_flow_compile_traces_business_idx
  on public.ai_flow_compile_traces (business_id, id);

drop trigger if exists ai_flow_compiled_scripts_touch_updated_at on public.ai_flow_compiled_scripts;
create trigger ai_flow_compiled_scripts_touch_updated_at
  before update on public.ai_flow_compiled_scripts
  for each row execute function public.tg_ai_flows_touch_updated_at();

alter table public.ai_flow_compiled_scripts enable row level security;
alter table public.ai_flow_compile_traces enable row level security;

grant select, insert, update, delete on table public.ai_flow_compiled_scripts to service_role;
grant select, insert, update, delete on table public.ai_flow_compile_traces to service_role;
