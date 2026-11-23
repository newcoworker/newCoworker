-- Gap (c): policy and offer contradictions (refunds, cancellation,
-- guarantees, promos) are stored as knowledge_conflicts rows with
-- kind 'policy' and fact keys like 'policy:refund'. Widen the kind
-- check to admit it; nothing else about the table changes.
--
-- grants: none (knowledge_conflicts): no new object is created here,
-- the table keeps its existing service-role-only grants.

alter table public.knowledge_conflicts drop constraint knowledge_conflicts_kind_check;
alter table public.knowledge_conflicts
  add constraint knowledge_conflicts_kind_check
  check (kind in ('price', 'hours', 'phone', 'address', 'policy'));
