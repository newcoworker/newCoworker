-- Drafted replies for Facebook and Instagram comments, and Facebook Page
-- reviews.
--
-- A verified webhook (or a poll of the Page feed, Instagram media
-- comments, and Page ratings) inserts one row per item. The unique key
-- is the business plus the platform, the kind, and Meta's id, so a
-- redelivery or a second poll cannot draft or post a second reply.
--
-- Default is draft-only: status stays pending_review until the owner
-- approves. businesses.social_reply_auto_positive, default false, is the
-- only switch that may post without that approval, and only when the
-- classifier marks the item positive_simple. Publishing claims the row
-- (pending_review -> publishing) before the Graph call and stores
-- graph_reply_id on success, so a second claim matches zero rows.
--
-- Security posture: RLS on with NO policies (service-role only).
-- The businesses column is an alter of a table that already has grants.

alter table public.businesses
  add column if not exists social_reply_auto_positive boolean not null default false;

comment on column public.businesses.social_reply_auto_positive is
  'Owner switch. False (default): Facebook and Instagram comments and Facebook Page reviews are drafted and wait for approval. True: a clearly simple positive item may be posted without approval. Anything questioned, negative, sensitive, or ambiguous still waits.'; -- pragma: allowlist secret

create table if not exists public.social_engagement_replies (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  meta_connection_id uuid references public.meta_connections(id) on delete set null,
  platform text not null check (platform in ('facebook', 'instagram')),
  kind text not null check (kind in ('comment', 'review')),
  external_id text not null,
  parent_id text,
  author_id text,
  author_name text,
  body text not null default '',
  rating smallint,
  recommendation text,
  draft_text text not null,
  classification text not null check (classification in (
    'positive_simple',
    'question',
    'complaint',
    'negative',
    'sensitive',
    'ambiguous',
    'empty'
  )),
  classification_reason text not null,
  status text not null default 'pending_review' check (status in (
    'pending_review',
    'publishing',
    'posted',
    'dismissed',
    'failed'
  )),
  auto_posted boolean not null default false,
  graph_reply_id text,
  last_error text,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint social_engagement_replies_rating_range check (
    rating is null or rating between 1 and 5
  ),
  constraint social_engagement_replies_external_key unique (
    business_id, platform, kind, external_id
  )
);

comment on table public.social_engagement_replies is
  'One drafted public reply per Facebook or Instagram comment or Facebook Page review. Unique on business, platform, kind, and Meta id so the same item is never replied to twice.';

create index if not exists idx_social_engagement_replies_pending
  on public.social_engagement_replies (business_id, created_at desc)
  where status = 'pending_review';

drop trigger if exists social_engagement_replies_touch_updated_at on public.social_engagement_replies;
create trigger social_engagement_replies_touch_updated_at
  before update on public.social_engagement_replies
  for each row execute function public.tg_ai_flows_touch_updated_at();

alter table public.social_engagement_replies enable row level security;

grant select, insert, update, delete on table public.social_engagement_replies to service_role;
