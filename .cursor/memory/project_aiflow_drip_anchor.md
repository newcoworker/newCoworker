---
name: aiflow-drip-anchor
description: Drip pacing anchors only on queued step-0 context.drip_slot_at markers
metadata:
  node_type: memory
  type: project
  originSessionId: drip-pacing-fix
---

AiFlow drip spacing (`definition.drip.intervalMinutes`) anchors on the latest `context.drip_slot_at` among **queued, current_step = 0** runs of that flow. A follow-up hold, a quiet-hours deferral, and any later step also write `earliest_claim_at`, and those must not move the queue. The shared planner is `supabase/functions/_shared/ai_flows/drip_pacing.ts` (Node enqueue, Edge contact events, birthday sweep).

A marker further out than queued-count times the interval, plus 15 minutes, measured from now or the next open window, is ignored.

Disabling a flow cancels its queued step-0 runs (`cancelQueuedFlowRuns`, reason `flow_disabled`). `repace_flow_drip` and `POST /api/aiflows/[id]/repace` rebuild eligible slots. `cancel_queued_flow_runs` and `POST /api/aiflows/[id]/cancel-queued` cancel every queued run of that flow. Holds (`context.follow_up_hold_until`, or a claim more than a second past the marker) are not re-paced.
