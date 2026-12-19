-- SMS reply decision finality plus the suppressed-reply backstop markers.
--
-- The race: telnyx-sms-inbound inserts a customer job as pending with
-- suppress_reply = true, then spends seconds resuming waits and evaluating
-- AiFlow triggers before it knows whether a flow owns the turn. The worker
-- could claim the row in that window, see suppress_reply, and close it done
-- with last_error = 'suppressed_by_ai_flow'. When the webhook then decided
-- no flow owned the turn, its unsuppress only touched pending rows, so the
-- text got no reply and no team alert.
--
-- reply_decision_final_at is stamped by the webhook once the decision is
-- made, in BOTH directions (suppressing and unsuppressing), and at insert
-- time for rows whose decision is already known (staff jobs, terminal audit
-- rows, the Safe Mode explicit-stop deferred job). claim_sms_inbound_jobs
-- never claims a customer job whose decision is not final, with one bounded
-- fallback: a row older than 60 seconds is claimable anyway, so a webhook
-- that died mid-evaluation cannot wedge the queue. A fallback claim that
-- closes suppressed is not silent: the worker backstop sweep
-- (sms_suppressed_backstop.ts) alerts the team when neither a lead reply nor
-- a team notification/routing came from the owning run.
--
-- suppressing_run_ids records the AiFlow runs that own a suppressed turn.
-- Null means the suppression was not a flow decision (staff, Safe Mode,
-- duplicate audit, explicit stop). An empty array means a flow decision
-- suppressed the reply but no run id could be resolved (a duplicate-insert
-- lookup miss, a fail-closed wait resume with no flow row). The backstop
-- sweeps rows with a non-null array, plus final-null rows closed suppressed
-- by the 60 second fallback, and leaves null-array terminal rows alone.
--
-- suppressed_backstop_at is the backstop marker: stamped when the sweep has
-- handled the row (evidence of a reply/alert found, or the team alert sent).
-- A failed alert clears its claim stamp so the next sweep retries.
--
-- grants: the replaced claim_sms_inbound_jobs,
-- unsuppress_and_slide_sms_reply, and sms_reclaim_stale_processing_jobs are
-- granted to service_role below. The index needs no grant.

alter table public.sms_inbound_jobs
  add column if not exists reply_decision_final_at timestamptz,
  add column if not exists suppressing_run_ids uuid[],
  add column if not exists suppressed_backstop_at timestamptz;

comment on column public.sms_inbound_jobs.reply_decision_final_at is
  'When the inbound webhook finished deciding whether an AiFlow owns this turn. Stamped for both suppressing and unsuppressing decisions, and at insert for staff and terminal rows. Null on a customer job means evaluation is still in flight: claim_sms_inbound_jobs skips it until the 60 second fallback.';

comment on column public.sms_inbound_jobs.suppressing_run_ids is
  'AiFlow runs that own this suppressed turn. Null means suppression was not a flow decision (staff, Safe Mode, duplicate, explicit stop) and the backstop leaves the row alone. An empty array means a flow decision suppressed the reply but no run id resolved.';

comment on column public.sms_inbound_jobs.suppressed_backstop_at is
  'When the suppressed-reply backstop handled this row: owning-run reply or team alert evidence found, or the backstop team alert sent. Null means the sweep still owes this row a check.';

-- Historical suppressed closes predate owner recording, so the sweep
-- cannot judge them and must not page the team for old leads on deploy.
-- Mark them handled; only rows suppressed from here on are swept.
update public.sms_inbound_jobs
set suppressed_backstop_at = pg_catalog.now()
where status = 'done'
  and last_error = 'suppressed_by_ai_flow'
  and suppressed_backstop_at is null;

create index if not exists sms_inbound_jobs_suppressed_backstop_idx
  on public.sms_inbound_jobs (created_at)
  where suppress_reply = true
    and staff_kind is null
    and suppressed_backstop_at is null
    and deleted_at is null;

-- Unsuppress, reopen, and slide in one transaction.
--
-- Same lock order as 20261114184656 (the contact's open jobs in
-- (created_at, id) order, then the target row), plus the race repair:
--
--   * pending: clear suppress_reply, stamp the decision final, slide.
--   * processing: a fallback claim beat the webhook. Clear suppress_reply
--     and stamp final; the worker re-reads the row in its suppress branch
--     and requeues instead of closing suppressed.
--   * done with last_error = 'suppressed_by_ai_flow' and NO final decision:
--     the fallback claim already closed it. Reopen to pending with
--     suppress_reply false, last_error cleared, the decision stamped final,
--     and the wasted claim attempt handed back.
--   * done with a final decision, or with suppressing_run_ids recorded:
--     genuinely flow-owned. Never reopen, never unsuppress.
--   * any other done row (terminal by design): untouched.
--
-- A webhook retry after a successful unsuppress finds the row pending with
-- the decision already final and suppress_reply already false; it still
-- slides the quiet window, exactly like before.
create or replace function public.unsuppress_and_slide_sms_reply(
  p_business_id uuid,
  p_telnyx_event_id text,
  p_customer_e164 text
) returns timestamptz
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_id uuid;
  v_job public.sms_inbound_jobs%rowtype;
begin
  select id into v_id
  from public.sms_inbound_jobs
  where business_id = p_business_id
    and telnyx_event_id = p_telnyx_event_id
    and status in ('pending', 'processing', 'done')
    and deleted_at is null
  order by created_at, id
  limit 1;

  if v_id is null then
    return null;
  end if;

  if p_customer_e164 is not null and btrim(p_customer_e164) <> '' then
    perform 1
    from public.sms_inbound_jobs
    where business_id = p_business_id
      and customer_e164 = p_customer_e164
      and status in ('pending', 'processing')
      and deleted_at is null
    order by created_at, id
    for update;
  end if;

  -- The target row itself, after the open set: a done row is not in that
  -- set, and locking it last keeps one global order for every caller.
  select * into v_job
  from public.sms_inbound_jobs
  where id = v_id
  for update;

  if not found or v_job.deleted_at is not null then
    return null;
  end if;

  -- Genuinely flow-owned: a suppressing decision was recorded for this row.
  -- An unsuppress call must never undo it, whatever a retry re-evaluated.
  if v_job.suppressing_run_ids is not null then
    return null;
  end if;

  if v_job.status = 'done' then
    -- Only the fallback-claim close is reopenable: suppressed_by_ai_flow
    -- with no final decision. A final decision means the suppression was
    -- deliberate (or already repaired), and every other done row is
    -- terminal by design.
    if v_job.last_error is distinct from 'suppressed_by_ai_flow'
       or v_job.reply_decision_final_at is not null then
      return null;
    end if;
    update public.sms_inbound_jobs
    set
      status = 'pending',
      suppress_reply = false,
      last_error = null,
      processing_started_at = null,
      attempt_count = greatest(0, attempt_count - 1),
      reply_decision_final_at = pg_catalog.now(),
      updated_at = pg_catalog.now()
    where id = v_id;
  elsif v_job.status in ('pending', 'processing') then
    update public.sms_inbound_jobs
    set
      suppress_reply = false,
      reply_decision_final_at = coalesce(reply_decision_final_at, pg_catalog.now()),
      updated_at = pg_catalog.now()
    where id = v_id;
  else
    return null;
  end if;

  if p_customer_e164 is null or btrim(p_customer_e164) = '' then
    return null;
  end if;

  return public.slide_sms_reply_window(p_business_id, p_customer_e164, v_id);
end;
$$;

-- Same claim as 20261114184656 (per-contact serialization, reply_not_before
-- quiet window, lock order), plus the decision gate: a customer job whose
-- reply decision is not final is not claimable until it is older than
-- 60 seconds. Staff jobs are exempt (their decision is known at insert and
-- stamped final; the exemption also covers rows queued before this
-- migration). The 60 second fallback bounds a dead webhook: the row is
-- claimed, and if it closes suppressed the backstop sweep alerts the team
-- instead of swallowing the text.
create or replace function claim_sms_inbound_jobs(p_limit integer default 5)
returns setof sms_inbound_jobs
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  return query
  with cte as (
    select j.id
    from sms_inbound_jobs j
    where j.status = 'pending'
      and (j.reply_not_before is null or j.reply_not_before <= pg_catalog.now())
      and (
        j.staff_kind is not null
        or j.reply_decision_final_at is not null
        or j.created_at <= pg_catalog.now() - interval '60 seconds'
      )
      and not exists (
        select 1
        from sms_inbound_jobs p
        where p.business_id = j.business_id
          and p.customer_e164 = j.customer_e164
          and p.id <> j.id
          and (
            p.status = 'processing'
            or (
              p.status = 'pending'
              and (p.created_at, p.id) < (j.created_at, j.id)
            )
          )
      )
    order by j.created_at
    for update skip locked
    limit greatest(1, least(p_limit, 50))
  )
  update sms_inbound_jobs j
  set
    status = 'processing',
    processing_started_at = now(),
    attempt_count = j.attempt_count + 1,
    outbound_idempotency_key = coalesce(j.outbound_idempotency_key, gen_random_uuid()),
    updated_at = now()
  from cte
  where j.id = cte.id
  returning j.*;
end;
$$;

-- Same reclaim as 20261205081310, plus the decision stamp: a stale claimed
-- or confirming row requeued unsuppressed has had its reply decision made
-- by the sweep (the worker answers or alerts), so it is final and claimable
-- at once, with no flow owner recorded.
create or replace function sms_reclaim_stale_processing_jobs(p_stale interval default interval '15 minutes')
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  n int;
  n_claimed_pending int;
  n_confirming int;
begin
  update sms_inbound_jobs
  set
    status = 'pending',
    processing_started_at = null,
    updated_at = now()
  where status = 'processing'
    and processing_started_at is not null
    and processing_started_at < now() - p_stale;
  get diagnostics n = row_count;

  update sms_inbound_jobs j
  set
    status = 'pending',
    suppress_reply = false,
    suppressing_run_ids = null,
    reply_decision_final_at = now(),
    processing_started_at = null,
    updated_at = now()
  where j.status = 'claimed'
    and j.created_at < now() - p_stale;
  get diagnostics n_claimed_pending = row_count;

  update sms_inbound_jobs j
  set
    status = 'pending',
    suppress_reply = false,
    suppressing_run_ids = null,
    reply_decision_final_at = now(),
    processing_started_at = null,
    updated_at = now()
  where j.status = 'confirming'
    and j.created_at < now() - p_stale;
  get diagnostics n_confirming = row_count;

  return coalesce(n, 0) + coalesce(n_claimed_pending, 0) + coalesce(n_confirming, 0);
end;
$$;

revoke execute on function public.unsuppress_and_slide_sms_reply(uuid, text, text) from public;
grant execute on function public.unsuppress_and_slide_sms_reply(uuid, text, text) to service_role;

grant execute on function public.claim_sms_inbound_jobs(integer) to service_role;

grant execute on function sms_reclaim_stale_processing_jobs(interval) to service_role;

comment on function public.unsuppress_and_slide_sms_reply(uuid, text, text) is
  'Clears suppress_reply, stamps reply_decision_final_at, and slides the quiet window in one transaction, looked up by telnyx event id so a webhook retry still slides. Reopens a done suppressed_by_ai_flow row whose decision was never final (the 60 second fallback claim beat the webhook); a row with suppressing_run_ids recorded is genuinely flow-owned and is never reopened.';

comment on function public.claim_sms_inbound_jobs(integer) is
  'Claims pending SMS inbound jobs, serialized per contact, skipping any job whose reply_not_before is still ahead and any customer job whose reply decision is not final (reply_decision_final_at null) until the 60 second fallback. Staff jobs are exempt from the decision gate.';

comment on function sms_reclaim_stale_processing_jobs(interval) is
  'Reclaims stale processing jobs to pending, and stale claimed or confirming explicit-stop rows to pending unsuppressed with the reply decision stamped final, so the worker classifies the text and alerts the owner. Returns the total reclaimed.';
