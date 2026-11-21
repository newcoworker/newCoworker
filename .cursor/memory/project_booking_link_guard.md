---
name: project_booking_link_guard
description: "Before any AI reply sends a booking link or booking nudge, check whether the contact already has a future booking, matching on phone (E.164) as well as email. If one exists, do not nudge; acknowledge the booked time."
metadata:
  node_type: memory
  type: project
  modified: 2026-11-20T00:00:00.000Z
---

Two KYP cases, Nov 2026, both a booking link sent to a lead who had
already booked:

- Duane Bull booked Nov 15 1:33 PM MST. Forty seconds later the SMS
  coworker answered his "No" with "grab a quick spot on James's calendar
  whenever you're ready" plus a Calendly link. The AiFlow precheck had run
  at 1:33:04 PM and correctly found nothing yet; the nudge came from the AI
  reply path, which had no send-time guard at all: `guardSmsReply` only
  ran when the reply agreed to a specific time, and a link nudge names no
  time.
- Dougie Mckay's booking was under a different email and he still got the
  link. The Calendly detail-mode lookup (SMS preamble, voice booking
  context) listed events narrowed to the contact's known email, so a
  booking under another address was invisible even when the phone was
  known: detail mode never ran the phone path.

The guard now lives in `guardOutgoingTimeConfirmation`
(`src/lib/calendar-tools/availability-guard.ts`): when a reply does NOT
need an availability check but DOES mention a booking page
(`replyMentionsBookingPage`), it looks up the lead's upcoming bookings
through `findUpcomingBookingsForAttendee` (ledger plus provider adapter
plus workspace search, phone E.164 as well as email) and, on a hit,
rewrites the reply to acknowledge the booked time with no link
(`already_booked_link_removed`). No team alert on a suppression: the guard
worked, nobody needs to follow up. A failed lookup fails open to the
reply, like the preamble. A reply that confirms a specific time still
goes through the slot-check path, so offering a link for a reschedule to
an open slot is untouched.

The SMS worker (`guardSmsReply`) routes booking-page replies through the
availability-confirmation route whenever the lead's phone is known, so the
guard runs before the reply is cached or sent. Only lead turns pass the
phone (`smsGuardCustomerPhone`): staff turns and the owner-fallback turn
pass none, because on those turns the texter's number is the staff
member's or owner's own, and guarding against it would strip a link they
asked for whenever their own number matches a future booking (NCPO
review, Nov 20 2026). Stripping a nudge sentence keeps the reply's line
breaks instead of collapsing them to spaces.

The Calendly detail-mode adapter
(`src/lib/calendar-tools/attendee-bookings.ts`) now falls back to a phone
scan when the email-narrowed listing finds no match and a phone is known:
one un-narrowed listing, same invitee-fetch budget, matched on the SMS
reminder number. Same shape as the Cal.com adapter's unscoped retry and
existence mode's phone path. Skipped when no email narrowed the first
listing (that listing already was the phone scan) and when no phone is
known.

Not in this PR (follow-ups): the chat worker's `mightConfirmTime`
predicate only routes time confirmations to the route and passes no lead
phone, so Messenger/WhatsApp/Instagram/webchat booking-link replies are
not guarded yet; the voice bridge speaks booking links through its own
booking-context path and needs the same treatment plus a redeploy.
Acuity's server-side listing narrows by email when known, the same
different-email blindness as Calendly detail mode had, and needs the
same unscoped retry.

Rework, NCPO review Nov 20 2026: the first version broke Calendly
reschedules and replaced the whole reply with the acknowledgement. The
guard now skips when the current turn asks to reschedule, cancel, or
change (inboundAsksToChangeBooking plus a "change my appointment"
pattern), asks for an additional booking ("another", "second", "for my
wife/husband/kid"), or the reply's only link is a per-booking
reschedule or cancel link (Calendly /reschedulings/ or /cancellations/,
Cal.com /booking/, Acuity schedule.php with action=appt). When it
fires it strips only the booking-nudge sentences and keeps the rest,
falling back to the acknowledgement only when nothing is left. The
"I already booked" claim branch runs the link check too, on the
bookings it already fetched, so a link no longer slips out there.

Second NCPO review round, Nov 20 2026: when the guard fires, the
booked-time acknowledgement is appended after whatever text is left,
so a stripped reply never goes out as a fragment (Duane's reply now
ends with the booked Wed, Nov 18, 7:30 AM MST line; "Great!" plus a
stripped nudge becomes "Great!" plus the booked line). The reschedule
phrasings grew too: push or bump the booking, move it back, a
different time or day, another day or time, not being able to do a
named day, and "something came up" all pass the general link through
unchanged. "Another day" is a reschedule ask, not a second booking:
the earlier rework test that guarded it was overturned by this
review. A "different time zone" ask still guards.
