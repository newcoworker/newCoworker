---
name: time-off-skips-live-transfer
description: Time off skips live-transfer rings, heads-up texts, and summaries. The owner still gets an alert when they are the only recipient. No voice-bridge change.
metadata:
  node_type: memory
  type: project
  modified: 2026-10-21T22:45:00.000Z
---

Team members on time off are skipped by the live-transfer ring list, the pre-transfer heads-up text, and the call summary. The check is `filterRosterByAvailability` in named_routing mode, via `supabase/functions/_shared/ai_flows/roster_availability.ts`. Do not write a second time-off date comparison.

Named routing (not rotation, not team broadcast) because a ladder is an explicit pin list. Amy Laidlaw stays on a ladder that names her (`routing_enabled` false, `team_broadcast_enabled` false). Time off and a weekly schedule still drop her. Preferred windows do not reorder the ladder.

Rotate the full authored list, then drop unavailable people. Filtering first pulls the last resort into `rotateFirst`. Stamp `last_reach_first_at` on the first person who actually remains, and only when rotation succeeded.

Ring list and heads-up texts never put the owner back. An empty ladder still places the AI call and rings nobody. Summary texts drop unavailable teammates. If the owner is the only summary recipient, or every other recipient is unavailable, the owner still gets the alert while on time off. If the configured summary recipient is a teammate on time off and the owner was not in that list, the summary falls back to the owner alert number and is not filtered again.

A lookup failure on `place_ai_call` or `arm_voice_transfer` throws so the run retries. On a live inbound call the same failure leaves the authored targets in place. `body.call` on originate is already filtered by the worker and is not filtered again. The legacy `outbound_call` path is filtered in originate and fails open.

Flow-sent team texts and owner notifications use the same helper, via `flowAlertRecipients` in that file. It is `availableSummaryRecipients` plus the empty-list fallback to the owner alert number (not filtered again). Wired in the ai-flow worker for internal `send_sms` / `send_whatsapp` (named teammate, employee ref, or a templated phone that matches the roster), `notify_owner`, `notify_lead_owner` (the contact owner and the team fan-out), and the extra claimer copy. Lead-facing texts are not filtered. Group SMS is lead-side. `route_to_team` already filtered. `contact_owner_target` owned-lead pages stay schedule-blind; do not change that dispatcher to match the flow steps.

If the filtered list is empty and there is no owner number, the teammate text is skipped (`unavailable`) and the run continues. A team fan-out with nobody left returns null so `notify_lead_owner` falls through to `notify_owner`, which still texts the account owner when they are the only recipient and on time off. A lookup failure throws before the send, so the run retries instead of texting someone whose time off could not be read. The claimer copy is best-effort: a lookup failure or an unavailable claimer skips that copy and does not fail the step.

AI-first HomeLight with every human unavailable still lets the AI answer. If that AI then fails and `steps[0]` is missing, the call is hung up (`handoff_no_available_teammate`) instead of ringing someone on time off.

Heads-up texts are sent by the voice bridge only to numbers on the session target list. Filtering before the session is written means `vps/` does not change and no fleet redeploy is required.

Amy example (business `621a5b0d-c2ad-449f-9d74-9d50e7b27fa3`): Gabrielle Mota and Jason Lane, note "Vacation", 2026-10-15 through 2026-11-01. Gabby was first on three AI calls and received both the heads-up and the summary. `employee_time_off` has `note`, not `reason`.
