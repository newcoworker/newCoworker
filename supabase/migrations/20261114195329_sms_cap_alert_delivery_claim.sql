-- SMS cap-alert delivery claim (PO review, PR #2206).
--
-- The notifications function's cap-alert receiver verified the once-per-window
-- guard with a plain SELECT on usage_cap_alerts: a read, not a claim. A
-- replayed webhook (same sms_cap_reached record delivered twice) or two
-- concurrent deliveries both saw the guard row and both sent the alert text,
-- so a tenant at the cap could be charged for duplicate "you hit your cap"
-- texts. This table is the atomic delivery claim: one row per
-- (business, cap kind, period), claimed inside the same statement that
-- checks the guard row exists, so a spoofed or duplicate post cannot spend
-- a text and the first delivery wins under concurrency.
--
-- Lifecycle: claim_sms_cap_alert_delivery returns true exactly once; the
-- receiver sends with a stable Telnyx idempotency key derived from the same
-- (business, period). A Telnyx rejection or transport failure releases the
-- claim via unclaim_sms_cap_alert_delivery so a later redelivery can still
-- alert the owner; the idempotency key dedupes at Telnyx if the first send
-- actually went through after a timeout. A successful send keeps the claim
-- for the window, which is what makes replays skip.

create table if not exists public.sms_cap_alert_deliveries (
  business_id uuid not null references public.businesses(id) on delete cascade,
  cap_kind text not null,
  period_key text not null,
  -- The notifications record that claimed the delivery, for audit. Not part
  -- of the key: one alert per window is the product rule, a second record in
  -- the same window is a duplicate or a replay, never a second text.
  notification_record_id uuid,
  claimed_at timestamptz not null default now(),
  primary key (business_id, cap_kind, period_key)
);

alter table public.sms_cap_alert_deliveries enable row level security;

drop policy if exists "Service role manages sms_cap_alert_deliveries"
  on public.sms_cap_alert_deliveries;
create policy "Service role manages sms_cap_alert_deliveries"
  on public.sms_cap_alert_deliveries for all
  using (auth.role() = 'service_role');

-- No grants for anon, authenticated, or PUBLIC. Only service_role can touch
-- this table (the claim RPCs run security definer; the worker-integration
-- suite reads the rows back through the service-role client).
grant select, insert, update, delete on table public.sms_cap_alert_deliveries to service_role;

-- Atomically claim this window's cap-alert delivery. Returns true exactly
-- once per (business, cap kind, period); everyone else gets false. The
-- guard-row EXISTS check keeps the spoof protection the old SELECT gave:
-- a forged sms_cap_reached post with no mark_usage_cap_alert row claims
-- nothing and sends nothing.
create or replace function public.claim_sms_cap_alert_delivery(
  p_business_id uuid,
  p_cap_kind text,
  p_period_key text,
  p_notification_record_id uuid default null
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_count int;
begin
  insert into public.sms_cap_alert_deliveries
    (business_id, cap_kind, period_key, notification_record_id)
  select p_business_id, p_cap_kind, p_period_key, p_notification_record_id
  where exists (
    select 1
    from public.usage_cap_alerts u
    where u.business_id = p_business_id
      and u.cap_kind = p_cap_kind
      and u.period_key = p_period_key
  )
  on conflict do nothing;
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke execute on function public.claim_sms_cap_alert_delivery(uuid, text, text, uuid) from public;
grant execute on function public.claim_sms_cap_alert_delivery(uuid, text, text, uuid) to service_role;

-- Release a delivery claim after a Telnyx rejection or transport failure so
-- a later redelivery of the same alert can claim and send. A successful
-- send never calls this: the claim stands for the window.
create or replace function public.unclaim_sms_cap_alert_delivery(
  p_business_id uuid,
  p_cap_kind text,
  p_period_key text
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  delete from public.sms_cap_alert_deliveries
  where business_id = p_business_id
    and cap_kind = p_cap_kind
    and period_key = p_period_key;
end;
$$;

revoke execute on function public.unclaim_sms_cap_alert_delivery(uuid, text, text) from public;
grant execute on function public.unclaim_sms_cap_alert_delivery(uuid, text, text) to service_role;
