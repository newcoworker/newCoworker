-- Per-business "hold MCP texts in quiet hours" switch.
--
-- Default OFF, so there is no behavior change unless an owner turns it on.
-- On: an MCP send_sms outside 9:00 AM to 8:00 PM lead local time is queued
-- to 9:00 AM lead local (scheduled_sms) instead of going out, and an MCP
-- text that duplicates a confirmation or reminder an active reminder flow
-- will send for the same booking is skipped. The migration for the column
-- is fine; it needs Brian's OK before merge (NCPO brief, Dec 1 2026).
--
-- No object is CREATED here (alter table only), so there is nothing to
-- grant: businesses already has its Data API grants.

alter table public.businesses
  add column if not exists mcp_sms_quiet_hours_enabled boolean not null default false;

comment on column public.businesses.mcp_sms_quiet_hours_enabled is
  'Owner switch on the Business settings page. Off: MCP send_sms behaves as today. On: an MCP text outside 9:00 AM to 8:00 PM lead local time is queued to 9:00 AM lead local, and an MCP text duplicating a confirmation or reminder an active reminder flow will send for the same booking is skipped.';
