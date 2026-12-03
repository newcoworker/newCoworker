-- ---------------------------------------------------------------------------
-- Rekey carry + linked-row re-point become atomic with the merge (PR #2320,
-- lupe data-loss round).
--
-- applyMismatchNumber used to run merge_customer_memories first (which
-- deletes the old contact row) and then carry the profile fields the RPC
-- does not copy (tags, owner, birthday, reply mode, language, lead source,
-- never_auto_follow_up, the do-not-contact flags, and the remaining
-- mismatches) and re-point the linked rows (deals, contact_notes, todos,
-- zoom_transcript_imports, custom_table_rows, outreach_prospects,
-- email_campaign_recipients, email_campaign_links) as separate
-- non-transactional calls. If either post-merge call failed, the old row
-- was already gone: the survivor sat at the bare row's defaults (including
-- do_not_contact = false, so a flagged contact could become textable
-- again) and the linked rows were already SET NULL, with the captured ids
-- only in memory and nothing logged for recovery. A retry could not rerun
-- the carry either: the used number is no longer pending, so the action
-- fails not_pending.
--
-- The fix moves both steps inside the merge RPC, so a successful merge
-- cannot leave a bare survivor or orphaned rows: the whole function body
-- runs in one transaction, and any failure rolls the merge back with it.
--
--   p_carried jsonb (default null) — the old profile's fields to carry
--     onto the survivor, as a flat object keyed by column name (tags,
--     owner_employee_id, birthday, sms_reply_mode, preferred_language,
--     language_source, lead_source, never_auto_follow_up, do_not_contact,
--     do_not_contact_at, do_not_contact_reason, do_not_contact_quote,
--     do_not_contact_source, do_not_contact_source_id,
--     marketing_unsubscribed_at, and
--     imported_phone_mismatches for the remaining pending numbers). A key
--     that is absent leaves the survivor's value alone; null means no
--     carry at all, so existing callers are unaffected.
--   p_repoint_linked boolean (default false) — when true, the eight linked
--     tables above are re-pointed from the old contact to the survivor
--     before the delete. Gated so the manual merge route (which re-points
--     contact_notes itself) and the email-fold path keep their current
--     behavior; only the rekey path passes true.
--
-- The signature changes, so this is DROP + CREATE rather than
-- CREATE OR REPLACE (which would leave the old 3-arg overload standing
-- beside the new one). The defaults keep every existing 3-arg call
-- working unchanged.
-- ---------------------------------------------------------------------------

drop function if exists public.merge_customer_memories(uuid, text, text);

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
         imported_phone_mismatches = case when p_carried ? 'imported_phone_mismatches'
           then (select coalesce(array_agg(x), '{}'::text[]) from jsonb_array_elements_text(p_carried->'imported_phone_mismatches') x)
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
  'Folds contacts(from) into contacts(into) for one business: concatenated summary/pinned (capped), summed counters, earliest first-seen, newest last-interaction, inherited email, the from-number recorded in alias_e164s, and linked business_documents re-pointed to the survivor. Deletes the from row. Optional p_carried (jsonb of profile fields to carry onto the survivor) and p_repoint_linked (re-point deals, contact_notes, todos, zoom_transcript_imports, custom_table_rows, outreach_prospects, email_campaign_recipients, email_campaign_links to the survivor) run in the same transaction as the merge, so a successful merge cannot leave a bare survivor or orphaned rows. Service-role only; the API route enforces ownership.';
