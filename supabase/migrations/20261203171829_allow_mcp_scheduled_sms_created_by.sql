-- Held MCP texts queue as created_by='mcp'.
--
-- queueHeldMcpText (src/lib/mcp/text-quiet-gate.ts) inserts a held text
-- with created_by='mcp', but scheduled_sms_created_by_chk (migration
-- 20261022182538) only allows owner, sms_coworker, and warm_call_followup,
-- so the insert fails, the tool throws, and the text is neither sent nor
-- queued. Tests mock the DB, so they miss this.
--
-- 'mcp' is deliberately NOT 'owner': the dashboard queue and the coworker
-- tool treat owner rows differently, and the coworker tool only ever moves
-- or cancels its own sms_coworker rows (src/lib/sms/schedule-text.ts
-- filters created_by = 'sms_coworker'), so widening the check changes
-- nothing for it.
alter table public.scheduled_sms drop constraint if exists scheduled_sms_created_by_chk;
alter table public.scheduled_sms
  add constraint scheduled_sms_created_by_chk
  check (created_by in ('owner', 'sms_coworker', 'warm_call_followup', 'mcp')) not valid;

comment on column public.scheduled_sms.created_by is
  'owner = queued from the dashboard composer; sms_coworker = queued by the texting coworker via schedule_text; warm_call_followup = a missed warm call deferred until quiet hours end; mcp = a held MCP text deferred until quiet hours end. The agent only ever reads and cancels its own rows.';
