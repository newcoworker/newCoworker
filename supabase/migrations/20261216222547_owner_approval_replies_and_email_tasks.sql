-- Owner always-allow rules and email-delegated tasks.
--
-- Additive only. An always-allow rule lets a routine action (a text, an
-- email, a owner notification, or an owner email task) proceed without a
-- fresh approval. Destructive and billing actions are not stored here:
-- the app refuses those kinds before insert. Revoke sets revoked_at and
-- leaves the row, so a later audit can see what was granted.
--
-- An owner or teammate who emails or CCs the coworker mailbox gets a
-- task row instead of a customer flow. needs_approval waits for a reply.
-- queued means an always-allow rule (or a later approval) accepted it.
--
-- Service-role only: RLS on, zero policies, same posture as the other
-- tenant tables the app reads through the service client.

create table public.owner_always_allow_rules (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  action_kind text not null,
  -- Null means every flow of this action kind. A non-null id pins the rule
  -- to one automation, which is what "always allow" on a single gate stores.
  flow_id uuid references public.ai_flows(id) on delete cascade,
  label text not null,
  created_by text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  constraint owner_always_allow_rules_kind_len check (char_length(action_kind) between 1 and 80),
  constraint owner_always_allow_rules_label_len check (char_length(label) between 1 and 200)
);

comment on table public.owner_always_allow_rules is
  'Owner grants that a routine action may proceed without another approval. Revoked rows stay for the audit trail.';

create unique index owner_always_allow_rules_live_idx
  on public.owner_always_allow_rules (
    business_id,
    action_kind,
    coalesce(flow_id, '00000000-0000-0000-0000-000000000000'::uuid)
  )
  where revoked_at is null;

create index owner_always_allow_rules_business_idx
  on public.owner_always_allow_rules (business_id, created_at desc);

alter table public.owner_always_allow_rules enable row level security;

grant select, insert, update, delete on table public.owner_always_allow_rules to service_role;

create table public.owner_delegated_tasks (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  source text not null check (source in ('email_to', 'email_cc')),
  status text not null check (status in ('needs_approval', 'queued', 'rejected')),
  from_email text not null,
  sender_role text not null check (sender_role in ('owner', 'manager', 'staff')),
  subject text not null default '',
  body text not null default '',
  message_id text not null,
  in_reply_to text,
  references_header text,
  thread_key text not null,
  cc_addresses text[] not null default '{}',
  to_addresses text[] not null default '{}',
  action_label text not null,
  todo_id uuid references public.todos(id) on delete set null,
  decided_at timestamptz,
  decided_by text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint owner_delegated_tasks_message_len check (char_length(message_id) between 1 and 998),
  constraint owner_delegated_tasks_thread_len check (char_length(thread_key) between 1 and 200),
  constraint owner_delegated_tasks_from_len check (char_length(from_email) between 3 and 320)
);

comment on table public.owner_delegated_tasks is
  'Instructions an authorized owner or teammate handed the coworker by emailing or CCing its mailbox.';

create unique index owner_delegated_tasks_message_idx
  on public.owner_delegated_tasks (business_id, message_id);

create index owner_delegated_tasks_open_idx
  on public.owner_delegated_tasks (business_id, status, created_at desc);

alter table public.owner_delegated_tasks enable row level security;

grant select, insert, update, delete on table public.owner_delegated_tasks to service_role;
