---
name: time-off-skips-live-transfer
description: Time off skips live-transfer rings, heads-up texts, and summaries. The owner still gets an alert when they are the only recipient. No voice-bridge change.
metadata:
  node_type: memory
  type: project
  modified: 2026-10-20T16:30:00.000Z
---

Team members on time off are skipped by the live-transfer ring list, the pre-transfer heads-up text, and the call summary. The check is `filterRosterByAvailability` in named_routing mode, via `supabase/functions/_shared/ai_flows/roster_availability.ts`. Do not write a second time-off date comparison.

Named routing (not rotation, not team broadcast) because a ladder is an explicit pin list. Amy Laidlaw stays on a ladder that names her (`routing_enabled` false, `team_broadcast_enabled` false). Time off and a weekly schedule still drop her. Preferred windows do not reorder the ladder.

Rotate the full authored list, then drop unavailable people. Filtering first pulls the last resort into `rotateFirst`. Stamp `last_reach_first_at` on the first person who actually remains, and only when rotation succeeded.

Ring list and heads-up texts never put the owner back. An empty ladder still places the AI call and rings nobody. Summary texts drop unavailable teammates. If the owner is the only summary recipient, or every other recipient is unavailable, the owner still gets the alert while on time off. If the configured summary recipient is a teammate on time off and the owner was not in that list, the summary falls back to the owner alert number and is not filtered again.

A lookup failure on `place_ai_call` or `arm_voice_transfer` throws so the run retries. On a live inbound call the same failure leaves the authored targets in place. `body.call` on originate is already filtered by the worker and is not filtered again. The legacy `outbound_call` path is filtered in originate and fails open.

AI-first HomeLight with every human unavailable still lets the AI answer. If that AI then fails and `steps[0]` is missing, the call is hung up (`handoff_no_available_teammate`) instead of ringing someone on time off.

Heads-up texts are sent by the voice bridge only to numbers on the session target list. Filtering before the session is written means `vps/` does not change and no fleet redeploy is required.

Amy example (business `621a5b0d-c2ad-449f-9d74-9d50e7b27fa3`): Gabrielle Mota and Jason Lane, note "Vacation", 2026-10-15 through 2026-11-01. Gabby was first on three AI calls and received both the heads-up and the summary. `employee_time_off` has `note`, not `reason`.
