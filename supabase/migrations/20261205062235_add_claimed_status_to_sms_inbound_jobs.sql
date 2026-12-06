-- Add "claimed" to the sms_inbound_jobs status check (PR #2442 round 5).
--
-- The explicit-stop claim row now carries status "claimed", a marker only
-- the claim has, never plain done. Every later transition is a
-- conditional update by id AND status "claimed" (claimed -> done on a
-- real stop, claimed -> pending on not_a_stop), so a zero-row result
-- means another attempt already owns the settlement. The worker never
-- claims a "claimed" row (claim_sms_inbound_jobs takes status "pending"
-- only) and the duplicate guard has no status filter, so it counts a
-- claimed row as a duplicate prior.
--
-- grants: none (sms_inbound_jobs): alters an existing check constraint only.

alter table public.sms_inbound_jobs
  drop constraint if exists sms_inbound_jobs_status_check;

alter table public.sms_inbound_jobs
  add constraint sms_inbound_jobs_status_check
    check (status in ('pending', 'processing', 'done', 'dead_letter', 'claimed'));
