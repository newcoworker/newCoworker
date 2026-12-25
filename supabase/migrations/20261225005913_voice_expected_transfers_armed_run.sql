-- voice_expected_transfers learns WHICH run armed the window, and when.
--
-- The pre-call brief fallback (telnyx-voice-inbound withPreCallBrief)
-- reads the partner announcement and the cue SMS sender off the arming
-- AiFlow run. Until now the window stored only armed_by_flow_id, so the
-- handler guessed the run as the newest run of that flow created no
-- later than the arm instant (updated_at). Two ways that guess breaks:
--   1. A delayed older run actually ran arm_voice_transfer while a
--      newer run of the same flow exists: the newer run's announcement
--      and cue sender are picked instead of the arming run's.
--   2. A failed direct transfer RELEASES the window back to unconsumed,
--      and the touch trigger advances updated_at, so the "arm instant"
--      bound silently moves forward past runs created after arming.
--
-- armed_by_run_id is the exact ai_flow_runs row whose arm_voice_transfer
-- step wrote the window (written by ai-flow-worker from run.id, the
-- claimed run row). armed_at is that write's instant; it never moves on
-- consume/release, so the bounded fallback for rows whose run id is
-- null (armed before this migration, or the run was pruned and the FK
-- set it null) can bound on armed_at instead of updated_at.
--
-- Both nullable: existing armed rows keep working through the SMS
-- fallback until they expire or are re-armed.
--
-- grants: none (voice_expected_transfers): columns on an existing table
-- that already grants service_role; no new object is created here.

alter table public.voice_expected_transfers
  add column if not exists armed_by_run_id uuid
    references public.ai_flow_runs(id) on delete set null,
  add column if not exists armed_at timestamptz;

comment on column public.voice_expected_transfers.armed_by_run_id is
  'The exact ai_flow_runs row whose arm_voice_transfer step armed this window. The pre-call brief reads the partner announcement and cue sender from this run; null for windows armed before the column existed or whose run was pruned.';
comment on column public.voice_expected_transfers.armed_at is
  'When the window was armed. Unlike updated_at it does not move when a failed transfer releases the window back to unconsumed, so it bounds the arming-run fallback read.';
