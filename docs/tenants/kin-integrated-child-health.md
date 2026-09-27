# KIN Integrated Child Health (Kingsley Moyo)

Business id: `a912aff5-dd87-49fb-ad6a-477acefb66c0`. Starter tier, monthly.
Signed up self-serve on Standard 2026-08-24 after a re-issued payment link
(the first checkout was abandoned Aug 21; the payment-link tooling in PR
#1591 exists because of this account). Downgraded to Starter on 2026-09-18
(Stripe `sub_1UH3YqFv205jOP2fKIp4fEvy`). Entitlements are `starter`. The
prepaid kvm2 was kept through its Hostinger expiry. The term-renewal sweep
on 2026-09-27 bought another kvm2 (vm 2013952, `businesses.hostinger_vps_id`,
paid through 2026-10-27) because the deployed pin still said kvm2 from the
Standard provision. The old box vm 1936826 is pooled with renew off and
lapses 2026-09-28 (the box before that, vm 1864812, is retired). The next
renewal window, about 36 hours before 2026-10-27, is supposed to buy kvm1
as long as `vps_size_override` stays null. Do not replace the prepaid month
early. Timezone America/Edmonton.
Priority support until ~2026-09-23 (James-referral deal: white-glove and
build fees waived, 30 days priority support).

## Identity

Edmonton child/adolescent clinic: speech therapy, occupational therapy,
psychology, nurse practitioner, behaviour consulting. Owner Kingsley Moyo.
The canonical business name is **KIN Integrated Child Health** (matches the
business row and the Meta lead form). The white-glove intake said "King
Health Services"; that name is metadata only and appears nowhere in the
tenant's knowledge or copy.

Kingsley also owns a second, separate clinic (Live Collective Counseling, sex
therapy) discussed on the Aug 20 discovery call as a likely second account
later. Keep the two strictly apart; nothing for it lives here yet.

Referred by James (KYP Ads), who runs the Meta ads. Same referral shape as
Scar Fairy: James is both a tenant and the ad operator for tenants he refers.

## Compliance posture

Agreed on the discovery call and recorded in the HQ transcript doc: New
Coworker is NOT HIPAA certified; this tenant handles prospective leads only,
never clinical data on existing patients. `hipaa_mode` stays OFF (owner
decision 2026-08-24, and it is not an enterprise account). The soul already
forbids collecting minor-child details beyond "is this for yourself or
someone else".

Texting consent: the Meta lead form is named "KIN Integrated - Free 15 Minute
Consult (Consent)" and carries the consent capture; the intake's
`consent_confirmed: not_yet` predates that form. Working assumption
(2026-08-24): form-level consent is the express consent to text, the first
SMS names the clinic, and platform STOP handling covers opt-out.

## How leads arrive

Meta lead ads, relayed by James's Zapier bridge ("Send Lead to Coworker",
the `send_lead` action) to `POST /api/public/v1/flow-events`. Bridge-only:
there is NO `meta_connections` row, same posture as KYP and Scar Fairy. The
Zap authenticates with the API key minted by `mint-kin-zapier-key.ts`
(name "Zapier (Meta leads via KYP)").

Known form: "KIN Integrated - Free 15 Minute Consult (Consent)", form id
`1938141376869131` (texted by James 2026-08-24). The flow trigger is
deliberately unconditioned (single form today); add `form_name` routing if a
second form with different handling lands, and note the Scar Fairy caveat:
a switch to the direct Meta connection would deliver `form_id` with no
title, so name-based routing would break.

## Flows

Read live: `tsx debug/flow-poll.ts a912aff5-dd87-49fb-ad6a-477acefb66c0`.

Live snapshot 2026-09-05 (1 on / 3 total).

| Flow | State | Note |
| --- | --- | --- |
| Lead follow-up (white-glove build) (webhook) | **on** | The build. Installed disabled by the white-glove apply 2026-08-24, **enabled on purpose since 2026-08-26** (first live run 00:11 UTC that day, which is the evening of Aug 25 in Edmonton; the row's `updated_at` is 05:41 UTC Aug 26). 15 runs by 2026-09-05, several parked in `awaiting_reply` at any time |
| Confirm document receipt | off | Stock platform template (`src/lib/ai-flows/templates.ts`), created 2026-08-25 03:17 UTC. Not part of the build, never enabled, no one-shot in this repo touches it |
| New Lead Intake | off | Same: stock template, created seconds after the row above, never enabled |

**The lead flow is ENABLED, and that is the intended state** (Brian confirmed
2026-09-05). It was installed disabled behind two gates: Kingsley approving
the wording, and the JaneApp links being real. The links landed 2026-08-25
(the applier's placeholder refusal stopped tripping) and the routing shipped
Aug 25-26 (PRs #1619, #1627, #1630). The flow went live 2026-08-26 and has
run on real Meta leads since. The wording-approval gate is no longer holding
it: what runs is Kingsley's own Aug 25 operating model (text leads the links,
follow up only on no reply, let the coworker nurture anyone who replies). An
older version of this file said the flow "stays disabled until approval";
that was true before Aug 26 and is stale now. **Do not turn it off.**

Shape after `patch-kin-lead-flow.ts`: extract -> upsert customer -> greeting
SMS naming the clinic with the JaneApp link -> instant owner alert -> nudge
at 2h -> nudge next day -> after a final unanswered day, owner "personal
touch" alert + tag Inactive. Lead-facing sends hold to 09:00-20:00
America/Edmonton; owner alerts are instant. Cadence is the intake's own
(first_follow_up 2h, second next_day, handoff after 2 attempts).

## Booking

**JaneApp link handoff, no calendar integration.** Same pattern James used
before Calendly allowed two app integrations: the coworker hands out the
booking link, booking itself happens in JaneApp. JaneApp has no integration
today (Zapier-only, revisited on the Aug 20 call as a possible future
first-class integration).

### The pages, and how a lead reaches the right one

Kingsley's booking site (2026-08-26). The table lives in
`scripts/oneshot/kin-booking-links.ts`, imported by BOTH halves of the
routing so they cannot drift:

| Need | Page |
| --- | --- |
| Occupational therapy | `.../#/occupational-therapy` |
| Psychological assessment | `.../#/psychological-assessment` |
| Counselling, ages 3-12 | `.../#/child-counselling-ages-3-12` |
| Counselling, ages 13-17 | `.../#/teen-youth-counselling-ages-13-17` |
| Counselling, adults | `.../#/adult-counselling` |
| Couples counselling | `.../#/couples-counselling` (coworker only, the form cannot produce it) |
| Speech / SLP | no page: waitlist, send no link |
| Anything else, or unknown | `https://kinintegrated.janeapp.com/` |

**Routing is SERVICE-first, with age nested inside counselling.** That shape
is load-bearing, not tidiness. `lead_notes` concatenates both form answers,
and the v3 form's age value `teen_13_to_17` contains the substring "teen".
A flat service-level match on "teen" was therefore hijacked by the AGE
field: `occupational_therapy` + `teen_13_to_17` routed a 15-year-old needing
OT to counselling. Simulated across the v3 matrix before the ads switched,
5 of 12 combinations mis-routed. Service now decides the discipline, and age
only sub-routes within counselling, which is the one age-split discipline.
So the collision is structurally impossible rather than merely avoided.

Both form generations are handled while the ads switch over: v1 sent labels
("My child (12 and under)"), v3 sends keys (`child_12_and_under`), and the
tokens `child` / `teen` / `adult` appear in both.

Routing happens twice, because a lead can say what they need at two moments:

1. **Proactive, in the flow.** `s_route_booking` branches on the service
   answer, and `s_route_age` nested inside the counselling arm branches on
   age. Deterministic, no model call. Each arm matches ONE token because
   `MAX_BRANCH_ARMS` is 4 and a `when` takes exactly one comparator, so an
   arm cannot OR several phrasings. A test asserts the live arm conditions
   equal those tokens.
2. **Reactive, in the coworker.** The moment a lead replies, the SMS
   coworker owns the conversation (Kingsley's plan: "if they reply the ai
   worker will nurture"). It reads the same table out of `identity.md`.
   Engine contract since 2026-09-03: a parked `wait_for_reply` captures the
   text so remaining nudges skip, but it does **not** mute the coworker
   unless the flow set `suppressDefaultReply`. KIN's cadence does not set
   that flag. Before that change, a booked-but-unsure reply on 2026-09-02
   closed as `suppressed_by_ai_flow` and nobody answered.

**Counselling pages turn away the wrong age group**, so a counselling
inquiry with no usable age answer is NEVER guessed into one: the flow sends
the general page and asks whether it is for a child, a teenager or an adult,
and the coworker is told to ask before sending any counselling link.

**The 13-year-old gap is closed.** Child ended at 12 and teen began at 14,
so 13 had no bookable page regardless of how the form was labelled (raised
by James 2026-08-25). Kingsley extended the teen service down to 13, which
also changed its slug from `...-ages-14-17` to `...-ages-13-17`. The old
slug is retired and a test asserts it appears nowhere.

**Speech / SLP is a WAITLIST, by design** (Kingsley, 2026-08-26). There is no
booking page and there will not be one until that changes, so a speech lead
is sent NO link, not even the general page: offering one invites a booking
they cannot make. The flow's speech arm says plainly that speech is on a
waitlist and that the team has been told, and the owner alert every lead
already fires is what gets them onto the list. The coworker carries the same
rule and is told not to promise a date.

A waitlist lead is also held OUT of the nudge cascade (`s_followups` gates
it). Every nudge is booking copy carrying the general link, so nudging a
speech lead two hours after telling them there is nothing to book would undo
the rule. `contains` has no negation, so the waitlist arm holds the
cascade's absence and the else holds the cascade. `s_goal` stays on the main
path after the gate, because a goal may not sit inside a branch.

The pre-branch owner alert deliberately does NOT say what the lead was sent:
it fires before routing (so quiet hours cannot delay it) and therefore
cannot know, and a speech lead receives no link. The Details line carries
the service, which is what tells Kingsley to add them to the list.

He also said the current ads are not running SLP yet, so that arm is dormant
until James turns it on. Built now rather than left to be remembered.

**Link fragments are load-bearing.** All three specific pages are `#`
fragment URLs. The SMS shortener matches `https?://[^\s<>"']+`, so the
fragment survives shortening and the 302, but a period placed directly after
a link gets swallowed into the URL and JaneApp 404s on it. Every link in the
flow copy and in the knowledge therefore ends its own line.

Consequences, accepted knowingly:

- Nothing observes a JaneApp booking, so the `appointment_booked` goal and
  the booking precheck are inert. A lead who books but never replies still
  gets both nudges; nudge 2 says "If you already booked, you are all set" so
  that reads polite rather than broken.
- The dashboard cannot show KIN bookings. Conversion tracking (a thing
  Kingsley explicitly wants; he described losing count between "30
  conversions" and 20 bookings) currently ends at "replied".

## Roster

Empty, deliberately (2026-08-24). Kingsley IS the account owner, so the
implicit-owner rule already routes alerts and contact ownership to him; an
`employees` row would add nothing until a real second person exists. The
intake names an Intake Coordinator role with his cell (780-800-3760, also
`forward_to_e164` for warm transfers); add that person to the roster when
they are a distinct human.

## Numbers

- DID: Alberta number via `swap-kin-did-alberta.ts` (2026-08-24). Provisioning
  originally bought +1 519 937 9510 (Ontario) because `preferred_area_code`
  was null; swapped before anything was published. The swap preserves
  `forward_to_e164` and releases the 519 number at Telnyx.
- Owner cell / transfer target: 780-800-3760 (from the intake team line).
  The business row's owner phone is a different 780 number; both are his.

## Sharp edges

- **The Aug 21 pending checkout is closed.** It sat next to the Aug 24 paid
  row and made fleet-term audits print KIN twice. PR #1591's row-reuse fix
  prevents new orphans; `reconcile-subscription-hostinger-links.ts` canceled
  the leftover unpaid cart. Checkout activation now cancels unpaid pending
  siblings so this shape cannot come back.
- **The flow being ON is on purpose** (enabled 2026-08-26, confirmed by Brian
  2026-09-05). Do not "fix" it by disabling. Two things still read like the
  pre-launch hold and are not: the header comment in `patch-kin-lead-flow.ts`
  still describes the flow as waiting on wording approval plus the real
  JaneApp link, and the script deliberately leaves `enabled` untouched. Both
  describe the applier's own behaviour (patch copy, never flip the bit), not
  the live state. Read `enabled` from the row, never from prose or a comment.
- **Speed-to-lead vs quiet hours:** an evening Meta lead gets the owner
  alert instantly but the greeting waits for 09:00 if it lands after 20:00
  Edmonton. That is the chosen trade; revisit with Kingsley if he wants
  later texting.
- **Cadence waits used to mute the coworker.** Until 2026-09-03 a parked
  `wait_for_reply` stamped `suppress_reply` on every inbound, so a lead who
  answered the last nudge got silence. The engine now mutes only when the
  flow set `suppressDefaultReply`. KIN's cadence does not.
- **2026-09-18 Standard to Starter briefly pooled the live box.** Paid
  monthly change. `upgrade_switch` returned vm 1936826 to the pool (~8:25 AM
  PT) while that box still had prepaid time (`expires_at` 2026-09-28).
  `businesses.hostinger_vps_id` still pointed at it, `businesses.tier` stayed
  `standard`, and no inventory row was assigned. Voice-bridge last heartbeat
  2026-09-18T15:24:37Z; inbound calls failed. The worker had started at
  8:24:46 with no assigned box. A paid box must stay assigned until it
  lapses; only `businesses.tier` flips immediately. The provisioning-retry
  watchdog reclaims a pooled VM the business still points at (never stealing
  a row assigned to someone else), starts it, waits for a voice-bridge
  heartbeat, and copies `subscriptions.tier` onto `businesses.tier`. That
  heal has run: on 2026-09-21 the tier reads `starter`, vm 1936826 is
  `assigned` to this business, and the box heartbeat is current. Do not
  hardcode this business id.

## One-shots

- `reconcile-subscription-hostinger-links.ts`: generic fleet backfill that
  canceled the Aug 21 unpaid pending checkout (and stamps a missing Hostinger
  billing id on a live row from inventory). Dry-run by default.
- `kin-booking-links.ts`: the four JaneApp links and `resolveKinService`,
  the single source of truth both routing halves import.
- `kin-lead-definition.ts` (pure builder, pinned by
  `tests/oneshot-kin-definitions.test.ts`)
- `patch-kin-lead-flow.ts`: canonical flow copy (typo fixes, clinic name,
  JaneApp link, quiet hours). Refuses to apply while the link is a
  placeholder. Leaves `enabled` untouched, so re-running it against the
  now-live flow patches copy in place without turning the flow off or on.
- `kin-knowledge-content.ts` + `patch-kin-knowledge.ts`: writes the booking
  links into `identity.md` (so the coworker can hand out the right page on a
  reply) and repairs the typo'd white-glove greeting block in `soul.md`.
- `mint-kin-zapier-key.ts`: mints the Zapier bridge API key for James.
- `swap-kin-did-alberta.ts`: 519 -> Alberta DID swap + old-number release.
- `resume-telnyx-10015-runs.ts`: generic; Sep 15 2026 Telnyx 10015
  Idempotency-Key incident. Re-queues KIN's failed Lead follow-up run
  `178ea407` at `current_step` 17 (`s_nudge_2`) so the worker retries that
  send_sms only. Does not start the cadence over.

## History

- 2026-08-20: discovery call (transcript in HQ documents; pricing bullet in
  that doc corrected by `fix-hq-discovery-doc-pricing.ts`). White-glove
  intake sent same day.
- 2026-08-21: intake completed 06:41; self-serve signup abandoned at Stripe
  21:35 UTC.
- 2026-08-24: asked for a payment link by SMS, the HQ coworker sent the
  questionnaire instead (root cause of PRs #1589/#1591/#1593); paid via
  re-issued link 15:20 UTC; provisioned onto srv1864812; white-glove build
  applied 18:52 UTC (flow installed disabled, PR #1596).
- 2026-08-25: Kingsley sent three service booking links plus a general one;
  routing built in both the flow and the coworker knowledge (PR #1619). He
  also stated the operating model: text leads the links, follow up only on
  no reply, and let the coworker nurture anyone who replies. Two stock
  template flows appeared on the account the same day, both off.
- 2026-08-26: service-first routing (PR #1627) and the speech waitlist arm
  (PR #1630) shipped. **The lead flow was enabled**: first live run 00:11
  UTC, row `updated_at` 05:41 UTC. Live on real Meta leads from here on.
- 2026-09-02: a lead replied that they had booked but were unsure of the
  time. The cadence wait swallowed the inbound (`suppressed_by_ai_flow`) and
  nobody answered. Engine fix 2026-09-03 (PR #1791): wait_for_reply no longer
  mutes the coworker unless the flow set suppressDefaultReply.
- 2026-09-05: Brian confirmed the enabled state is intentional and the
  wording-approval gate is no longer blocking; this dossier's stale "stays
  disabled" wording corrected (15 runs on the flow at that point).
- 2026-09-18: paid Standard to Starter monthly. Change-plan pooled vm
  1936826 (`upgrade_switch`) and did not assign a replacement;
  `businesses.tier` stayed `standard`; voice bridge went stale; inbound
  calls failed. The provisioning-retry heal has since run. See Sharp edges.
- 2026-09-21: the morning usage review scored September's calendar-month
  total (291 text units, almost all of it from the Standard period, cap
  5,000) against the new Starter cap of 150. The period that meters them
  had 3 units. The review now reads `sms_billing_window_usage` instead of
  summing from the 1st of the month.
