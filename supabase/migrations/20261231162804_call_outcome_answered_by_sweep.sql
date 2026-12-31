-- A place_ai_call outcome now carries an answered_by companion naming the
-- teammate who actually answered a live handoff. The timeout sweep is one
-- of its writers: a lapsed park connected nobody, so it blanks answered_by
-- beside reason/label, or a retry attempt reusing the outcome var could
-- inherit the previous attempt's answerer. Function body otherwise
-- identical to 20261016190354.
--
-- grants: none (resume_overdue_call_waits): re-creating an existing function;
-- its revoke/grant posture is set below, unchanged from the original.

create or replace function public.resume_overdue_call_waits()
returns int
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_warm int;
  v_rest int;
begin
  update public.ai_flow_runs
  set status = 'queued',
      claimed_at = null,
      respond_by_at = null,
      context = jsonb_set(
        jsonb_set(
          jsonb_set(
            jsonb_set(
              context,
              array['vars', coalesce(context -> 'waiting_call' ->> 'save_as', 'warm_call_outcome')],
              to_jsonb('failed'::text),
              true
            ),
            array['vars', coalesce(context -> 'waiting_call' ->> 'save_as', 'warm_call_outcome') || '_continue'],
            to_jsonb('yes'::text),
            true
          ),
          array['vars', coalesce(context -> 'waiting_call' ->> 'marker', '__warm_unknown')],
          to_jsonb('1'::text),
          true
        ),
        '{waiting_call,result}',
        to_jsonb('timeout'::text),
        true
      )
  where status = 'awaiting_call'
    and respond_by_at is not null
    and respond_by_at < now()
    and starts_with(coalesce(context -> 'waiting_call' ->> 'marker', ''), '__warm_');
  get diagnostics v_warm = row_count;

  update public.ai_flow_runs
  set status = 'queued',
      claimed_at = null,
      respond_by_at = null,
      context = jsonb_set(
        jsonb_set(
          jsonb_set(
            jsonb_set(
              jsonb_set(
                jsonb_set(
                  context,
                  array['vars', coalesce(context -> 'waiting_call' ->> 'save_as', 'call_outcome')],
                  to_jsonb('no_answer'::text),
                  true
                ),
                array['vars', coalesce(context -> 'waiting_call' ->> 'save_as', 'call_outcome') || '_reason'],
                to_jsonb(''::text),
                true
              ),
              array['vars', coalesce(context -> 'waiting_call' ->> 'save_as', 'call_outcome') || '_label'],
              to_jsonb('no answer yet'::text),
              true
            ),
            array['vars', coalesce(context -> 'waiting_call' ->> 'save_as', 'call_outcome') || '_answered_by'],
            to_jsonb(''::text),
            true
          ),
          array['vars', coalesce(context -> 'waiting_call' ->> 'marker', '__called_unknown')],
          to_jsonb('1'::text),
          true
        ),
        '{waiting_call,result}',
        to_jsonb('timeout'::text),
        true
      )
  where status = 'awaiting_call'
    and respond_by_at is not null
    and respond_by_at < now()
    and not starts_with(coalesce(context -> 'waiting_call' ->> 'marker', ''), '__warm_');
  get diagnostics v_rest = row_count;

  return v_warm + v_rest;
end;
$$;

revoke execute on function public.resume_overdue_call_waits() from public, anon, authenticated;
grant execute on function public.resume_overdue_call_waits() to service_role;

comment on function public.resume_overdue_call_waits is
  'Backstop for a parked call whose end webhook never arrived. A warm-call marker (__warm_%) re-queues with failed and <saveAs>_continue=yes so the booking text still goes out. Every other run gets the no_answer sentinel plus its reason/label/answered_by companion vars.';
