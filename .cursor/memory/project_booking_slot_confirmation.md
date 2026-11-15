---
name: project-booking-slot-confirmation
description: "calendar_book_appointment may only write the offered slot the caller confirmed. A different start returns slot_not_confirmed and does not book."
metadata:
  node_type: memory
  type: project
---

Voice nightly run 43735803185 (main 11acf3d1, 2026-11-15). `voice-tools.e2e.test.ts` offered 10:00Z, 13:00Z, and 15:00Z. The caller confirmed 10:00Z. The model called `calendar_book_appointment` for 13:00Z. In production that writes a real appointment at the wrong time. Prompts already said not to. The check is now in the booking tool.

`decideBookedSlot` in `src/lib/calendar-tools/booking-slot-choice.ts` replays an event log. Each `calendar_find_slots` success is an offer and replaces the bookable set, with stable ids (`s1`, `s2`, ...) when the same instant is offered again. A caller turn picks at most one slot from the set that is current when they speak. A turn that arrives before any offer is applied to the next offer, so "book 10:00" then find-slots still confirms 10:00. A later offer keeps that confirmation only when the same instant is still in the new set. That is the re-offer path: the failed time drops out, and a new "1pm works" is the choice. A question, a bare "yes" while several slots are open, or two clocks is not a confirmation.

The book call must name that slot by `slotId` or by an exact start instant (formatting may differ, the instant may not). A mismatch returns `{ ok: false, detail: "slot_not_confirmed" }` and HTTP 200, with a message that names the confirmed start. The provider is not called. Do not frame it as "that time is unavailable."

Voice: the bridge keeps the log for the call and sends it as `slotChoice` on `POST /api/voice/tools/calendar/book`, outside the model args. An old bridge omits the field and the route books as before. A present log with no offers is refused. Caller transcription is turned on whenever voice tools are configured, even if the transcript recording flag is off, because the guard has to hear the confirmation. This is not live until `tsx debug/redeploy-voice-bridge.ts --all`.

SMS: `booking_slot_choice` stores the offer events for the processing customer job (`staff_kind` null). The book webhook reads that row plus recent inbound texts and runs the same decision. No stored offers means the guard does not run, so a thread from before the table existed still books. Dashboard and webchat tool names are not guarded. A store error fails open.

The live e2e stub uses the same decision. A wrong-slot call is refused. The call the guard accepts has to be the confirmed slot.
