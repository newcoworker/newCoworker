---
name: cal-phone-is-sms-reminder
description: "Cal.com page bookings store the typed phone in bookingFieldsResponses.smsReminderNumber, not on the attendee. Email and name often differ from the lead."
metadata:
  node_type: memory
  type: project
  originSessionId: 83d63998-a78d-49a9-bd67-db2b09a5356e
---

A Cal.com page booking (the link Quinn texts) does not put the phone on `attendees[].phoneNumber`. The number the person typed is `bookingFieldsResponses.smsReminderNumber` on the bookings list, and `responses.smsReminderNumber.value` on the webhook. The list parser and the webhook both read it through `calBookingPhone` in `src/lib/cal/client.ts`.

Why this matters. The booking email is often not the lead email, and the typed name is often not the lead name. On 2026-10-01 Tina Jordan's Facebook lead (`ti4am@aol.com`) booked the GLP-1 Clinic Coaching Partnership call nine seconds later as Tia Jordan at a truhealthpc.com address. Exact name match and email match both missed. The SMS reminder number was her lead phone. Quinn still texted her at 9:00 ET, dialed at 9:08 (13 seconds, answering machine, no voicemail), and texted a booking link at 9:09. Her call was already on the calendar for the next day at noon ET. The follow-up run was jumped by hand the same morning.

Do not loosen the name match to catch a one-letter difference. Match the reminder number.
