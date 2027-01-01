-- Business-wide notify-only SMS mode.
--
-- A notify-only tenant's inbound customer texts page the owner and
-- never earn a default AI reply, on every inbound path (default
-- Rowboat turn, wait_for_reply resume, coalesced burst, backstop
-- reopen, Safe Mode deferral, fallback requeue). The gate is this
-- deterministic per-business setting, read directly by
-- telnyx-sms-inbound and sms-inbound-worker through
-- _shared/sms_notify_only.ts. It is never derived from AiFlow trigger
-- matching: a suppressDefaultReply flow only suppresses when its
-- trigger matches, which is exactly how a text outside the trigger
-- conditions used to fall through to an AI reply the owner had
-- turned off.
--
-- Staff and owner texts, scheduled outbound traffic, flow-authored
-- sends, and compliance replies are unaffected. Default off, so
-- every other business is unchanged.
--
-- grants: none (sms_notify_only_enabled): new column on
-- business_channel_settings, which already carries its service_role
-- policy and owner-read policy; no new table or function.

alter table public.business_channel_settings
  add column if not exists sms_notify_only_enabled boolean not null default false;

comment on column public.business_channel_settings.sms_notify_only_enabled is
  'Business-wide notify-only SMS: inbound customer texts page the owner once and never get a default AI reply, on every inbound path. Staff, scheduled outbound, flow-authored sends, and compliance replies are unaffected.';

-- Turn it on for KYP Ads only (James Lee asked for silent owner
-- notification with no AI auto-reply; his flow stays enabled and
-- untouched). Guarded on the business existing so a fresh database
-- without the tenant row applies cleanly. The reply-alert toggle is
-- set too, so the owner page is on even before the forced
-- notify-only alert path deploys.
insert into public.business_channel_settings (business_id, sms_notify_only_enabled)
select id, true
from public.businesses
where id = '056034a7-e84c-444d-8d15-747eeb1fa899'
on conflict (business_id) do update
  set sms_notify_only_enabled = true,
      updated_at = now();

insert into public.notification_preferences (business_id, customer_reply_alerts)
select id, true
from public.businesses
where id = '056034a7-e84c-444d-8d15-747eeb1fa899'
on conflict (business_id) do update
  set customer_reply_alerts = true,
      updated_at = now();
