-- email_campaign_recipients: keep the provider message id, plus the
-- engagement timestamps later receipts will stamp.
--
-- The campaign sweep hands each mail to Resend and throws the returned id
-- away, so an open or a click has nothing to match. These columns are the
-- match key and the two stamps. They are engagement, not delivery: they
-- stay off email_log.delivery_status on purpose (see src/lib/email/delivery.ts).
--
-- ALTER only. The table already has its service_role grants from
-- 20260811173000_email_campaigns.sql. No new object, so no new grant.

alter table public.email_campaign_recipients
  add column if not exists provider_message_id text,
  add column if not exists opened_at timestamptz,
  add column if not exists clicked_at timestamptz;

comment on column public.email_campaign_recipients.provider_message_id is
  'Resend message id from the send that accepted this recipient. Null when Resend returned no id, or when the stamp failed after the mail already went out. Later open and click receipts match on this column.';
comment on column public.email_campaign_recipients.opened_at is
  'First open receipt matched to this recipient. Null until then. Engagement, not a delivery status.';
comment on column public.email_campaign_recipients.clicked_at is
  'First click receipt matched to this recipient. Null until then. Engagement, not a delivery status.';

-- The receipt lookup arrives with nothing but the provider id, so the index
-- leads with that column alone (same shape as email_log_provider_message_idx).
-- Partial, because a pending row and a send that returned no id carry null
-- and would otherwise bloat it.
--
-- Deliberately NOT unique. email_log.provider_message_id is not unique in
-- production (Gmail-style ids repeat), and a unique index here would reject
-- the second stamp after the mail had already gone out.
create index if not exists idx_email_campaign_recipients_provider_message
  on public.email_campaign_recipients (provider_message_id)
  where provider_message_id is not null;
