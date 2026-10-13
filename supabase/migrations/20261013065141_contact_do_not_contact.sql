-- A contact who clearly asks not to be contacted again (on a call or by
-- text, in any language) is removed from follow-up outreach.
--
-- This is not a second SMS STOP list. Carrier STOP/START stays on
-- sms_opt_outs. This flag stops follow-up calls and automated texts.
-- A conversation the contact starts themselves is still answered.
--
-- grants: none (contact_do_not_contact): columns on existing tables only,
-- no new table, view, or function.

alter table public.contacts
  add column if not exists do_not_contact boolean not null default false,
  add column if not exists do_not_contact_at timestamptz,
  add column if not exists do_not_contact_reason text,
  add column if not exists do_not_contact_quote text,
  add column if not exists do_not_contact_source text,
  add column if not exists do_not_contact_source_id text;

comment on column public.contacts.do_not_contact is
  'True when this contact asked not to be contacted again. Follow-up calls and automated texts skip them. Inbound conversations they start are still answered. Cleared by the owner undo, which does not resume cancelled runs.';
comment on column public.contacts.do_not_contact_at is
  'When the flag was set.';
comment on column public.contacts.do_not_contact_reason is
  'Short reason: asked not to be contacted, or texted STOP.';
comment on column public.contacts.do_not_contact_quote is
  'Short verbatim excerpt of the words that asked us to stop.';
comment on column public.contacts.do_not_contact_source is
  'voice_call, sms, or sms_stop.';
comment on column public.contacts.do_not_contact_source_id is
  'voice_call_transcripts id or sms_inbound_jobs / webhook event id.';

-- The call sweep classifies each completed transcript once. Attempts cap
-- poisoned rows so a model outage cannot rescan them forever.
alter table public.voice_call_transcripts
  add column if not exists dnc_checked_at timestamptz,
  add column if not exists dnc_attempts integer not null default 0;

comment on column public.voice_call_transcripts.dnc_checked_at is
  'Set once the do-not-contact classifier has finished with this call (flagged, not a match, empty, or attempts exhausted).';
comment on column public.voice_call_transcripts.dnc_attempts is
  'How many classifier attempts this call has consumed. The sweep stops dispatching at 3.';

create index if not exists voice_call_transcripts_dnc_pending_idx
  on public.voice_call_transcripts (ended_at desc)
  where status = 'completed' and dnc_checked_at is null and dnc_attempts < 3;

-- Own 5-minute cron so this scan does not eat the call-summary sweep's
-- 120s budget. Same vault secrets as the other edge crons. The function
-- branches on body.job; the summary cron keeps posting {}.
create extension if not exists pg_cron;
create extension if not exists pg_net;

do $unschedule$
begin
  perform cron.unschedule('edge-do-not-contact-sweep')
  where exists (
    select 1 from cron.job where jobname = 'edge-do-not-contact-sweep'
  );
end
$unschedule$;

select cron.schedule(
  'edge-do-not-contact-sweep',
  '*/5 * * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/call-summary-sweep',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{"job":"do_not_contact"}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);
