---
name: claim-by-reply-one
description: how a bare '1' reply claims parked offers, unowned-lead alerts, and booking invites; live LIFO by row touch; late claims use the offer-end clock
metadata:
  type: project
---

## project_bare_digit_claim_is_lifo

How an AiFlow team offer reply resolves, established 2026-08-10 while building
Amy's claim-by-name work (PR #1270):

- **A bare "1" picks the sender's most recently UPDATED run row**
  (`findLiveOfferRunFor` in `supabase/functions/telnyx-sms-inbound/index.ts`,
  `order("updated_at", {ascending:false}).limit(1)`, mirrored at four
  selection sites). That is usually the newest offer but NOT always: an
  escalation re-park, a quiet-hours deferral, or any worker mutation stamps
  `updated_at` and moves an older lead to the front. Do not describe this to
  anyone as "reverse order received".
- `LIMIT 1` means extra pending offers are invisible, not merely deprioritized.
- **The text after "1," is the ETA slot** (`parseClaimWithTimeframe`), and it
  is opaque free text. Before PR #1270, "1, Daniel" was stored as a timeframe,
  texted to the owner as `ETA to contact lead: Daniel`, set
  `claimed_agent_eta_minutes` to 0, and its non-empty value silently DISABLED
  the first-to-claim yank (`late_claim.ts`, `timeframe === ""` guard).
- Since PR #1270: a bare "1" with 2+ pending asks which lead; "1, <name>"
  matches partially against the sender's own live offers (accents folded,
  exact beats partial) and only falls through to the ETA parser when nothing
  matches. `passed_by` on the routing state records who explicitly declined,
  separately from `tried` (which also collects timeouts and skips).

**Why:** two of the three Bugbot findings on that PR came from assuming the
step's CONFIGURED mode describes the run's CURRENT state. It does not: a run
parked with `routing.offered_all` must resume through the broadcast state
machine even when the step is pinned or rotating, because that is the only
handler that reads `offered_all`.

**How to apply:** when touching offer replies, reason from the RUN's parked
shape (`routing`), never from the step definition alone. Related:
[[project_ownership_never_binds_to_sender]],
[[feedback_check_for_a_shared_mechanism_first]].

## project_claim_by_reply_one_two_paths

Shipped 2026-08-16, PRs #1399 and #1404, both merged and live.

Brian's rule after a teammate replied "1" to an informational alert and it
landed on an unrelated old offer: **allow for both.** A teammate can claim by
text OR in the dashboard.

**Two mechanisms, because the alerts come from two places:**

1. **AiFlow no-phone guards** became real `route_to_team` offers
   (`amy-unreachable-lead-claim-offer.ts`). They sit inside a run, so the whole
   claim machinery applies for free.
2. **Dispatcher `notify_team` alerts** have NO run to park, so they attach to a
   new table, `unowned_lead_alerts` (one row per alert, not per recipient;
   claim is a compare-and-swap on `claimed_at is null`).

**`route_to_team` gained `teamTagTemplate`**, broadcastAll-only, resolved
through the same `selectBroadcastTeam` as `notify_lead_owner`. Without it the
offer conversion would have lost seller/buyer targeting, since `broadcastAll`
had no tag filter at all.

**Resolution rule:** a bare "1" counts live offers AND live alerts together;
one candidate acts, two or more asks which. A named claim ("1, Richard")
matches across the same combined list, with alerts carrying an `alert:<uuid>`
id prefix so `matchOfferByLeadName` stays the single implementation.

**Third class added 2026-08-20 (PR #1543): broadcast BOOKING claims.**
"Who bookings go to" gained a `broadcast` mode (the DEFAULT for businesses
created after the migration; existing tenants keep their stored mode), on
BOTH doors (public page + AI-made bookings via
`src/lib/booking-page/ai-door-assignment.ts`). Each broadcast booking parks
one `booking_claim_offers` row (`supabase/functions/_shared/booking_claims.ts`,
mirror of unowned_lead_alerts); the claim is a TWO-write CAS: the offer row
settles the race, then `calendar_booking_dedupe.assignee_member_id` is
stamped only while null. Booking candidates join the bare-"1" count, the
ambiguity ask-back, and the named matcher under a `booking:<uuid>` prefix.
Nobody claiming = booking stays unassigned past 24h, NO fallback ladder (the
owner alert fired at booking time). Winner ack + stand-down texts for other
invitees. A solo owner-only roster collapses broadcast to a direct owner
stamp with no invite (the #1500/#1542 rule).

**Four Bugbot findings on these two PRs, every one real and every one mine:**

- Tagging an offer on `route_lead_type` (see
  [[project_reachability_gated_vars_are_not_lead_type]]).
- An alert becoming an OFFER double-offers a lead where the trunk route is not
  phone-gated. Clever `route` and Realtor `s4`/`s4_buyer` gate only on
  `price_gate`, so those two carry the exact complement.
- Extending the ask-back without extending the ANSWER: naming an alert fell
  through to the ETA parser.
- Inviting "Reply 1" on an owner-addressed alert, which records no row.

**How to apply:** when you add a team-facing text, decide where a stray "1"
lands BEFORE shipping. And when a read decides whether to tell someone "you've
got it", capture the `error`: `maybeSingle` reports a multi-row match as an
error, and treating null data as "nobody owns it" is a false success. Related:
[[project_informational_team_alert_gets_replied_1]],
[[project_bare_digit_claim_is_lifo]], [[project_unowned_lead_alerts_tagged_team]].

## project_informational_team_alert_gets_replied_1

Observed live on Amy Laidlaw's account, 2026-08-15. An unowned-lead ALERT was
texted to Dave and Gabby. It was deliberately not a claim offer: no deadline,
no "Reply 1 to claim", and it closed with "Please reach out directly, then
claim them in the dashboard."

Gabrielle Mota replied **"1"** 57 seconds later anyway. The inbound handler
resolved it the only way it can, against her most recently updated live offer
row (see [[project_bare_digit_claim_is_lifo]]), and answered "You've already
got this lead, it's yours." The lead the alert was about stayed unowned.

**Why:** every other team text on this account ends in "Reply 1 to claim", so
"1" is trained muscle memory, not a reading of the message. An alert that is
structurally not an offer still LOOKS like one to the person holding the
phone.

**How to apply:** when adding any team-facing alert that is not an offer,
assume a bare "1" will come back and decide where it should land before
shipping. The alert/offer distinction is real in the engine
(`notify_lead_owner` + `unownedFallback: "team"` alerts, `route_to_team`
offers) and invisible on a phone. Either give the alert a real claim
affordance, or expect the ownership stamp to need a separate manual step.
Related: [[project_unowned_lead_alerts_tagged_team]],
[[project_ownership_never_binds_to_sender]].

## project_late_claim_path_has_no_name_matching

Found and fixed 2026-08-17 (PR #1432, merged) after Dave Lane's
"1, Aurora Anthony" claimed Jennifer Kline instead, on Amy Laidlaw
(`621a5b0d-c2ad-449f-9d74-9d50e7b27fa3`).

**The bug.** Claim-by-name (PRs #1270, #1399, #1404) lived at ONE call site,
guarded by a non-empty live-offer list. `findLiveOfferRunsFor` filters
`status in ('awaiting_agent','queued')`, so a lapsed offer was invisible, the
name block was skipped entirely, and the reply fell to `tryLateClaim` ->
`matchLateClaimReply`, which had no name matching and picked the newest
`updated_at`. A `sleep` step waking on an unrelated run re-sorted the list.
The typed name was then stamped as the ETA, texting the owner
"ETA to contact lead: Aurora Anthony" and zeroing
`claimed_agent_eta_minutes` (which also disables the first-to-claim yank).

**How it works now**, in `_shared/ai_flows/late_claim.ts`:

- `classifyCandidate` decides eligibility per row; `matchLateClaimReply`
  returns a resolution (`match` / `ambiguous` / `none`), not a nullable match,
  because ambiguity has to ASK.
- A resolved NAME beats recency and beats bucket precedence.
- `collapseByLead` groups by folded name FIRST, and the phone splits a group
  only when it can. Keying on name+phone was Bugbot's finding: Amy's chained
  flows do not all capture a phone (`lead_phone` is `"none"` or `""` on real
  rows), so one lead split in two and asked
  "Aurora Anthony (...0022) or Aurora Anthony".
- A NAMED reply may yank; the bare-"1"-only rule was only ever a proxy for
  "no ETA".
- A text naming nothing is still an ETA, so "1, 20 min" is unchanged.

**How to apply:** when a lead-picking mechanism gains a smarter input, find
every path that consumes that input, not just the one you were looking at.
The live path and the late path are two consumers of the same reply. Related:
[[project_bare_digit_claim_is_lifo]], [[project_claim_by_reply_one_two_paths]],
[[feedback_check_for_a_shared_mechanism_first]].

## project_starred_claim_reply_falls_to_coworker

Observed live on Amy Laidlaw's account, 2026-08-29 (Logan, twice) and
2026-08-31 (Kimberly Morgan-Hutcherson). Jason Lane replied `*1, Kimberly`
(leading asterisk, no close) after a reminder that said `Reply *1, Kimberly*
to claim this one.` The claim parser required the body to start with a
digit, so the reply skipped every claim path and landed in the staff
coworker. The coworker has no claim tool. It said "You can definitely take
that one" and wrote nothing. Reminder 1 of 3 then told him the lead was
still unclaimed.

**Why:** offer and reminder copy stars the typed reply so it stands out.
Asterisks render as bold only on RCS; on plain SMS they are literal
characters, and teammates copy them. The ask-back that already worked used
quotes (`Reply "1, <name>"`), so the two instructions disagreed.

**How it works now:**

- `normalizeOfferReply` strips matched `*emphasis*` pairs, wrapping quotes
  (straight and curly), and leftover leading/trailing stars before a digit.
  `parseClaimWithTimeframe` and the inbound bare `1`-`9` / `86` gates all
  run on that form.
- Engine claim *hints* (reminderClaimHint, multiOfferHeadsUpLine) quote the
  typed reply like the ask-back, and leave stars on the count line only.
  Amy's Follow Up Requested template still stars `*1*` per her Aug 10 ask;
  the parser now accepts that too.
- Staff SMS preamble (`SMS_STAFF_CLAIM_LINE`) forbids promising a claim.
  Team SMS is Rowboat, not the owner-operator engine, so "Can I take it?"
  must be answered with "reply 1, the name", never "it's yours".

## project_stacked_alerts_are_one_lead

Observed live on Amy Laidlaw's account, 2026-09-02, the day after the
starred-claim parser shipped. Jason Lane replied a bare `1` and the
ask-back listed Christopher Ackermann twice:
`Summer Lolling, Christopher Ackermann or Christopher Ackermann`, then
later `Jim Allivato, Shawonna Gooch, Christopher Ackermann or
Christopher Ackermann`. He named Jim and that claim worked. Naming
Christopher would have been ambiguous too: two exact matches.

**Why:** each `notify_team` ping inserts a new `unowned_lead_alerts` row
with its own 24h window. Christopher had four of them in two days; two
were still live. `findLiveUnownedAlertsFor` returned both. The ask-back
counted rows, not people. Claiming already retired sibling rows for the
same `lead_e164`; the list and the named matcher did not.

**How it works now:**

- `findLiveUnownedAlertsFor` keeps the newest row per phone.
  10-digit NANP and +1 E.164 are the same key.
- `collapseOfferCandidates` does the same across offers + alerts +
  bookings (phone present = one lead; phoneless bookings stay distinct).
- Bare `1` and `1, name` both run on that collapsed list.
  `askBackLabels` still suffixes last-four digits when two remaining
  people share a name.
- An offer claim that wins that collapse retires leftover live alerts
  for the same phone (`retireLiveUnownedAlertsForLead`). Alert claims
  already did this for sibling rows.

Related: [[project_claim_by_reply_one_two_paths]],
[[project_informational_team_alert_gets_replied_1]],
[[project_starred_claim_reply_falls_to_coworker]],
[[project_owner_ask_reaches_the_flows]].

## project_owner_direct_ack_is_not_a_claim

Observed live on Amy Laidlaw's account, 2026-09-02, Robert Braid ($1.25M
ReferralExchange buyer, run `f66e576f`). Three stacked bugs around the
keep-for-owner ($1M+) path, whose "1" is an acknowledgement, never a
claim (the worker's `ownerDirectResume` already said so).

**The gate blind spot.** `contactOwnerBlocking` ran the contact-ownership
claim gate on every "1", including the owner-direct park. Gabby had
claimed the same contact 10 minutes earlier through an `unowned_lead_alerts`
row, so Amy's ack was refused: "already with Gabrielle Mota: they own this
contact from an earlier lead." `claimGateSkipsRun` now returns true when
`routing.owner_direct` is true. A real offer to the owner still claims.

**The dispatcher blind spot.** Keep-for-owner never stamps
`contacts.owner_employee_id`. The urgent-alert dispatcher
(`contact_owner_target.ts`) only reads that column, so Robert's "Are you
married" text three minutes after KEPT FOR YOU, NOT OFFERED TO THE TEAM
broadcast a claimable alert to Jason, Dave and Gabby. While a live
`owner_direct` park exists for that `lead_phone`, the unowned rung now
returns `TO_OWNER("owner_direct_live")` (no `unowned_lead_alerts` row).
After ack or 30-minute exhaustion the team rung returns. Do not stamp
ownership as a shortcut: that would keep later leads of the same person
with Amy forever.

**The stray-"1" LIFO landing.** The FINAL reminder still said REPLY "1"
TO STOP THESE REMINDERS after the ladder was spent. Amy's second "1" had
no live park, so late-claim LIFO picked her most recently touched lapsed
offer: Jason Ellis. `finalize()` had deleted `step_index`, which is why
the matcher skipped the finished park. Now: the FINAL reminder says NO
REPLY NEEDED; `routing.owner_direct_e164` survives finalize; `classifyCandidate`
returns `owner_ack` (before the `step_index < 0` return, 60-minute
window, ranked after `live` and before `late`). A named "1, <other lead>"
still claims that other lead.

Related: [[project_bare_digit_claim_is_lifo]],
[[project_informational_team_alert_gets_replied_1]],
[[project_unowned_lead_alerts_tagged_team]],
[[project_ownership_never_binds_to_sender]].

## project_late_claim_clock_is_offer_end

Fixed after Jason Lane's bare "1" for buyer Parimal (already claimed by
Gabby) late-claimed Clever seller Summer Lolling. Abbey Villamil on
2026-09-28 was the same shape. The weekly AI ladder, quiet-hours parks,
and sleep steps all bump `ai_flow_runs.updated_at`, so the old 24h window
(`LATE_CLAIM_WINDOW_MS`, measured from `updated_at`) kept weeks-old offers
eligible. The owner then got the spoke-check template ("confirmed they
spoke") for a conversation that had not happened.

**The clock.** `matchLateClaimReply` never reads `updated_at` for late
eligibility. Order: `offer_deadline_ms`, else `offer_ended_at_ms` (stamped
once when the offer lapses), else `last_offer_sms_at_ms`, else
`respond_by_at` only while the run is still parked on the route step
(`awaiting_agent` or `queued`, `current_step === step_index`). A send
timestamp alone does not mean the offer has ended. Within a bucket, newest
is that same clock, not `updated_at`. "Mine" re-acks and owner-direct acks
still use `updated_at`.

**Hard close.** Bare or named late claim stops after `owner_fallback_at_ms`,
`post_route_ai_at_ms`, or `current_step > step_index` (the legacy signal
for runs that moved on before those stamps existed). A quiet-hours defer
of the route step itself leaves `current_step` on that step, so the grace
window stays open until fallback or a later step actually starts.
`claimed_agent === "none"` is not a fallback signal: the worker seeds it
at run start.

**Bare "1".** Precedence is still live, owner_ack, late, yank, mine. A
bare "1" with only late leads asks which one, unless there is exactly one
grace lead and no other pending claim surface. It must not attach a stale
offer after a failed live intent (Parimal to Summer). A named miss never
falls through to a different late lead.

The flag is not optional at the webhook. Both `tryLateClaim` call sites
call `matchInboundLateClaim`, which loads unowned-lead alerts, booking
invites, and this sender's parked offers. A lookup error counts as pending
(fail closed). A grace run that is still `awaiting_agent` with `offered`
set is returned by that live-offer query too. It is the same lead, so it
does not count as another surface. An alert, a booking, or a live offer
whose run id is outside the candidate scan does. WhatsApp, email, and
voice do not late-claim.

**Owner copy.** `late_claim` notifies with `lateClaimOwnerNotice` ("X
claimed Y."), not the flow's `claimedNotifyTemplate`. Spoke wording stays
on the live path only.

**How to apply:** stamp `stampOfferPark` on every new offer or reminder,
`stampOfferEnded` before deleting `offer_deadline_ms` on the way into
`ownerFallbackOutcome`, and `stampPostRouteAi` only once a post-route
communication step is actually starting (after the quiet-hours return).
Do not measure this window from `updated_at` again.

**Rows already closed.** The engine change does not clear a claim that
already landed. Summer Lolling (Oct 1) and Abbey Villamil (Sep 28) stayed
owned by the claimer, with the weekly sleep still pending and the run
`done`. `repair-late-claimed-followups.ts` requeues only when the action
log is hand-back, then an AI call, then `lead claimed late`, and a sleep
after the route step is still pending. It clears contact ownership only
while that owner is still the claimer, and it deletes `__slept_<stepId>`
for that sleep. Leaving the marker makes the planner no-op the wait and
place the next call on the next tick.

## project_warm_call_reply_is_a_lead_claim

Observed 2026-10-19. An owner replied "1" about 13 hours after a warm-call
offer ("Reply 1 and I'll call you, then connect <lead>") had closed its
5-minute window. No call was placed. The owner-approval branch in
`telnyx-sms-inbound` matched that "1" to the newest `awaiting_approval`
run of any flow: a contact-form triage parked since Oct 8. It approved
the gate and an email went out.

**Lead match first, unless the approval prompt is newer.** The eligible
approval is loaded before the live offer and before `tryLateClaim`, and
the approval decision still runs after both. A bare "1" answers the lead
offer only when that offer text is strictly newer than the approval
prompt (`last_offer_sms_at_ms`, or `updated_at` for a mine re-ack or an
owner-direct ack). An equal or older offer yields, and so does a late,
mine, or owner-direct match with no clock. A live countdown with no
offer-SMS stamp does not yield. A named "1, <lead>" does not yield. A
lookup failure does not invent a yield and does not approve. A bare "1"
that matches two grace leads, or one grace lead plus an alert, a
booking invite, or another live offer, asks which lead only when one of
those offer texts is newer than the approval or a pending surface has no
readable clock. When every one of them is older or equal, the digit
approves instead of asking. A named "1, <lead>" that fits two leads still
asks.

**Warm calls use the team claim path.** `warmCallOfferRouting` parks like
a team offer (`offered`, `first_to_claim: false`, `warm_call: true`) and
keeps `warm_call_lead` for the confirmation. The 5-minute window is the
live countdown. On timeout, `keepWarmCallClaimable` moves `offered` into
`offered_log`, stamps the offer end, and keeps `step_index`. The booking
text still goes out, which advances `current_step` and stamps
`post_route_ai`. `classifyCandidate` does not hard-close `warm_call`, so
a "1" inside `LATE_CLAIM_WINDOW_MS` (24 hours from the offer end) is a
late claim and dials the owner, then the lead. After that call, the run
ends so the booking text is not sent again. A successful dial deletes
`step_index`, so a second "1" does not match. A failed dial puts
`step_index` back (`warmCallFailedReopenRouting`) so Reply 1 retries.
The confirmation is `Claimed <lead>, calling you shortly.` A dial that
cannot be placed texts `Couldn't call you about <lead> (line busy). Reply 1
to retry.` Capacity and budget refusals that never dialed retry first, on
the same 2, 5, 12 minute backoff as place_ai_call.

**Approvals expire.** Default 24 hours. The worker stores
`approval.prompted_at`, `approval.expires_at`, and `approval.action_label`
when the gate parks. The SMS lookup loads up to 10 `awaiting_approval`
rows and keeps one only when `approvalSmsEligible` says the gate is
inside the window and its prompt is still the latest prompt to that
owner (`lookupLatestReplyPromptAtMs`, owner prompts included). A missing
`expires_at` falls back to `updated_at` plus 24 hours, so a deploy does
not drop an in-flight gate, and the Oct 8 run does not match. A lookup
error fails closed: do not approve. Dashboard and Slack buttons are not
on this filter. The ack names the action when `action_label` is stored
(`Approved: email to Eli (contact form)`).

**Waits.** `resumeAwaitingReplyRun` skips a row whose `respond_by_at` has
passed, a deadline-less row parked more than 24 hours ago, or a row whose
prompt is older than a newer prompt to that sender. One text may still
answer several concurrent waits: the wait-resume callers pass
`countWaitingReplies: false`, so a sibling `waiting_reply` does not count
as a newer prompt. Offers and owner approvals still do, and the approval
lookup leaves the flag on so a newer wait still blocks an old gate. A
prompt-lookup error fails open (the deadline still applies).
`waiting_reply.prompted_at` is stamped at park.

**How to apply:** do not decide the approval digit in front of
`tryLateClaim`. Do not let an older claim, mine re-ack, or owner-direct
ack swallow a newer approval. Do not count sibling waits against each
other on the wait-resume path. Do not delete `step_index` on a warm-call
timeout. Do not measure approval freshness from `updated_at` once
`prompted_at` exists.

## project_expired_named_claim_is_not_a_relay

Observed 2026-10-23. The owner replied "1, Fred Stewart" about 36 hours
after "Reply 1 and I'll call you, then connect Fred". No live offer
existed, so the name match never ran (`combined.length > 0` gates it).
The 24h late claim and the stale ack both missed. `tryOwnerReplyRelay`
then texted Fred the literal "1, Fred Stewart", because
`isRelayableOwnerReply` only rejected a bare 1-2 digit string.

**A digit-led owner reply is never relayed.** After stripping wrapping
stars and quotes, `^\s*\d{1,2}\s*([,.:-](?!\d).*)?$` and a bare CALL
(optional trailing `.` or `!`) are commands. The separator has to be
followed by a space or a letter, so "1, Fred" is a command and
"3:30 works", "2-3 days", and "10.5 hours" still relay. "1 Fred Stewart"
without a separator stays relayable. "Call me at 602-555-1234" and
"12 people coming" stay relayable.

**Past 24h, a named "1, <lead>" searches 7 days.** This is a separate
matcher (`expired_claim.ts`), not a wider late window. The late-claim
"unmatched" reply waits for that search: another lead still inside 24h
must not swallow a warm call that expired later. A late match still
wins, because the search runs only after the 24h matcher declines. Age at or under
24h belongs to the late claim, including exactly 24h. Exactly 7 days is
included. Older, or a future offer end, is not. A future
`offer_deadline_ms` means the offer is still live, so it is excluded
even when `offer_ended_at_ms` is set. The scan loads runs touched in
the last 7 days (`updated_at`), statuses done, awaiting_agent, queued,
awaiting_approval, and awaiting_reply. `awaiting_call` is excluded so a
live call is not rewound. A query error fails open.

A warm call with `step_index >= 0` replies: That 'Reply 1' for <name>
expired <date>. Reply CALL to start the warm call now. The arm is
`expired_call_prompt_at_ms` and `expired_call_owner_e164` (fresh for
24h). CALL sets `last_event` claim, `late_claim` true, rewinds
`current_step` to `step_index`, and queues the run. The worker dials
because `last_event` is claim even when the timeout marker is set.
`late_claim` ends the run after that call so the booking text, already
sent when the 5-minute window closed, is not sent again. A non-warm
expired offer, or a warm call with no step, gets the same sentence
without the CALL line and is not reopened. Zero rows on the arm write
send the closed sentence so CALL is not promised. An arm or reopen
error is a 503.

Name match uses the full lead name, then a stored first name that is a
prefix of the typed name ("Fred" matches "Fred Stewart"). Same folded
name with one phone collapses, preferring a warm restart, then the
newer expiry. Two phones stay split so the last 4 can disambiguate.
No match, and the sender is the owner: ask what they meant
(`expiredClaimUnmatchedText`) instead of relaying. That ask is
owner-only, inside `tryOwnerReplyRelay`, so a customer's
"1, I'll be outside" still reaches the coworker. Teammates who are not
the owner fall through to the staff assistant.

**Several open [Reply needed] prompts ask which contact.** The scan is
10 prompts, fresh for 6 hours. One fresh prompt still relays the body.
Two or more never pick the newest. A reply that is only a contact name
(exact, first token, surname, e164, or a typed name that starts with
the label) sends the staged `reply_body` to that contact and clears
`reply_body` on the other open prompts. Anything else asks which
contact and stages the owner's text with `answered_at` still null.
Disagreeing staged bodies ask again. No Telnyx config means no stage,
and the staff path still runs.

**How to apply:** do not relay a digit-led command to a contact. Do not
widen `LATE_CLAIM_WINDOW_MS` to cover this. Do not pick the newest
owner prompt when more than one is fresh. Do not route the extra
`sms_owner_reply_prompts` read out of `tryOwnerReplyRelay`: unanswered
prompts are never purged, and that read stays on the existing central
site. `contacts` stays a central read.

## project_owner_prose_claim_is_not_a_wait

Observed 2026-10-20 and 2026-10-31 on Amy Laidlaw. "David Lane will be
claiming France Chester Brown Lead." resumed an unrelated
`wait_for_reply` watching her number. The job was stored `done` with
`suppress_reply`, no assistant text, and `attempt_count` 0. "DAVID is
claiming Prerana" reached the owner turn and the model called
`update_contact`, which writes `owner_employee_id` and skips
`claimLeadForCaller`.

**How it works now.** `parseOwnerClaimCommand` recognizes "I'm claiming
X", "I am claiming X", and "NAME is/will be claiming X" only when that
sentence is the whole message. A second line goes to the model. The
owner turn calls `claim_lead` before the model only when the name is
"I" or matches the active roster. "The seller is claiming the roof is
new" still parses, and the model answers it. A staff wait resumes only
for a digit or a short keyword from that sender. Any other staff or
owner sentence, including a claim, queues a normal owner turn and is
never stored done with no reply. Offer "1" is still handled before that
gate. `claim_lead` wraps `claimLeadForCaller` (compare-and-swap,
claimed_by stamp, offer and reminder stop). A text claim does not
cancel a Needs Follow Up cadence run. Brian decided that on 2026-10-31:
the cadence keeps running after the claim. Owners and managers may name
a teammate. An SMS
manager is resolved from the roster phone's email, the same lookup the
dashboard uses. Staff may claim only for themselves. A single-word lead
that also partially matches another contact asks back. "Ann" does not
match "Joanne". A full 25-row name search asks instead of guessing. An
owner's "1" after owner fallback stamps claimed_by only when the run is
unclaimed, and a prose claim will not write the contact once that stamp
belongs to someone else. The bridge refuses `owner_employee_id` on
`update_contact`, including null. `claim_lead` claims an unowned lead
only. Reassigning a lead to another teammate, or releasing it to
unowned, is done on the dashboard. The refusal, the update_contact
override, the tools preamble, and the claim_lead description all say
that, so the model is not sent to claim_lead for a job it cannot do.
An empty wrap-up retries once with no tools when the
turn still has time, then builds the sentence from the tool result.

**The lead-role word is not part of the name.** On 2026-11-08 Amy texted
"Jason is claiming the lead Elfy Potter" (sms_inbound_jobs
`03aac9a1-91d7-40a9-9b77-c360311da9b0`). The parser kept "the lead" on the
name, and the reply was "I couldn't find a contact named the lead Elfy
Potter." Nothing was assigned. She then wrote "Please assign the lead ELFY
to Jason." which the model handled. The parser now strips a leading "the
lead" / "this lead" / "lead for" / "lead named", and it also accepts
"assign X to NAME", "NAME is taking X", "NAME claimed/took X", and
"NAME's got X" when both sides are people's names. "this one", "this
lead", and a bare "the lead" mean the lead already in the thread: one
clear name in the prior messages is used, two names ask which lead, and
the model still answers when the teammate is not on the roster. "Jason
took the day off" is not a claim. A text claim still does not stop a
Needs Follow Up cadence.
