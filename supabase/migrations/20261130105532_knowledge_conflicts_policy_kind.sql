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

-- Round 5 fix, dispatch-once: a sibling dispatched_at stamp records
-- that the owner alert dispatch returned, separate from alerted_at,
-- which the alert stamp sets. Before this, a dispatch that landed but
-- whose stamp threw left alerted_at null, so the next scan
-- re-dispatched the same alert daily for up to 7 days. The retry path
-- now re-stamps only when dispatched_at is set (see scan.ts).
-- No new object is created here, so no new grant is needed.
alter table public.knowledge_conflicts
  add column if not exists dispatched_at timestamptz;
