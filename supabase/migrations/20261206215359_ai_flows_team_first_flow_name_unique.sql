-- Team-first handoff flow (needs_human): two concurrent escalations can
-- race the lookup-then-insert in ensureTeamFirstFlow / ensureNeedsHumanTeamFlow
-- and seed two flows with the same seeded name. A name-scoped partial unique
-- index turns the loser's insert into a 23505, so the ensure functions can
-- re-select the winner instead of seeding a duplicate.
--
-- Scoped to the seeded name only: flow names are not unique in general
-- (library installs and user duplicates reuse names), and soft-deleted rows
-- are excluded so a deleted flow never blocks a fresh seed (the ensure
-- lookup restores it instead).
--
-- grants: none (index): an index on an existing table needs no Data API grant.
create unique index if not exists ai_flows_team_first_flow_unique_idx
  on ai_flows (business_id, name)
  where deleted_at is null and name = 'Human handoff — offer to team first';
