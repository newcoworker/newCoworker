-- Durable inbox for Meta Lead Ads webhooks.
--
-- A verified leadgen delivery is inserted here BEFORE any Graph fetch or
-- flow start, unique on leadgen_id. The webhook answers 200 only after
-- that insert lands. A failed insert answers 503 so Meta redelivers.
-- Transient Graph and database failures stay pending and the per-minute
-- drain retries them. A connection that needs reconnect (or has no page
-- token yet) holds the row in awaiting_reauth until the owner reconnects,
-- instead of dropping the lead. Exhausted rows are status failed and the
-- drain writes system_logs.
--
-- Security posture: RLS on with NO policies (service-role only).

create table if not exists public.meta_leadgen_inbox (
  id uuid primary key default gen_random_uuid(),
  -- Meta's lead id. The idempotency key for the inbox and, downstream,
  -- for webhook:<leadgen_id> flow runs.
  leadgen_id text not null,
  page_id text not null,
  -- From the webhook payload when Meta sent one. The Graph fetch can fill
  -- it in later when the notification omitted it.
  form_id text,
  -- Null until the page resolves to a connection. Unknown pages stay
  -- retryable for a while, then fail visibly.
  business_id uuid references public.businesses(id) on delete cascade,
  received_at timestamptz not null default now(),
  -- processing is the in-flight claim. A crashed handler is reclaimed
  -- once claimed_at is stale.
  status text not null default 'pending'
    check (status in (
      'pending',
      'processing',
      'awaiting_reauth',
      'processed',
      'failed'
    )),
  attempts integer not null default 0,
  last_error text,
  next_attempt_at timestamptz not null default now(),
  claimed_at timestamptz,
  processed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint meta_leadgen_inbox_leadgen_id_key unique (leadgen_id)
);

comment on table public.meta_leadgen_inbox is
  'One row per verified Meta leadgen webhook, written before the Graph fetch. Drained per-minute. Unique on leadgen_id so a redelivery or a retry cannot double-start the flow.';

create index if not exists idx_meta_leadgen_inbox_due
  on public.meta_leadgen_inbox (next_attempt_at)
  where status in ('pending', 'awaiting_reauth');

create index if not exists idx_meta_leadgen_inbox_processing
  on public.meta_leadgen_inbox (claimed_at)
  where status = 'processing';

drop trigger if exists meta_leadgen_inbox_touch_updated_at on public.meta_leadgen_inbox;
create trigger meta_leadgen_inbox_touch_updated_at
  before update on public.meta_leadgen_inbox
  for each row execute function public.tg_ai_flows_touch_updated_at();

alter table public.meta_leadgen_inbox enable row level security;

grant select, insert, update, delete on table public.meta_leadgen_inbox to service_role;

-- Per-minute drain. Cheap when the inbox is empty (one indexed select).
-- timeout covers the route (60s) and the edge bridge (55s). Two Graph
-- calls at the 15s client timeout fit inside that budget.

select cron.schedule(
  'edge-meta-leadgen-drain',
  '* * * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/meta-leadgen-drain',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
