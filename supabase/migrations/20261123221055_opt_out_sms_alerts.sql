-- Opt-out (STOP) text alert toggle (customer request, Nov 23 2026): a
-- per-business setting so an owner can turn off the text leg of the
-- do-not-contact owner alert while keeping the email and dashboard alerts.
-- Opt-outs still show in the dashboard, the alert email, and the daily and
-- weekly summaries whatever this is set to.
--
-- New per-business toggle, ON by default: the dispatcher skips only the SMS
-- leg of a do_not_contact alert when this is false, recording the row as
-- skipped with reason "opt_out_sms_alerts_disabled". Every other channel
-- (email, dashboard, push, WhatsApp, Slack, Telegram, Teams, Google Chat)
-- is untouched.
--
-- This PR carries a migration, so merging it needs Brian's own OK.
alter table public.notification_preferences
  add column if not exists opt_out_sms_alerts boolean not null default true;
