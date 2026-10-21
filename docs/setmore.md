# Setmore

Any tenant can use Setmore. Nothing here writes a live tenant row. The first
business this was built for is Scar Fairy
(`6cc2d7ba-a007-49d4-93a4-586967e147f1`). Do not hardcode that id.

Free tier is on for every business. Pro books a real appointment, and it
stays dormant until `SETMORE_PRO_ENABLED` is exactly `true`. Setmore has no
sandbox. Tests mock HTTP.

A connected Vagaro, Acuity, or Cal.com book stays in charge. Setmore Pro, when
the flag is on and a refresh token is saved, beats a saved Setmore link and
beats Google, Microsoft, CalDAV, and Calendly. The free-tier link, when Pro
is not connected, wins over those same calendars. Clearing the link returns
booking to the previous calendar.

Open it at `/dashboard/integrations/setmore`.

## Free: booking page link

Paste the Setmore booking page URL (`https://` only, 500 characters max).

The coworker texts that exact URL. Voice follow-up texts and the SMS worker
already rewrite URLs into tracked `/s/` links (`sms_links`). The model is
told to put the URL in the message. It must not say the appointment is
confirmed. Tool results use `booking_link_created` on book, and
`setmore_link_only` on find, move, and cancel.

"Turn off the built-in booking page" sets `disable_native_booking` and, when
a page row exists, sets `booking_pages.enabled` to match. The public page
then 404s, and the coworker does not provision a new one.

## Free: Zapier busy time

Setmore's Zapier triggers (appointment created, rescheduled, cancelled) POST
JSON to:

```text
https://<app>/api/webhooks/setmore?business=<uuid>&token=<secret>
```

The secret is created the first time an owner opens the card. It is shown on
purpose: it only authenticates this inbound URL.

Accepted fields (several aliases work): `id`, `event`
(`created` | `rescheduled` | `cancelled`), `start`, `end`, `customer_name`,
`customer_email`, `customer_phone`, `service`, `staff`. Created and
rescheduled events need an id plus a start and end. A cancellation can send
the id alone, which marks an existing busy block cancelled.

Optional signature: header `X-Setmore-Signature`, HMAC-SHA256 hex of the raw
body using the secret. A `sha256=` prefix is accepted. If the token and a
signature are both sent, both must match. An empty secret never authorizes.
The route allows 120 requests per minute per business, and a 64KB body.

Deliveries upsert `setmore_busy_blocks` (`source = zapier`) on
`(business_id, source, external_id)`, so retries are idempotent. Slot search
reads that table and treats a failed read as incomplete, so an unread
appointment cannot become an open slot.

A privacy erasure deletes busy rows whose customer phone or email matches
the person. A row that only has a name has no identifier and stays. The
settings row (URL, secret, feed cursor) is the owner's configuration, not a
customer record, and goes away with the business.

Side effects, skipped by the dashboard test button:

- AiFlow webhook channel, `source: "setmore"`, on every action.
- `appointment_booked` goal on `created` when a phone or email is present.
- Calendar triggers on `created` and `cancelled` only. A reschedule updates
  the busy block and the webhook flow, and does not fire `event_created` again.

The test button writes a sample cancellation titled "Setmore test" and deletes
it. It does not start an AiFlow or text anyone.

This path does not write booking-ledger claims. The coworker cannot move a
Setmore appointment on Google.

## Free: calendar feed

Paste an `https://` or `webcal://` iCal URL. `webcal://` is stored as
`https://`. The URL must be a public host. Private, loopback, link-local,
and metadata addresses are refused, including after DNS, in IPv4-mapped
IPv6 form (`::ffff:127.0.0.1`, `::ffff:7f00:1`), and for site-local
`fec0::/10`. Every redirect is checked again (3 redirects max, 10 second
timeout, 2MB cap).

A sweep runs every 15 minutes (`edge-setmore-ical-sweep`, 25 feeds per pass,
stalest first). A feed is stamped as fetched before its blocks are replaced,
so one slow feed cannot stay at the front of the queue. At most 1000 events
are stored. Visits that have not ended are kept first, soonest first. Older
visits fill whatever room is left. The previous iCal rows and the new set
are replaced in one transaction (`replace_setmore_ical_blocks`), so a failed
write leaves the previous busy times in place. A repeated event id is stored
once per start time, so one duplicate cannot reject the whole write. Saving
a URL fetches it immediately. A failed fetch, or a body that contains events
we cannot place, keeps the previous blocks. An empty calendar replaces them.
Slot search reads the table only. The public booking page subtracts these
blocks in platform mode too (no Google or Microsoft calendar). An unread
Setmore list refuses slots.

Setmore's own feed can lag an hour or more. Our poll can add another 15
minutes. Use the Zapier webhook when busy time has to block slots within
minutes.

## Pro

`setmore_connections` stores one encrypted refresh token per business, plus
optional default service and staff keys. The access token is cached in the
server process and is not written down. RLS is on with no policies. Only the
service role can read the table. The public dashboard payload has
`has_refresh_token` and never the token.

Booking order: Vagaro, then Acuity, then Cal.com, then Setmore Pro, then
native Google or Outlook. A connected Setmore account is a real book:
`calendar_find_slots`, `calendar_book_appointment`, reschedule, and cancel
call the Setmore API. The result carries `eventId` and `provider: "setmore"`,
so the booking ledger, goals, waitlist, and the team-calendar mirror run.
A saved booking-page URL is still link-only, and only when Pro is not the
winning book. The built-in booking page refuses while Setmore Pro is the
winning book, the same way it refuses for Vagaro.

The live busy read, when the flag is on and a row is active, is folded into
the same merge the Zapier and iCal blocks use. A failed live read marks the
window incomplete so an unread appointment cannot become an open slot. Slot
search on the Setmore book itself uses the slots API and does not depend on
that merge. Calendar-trigger polling does not list Setmore appointments,
because the coworker tools already create them and a poll would double-fire.

This slice does not search Setmore by attendee for the outreach precheck.
Bookings the coworker creates are still on the ledger, which blocks a second
tool booking for the same person and time.

### Approval

Setmore Pro accounts request API access by emailing api@setmore.com with the
owner's name, the email on the Setmore account, and the use case (a coworker
that books, moves, and cancels appointments, and reads services, staff, and
open times). There is no sandbox. Setmore recommends a separate Setmore
account for trials. Docs live on the Setmore developers page after approval.
Rate limits exist. The client paths are constants in `src/lib/setmore/client.ts`
so the first approved merchant can adjust them:

- Host `https://developer.setmore.com/api/v1` (`SETMORE_API_BASE_URL` overrides it)
- Refresh `GET /o/oauth2/token?refreshToken=`
- Access token read from `data.token.access_token`, then `data.access_token`, then a top-level `access_token`
- Services `GET /bookingapi/services`
- Staff `GET /bookingapi/staffs`
- Slots `POST /bookingapi/slots`
- Create customer `POST /bookingapi/customer/create`
- Create appointment `POST /bookingapi/appointment/create`
- Reschedule `PUT /bookingapi/appointments/{key}`
- Cancel `DELETE /bookingapi/appointments/{key}`
- List appointments `GET /bookingapi/appointments`

### Env

- `SETMORE_PRO_ENABLED=true` turns the dashboard form, the resolver, and the client on. Any other value, including unset, keeps Pro dormant. The id probe does not touch the database while the flag is off.
- `SETMORE_API_BASE_URL` optional. Default `https://developer.setmore.com/api/v1`.
- `INTEGRATIONS_ENCRYPTION_KEY` encrypts the refresh token, same as other integration secrets.

While the flag is off, saving a connection returns an error and the card keeps the static Pro explanation. No live tenant data is written by shipping this code.

## What an owner does

1. Integrations, Setmore, paste the booking page, save.
2. Optional: turn off the built-in booking page.
3. Optional: in Zapier, POST appointment triggers to the webhook URL. Press
   "Send a test event" first.
4. Optional: paste the iCal feed when a lag of an hour or more is acceptable.
5. Pro, after Setmore approves API access and the platform flag is on: paste
   the refresh token, and optional service and staff keys, then connect.
   Disconnect removes the row. Until that flag is on, there is nothing to paste.
