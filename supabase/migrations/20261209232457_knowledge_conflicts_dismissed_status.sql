-- Owner dismiss: "both are right". A dismissed conflict is settled
-- without rewriting any knowledge, flow, or business setting. Existing
-- open and resolved rows stay as they are; this only widens the status
-- check so 'dismissed' is allowed.
--
-- grants: none (knowledge_conflicts): no new object is created here,
-- the table keeps its existing service-role-only grants.

alter table public.knowledge_conflicts drop constraint knowledge_conflicts_status_check;
alter table public.knowledge_conflicts
  add constraint knowledge_conflicts_status_check
  check (status in ('open', 'resolved', 'dismissed'));
