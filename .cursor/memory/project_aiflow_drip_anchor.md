---
name: aiflow-drip-anchor
description: Drip pacing anchors on queued step-0 slots, including legacy rows with no marker
metadata:
  node_type: memory
  type: project
  originSessionId: drip-pacing-fix
---

AiFlow drip spacing (`definition.drip.intervalMinutes`) anchors on queued step-0 runs that are not follow-up holds. A `context.drip_slot_at` marker wins. A legacy row with no marker anchors on `earliest_claim_at`, so an old batch is not invisible and a new batch does not double the send rate. `context.follow_up_hold_until` is never an anchor. Later steps are not anchors. The shared planner is `supabase/functions/_shared/ai_flows/drip_pacing.ts` (Node enqueue, Edge contact events, birthday sweep). The anchor read is one aggregate, `ai_flow_drip_anchor`, not a page of run context. It returns the latest slot, the earliest slot, and the count. `estimateDripQueue` projects that count across the flow window so the dashboard, the import and tag results, and `get_flow` can say when the first and last sends go out. The last send is the latest assigned slot snapped into the window, so an import release speed is not replaced by the flow interval. When no latest slot is known, it counts how many sends fit before the window closes, then jumps whole weeks, and measures a daylight-saving week one day at a time.

A slot further out than queued-count times the interval, plus 15 minutes, measured from now or the next open window, is ignored.

Disabling a flow cancels its queued step-0 runs (`cancelQueuedFlowRuns`, reason `flow_disabled`). `repace_flow_drip` and `POST /api/aiflows/[id]/repace` rebuild every queued step-0 run that is not a follow-up hold, and stamp `drip_slot_at` on each rewrite. `cancel_queued_flow_runs` and `POST /api/aiflows/[id]/cancel-queued` cancel queued step-0 runs. `include_in_flight` / `includeInFlight` also cancels queued runs past step 0.

The BA Fitness backfill is `scripts/oneshot/bafitness-repace-drip.ts`. It calls `repaceFlowDrip` only while a queued step-0 row is unmarked or past the cap. Merge does not apply it.
