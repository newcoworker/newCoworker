-- Admin-triggered fleet and per-tenant operations.
--
-- The admin panel (MFA) inserts a row, then an internal worker runs one
-- target per invocation and chains the next. Logs stay on the row so the
-- admin page can show them without a GitHub token or a local .env.
--
-- Service role only. A vps-exec row stores the operator's command, and no
-- browser client should be able to read that through PostgREST. // pragma: allowlist secret

create table public.admin_ops_jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  scope text not null,
  business_id uuid,
  dry_run boolean not null default false,
  params jsonb not null default '{}'::jsonb,
  status text not null default 'queued',
  actor_email text not null,
  log text not null default '',
  step_index integer not null default 0,
  step_total integer not null default 0,
  targets jsonb not null default '[]'::jsonb,
  results jsonb not null default '[]'::jsonb,
  inflight_index integer,
  error text,
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  constraint admin_ops_jobs_kind_check check (
    kind in (
      'update_chat_worker',
      'vps_exec',
      'migrate_vps_size',
      'vps_posture_check',
      'box_verify',
      'redeploy_deploy_client'
    )
  ),
  constraint admin_ops_jobs_scope_check check (scope in ('tenant', 'fleet')),
  constraint admin_ops_jobs_status_check check (
    status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')
  )
);

comment on table public.admin_ops_jobs is
  'Admin MFA queue for chat-worker update, vps-exec, hardware migrate, billing posture, box verify, and full client redeploy. One target per worker invocation. Service role only.';

create index admin_ops_jobs_created_at_idx
  on public.admin_ops_jobs (created_at desc);

alter table public.admin_ops_jobs enable row level security;

grant select, insert, update, delete on table public.admin_ops_jobs to service_role;
