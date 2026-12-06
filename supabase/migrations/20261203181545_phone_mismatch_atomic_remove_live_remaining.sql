-- Atomic remove from contacts.imported_phone_mismatches.
--
-- The mirror of append_imported_phone_mismatch (20261203125528): dismiss
-- and alias must remove one number without losing a number appended
-- concurrently. The row lock serializes concurrent appends and removes;
-- removing a number that is not present is a no-op returning the live
-- list. Callers return the list: the UI's remaining mismatches are the
-- live ones, not a snapshot taken before the action.
--
-- grants: remove_imported_phone_mismatch is granted to service_role below.

create or replace function public.remove_imported_phone_mismatch(
  p_business_id uuid,
  p_contact_id uuid,
  p_phone text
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
    raise exception 'remove_imported_phone_mismatch: phone is not a usable E.164 number';
  end if;

  select imported_phone_mismatches into v_list
    from public.contacts
   where business_id = p_business_id
     and id = p_contact_id
     for update;
  if not found then
    raise exception 'remove_imported_phone_mismatch: contact not found';
  end if;
  v_list := array_remove(coalesce(v_list, '{}'::text[]), p_phone);
  update public.contacts
     set imported_phone_mismatches = v_list,
         updated_at = now()
   where id = p_contact_id;
  return v_list;
end;
$$;

revoke execute on function public.remove_imported_phone_mismatch(uuid, uuid, text) from public;
revoke execute on function public.remove_imported_phone_mismatch(uuid, uuid, text) from anon, authenticated;
grant execute on function public.remove_imported_phone_mismatch(uuid, uuid, text)
  to service_role;

comment on function public.remove_imported_phone_mismatch(uuid, uuid, text) is
  'Atomically removes a number from a contact imported_phone_mismatches list (no-op when absent) and returns the live list. Service-role only.';

-- ---------------------------------------------------------------------------
-- Atomic mismatch remove + merge derives the remaining list live (PR #2320,
-- Bugbot round, threads SSYI/SSYT).
--
-- SSYT: dismissMismatchPhone / addMismatchAsAlias / applyMismatchNumber
-- wrote imported_phone_mismatches from an unlocked leftover snapshot,
-- so a number appended concurrently via append_imported_phone_mismatch
-- was lost. Two changes:
--
--   1. New remove_imported_phone_mismatch RPC (below): locks the row
--      and applies array_remove to the live list, the mirror of the
--      atomic append. dismiss and alias call it and return the live
--      list.
--   2. merge_customer_memories (replaced below, same 5-arg signature):
--      when p_carried has imported_phone_mismatches, the remaining list
--      is derived from the LIVE from-list under this transaction's row
--      lock, minus the applied number (p_into_e164), instead of writing
--      the app's snapshot verbatim. The key's presence is the signal;
--      its value is not used. Only the rekey path passes the key, and
--      there it always means "the from row's list minus the applied
--      number", so no other caller is affected.
--
-- SSYI is an app-side fix only (no migration): the bare-row cleanup
-- delete in applyMismatchNumber now reads the Supabase { error } result
-- instead of swallowing a failed delete.
-- ---------------------------------------------------------------------------

drop function if exists public.merge_customer_memories(uuid, text, text, jsonb, boolean);

create function public.merge_customer_memories(
  p_business_id uuid,
  p_from_e164 text,
  p_into_e164 text,
  p_carried jsonb default null,
  p_repoint_linked boolean default false
)
returns public.contacts
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_from public.contacts;
  v_into public.contacts;
  v_summary text;
  v_pinned text;
  v_from_last timestamptz;
  v_into_last timestamptz;
begin
  if p_from_e164 = p_into_e164 then
    raise exception 'merge_customer_memories: cannot merge a customer into itself';
  end if;

  -- Deterministic lock order (by e164) so two concurrent opposite-direction
  -- merges deadlock-proof into "second one errors on a missing row" instead.
  if p_from_e164 < p_into_e164 then
    select * into v_from from public.contacts
      where business_id = p_business_id and customer_e164 = p_from_e164 for update;
    select * into v_into from public.contacts
      where business_id = p_business_id and customer_e164 = p_into_e164 for update;
  else
    select * into v_into from public.contacts
      where business_id = p_business_id and customer_e164 = p_into_e164 for update;
    select * into v_from from public.contacts
      where business_id = p_business_id and customer_e164 = p_from_e164 for update;
  end if;

  if v_from.id is null then
    raise exception 'merge_customer_memories: source customer % not found', p_from_e164;
  end if;
  if v_into.id is null then
    raise exception 'merge_customer_memories: target customer % not found', p_into_e164;
  end if;

  v_summary := left(
    nullif(concat_ws(e'\n\n',
      nullif(trim(coalesce(v_into.summary_md, '')), ''),
      nullif(trim(coalesce(v_from.summary_md, '')), '')
    ), ''),
    4000
  );
  v_pinned := left(
    nullif(concat_ws(e'\n\n',
      nullif(trim(coalesce(v_into.pinned_md, '')), ''),
      nullif(trim(coalesce(v_from.pinned_md, '')), '')
    ), ''),
    2000
  );
  v_from_last := coalesce(v_from.last_interaction_at, '-infinity'::timestamptz);
  v_into_last := coalesce(v_into.last_interaction_at, '-infinity'::timestamptz);

  -- The carried fields ride in the same update as the merge itself, so a
  -- failure anywhere in this function rolls the merge back with them: no
  -- bare survivor, no orphaned rows. A carried key that is absent leaves
  -- the survivor's value alone; p_carried null means no carry at all.
  update public.contacts
     set display_name = coalesce(nullif(trim(coalesce(v_into.display_name, '')), ''), v_from.display_name),
         summary_md = v_summary,
         pinned_md = v_pinned,
         email = coalesce(v_into.email, v_from.email),
         interaction_count = v_into.interaction_count + v_from.interaction_count,
         total_interaction_count = v_into.total_interaction_count + v_from.total_interaction_count,
         last_interaction_at = nullif(greatest(v_from_last, v_into_last), '-infinity'::timestamptz),
         last_channel = case
           when v_from_last > v_into_last then coalesce(v_from.last_channel, v_into.last_channel)
           else coalesce(v_into.last_channel, v_from.last_channel)
         end,
         created_at = least(v_into.created_at, v_from.created_at),
         alias_e164s = (
           select coalesce(array_agg(distinct a), '{}'::text[])
           from unnest(v_into.alias_e164s || v_from.alias_e164s || array[v_from.customer_e164]) as a
           where a is not null and a <> v_into.customer_e164
         ),
         tags = case when p_carried ? 'tags'
           then (select coalesce(array_agg(x), '{}'::text[]) from jsonb_array_elements_text(p_carried->'tags') x)
           else v_into.tags end,
         owner_employee_id = case when p_carried ? 'owner_employee_id'
           then (p_carried->>'owner_employee_id')::uuid else v_into.owner_employee_id end,
         birthday = case when p_carried ? 'birthday'
           then (p_carried->>'birthday')::date else v_into.birthday end,
         sms_reply_mode = case when p_carried ? 'sms_reply_mode'
           then p_carried->>'sms_reply_mode' else v_into.sms_reply_mode end,
         preferred_language = case when p_carried ? 'preferred_language'
           then p_carried->>'preferred_language' else v_into.preferred_language end,
         language_source = case when p_carried ? 'language_source'
           then p_carried->>'language_source' else v_into.language_source end,
         lead_source = case when p_carried ? 'lead_source'
           then p_carried->>'lead_source' else v_into.lead_source end,
         never_auto_follow_up = case when p_carried ? 'never_auto_follow_up'
           then (p_carried->>'never_auto_follow_up')::boolean else v_into.never_auto_follow_up end,
         do_not_contact = case when p_carried ? 'do_not_contact'
           then (p_carried->>'do_not_contact')::boolean else v_into.do_not_contact end,
         do_not_contact_at = case when p_carried ? 'do_not_contact_at'
           then (p_carried->>'do_not_contact_at')::timestamptz else v_into.do_not_contact_at end,
         do_not_contact_reason = case when p_carried ? 'do_not_contact_reason'
           then p_carried->>'do_not_contact_reason' else v_into.do_not_contact_reason end,
         do_not_contact_quote = case when p_carried ? 'do_not_contact_quote'
           then p_carried->>'do_not_contact_quote' else v_into.do_not_contact_quote end,
         do_not_contact_source = case when p_carried ? 'do_not_contact_source'
           then p_carried->>'do_not_contact_source' else v_into.do_not_contact_source end,
         do_not_contact_source_id = case when p_carried ? 'do_not_contact_source_id'
           then p_carried->>'do_not_contact_source_id' else v_into.do_not_contact_source_id end,
         marketing_unsubscribed_at = case when p_carried ? 'marketing_unsubscribed_at'
           then (p_carried->>'marketing_unsubscribed_at')::timestamptz else v_into.marketing_unsubscribed_at end,
         -- SSYT: derive from the live from-list under this transaction's
         -- row lock, minus the applied number. The carried value is a
         -- pre-merge snapshot; writing it verbatim would lose a number
         -- appended concurrently via append_imported_phone_mismatch.
         imported_phone_mismatches = case when p_carried ? 'imported_phone_mismatches'
           then array_remove(coalesce(v_from.imported_phone_mismatches, '{}'::text[]), p_into_e164)
           else v_into.imported_phone_mismatches end,
         updated_at = now()
   where id = v_into.id
  returning * into v_into;

  -- Carry linked documents (policies, contracts, records) to the survivor
  -- BEFORE the delete; otherwise the FK's ON DELETE SET NULL silently
  -- orphans them from the person they belong to.
  update public.business_documents
     set contact_id = v_into.id,
         updated_at = now()
   where business_id = p_business_id
     and contact_id = v_from.id;

  -- Linked rows the merge used to orphan: re-point them to the survivor
  -- BEFORE the delete, in the same transaction. Gated on p_repoint_linked
  -- so only the rekey path takes it (the manual merge route re-points
  -- contact_notes itself). Business-scoped where the table carries
  -- business_id, matching the email-fold migration; contact_id is globally
  -- unique, so the unscoped tables need no business filter.
  if p_repoint_linked then
    update public.deals
       set contact_id = v_into.id
     where business_id = p_business_id
       and contact_id = v_from.id;
    update public.contact_notes
       set contact_id = v_into.id
     where business_id = p_business_id
       and contact_id = v_from.id;
    update public.todos
       set contact_id = v_into.id
     where contact_id = v_from.id;
    update public.zoom_transcript_imports
       set contact_id = v_into.id
     where contact_id = v_from.id;
    update public.custom_table_rows
       set contact_id = v_into.id
     where contact_id = v_from.id;
    update public.outreach_prospects
       set contact_id = v_into.id
     where business_id = p_business_id
       and contact_id = v_from.id;
    update public.email_campaign_recipients
       set contact_id = v_into.id
     where contact_id = v_from.id;
    update public.email_campaign_links
       set contact_id = v_into.id
     where business_id = p_business_id
       and contact_id = v_from.id;
  end if;

  delete from public.contacts where id = v_from.id;

  return v_into;
end;
$$;

revoke all on function public.merge_customer_memories(uuid, text, text, jsonb, boolean) from public;
grant execute on function public.merge_customer_memories(uuid, text, text, jsonb, boolean)
  to service_role;

comment on function public.merge_customer_memories(uuid, text, text, jsonb, boolean) is
  'Folds contacts(from) into contacts(into) for one business: concatenated summary/pinned (capped), summed counters, earliest first-seen, newest last-interaction, inherited email, the from-number recorded in alias_e164s, and linked business_documents re-pointed to the survivor. Deletes the from row. Optional p_carried (jsonb of profile fields to carry onto the survivor) and p_repoint_linked (re-point deals, contact_notes, todos, zoom_transcript_imports, custom_table_rows, outreach_prospects, email_campaign_recipients, email_campaign_links to the survivor) run in the same transaction as the merge, so a successful merge cannot leave a bare survivor or orphaned rows. When p_carried has imported_phone_mismatches, the remaining list is derived from the live from-list under the row lock minus the applied number (p_into_e164), so a concurrently appended number survives. Service-role only; the API route enforces ownership.';
