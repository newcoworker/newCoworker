-- One atomic upsert-by-key for the ai-flow worker, so two overlapping runs
-- cannot both insert the same row.
--
-- The bug: executeAddTableRow looked a row up by its upsert key in the
-- worker, then inserted when the lookup missed. Those steps are not
-- serialized, and field_values has no unique key to conflict on, so two
-- overlapping runs (a redelivery racing the first attempt, or two flows
-- filing the same lead) could both miss and both insert. The redelivery then
-- kept updating only the oldest row and left the duplicate in place. The
-- read-merge-write race on the update side was fixed the same way, by
-- moving the merge into custom_table_row_apply under the row lock; the
-- insert side needs the same treatment, because a lookup in the worker can
-- never be atomic with the insert that follows it.
--
-- The fix is one function that does the whole upsert in a single
-- transaction: take a per-key advisory lock first (hashtext on
-- table + key field + key value, the same two-argument pattern
-- record_customer_interaction uses), then look the row up by key, merge the
-- patch into it when it exists, or insert it when it does not. The lock is
-- held for the transaction (xact), so concurrent upserts for the same key
-- serialize; different keys never block each other. The merge uses the same
-- (field_values || patch) - clear semantics as custom_table_row_apply, and
-- the edit carriers are set the same way in both arms. The update proves it
-- landed with UPDATE ... RETURNING: a grid row delete is a hard delete and
-- does not take the per-key advisory lock, so it can commit between the
-- lookup and the update, and when it does the update changes no row and
-- the insert branch creates a fresh row instead of reporting an update on
-- the deleted id.
--
-- The row cap is enforced here, on the insert branch only: the caller cannot
-- know whether this call will insert, and a table at the cap must still
-- update its existing row. The worker's own count check stays for the
-- no-key insert path, which does not go through this function.
--
-- grants: service_role only (the worker's service-role client calls it).

create or replace function public.custom_table_row_upsert(
  p_business_id uuid,
  p_table_id uuid,
  p_key_field_id text,
  p_key_value text,
  p_patch jsonb,
  p_clear text[],
  p_replace boolean,
  p_set_contact boolean,
  p_contact_id uuid,
  p_edit_source text,
  p_edit_actor text,
  p_max_rows integer
)
returns table(row_id uuid, was_update boolean)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row_id uuid;
  v_is_update boolean;
  v_count integer;
  v_name text;
begin
  -- Serialize concurrent upserts for the same key (see the header comment).
  perform pg_advisory_xact_lock(
    hashtext('custom_table_row_upsert'),
    hashtext(p_table_id::text || ':' || p_key_field_id || ':' || p_key_value)
  );

  select id into v_row_id
    from public.custom_table_rows
   where table_id = p_table_id
     and field_values ->> p_key_field_id = p_key_value
   order by created_at asc
   limit 1;

  if v_row_id is not null then
    -- The update must prove it landed. A grid row delete is a hard delete
    -- and does not take the per-key advisory lock, so it can commit between
    -- the lookup above and this update. When it does, the update changes no
    -- row, RETURNING leaves v_row_id null, and the insert branch below
    -- creates a fresh row instead of reporting an update on the deleted id.
    update public.custom_table_rows
       set field_values = (
             case when p_replace then coalesce(p_patch, '{}'::jsonb)
                  else field_values || coalesce(p_patch, '{}'::jsonb)
             end
           ) - coalesce(p_clear, '{}'::text[]),
           contact_id = case when p_set_contact then p_contact_id else contact_id end,
           edit_source = p_edit_source,
           edit_actor = p_edit_actor,
           updated_at = now()
     where id = v_row_id
     returning id into v_row_id;
    if v_row_id is not null then
      v_is_update := true;
    end if;
  end if;

  if v_row_id is null then
    -- The cap lives here, not in the caller (see the header comment).
    select count(*) into v_count
      from public.custom_table_rows
     where table_id = p_table_id;
    if v_count >= p_max_rows then
      select name into v_name
        from public.custom_tables
       where id = p_table_id;
      raise exception '"%" is at % rows, which is the most a table can hold.',
        coalesce(v_name, 'table'), p_max_rows;
    end if;
    insert into public.custom_table_rows
      (business_id, table_id, contact_id, field_values, created_by, edit_source, edit_actor)
    values
      (p_business_id, p_table_id,
       case when p_set_contact then p_contact_id else null end,
       coalesce(p_patch, '{}'::jsonb), null, p_edit_source, p_edit_actor)
    returning id into v_row_id;
    v_is_update := false;
  end if;

  return query select v_row_id, v_is_update;
end;
$$;

comment on function public.custom_table_row_upsert is
  'Atomically upsert one custom-table row by key: lookup + merge-or-insert under a per-key advisory lock, so two overlapping runs cannot both insert. Merge is (field_values || patch) - clear, same as custom_table_row_apply; the row cap is enforced on the insert branch only. The update proves it landed with UPDATE ... RETURNING, so a row deleted between the lookup and the update falls through to a fresh insert instead of reporting an update on the deleted id.';

grant execute on function public.custom_table_row_upsert(
  uuid, uuid, text, text, jsonb, text[], boolean, boolean, uuid, text, text, integer
) to service_role;
