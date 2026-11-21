-- Schedule the knowledge-contradiction-sweep Edge function via pg_cron + pg_net.
--
-- Daily at 15:00 UTC, 08:00 in Phoenix (no daylight saving there), so the
-- owner alert lands in business hours rather than overnight. The sweep
-- scans each tenant's identity/soul/memory, memory facts, flow step text,
-- and the last 14 days of outbound messages for conflicting business facts
-- (the KYP $100/week vs $200/week case), stores new conflicts, and asks the
-- owner to confirm the current value.
--
-- Call chain:
--   pg_cron → net.http_post → Edge `knowledge-contradiction-sweep`
--                            → Next.js POST /api/internal/knowledge-contradiction-sweep
--
-- Security model mirrors 20260711221501_schedule_document_expiration_sweep.sql:
-- Bearer <redacted> Vault (`internal_cron_secret`) via public._cron_vault_read,
-- Edge base URL from Vault (`edge_base_url`).

do $unschedule$
begin
  perform cron.unschedule('edge-knowledge-contradiction-sweep')
  where exists (
    select 1 from cron.job where jobname = 'edge-knowledge-contradiction-sweep'
  );
end
$unschedule$;

select cron.schedule(
  'edge-knowledge-contradiction-sweep',
  '0 15 * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/knowledge-contradiction-sweep',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 280000
  );
  $$
);
