-- Platform inline turns that outrun Cloudflare's ~100s 524 finish after
-- the HTTP response. Creation drafts from that turn live here so the job
-- poll can hand them to the browser. Worker jobs leave the column null.
--
-- Those turns are inserted already `processing` with claimed_by
-- 'vercel-inline'. claim_chat_job only takes `queued` rows, so the VPS
-- worker does not run the same turn in parallel. reclaim_stale_chat_jobs
-- still returns a row to the queue if the function dies before finishing.

alter table public.dashboard_chat_jobs
  add column if not exists result_drafts jsonb;

comment on column public.dashboard_chat_jobs.result_drafts is
  'AiFlow and agent drafts from a platform inline turn that finished after the HTTP response returned. Null on worker jobs and on turns that produced no draft.';
