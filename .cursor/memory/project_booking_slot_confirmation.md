---
name: project-booking-slot-confirmation
description: "calendar_book_appointment may only write the offered slot the caller confirmed. A different start returns slot_not_confirmed and does not book. The default is log-only until a tenant is enrolled."
metadata:
  node_type: memory
  type: project
---

Voice nightly run 43735803185 (main 11acf3d1, 2026-11-15). `voice-tools.e2e.test.ts` offered 10:00Z, 13:00Z, and 15:00Z. The caller confirmed 10:00Z. The model called `calendar_book_appointment` for 13:00Z. In production that writes a real appointment at the wrong time. Prompts already said not to. The check is now in the booking tool.

`decideBookedSlot` in `src/lib/calendar-tools/booking-slot-choice.ts` is the one decision. Voice, SMS, website chat, and Messenger all pass the same event log through `bookCalendarAppointment`'s `slotGuard` option (`enforceBookingSlot` in `booking-slot-guard.ts`). Each find-slots success, and a failed book that returns `slot_unavailable` alternatives, replaces the bookable set. Ids stay on the same instant (`s1`, `s2`, ...): the voice find-slots route numbers every response from `s1`, and the bridge rewrites the ids the model sees so an old `s1` cannot point at a new time. A `slotId` whose start is not in the current offer is refused. A caller turn picks at most one slot from the set that is current when they speak. "today" and "tomorrow" use the time of that turn, not the time of the later book call. A turn that arrives before any offer is applied to the next offer. A later offer keeps that confirmation only when the same instant is still in the new set. A question (including one whose question mark the transcript dropped), a bare "yes" while several slots are open and none was read back, or two clocks is not a confirmation. "last week" is not the last slot. A bare "10:00" matches the one offered side of the day, and is ambiguous when both 10:00 and 22:00 were offered.

The book call must name that slot by `slotId` or by an exact start instant. A mismatch returns `{ ok: false, detail: "slot_not_confirmed" }` and HTTP 200. The provider is not called. Do not frame it as "that time is unavailable."

Rollout is `admin_platform_settings` key `booking_slot_guard`: `{ mode: "log" | "enforce", all_businesses?: boolean, business_ids?: string[] }`. Missing row, `mode: "log"`, or a settings read that throws stays log-only: the refusal is logged as `would_refuse` with the two start instants only, and the booking proceeds. `mode: "enforce"` plus `all_businesses` or that business id refuses. Enforcement per tenant comes later.

Voice: the bridge keeps the log for the call and sends it as `slotChoice` on `POST /api/voice/tools/calendar/book`, outside the model args. Caller turns are stamped when they finish, before a later offer, so they are not replayed against a newer menu. An old bridge omits the field and the route books as before. A present log with no offers is refused once the tenant is enforced. Caller and coworker transcription both turn on whenever voice tools are configured, even if the transcript recording flag is off, because a bare "yes" needs the read-back. This is not live until `tsx debug/redeploy-voice-bridge.ts --all`. Do not run that redeploy from the agent that ships the PR.

SMS, website chat, and Messenger store the log in `booking_slot_choice` (channel `sms`, `webchat`, or `messenger`). Chat keys it by the widget session id, Messenger by the conversation id, so the menu survives the turn. SMS uses the fresh processing customer job (`processing_started_at` within 5 minutes, `staff_kind` null). A stale or missing timestamp is not the current texter: `pickCustomer(null)` with zero or many fresh jobs does not attach a log. No stored offers means the guard does not run, so a thread from before the table existed still books. A store error fails open. Rows older than 7 days are ignored on read and deleted by the daily retention sweep.

The live e2e stub uses the same decision. A wrong-slot call is refused. The call the guard accepts has to be the confirmed slot.
