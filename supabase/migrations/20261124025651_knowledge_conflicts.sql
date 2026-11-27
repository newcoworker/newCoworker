-- Tenant knowledge contradictions: the KYP case, where the AI quoted
-- $100/week from identity/memory while a flow and a sent email said
-- $200/week / $800/month, and nobody noticed.
--
-- The daily knowledge-contradiction sweep stores one row per conflicting
-- fact (tenant, fact key, each disagreeing value with its source and
-- location). The owner confirms the current value in the dashboard; the
-- resolution record keeps the confirmed value, every edit made, and the
-- prior text of each rewritten location so the answer can be undone.
-- Until resolved, the AI holds off quoting the fact (see the hold-off note
-- in buildBusinessContextBlock and buildAgentInstructions).
--
-- Service-role only, like the other tenant-content tables: RLS on, zero
-- policies, the app reads and writes through the service client.

create table public.knowledge_conflicts (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  -- Stable fact identity, e.g. "price", "hours", "phone", "address".
  fact_key text not null,
  -- Human label for the dashboard question, e.g. "price".
  fact_label text not null,
  kind text not null check (kind in ('price', 'hours', 'phone', 'address')),
  -- One entry per disagreeing value cluster:
  -- [{ display_value, normalized, display_values, locations:
  --    [{ source, location, excerpt, ref }] }]
  -- `ref` is the structured write-back address (identity section, flow
  -- step, memory fact id, or outbound log row).
  values jsonb not null default '[]'::jsonb,
  status text not null default 'open' check (status in ('open', 'resolved')),
  detected_at timestamptz not null default now(),
  resolved_at timestamptz,
  -- Who confirmed the value (owner user id, or "system" for a revert).
  resolved_by text,
  -- Round 12 (qgE6/qfjh): the resolution claim, so two confirms cannot
  -- rewrite the same locations twice, and a claim stuck by a killed
  -- confirm expires instead of blocking the conflict forever.
  resolution_claimed_at timestamptz,
  resolution_claimed_by text,
  -- { confirmed_value, confirmed_by, edits: [{ location, source, before,
  --   after, status, reason }], skipped: [...] } on resolve; null while open.
  resolution jsonb,
  -- When the owner alert for this conflict was dispatched, null until then.
  alerted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.knowledge_conflicts is
  'Conflicting business facts found by the daily knowledge-contradiction sweep (identity/soul/memory, memory facts, flow step text, recent outbound messages). One row per fact until the owner confirms the current value.';

create index if not exists knowledge_conflicts_business_status_idx
  on public.knowledge_conflicts (business_id, status, detected_at desc);

create index if not exists knowledge_conflicts_business_fact_idx
  on public.knowledge_conflicts (business_id, fact_key);

alter table public.knowledge_conflicts enable row level security;

grant select, insert, update, delete on table public.knowledge_conflicts to service_role;
