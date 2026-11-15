-- A usable phone attached to an email-keyed contact becomes the primary key.
--
-- contacts.customer_e164 is the contact key. An email-only person is keyed
-- email:<address>, and the address is also stored in contacts.email. When a
-- real E.164 number was later folded in, merge_customer_memories kept the
-- email key and parked the number in alias_e164s. Anything that dials or
-- texts the primary key then fails.
--
-- promote_email_contact_to_phone is the one write. This migration only
-- creates that function. It does not update any contact, and it does not
-- change record_customer_interaction. Callers land in later changes.
--
--   * in place, when nobody else owns the number: the same row's key becomes
--     the phone, the address stays in email, and the number leaves alias_e164s.
--     Other phone aliases and short codes stay aliases. The email key is not
--     written into alias_e164s (that array only holds numbers).
--   * a collision, when another contact is already keyed by the phone: this
--     version raises and writes nothing. Folding the email-keyed row into
--     that phone row is a later migration, so this one can land alone.
--   * calling it again after the phone is already this contact's key is a
--     no-op.
--
-- grants: promote_email_contact_to_phone is granted to service_role below.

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
  -- Another contact already owns the number. Do not write. A later migration
  -- folds the email-keyed row into that phone row.
  if v_phone.id is not null then
    raise exception 'promote_email_contact_to_phone: % already belongs to another contact', p_phone;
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

  update public.contacts
     set customer_e164 = p_phone,
         email = v_kept_email,
         alias_e164s = v_aliases,
         updated_at = now()
   where id = v_email.id
  returning * into v_email;
  return v_email;
end;
$$;

revoke all on function public.promote_email_contact_to_phone(uuid, text, text) from public;
grant execute on function public.promote_email_contact_to_phone(uuid, text, text)
  to service_role;

comment on function public.promote_email_contact_to_phone(uuid, text, text) is
  'Makes a usable E.164 number the primary key of an email-keyed contact when nobody else owns that number. Raises, and writes nothing, when another contact already has the phone. Idempotent when this contact is already keyed by the phone. Service-role only.';
