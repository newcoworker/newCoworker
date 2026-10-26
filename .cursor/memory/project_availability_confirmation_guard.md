---
name: project-availability-confirmation-guard
description: "A reply may not say a specific time works unless a real booking source returned that slot. Business hours and a booking link are not evidence."
metadata:
  node_type: memory
  type: project
  originSessionId: bc-c132b9b1-8065-53fb-85ff-e2c7cb25f323
---

KYP Ads, Oct 26 2026, 15:29 UTC. Lead Tiffany (+17788919520) asked if James was free at 5pm PST. The SMS coworker said that time works and sent two Calendly links. She could not book. The coworker then handed off.

Both links were valid pages for the same event (KYP Ads | Free Strategy Call, Asia/Hong_Kong). Oct 26 America/Los_Angeles had no spots. 5:00 PM Pacific that day is 2026-10-27T00:00:00Z, which was not an open time. A single-use Calendly scheduling link does not hold the requested start. The bug was minting the link and confirming the time with no successful availability read.

`createCalendlyBookingLink` now requires the start to be in the future and present in `event_type_available_times` (2 minute match) before it POSTs `/scheduling_links`. A miss returns `slot_unavailable` and up to 3 real alternatives. Do not send the link anyway.

The send-time guard (`guardOutgoingTimeConfirmation`, pure logic in `supabase/functions/_shared/availability_confirmation.ts`) rechecks every customer-facing reply on SMS, voice, webchat, email, IG/FB, and owner inline chat. Business hours (`business_hours_only`) are not evidence. A Setmore link with no slots (`setmore_link_only`) is not evidence. Native booking is used only when the lookup says `calendar_not_connected`. A failed, thrown, or ambiguous lookup rewrites the reply. It must not say the time works.

When the requested instant is not open, the guard searches from now through 14 days and offers up to 3 of the slots that search actually returned, labeled in the lead's zone with the weekday and date. It does not invent times past that window. Calendly's available-times API is 7 days per call, so `findCalendlySlots` reads a second week when the first is empty. Acuity's day cap is 14 for the same horizon. A Setmore link with no slot API still cannot name a time.

The SMS worker integration harness points `AIFLOW_PLATFORM_URL` at the fake Telnyx app, not the availability route. A scripted reply that agrees to a clock is rewritten there. Short-link fixtures must not agree to a time.

The voice bridge keeps a byte-identical copy at `vps/voice-bridge/src/availability-confirmation.ts` and a superset predicate at `vps/chat-worker/availability-guard.mjs`. Zoom is a meeting add-on on a calendar booking, not an availability source.

A follow-up that drops the clock still counts. SMS loads earlier `Texter:` lines when the reply agrees to a time or names a booking page. Webchat, email, and owner inline chat pass `[Visitor]:` / `[Owner]:` lines from the transcript. The box worker does the same before it calls the internal route. Only the latest line that names a time is checked. An earlier clock, or an earlier hedge, does not have to be open and does not make the later time ambiguous. A weekday, today, tomorrow, or a timezone on an earlier line still applies when the latest line only restates the clock. The latest day word on that earlier line wins, so "not Friday, how about today" is today. The carried zone is applied to the clock itself, so a long follow-up stays in the lead's zone. A question is not a confirmation. A sentence that agrees to a time is still checked when it also says it will confirm. On a voice turn, audio that arrives with the violating transcript is dropped before the suppress flag clears.

Do not text or email Tiffany or James about this. No KYP oneshot.
