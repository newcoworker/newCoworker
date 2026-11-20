---
name: project-calendar-check-regression
description: "The slot-availability check runs only when a specific time is actually being confirmed. A booking-link handover is not a confirmation, a reschedule abandons the earlier ask, and owner chat never fires lead-accepted alerts."
metadata:
  node_type: memory
  type: project
---

KYP A and A, Duane, and JBB Healthcare, Nov 2026. All three got "I can't confirm that time" (and JBB a false "lead accepted a time" owner alert) although no specific time was being confirmed.

Root cause, shapes 1 and 2: `sentenceAffirms` in `supabase/functions/_shared/availability_confirmation.ts` treated the bare word "time" as a named clock in the "works for" and "is open/free/available" branches, so a link handover ("pick a time that works for you") counted as confirming a specific time. With no parseable instant the guard rewrote it to the denial. Fix: those branches now need a clock or a definite time subject ("the/that/this/your time"). "The time works for James" and "That time is open" still affirm; "pick a time that works for you" does not.

Reschedule: `customerTurnRequestsReschedule` (reschedule, rebook, move/change my appointment/booking/meeting/time) joins the follow-up exemptions next to the calendar-email request, so a reschedule turn never lets a history clock name the slot. The lead is abandoning the earlier ask for a new time. A reschedule that names a new time still checks, and an explicit "That time works" still triggers (audit stack A pin).

Owner chat, shape 3: the guard treated the owner's own message as the lead's ask, so pasted staff schedules ran the slot check on shift bounds, and every rewrite fired the "lead accepted a time" alert (on main, `finish` alerts on every rewrite reason). Fix: `guardOutgoingTimeConfirmation` takes `audience: "lead" | "owner"`. Owner chat passes "owner" from `runInlineChatTurn` and from the box worker's dashboard jobs via `/api/internal/availability-confirmation`. Owner audience never notifies, and a schedule paste (a shift range, or two or more distinct clocks, read off the whole message) skips the check outright with reason `owner_schedule_paste`. A genuine single-clock operational ask ("Tell Dave that 5pm works for him") is still guarded and rewritten, just never alerted. The box worker's `mightConfirmTime` predicate mirrors the narrowing, because on a platform miss it replaces the reply with the denial outright.

Why the earlier fixes did not hold: #2210 and #2236 fixed the booking-claim regexes (negated "isn't booking" swallowed as an existing-booking claim, so the check never fired), #2207 scoped the guard to the current turn and exempted calendar-email, existing-booking, soft-ack, and already-has-link turns from history clocks, and #2248 guarded the book tool call itself. Every one patched a neighboring classifier (which turns may use a history clock, which turns claim a booking, which slot the book call may write). None touched the affirm side: the bare word "time" still counted as a named clock, so any new link-handover phrasing re-triggered the rewrite, and nothing distinguished an owner pasting schedules from a lead naming a time. The next regression in this area will be a new affirm phrasing or a new owner-chat shape; check `sentenceAffirms` and the `audience` plumbing first.

Twins: the voice bridge keeps a byte-identical copy of the shared module (`vps/voice-bridge/src/availability-confirmation.ts`, timezone import only), pinned by a test. The chat-worker predicate (`vps/chat-worker/availability-guard.mjs`) mirrors the narrowing separately.
