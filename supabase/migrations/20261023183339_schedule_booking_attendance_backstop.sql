-- Booking attendance backstop.
--
-- Zoom's meeting.ended webhook is the fast path. It has not been arriving,
-- and Zoom does not send it when the host never starts the meeting. This
-- job runs every 10 minutes. The route marks a booking only when Zoom has
-- a past meeting: the guest joined (Call Done) or the meeting happened
-- without the guest (No-show). A meeting with no past record is left
-- unmarked. The 20 minute grace after the scheduled end lives in the app,
-- so a due booking waits at most about 30 minutes after that end.

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $unschedule$
begin
  perform cron.unschedule('edge-booking-attendance-backstop')
  where exists (
    select 1 from cron.job where jobname = 'edge-booking-attendance-backstop'
  );
end
$unschedule$;

select cron.schedule(
  'edge-booking-attendance-backstop',
  '*/10 * * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/booking-attendance-backstop',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
