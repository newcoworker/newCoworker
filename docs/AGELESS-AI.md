# Ageless AI

Ageless AI is RepeatMD's before-and-after selfie app. A clinic visitor uploads a photo, sees a score and a simulated result, and leaves a phone number or email. The coworker files that person as a contact tagged `Ageless AI` and starts the normal lead follow-up.

This is a per-business integration. There is no global flag. The first customer who asked for it is Scar Fairy (Selena Breed). Her existing lead flow stays pinned to `facebook_lead_ads` and stays off. See `docs/tenants/scar-fairy.md`. Do not widen that flow for these leads: its SMS quotes Meta bundle prices, and the booking link is still a Vagaro placeholder.

## What is public (October 2026)

There is no public REST reference. `docs.ageless.ai`, `developer.ageless.ai`, and `api.ageless.ai` are not published developer docs.

What is public:

- The Zapier app slug is `ageless-ai`. Auth type is "other". Zapier does not document a base URL, a header name, OAuth, or an API key scheme.
- Instant triggers: New Contact (`newPatientContact`) and Booking Request (`bookingRequest`).
- One write: Update Client Status (`update_client_status`). It requires a status plus at least one of phone, assessment id (`assessmentRef`), or client id (`clientRef`). Optional fields named in public Zapier copy: appointment date/time, next appointment date, spend, city, date of birth.
- A third-party directory (startups.studio) describes the New Contact payload as `contact_id`, `name`, `email`, and `phone`. That list is inferred, not an official sample.
- Keragon's directory also mentions wellness-image and after-image triggers. No request schema is published.
- Aesthetic Record's help page (24 Aug 2026) is the reverse direction. The clinic generates a Leads API key (Accelerator plan) and pastes it into the Ageless portal. Ageless then shows the clinic: name, email, phone, assessment date, concerns, goals, treatment experience, previous treatments, recommended treatments, photos, and a questionnaire PDF.
- RepeatMD's 25 Mar 2026 blog is product marketing (selfie try-on, a 1 to 5 score, outreach). It is not an API.
- Knit has no Ageless connector.
- PerfectCorp's face APIs are a different product and are not used here.

`PUBLISHED_AGELESS_API` in `src/lib/ageless/catalog.ts` stays null on every field until the portal documents them. `listAgelessContacts` returns `api_unpublished` and does not call the network while any required field is null. A saved key cannot be sent to a guessed host.

## What is built

| Piece | Where |
| --- | --- |
| Connection row | `ageless_connections` (one per business, service role only, RLS on, no end-customer columns) |
| Integrations card | `/dashboard/integrations/ageless` |
| API key | Optional. Encrypted with the same helper as other integration secrets. Empty paste keeps the stored key. Webhook-only connect is valid. |
| API base URL | Optional. Public https only. Private hosts, bare IPs, userinfo, query strings, and hashes are rejected. |
| Webhook token | Minted by us. Not an Ageless credential. Gates `POST /api/webhooks/ageless?business=<uuid>&token=<secret>`. A matching `Authorization: Bearer` or `x-ageless-webhook-token` is the same secret. Two different secrets at once are rejected. |
| Ingest | Phone, else email, becomes the contact key. Tag `Ageless AI` is added. `lead_source`, display name, and email fill only when empty. `processWebhookFlowEvent` runs with source `ageless_ai`. `contact_created` and `tag_changed` use the same hook as the CSV importer. The contact is written even when no flow matches. |
| Poll | `POST /api/internal/ageless-poll` with `Authorization: Bearer <INTERNAL_CRON_SECRET>`. Not scheduled. A timer would only stamp `api_unpublished`. The first poll, and any poll with no cursor, looks back 24 hours. |

The parser accepts the public field names (contact id, client id, client ref, name, first and last name, phone, email, assessment id, concerns, goal, treatments, score, https photo URL) case-insensitively. That is enough to file a Zapier-like POST today. It is not a claim that Ageless sends that JSON.

A flow pinned to another source, such as Meta lead ads, does not run for these leads. An enabled webhook flow with no source pin, or a pin of `ageless_ai`, does.

## Still needed from the Ageless developer portal

These are `AGELESS_PORTAL_GAPS`. The card lists the same items. Polling stays off until the first five are filled into `PUBLISHED_AGELESS_API` and the business has saved a key and a base URL.

1. API base URL.
2. Auth header name.
3. Auth prefix (an empty prefix means "send the raw key". Null means unknown).
4. List-contacts path.
5. Updated-since query parameter name.
6. A sample JSON body for New Contact and for Booking Request, including the phone, email, contact id, assessment id, concerns, goal, treatments, score, and photo URL field names.
7. Whether Ageless can POST to our webhook URL, and how it signs the request. Until that exists, the owner pastes our URL into Ageless if the portal has a destination field, or a bridge posts it.

Also useful once those exist, and not required to file the first webhook: an account or location id if one key covers more than one brand, the rate limit, and the pagination shape.

Selena (or Ageless) still has to put us in that portal, or send the seven items above. She also still owes the Scar Fairy follow-up spec before that tenant's flow should text these leads.
