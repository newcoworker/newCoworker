-- Which MCP client sent a text, and real time-until-call reminder copy.
--
-- sms_outbound_log is copied to residency boxes. A new column on it wedges
-- replay until every box is redeployed, so the client name lives here, keyed
-- by the log id (the same id on the box). No foreign key to sms_outbound_log:
-- a vps purge deletes the central log row, and the label has to survive for a
-- thread read from the box. business_id does cascade, so deleting the tenant
-- removes the labels. Service role only.

create table if not exists public.sms_outbound_connector_clients (
  outbound_log_id uuid primary key,
  business_id uuid not null references public.businesses(id) on delete cascade,
  client_name text not null check (char_length(client_name) between 1 and 80),
  created_at timestamptz not null default now()
);

alter table public.sms_outbound_connector_clients enable row level security;

-- No policies: service_role bypasses RLS. anon and authenticated are denied.
grant select, insert, update, delete on table public.sms_outbound_connector_clients to service_role;

comment on table public.sms_outbound_connector_clients is
  'OAuth client registration name for an MCP send_sms. Central only. The dashboard reads it by sms_outbound_log.id so a connector bubble shows Grok Bot or ChatGPT instead of a guessed vendor. Unknown clients stay unlabeled and render as AI connector.';

-- Calendar event_start reminders that still say "in a couple of hours" get
-- the send-time placeholder. Mixed-channel flows are left alone: on a
-- non-calendar run the placeholder would render blank. The worker also
-- rewrites the literal at send time when it can compute a real phrase, so
-- a flow this update skips still texts the truth.
--
-- POSIX \y is a word boundary (one backslash: standard_conforming_strings
-- is on). A substring replace would turn "within a couple of hours" into
-- "with{{trigger.call_when}}". The same boundary is what the send-time
-- rewrite uses, so this update and that rewrite agree.
update public.ai_flows
set definition = regexp_replace(
  definition::text,
  '\yin a couple of hours\y',
  '{{trigger.call_when}}',
  'gi'
)::jsonb
where definition::text ~* '\yin a couple of hours\y'
  and (
    (
      coalesce(definition->'trigger'->>'channel', '') = 'calendar'
      and coalesce(definition->'trigger'->>'on', '') = 'event_start'
      and coalesce(definition->'triggers', 'null'::jsonb) = 'null'::jsonb
    )
    or (
      jsonb_typeof(definition->'triggers') = 'array'
      and jsonb_array_length(definition->'triggers') > 0
      and not exists (
        select 1
        from jsonb_array_elements(definition->'triggers') as t
        where coalesce(t->>'channel', '') <> 'calendar'
          or coalesce(t->>'on', '') <> 'event_start'
      )
      and (
        definition->'trigger' is null
        or (
          coalesce(definition->'trigger'->>'channel', '') = 'calendar'
          and coalesce(definition->'trigger'->>'on', '') = 'event_start'
        )
      )
    )
  );
