-- Backfill for PR #2298 round 4: from_email is now stored lowercase on
-- write (recordInboundTriggerEmail, recordTenantMailboxInbound) and the
-- prior-mail lookup queries it lowercase, because Postgres text `=` is
-- case-sensitive. Rows written before that change keep their provider
-- casing and would never match the lookup, so normalize them here.
--
-- Data-only migration: no new object is created, so no Data API grant is
-- needed.
-- grants: none (email_log backfill): data-only UPDATE, no new object.
update public.email_log
set from_email = lower(from_email)
where from_email is not null
  and from_email <> lower(from_email);
