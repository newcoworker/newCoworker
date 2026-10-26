# HomeLight referral flow (inside Amy's account)

Not a tenant: a lead source inside
[Amy Laidlaw Real Estate](amy-laidlaw-real-estate.md)
(`621a5b0d-c2ad-449f-9d74-9d50e7b27fa3`). It gets its own file because it is
the most intricate single lead path in the fleet, it changed five times in two
weeks, and every change starts by re-deriving how the pieces fit.

## What HomeLight actually does

HomeLight does not send a lead record. It **places a phone call** to a live
transfer line and reads the referral out loud, then asks the answerer to press
a key to accept it. Everything downstream follows from that:

- a human has to be on a call within seconds, or the referral goes to another
  agent,
- the referral details exist only as speech, so they have to be extracted from
  a live conversation,
- the accept is a DTMF keypress on a timer, not a click.

## The pieces

| Piece | What it is |
| --- | --- |
| HomeLight Live Transfer (voice flow, 3 steps) | The AI answers the HomeLight call itself rather than ringing a human first (`answerFirst`), and is briefed from the portal so it can speak to the referral knowledgeably (PR #927) |
| Accept-key press | When the recording asks for a keypress, the AI presses it (PRs #932, #936). This is the step that converts a referral into Amy's referral |
| Star-framed alerts | Live-transfer texts to the team are wrapped in a `*` block (`options.starAlerts`) so Amy can see at a glance that a live transfer is happening rather than reading a wall of text (PR #911) |
| Broadcast route_to_team | The offer goes to Amy and Dave simultaneously instead of round-robin, because a HomeLight referral does not wait (PR #790) |
| HomeLight Referral (sms flow, 24 steps) | Everything after the call: extraction, claim, follow-up |
| Late contact details | The seller's contact details often arrive after the call ends, so they are fetched and delivered to whoever claimed the referral (PRs #913, #932) |

## Sharp edges

- **Latency is the product here.** A change that adds a wait step or an extra
  model call before the accept keypress can lose the referral outright. Treat
  the accept path as a real-time path.
- **Extraction runs against speech, not a form.** Model-invented values are a
  live risk; phone fields are validated so a hallucinated `+` prefix becomes
  none rather than a bad number (PR #885). `fix-homelight-extraction.ts` exists
  because extraction drifted once already.
- **The details can arrive after the call ends.** Do not assume the call-end
  event is the end of the referral (`homelight-call-end-details.ts`,
  `homelight-late-contact-retry.ts`).
- **A step that dies takes the retry ladder with it.** The late-contact rungs
  are trunk steps AFTER the post-claim sends, so anything that hard-fails
  earlier in the run silently cancels roughly 2h15m of patient retrying. That
  is exactly what happened on Jul 31 2026 (run `abcada1d`): `lead_email` failed
  on an empty `{{vars.lead_email}}` at step 21 of 60, and rungs 1 and 2 plus the
  owner wrap-up never ran. PR #1051 made a templated empty recipient SKIP, and
  `tsx debug/flow-run-autopsy.ts <runId>` now prints what a failure skipped.
- **`wait_for_call` only attaches to a call already in progress.** Its
  `withinMinutes` is a lookup filter and `timeoutMinutes` is the ceiling on
  waiting for a LIVE call to end, so the flow's `timeoutMinutes: 45` was inert:
  with no session the step resolved `no_call` in zero seconds.
  `awaitStartMinutes` polls for a call to begin. Keep it small. Every step
  after it waits too, and latency is the product here. It is **6** since
  2026-08-14 (`homelight-claim-status-honesty.ts`), raised from the original 3
  because Kevin's real callback landed at 3.1 minutes and was missed by six
  seconds. Measured callbacks since Jul 1 2026: -0.8, -0.5, 3.1, 19.0 and 137
  minutes, with five referrals getting no call at all. Do not chase the tail:
  half of all referrals never get a callback, so every added minute is paid by
  those runs for nothing, and missing the call is recoverable on its own since
  the late-contact ladder re-reads HomeLight's email.
- **A call-mode Claim rings the phone HomeLight currently has selected, which
  is often a teammate cell, not the AI DID.** Arletta L. (Mesa AZ, ~$360K,
  run `61550503`, 2026-09-15): `open` read `claim_mode=call` /
  `already_claimed=no`. The page said it would call the selected profile
  number. `claim_click` completed. HomeLight then showed "already claimed by
  another agent" (the same modal Amy later saw in the iOS app). Email said
  Claimed By Amy Laidlaw, so the click registered. `wait_hl_call` looks up
  HomeLight's FROM (`+14159851909`), not the DID. The 415 inbound DID arrive
  on this run: session created 20:49:01Z, AI answered and pressed 1, spoke
  until 20:58:56Z, captured name/address/price, and `voice_link_call_run`
  linked the wait. Hangup did not resume `wait_for_call` (the webhook used
  to skip that on purpose). The 45-minute sweep wrote `no_answer`, which
  wait mapped to `no_call`. `card` also re-read `already_claimed=yes` from
  the overlay. Press-1 is the warm-transfer IVR path; this SMS referral is
  `digital_call`. The claim-page Edit control is a mobile/office picker, not
  a freeform DID field: the AI number can be selected only if it is already
  saved as Office on the HomeLight profile (602 805 3377, not 415). Do not
  click Claim or Decline on a live `hmlt.co` URL. Do not requeue that run.
  `homelight-claim-calls-cell.ts` extracts `claim_callback_is_ai` against the
  AI DID (from `telnyx_sms_from_e164`), waits only when that is not `no`,
  alerts the team to pick up the selected phone otherwise, keeps open's
  `already_claimed` (drops it from `card`), and retargets
  `claim_again.continueWhenText` from `HomeLight` to `We're calling you`.
  Hangup now resumes a parked wait as `answered`, and a sweep timeout with
  a linked session is `answered` not `no_call`.
- **The post-click "already claimed by another agent" overlay is OUR claim.**
  Debra M. (Mesa AZ, ~$227K, run `aaeb08fb`, 2026-09-16): `open` read
  `already_claimed=no`, `claim_mode=call`. `claim_click` completed. HomeLight
  then showed that overlay (the same modal Amy sees in the iOS app after
  she taps Claim). The click registered: wait attached, inbound answered,
  contact later landed. `claim_verify` still wrote
  `claim_state=another agent has it`. `card` screenshotted the overlay,
  overwriting `open`'s claim page, and `route.attachScreenshot` MMSed it
  onto the team offer and the unclaimed reminders. The group thought we lost
  the lead. We had it. Vince already taught `claim_state` that Claimed By
  Amy Laidlaw is ours; this dialog has no Claimed By row. `homelight-own-claim-overlay.ts`
  treats that dialog as `claim message sent`, skips `claim_verify` when
  `claim_mode` is `none` (a true rival we never clicked), stops `card` /
  `claim_again` from publishing `screenshot_path`, and stops `route` /
  `route_text` from attaching it. The only screenshot that should go to
  the team is the contact card (`final_read` / `late2_portal` /
  `qt_email`). Do not requeue Debra's run. Do not `--click` a live
  `hmlt.co` URL. Applied Sep 16 2026 after merge of PR #1862 (`8aaa4026`)
  at 2026-09-16T19:08:41Z. Live: `claim_state` names Claimed By and the
  already-claimed dialog, `card.screenshot` gone, `route.attachScreenshot`
  gone,   `qt_email.attachScreenshot` still true.
- **A missing "Call me again" must not dead-letter the run.** Natasha W.
  (San Tan Valley AZ, ~$547K, runs `7ce0e9c3` / `06229aed`, 2026-09-21):
  `wait_hl_call` recorded `no_call`. `claim_state` was Other brokerage.
  `recall_gate` clicked "Call me again". The button was not on the page
  (overlay / copy change; the `_ssgManifest.js` 404s are usual noise).
  `continueWhenText: "We're calling you"` did not match, so the step
  failed terminal and seller intro never ran. Platform:
  `browse_action.continueWhenMissingControl` (after CLICK_TEXT_APPEAR_MS,
  missing-control is a skip). Amy: `homelight-claim-again-missing.ts`
  opts `claim_again` in, writes `claim_again_click=missing`, skips
  `wait_hl_call2`, notifies the team. Do not requeue those runs. Do not
  `--click` a live `hmlt.co` URL. Merge does not apply it.
- **Requesting the claim callback is not the same as claiming, and the copy
  used to say it was.** On Amy C. (2026-08-14, run `5ac0ee1b`) the flow clicked
  "Call me to claim referral", waited its 3 minutes, recorded `no_call`, and
  then texted the teammate "HomeLight lead is yours" and emailed Amy
  "HomeLight referral claimed by Gabrielle Mota". The portal HTML saved that
  same minute still showed the unclicked claim button, and HomeLight's own
  90-minute nudge confirms it considered the referral unanswered. HomeLight
  called at 10:26, 137 minutes after the click.
  The copy now separates the two facts: routing DID assign the lead, so
  "assigned to you" is true, and the claim outcome is templated from
  `{{vars.hl_call_outcome_label}}`, the engine's own phrase ("no call came
  in", "spoke with them"), so it stays right for outcomes added later. The
  teammate SMS also carries the portal link now, which is what makes a
  `no_call` actionable: they can finish the claim by hand.
  This also retired the offer line "Our AI coworker answered HomeLight's call
  and is talking to them now", which was sent before any call existed and was
  always false on the text-claim path.
  Note `wait_for_call` publishes `<saveAs>_label` and `<saveAs>_reason` at run
  time exactly like `place_ai_call`; the authoring validator only registered
  them for the dialing step until PR #1371, so templating the phrase used to
  fail to save.
- **A dispatched claim click is not a registered claim.** On 2026-08-16 both
  morning referrals' `claim_click` steps resolved HomeLight's real
  `data-test="submit-claim-referral"` button and reported success
  (`actionsCompleted: 1`), and Telnyx carrier records show HomeLight never
  placed the claim callback for either. Amy's by-hand click at 09:40 produced
  it within seconds; the voice flow answered, pressed 1, and HomeLight said
  "Connecting you now", so the answering side works. A clean Playwright click
  on this Next.js portal can be swallowed client-side (handler not attached
  yet, or a silent request failure). `homelight-verified-claim.ts` therefore
  re-reads the page after the claim steps (`claim_verify`, a FRESH navigation:
  the claim-call state is server-side and survives reloads), retries the click
  once when the state reads NOT CONFIRMED (`claim_fix` branch, call-mode
  only), and templates the offer's claim line from the verified
  `claim_state` instead of asserting "Our AI coworker is claiming it with
  HomeLight now." on faith. When the state stays unconfirmed, the copy IS the
  rescue instruction ("NOT CONFIRMED, claim by hand now") directly above the
  portal link, which turns a silent loss into a one-minute human nudge. The
  retry carries `continueWhenText: "HomeLight"` (present on any portal page)
  so a retry failure records skipped and the run carries on to the offer,
  never dead-letters.
- **`email_extract` writes NO vars on a mailbox no-match, so an
  `equals "missing"` gate never fires.** The Aug 12 reveal ladders gated
  their retry rungs on `u1_status equals "missing"` (unclaimed) and
  `contact_status equals "missing"` (claimed), but those vars exist only when
  an email WAS found and read; when the mailbox has no matching message yet
  (`{found: false}`), the status is unset and the whole 15/60-minute retry
  chain skips silently. Both 2026-08-16 runs show it: step result
  `{"found":false}`, no `u1_status`, every later rung `when_unmet`. The same
  one-shot re-gates those rungs on `notEquals "found"` (an unset status now
  means "keep trying"; "found" still stops the ladder) and widens all six
  HomeLight reads to `lookbackMinutes: 240`, because the unclaimed read runs
  ~75+ minutes after arrival, behind the offer ladder, so a 60-minute window
  could not reach the referral email at all. The matchers stay
  FIRST-NAME-ONLY on purpose: bodyContains terms are AND-ed, and the tempting
  `{{vars.price_digits}}` term comes from the SMS alert's ROUNDED price
  ($420K gives 420) while the details email carries the exact figure
  ($419,500), so it would exclude the very email being sought (Bugbot caught
  this on PR #1400; the model has also produced full runs like 507258, which
  never match a comma-formatted $507,258).
- **HomeLight alerts arrive in two wordings, from two different sender lines**,
  and the flow has to match both. They open with either
  `New HomeLight Referral: <name> - $250K seller in ...` or
  `New HomeLight Warm Transfer Opportunity: <name> - ...`.
  The trigger matched only the first for weeks, so every warm-transfer
  opportunity was silently ignored, and each was withdrawn seconds later by
  "Sorry, this referral is no longer available for a live transfer" (PR #986).
  Neither alert carries the link: it arrives as its OWN message in the same
  second, which is what `has_url` plus `correlationWindowMinutes` is for. Match
  on `New HomeLight (Referral|Warm Transfer)` and not on a bare
  "HomeLight referral", which also appears in HomeLight's post-call feedback
  text alongside a URL.
- **The warm-transfer window can be shorter than the worker tick.** Withdrawals
  landed 46s, 1m34s and 1m54s after the alert, and once after 3s, while the
  worker claims a run about once a minute. `options.startImmediately` (PR #990,
  `homelight-start-immediately.ts`) makes the inbound webhook kick the worker on
  enqueue so the claim starts within seconds. That removes the QUEUE delay, not
  the work: the claim still needs a credentialed page load, so a single-digit
  window can still close first.
- **The alert and the URL are two SMS, and eval-before-persist missed both.**
  On 2026-09-13 Sonia R. (run `76248380`, Queen Creek AZ, $448,159) HomeLight
  sent the warm-transfer alert at 17:58:29.748 UTC, the `hmlt.co` URL 35ms
  later, then "this referral is no longer available" at 17:58:45. The trigger
  is `has_url` AND `New HomeLight (Referral|Warm Transfer)`. Each webhook used
  to evaluate that AND against jobs already in the table, then insert. The
  first two deliveries each saw only themselves. Neither matched. The
  withdrawal correlated against both prior jobs and started the run, so
  `trigger.event_id` was the withdrawal. The webhook now inserts
  `sms_inbound_jobs` FIRST (and skips appending the current body when that
  row is already in the window). Pending jobs start with `suppress_reply`
  true so the coworker cannot reply while eval is still running. The
  enqueue skip keys the NEWEST URL in the window (`lastUrlInText`), not
  the oldest, and a unique partial index on the live trigger URL closes the
  35ms sibling race. Do not set `allowReentry=false`: HomeLight sends
  many leads from one sender while earlier runs are still parked.
- **Never offer a referral the portal already lost.** Sonia's `open` read
  `claim_mode=none` / `claim_state=another agent has it`. `route_to_team` had
  no when-guard, so the team still got a press-1 race whose copy said both
  "Claim status: another agent has it" and "First to reply 1 gets it."
  Amy replied 1. That was our roster claim, not HomeLight's. Wait sat behind
  `claimed_agent notEquals none`, so we waited for a call that was never going
  to come. `homelight-claim-then-offer.ts` nests the offer behind `offer_gate`:
  text-mode offers after the claim message; call-mode briefs, waits, then
  offers only when `hl_call_outcome notEquals no_call`; lost is a
  `notify_lead_owner` alert (`unownedFallback: "team"`), not an offer. Empty
  `hl_call_outcome` PASSES `notEquals "no_call"`, which is why the wait must
  live inside the call arm rather than be skipped on the trunk. Do not
  requeue Sonia's run. Do not click Claim/Decline on the live portal from a
  probe: `hmlt.co` self-authenticates.
- **HomeLight has TWO claim mechanics, and the newer one has no call.** A
  text-preferred referral opens with a "This client prefers texting" modal and
  says outright "You don't need to call and enter a PIN to accept these types of
  referrals". That page has no call-to-claim button at all: the only actions are
  "Send message" and "Decline referral", and HomeLight's own markup names the
  first one `data-test="submit-claim-referral"`, so sending the message IS the
  claim. HomeLight pre-fills that message in Amy's name, so the flow sends it
  rather than composing one. The flow picks a path with the `claim_mode`
  extraction field (call, text, or none, defaulting to call when the page is
  ambiguous). Applied by `homelight-text-referral-claim.ts`. Before it, the
  first such referral (Aug 5 2026, run `0e9b52d2`) died at `claim_click` with
  "no matching control on the page" and took 57 steps with it, so a Mesa seller
  never reached the team.
  Two follow-on rules: match the claim button on its `data-test`, never its
  visible text, since the text is exactly what changed; and never use its
  `sc-*` classes, which are styled-components build hashes. (The offer line
  that was wrong on this path is gone; see the claim-status edge above.)
- **A text claim reveals the contact card on the portal.** After Send
  message, HomeLight shows phone, email, and street on the referral page
  (Claimed By this team). The late ladder only re-read the mailbox, and
  `claim_state` still treated "Claimed By Amy Laidlaw" as a rival because
  that field said "Taken by another agent" and did not name the team
  (`already_claimed` already did, Kevin Duford, Aug 11). Vince N. (85140,
  ~$428K, run `e09b3f18`, 2026-09-14): `claim_text` completed, three mailbox
  reads returned `{found:false}`, `late2_never_notify` said the contact never
  arrived. `homelight-text-claim-details.ts` teaches `claim_state` the team
  name, re-reads the portal before the never-sent alerts, and only fires
  those alerts when `lead_phone` is still `none`. Do not requeue that run.
  Do not click Claim/Decline on the live portal from a probe.
- **`route` runs BEFORE anything is known about the lead, which twice bound
  ownership to HomeLight's own alert line.** `route_to_team` is step 5; the
  extraction that produces `lead_phone` is step 6. Contact-ownership routing
  used to ask the run's variable bag "is there a `lead_phone` key yet?", and
  at step 5 the honest answer is no, which is indistinguishable from a
  customer-texts-in flow where the sender genuinely IS the lead. So the
  sender fallback fired and ownership bound to `+1 415-915-7879`
  ("HomeLight Referral"), whose row an earlier claim had already stamped
  with an owner. Every referral from Aug 11 to Aug 14 2026 was
  owner-assigned to one teammate with no team race, 17 leads in all, and it
  surfaced only because someone asked what had happened to one of them
  (Amy C., run `5ac0ee1b`). The 2026-08-10 Danfar fix had closed the
  narrower version of the same hole (extracted-but-EMPTY) but kept asking
  the variable bag, so this ordering walked straight around it.
  The rule now reads the flow DEFINITION (`flowDealsInLeadPhone`), which is
  settled before step 0 and cannot drift with execution order. Two habits
  follow: never assume a var-existence check is safe at a step that runs
  before the var is declared, and run
  `tsx debug/audit-relay-contact-owners.ts` after touching ownership code.
- **After the accept keypress, the bridged leg can be a MACHINE.** HomeLight
  connects the accepted call onward to the client's own phone, and on Aug 16
  2026 (Thomas L., 16:40Z) that phone was off: a carrier voice said
  "592030 is not available.", the AI asked it whether it was trying to give a
  phone number, and the client's mailbox recorded four minutes of one-sided
  intake before its time-limit menu ended the call. The inbound intake
  persona now names the carrier signatures verbatim ("is not available",
  "please record your message", "at the tone") and leaves ONE scripted,
  detail-free message, then hangs up (`INBOUND_VOICEMAIL_RECOGNITION_LINE` /
  `inboundVoicemailMessageLine`, `vps/voice-bridge/src/intake.ts`; pinned by
  `tests/voice-bridge-intake.test.ts`). Outbound calls are deliberately
  untouched: their authored `voicemailTemplate` policy already decides what,
  if anything, gets left. Also note HomeLight treats a voicemail pickup as
  NOT connected: Thomas's portal contact stayed "withheld" at 10:42, so a
  claim whose client leg reached voicemail releases nothing.
- **The credential label is `HomeLight`, one word, and the lookup forgives case
  but NOT the space.** `getCustomIntegrationByLabel` matches with `ilike` on the
  trimmed label, so `homelight` is fine and `Home Light` is a different string.
  On Aug 17 2026 the `custom_integrations` row was renamed `Home Light` ->
  `HomeLight` while all ten live browse steps still asked for the old spelling:
  every one resolved to `integration_not_found`, which the render service
  reports as `auth_config_error`, which the worker classifies as PERMANENT. The
  next referral would have died at step 2 (`open`) with no claim, no team
  routing and no lead, and HomeLight reassigns an unanswered referral within
  minutes. Caught before any run fired; closed by
  `amy-homelight-integration-label.ts`, which repoints every step (branch arms
  included: `claim_verify`, `claim_retry` and `claim_verify2` are nested, so a
  trunk-only sweep looks successful and leaves the flow broken). Its pre-flight
  refuses to run unless the target label exists, is active and holds a secret.
  `seed-homelight-lead-aiflow.ts` was defaulted to the same spelling in the same
  PR, since otherwise a re-seed recreates the outage.
- **A `login_failed` from the render service now says why.** It carries
  `finalUrl`, a page-text excerpt, a screenshot and which submit selector was
  found (and whether it was enabled), and the worker copies that detail into the
  run's error. Before Aug 17 2026 it returned a bare code, which is what made
  the Clever login failure that day take a day of reading portal markup by hand.
- **`prompt_ended` does NOT mean Apple call screening.** Flow-placed dials run
  `premium_ios_call_screening_detection`, whose documented sequence fires
  `detection.ended` with `machine` FIRST and only then listens for the
  screening prompt, so the machine verdict is provisional and its ACTIONS wait
  for the resolving greeting event. The trap is what that resolving event
  carries: Telnyx reports `prompt_ended` whenever the prompt following a
  machine verdict ends without a beep, and an ordinary voicemail greeting does
  exactly that. Reading it as "a live person is screening" cancelled a CORRECT
  machine verdict on Jennifer Kline's call (2026-08-17 16:08Z): nothing hung
  up, the assistant pitched into her voicemail for two minutes, and the flow
  recorded "spoke with them". The only proof a person is deciding is an actual
  `call_screening.detected` event; `classifyGreetingEvent`
  (`_shared/voice_amd.ts`) now owns that rule and is where to change it.
- **The notification email is not the contact source.** It has no seller
  phone, no email, and no street. Keep reading it, and do not block the team
  alert on it. The phone, email, and street come from the portal Contact
  Details panel after the claim is confirmed: Referrals, then the lead, then
  Contact Details. The team and the owner still get the portal link the moment
  the alert arrives, before that read. Brad Cole (Oct 24 2026, run
  `8f557364-fc9d-47cf-8daa-1c7a7b4603b6`) was canceled at 9:40 AM MST as
  `duplicate_lead` against Heather (Oct 10, run `ffa8dd0a`) because email
  "none" and address "Mesa, AZ" matched with no window, so the configured
  first name, price, city, and 720-minute window never ran. Placeholders and
  a city-only address are not identity. A HomeLight `referralId` is the
  primary key inside that window. A page that contains two referral ids is a
  list, not this lead: the id is taken from the page URL, or from body text
  only when every source agrees on one id. A blank first name does not open
  the referrals list, because `:has-text("")` matches every row. "Claimed By"
  on a multi-row list is another lead. A call-mode claim is confirmed when
  HomeLight's claim call (`+14159851909`) is linked to this run, or arrived
  after this run's own claim click, or when the page says the referral is
  already claimed by the owner. A call linked to another run does not count,
  and an unlinked call before this run clicks Claim does not count. The skip
  applies only to a HomeLight claim step (`claim`, `claim_click`,
  `claim_again`), not to Clever's Accept. The click time is when the
  renderer dispatched the last click in that step (`actionStartedAt`), not
  when the HTTP response returned: the claim call lands in between. An
  older container omits that field. A step that stops early is not stamped,
  so a wizard click that lands while the claim control misses does not
  count. A completed claim click then uses the time the render was sent,
  which still includes login. Redeploy
  `aiflow-render` so the anchor is the real click. After that call the
  flow re-reads Contact Details instead of clicking Claim again.
  `homelight-portal-contact.ts` patches existing flows. Dry-run, then
  `--all --apply` after merge. It does not send messages and it does not
  requeue runs. The Contact Details clicks are `click_selector` and
  `click_text`, which the renderer already performs. The redeploy is for
  the click-time field. Do not requeue Brad's run.
- **The notification email was briefly treated as the contact source.**
  Sixteen runs from Sep 24 through Oct 22 2026 never confirmed the portal
  claim (`claim_state` stayed NOT CONFIRMED). `contact_release` stayed
  withheld, so the phone and email only existed in HomeLight's notification
  email, and `lead_address` was only a city and ZIP while that email had the
  street. Sharon B. (Oct 14), Rhonda G. (Oct 13), and Dan M. (Oct 22) reached
  the owner only; the team never got the offer, and the seller still got the
  intro. Anthony R. (Oct 22) had a phone in the email and the team text still
  said there was no phone after four checks. Run `51ffe613` (Oct 21) died on
  `click_text "Call me to claim referral"` with no matching control, and
  nobody was told. Gail D. (Sep 24) arrived as four different `hmlt.co` links
  and produced duplicate intros. Dan R. (Oct 7) got the team "revealed" text
  twice. Team notices landed 7 to 100 minutes late because the mailbox read
  sat after the offer. `homelight-email-primary.ts` +
  `homelight-email-primary-definition.ts` (Oct 24 2026) read the email right
  after the alert (`email_now`), read it again just after the contact card
  and before the team offer, and still offer the team the phone, email,
  address, and claim link when the claim is not confirmed. A mailbox
  failure on those two reads is recorded and the run continues, so the
  offer still goes out. The claim click
  also tries `[data-test="submit-claim-referral"]` and "Claim referral", and
  continues when the button is missing. The same first name, price, and city
  within 12 hours collapse to one run. Team and lead texts send once per
  referral. Any failed run pages the owner with the lead info captured so
  far. A later "contact just arrived" team text is skipped when that offer
  already included a real phone (the offer and the reveal are different
  slots, so the phone stamp is what collapses them). A phone that shows up
  only on a later read still sends. The known false claims ("no phone after
  four checks", and the same claim about the notification email or the
  portal) are rewritten in the template once any source extracted a phone.
  A bare "no phone", "no phone number", or a note that arrived inside a
  variable is left alone. Merge does not apply it. Dry-run:
  `npx tsx scripts/oneshot/homelight-email-primary.ts`. Apply after merge
  with `--apply`. The CSS fallback is ignored until
  `tsx debug/redeploy-aiflow-render.ts --business-id 621a5b0d-c2ad-449f-9d74-9d50e7b27fa3`.
  An older renderer still clicks the visible label. Do not requeue `51ffe613`.
- **This flow is live on a real account earning real commissions.** Changes go
  out as ledger-recorded one-shots (`homelight-*` in `scripts/oneshot/`),
  dry-run first, and Amy is told what changed.

## One-shots

Seeds: `seed-homelight-lead-aiflow.ts`,
`seed-homelight-ai-call-voice-flow.ts`, `seed-homelight-voice-handoff.ts`.

Patches: `homelight-accept-on-prompt.ts`, `homelight-accept-fallback-20.ts`,
`homelight-await-call-start.ts` (superseded by
`homelight-claim-status-honesty.ts`), `homelight-claim-status-honesty.ts`,
`homelight-call-end-details.ts`,
`homelight-late-contact-retry.ts`, `homelight-broadcast-offer.ts`,
`homelight-ai-call-referral-patch.ts`, `homelight-warm-transfer-trigger.ts`,
`homelight-start-immediately.ts`, `set-homelight-star-alerts.ts`,
`fix-homelight-extraction.ts`, `homelight-text-referral-claim.ts`,
`homelight-verified-claim.ts` (claim verify/retry, honest claim-status copy,
reveal-ladder regate, wider mailbox reads; `--revert --apply` restores the
stored previous definition),
`amy-homelight-integration-label.ts` (Aug 17 2026: the credential rename, see
Sharp edges) over the pure builder
`amy-homelight-integration-label-definition.ts`,
`amy-homelight-portal-note.ts` +
`amy-homelight-portal-note-definition.ts` (Aug 19 2026: posts the
`actions_taken` note on the agent dashboard drawer),
`amy-homelight-portal-note-nav.ts` (Sep 12 2026: run `39f53cb7` failed
that last-step note on `click_text "Referrals"` after the lead work was
already done; the saved HTML still had
`<a href="/referrals">Referrals</a>`. Switches the first action to
`click_selector nav[data-test="navbar"] a[href="/referrals"]`. The matching
`CLICK_TEXT_APPEAR_MS` 5s to 15s bump in `vps/aiflow-render` needs
`tsx debug/redeploy-aiflow-render.ts --business-id 621a5b0d-c2ad-449f-9d74-9d50e7b27fa3`
after merge. Do not requeue that run:
it would redo outreach),
`amy-homelight-portal-note-row.ts` (Sep 15 2026: Vince Nguyen run
`e09b3f18`, Brandi V. `62ecd626` / `d9c840e3`, Sharon I. `89268fa7`
failed terminal at `hl_portal_note`. Exact `click_text "{{vars.lead_name}}"`
misses the list's abbreviated names; exact `a[href="/referrals"]` is
aborted by Next.js in favor of `/referrals/page/[page]`. Row click is
`referralsList-row` + first-name `:has-text`; nav matches `/referrals` or
`/referrals/page/`. Inner arm gates on `lead_first_name`. Structure
untouched. Do not requeue those runs),
`resume-telnyx-10015-runs.ts` (Sep 15 2026 Telnyx 10015: does NOT requeue
HomeLight Referral runs; those are a different incident),
`homelight-claim-then-offer.ts` +
`homelight-claim-then-offer-definition.ts` (Sep 13 2026: Sonia R., run `76248380`.
HomeLight's alert and URL arrived 35ms apart; the webhook used to evaluate
triggers before inserting `sms_inbound_jobs`, so neither SMS matched and
the withdrawal started the run. The portal was already lost
(`claim_mode=none`) and ungated `route_to_team` still offered a press-1 race.
Engine: persist inbound before eval (`suppress_reply` starts true), skip a
second run of the newest `trigger.url`, unique index on the live URL.
Flow: `offer_gate` claims first, offers only after a text claim or a
connected claim call, and lost / no-call paths are alerts, not offers.
Applied Sep 14 2026 after main Vercel Deploy of PR #1842 (`207d2c46`).
Waited for in-flight run `e09b3f18` to leave `route` (it had reached
`late_wait`). Live readback: trunk 28, `lost_alert` is
`notify_lead_owner` with `unownedFallback: "team"`, no "Reply 1" on the
lost path. Do not requeue Sonia's run),
`homelight-text-claim-details.ts` +
`homelight-text-claim-details-definition.ts` (Sep 14 2026: Vince N., run
`e09b3f18`. Text claim completed. The portal card showed Claimed By Amy
Laidlaw and the contact details. `claim_state` still said another agent
has it. Three mailbox reads returned `{found:false}`. `late2_never_notify`
said the contact never arrived. Teaches `claim_state` that Claimed By this
team is `claim message sent`, inserts `late2_portal` before the never-sent
alerts, and only fires those alerts when `lead_phone` is still `none`.
Unique ids kept. Refuses in-flight runs parked on a moved step. Do not
requeue Vince's run. Applied Sep 14 2026 after merge of PR #1845
(`4ebadb7d`). Vince was still in flight (`queued`, resume
`unclaimed_wait_3`, not a moved step). Live readback: trunk 28, `late2_portal`
present with `fillOnlyEmpty`, `late2_phone_miss` gates never-sent on
`lead_phone equals none`, `claim_state` names Amy Laidlaw or her team),
`homelight-nocall-contact.ts` +
`homelight-nocall-contact-definition.ts` (Sep 15 2026: Sharon I. run
`89268fa7` and Brandi V. run `62ecd626`. Call-mode claims showed
"Call me again" / "We're calling you", then `no_call`. Nobody pressed 1.
HomeLight's own iPhone nags ("It's been 30 minutes") kept firing because
we had not completed their contact loop. `lead_sms` waited for a roster
claim; `late2_wait` slept 60 minutes. Sharon was texted when the details
email finally arrived (~86 min); Brandi never got a phone. After
`no_call` the flow now pauses 1 minute, clicks "Call me again" (the
button HomeLight shows after a verified call claim, not the original
"Call me to claim referral"), and waits a second time. Seller intro
fires when `contact_status equals found`, not
when a teammate presses 1. `late2_wait` is 15 minutes. A portal card with
a phone after a mailbox miss now texts the seller. `hl_portal_note.when`
is restored to `claimed_agent notEquals none` so the last-step name click
does not fail the four no-call runs. Do not requeue those runs. Do not
`--click` a live `hmlt.co` URL. A screenshot sent to the coworker does not
write AiFlow vars. Applied Sep 15 2026 after merge of PR #1848
(`f36f1fe1`). Zero in-flight runs at apply time. Live readback: trunk 28,
call arm `brief_call -> wait_hl_call -> recall_gate -> route -> no_call_msg`,
`recall_go` is `recall_pause` (1 min) then `claim_again` (`click_text
"Call me again"`, `continueWhenText: "HomeLight"`) then `wait_hl_call2`
(`saveAs: hl_call_outcome`, `awaitStartMinutes: 6`), seller intro gated on
`contact_status equals found`, `late2_wait` 15 minutes, `late2_portal_sms`
on `lead_phone contains +`, `late2_portal_email` on `lead_email contains @`,
`hl_portal_note.when` is `claimed_agent notEquals none`),
`homelight-claim-calls-cell.ts` +
`homelight-claim-calls-cell-definition.ts` (Sep 15 2026: Arletta L., Mesa AZ,
~$360K, run `61550503`. Call-mode Claim clicked. HomeLight rang the selected
profile phone, a teammate cell, not the AI DID 602 805 3377. The post-click
modal said another agent had it; email later said Claimed By Amy Laidlaw.
`card` overwrote `already_claimed` and skipped seller intro. `claim_again`
treated a referrals-list miss as success because `continueWhenText` was
`HomeLight`. The first apply compared the selected callback to 415 985 1909
(HomeLight's FROM, which `wait_hl_call.fromE164` uses), so call-mode almost
always took `cell_ring_alert`. Now: `claim_callback_is_ai` on `open` is the
AI DID from `telnyx_sms_from_e164`, `callback_gate` waits only when that is
not `no`, `cell_ring_alert` when it is, `already_claimed` stays the
pre-click read, `claim_again` looks for `We're calling you`. The unclaimed
notice skip is first-match under `unclaimed_not_nocall` (nest max 3): text
keeps `notify_unclaimed`, call-mode on the AI DID keeps `notify_unclaimed_ai`,
else (call-mode cell) is empty. Do not requeue
that run. Do not `--click` a live `hmlt.co` URL. Applied Sep 16 2026 after
merge of PR #1855 (`064edea9`). Zero in-flight runs at first apply. DID
retarget re-applied after merge of PR #1857 (`6c0f7bf1`) at
2026-09-16T01:10:41Z. Zero in-flight runs at retarget. Live readback:
trunk 28, flow enabled, `claim_callback_is_ai` names 602 805 3377 not
415, `wait_hl_call.fromE164` stays `+14159851909`, `callback_gate` else is
brief_call / wait_hl_call / recall_gate / route / no_call_msg. Second
dry-run after retarget: already applied, nothing to do),
`homelight-own-claim-overlay.ts` +
`homelight-own-claim-overlay-definition.ts` (Sep 16 2026: Debra M., Mesa AZ,
~$227K, run `aaeb08fb`. Call-mode Claim clicked. HomeLight showed
"already claimed by another agent". That was OUR claim. `card`
screenshotted the overlay; `route.attachScreenshot` MMSed it onto the
team offer as Claim: another agent has it. The already-claimed dialog
after our click is now `claim message sent`. `claim_verify` only runs
when `claim_mode notEquals none`. `card` / `claim_again` stop publishing
`screenshot_path`. `route` / `route_text` stop attaching. Contact-card
screenshot stays on `final_read` / `late2_portal` / `qt_email`. No
trunk add. `SHIFT_UNSAFE_RESUME_IDS` is empty (Debra parked on
`bp_wait`). Do not requeue that run. Do not `--click` a live `hmlt.co`
URL. Applied Sep 16 2026 after merge of PR #1862 (`8aaa4026`) at
2026-09-16T19:08:41Z. Debra still in flight on `bp_wait` (not a moved
step). Live readback: trunk 28, flow enabled, `claim_state` names
Claimed By Amy Laidlaw and the already-claimed dialog, `claim_verify.when`
is `claim_mode notEquals none`, `card.screenshot` gone,
`route.attachScreenshot` gone, `qt_email.attachScreenshot` still true.
Second dry-run: already applied, nothing to do. Do not re-apply),
`homelight-claim-again-missing.ts` +
`homelight-claim-again-missing-definition.ts` (Sep 21 2026: Natasha W.,
San Tan Valley AZ, ~$547K, runs `7ce0e9c3` / `06229aed`. Call-mode,
`no_call`, claim_state Other brokerage. `claim_again` died on
`click_text "Call me again": no matching control`. The calling-you
`continueWhenText` did not match. Platform `continueWhenMissingControl`
plus this one-shot: opt the step in, write `claim_again_click=missing`,
skip `wait_hl_call2`, notify the team. Unique ids kept.
`SHIFT_UNSAFE_RESUME_IDS` is empty. Do not requeue those runs. Do not
`--click` a live `hmlt.co` URL. Merge does not apply it. Pinned by
`tests/oneshot-homelight-claim-again-missing.test.ts`),
`patch-homelight-team-copy-labels.ts` (Aug 27 2026, fleet
fallback-composition audit: the portal extraction misses so often that
lead_phone held its 'none' fallback on 19 of the 25 most recent runs, and the
team copy composed the fields as a bare run-on. That FIRED: six emails to
amy@amylaidlaw.com between Jul 31 and Aug 14 read "Lead: none ()  Address:
Mesa", one with subject "none QT HL CC DAVE". Team copy and the two
voice_brief notes now label each fact, "Name/Phone/Email:", so a miss reads
"Phone: none". The QT subject itself is deliberately untouched: its tokens
are Amy's filing convention and likely feed inbox rules. Template-only, so
parked runs are safe; pinned by
`tests/oneshot-fallback-copy-patches.test.ts`),
`homelight-email-primary.ts` +
`homelight-email-primary-definition.ts` (Oct 24 2026: the notification
email was treated as the phone, email, and street. Superseded the same day
by the portal Contact Details read. See Sharp edges. Pinned by
`tests/oneshot-homelight-email-primary.test.ts`),
`homelight-portal-contact.ts` +
`homelight-portal-contact-definition.ts` (Oct 24 2026: Brad Cole, run
`8f557364`. Arrival portal-link text, then Referrals, the lead, Contact
Details, then the team and owner details text. The notification email stays
and does not block. Dry-run by default. `--all --apply` after merge. No
aiflow-render redeploy. Do not requeue that run. Pinned by
`tests/oneshot-homelight-portal-contact.test.ts`).
`resume-homelight-contact-run.ts` (Oct 26 2026: Ronald P H., Queen Creek
85142, referral 15525971, run `9106ac0e`). The Contact Details row click
timed out while HomeLight was 404ing `_buildManifest.js`. The engine
reloads once on a short timeout, then opens `?referralId=`, and retries the website and the
referral email for 30 minutes (`HOMELIGHT_CONTACT_RETRY_WINDOW_MS`). The
normal team alert goes out only when phone, email, and street are all
present. An empty window is a system error only. No owner or team text
while retries are running, and none when the window ends empty. When that
same browse shows "was already claimed by <name> on your team", or the page
still has no phone, email, and street, the renderer walks back through
Referrals and reads the contact card or vCard into the page text. A retry
that already dropped the row click and kept only Contact Details still
reads that card, opening `?referralId=` when it has no row selector. It does
not click Email or Phone (those copy to the clipboard) and it does not send
its own alert. When that Contact Details click fails and the open referral
modal already shows labeled Phone, Email, and Property Address (desktop
web: the Referrals row opens `?referralId=` with those fields and no
Contact Details button), those fields are written into the same block and
the step succeeds. A Contact Details click that already succeeded is left
unchanged, and a failed row click is not treated as that modal. The
existing extractor and the 30 minute retry stay in charge.
This
script queues the same failed run at that step. It refuses `9106ac0e`
because Amy already contacted him. Do not use
`requeue-failed-flow-run.ts` for a contact-details miss: that starts over
at step 0. Dry-run by default. Do not pass `--apply` from an agent
session unless the operator asked. The first-attempt reload needs
`tsx debug/redeploy-aiflow-render.ts --business-id <uuid>` after merge.
The worker retry ships with the edge function.

All are idempotent and dry-run by default. Read the one you are about to
re-run: several supersede each other.

## History

PRs #790, #911, #913, #920, #927, #932, #936, #986, #990, #1370, #1371,
#1400. Sonia R. (Sep 13 2026, run `76248380`): persist-before-eval plus
`homelight-claim-then-offer.ts`. Vince N. (Sep 14 2026, run `e09b3f18`):
`homelight-text-claim-details.ts`. Sharon I. (Sep 15 2026, run
`89268fa7`) and Brandi V. (run `62ecd626`): `homelight-nocall-contact.ts`.
Same day's portal-note row click: `amy-homelight-portal-note-row.ts`.
Arletta L. (Sep 15 2026, run `61550503`): `homelight-claim-calls-cell.ts`.
Debra M. (Sep 16 2026, run `aaeb08fb`): `homelight-own-claim-overlay.ts`.
Natasha W. (Sep 21 2026, runs `7ce0e9c3` / `06229aed`): `homelight-claim-again-missing.ts`.

## The agent dashboard, read live 2026-08-18

Reachable now that the render service can do HomeLight's email-first login
(PRs #1462, #1469). `agent.homelight.com/dashboard` returns ~294KB of
authenticated content.

**What is there**

- Action item: "Provide feedback on N of your recent referrals" ->
  `Submit Feedback`
- Per referral: "Any updates for <Name>? ... Last Update: <Stage> (<age>)" ->
  `Update Referral Stage`
- `agent.homelight.com/referrals` lists every referral. Rows carry
  `data-test="referralsList-row"` with `referralsList-rowClientName`,
  `referralsList-rowStage`, `referralsList-rowAssignedTo`,
  `referralsList-rowCreatedAt`, and a per-card `referralsList-card-<agentLeadId>`.

**The stage vocabulary**, from the filter panel's own options
(`referralsList-filterOption-<key>`):

| Label | key |
| --- | --- |
| New | `introduced` |
| Left Voicemail | `agent_left_vm` |
| Connected | `connected` |
| Meeting Scheduled | `meeting_scheduled` |
| Met With Client | `met_in_person` |
| Coming Soon | `coming_soon` |
| Listed | `listing` |
| Making Offer | `making_offer` |
| In Escrow | `in_escrow` |
| Offer Accepted | `offer_accepted` |
| Failed | `failed` |
| Closed | `closed` |

That ordering is what a forward-only stage guard has to respect: never move a
referral backwards, and never off `closed` or `failed`.

**How navigation works, and the trap in it**

Rows are `<a>` elements with **no href**; the SPA navigates on click. Clicking a
client name lands on `agent.homelight.com/referrals/page/1?referralId=<leadId>`
and opens a detail drawer. The `referralId` is the same `lead_id` carried in the
row's "Request cash offer" link.

Navigating DIRECTLY to that `?referralId=` url does NOT open the drawer: it is
client-side state, so the flow has to click. And the drawer mounts
asynchronously, so a read taken right after the click is a race. It appeared in
one probe's control list and was absent from the next probe's markup, from the
identical click. Use the probe's `--expect` flag (added for exactly this) to
hold until the drawer is on the page.

**The stage editor, read live 2026-08-18 in a signed-in browser**

In a REAL browser the panel hydrates fully (zero `--skeleton` nodes) and carries
`Call`, `Email`, `Reassign`, `Hide Activity`, **`Update Stage`** and
**`Add Note`**. Clicking `Update Stage` opens a bottom drawer:

```
.referral-action-drawer.stage-update-drawer
  [data-test="referralDetailsModal-stageUpdateOptions"]   role=listbox
    [data-test="select-selected-item"]                    role=button, text = current stage
    [data-test="select-option-item"]                      one per offered stage
  button "Add Note"
```

**The dropdown is forward-only and contextual, like Clever's.** A referral at
`Listing` offers exactly `Listing`, `In Escrow`, `Failed`. HomeLight enforces
the stage ordering itself, so the forward-only guard this plan plannned to build
is unnecessary: the portal will not offer a backward stage. What a flow must
handle instead is the target stage simply not being on offer.

**RESOLVED (2026-08-19): the headless render now gets the full editor.** The
long "headless sees a reduced read-only drawer" investigation ended with a
root cause and a fix, recorded here so nobody re-runs the dead theories:

- **Root cause.** The drawer's data comes from `hapi.homelight.com` REST
  services (`api/lead-data-service/agent-dashboard/leads/<id>/agent-lead-detail`),
  authenticated by an `hapi_user_production` cookie, NOT by the NextAuth
  session cookie that renders the page shell. A session whose login predated
  the fingerprint fixes held only the NextAuth cookie, so the server-rendered
  chrome worked while every hapi call answered 401: full page, empty drawer,
  "0 referral matches". That is why it looked like a different component
  rather than a slow one.
- **The fix that landed.** The derived UA (#1511), aligned Sec-CH-UA client
  hints (#1513) and `--disable-blink-features=AutomationControlled` (#1515),
  plus a container restart (fresh sessions, 2026-08-19): a fresh login now
  comes away with the hapi cookie and every data call succeeds. Verified
  end to end through the sidecar: populated list (Seller 27, Left Voicemail
  22, Connected 4), hydrated drawer, stage dropdown opens with its
  forward-only options.
- **Noise that is NOT a defect** (identical in a signed-in real browser): the
  404 on `_next/static/<buildId>/_ssgManifest.js`, the 404/`text/html` answers
  on `/_next/data/<buildId>/referrals/page/1.json`, and two
  `Unexpected token '<'` page errors.

**The drawer's write surface, read live headless on 2026-08-19.** Clicking a
client's name on `agent.homelight.com/referrals` opens the detail drawer with
the editor inline (no separate "Update Stage" button on this variant):

```
Stage    combobox: [data-test="referralDetailsModal-stageUpdateOptions"]
           [data-test="select-selected-item"]   current stage (SCOPE IT: the
             list page's team-member filter carries the same data-test)
           [data-test="select-option-item"]     one per offered stage
Add Note [data-test="referral-detail-modal-add-note-button"] swaps in:
           [data-test="referral-add-note-textarea"]  "Add an optional note..."
           [data-test="referral-add-note-btn"]       "Add note" (submits)
           plus a Cancel button
```

The stage dropdown stays forward-only and contextual (Agent Left Voicemail
offers Connected, Meeting Scheduled, Met With Person, Coming Soon, Listing,
and later stages; never an earlier one).

**What ships on it: a note, deliberately not a stage write**
(`scripts/oneshot/amy-homelight-portal-note.ts`, plan Phase 4b). The flow's
only call signal (`hl_call_outcome` from `wait_for_call`) proves our line
answered HomeLight's claim call, not that the client was reached, so an
automatic "Connected" would routinely be false, and HomeLight's own AI
already maintains the stage from its call system ("Stage updated by HomeLight
AI" on live timelines). A note is append-only free text, so it can carry the
run's own `actions_taken` log verbatim, the same honesty model as the
ReferralExchange update. The `hl_note_gate` branch is the LAST trunk step
(step 30 of the schema's 30-step cap, so the flow now has ZERO trunk
headroom): a note failure is classified permanent, and nested mid-trunk it
would have dead-lettered the late-contact ladder and the claimed-agent report
steps behind it (Bugbot, PR #1527). Guards nest to AND three conditions:
`already_claimed != "yes"` (outer arm), `lead_name != "none"` (inner arm),
`claimed_agent != "none"` (the step's own `when`, matching the sibling sends):

```
click_selector  nav[data-test="navbar"] a[href="/referrals"],
                nav[data-test="navbar"] a[href^="/referrals/page/"]
                (claim page header; matches the list at /referrals/page/1,
                 not a claim URL. Used to be click_text "Referrals", then
                 exact href="/referrals", which Next.js aborted on Sep 14)
click_selector  [data-test="referralsList-row"]:has(
                  [data-test="referralsList-rowClientName"]:has-text("{{vars.lead_first_name}}")
                )
                (the list row; first name matches both "Vince Nguyen" and
                 "Vince N.". Used to be click_text "{{vars.lead_name}}")
click_selector  [data-test="referral-detail-modal-add-note-button"]
fill_selector   [data-test="referral-add-note-textarea"]
                  -> "Update from Amy's assistant: {{vars.actions_taken}}.
                      Will keep following up."
click_selector  [data-test="referral-add-note-btn"]
click_selector  [data-test="referral-detail-modal-add-note-button"]
expectText      "Update from Amy's assistant"
```

The final opener re-click is the SUBMIT PROOF: the editor replaces the opener
while it is open, so that click can only land once the form accepted the
submit and the editor closed; a swallowed submit leaves the editor up and
fails the step loudly. And because the reopened editor's textarea is empty,
the `expectText` fragment can only be satisfied by the activity feed showing
the posted note, never by the typed draft (Bugbot, PR #1527: the draft is
visible page text, so without the re-click the expectation was provable by
the very text the step had just typed).

**Navigation traps that remain true, each one paid for:**

- Rows are `<a>` with NO href: `forEachLink` cannot reach them (it collects
  hrefs), and navigating directly to `?referralId=` does not open the drawer
  (client-side state). The row must be CLICKED.
- **Do not fill the list's search box and click "the first row".** The click
  races the SPA re-render and lands on the stale first row of the unfiltered
  list; observed live, and the row it hit was a terminal referral with no
  editor at all. **Do not `click_text` the full `lead_name` either.** The
  list abbreviates last names: Vince Nguyen's run `e09b3f18` (2026-09-14)
  died `click_text "Vince Nguyen": no matching control` while Brandi V. and
  Sharon I. died the same way, and a later Brandi run timed out on the
  add-note button after a span click that did not open the drawer. The row
  click is HomeLight's `referralsList-row` filtered by the client-name cell
  `:has-text("{{vars.lead_first_name}}")`, so "Vince" hits both the full
  card name and the list's "Vince N.". Action targets still render
  `{{vars.*}}` at plan time (steps.ts).
- A referral in a TERMINAL stage (`Failed`, `Closed`) has no stage dropdown
  and no Add Note in ANY browser, just static text and Done. Probe a live one
  (`Thomas Larkin` at Left Voicemail, `Jose King` at Listing), never
  `Anastasios C.` (Failed).
- Clicking a second referral without closing the first leaves BOTH drawers
  mounted, so an unscoped read returns the previous referral's controls
  (duplicated "Add Note" labels are the tell). Close with the X / Done first,
  or scope every query to one drawer.
- The drawer mounts asynchronously; a read right after the click is a race.
  Use the probe's `--expect` (e.g. `--expect "Add Note"`) to hold until it is
  on the page.
- **`click_text` can miss a header that is already in the later screenshot.**
  `settlePage` returns once the body has text, so claim-page copy can paint
  while the nav is still hydrating. Run `39f53cb7` (Annalie H., 2026-09-11)
  failed `click_text "Referrals"` after a 3.5-hour park and a fresh login; the
  step-76 HTML still showed `<a href="/referrals">Referrals</a>`. A later
  live probe of the same shortlink clicked that text and landed on
  `/referrals/page/1`. The first action is now HomeLight's href selector so
  Playwright waits the full action timeout (10s) instead of the shorter
  text-appear window. The remaining name click is the row `data-test` plus
  first-name `:has-text` (`amy-homelight-portal-note-row.ts`). Sep 14 runs
  then died with `Abort fetching component for route: "/referrals/page/[page]"`
  after clicking the exact `/referrals` href: the live list is
  `/referrals/page/1`. The nav selector now matches both. The 404 and aborted
  `google-analytics.com` posts in the same System Errors row are HomeLight's
  usual noise, identical on a healthy probe.
