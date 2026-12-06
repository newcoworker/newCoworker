---
name: platform-timezone-model
description: Contact, location, and teammate IANA zones. Recipient clocks never use the employee zone. Quiet hours fail closed when the zone will not resolve.
metadata:
  type: project
---

`businesses.timezone` is the business default. Three more places can name an IANA zone, all nullable:

- `contacts.timezone` plus `contacts.timezone_source` (`owner`, `contact_said`, `address`, `area_code`, `location`, `import`). The source is why the zone was stored. It is not the runtime order.
- `business_locations` (id, business_id, name, timezone, address, hours jsonb). RLS on, no policies, service role only, same posture as `booking_pages`. Unique name per business, case-insensitive.
- `ai_flow_team_members.timezone`. That person's own schedule, offer window, and staff alerts.

`contacts` is residency-moved, so `vps/data-api/schema.sql` carries `timezone`, `timezone_source`, and `contacts_timezone_source_check`. A full client redeploy (not a voice-bridge-only redeploy) is what installs that schema on a box. `business_locations` and the teammate column stay central.

Runtime order, in `supabase/functions/_shared/timezone.ts` (`resolveTimezone`, with a byte-identical voice-bridge copy). Call sites still pass the zone stored on the step until the worker is wired:

- Recipient (texts, calls, quiet hours): contact, then location, then business. The teammate zone is never consulted.
- Staff (schedules, offer windows, staff alerts): team member, then location, then business.

A step zone may be omitted or the sentinel `recipient` (resolve at run time). A step literal is the location-level default: a known contact zone beats it, and an author lock (`lockTimezone` on send_sms quietHours) is opt-in, default off, set on no existing flow. An unresolvable zone fails closed on the contact gates: `smsQuietDecision` and `timeWindowDecision` defer one hour (`UNRESOLVED_ZONE_DEFER_MS`) and try again. Contact-clock inference is built (`supabase/functions/_shared/ai_flows/contact_timezone.ts`): a stored owner/contact_said zone is never overwritten; otherwise the lead address, then the NANP area code (701 spans Chicago and Denver, southwestern ND is Mountain), infers the zone, and a unique result persists with its source. A multi-zone result (812 covers Indiana ET and CT) is never persisted and never picks one zone: the quiet-hours decision defers when any candidate zone is inside quiet hours, the intersection of the candidates' allowed windows, and never falls through to the clinic or business clock while the area code is known.

The clinic sheet targets live in `clinic_sheet_targets`, one row per tab,
pointing at `business_locations`, so each sheet carries its clinic's wall
clock (Dane America/Los_Angeles, the other two America/New_York). The
poller and the push webhook read that table and hand the flow
`clinic_location_id` and `clinic_timezone` with each new patient. The live
BA Fitness flow still keys its s_clinic branch off `clinic_name`; wiring it
to the location row is a follow-up. Do not add Weight Loss Champion in the
timezone work.
