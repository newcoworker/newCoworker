-- Owner-controlled marker: this contact is never auto-enrolled in
-- call-end follow-up. Distinct from do_not_contact (they asked to stop)
-- and from sms_opt_outs (carrier STOP). Inbound conversations they start
-- are still answered.
--
-- grants: none (contact_never_auto_follow_up): columns on existing tables only,
-- no new table, view, or function.

alter table public.contacts
  add column if not exists never_auto_follow_up boolean not null default false;

comment on column public.contacts.never_auto_follow_up is
  'When true, inbound-call follow-up automations skip this contact. The owner sets it from the contact page. Inbound conversations they start are still answered.';
