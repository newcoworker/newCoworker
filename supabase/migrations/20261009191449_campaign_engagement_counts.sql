-- Opened and clicked recipient counts per campaign, for the dashboard list.
-- Counting in the database keeps the list from pulling every recipient row
-- (a single select returns at most 1000 rows).

create or replace function public.campaign_engagement_counts(p_business_id uuid)
returns table (
  campaign_id uuid,
  opened bigint,
  clicked bigint
)
language sql
stable
security invoker
set search_path = public
as $$
  select r.campaign_id,
         count(*) filter (where r.opened_at is not null),
         count(*) filter (where r.clicked_at is not null)
    from public.email_campaign_recipients r
   where r.business_id = p_business_id
   group by r.campaign_id;
$$;

revoke execute on function public.campaign_engagement_counts(uuid) from public;
grant execute on function public.campaign_engagement_counts(uuid) to service_role;

comment on function public.campaign_engagement_counts(uuid) is
  'Opened and clicked recipient counts per campaign for one business. Service role only.';
