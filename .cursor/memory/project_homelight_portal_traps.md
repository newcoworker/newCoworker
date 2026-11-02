---
name: homelight-portal-traps
description: HomeLight portal automation traps and fixes: email-first login, claim flows, unclaimed email ladder, dashboard skeletons
metadata:
  type: project
---

## homelight-email-first-login

**HomeLight is NOT passwordless.** Its login is two-step:

1. `homelight.com/client/sign-in` takes only the email -> **Continue**
2. `homelight.com/users/login?email=<addr>` carries email + **password** -> Sign In
3. lands on `agent.homelight.com/dashboard`

Do not be misled by `homelight.com/users/sign_in`: it redirects to a
SALES-side page (`sales.homelight.com/users/login`) with only an email box.
That redirect is what made this look passwordless.

**Why it mattered:** `looksLikeLogin` in `vps/aiflow-render/login.mjs` required
a password AND a username field on the SAME page, so neither HomeLight page
qualified and **no login was ever attempted**. Every HomeLight browse step
worked only because the `hmlt.co` referral link self-authenticates. Once a link
expired, the step landed on `/client/sign-in` or the logged-out `/referrals`
funnel and **returned that page as a successful read**: no `login_failed`, no
`auth_config_error`. A marketing page fed straight into extraction.

**How to apply:**
- Fixed 2026-08-18: `login.mjs` gained `ADVANCE_SELECTORS`, `EMAIL_FIRST_SELECTORS`,
  `looksLikeLoginPage` and `waitForPasswordField`. `performLogin` fills the
  email, blurs, clicks the advance control, waits for the password step, and
  reports `steps: 2` plus `selectors.advance` in diagnostics.
- "Continue" is in ADVANCE_SELECTORS and deliberately still OUT of
  SUBMIT_SELECTORS: the advance list is only consulted when there is no password
  field, so it cannot steal a click from a validation-disabled real submit.
- The agent dashboard `agent.homelight.com/dashboard` carries a real stage
  control ("Update Referral Stage", "Last Update: <stage>") and "Submit
  Feedback". HomeLight DOES have a factual status surface. See
  [[project_homelight_claim_click_silent_noop]].
- General lesson: a browse step that returns a page is not a browse step that
  returned THE page. Same family as [[feedback_verify_the_column_is_written]].

## project-homelight-own-claim-read-as-rival

HomeLight's referral page renders a single flat `Claimed By: <name>` row
whether the claimer is this team or a different brokerage. The `already_claimed`
extraction asked whether it was "claimed by ANOTHER agent", which gave the model
no way to tell the two apart.

On Kevin Duford's run (`85d1bd1f`, Aug 11 2026) the card read
`Claimed By: Amy Laidlaw` (OUR claim), the model answered `yes`, the flow took
the we-lost-it path, and **39 of 61 steps were skipped**: `save_contact`,
`to_agent`, `qt_email`, `lead_sms`, `lead_email` and `notify` all never ran.
That is the whole of Amy's "it broadcasts the lead but we never have the contact
information or the price".

Fixed Aug 12 2026 by `homelight-contact-reveal.ts`: the question now names the
team, and names the TEAM rather than four individuals, because a roster list in
a prompt goes stale the moment someone joins.

**The wider lesson, which cost four Bugbot rounds on one PR.** This flow has 25+
top-level steps where conditions routinely do double duty:

- `contact_status` looks like an email result and is ALSO the late-retry
  ladder's claim gate (it is only a claim gate because `email_card` was gated).
- `already_claimed` looks like a portal fact and is ALSO the switch for six
  delivery steps.

Before changing any gate here, map what else reads it. And copy the SEMANTICS of
the neighbouring ladder, not just its shape: per-read status vars,
gate-while-missing so it delivers the moment details land, and stop-on-reached.
Every one of those was already solved in the claimed path.

Other HomeLight facts worth keeping: contact details are revealed on the
portal after a successful live transfer, a connected claim call, OR a
completed text claim (Send message). Call-claim details also arrive later by
email, so mailbox reads must retry; a text claim can show the card while
email is still empty. Nothing can screenshot an email (`attachScreenshot` is
a BROWSE screenshot); and definitions cap TOP-LEVEL steps at 30, which this
flow is near.

See [[project-call-window-skip-not-placed-trap]] for the other silent-no-op trap
on this account.

## homelight-claim-click-silent-noop

Aug 16 2026, Amy's account: two HomeLight referrals (runs 58034590 Ana 16:09Z,
def440a9 Thomas 16:29Z). Both `claim_click` steps resolved the real
`data-test="submit-claim-referral"` button (saved step-2.html proves the markup),
Playwright clicked it (actionsCompleted 1, no render-service log events, no
overlay, no failure), and Telnyx CDRs show ZERO inbound calls to the DID until
Amy clicked the same button by hand at 16:40, which produced the +14159851909
callback within seconds. A clean Playwright click on a Next.js portal can be
swallowed client-side (handler not attached yet, or a silent XHR failure);
`actionsCompleted` only proves the click was dispatched.

**Why:** browse_action has no post-click state verification, so "clicked" and
"claimed" are conflated, and the offer copy asserted "Our AI coworker is
claiming it with HomeLight now" on faith.

**How to apply:** never trust a bare click on a consequential portal action.
Verify the page's post-action state with a follow-up extract (HomeLight call
claim shows "Pick up now to claim this lead" / "We're calling you at" /
"Call me again"), retry the click on a fresh navigation when still open, and
alert a human when unconfirmed. The voice side works: the enabled voice flow
(trigger fromE164 +14159851909) answered, was briefed, pressed 1 on prompt,
HomeLight said "Connecting you now".

**SHIPPED Aug 16 2026:** PR #1400 (`homelight-verified-claim.ts`, applied to
the live flow the same day: claim_verify + claim_fix retry branch, offer
templates "Claim status: {{vars.claim_state}}", reveal-ladder regate to
notEquals "found", 240-min lookbacks); PR #1401 (`browse_action.expectText`
postcondition + `email_extract.noMatchVars`, render service redeployed
fleet-wide); PR #1402 (inbound intake voicemail recognition + one scripted
message, voice-bridge redeployed fleet-wide). Related:
[[voice-flows-leave-no-run-rows]], [[homelight-unclaimed-email-ladder-inert]].

## homelight-unclaimed-email-ladder-inert

`email_extract` returns `{kind:"ok", result:{found:false}}` and writes zero
vars when no mailbox message matches (ai-flow-worker/index.ts ~3588, "backfill
nothing and let the run continue"). The Aug 12 2026 HomeLight contact-reveal
ladder (`homelight-contact-reveal.ts`) gates its retry rungs on
`u1_status equals "missing"` / `u2_status equals "missing"`, but those vars are
only written when an email WAS found; on the common first-read-too-early case
the whole 15/60-minute retry ladder is when_unmet-skipped silently. Seen live
on both Aug 16 runs (step result `{"found":false}`, no u vars, steps 63-69 all
skipped). Also: the reads carry `lookbackMinutes: 60`, and the unclaimed read
runs ~70-105 min after arrival (after the offer ladder), so the window can
exclude the referral email entirely.

**Why:** a gate keyed on a var that the producing step only writes on success
is the assert-the-producer trap again: the "missing" answer was assumed to come
from the model, but a no-match never calls the model.

**How to apply:** gate email-retry rungs on `<status> notEquals "found"`
(unset passes, which is the desired retry) instead of `equals "missing"`, or
give email_extract explicit no-match defaults (engine support shipped as
`noMatchVars`). Check lookbackMinutes against the real delay budget of the
steps before the read. Do NOT tighten HomeLight matchTemplates with
`{{vars.price_digits}}`: the SMS alert's price is ROUNDED ($420K -> 420)
while the details email carries the exact figure ($419,500), so the AND term
excludes the very email being sought (Bugbot caught this on PR #1400);
first-name-only at 240 min is the shipped precedent. Related:
[[homelight-claim-click-silent-noop]].

## homelight-agent-dashboard-skeletons

`agent.homelight.com/referrals` is now FULLY writable headless through Amy's
render sidecar (verified 2026-08-19: populated list, hydrated drawer, stage
dropdown opens, Add Note editor reachable).

**What the long "skeletons forever" saga turned out to be.** The drawer's data
comes from `hapi.homelight.com` REST calls authed by the `hapi_user_production`
cookie (NOT the NextAuth session cookie that renders the page shell). A stale
or fingerprint-flagged login never obtained it, so every hapi call 401'd: full
page, empty drawer, "0 referral matches". Fixed by the fingerprint stack
(derived UA #1511, client hints #1513, AutomationControlled #1515) plus the
post-login wait (`waitForLoginToResolve`, PR #1524: server.mjs used to
re-navigate while the submitted login was still in flight, because
`waitForLoadState("networkidle")` is a no-op on an already-loaded page). The
same #1524 fix unblocked Clever's credential login through the service path.

**Noise that is NOT a defect** (identical in a healthy real browser): 404 on
`_ssgManifest.js`, `/_next/data/*.json` answered `text/html`, two
`Unexpected token '<'` page errors. Never diagnose from these.

**The write surface** (all read live headless, in `docs/tenants/homelight-flow.md`):
click the client's name on `/referrals` (rows are `<a>` with NO href, so
forEachLink cannot reach them and direct `?referralId=` does not open the
drawer) -> drawer with inline Stage combobox
`[data-test="referralDetailsModal-stageUpdateOptions"]` (SCOPE it: the list's
team filter reuses `select-selected-item`) and Add Note
(`referral-detail-modal-add-note-button` -> `referral-add-note-textarea` +
`referral-add-note-btn`). Stage dropdown is forward-only and contextual.

**What shipped (plan Phase 4b, PR #1527 + amy-homelight-portal-note.ts):** a
NOTE with `{{vars.actions_taken}}`, deliberately not a stage write:
`hl_call_outcome` proves our line answered HomeLight's claim call, not that
the client was reached, and HomeLight's own AI already maintains stages. The
row click is HomeLight's `referralsList-row` filtered by
`:has-text("{{vars.lead_first_name}}")` (`amy-homelight-portal-note-row.ts`):
the list abbreviates last names, so `click_text "{{vars.lead_name}}"` missed
Vince Nguyen on run `e09b3f18`. browse_action TARGETS still render
{{vars.*}} at plan time since #1527 (braced targets only; literal targets
byte-identical). Do NOT fill the list's search box and click the first row:
the click races the SPA re-render onto the wrong referral (observed live).

**Traps that stay true:**
- Terminal stages (`Failed`, `Closed`) have no editor in ANY browser. Test on
  Thomas Larkin (lead 15314809, Left Voicemail) or Jose King (Listing), never
  Anastasios C.
- Two drawers can be mounted at once (duplicated "Add Note" is the tell);
  close before reading.
- The drawer mounts async: always probe with `--expect` (e.g. "Add Note").

See [[project_homelight_claim_click_silent_noop]] for the never-guess-selectors
rule this account keeps re-learning.

## homelight-referrals-nav-click-hydration

**`click_text "Referrals"` can fail while the later screenshot still shows the
link.** On 2026-09-11 run `39f53cb7` (Annalie H., $379,205, zip 85205) the
HomeLight Referral flow claimed the lead, offered it, texted Amy, ran the
late-contact ladder, and then failed at its LAST nested step (`hl_portal_note`)
with `no matching control on the page` for `click_text "Referrals"`. That
pair of `ai_flow_run_failed` / `ai_flow_step_failed` rows is what showed up on
the admin System Errors card. The 404 and aborted `google-analytics.com`
POSTs in the same message are HomeLight's usual noise (identical on a healthy
live probe; see `_ssgManifest.js` and `/_next/data/*.json` as `text/html`
above).

The saved artifacts (`aiflow-screenshots` `.../39f53cb7-.../step-76.jpg` and
`.html`) were a logged-in claim page titled "Agent Portal" with
`<a href="/referrals">Referrals</a>` already in `nav[data-test="navbar"]`.
A live probe of the same shortlink (`https://hmlt.co/f8ce24b6`) the next day
clicked that text and landed on `https://agent.homelight.com/referrals/page/1`
in 47s including SSH and login, same 404/GA noise.

**Why.** `settlePage` returns once the body has text. Claim-page copy paints
before the header hydrates. `click_text` then spends `CLICK_TEXT_APPEAR_MS`
(was 5s) waiting for `.count()` and can miss a control the later failure
screenshot still shows. Same class as Clever Accept on 2026-08-06. This run
had been parked ~3.5 hours, so the note step was a fresh login, not a
mid-session click.

**Do not requeue that run.** `requeue-failed-flow-run.ts` would redo outreach.
Do not post Annalie's note by hand via the probe either; the next healthy run
will.

**How to apply:**
- Flow: `amy-homelight-portal-note-nav.ts` replaces the first action with
  `click_selector nav[data-test="navbar"] a[href="/referrals"]`. Playwright's
  selector click waits the full `ACTION_TIMEOUT_MS` (10s) for visibility.
  Structure is untouched so parked runs resume.
- Sep 14 2026: the remaining name click died on Vince Nguyen / Brandi V. /
  Sharon I. (`e09b3f18`, `62ecd626`, `89268fa7`, `d9c840e3`). The list
  abbreviates last names and Next.js aborts `/referrals` toward
  `/referrals/page/[page]`. `amy-homelight-portal-note-row.ts` switches the
  row click to `[data-test="referralsList-row"]` + first-name `:has-text`
  and widens the nav href to `/referrals` or `/referrals/page/`. Do not
  requeue those runs.
- Render: `CLICK_TEXT_APPEAR_MS` default 5_000 -> 15_000 in
  `vps/aiflow-render/actions.mjs`, so the later name click (and other portals)
  get the same grace. Tests stub `waitForTimeout`, so this does not slow the
  suite. Live only after
  `tsx debug/redeploy-aiflow-render.ts --business-id
  621a5b0d-c2ad-449f-9d74-9d50e7b27fa3`.
- Do NOT add a browse_action `url` field: the dashboard rebuilds steps
  field-by-field in `AiFlowsManager.tsx` and would drop it. Do NOT add
  `continueWhenText: "Referrals"`: that would skip the note on the claim page
  that already contains the word.

## homelight-three-price-channels

HomeLight states a referral's price on THREE channels and they are not one
number. Measured 2026-08-28 over every live transfer on Amy's account:

| channel | figure | where it lands |
| --- | --- | --- |
| SMS alert | rounded to the nearest $1K ("$379K") | `{{vars.price}}`, `price_digits`, `price_band` |
| details email | exact ("$379,000") | `{{vars.email_price}}` |
| IVR announcement | exact, read aloud on the transfer | transcript only, nothing parses it |

SMS = round(email) held on all five pairs where both existed ($468K/$468,000,
$507K/$507,000, $515K/$514,600, $644K/$643,800, $379K/$379,000), which is the
same relationship [[project_homelight_portal_traps]] already records for
matchTemplates.

**The new fact: the IVR can disagree with both.** Six transfers had both an
SMS and a spoken figure. Five matched ($800K/$800,000, $464K/$463,559,
$560K/$560,000, $515K/$514,600, $420K/$419,500). One did not: Rhonda J.,
85205, 2026-08-28, where the text and the email both said $379,000 and the
robot said **$437,900**. So when they differ, the WRITTEN pair is corroborated
twice and the announcement is the lone outlier. Do not assume the text is the
stale one.

**How to apply:**
- `price_band` (the $1M owner-direct gate in the `route` step) is computed from
  the ROUNDED SMS figure. If HomeLight under-reports, a genuine $1M+ lead gets
  offered to the team instead of held for Amy. Closest observed: $976K and
  $910K, no miss yet.
- The live-transfer flow sets `briefFromSmsContaining: "New HomeLight"`, so the
  AI is handed the raw alert text with the rounded figure and NOTHING labelling
  it as HomeLight's record rather than our valuation. See
  [[project_ai_invents_callback_numbers_on_voicemail]] for why an unlabelled
  figure in a brief is dangerous, and `invented_amount` in
  `supabase/functions/_shared/call_integrity.ts` for the detector.
- Three different 85205 sellers (Kim Aug 5, Nancy Aug 24, Rhonda Aug 28) all
  came through at $379K. Only Rhonda's email was captured, so whether that is a
  zip-level default is UNPROVEN; do not repeat it as fact.

## homelight-text-then-link-and-lost-offer

Sep 13 2026, Sonia R., run `76248380`. The alert and URL arrived 35ms apart;
eval-before-persist missed both; the withdrawal started the run; ungated
`route_to_team` offered a lost lead as a press-1 race. Full write-up:
[[project_homelight_text_then_link_and_lost_offer]].

## homelight-claim-state-own-claim-as-rival

**`claim_state` had the same own-claim-as-rival bug `already_claimed` already
learned.** The field prompt said "Taken by another agent" and did not name
Amy's team. HomeLight's card is a single `Claimed By: <name>` row for our
claim and a rival's. Vince N. (85140, ~$428K, run `e09b3f18`, 2026-09-14):
`claim_text` completed, the portal showed Claimed By Amy Laidlaw, and
`claim_verify` wrote `claim_state=another agent has it`. `already_claimed`
correctly said `no` because that field already names the team (Kevin Duford,
run `85d1bd1f`, Aug 11).

**How to apply:** `CLAIM_STATE_FIELD` in `homelight-verified-claim.ts` now
says Claimed By Amy Laidlaw or her team (or our message sent) is
`claim message sent`; a different brokerage is `another agent has it`.
The post-click overlay is the same lesson: see
[[homelight-own-claim-overlay]]. `homelight-text-claim-details.ts` writes
that onto `claim_verify` and `claim_verify2`. Do not requeue Vince's run.

## homelight-text-claim-details-on-portal

**A text claim reveals phone, email, and street on the portal after Send
message.** The late ladder (`late2_read` / `late2_never_notify`) only
re-read email. Vince's three mailbox reads all returned `{found:false}`.
The `open` screenshot was the "This client prefers texting" modal, not the
card. `card` had been gated on roster `claimed_agent notEquals none`, so it
never ran. Amy then got `late2_never_notify`: "HomeLight never sent Vince's
contact info... claimed by none."

`fillOnlyEmpty` treats `"none"` as empty (`isEmptyVarValue` in the worker),
so a later portal read can overwrite `lead_phone=none`. An empty string is
NOT `none`: `"" equals "none"` fails, which is why the never-sent wrap
must use `lead_phone equals "none"`, not `notEquals "none"`.

**How to apply:** `homelight-text-claim-details.ts` inserts `late2_portal`
(browse_extract, `fillOnlyEmpty`, screenshot) before the never-sent alerts,
then wraps those alerts in `late2_phone_miss`: still `none` after the
portal read keeps the never-sent texts; otherwise `late2_portal_alert`
(`notify_owner`, no Reply 1). Applied Sep 14 2026 after merge of PR #1845
(`4ebadb7d`). Vince's resume `unclaimed_wait_3` was not a moved step. Do
not `--click` the live `hmlt.co` URL. Do not requeue that run.

See [[project-homelight-own-claim-read-as-rival]].

## homelight-nocall-contact-delay

**A call-mode HomeLight claim that records `no_call` does not contact the
seller, and HomeLight then nags Amy's iPhone at 30 minutes.** Sharon I.
(San Tan Valley, ~$391K, run `89268fa7`) and Brandi V. (Vaccaro, ~$300K,
run `62ecd626`), 2026-09-14. Both `claim_click` completed.
`claim_state` was "Call me again" / "We're calling you" (the verified-claim
success values). `wait_hl_call` (`awaitStartMinutes: 6`) recorded
`no_call`. `claimed_agent` stayed `none` because claim-then-offer skips
the press-1 offer on `no_call`. `lead_sms` was still gated on
`claimed_agent notEquals none`, so the seller intro did not send at the
first mailbox read. `late2_wait` then slept 60 minutes. Sharon's details
email arrived in that window and we texted at ~86 minutes. Brandi's
mailbox and `late2_portal` never produced a phone (`lead_phone=""`).
HomeLight's own pushes ("New HomeLight Referral", "It's been 30 minutes
since we've sent you this referral") kept firing. Amy claimed in the
HomeLight app by hand, which is when the contact card appeared in her
inbox, then called +1 415 985 1909 herself. A picture of that card sent
to the coworker cannot write AiFlow vars
([[project_owner_ask_reaches_the_flows]]).

`homelight-claim-then-offer` also retargeted `hl_portal_note` to
`claim_mode notEquals none`. Every finished no-call run then tried the
flaky list name click and died at the last nested step (Vince, Sharon,
both Brandi runs). The lead work was already done.

**How to apply:** `homelight-nocall-contact.ts`. Applied Sep 15 2026 after
merge of PR #1848 (`f36f1fe1`). Zero in-flight runs at apply time. Live
readback: trunk 28, call arm `brief_call -> wait_hl_call -> recall_gate ->
route -> no_call_msg`, `claim_again` clicks "Call me again" only,
`wait_hl_call2` overwrites `hl_call_outcome` (`awaitStartMinutes: 6`),
seller intro fires when `contact_status equals found`, `late2_wait` is 15
minutes, `late2_portal_sms` on `lead_phone contains +`, `hl_portal_note.when`
is `claimed_agent notEquals none`. Do not re-apply (idempotent no-op). Do
not requeue those runs. Do not `--click` a live `hmlt.co` URL.

See [[homelight-claim-click-silent-noop]], [[homelight-text-then-link-and-lost-offer]].

## homelight-claim-calls-cell

**HomeLight's call-mode Claim rings whichever phone is selected on the
claim page, often a teammate cell, not the AI DID.** Arletta L. (Mesa AZ,
~$360K, run `61550503`, 2026-09-15). `open` read `claim_mode=call`,
`already_claimed=no`. Screenshot: "We will call you at" a cell labeled as
the agent's, orange "Call me to claim referral". `claim_click` completed.
HomeLight then showed "already claimed by another agent" (the same modal
Amy saw in the iOS app when she tapped Claim after a doctor call). Email
~21:53Z said Claimed By Amy Laidlaw: our click registered. `wait_hl_call`
looks up HomeLight's FROM (`+14159851909`), not the DID. On this run the
415 inbound DID arrive: the AI answered, pressed 1, spoke ~10 minutes,
and the wait linked. Hangup did not resume it, so the sweep recorded
`no_call`. `card` re-extracted `already_claimed=yes` from that overlay, so
`lost_branch` skipped `save_contact` / `lead_sms` / `late2_portal_sms`.
`claim_again.continueWhenText: "HomeLight"` treated a miss on the
referrals list as already satisfied. The team still got the contact at
the unclaimed-email ladder (~22:07Z). Press-1 is the warm-transfer IVR
path; this SMS referral is `digital_call`.

The claim-page Edit control is a mobile/office picker, not a freeform
DID field. The AI number can be selected only if it is already saved as
Office on the HomeLight profile. This patch does not click Edit.

**How to apply:** `homelight-claim-calls-cell.ts`. `open` gains
`claim_callback_is_ai` (yes if the selected callback is the AI DID
602 805 3377 from `telnyx_sms_from_e164`, or if unsure). `callback_gate`
arms on `equals no` so an empty var still waits. Else keeps brief / wait /
recall / route / no_call_msg. Drop `already_claimed` from `card`.
`claim_again.continueWhenText` is `We're calling you`. Unclaimed notice skip
is first-match at nest 3: `claim_mode notEquals call` → `notify_unclaimed`;
`claim_callback_is_ai notEquals no` → `notify_unclaimed_ai`; else empty.
Trunk stays 28. Applied Sep 16 2026 after merge of PR #1855 (`064edea9`).
Zero in-flight runs at first apply. The first apply compared the callback to
415 985 1909 (HomeLight's FROM). Re-applied after merge of PR #1857
(`6c0f7bf1`) at 2026-09-16T01:10:41Z. Zero in-flight runs at retarget.
Live description names 602 805 3377, not 415. `wait_hl_call.fromE164`
stays `+14159851909`. Second dry-run: already applied, nothing to do. Do
not re-apply. Do not requeue Arletta's run. Do not `--click` a live
`hmlt.co` URL.

The wait DID attach on Arletta: session `v3:O7FV536k...` from 415, created
20:49:01Z, AI answered, linked `flow_run` to `61550503`, captured name /
Mesa / $360k, transcript 20:49:05Z-20:58:56Z inbound. Hangup used to skip
`wait_for_call` resume. Sweep at 21:35 wrote `no_answer` → `no_call`.
Hangup now resumes a parked wait as `answered`. A sweep timeout with a
linked session is `answered` too. `wait_hl_call.fromE164` stays 415
(HomeLight's caller ID).

See [[homelight-claim-click-silent-noop]], [[homelight-nocall-contact-delay]],
[[homelight-own-claim-overlay]].

## homelight-own-claim-overlay

**HomeLight's post-click "already claimed by another agent" dialog is OUR
claim.** Debra M. (Mesa AZ, ~$227K, run `aaeb08fb`, 2026-09-16). `open`
read `already_claimed=no`, `claim_mode=call`. `claim_click` completed.
HomeLight then showed that overlay (the same modal Amy sees in the iOS
app after she taps Claim). The click registered: wait attached, the inbound
answered, contact later landed, email would have said Claimed By Amy
Laidlaw. `claim_verify` still wrote `claim_state=another agent has it`
because the field treated the dialog as a rival. `card` then published
`screenshot: true` of the overlay, overwriting `open`'s claim page, and
`route.attachScreenshot` MMSed it onto the team offer and the "still
unclaimed" reminders. The group thought we lost the lead. We had it.

Vince N. already taught `claim_state` that Claimed By Amy Laidlaw is
ours. This dialog has no Claimed By row. Arletta L. already dropped
`already_claimed` from `card` so the overlay cannot skip seller intro.
The screenshot and the copy were the remaining hole.

**How to apply:** `homelight-own-claim-overlay.ts`. The already-claimed
dialog after our Claim click is `claim message sent`. A Claimed By row
naming a different brokerage is still `another agent has it`.
`claim_verify` only runs when `claim_mode notEquals none` so a true
rival (Sonia, we never clicked) is not relabeled as ours. `card` and
`claim_again` stop publishing `screenshot_path`. `route` and
`route_text` stop attaching that shot as MMS. The only screenshot that
should go to the team is the contact card, which `final_read` /
`late2_portal` still capture and `qt_email` attaches once details exist.
No trunk add. `SHIFT_UNSAFE_RESUME_IDS` is empty: Debra was parked on
`bp_wait`. Applied Sep 16 2026 after merge of PR #1862 (`8aaa4026`) at
2026-09-16T19:08:41Z. Live readback: `claim_state` names Claimed By and
the already-claimed dialog, `card.screenshot` gone, `route.attachScreenshot`
gone, `qt_email.attachScreenshot` still true. Second dry-run: already
applied. Do not re-apply. Do not requeue Debra's run. Do not `--click` a live
`hmlt.co` URL.

See [[homelight-claim-state-own-claim-as-rival]], [[homelight-claim-calls-cell]].

## homelight-claim-again-missing-control

**`claim_again` clicking "Call me again" dead-letters the run when HomeLight
does not show that button.** Natasha W. (San Tan Valley AZ, ~$547K, runs
`7ce0e9c3` and `06229aed`, 2026-09-21 ~15:36Z / 8:36 AM PT). `claim_mode=call`,
`already_claimed=no`, `wait_hl_call=no_call`. `claim_state` was "Other
brokerage: another agent has it" (the Debra M. overlay, often OUR claim).
`recall_gate` then required `click_text "Call me again"`. The button was
not on the page. `continueWhenText` is "We're calling you", which that
page also lacked, so both runs died terminal and seller intro never ran.
The `_ssgManifest.js` / `_buildManifest.js` 404s in the same log line are
usual HomeLight noise, identical on a healthy probe.

`continueWhenText: "HomeLight"` was too broad (referrals list looked
satisfied). Narrowing it to "We're calling you" then failed when that
success page was not showing. A missing button after CLICK_TEXT_APPEAR_MS
is gone, not late.

**How to apply:**
- Platform: `browse_action.continueWhenMissingControl`. After the appear
  wait, a "no matching control on the page" error skips the step and the
  run carries on. Page markers still win. Optional `missingControlSaveAs`
  writes "missing". Warn log `ai_flow_browse_action_missing_control` (the
  run is not dying, so not error-level). Not optional click_text: that
  would skip before waiting.
- Amy: `homelight-claim-again-missing.ts` opts `claim_again` in, skips
  `wait_hl_call2` when missing, notifies the team. Merge does not apply
  it. Do not requeue Natasha's runs. Do not `--click` a live `hmlt.co`
  URL.

See [[homelight-own-claim-overlay]], [[homelight-nocall-contact-delay]].

## homelight-unconfirmed-claim-button-still-there

**The model can call an unclicked claim button a finished claim.** Ron G.
(Mesa AZ, ~$625K, run `e7c5e9b3`, 2026-09-23). `claim_click` reported
success. Every later screenshot was the same page: orange button still
"Call me to claim referral", callback "We will call you at Amy's Cell
(602) 805-3377" (the AI DID). `claim_verify` answered "Call me again",
which is an example of a successful claim in the field prompt, not text
on that page. The retry only fires on `claim_state` containing
"NOT CONFIRMED", so it never ran. Gabby and Dave were told "HomeLight
claimed this referral but the seller was not on the call." The card
extract read the callback DID as `lead_phone`, the self-number scrub
threw it out, and Amy got "their phone number matched your own business
number." HomeLight's 90-minute email then said the referral was getting
cold. The run finished with no seller phone.

**How to apply:** `browse_extract.forceWhenText` overwrites the model
when the page still contains a phrase. `homelight-unconfirmed-claim.ts`
puts that on `claim_verify` and `claim_verify2` for "Call me to claim
referral", forcing `NOT CONFIRMED, claim by hand now`, which is what
makes the existing retry click run. `offer_gate`'s first arm then texts
the owner to tap the button and does not wait or say the lead was
claimed. `lead_phone` is told to answer none when the only number is the
"We will call you at" line. Merge does not apply it. Do not requeue
Ron's run. Do not `--click` a live `hmlt.co` URL.

See [[homelight-claim-click-silent-noop]], [[homelight-claim-again-missing-control]].

## homelight-reveal-ladder-before-agent-report-wait

**The seller-phone reveal checks have to start before `bp_wait`.**
`bp_wait` is a `wait_for_reply` on `claimed_agent_phone` for
`report_wait_minutes` (ETA + 60). A claimed lead who does not text sits
there for at least an hour. The old `late` ladder slept 10 minutes and
read the mailbox before that wait. Putting the four reveal rungs after
`bp_branch` (the first draft of `homelight-claim-reveal-ladder`) held
check 1 until the wait ended, so the team alert moved from about 10
minutes to over an hour.

Unclaimed leads are unaffected either way: `claimed_agent_phone` is
`none`, and the wait resolves immediately.

**How to apply:** the ladder sits after `unclaimed_notice` and before
`bp_wait_minutes`. Rung 1 waits 15 minutes on `claimed_agent_phone`
(`saveAs agent_report`) when that phone is a real number, and sleeps 15
when it is `none` or blank. Rungs 2 and 3 wait again only while
`agent_report` is still `no_reply`; a real report turns the next gap
into a sleep so a timeout cannot overwrite it. `cr_hold_report` then
sets `cr_report_held`, and `bp_wait.when` skips for the same reason. No
report yet: `bp_wait` still parks for ETA + 60 after the ladder. Rung 4
listens the same way. A sleep there drops a text, because `bp_wait` only
matches messages that arrive after it parks. The card read still skips
once `cr3_status` is found. Do not move the ladder back behind `bp_branch`.

## homelight-claim-failure-pages-the-owner

A claim step that does not succeed (run `51ffe613`, step `claim_click`, HTTP 404 on the HomeLight invitation plus "no matching control") dead-letters the run before the flow's own notify steps. The generic failure alert is opt-in and does not cover an SMS-triggered run, so nobody was told.

`sendClaimByHandAlert` in `supabase/functions/_shared/ai_flows/claim_failure_alert.ts` runs when a partner-lead claim step fails for good (a `browse_action` whose id is `claim*`, `claim-*`, or `accept`, or whose click target says claim or is exactly Accept). It also runs for any other terminal failure when the flow sets `options.alertOnRunFailure`. The first sentence then says the run failed. A plain reason can follow. A selector, a step name, or a stack is left out (`ownerFacingFailureDetail`). The lead info captured so far still follows, including the street when `lead_address` is set. The raw error stays on the system log payload. It marks nothing itself: the worker still `failRun`s. It writes `ai_flow_claim_by_hand` at error, a dashboard notification, and an SMS to the team-broadcast roster for the lead type plus the account owner, after `flowAlertRecipients`. A thrown (retried) failure alerts once, on the attempt that dead-letters. The generic opt-in page is skipped once the dashboard row lands or a text is accepted, so the owner is not paged twice. If neither lands, the generic page still fires. A missing Telnyx profile is not that case: the dashboard row is the page. `continueWhenText` / `skipWhenText` still skip and do not alert. A claim click with `continueWhenMissingControl` also does not fail the run: it writes `claim_state` to "NOT CONFIRMED, claim by hand now" when that var is empty or already says NOT CONFIRMED, and the unconfirmed arm offers the team the lead. Do not fail a step because a diagnostic 404 (manifest, analytics) showed up in the render log. Do not change the live Amy flow from this code path. The flow change is `homelight-email-primary.ts`, dry-run until someone passes `--apply`.

## homelight-email-is-the-contact-source

The portal Contact Details panel (Referrals, then the lead, then Contact Details) is the phone, email, and street, and only after the claim is confirmed. The notification email does not carry them: keep reading it, and do not block the team alert on it. An arrival text with the portal link goes out before that read. Brad Cole (Oct 24 2026, run 8f557364) was canceled against Heather (Oct 10) because email "none" and "Mesa, AZ" matched with no window. Placeholders and a city-only address are not identity. `referralId` is the primary key inside `dedupeLeadRunsByFields` and the 720-minute window. A list page with two referral ids is not an id: use the page URL, or body text only when it agrees on one id. A blank `lead_first_name` must not click the referrals row (`:has-text("")` matches every row). "Claimed By" on a multi-row list is another lead; "already claimed by <owner>" on the page we opened still counts. A call-mode claim is confirmed by an inbound call from +14159851909 that is linked to this run, or that arrived after this run's own claim click, or by "already claimed by <owner>". A call linked to another run does not count. An unlinked call before this run clicks Claim does not count: it can belong to a different lead. The skip applies only to a HomeLight claim step whose id is `claim`, `claim_click`, or `claim_again` (a stored integration label must say HomeLight). The click time is the renderer's `actionStartedAt` for the last click that landed, not the HTTP return, because the claim call arrives in between. An older container omits it. A completed claim click then uses the time the render was sent, which still includes login, until `aiflow-render` is redeployed. A claim step that does not finish every action is not stamped, so a wizard click that lands while the claim control misses does not count. Clever's Accept is not that step, and the session lookup does not run on every browse. After that call, re-read the page instead of clicking Claim again. `homelight-portal-contact.ts` is the flow patch. The Contact Details clicks need no new renderer action. The redeploy is for the click-time field.

`email_now` (cloned from `email_card`, ungated, `fillOnlyEmpty` true) runs immediately after `alert`. The arrival ping sits between `alert` and `email_now`. `unclaimed_email_read` moves to just after `card` and before `offer_gate`, with `fillOnlyEmpty` true. `mergeExtractedValue` in both browse and email extracts never replaces a real phone, email, or street with "none", and a street replaces a city/ZIP even when `fillOnlyEmpty` is on. A city/ZIP never replaces a street. Status "found" replaces "missing". Lookback stays 240 minutes. Do not shorten it: a late email would be missed. Do not add a delay before the offer.

`route_unconfirmed` inside `offer_unconfirmed` sends the team the phone, email, address, portal link, and Reply 1 instructions even when the claim is not confirmed. Claim clicks whose target is exactly "Call me to claim referral" also try `[data-test="submit-claim-referral"]` and "Claim referral". That CSS fallback is inert until `vps/aiflow-render` is redeployed for the tenant. An older renderer ignores `alternateTargets` and still clicks the visible label.

Dedupe identity is first name + price + city (`$250K` and `$250,000` are the same) for 720 minutes, even when the `hmlt.co` links differ (Gail D., four links). Failed and canceled runs do not block a retry. Test runs are excluded. The lookup fails open. `idempotentLeadMessages` stamps `sent_<slot>` only after a real send (pause, or ok and not skipped). Resuming the same step id still runs. Do not stamp before the send: a no-phone skip would then block the intro once the phone arrives. A found-status reveal (`u1_status` / `crN_status` / `contact_status` equals found, and the message names the seller phone) is skipped when `sent_team_phone` is already set. That stamp is written only when a team offer or an earlier reveal actually had a real phone, so a number that arrives later still sends. Do not put the reveal in the `team_offer` slot: the offer is stamped even when the phone is still none.

`reconcileNoPhoneClaim` runs on every `renderTemplate`. If the text says "no phone" and `lead_phone` or `invitee_phone` is a real number, that number replaces the claim. Do not tell the team there is no phone when any source extracted one (Anthony R., Oct 22).

The oneshot is idempotent and dry-run by default. Do not pass `--apply` from an agent session unless the operator asked. Trunk budget: the Oct 13 fixture is 28 steps; this patch adds exactly one (`email_now`). It composes with the reveal ladder, which removes three trunk steps and adds one branch.

## homelight-contact-details-retry

Ronald P H. (Queen Creek 85142, referral 15525971, run 9106ac0e, Oct 26 2026). The claim was confirmed and the arrival text went out. Step 37, the Contact Details row open, timed out at 10s while HomeLight 404ed `_buildManifest.js`. The owner text included the raw `click_selector` and was cut off. Amy then contacted him herself. Do not resume 9106ac0e. `resume-homelight-contact-run.ts` refuses that prefix.

The row click, on a new renderer, reloads once (8s, no networkidle), then opens `https://agent.homelight.com/referrals/page/1?referralId=<id>`. Hard navigation of the same URL runs only when the page has no reload. Stacking a 30s reload, a 30s same-URL goto, and a 30s referral goto blows the 120s render fetch and the ~100s tunnel. A 404 alone does not fail the step. Reload only after the referrals row click failed and the error is a timeout or `_buildManifest.js` 404. Later worker attempts also set the request URL to that referral URL and drop the list click, so an old container still navigates. `referralId` is an extra POST field. Do not add a `url` field on the browse action.

The 30 minute loop is `HOMELIGHT_CONTACT_RETRY_WINDOW_MS` in `homelight_contact_retry.ts`. Website and the flow's contact email are both tried. Backoff starts at 30s and doubles, capped at 8 minutes, and is clamped to the time left. Phone, email, and a street (not a city and ZIP) complete the contact. Whichever source lands first lets the flow's normal details texts go out. Nothing is texted to the owner or the team while retries are in progress, and nothing is texted when the window ends empty. That miss is `ai_flow_homelight_contact_exhausted` at error, for the admin System Errors card. `contact_details_missing=yes` skips `details_owner_*` and `details_team_*` so those steps cannot send a partial. A spend cap still fails the run, matched on the real sentence "the shared AI budget for this billing period is used up", not the warn log "spend cap reached". Every other miss defers the same step and does not burn `error_retry_count`.

Owner and team failure alerts, including `claimByHandMessage` and the opt-in AiFlow stopped text, must not contain step names, selectors, or stack frames. `ownerFacingFailureDetail` is the filter. A plain sentence such as "is not on the active roster" can stay.

The first-attempt reload needs `tsx debug/redeploy-aiflow-render.ts --business-id <uuid>` per HomeLight tenant. Not chat-worker, not voice-bridge. The worker loop ships with the edge function on the main deploy. Do not pass `--apply` on the resume script unless the operator asked.

## homelight-already-claimed-contact-card

Amy's manual path when the referral page says "<name> was already claimed by <agent> on your team" (Ronald Hatch, referral 15525971, Oct 26 2026): Go back to my dashboard, Referrals, the lead row, Contact Details, then Contact card. The sheet is "Copy Contact Info". Email and Phone copy to the clipboard. Contact card is the vCard (cell, email, street). Do not MMS that dialog. It is our claim, same family as the Debra M. overlay, not a rival.

The renderer already clicked navbar Referrals, the referrals row, and Contact Details, reloaded a timed-out row, then opened `?referralId=`. The worker already retries the website and the referral email for 30 minutes and alerts only when phone, email, and street are all present. `pageAlreadyClaimedByOwner` already treats "already claimed by <owner>" as our claim. None of that reads a vCard.

`readHomeLightContactCard` in `vps/aiflow-render/actions.mjs` runs on that contact browse. A later retry drops the row and the navbar and keeps only Contact Details (`contactBrowseRequest`). That reduced list is still the browse, and with no row selector the walk opens `?referralId=` after Referrals. The download listener stays open for the appear wait plus the click (`CONTACT_CARD_DOWNLOAD_MS`), because it starts before the click. On the "on your team" dialog it walks dashboard, the existing Referrals selector (the "Referrals" label only if that selector is missing), the same row, and Contact Details, then reads a `data:text/vcard` href or the download. If the page simply lacks phone, email, and street, it reads the card without the dashboard walk. The plain "Contact Details / Phone / Email / Address" block is appended to the page text the existing extractor reads. No new alert, no second retry, no clipboard. A city and ZIP, or "85142 AZ", is not a street. A 5-digit house number such as 22787 must not be stripped as a ZIP. Patrick Dobbs (run c8a55c1b, Oct 31 2026) had "12357 N Hohokam Rd, Florence, AZ 85132" and `isCoarsePostalAddress` still stripped every `\b\d{5}\b`, so the street looked like a city and ZIP, step 23 exhausted, and the details texts were skipped. The check treats a trailing 5-digit ZIP as coarse with or without a state, in either order ("85142 AZ" included), with a full state name, a comma before the ZIP, or a trailing USA. A house number in front of that still counts as a street. The voice-bridge header copy is lockstep. If `ai_flow_homelight_contact_exhausted` fires while the logged phone, email, and street are all real, that is `ai_flow_homelight_contact_check_wrong`: the completeness check disagreed with the log. Claim clicks are not this walk. "already claimed by another agent" is not the dashboard walk. Do not resume 9106ac0e. The new renderer is not live until `tsx debug/redeploy-aiflow-render.ts --business-id <uuid>`. Do not redeploy from the session that only opened the PR unless the operator asked.

## homelight-desktop-referral-modal

Amy's desktop web (Oct 26 2026, referral 15525971, Ronald P Hatch): `agent.homelight.com/dashboard`, the Referrals tab, the table row, then a modal at `/referrals/page/1?referralId=<id>`. That modal shows Email, Phone, and Property Address directly. There is no Contact Details button and no vCard sheet. Copy sits next to the email. Do not click Copy, Email, or Phone.

The contact step still clicks Contact Details. On this page that click fails, and `continueWhenMissingControl` used to skip extraction, so the visible phone, email, and street were discarded and the 30 minute loop waited for the mailbox. `contactFactsFromPage` reads those labels (same line or the next line; Alt phone and a city/ZIP do not count). It runs only when the Contact Details click itself failed. A successful click is unchanged. A failed row click is not this modal. The block is the same "Contact Details / Phone / Email / Address" text the extractor already reads (`via: page_text`).

The "Contact information for <name>" mail from platform-support@homelight.com, about five minutes after "New Referral from HomeLight", is not a separate parser. First-name match plus sender `homelight.com` already selects the newest message, and the Client Details table flattens to text. The 7.5 minute check is the first one after a five minute delay, inside the 30 minute window. Do not match on price: the email and the portal can disagree by a few dollars. Do not resume 9106ac0e. This read is renderer-only, so it is not live until `tsx debug/redeploy-aiflow-render.ts --business-id <uuid>`.

## homelight-file-the-lead-on-first-sight

Patrick Dobbs (run c8a55c1b, Oct 31 2026) had a name, phone, and email at 16:02. The contact row was created at 18:16 by a late `upsert_customer`. Amy's "F, Patrick Dobbs" and "F, Patrick" landed in that gap, and "1, Patrick Dobbs" after owner fallback was told she would get the next one. The lead was already hers.

`saveLeadOnFirstSight` in `lead_contact_sight.ts` files the business's contact as soon as the run has a real name plus a phone or email. It is business-scoped, dedupes on the phone key or lower(email), does not overwrite a `name_source=manual` name or an email that is already set, skips staff numbers, and does not text or start a flow. The contact id is `__lead_contact_id` on the run. A duplicate insert (23505) keeps the row that won.

"F" name matching includes runs finished in the last 24 hours, and a run with a phone is not skipped just because the number is known. If no contact row exists and the run saved a phone or email, the same helper files it and the follow-up tag is applied. Two Patricks still ask which one.

A "1" after `owner_fallback_at_ms`, from the owner number (or `owner_fallback_e164`), is `returned_to_sender`. The ack says the lead is already theirs and includes the saved contact details, or points at the dashboard. It does not say they will get the next one. Offer-reply jobs used to stamp `staff_kind=team` for every sender. An owner number is stamped owner.

`bp_wait` (step 116 on that run) is a `wait_for_reply` on `claimed_agent_phone`. Owner fallback sets that var to "none", which is not a phone, so the planner resolves `no_reply` immediately instead of parking a wait that can never resume. The bad-phone report is gated off `no_reply`, so a never-claimed run sends nothing. That finish in under a second is intended.

