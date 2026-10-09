-- Per-recipient open pixel for campaign email.
--
-- The send stores a short code on the recipient and embeds
-- <app>/o/<code> as a 1x1 image. The public route returns that image
-- and, on the first human load, stamps opened_at and adds the opened
-- tag. A failed write still returns the image. This does not use the
-- email provider's open tracking, so no provider dashboard, domain, or
-- webhook setting is required.

alter table public.email_campaign_recipients
  add column if not exists open_code text;

-- Two recipients must never share a code, or the pixel could not say
-- who opened. Nulls stay allowed: rows sent before this column have none.
create unique index if not exists uq_email_campaign_recipients_open_code
  on public.email_campaign_recipients (open_code)
  where open_code is not null;

comment on column public.email_campaign_recipients.open_code is
  'Short code for the first-party open pixel (/o/<code>). Null until the send embeds one.';
