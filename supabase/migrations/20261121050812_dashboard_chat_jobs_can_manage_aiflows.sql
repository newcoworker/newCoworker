-- Dashboard chat jobs carry the initiating caller's manage_aiflows bar
-- (PR #2302 rework round 1, NCPO review Nov 20 2026).
--
-- The inline dashboard path offers edit_aiflow / undo_aiflow_edit only
-- when editAiflowEnabled && canManageAiflows, but the Rowboat worker
-- fallback only checked the toggle: a staff teammate (operate_messages)
-- whose chat fell back to the worker could edit or undo automations.
-- The route now snapshots the fail-closed bit computed at enqueue from
-- callerRole onto the job row, and /api/rowboat/tool-call refuses the two
-- dashboard edit tools unless the in-flight job for the business carries
-- a true bit.
--
-- Nullable with NO default, on purpose: rows written before this
-- migration (and any insert that omits the column) read NULL, which the
-- gate treats as "not permitted", so old rows fail closed instead of
-- inheriting access nobody computed for them.
--
-- Alter only, no new object: no Data API grant to add
-- (grants: none: alter table adds a column to an existing table).
alter table public.dashboard_chat_jobs
  add column if not exists can_manage_aiflows boolean;

comment on column public.dashboard_chat_jobs.can_manage_aiflows is
  'Fail-closed snapshot of the initiating dashboard chat caller''s manage_aiflows role bar, computed at enqueue from callerRole. /api/rowboat/tool-call allows dashboard_edit_aiflow and dashboard_undo_aiflow_edit only when the in-flight job for the business carries true. NULL (pre-migration rows, or an insert that omits it) means not permitted.';
