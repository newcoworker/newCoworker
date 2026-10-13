-- Keyset indexes and page functions for dashboard lists.
--
-- The owner lists used to stop at a fixed .limit(). A row past that line
-- never appeared, and sorting only reordered the loaded page. These
-- indexes match the (sort column, id) order the page functions walk.
-- The functions are service-role only: the dashboard routes check the
-- caller, then pass a business id, and every query filters on it.

create or replace function public.dashboard_like_pattern(p_raw text)
returns text
language sql
immutable
security invoker
set search_path = public
as $$
  select '%' || replace(replace(replace(coalesce(p_raw, ''), '\', '\\'), '%', '\%'), '_', '\_') || '%';
$$;

comment on function public.dashboard_like_pattern(text) is
  'A contains-style ILIKE pattern with backslash, percent, and underscore escaped for ESCAPE ''\''.';

grant execute on function public.dashboard_like_pattern(text) to service_role;

-- ---------------------------------------------------------------------------
-- Call history. Joins the contact name so a name search or name sort sees
-- every call, not only the ones already loaded. Name overrides (owner and
-- roster) arrive as jsonb because those names are not on the call row.
-- ---------------------------------------------------------------------------

create or replace function public.dashboard_call_history_page(
  p_business_id uuid,
  p_limit integer,
  p_sort text,
  p_ascending boolean,
  p_cursor_key text,
  p_cursor_id uuid,
  p_query text,
  p_name_overrides jsonb
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 41), 1), 101);
  v_asc boolean := coalesce(p_ascending, false);
  v_sort text := case
    when p_sort in ('label', 'direction', 'status', 'startedAt') then p_sort
    else 'startedAt'
  end;
  v_query text := nullif(btrim(coalesce(p_query, '')), '');
begin
  return (
    with overrides as (
      select e164, name, kind
      from jsonb_to_recordset(coalesce(p_name_overrides, '[]'::jsonb))
        as o(e164 text, name text, kind text)
      where e164 is not null
    ),
    base as (
      select
        t.*,
        coalesce(
          case when c.name_source = 'manual' then nullif(btrim(c.display_name), '') end,
          (
            select o.name from overrides o
            where o.e164 = t.caller_e164 and nullif(btrim(o.name), '') is not null
            limit 1
          ),
          nullif(btrim(c.display_name), ''),
          t.caller_e164,
          ''
        ) as display_name,
        case
          when exists (select 1 from overrides o where o.e164 = t.caller_e164 and o.kind = 'owner') then 'owner'
          when exists (select 1 from overrides o where o.e164 = t.caller_e164 and o.kind = 'employee') then 'employee'
          else null
        end as badge_kind,
        case v_sort
          when 'label' then lower(coalesce(
            case when c.name_source = 'manual' then nullif(btrim(c.display_name), '') end,
            (
              select o.name from overrides o
              where o.e164 = t.caller_e164 and nullif(btrim(o.name), '') is not null
              limit 1
            ),
            nullif(btrim(c.display_name), ''),
            t.caller_e164,
            ''
          ))
          when 'direction' then t.direction
          when 'status' then t.status
          else to_char(t.started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        end as sort_key
      from public.voice_call_transcripts t
      left join public.contacts c
        on c.business_id = t.business_id
       and c.customer_e164 = t.caller_e164
      where t.business_id = p_business_id
        and t.deleted_at is null
        and (
          v_query is null
          or coalesce(t.caller_e164, '') ilike public.dashboard_like_pattern(v_query) escape '\'
          or coalesce(t.summary, '') ilike public.dashboard_like_pattern(v_query) escape '\'
          or coalesce(c.display_name, '') ilike public.dashboard_like_pattern(v_query) escape '\'
          or exists (
            select 1 from overrides o
            where o.e164 = t.caller_e164
              and coalesce(o.name, '') ilike public.dashboard_like_pattern(v_query) escape '\'
          )
        )
    ),
    keyed as (
      select b.*, (b.sort_key is null or b.sort_key = '') as sort_empty
      from base b
    )
    select coalesce(jsonb_agg(to_jsonb(page_row) - 'ord' order by page_row.ord), '[]'::jsonb)
    from (
      select k.*, row_number() over (
        order by
          k.sort_empty asc,
          case when v_asc then k.sort_key end asc,
          case when not v_asc then k.sort_key end desc,
          case when v_asc then k.id end asc,
          case when not v_asc then k.id end desc
      ) as ord
      from keyed k
      where
        p_cursor_id is null
        or (
          coalesce(p_cursor_key, '') <> ''
          and (
            (
              not k.sort_empty
              and (
                (v_asc and (k.sort_key, k.id) > (p_cursor_key, p_cursor_id))
                or (not v_asc and (k.sort_key, k.id) < (p_cursor_key, p_cursor_id))
              )
            )
            or k.sort_empty
          )
        )
        or (
          coalesce(p_cursor_key, '') = ''
          and k.sort_empty
          and (
            (v_asc and k.id > p_cursor_id)
            or (not v_asc and k.id < p_cursor_id)
          )
        )
      order by
        k.sort_empty asc,
        case when v_asc then k.sort_key end asc,
        case when not v_asc then k.sort_key end desc,
        case when v_asc then k.id end asc,
        case when not v_asc then k.id end desc
      limit v_limit
    ) page_row
  );
end;
$$;

comment on function public.dashboard_call_history_page(uuid, integer, text, boolean, text, uuid, text, jsonb) is
  'One keyset page of call history for a business, with contact-name search and sort. Service-role only.';

grant execute on function public.dashboard_call_history_page(uuid, integer, text, boolean, text, uuid, text, jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- Text threads. Groups inbound jobs and (optionally) outbound log rows by
-- customer number. p_include_outbound is false for a residency tenant: the
-- outbound log lives on their box, and the app merges that arm itself.
-- p_e164s, when set, keeps only those numbers. A residency page that stopped
-- the inbound scan early uses it to recover counts for numbers that still
-- landed on the page through a newer outbound send.
-- ---------------------------------------------------------------------------

create or replace function public.dashboard_sms_threads_page(
  p_business_id uuid,
  p_limit integer,
  p_sort text,
  p_ascending boolean,
  p_cursor_key text,
  p_cursor_id text,
  p_query text,
  p_include_outbound boolean,
  p_name_overrides jsonb,
  p_e164s text[] default null
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  -- A positive limit is one page, capped at 101. Zero or below means every
  -- group: a residency name, count, or oldest-first sort aggregates once
  -- instead of re-running this GROUP BY per page, and the tail is not dropped.
  v_limit integer := case
    when p_limit is not null and p_limit <= 0 then null
    else least(greatest(coalesce(p_limit, 41), 1), 101)
  end;
  v_asc boolean := coalesce(p_ascending, false);
  v_sort text := case
    when p_sort in ('name', 'messageCount', 'lastMessageAt') then p_sort
    else 'lastMessageAt'
  end;
  v_query text := nullif(btrim(coalesce(p_query, '')), '');
begin
  return (
    with overrides as (
      select e164, name, kind
      from jsonb_to_recordset(coalesce(p_name_overrides, '[]'::jsonb))
        as o(e164 text, name text, kind text)
      where e164 is not null
    ),
    inbound_events as (
      select
        coalesce(
          nullif(btrim(j.customer_e164), ''),
          case
            when jsonb_typeof(j.payload #> '{data,payload,from}') = 'string'
              then j.payload #>> '{data,payload,from}'
            else j.payload #>> '{data,payload,from,phone_number}'
          end
        ) as e164,
        j.created_at,
        j.status::text as status,
        case
          when jsonb_typeof(j.payload #> '{data,payload,text}') = 'string'
            and btrim(j.payload #>> '{data,payload,text}') <> ''
            then j.payload #>> '{data,payload,text}'
          when jsonb_typeof(j.payload #> '{data,payload,body}') = 'string'
            and btrim(j.payload #>> '{data,payload,body}') <> ''
            then j.payload #>> '{data,payload,body}'
          when jsonb_typeof(j.payload #> '{data,payload,body,text}') = 'string'
            then j.payload #>> '{data,payload,body,text}'
          else coalesce(j.payload #>> '{data,payload,body,suggestion_response,text}', '')
        end as inbound_text,
        coalesce(
          nullif(btrim(j.assistant_reply_text), ''),
          nullif(btrim(j.rowboat_reply_cached), '')
        ) as reply_text
      from public.sms_inbound_jobs j
      where j.business_id = p_business_id
        and j.deleted_at is null
    ),
    inbound_norm as (
      select
        e164,
        created_at,
        status,
        case
          when coalesce(inbound_text, '') <> '' and reply_text is not null then 2
          else 1
        end as expanded,
        case
          when coalesce(inbound_text, '') <> '' then inbound_text
          when reply_text is not null then reply_text
          else '(no text)'
        end as preview
      from inbound_events
      where e164 is not null
        and (e164 ~ '^\+[1-9][0-9]{6,14}$' or e164 ~ '^[0-9]{3,8}$')
        and (p_e164s is null or e164 = any(p_e164s))
    ),
    outbound_events as (
      select
        o.to_e164 as e164,
        o.created_at,
        'done'::text as status,
        1 as expanded,
        o.body as preview
      from public.sms_outbound_log o
      where coalesce(p_include_outbound, true)
        and o.business_id = p_business_id
        and o.deleted_at is null
        and (p_e164s is null or o.to_e164 = any(p_e164s))
    ),
    events as (
      select e164, created_at, status, expanded, preview from inbound_norm
      union all
      select e164, created_at, status, expanded, preview from outbound_events
    ),
    grouped as (
      select
        e.e164,
        max(e.created_at) as last_at,
        sum(e.expanded)::int as message_count,
        (array_agg(e.preview order by e.created_at desc))[1] as preview,
        (array_agg(e.status order by e.created_at desc))[1] as last_status
      from events e
      group by e.e164
    ),
    named as (
      select
        g.e164,
        g.last_at,
        g.message_count,
        g.preview,
        g.last_status,
        coalesce(
          case when c.name_source = 'manual' then nullif(btrim(c.display_name), '') end,
          (
            select o.name from overrides o
            where o.e164 = g.e164 and nullif(btrim(o.name), '') is not null
            limit 1
          ),
          nullif(btrim(c.display_name), ''),
          g.e164
        ) as display_name,
        case
          when exists (select 1 from overrides o where o.e164 = g.e164 and o.kind = 'owner') then 'owner'
          when exists (select 1 from overrides o where o.e164 = g.e164 and o.kind = 'employee') then 'employee'
          else null
        end as badge_kind,
        case v_sort
          when 'name' then lower(coalesce(
            case when c.name_source = 'manual' then nullif(btrim(c.display_name), '') end,
            (
              select o.name from overrides o
              where o.e164 = g.e164 and nullif(btrim(o.name), '') is not null
              limit 1
            ),
            nullif(btrim(c.display_name), ''),
            g.e164
          ))
          when 'messageCount' then lpad(g.message_count::text, 12, '0')
          else to_char(g.last_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        end as sort_key
      from grouped g
      left join public.contacts c
        on c.business_id = p_business_id
       and c.customer_e164 = g.e164
    ),
    keyed as (
      select n.*, (n.sort_key is null or n.sort_key = '') as sort_empty
      from named n
      where
        v_query is null
        or n.e164 ilike public.dashboard_like_pattern(v_query) escape '\'
        or coalesce(n.display_name, '') ilike public.dashboard_like_pattern(v_query) escape '\'
        or coalesce(n.preview, '') ilike public.dashboard_like_pattern(v_query) escape '\'
    )
    select coalesce(jsonb_agg(to_jsonb(page_row) - 'ord' order by page_row.ord), '[]'::jsonb)
    from (
      select k.*, row_number() over (
        order by
          k.sort_empty asc,
          case when v_asc then k.sort_key end asc,
          case when not v_asc then k.sort_key end desc,
          case when v_asc then k.e164 end asc,
          case when not v_asc then k.e164 end desc
      ) as ord
      from keyed k
      where
        p_cursor_id is null
        or (
          coalesce(p_cursor_key, '') <> ''
          and (
            (
              not k.sort_empty
              and (
                (v_asc and (k.sort_key, k.e164) > (p_cursor_key, p_cursor_id))
                or (not v_asc and (k.sort_key, k.e164) < (p_cursor_key, p_cursor_id))
              )
            )
            or k.sort_empty
          )
        )
        or (
          coalesce(p_cursor_key, '') = ''
          and k.sort_empty
          and (
            (v_asc and k.e164 > p_cursor_id)
            or (not v_asc and k.e164 < p_cursor_id)
          )
        )
      order by
        k.sort_empty asc,
        case when v_asc then k.sort_key end asc,
        case when not v_asc then k.sort_key end desc,
        case when v_asc then k.e164 end asc,
        case when not v_asc then k.e164 end desc
      limit v_limit
    ) page_row
  );
end;
$$;

comment on function public.dashboard_sms_threads_page(uuid, integer, text, boolean, text, text, text, boolean, jsonb, text[]) is
  'One keyset page of SMS threads for a business. Service-role only. Outbound log rows are optional so a residency tenant can merge the box copy. p_e164s restricts the groups to an exact number list. A positive p_limit is capped at 101. p_limit of 0 returns every group after one aggregation.';

grant execute on function public.dashboard_sms_threads_page(uuid, integer, text, boolean, text, text, text, boolean, jsonb, text[]) to service_role;

-- ---------------------------------------------------------------------------
-- Contacts directory. One function serves the page and the Smart List
-- counts (p_count_only). Filters match the segment rules in
-- src/lib/segments/core.ts, including the owner and employee name overlay.
-- ---------------------------------------------------------------------------

create or replace function public.dashboard_contacts_page(
  p_business_id uuid,
  p_limit integer,
  p_sort text,
  p_ascending boolean,
  p_cursor_key text,
  p_cursor_id uuid,
  p_query text,
  p_tag text,
  p_tags_any text[],
  p_type text,
  p_owner_employee_id text,
  p_implicit_owner_id uuid,
  p_owner_e164s text[],
  p_employee_e164s text[],
  p_last_channel text,
  p_within_days integer,
  p_older_days integer,
  p_never boolean,
  p_created_within_days integer,
  p_name_overrides jsonb,
  p_count_only boolean
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 41), 1), 101);
  v_asc boolean := coalesce(p_ascending, false);
  v_sort text := case
    when p_sort in ('name', 'type', 'createdAt', 'updatedAt', 'lastInteractionAt') then p_sort
    else 'lastInteractionAt'
  end;
  v_query text := nullif(btrim(coalesce(p_query, '')), '');
begin
  return (
    with overrides as (
      select e164, name, kind
      from jsonb_to_recordset(coalesce(p_name_overrides, '[]'::jsonb))
        as o(e164 text, name text, kind text)
      where e164 is not null
    ),
    filtered as (
      select
        c.*,
        case v_sort
          when 'name' then lower(coalesce(
            case when c.name_source = 'manual' then nullif(btrim(c.display_name), '') end,
            (
              select o.name from overrides o
              where o.e164 = c.customer_e164 and nullif(btrim(o.name), '') is not null
              limit 1
            ),
            nullif(btrim(c.display_name), ''),
            c.customer_e164
          ))
          when 'type' then case
            when c.customer_e164 = any(coalesce(p_owner_e164s, '{}')) then 'owner'
            when c.customer_e164 = any(coalesce(p_employee_e164s, '{}')) then 'employee'
            else c.type
          end
          when 'createdAt' then to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          when 'updatedAt' then to_char(c.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          else to_char(c.last_interaction_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        end as sort_key
      from public.contacts c
      where c.business_id = p_business_id
        and (
          p_tag is null or btrim(p_tag) = ''
          or exists (
            select 1 from unnest(coalesce(c.tags, '{}')) as tag
            where lower(tag) = lower(p_tag)
          )
        )
        and (
          p_tags_any is null
          or exists (
            select 1
            from unnest(coalesce(c.tags, '{}')) as tag
            where lower(tag) in (select lower(x) from unnest(p_tags_any) as x)
          )
        )
        and (
          p_type is null or btrim(p_type) = ''
          or (
            case
              when c.customer_e164 = any(coalesce(p_owner_e164s, '{}')) then 'owner'
              when c.customer_e164 = any(coalesce(p_employee_e164s, '{}')) then 'employee'
              else c.type
            end
          ) = p_type
        )
        and (
          p_owner_employee_id is null or btrim(p_owner_employee_id) = ''
          or (
            p_owner_employee_id = 'none'
            and coalesce(c.owner_employee_id, p_implicit_owner_id) is null
          )
          or (
            p_owner_employee_id <> 'none'
            and coalesce(c.owner_employee_id, p_implicit_owner_id) = (
              case
                when p_owner_employee_id ~ '^[0-9a-fA-F-]{36}$' then p_owner_employee_id::uuid
                else null
              end
            )
          )
        )
        and (
          p_last_channel is null or btrim(p_last_channel) = ''
          or lower(coalesce(c.last_channel, '')) = lower(p_last_channel)
        )
        and (
          p_within_days is null
          or (
            c.last_interaction_at is not null
            and c.last_interaction_at >= now() - make_interval(days => p_within_days)
          )
        )
        and (
          p_older_days is null
          or c.last_interaction_at is null
          or c.last_interaction_at < now() - make_interval(days => p_older_days)
        )
        and (
          p_never is null
          or (p_never and c.total_interaction_count = 0)
          or (not p_never and c.total_interaction_count > 0)
        )
        and (
          p_created_within_days is null
          or c.created_at >= now() - make_interval(days => p_created_within_days)
        )
        and (
          v_query is null
          or c.customer_e164 ilike public.dashboard_like_pattern(v_query) escape '\'
          or coalesce(c.display_name, '') ilike public.dashboard_like_pattern(v_query) escape '\'
          or coalesce(c.summary_md, '') ilike public.dashboard_like_pattern(v_query) escape '\'
          or coalesce(c.email, '') ilike public.dashboard_like_pattern(v_query) escape '\'
          or c.type ilike public.dashboard_like_pattern(v_query) escape '\'
          or exists (
            select 1 from unnest(coalesce(c.tags, '{}')) as tag
            where tag ilike public.dashboard_like_pattern(v_query) escape '\'
          )
          or exists (
            select 1 from overrides o
            where o.e164 = c.customer_e164
              and coalesce(o.name, '') ilike public.dashboard_like_pattern(v_query) escape '\'
          )
        )
    ),
    keyed as (
      select f.*, (f.sort_key is null or f.sort_key = '') as sort_empty
      from filtered f
    )
    select case
      when coalesce(p_count_only, false) then
        jsonb_build_object('count', (select count(*) from keyed))
      else
        jsonb_build_object('rows', (
          select coalesce(jsonb_agg(to_jsonb(page_row) - 'ord' - 'sort_empty' order by page_row.ord), '[]'::jsonb)
          from (
            select k.*, row_number() over (
              order by
                k.sort_empty asc,
                case when v_asc then k.sort_key end asc,
                case when not v_asc then k.sort_key end desc,
                case when v_asc then k.id end asc,
                case when not v_asc then k.id end desc
            ) as ord
            from keyed k
            where
              p_cursor_id is null
              or (
                coalesce(p_cursor_key, '') <> ''
                and (
                  (
                    not k.sort_empty
                    and (
                      (v_asc and (k.sort_key, k.id) > (p_cursor_key, p_cursor_id))
                      or (not v_asc and (k.sort_key, k.id) < (p_cursor_key, p_cursor_id))
                    )
                  )
                  or k.sort_empty
                )
              )
              or (
                coalesce(p_cursor_key, '') = ''
                and k.sort_empty
                and (
                  (v_asc and k.id > p_cursor_id)
                  or (not v_asc and k.id < p_cursor_id)
                )
              )
            order by
              k.sort_empty asc,
              case when v_asc then k.sort_key end asc,
              case when not v_asc then k.sort_key end desc,
              case when v_asc then k.id end asc,
              case when not v_asc then k.id end desc
            limit v_limit
          ) page_row
        ))
    end
  );
end;
$$;

comment on function public.dashboard_contacts_page(uuid, integer, text, boolean, text, uuid, text, text, text[], text, text, uuid, text[], text[], text, integer, integer, boolean, integer, jsonb, boolean) is
  'One keyset page of the contacts directory, or a count when p_count_only is true. Service-role only.';

grant execute on function public.dashboard_contacts_page(uuid, integer, text, boolean, text, uuid, text, text, text[], text, text, uuid, text[], text[], text, integer, integer, boolean, integer, jsonb, boolean) to service_role;

create or replace function public.dashboard_contact_tags(p_business_id uuid)
returns text[]
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(array_agg(distinct tag order by tag), '{}'::text[])
  from (
    select btrim(unnest(tags)) as tag
    from public.contacts
    where business_id = p_business_id
  ) s
  where tag is not null and tag <> '';
$$;

comment on function public.dashboard_contact_tags(uuid) is
  'Distinct contact tags for one business, for the directory tag filter. Service-role only.';

grant execute on function public.dashboard_contact_tags(uuid) to service_role;

-- Keyset indexes. The partial ones skip soft-deleted rows, matching the
-- list queries. A sort plus id keeps two rows that share a timestamp in a
-- stable order.

create index if not exists voice_call_transcripts_business_started_id_idx
  on public.voice_call_transcripts (business_id, started_at desc, id desc)
  where deleted_at is null;

create index if not exists voice_call_transcripts_business_caller_id_idx
  on public.voice_call_transcripts (business_id, caller_e164, id desc)
  where deleted_at is null;

create index if not exists email_log_business_created_id_idx
  on public.email_log (business_id, created_at desc, id desc)
  where deleted_at is null;

create index if not exists notifications_business_created_id_idx
  on public.notifications (business_id, created_at desc, id desc)
  where deleted_at is null;

create index if not exists sms_inbound_jobs_business_created_id_idx
  on public.sms_inbound_jobs (business_id, created_at desc, id desc)
  where deleted_at is null;

create index if not exists sms_outbound_log_business_created_id_idx
  on public.sms_outbound_log (business_id, created_at desc, id desc)
  where deleted_at is null;

create index if not exists contacts_business_last_interaction_id_idx
  on public.contacts (business_id, last_interaction_at desc nulls last, id desc);

create index if not exists contacts_business_display_name_id_idx
  on public.contacts (business_id, display_name, id);

create index if not exists ai_flow_runs_business_created_id_idx
  on public.ai_flow_runs (business_id, created_at desc, id desc);

create index if not exists webchat_sessions_business_seen_id_idx
  on public.webchat_sessions (business_id, last_seen_at desc, id desc);

create index if not exists messenger_conversations_business_last_id_idx
  on public.messenger_conversations (business_id, last_user_message_at desc, id desc);

create index if not exists calendar_booking_dedupe_business_start_id_idx
  on public.calendar_booking_dedupe (business_id, start_at, id);

create index if not exists business_documents_business_created_id_idx
  on public.business_documents (business_id, created_at desc, id desc);

create index if not exists todos_business_created_id_idx
  on public.todos (business_id, created_at desc, id desc);

create index if not exists deals_business_created_id_idx
  on public.deals (business_id, created_at desc, id desc);

create index if not exists social_posts_business_created_id_idx
  on public.social_posts (business_id, created_at desc, id desc);

create index if not exists email_campaigns_business_created_id_idx
  on public.email_campaigns (business_id, created_at desc, id desc);

create index if not exists contact_notes_business_created_id_idx
  on public.contact_notes (business_id, created_at desc, id desc)
  where deleted_at is null;

create index if not exists scheduled_sms_business_created_id_idx
  on public.scheduled_sms (business_id, created_at desc, id desc);

create index if not exists dashboard_chat_threads_business_created_id_idx
  on public.dashboard_chat_threads (business_id, created_at desc, id desc);
