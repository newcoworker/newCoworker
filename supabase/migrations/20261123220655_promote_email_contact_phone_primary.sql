-- Re-stamp of 20261114223609_promote_email_contact_phone_primary.sql.
--
-- The original migration defined promote_email_contact_to_phone and
-- record_customer_interaction before those functions landed on main via
-- #2256 (20261115175946_promote_email_contact_to_phone.sql,
-- 20261115184103_fold_email_contact_into_phone.sql, and
-- 20261115203526_record_customer_interaction_phone_lock.sql). The old stamp
-- sorts before the phone-lock migration, so applying it as-is would run
-- before (on a fresh database) or be refused out of order (on production),
-- and its older promote body would overwrite main's newer one.
--
-- This file re-declares both functions with main's current bodies, verbatim:
-- promote_email_contact_to_phone as of 20261115184103 (collision fold, the
-- residency-journal delete-plus-insert thread move, manual name wins) and
-- record_customer_interaction as of 20261115203526 (the phone advisory lock
-- taken before the alias update, plus the promotion call). Applying this
-- migration after main's three is a no-op: it keeps both behaviors (inbound
-- promotion and the phone lock) and cannot regress either function.
--
-- grants: promote_email_contact_to_phone and record_customer_interaction are
-- granted to service_role below, matching main.

-- Fold an email-keyed contact into the contact that already owns the phone.
--
-- The previous version raised on that collision and wrote nothing. This
-- replaces the function so the phone row keeps tags, memories, interaction
-- counts, do-not-contact, and STOP, then the email-keyed row is deleted
-- after its links are re-pointed. A manual display_name wins over an auto
-- one, and name_source matches the name that survives. The thread move
-- stays a delete of the old key plus an insert of the new one.
--
-- This migration does not update any contact by itself.
--
-- grants: the replaced promote_email_contact_to_phone is granted to
-- service_role below.

create or replace function public.promote_email_contact_to_phone(
  p_business_id uuid,
  p_email_key text,
  p_phone text
)
returns public.contacts
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_email public.contacts;
  v_phone public.contacts;
  v_old_key text;
  v_kept_email text;
  v_source text[];
  v_aliases text[];
  v_alias text;
  v_thread public.sms_rowboat_threads;
  v_tags text[];
  v_seen text[];
  v_tag text;
  v_summary text;
  v_pinned text;
  v_from_last timestamptz;
  v_into_last timestamptz;
  v_reply text;
begin
  if p_phone is null or p_phone !~ '^\+[1-9][0-9]{6,15}$' then
    raise exception 'promote_email_contact_to_phone: phone is not a usable E.164 number';
  end if;
  if p_email_key is null or btrim(p_email_key) = '' then
    raise exception 'promote_email_contact_to_phone: email key is required';
  end if;

  -- Advisory locks before any row lock. '+' sorts before 'email:', so the
  -- phone row is locked first below. A caller that already holds the email
  -- row, such as record_customer_interaction's alias update, has to take
  -- this same phone advisory lock first. Otherwise that caller waits on the
  -- phone row while a promotion that already owns the phone row waits on
  -- the email row.
  perform pg_advisory_xact_lock(
    hashtext('promote_email_contact_to_phone'),
    hashtext(p_business_id::text || ':' || least(p_email_key, p_phone))
  );
  perform pg_advisory_xact_lock(
    hashtext('promote_email_contact_to_phone'),
    hashtext(p_business_id::text || ':' || greatest(p_email_key, p_phone))
  );

  -- Row locks in the same key order as the advisory locks.
  if p_email_key < p_phone then
    select * into v_email from public.contacts
      where business_id = p_business_id and customer_e164 = p_email_key
      for update;
    select * into v_phone from public.contacts
      where business_id = p_business_id and customer_e164 = p_phone
      for update;
  else
    select * into v_phone from public.contacts
      where business_id = p_business_id and customer_e164 = p_phone
      for update;
    select * into v_email from public.contacts
      where business_id = p_business_id and customer_e164 = p_email_key
      for update;
  end if;

  -- Already promoted (or the phone row is the only one left): idempotent.
  if v_email.id is null then
    if v_phone.id is not null then
      return v_phone;
    end if;
    raise exception 'promote_email_contact_to_phone: email-keyed contact % not found', p_email_key;
  end if;
  if v_email.customer_e164 not like 'email:%' then
    raise exception 'promote_email_contact_to_phone: % is not an email key', p_email_key;
  end if;
  if v_phone.id is not null and v_phone.id = v_email.id then
    return v_email;
  end if;

  v_old_key := v_email.customer_e164;
  v_kept_email := coalesce(
    nullif(btrim(coalesce(v_email.email, '')), ''),
    substring(v_email.customer_e164 from 7)
  );

  -- Conversation rows and a pending text stored under the email key follow
  -- the phone. A thread that already exists for the phone wins; the email-key
  -- thread is dropped rather than violating the primary key.
  --
  -- customer_e164 is part of the primary key. The residency journal records
  -- an UPDATE as an upsert of NEW only, so changing the key in place would
  -- leave the email-keyed row on a tenant box and also insert the phone
  -- copy. Delete the old key, then insert the new one, so the journal
  -- records a delete and an upsert.
  select * into v_thread
    from public.sms_rowboat_threads
   where business_id = p_business_id
     and customer_e164 = v_old_key;
  if found then
    delete from public.sms_rowboat_threads
     where business_id = p_business_id
       and customer_e164 = v_old_key;
    if not exists (
      select 1 from public.sms_rowboat_threads
       where business_id = p_business_id
         and customer_e164 = p_phone
    ) then
      v_thread.customer_e164 := p_phone;
      v_thread.updated_at := now();
      insert into public.sms_rowboat_threads select (v_thread).*;
    end if;
  end if;

  update public.sms_inbound_jobs
     set customer_e164 = p_phone
   where business_id = p_business_id
     and customer_e164 = v_old_key;

  update public.scheduled_sms
     set to_e164 = p_phone
   where business_id = p_business_id
     and to_e164 = v_old_key
     and status in ('pending', 'sending');

  update public.memory_entities
     set customer_e164 = p_phone,
         updated_at = now()
   where business_id = p_business_id
     and customer_e164 = v_old_key;

  -- A STOP recorded against the email key moves onto the phone. An existing
  -- stop on the phone stays a stop: owner_spam must not replace it.
  insert into public.sms_opt_outs (business_id, sender_e164, kind, set_at)
  select business_id, p_phone, kind, set_at
    from public.sms_opt_outs
   where business_id = p_business_id
     and sender_e164 = v_old_key
  on conflict (business_id, sender_e164) do update
    set kind = case
          when public.sms_opt_outs.kind = 'stop' then 'stop'
          else excluded.kind
        end,
        set_at = least(public.sms_opt_outs.set_at, excluded.set_at),
        updated_at = now();
  delete from public.sms_opt_outs
   where business_id = p_business_id
     and sender_e164 = v_old_key
     and sender_e164 <> p_phone;

  v_source := coalesce(v_email.alias_e164s, '{}'::text[]);
  if v_phone.id is not null then
    v_source := coalesce(v_phone.alias_e164s, '{}'::text[]) || v_source;
  end if;
  v_aliases := '{}'::text[];
  for v_alias in
    select a
      from unnest(v_source) as a
     where a is not null
       and a <> p_phone
       and a not like 'email:%'
       and (a ~ '^\+[1-9][0-9]{6,15}$' or a ~ '^[0-9]{3,8}$')
  loop
    if v_alias = any (v_aliases) then
      continue;
    end if;
    v_aliases := v_aliases || v_alias;
  end loop;

  if v_phone.id is null then
    update public.contacts
       set customer_e164 = p_phone,
           email = v_kept_email,
           alias_e164s = v_aliases,
           updated_at = now()
     where id = v_email.id
    returning * into v_email;
    return v_email;
  end if;

  v_tags := '{}'::text[];
  v_seen := '{}'::text[];
  for v_tag in
    select btrim(t)
      from unnest(coalesce(v_phone.tags, '{}'::text[]) || coalesce(v_email.tags, '{}'::text[])) as t
     where t is not null and btrim(t) <> ''
  loop
    if lower(v_tag) = any (v_seen) then
      continue;
    end if;
    v_seen := v_seen || lower(v_tag);
    v_tags := v_tags || v_tag;
    exit when cardinality(v_tags) >= 25;
  end loop;

  v_summary := left(
    nullif(concat_ws(e'\n\n',
      nullif(btrim(coalesce(v_phone.summary_md, '')), ''),
      nullif(btrim(coalesce(v_email.summary_md, '')), '')
    ), ''),
    4000
  );
  v_pinned := left(
    nullif(concat_ws(e'\n\n',
      nullif(btrim(coalesce(v_phone.pinned_md, '')), ''),
      nullif(btrim(coalesce(v_email.pinned_md, '')), '')
    ), ''),
    2000
  );
  v_from_last := coalesce(v_email.last_interaction_at, '-infinity'::timestamptz);
  v_into_last := coalesce(v_phone.last_interaction_at, '-infinity'::timestamptz);
  v_reply := case
    when v_phone.sms_reply_mode = 'suppress' or v_email.sms_reply_mode = 'suppress' then 'suppress'
    when v_phone.sms_reply_mode <> 'auto' then v_phone.sms_reply_mode
    else v_email.sms_reply_mode
  end;

  update public.contacts
     -- Manual wins, and name_source matches the name that survives. An auto
     -- phone label must not be frozen just because the email name was manual.
     set display_name = case
           when v_phone.name_source = 'manual' and nullif(btrim(coalesce(v_phone.display_name, '')), '') is not null then v_phone.display_name
           when v_email.name_source = 'manual' and nullif(btrim(coalesce(v_email.display_name, '')), '') is not null then v_email.display_name
           else coalesce(nullif(btrim(coalesce(v_phone.display_name, '')), ''), v_email.display_name)
         end,
         name_source = case
           when v_phone.name_source = 'manual' and nullif(btrim(coalesce(v_phone.display_name, '')), '') is not null then 'manual'
           when v_email.name_source = 'manual' and nullif(btrim(coalesce(v_email.display_name, '')), '') is not null then 'manual'
           when nullif(btrim(coalesce(v_phone.display_name, '')), '') is not null then v_phone.name_source
           else v_email.name_source
         end,
         summary_md = v_summary,
         pinned_md = v_pinned,
         email = coalesce(nullif(btrim(coalesce(v_phone.email, '')), ''), v_kept_email),
         interaction_count = v_phone.interaction_count + v_email.interaction_count,
         total_interaction_count = v_phone.total_interaction_count + v_email.total_interaction_count,
         last_interaction_at = nullif(greatest(v_from_last, v_into_last), '-infinity'::timestamptz),
         last_channel = case
           when v_from_last > v_into_last then coalesce(v_email.last_channel, v_phone.last_channel)
           else coalesce(v_phone.last_channel, v_email.last_channel)
         end,
         last_summarized_at = case
           when v_phone.last_summarized_at is null then v_email.last_summarized_at
           when v_email.last_summarized_at is null then v_phone.last_summarized_at
           else greatest(v_phone.last_summarized_at, v_email.last_summarized_at)
         end,
         created_at = least(v_phone.created_at, v_email.created_at),
         alias_e164s = v_aliases,
         tags = v_tags,
         sms_reply_mode = v_reply,
         owner_employee_id = coalesce(v_phone.owner_employee_id, v_email.owner_employee_id),
         birthday = coalesce(v_phone.birthday, v_email.birthday),
         marketing_unsubscribed_at = case
           when v_phone.marketing_unsubscribed_at is null then v_email.marketing_unsubscribed_at
           when v_email.marketing_unsubscribed_at is null then v_phone.marketing_unsubscribed_at
           else least(v_phone.marketing_unsubscribed_at, v_email.marketing_unsubscribed_at)
         end,
         preferred_language = coalesce(v_phone.preferred_language, v_email.preferred_language),
         language_source = case
           when v_phone.preferred_language is not null then v_phone.language_source
           else v_email.language_source
         end,
         lead_source = coalesce(v_phone.lead_source, v_email.lead_source),
         never_auto_follow_up = v_phone.never_auto_follow_up or v_email.never_auto_follow_up,
         phone_unreachable_at = coalesce(v_phone.phone_unreachable_at, v_email.phone_unreachable_at),
         phone_unreachable_reason = coalesce(v_phone.phone_unreachable_reason, v_email.phone_unreachable_reason),
         do_not_contact = v_phone.do_not_contact or v_email.do_not_contact,
         do_not_contact_at = case
           when v_phone.do_not_contact then v_phone.do_not_contact_at
           when v_email.do_not_contact then v_email.do_not_contact_at
           else null
         end,
         do_not_contact_reason = case
           when v_phone.do_not_contact then v_phone.do_not_contact_reason
           when v_email.do_not_contact then v_email.do_not_contact_reason
           else null
         end,
         do_not_contact_quote = case
           when v_phone.do_not_contact then v_phone.do_not_contact_quote
           when v_email.do_not_contact then v_email.do_not_contact_quote
           else null
         end,
         do_not_contact_source = case
           when v_phone.do_not_contact then v_phone.do_not_contact_source
           when v_email.do_not_contact then v_email.do_not_contact_source
           else null
         end,
         do_not_contact_source_id = case
           when v_phone.do_not_contact then v_phone.do_not_contact_source_id
           when v_email.do_not_contact then v_email.do_not_contact_source_id
           else null
         end,
         updated_at = now()
   where id = v_phone.id
  returning * into v_phone;

  -- Child rows that SET NULL on contact delete would otherwise lose the person.
  update public.business_documents
     set contact_id = v_phone.id,
         updated_at = now()
   where business_id = p_business_id
     and contact_id = v_email.id;
  update public.deals
     set contact_id = v_phone.id
   where business_id = p_business_id
     and contact_id = v_email.id;
  update public.contact_notes
     set contact_id = v_phone.id
   where business_id = p_business_id
     and contact_id = v_email.id;
  update public.todos
     set contact_id = v_phone.id
   where contact_id = v_email.id;
  update public.zoom_transcript_imports
     set contact_id = v_phone.id
   where contact_id = v_email.id;
  update public.custom_table_rows
     set contact_id = v_phone.id
   where contact_id = v_email.id;
  update public.outreach_prospects
     set contact_id = v_phone.id
   where business_id = p_business_id
     and contact_id = v_email.id;
  delete from public.email_campaign_recipients as losing
    using public.email_campaign_recipients as keeping
   where losing.contact_id = v_email.id
     and keeping.contact_id = v_phone.id
     and keeping.campaign_id = losing.campaign_id;
  update public.email_campaign_recipients
     set contact_id = v_phone.id
   where contact_id = v_email.id;

  delete from public.contacts where id = v_email.id;

  return v_phone;
end;
$$;

revoke all on function public.promote_email_contact_to_phone(uuid, text, text) from public;
grant execute on function public.promote_email_contact_to_phone(uuid, text, text)
  to service_role;

comment on function public.promote_email_contact_to_phone(uuid, text, text) is
  'Makes a usable E.164 number the primary key of an email-keyed contact. In place when the number is free; otherwise folds the email-keyed contact into the contact already keyed by that number, keeping email, tags, memories, interaction counts, do-not-contact, and STOP. Idempotent when the phone row is already the survivor. Service-role only.';

-- Inbound SMS and voice record the interaction alias-first. When that alias
-- hit is an email-keyed contact and the caller is a real phone, promote
-- before returning so the number does not stay secondary.
--
-- The alias update locks the email-keyed row, while
-- promote_email_contact_to_phone locks the phone row first. A second
-- promotion that already holds the phone row waits on the email row, and
-- Postgres aborts one of them. Both sides now take the same transaction
-- advisory lock on the phone before any of those row locks, so the two
-- orders cannot deadlock. Only a dialable E.164 number takes the lock or
-- promotes: a short code stays an alias and the email key is left in place.
--
-- grants: record_customer_interaction is granted to service_role below.
-- No new object is created here; the function already exists.

create or replace function public.record_customer_interaction(
  p_business_id uuid,
  p_customer_e164 text,
  p_channel text,
  p_display_name text default null
)
returns public.contacts
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  result public.contacts;
begin
  if p_channel not in ('sms', 'voice', 'dashboard', 'email', 'webchat', 'messenger', 'whatsapp', 'booking_page') then
    raise exception 'record_customer_interaction: invalid channel %', p_channel;
  end if;

  -- Same phone advisory lock as promote_email_contact_to_phone, taken before
  -- the alias update locks an email-keyed row. See that function.
  if p_customer_e164 ~ '^\+[1-9][0-9]{6,15}$' then
    perform pg_advisory_xact_lock(
      hashtext('promote_email_contact_to_phone'),
      hashtext(p_business_id::text || ':' || p_customer_e164)
    );
  end if;

  -- Alias resolution first: an interaction from a merged-away number must bump
  -- the surviving profile, not recreate the merged one.
  update public.contacts
     set interaction_count = contacts.interaction_count + 1,
         total_interaction_count = contacts.total_interaction_count + 1,
         last_interaction_at = now(),
         last_channel = p_channel,
         display_name = coalesce(contacts.display_name, p_display_name),
         updated_at = now()
   where business_id = p_business_id
     and alias_e164s @> array[p_customer_e164]
  returning * into result;
  if found then
    if result.customer_e164 like 'email:%'
       and p_customer_e164 ~ '^\+[1-9][0-9]{6,15}$' then
      result := public.promote_email_contact_to_phone(
        p_business_id,
        result.customer_e164,
        p_customer_e164
      );
    end if;
    return result;
  end if;

  insert into public.contacts (
    business_id, customer_e164, display_name, email,
    interaction_count, total_interaction_count,
    last_interaction_at, last_channel
  ) values (
    p_business_id, p_customer_e164, p_display_name,
    case
      when p_customer_e164 like 'email:%' then substring(lower(p_customer_e164) from 7)
      else null
    end,
    1, 1,
    now(), p_channel
  )
  on conflict (business_id, customer_e164) do update
    set interaction_count = contacts.interaction_count + 1,
        total_interaction_count = contacts.total_interaction_count + 1,
        last_interaction_at = now(),
        last_channel = excluded.last_channel,
        display_name = coalesce(contacts.display_name, excluded.display_name),
        updated_at = now()
  returning * into result;

  return result;
end;
$$;

revoke all on function public.record_customer_interaction(uuid, text, text, text) from public;
grant execute on function public.record_customer_interaction(uuid, text, text, text)
  to service_role;
