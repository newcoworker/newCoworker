-- Atomic append to contacts.imported_phone_mismatches.
--
-- CSV / FUB / lead-backlog imports record a number an import carried for a
-- contact's email that did not match the established phone. The append must
-- be one statement: a read-modify-write in the app loses one number when two
-- imports race on the same contact. The row lock serializes concurrent
-- appends; a number already present is a no-op; the list is capped so a bad
-- import cannot grow it without bound. Callers log a failure and keep the
-- row's outcome: the record is best-effort, never a reason to fail an import.
--
-- grants: append_imported_phone_mismatch is granted to service_role below.

create or replace function public.append_imported_phone_mismatch(
  p_business_id uuid,
  p_contact_id uuid,
  p_phone text,
  p_max_items integer default 25
)
returns text[]
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_list text[];
begin
  if p_phone is null or p_phone !~ '^\+[1-9][0-9]{6,15}$' then
    raise exception 'append_imported_phone_mismatch: phone is not a usable E.164 number';
  end if;
  if p_max_items is null or p_max_items < 1 then
    raise exception 'append_imported_phone_mismatch: max items must be at least 1';
  end if;

  select imported_phone_mismatches into v_list
    from public.contacts
   where business_id = p_business_id
     and id = p_contact_id
     for update;
  if not found then
    raise exception 'append_imported_phone_mismatch: contact not found';
  end if;
  v_list := coalesce(v_list, '{}'::text[]);
  if p_phone = any (v_list) then
    return v_list;
  end if;
  v_list := v_list || p_phone;
  if array_length(v_list, 1) > p_max_items then
    v_list := v_list[array_length(v_list, 1) - p_max_items + 1:];
  end if;
  update public.contacts
     set imported_phone_mismatches = v_list,
         updated_at = now()
   where id = p_contact_id;
  return v_list;
end;
$$;

revoke execute on function public.append_imported_phone_mismatch(uuid, uuid, text, integer) from public;
revoke execute on function public.append_imported_phone_mismatch(uuid, uuid, text, integer) from anon, authenticated;
grant execute on function public.append_imported_phone_mismatch(uuid, uuid, text, integer)
  to service_role;

comment on function public.append_imported_phone_mismatch(uuid, uuid, text, integer) is
  'Atomically appends a number to a contact imported_phone_mismatches list (no-op when already present, capped at p_max_items). Service-role only.';
