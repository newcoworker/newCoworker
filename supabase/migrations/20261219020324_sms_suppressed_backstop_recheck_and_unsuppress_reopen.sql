-- Suppressed-reply backstop recheck stamp, plus the unsuppress reopen
-- widening for the last unsuppress race ordering.
--
-- Recheck: the backstop sweep lists the oldest 25 eligible rows. A row
-- that decides to wait (inside grace, or an owning run still nonterminal)
-- stayed unmarked, so the oldest waiting rows could fill that window for
-- up to the 60 minute max wait while newer suppressed texts that already
-- needed a team alert were never listed. suppressed_backstop_recheck_at
-- is stamped on every wait decision; the sweep only lists rows whose
-- recheck time is null or due, so waiting rows leave the window.
--
-- Reopen: the worker suppress close is now conditional on suppress_reply
-- still being true, but a row closed suppressed AFTER the webhook stamped
-- the unsuppress decision final (suppress_reply false, final stamp set,
-- no owner array) could still exist from before that guard, or from any
-- other closer. The old reopen required reply_decision_final_at null, so
-- it refused exactly that residue, and the backstop candidate filter
-- (final decision, no owner) excluded it too: no reply, no team alert.
-- unsuppress_and_slide_sms_reply now reopens a done suppressed row with
-- no owner array when EITHER the decision never went final (fallback
-- claim beat the webhook) OR suppress_reply is false (the decision was
-- reply, the close disagreed). A row with suppressing_run_ids recorded
-- is genuinely flow-owned and is still never reopened; a final decision
-- with suppress_reply true and no owner is terminal by design and still
-- untouched. The backstop sweep also lists the residue arm directly, so
-- the text pages the team even if no webhook retry ever reopens it.
--
-- grants: the replaced unsuppress_and_slide_sms_reply is granted to
-- service_role below. The column and index need no grant.

alter table public.sms_inbound_jobs
  add column if not exists suppressed_backstop_recheck_at timestamptz;

comment on column public.sms_inbound_jobs.suppressed_backstop_recheck_at is
  'When the suppressed-reply backstop should re-examine a waiting row (inside grace, or an owning run still nonterminal). Stamped on every wait decision so waiting rows leave the bounded candidate window and cannot starve newer suppressed texts. Null means due now.';

-- The sweep now also lists unsuppress-race residue (suppress_reply false),
-- which the old partial index excluded. Replace it with the sweep shape.
drop index if exists public.sms_inbound_jobs_suppressed_backstop_idx;
create index if not exists sms_inbound_jobs_suppressed_backstop_idx
  on public.sms_inbound_jobs (created_at)
  where staff_kind is null
    and suppressed_backstop_at is null
    and deleted_at is null;

-- Same function as 20261218214424, with the done-branch reopen widened as
-- described above. Lock order unchanged.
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
    -- Reopenable closes only: suppressed_by_ai_flow with no owner array,
    -- where either the decision never went final (the fallback claim beat
    -- the webhook) or suppress_reply is false (the decision was reply and
    -- the close disagreed with it). A final decision with suppress_reply
    -- true is deliberate or terminal by design, and every other done row
    -- is terminal by design.
    if v_job.last_error is distinct from 'suppressed_by_ai_flow'
       or (v_job.reply_decision_final_at is not null and v_job.suppress_reply) then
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

revoke execute on function public.unsuppress_and_slide_sms_reply(uuid, text, text) from public;
grant execute on function public.unsuppress_and_slide_sms_reply(uuid, text, text) to service_role;

comment on function public.unsuppress_and_slide_sms_reply(uuid, text, text) is
  'Clears suppress_reply, stamps reply_decision_final_at, and slides the quiet window in one transaction, looked up by telnyx event id so a webhook retry still slides. Reopens a done suppressed_by_ai_flow row with no owner array whose decision was never final (the 60 second fallback claim beat the webhook) or whose suppress_reply is false (the decision was reply, the close disagreed); a row with suppressing_run_ids recorded is genuinely flow-owned and is never reopened.';
