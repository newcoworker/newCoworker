# Setmore

Any tenant can use Setmore. Nothing here writes a live tenant row. The first
business this was built for is Scar Fairy
(`6cc2d7ba-a007-49d4-93a4-586967e147f1`). Do not hardcode that id.

Free tier is on for every business. Pro (a real Setmore book inside the
conversation) stays off until Setmore approves API access. Setmore has no
sandbox. The gate, when Pro ships, is the env var `SETMORE_PRO_ENABLED`.

A connected Vagaro, Acuity, or Cal.com book stays in charge even when a
Setmore link is saved. The Setmore link wins over Google, Microsoft, CalDAV,
Calendly, and no calendar. Clearing the link returns booking to the previous
calendar.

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

## Pro, not in this release

A later change adds `setmore_connections` (encrypted refresh token), a client
under `src/lib/setmore/` for services, staff, slots, and create, reschedule,
and cancel, and a place in the booking order after Cal.com and before native
Google. It stays dormant until `SETMORE_PRO_ENABLED` is set and Setmore has
issued credentials. Tests mock HTTP. There is no sandbox to call.

## What an owner does

1. Integrations, Setmore, paste the booking page, save.
2. Optional: turn off the built-in booking page.
3. Optional: in Zapier, POST appointment triggers to the webhook URL. Press
   "Send a test event" first.
4. Optional: paste the iCal feed when a lag of an hour or more is acceptable.
5. Pro: nothing to connect until Setmore approves API access.
