-- Owner texts the platform engine could not finish.
--
-- An owner SMS turn that falls off /api/internal/owner-sms-turn used to be
-- answered by the Rowboat staff persona, which then told the owner it had
-- saved a preference or changed an automation. That persona cannot do those
-- things. The worker now queues the owner's text here and tells them it was
-- passed on. The next owner turn that does run on the platform engine reads
-- the open rows, handles them, and stamps consumed_at.
--
-- Central on purpose. This is not one of the residency-moved tables: the
-- platform route is the reader, and a box copy would only lag the insert
-- the edge worker just made.
--
-- One row per inbound job. A retry of the same job, or the worker and the
-- detached platform turn both trying to queue, collapses on job_id.

create table public.owner_sms_deferred_asks (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  job_id uuid not null,
  owner_e164 text not null,
  ask_text text not null,
  created_at timestamptz not null default now(),
  consumed_at timestamptz,
  constraint owner_sms_deferred_asks_job_id_key unique (job_id),
  constraint owner_sms_deferred_asks_text_chk check (char_length(ask_text) between 1 and 4000)
);

create index owner_sms_deferred_asks_open_idx
  on public.owner_sms_deferred_asks (business_id, owner_e164, created_at)
  where consumed_at is null;

alter table public.owner_sms_deferred_asks enable row level security;

grant select, insert, update, delete on table public.owner_sms_deferred_asks to service_role;

comment on table public.owner_sms_deferred_asks is
  'Owner SMS texts the platform engine did not finish. The next successful owner turn reads open rows (consumed_at is null) and handles them. One row per sms_inbound_jobs id.';
