-- Per-recipient tracked redirects for campaign email.
--
-- The send rewrites each http(s) URL in the campaign body to
-- <app>/c/<code>. The code is the capability, same shape as sms_links:
-- a row holds the original URL, the public route redirects, and a failed
-- click write must not stop the redirect. Unsubscribe URLs are never
-- rewritten.
--
-- clicked_at lives on email_campaign_recipients (one stamp per person,
-- not per link). This table only remembers where each code goes.

create table if not exists public.email_campaign_links (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  campaign_id uuid not null references public.email_campaigns(id) on delete cascade,
  recipient_id uuid not null references public.email_campaign_recipients(id) on delete cascade,
  contact_id uuid not null,
  short_code text not null,
  original_url text not null,
  created_at timestamptz not null default now()
);

-- The public redirect's only lookup. Unique so two recipients never share
-- a code (a shared code could not say who clicked).
create unique index if not exists uq_email_campaign_links_short_code
  on public.email_campaign_links (short_code);

-- FK triggers scan the child by the parent id alone. The database does
-- not index the referencing side of a foreign key.
create index if not exists idx_email_campaign_links_business_id
  on public.email_campaign_links (business_id);
create index if not exists idx_email_campaign_links_campaign_id
  on public.email_campaign_links (campaign_id);
create index if not exists idx_email_campaign_links_recipient_id
  on public.email_campaign_links (recipient_id);

alter table public.email_campaign_links enable row level security;
-- No policies: service_role only, same posture as email_campaign_recipients.

grant select, insert, update, delete on table public.email_campaign_links to service_role;

comment on table public.email_campaign_links is
  'Per-recipient short links embedded in campaign email (/c/<code> redirects). Service-role only. The first human click stamps email_campaign_recipients.clicked_at and adds the campaign clicked tag.';
