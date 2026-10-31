-- Find one contact in THIS business by email, using a lowercase index.
-- A fleet-wide email scan does not scale. The phone path already uses the
-- unique (business_id, customer_e164) key. This is the email half.

create index if not exists contacts_business_lower_email_idx
  on public.contacts (business_id, lower(email))
  where email is not null;

create or replace function public.find_contact_by_lower_email(
  p_business_id uuid,
  p_email text
)
returns setof public.contacts
language sql
stable
security definer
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
grant execute on function public.find_contact_by_lower_email(uuid, text) to service_role;
