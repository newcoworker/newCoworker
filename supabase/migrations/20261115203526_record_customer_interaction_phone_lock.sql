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
