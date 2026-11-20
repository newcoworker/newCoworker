# BA Fitness LLC (Brett Allen)

Business id: `d2d421a8-47ef-4a1d-b8af-7e86a02a95f1`. Standard, monthly.
Signed up 2026-09-18. Timezone America/New_York. Data residency `supabase`
(central reads are the right ones). Owner login `info@bafitness.net`.
DID `+14808061313` (Quinn). Campaign registered. The business row's forward
number is the coaching line. The owner also has a personal cell, which is
not the coworker number and must not be offered as the test line.

Referred by James (KYP Ads), who runs the Meta ads. Same Zapier shape as
KIN and KYP: one API key, action "Send Lead to Coworker". The key was minted
by `mint-kin-zapier-key.ts` (the script takes any business id; the row name
is "Zapier (Meta leads via KYP)"). James reads email and the dashboard. Do
not SMS him.

## How leads arrive

Two paths, and they must stay apart.

1. **Meta lead ads.** James's Zap posts to `POST /api/public/v1/flow-events`
   with source `facebook_lead_ads`. Forms seen on 2026-09-23 include clinic
   partnership forms ("GLP1 Clinics - Qualified v4") and a patient form
   ("KYP - GLP1 Patients - Manual"). A Zapier post does not create a contact
   by itself. It only starts an enabled webhook flow.
2. **Clinic Google Sheets.** A reader on our side polls four tabs with the
   `clinic-sheets` service account. It does not use Zapier or the API key.
   When the welcome email sends, the call finishes, or the patient is texted,
   that same robot writes SENT or X in Sent Welcome Email, Called, or Texted
   on that row. The columns are found by header, because New Jersey puts them
   in G-I and Eros and Dane put them in H-J. A cell that already has a value
   is left alone. The owner's new-patient text is not the Texted column.
   The first successful read of each tab marks every patient already on it
   as seen and does not call. A later row is posted into the call flow with
   source `clinic_google_sheet`. The row needs a first name, a last name,
   and a phone number. The clinic name is added from which sheet it came
   from. Dane Functional Health sends the row only when column G is exactly
   `10-Day`. Weight Loss Champion is the fourth sheet, seeded in
   `20261117002950_clinic_sheet_weight_loss_champion.sql`: the "New
   Patients" tab of spreadsheet `1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE`
   (gid `38901107`), no 10-Day rule, on a `business_locations` row with
   timezone America/Denver. The first poll of that tab marks every patient
   already on it as seen and does not call, so only rows added after the
   seed reach the flow. The push path needs the Apps Script installed in
   the new spreadsheet too; until then the minute poll is the backup for
   Weight Loss Champion. The same phone on the same sheet is sent once. Renaming a tab
   does not break the read (the tab is the gid). A new spreadsheet, or a
   renamed name or phone column, does. The read asks for a bounded `A1:Z`
   window, not an open-ended `A:Z`. A remembered tab title is read directly.
   Listing tabs happens when that title is missing, or when Google rejects
   the range (a renamed tab). One access token covers every sheet in the
   poll and is reused until it is near expiry. HTTP 408 and 5xx are retried.
   A 429 is not retried in the same second: the poll stores a not-before
   time at least 60 seconds out, plus jitter, and later ticks skip until
   then. Overlapping worker ticks skip while a poll holds the lease or one
   started within the last 45 seconds. A 401, 403, or 404 is not retried.
   A failed read, including the robot being removed from the share, is a
   system log whose payload has the HTTP status, which request failed
   (token, metadata, values, or a missing gid), and the response body. The
   first failed minute in a 15 minute window is a warning. A repeat is an
   error. A poll that read at least one sheet writes an info heartbeat
   (`clinic_sheet_poll_ok`) with row counts, so a quiet stretch is visible
   without a system error. New rows are also pushed. Each of the four
   spreadsheets runs `scripts/clinic-sheets/clinic-sheet-webhook.gs`
   (Extensions > Apps Script, one bound project per file). An installable
   onEdit trigger POSTs the edited row to `POST /api/webhooks/clinic-sheet-row`
   with header `X-Clinic-Sheet-Secret`. The server compares that header to
   env `CLINIC_SHEET_WEBHOOK_SECRET` in constant time and refuses every
   request when the env var is unset. The spreadsheet id and tab gid must
   match a row in the `clinic_sheet_targets` table, which points at the
   `business_locations` row whose timezone is that clinic's wall clock.
   Any other id or gid is rejected with a 404 and logged, and nothing is
   enqueued.
   Parsing, the Dane `10-Day` rule, the one-time phone ledger, and the
   baseline (no calls until the first poll has marked the tab ready) are
   the same as the poll. The minute poll stays up as the backup. Install:
   paste the script into each spreadsheet, add script property
   `CLINIC_SHEET_WEBHOOK_SECRET` with the same value as the server env,
   then run `setupTrigger` once. The steps are at the top of the script.

## Flows

Read live: `tsx debug/flow-poll.ts d2d421a8-47ef-4a1d-b8af-7e86a02a95f1`.

| Flow | State | Note |
| --- | --- | --- |
| Lead follow-up (white-glove build) | **off** | Stock webhook SMS ("book a visit"). Created disabled with the account. The owner asked the dashboard chat to delete it on 2026-09-23, then deleted it himself from the AiFlows trash icon at 14:24 UTC. It was restored and enabled the same day before we knew the delete was his. `bafitness-clinic-sheet-calls.ts` turns it back off. Do not enable it: the copy is the stock template, and its customer upsert would also fire the welcome email |
| GLP-1 Google Sheet Automation | **off** | Not a sheet watcher. Trigger is `contact_created`. It emails `{{vars.lead_email}}` a welcome from Coach Brett Douglas. `{{vars.lead_name.first}}` is a real first-name suffix, so that greeting is fine. It would fire for every new contact, which is why the clinic call flow does not create one. Leave it off |
| FB Patient + Clinic Quinn call | **on** | Webhook, source `facebook_lead_ads` only. A `check_calendar` step looks 14 days ahead and skips the pitch when the person is already scheduled. Immediate text, then a 7 minute wait for a reply. A clear decline or stop during that wait closes the run and Quinn does not call. If they phone in during that wait, the engine's existing 2 hour pause holds the outbound call. This flow does not add a second wait. Otherwise she calls 09:00-18:00 America/New_York Mon-Fri (`outside: defer`). Texts after 21:00 wait until 09:00. Blank or `none` clinic_type is the patient script (better results from a GLP-1 program). Any other clinic_type is the clinic-owner partnership script. After the call, texts continue for about five days until they book, reply stop / clearly decline, or the last note goes out. An `appointment_booked` goal stops the rest. No email in this flow. No `upsert_customer`. Does not match `clinic_google_sheet` |
| Clinic sheet patient call | **on** | Webhook, source `clinic_google_sheet` only. If the row has an email, sends Brett's 10-Day Jumpstart letter from `coachbrett@bafitness.net` (Outlook connection `4c8f27c4-fadf-4d6c-b380-090324a1edb4`). The letter never sends with a blank or unresolved clinic name, and never twice to the same patient (same business, same phone or email), so re-running an early patient does not double-welcome. Texts Brett's alert cell that a patient was added, waits 7 minutes, then calls. Dane is Pacific. Other named clinics are Eastern. Weight Loss Champion is seeded with a Denver location row, and the poll hands the flow `clinic_timezone` America/Denver with each row, but the flow still keys its clock off clinic name, so wiring the flow to the location row is a follow-up. A blank clinic name or `none` notifies the owner and does not text him or dial. After a missed, unanswered, or failed call, Quinn texts the patient once from the business DID. A booking or a reply stops the rest. After the call, the same follow-up rule as Facebook: continue until booked, a clear decline, or the last note. Does not create a contact. |
| BA Fitness Morning Connect | **on** | Calendar `event_start`, 24 hours ahead, then sleeps until 09:00 America/New_York. Fires when the event title contains `Connect` (any casing). The client's first name is the first real word in that title. Email goes out only when the guest has no phone, from Outlook `coachbrett@bafitness.net` (`4c8f27c4-fadf-4d6c-b380-090324a1edb4`). A phone gets a text instead. Both are written as Brett Douglas with BA Fitness. A reply is forwarded by text to the owner's cell. |
| T3Body Morning Connect | **on** | Same shape as BA Fitness Morning Connect, on the T3 Body Google calendar. Email sends as `brett@t3body.com` (connection `e8c68aa9-ed39-4ca1-a2b1-94c391058af9`) and is signed Brett Douglas with T3 Body. Replies still go to the owner's cell. |
| Adapted automation (Jersey promo) | **on** | Webhook. Before any booking pitch, `check_calendar` looks 14 days ahead on the calendars the business can read (including `brett.douglas.fitness@gmail.com`) by email, phone, or name. A match skips the outreach. |
| Holiday Head Start Promo (Quinn Text) | **on** | Webhook, `campaign_engagement`. Same 14-day `check_calendar` step, using the subscriber email, phone, and name. A match skips the texts. |

## The call

Quinn, on behalf of Coach Brett Douglas. Script is the one he pasted in
dashboard chat on 2026-09-23: book the intro call, no medical advice, no
pricing, partner names only if the patient asks (Dane: Fletcher, Eros
Vitality: Dr. Chris Potter, New Jersey Weight Loss Company: Al and Heidi).
Clinic-sheet patients book
`https://cal.com/coachbrett/intro-to-10-day-wellness-coaching`. That is the
clinic-sheet welcome email, the clinic-sheet texts, and the clinic-sheet
script. Facebook ad patient leads still book
`https://cal.com/coachbrett/glp-1-weight-loss-strategy-call`. Clinic owners
book `https://cal.com/coachbrett/glp-1-clinic-coaching-partnership`. That is
the Facebook clinic-owner texts and script only. The misspelled slug
`glp-1-wieght-loss-strategy-call` is not a link. `bafitness-connect-calendar.ts`
strips it from Quinn's memory.

Cal.com connected 2026-09-28. Account Coach Brett Douglas, username
`coachbrett`, email `bafitnessmarketing@gmail.com`. The booking webhook is
registered. A page booking often uses a different email and a slightly
different spelling than the lead form (Tina Jordan on Facebook booked as
Tia Jordan, truhealthpc.com, on 2026-10-01). The match uses the SMS reminder
number on the booking, which is the number the person typed, because the
attendee object itself has no phone. The default event type is still the intro page (Cal.com id
`6525970`, 45 minutes, slug `intro-to-10-day-wellness-coaching`). He also
has a 30-minute transformation call and a 15-minute discovery call. The
strategy call is 30 minutes (id `6995048`). The partnership call is 60
minutes (id `6201637`). A calendar-tool booking that does not name a
service still uses the intro event. There is no Acuity connection.
Do not connect Acuity unless he asks. The call can still hand out the link.
It must not say a time was booked unless calendar tools actually showed an
open slot. Already booked stops both flows. Answered but not booked, and no
answer but not booked, stay in a follow-up sequence until they book, reply
that they want to stop, or the last text goes out. A clear decline on the
call is not a separate call outcome: Quinn is told to stop offering times,
and the next text tells them to reply stop so the sequence closes.

Email written as Brett uses `coachbrett@bafitness.net`. Email written as
Quinn must use `info@bafitness.net` (Outlook connection
`3ddde3c9-0519-4a46-a8ec-4e76e47f2687`). These two flows do not send a Quinn
email. Quinn's texts come from the business DID.

## Messenger and Instagram DMs

The Meta Page stays connected. `meta_connections.dm_auto_reply_enabled` is
off for this business (set in
`20261012195732_meta_dm_auto_reply_enabled.sql`, business id above). Quinn
does not auto-reply to Facebook Messenger or Instagram DMs. Inbound DMs are
still stored under Messenger for Brett to answer by hand. Lead ads
(`facebook_lead_ads`), first-DM webhook flows, and comment flows are not
gated by that switch. Turning it back on at Dashboard, Integrations, Meta
resumes automatic replies without reconnecting. A full Disconnect deletes
the row, so a later connect would start the switch back on.

## Sharp edges

- The AiFlows trash icon used to delete on one click. He did that and did
  not remember it. The button now asks first.
- Dashboard chat told him it had staged wording and saved the call script,
  and told him to test Quinn by calling his personal cell. The chat now
  corrects a claim the tool result does not back, and the coworker phone in
  the prompt is the DID above.
- A blank Run now whose first step is `extract_text` used to fail the run
  and page System Errors (`extract_text: no message text to read`, 14:31 UTC
  on the email flow). The run route refuses that click. A manual run that
  still arrives with empty text is logged at info, not error.
- Do not replay the Facebook test leads from 2026-09-23. They arrived before
  the FB Quinn call was live; replaying them would contact those people now
  that `FB Patient + Clinic Quinn call` is enabled.
- Morning Connect matches any title that contains the letters Connect, in
  any casing. A title such as "Reconnecting" or "Disconnected" also matches.
  That is the rule he asked for.
- Memory facts stored his three numbers as a bare `phone` predicate. The
  one-shot relabels the DID as `coworker_phone` and the forward number as
  `business_phone`. New owner-chat captures are told to keep the role.

## One-shots

- `bafitness-clinic-sheet-calls.ts` disables the stock follow-up, installs
  the clinic call (welcome email, 7 minute wait, call, then a text only if
  the call did not connect), and relabels the phone facts. Definition:
  `bafitness-clinic-sheet-definition.ts`. Dry-run by default. Applied
  2026-09-23, then again 2026-09-25 to add the email and the text, then
  again 2026-09-28 so a Cal.com booking stops outreach and a spoke-but-not-booked
  call still gets a text, then again 2026-09-30 so the booking link is the
  GLP-1 Weight Loss Strategy Call.
  Since 2026-11-16 the converge targets the live flow by id (`4ad64fd1`,
  "Partnered Clinic New Patient Outreach (Quinn Call + Text Automations)")
  and never inserts a flow: a lookup by the old name
  ("Clinic sheet patient call") misses and the old script inserted a second
  enabled flow. The dry run prints a definition diff plus the current
  definition as the rollback copy. The builder reproduces the Weight Loss
  Champion arm added directly in HQ on 2026-11-16 (folded in per the NCPO
  review of #2270), and --apply refuses to write when the
  diff removes any live step or arm, changes the body of one, reorders
  steps or arms, or changes the trigger, options, or version: fold the
  live-only edit into the builder first, there is no force flag.
- `bafitness-fb-lead-calls.ts` installs the Facebook Patient + Clinic Quinn
  call (immediate text, 7 minute reply wait that stops the call on a clear
  decline, then follow-up until booked, declined, or the last note) and
  keeps the stock follow-up off.
  Definition: `bafitness-fb-lead-calls-definition.ts`. Dry-run by default.
  Applied 2026-09-25 (flow id `c0046b69-cf62-4b51-b559-c920d3eeda83`), then
  again 2026-09-28 for the Cal.com booked stop, then again 2026-09-30 so
  patients get the strategy-call link and clinic owners get the partnership
  link.
- `bafitness-connect-calendar.ts` patches the live rows in place. Morning
  Connect (BA Fitness and T3 Body) matches any title that contains Connect,
  greets the first name from the title, and is written as Brett. Clinic
  sheet, Facebook, Jersey (`Adapted automation`), and Holiday Head Start
  gain a `check_calendar` step that looks 14 days ahead and skips booking
  outreach when the person is already scheduled. The clinic-sheet missed or
  unanswered call gets one Quinn text from the business number. Memory loses
  the misspelled strategy-call slug. Dry-run by default. Apply after merge:
  `npx tsx scripts/oneshot/bafitness-connect-calendar.ts --business d2d421a8-47ef-4a1d-b8af-7e86a02a95f1`
  then the same command with `--apply`. Merging does not write the rows.
- `mint-kin-zapier-key.ts` minted the Zapier key (shared script, not
  BA-specific). The plaintext was shown once and is not stored here.
- `bafitness-repace-drip.ts` rebuilds queued step-0 sends on Weightloss
  Champion Text Follow-up (`f8467dcd-307c-4fca-82d9-73cacdc3a050`) by calling
  `repaceFlowDrip`, the same function as `POST /api/aiflows/[id]/repace`.
  It runs only when a queued step-0 row has no `drip_slot_at` or the marker
  is past the queue cap. A second run does not move slots that are already
  inside that cap. The step-2 hold is not in the rewrite. Dry-run by
  default. Merge does not apply it.
  `npx tsx scripts/oneshot/bafitness-repace-drip.ts --business d2d421a8-47ef-4a1d-b8af-7e86a02a95f1 --flow f8467dcd-307c-4fca-82d9-73cacdc3a050`
  then the same command with `--apply`.
