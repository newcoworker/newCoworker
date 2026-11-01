-- Look up one contact in THIS business by lowercase email.
--
-- customer_memories_business_email_idx already covers
-- (business_id, lower(email)) WHERE email IS NOT NULL. The table was
-- renamed to contacts and the index name stayed, so this file does not
-- create a second index.
--
-- Seven (business_id, lower(email)) groups in production have more than
-- one row, so there is no unique constraint. Email-only inserts use the
-- existing unique (business_id, customer_e164) key on the email: address
-- and re-read that row on conflict.
--
-- SECURITY INVOKER: service_role bypasses RLS. authenticated and anon
-- must not be able to call this.

create or replace function public.find_contact_by_lower_email(
  p_business_id uuid,
  p_email text
)
returns setof public.contacts
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select *
    from public.contacts
   where business_id = p_business_id
     and email is not null
     and lower(email) = lower(p_email)
   limit 1;
$$;

revoke all on function public.find_contact_by_lower_email(uuid, text) from public;
revoke all on function public.find_contact_by_lower_email(uuid, text) from anon;
revoke all on function public.find_contact_by_lower_email(uuid, text) from authenticated;
grant execute on function public.find_contact_by_lower_email(uuid, text) to service_role;
