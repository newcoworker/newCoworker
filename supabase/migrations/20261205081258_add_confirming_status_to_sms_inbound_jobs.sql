-- Add "confirming" to the sms_inbound_jobs status check (PR #2442 round 6).
--
-- The explicit-stop claim now moves through a non-terminal "confirming"
-- state: claimed -> confirming on a stop verdict (before any side
-- effect), confirming -> done only once the opt-out, the DNC flag and
-- the confirmation have all succeeded. A redelivery finds a confirming
-- claim and resumes the unfinished steps idempotently; a zero-row
-- settle against a pending (not_a_stop) claim never writes an opt-out.
-- The worker never claims a "confirming" row (claim_sms_inbound_jobs
-- takes status "pending" only) and the duplicate guard counts a
-- confirming row as a duplicate prior while it is young.
--
-- grants: none (sms_inbound_jobs): alters an existing check constraint only.

alter table public.sms_inbound_jobs
  drop constraint if exists sms_inbound_jobs_status_check;

alter table public.sms_inbound_jobs
  add constraint sms_inbound_jobs_status_check
    check (status in ('pending', 'processing', 'done', 'dead_letter', 'claimed', 'confirming'));
