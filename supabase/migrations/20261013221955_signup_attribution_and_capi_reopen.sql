-- Signup source on the customer row, and a one-purpose reopen for Meta
-- conversion events the drain skipped before it would hash a phone or email.
--
-- businesses.signup_attribution is written once the browser cookie reaches
-- business create or checkout. The drain's reopen only flips rows that are
-- still inside Meta's 7-day event_time window and that carry the historical
-- skip reason. Older rows stay skipped or expired.

alter table public.businesses
  add column if not exists signup_attribution jsonb;

comment on column public.businesses.signup_attribution is
  'First-touch and last-touch marketing attribution for this signup (utm_*, fbclid, fbc, fbp, gclid, referrer, landing page) plus a Meta lead-ad match when the owner email or phone matches an HQ lead form submission.';

create or replace function public.reopen_skipped_meta_capi_events(
  p_min_event_time timestamptz,
  p_last_error text,
  p_limit integer
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_count integer;
  v_limit integer := greatest(1, least(coalesce(p_limit, 200), 1000));
begin
  with due as (
    select e.id
    from public.meta_capi_events e
    where e.status = 'skipped'
      and e.last_error = p_last_error
      and e.event_time >= p_min_event_time
    order by e.event_time, e.id
    limit v_limit
  )
  update public.meta_capi_events u
  set status = 'pending',
      claimed_at = null,
      next_attempt_at = pg_catalog.now(),
      last_error = null
  from due
  where u.id = due.id
    and u.status = 'skipped';
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

comment on function public.reopen_skipped_meta_capi_events(timestamptz, text, integer) is
  'Move up to p_limit skipped meta_capi_events back to pending when event_time is still inside the caller window and last_error equals p_last_error. Returns how many rows changed.';

revoke all on function public.reopen_skipped_meta_capi_events(timestamptz, text, integer) from public;
grant execute on function public.reopen_skipped_meta_capi_events(timestamptz, text, integer) to service_role;
