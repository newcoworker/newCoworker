---
name: hq-signed-up-and-booked-stop
description: HQ Signed up tag on questionnaire or signup, Booked after the booking-page contact exists, and the trunk goal that cancels a wait
metadata:
  node_type: memory
  type: project
  originSessionId: bc-3ab1c72a-87c0-52a5-88c1-d4c94228afe2
---

Completing `/onboard/questionnaire` (any tier, any billing period) or creating an account tags the matching contact on the HQ business (`HQ_BUSINESS_ID`) with `Signed up`. Match is email and/or phone. The pending `pending+{businessId}@onboarding.local` address is not a person. Call sites: `/api/business/create` (uses the form email when the stored owner email is the sentinel; this is the enterprise path), `/api/checkout` (starter and standard, every period), `/api/onboard/set-password` after `createUser` succeeds, the Stripe membership activation in `activateCheckoutSession` (before the missing-subscription return; not changePlan, resubscribe, or add-on checkouts), and `GET /api/auth/callback` only after a code exchange that was not refused. `ensureHqSignedUpTag` never throws. Already tagged does not fire `tag_added` again.

`Booked` is the lifecycle stage tag (`LIFECYCLE_STAGE_TAGS.booked`), written by `fireLifecycleStage`. The booking page used to call it before `ensureCapturedContact`, so a first-time visitor returned `no_contact`. `stampBookedStage` runs after the contact is filed (both modes) and at the start of a same-slot retry. Forward-only keeps an existing Booked tag. It still no-ops without `auto_lifecycle_stages` or a stage named Booked.

A trunk `goal` ahead of the current step cancels a pending wait and later sends in that run (`goal_events.ts` `jumpRunToGoal`): status back to `queued`, `respond_by_at` cleared, skipped steps from `current_step` through the goal. The goal must sit AFTER the wait and the follow-up, never inside a branch. Author expression for "skip if tagged Signed up or booked":

```json
{
  "id": "s_goal_booked",
  "type": "goal",
  "label": "Signed up or booked",
  "events": [
    { "kind": "appointment_booked" },
    { "kind": "tag_added", "tag": "Signed up" },
    { "kind": "tag_added", "tag": "Booked" }
  ]
}
```

Live HQ flow `9686a395-fc10-48da-a201-436983ee0650` (Meta lead follow-up) watches `appointment_booked`, tag `Signed up`, and tag `Booked` on `s_goal_booked`. Do not strip those events. The opening text is the questionnaire. As of 2026-10-24 the live row has trunk `s_cadence` (`follow_up_cadence`, stored schedule, `warm_call_outcome_continue` notEquals `no`) at flattened index 14, `stopOnResponse` is on, and `s_wait_reply` / `s_followup_book` are gone. `patch-hq-meta-lead-cadence.ts` did that write. `enroll-hq-leads-cadence.ts` parks existing leads on that step (queued run, no direct message inserts). Merge does not apply the enrollment. README section "Stopping a follow-up when a lead signs up or books".
