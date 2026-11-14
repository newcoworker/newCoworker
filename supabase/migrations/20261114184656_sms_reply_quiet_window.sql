-- Sliding quiet window for inbound SMS bursts.
--
-- Tom Granata, the HQ tenant, 2026-11-13 13:20 UTC, sent three texts in
-- 9.7 seconds ("How much", "I'm interested", "Very"). claim_sms_inbound_jobs
-- took each one on its own 30-second cron tick, and the model sent three
-- replies. The 5-second near-duplicate window only drops near-identical
-- wording, and the first gap was 5.890 seconds of different words, so it
-- never applied.
--
-- reply_not_before is the earliest a pending job may be claimed. Each new
-- replyable text from the same contact slides the OLDEST open job's stamp
-- to min(anchor.created_at + 60 seconds, triggering.created_at + 12 seconds)
-- and never earlier than the stamp already there. A job already processing
-- keeps its clock; the new text gets its own window measured from its own
-- insert, so a webhook retry cannot push it again. The cap is what stops a
-- long burst from holding the reply forever.
--
-- close_sms_reply_burst runs after a claim. If a newer replyable text is
-- still inside the quiet window and the anchor has not hit the cap, the
-- claim is handed back. Otherwise the contiguous chain (each text within
-- 12 seconds of the previous one, none past 60 seconds after the first)
-- is marked done (last_error coalesced_into:<anchor>) and the joined text
-- is stored on the anchor so a retry still sees the whole burst. A text
-- a minute later stays pending for its own turn.
--
-- 12 seconds and 60 seconds are lockstep with SMS_REPLY_QUIET_MS and
-- SMS_REPLY_QUIET_MAX_MS in supabase/functions/_shared/sms_reply_window.ts.
--
-- grants: sms_inbound_job_text, slide_sms_reply_window, close_sms_reply_burst,
-- and the replaced claim_sms_inbound_jobs are granted to service_role below.
-- The worker and the webhook call the RPCs. sms_inbound_job_text is also
-- granted so a test can pin the payload extractor.

alter table public.sms_inbound_jobs
  add column if not exists reply_not_before timestamptz,
  add column if not exists burst_text text,
  add column if not exists burst_parts integer;

comment on column public.sms_inbound_jobs.reply_not_before is
  'Earliest time claim_sms_inbound_jobs may take this pending job. Null means immediately. Slid forward by slide_sms_reply_window as more texts arrive from the same contact, capped at 60s after the first text of the burst.';

comment on column public.sms_inbound_jobs.burst_text is
  'Joined inbound text of a burst this job is answering. Set by close_sms_reply_burst so a retry still sees every bubble after the siblings are marked done.';

comment on column public.sms_inbound_jobs.burst_parts is
  'How many non-empty inbound parts burst_text joined. 2 or more tells the worker to ask for one reply that covers every line.';

-- Text the coworker should answer, from a stored Telnyx envelope. Mirrors
-- inboundSmsBody plus the worker's photo stand-in, so a caption-less MMS
-- in a burst is not dropped on the floor.
create or replace function public.sms_inbound_job_text(p_payload jsonb)
returns text
language sql
immutable
as $$
  select case
    when btrim(coalesce(v.body, '')) <> '' then btrim(v.body)
    when coalesce(v.photos, 0) > 0 then '(The texter sent a photo with no text.)'
    else ''
  end
  from (
    select
      coalesce(
        case
          when jsonb_typeof(p_payload #> '{data,payload,body}') = 'object' then
            coalesce(
              p_payload #>> '{data,payload,body,text}',
              p_payload #>> '{data,payload,body,suggestion_response,text}'
            )
          else null
        end,
        p_payload #>> '{data,payload,text}',
        case
          when jsonb_typeof(p_payload #> '{data,payload,body}') = 'string'
            then p_payload #>> '{data,payload,body}'
          else null
        end
      ) as body,
      case
        when lower(btrim(coalesce(p_payload #>> '{data,payload,media,0,content_type}', '')))
          in ('image/jpeg', 'image/png', 'image/webp')
          or lower(btrim(coalesce(p_payload #>> '{data,payload,media,1,content_type}', '')))
            in ('image/jpeg', 'image/png', 'image/webp')
          or lower(btrim(coalesce(p_payload #>> '{data,payload,media,2,content_type}', '')))
            in ('image/jpeg', 'image/png', 'image/webp')
        then 1
        else 0
      end as photos
  ) v;
$$;

create or replace function public.slide_sms_reply_window(
  p_business_id uuid,
  p_customer_e164 text,
  p_job_id uuid
) returns timestamptz
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_trigger public.sms_inbound_jobs%rowtype;
  v_anchor public.sms_inbound_jobs%rowtype;
  v_prev timestamptz;
  v_not_before timestamptz;
  v_processing boolean;
begin
  if p_customer_e164 is null or btrim(p_customer_e164) = '' or p_job_id is null then
    return null;
  end if;

  -- Lock the contact's open jobs in (created_at, id) order BEFORE reading
  -- the trigger, the same order close_sms_reply_burst uses, so the two
  -- cannot deadlock.
  perform 1
  from public.sms_inbound_jobs
  where business_id = p_business_id
    and customer_e164 = p_customer_e164
    and status in ('pending', 'processing')
    and deleted_at is null
  order by created_at, id
  for update;

  select * into v_trigger
  from public.sms_inbound_jobs
  where id = p_job_id;

  if not found
     or v_trigger.business_id is distinct from p_business_id
     or v_trigger.customer_e164 is distinct from p_customer_e164
     or v_trigger.status <> 'pending'
     or v_trigger.staff_kind is not null
     or coalesce(v_trigger.suppress_reply, false)
     or v_trigger.deleted_at is not null then
    return null;
  end if;

  select exists (
    select 1
    from public.sms_inbound_jobs
    where business_id = p_business_id
      and customer_e164 = p_customer_e164
      and status = 'processing'
      and deleted_at is null
      and staff_kind is null
  ) into v_processing;

  if v_processing then
    -- The in-flight reply owns the earlier texts. This message waits out
    -- its own quiet window, measured from its insert time.
    v_not_before := least(
      v_trigger.created_at + interval '60 seconds',
      v_trigger.created_at + interval '12 seconds'
    );
    update public.sms_inbound_jobs
    set
      reply_not_before = greatest(coalesce(reply_not_before, v_not_before), v_not_before),
      updated_at = pg_catalog.now()
    where id = v_trigger.id
      and status = 'pending';
    return v_not_before;
  end if;

  select * into v_anchor
  from public.sms_inbound_jobs
  where business_id = p_business_id
    and customer_e164 = p_customer_e164
    and status = 'pending'
    and deleted_at is null
    and staff_kind is null
    and coalesce(suppress_reply, false) = false
  order by created_at, id
  limit 1;

  if not found then
    return null;
  end if;

  -- The bubble this text follows. A gap over 12 seconds, or a text past
  -- the 60 second cap, is a new turn: do not push the first reply later.
  select created_at into v_prev
  from public.sms_inbound_jobs
  where business_id = p_business_id
    and customer_e164 = p_customer_e164
    and status = 'pending'
    and deleted_at is null
    and staff_kind is null
    and coalesce(suppress_reply, false) = false
    and (created_at, id) < (v_trigger.created_at, v_trigger.id)
  order by created_at desc, id desc
  limit 1;

  if found and (
       v_trigger.created_at > v_prev + interval '12 seconds'
    or v_trigger.created_at > v_anchor.created_at + interval '60 seconds'
  ) then
    v_not_before := v_trigger.created_at + interval '12 seconds';
    update public.sms_inbound_jobs
    set
      reply_not_before = greatest(coalesce(reply_not_before, v_not_before), v_not_before),
      updated_at = pg_catalog.now()
    where id = v_trigger.id
      and status = 'pending';
    return v_not_before;
  end if;

  v_not_before := least(
    v_anchor.created_at + interval '60 seconds',
    v_trigger.created_at + interval '12 seconds'
  );
  v_not_before := greatest(coalesce(v_anchor.reply_not_before, v_not_before), v_not_before);

  update public.sms_inbound_jobs
  set
    reply_not_before = v_not_before,
    updated_at = pg_catalog.now()
  where id = v_anchor.id
    and status = 'pending';

  return v_not_before;
end;
$$;

-- Unsuppress and slide in one transaction. Two round trips left a gap where
-- claim_sms_inbound_jobs could take the job with a null reply_not_before
-- (immediately claimable) and answer the first bubble alone. Looking the
-- job up by event id also covers a webhook retry that did not insert a new
-- row, so that retry still slides.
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
begin
  select id into v_id
  from public.sms_inbound_jobs
  where business_id = p_business_id
    and telnyx_event_id = p_telnyx_event_id
    and status = 'pending'
    and deleted_at is null
  order by created_at, id
  limit 1;

  if v_id is null then
    return null;
  end if;

  -- Lock the contact's open jobs in (created_at, id) order BEFORE updating
  -- the trigger row. Updating first locked that row out of order, and
  -- slide_sms_reply_window then waited on an older row another transaction
  -- already held: a deadlock, and the rolled-back update left suppress_reply
  -- true so the customer got no reply.
  if p_customer_e164 is not null and btrim(p_customer_e164) <> '' then
    perform 1
    from public.sms_inbound_jobs
    where business_id = p_business_id
      and customer_e164 = p_customer_e164
      and status in ('pending', 'processing')
      and deleted_at is null
    order by created_at, id
    for update;
  else
    perform 1
    from public.sms_inbound_jobs
    where id = v_id
    for update;
  end if;

  update public.sms_inbound_jobs
  set
    suppress_reply = false,
    updated_at = pg_catalog.now()
  where id = v_id
    and status = 'pending'
    and deleted_at is null;

  if p_customer_e164 is null or btrim(p_customer_e164) = '' then
    return null;
  end if;

  return public.slide_sms_reply_window(p_business_id, p_customer_e164, v_id);
end;
$$;

create or replace function public.close_sms_reply_burst(p_job_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_business_id uuid;
  v_customer_e164 text;
  v_job public.sms_inbound_jobs%rowtype;
  v_cursor timestamptz;
  v_not_before timestamptz;
  v_now timestamptz := pg_catalog.now();
  v_ids uuid[] := '{}'::uuid[];
  v_parts text[] := '{}'::text[];
  v_row record;
  v_text text;
  v_burst text;
  v_held timestamptz;
begin
  if p_job_id is null then
    return jsonb_build_object('action', 'skip');
  end if;

  select business_id, customer_e164
  into v_business_id, v_customer_e164
  from public.sms_inbound_jobs
  where id = p_job_id;

  if not found then
    return jsonb_build_object('action', 'skip');
  end if;

  -- Same (created_at, id) lock order as slide_sms_reply_window.
  if v_customer_e164 is not null then
    perform 1
    from public.sms_inbound_jobs
    where business_id = v_business_id
      and customer_e164 = v_customer_e164
      and status in ('pending', 'processing')
      and deleted_at is null
    order by created_at, id
    for update;
  else
    perform 1
    from public.sms_inbound_jobs
    where id = p_job_id
    for update;
  end if;

  select * into v_job from public.sms_inbound_jobs where id = p_job_id;
  if not found or v_job.status <> 'processing' then
    return jsonb_build_object('action', 'skip');
  end if;

  if v_job.burst_text is not null and btrim(v_job.burst_text) <> '' then
    return jsonb_build_object(
      'action', 'reply',
      'burst_text', v_job.burst_text,
      'parts', coalesce(v_job.burst_parts, 1)
    );
  end if;

  if v_job.staff_kind is not null
     or coalesce(v_job.suppress_reply, false)
     or v_job.customer_e164 is null
     or v_job.deleted_at is not null then
    return jsonb_build_object('action', 'reply', 'burst_text', '', 'parts', 0);
  end if;

  v_text := public.sms_inbound_job_text(v_job.payload);
  if v_text <> '' then
    v_parts := array_append(v_parts, v_text);
  end if;

  -- Contiguous chain only: each next text within 12 seconds of the previous
  -- one, and none past 60 seconds after the anchor. A text a minute later
  -- is the next turn (the 2026-07-13 FIFO test). A sibling already stamped
  -- into a future window is that next turn too.
  v_cursor := v_job.created_at;
  for v_row in
    select id, payload, created_at, reply_not_before
    from public.sms_inbound_jobs
    where business_id = v_job.business_id
      and customer_e164 = v_job.customer_e164
      and status = 'pending'
      and deleted_at is null
      and staff_kind is null
      and coalesce(suppress_reply, false) = false
      and id <> v_job.id
      and created_at >= v_job.created_at
    order by created_at, id
  loop
    exit when v_row.created_at > v_job.created_at + interval '60 seconds';
    exit when v_row.created_at > v_cursor + interval '12 seconds';
    exit when v_row.reply_not_before is not null and v_row.reply_not_before > v_now;
    v_ids := array_append(v_ids, v_row.id);
    v_text := public.sms_inbound_job_text(v_row.payload);
    if v_text <> '' then
      v_parts := array_append(v_parts, v_text);
    end if;
    v_cursor := v_row.created_at;
  end loop;

  -- A follow-up is inserted with suppress_reply still true while the webhook
  -- evaluates flows. That row is not part of the chain above, so a window
  -- that expires during the evaluation would answer the first bubble alone.
  -- Only a sibling inserted in the last 20 seconds is still in that
  -- evaluation. An older suppressed row is flow-owned and must not hold
  -- the reply.
  select created_at into v_held
  from public.sms_inbound_jobs
  where business_id = v_job.business_id
    and customer_e164 = v_job.customer_e164
    and status = 'pending'
    and deleted_at is null
    and staff_kind is null
    and coalesce(suppress_reply, false)
    and created_at >= v_job.created_at
    and created_at <= v_job.created_at + interval '60 seconds'
    and created_at <= v_cursor + interval '12 seconds'
    and created_at > v_now - interval '20 seconds'
  order by created_at, id
  limit 1;

  if found then
    v_not_before := least(
      v_job.created_at + interval '60 seconds',
      greatest(v_now + interval '5 seconds', v_held + interval '12 seconds')
    );
    v_not_before := greatest(coalesce(v_job.reply_not_before, v_not_before), v_not_before);
    update public.sms_inbound_jobs
    set
      status = 'pending',
      processing_started_at = null,
      attempt_count = greatest(0, attempt_count - 1),
      reply_not_before = v_not_before,
      updated_at = v_now
    where id = v_job.id
      and status = 'processing';
    return jsonb_build_object('action', 'wait', 'reply_not_before', v_not_before);
  end if;

  -- A LATER text in this chain is still inside the quiet window, and the
  -- anchor has not hit the cap. Hand the claim back. The anchor alone does
  -- not count: a single text is held by reply_not_before, which claim
  -- already honored, and holding it again would swallow every fresh job
  -- that never called slide (the 5xx retry tests). v_ids is discarded.
  if v_cursor > v_job.created_at
     and v_cursor > v_now - interval '12 seconds'
     and v_job.created_at > v_now - interval '60 seconds' then
    v_not_before := least(
      v_job.created_at + interval '60 seconds',
      v_cursor + interval '12 seconds'
    );
    v_not_before := greatest(coalesce(v_job.reply_not_before, v_not_before), v_not_before);
    update public.sms_inbound_jobs
    set
      status = 'pending',
      processing_started_at = null,
      attempt_count = greatest(0, attempt_count - 1),
      reply_not_before = v_not_before,
      updated_at = v_now
    where id = v_job.id
      and status = 'processing';
    return jsonb_build_object('action', 'wait', 'reply_not_before', v_not_before);
  end if;

  if cardinality(v_ids) > 0 then
    update public.sms_inbound_jobs
    set
      status = 'done',
      processing_started_at = null,
      last_error = 'coalesced_into:' || v_job.id::text,
      updated_at = v_now
    where id = any(v_ids)
      and status = 'pending';
  end if;

  v_burst := array_to_string(v_parts, E'\n');
  update public.sms_inbound_jobs
  set
    burst_text = nullif(v_burst, ''),
    burst_parts = cardinality(v_parts),
    updated_at = v_now
  where id = v_job.id;

  return jsonb_build_object(
    'action', 'reply',
    'burst_text', v_burst,
    'parts', cardinality(v_parts),
    'sibling_ids', to_jsonb(v_ids)
  );
end;
$$;

-- Same claim as 20260713170514, plus: a job whose reply_not_before is still
-- ahead is not claimable. A newer job for that contact stays behind it
-- (the older pending row still blocks), so the burst is not split across
-- workers. Null reply_not_before stays immediately claimable, which is
-- every job queued before this migration and every staff or flow-owned row.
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

revoke execute on function public.sms_inbound_job_text(jsonb) from public;
grant execute on function public.sms_inbound_job_text(jsonb) to service_role;

revoke execute on function public.slide_sms_reply_window(uuid, text, uuid) from public;
grant execute on function public.slide_sms_reply_window(uuid, text, uuid) to service_role;

revoke execute on function public.close_sms_reply_burst(uuid) from public;
grant execute on function public.close_sms_reply_burst(uuid) to service_role;

revoke execute on function public.unsuppress_and_slide_sms_reply(uuid, text, text) from public;
grant execute on function public.unsuppress_and_slide_sms_reply(uuid, text, text) to service_role;

grant execute on function public.claim_sms_inbound_jobs(integer) to service_role;

comment on function public.slide_sms_reply_window(uuid, text, uuid) is
  'Slides the quiet window for one contact when a replyable inbound SMS is queued. Extends the open burst only when the new text is within 12s of the previous bubble and inside the 60s cap. Otherwise the new text gets its own window and the first reply is not delayed.';

comment on function public.unsuppress_and_slide_sms_reply(uuid, text, text) is
  'Clears suppress_reply and slides the quiet window in one transaction, looked up by telnyx event id so a webhook retry still slides.';

comment on function public.close_sms_reply_burst(uuid) is
  'After a claim: wait and release if a newer text is still inside the quiet window, otherwise mark the rest of the burst done and store the joined text on the anchor.';

comment on function public.claim_sms_inbound_jobs(integer) is
  'Claims pending SMS inbound jobs, serialized per contact, skipping any job whose reply_not_before is still ahead. One worker answers a burst; a second worker cannot claim the same contact''s later bubbles while the first is in flight or the window is open.';
