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

A step zone may be omitted or the sentinel `recipient` (resolve at run time). An explicit IANA name still wins. `smsQuietDecision` and `timeWindowDecision` fail closed on an unresolvable zone: they defer one hour (`UNRESOLVED_ZONE_DEFER_MS`) and try again. A malformed clock still means there is no window. Offer deadlines stay fail-open so a bad zone does not erase a staff claim timer. Area-code inference is the lowest-confidence source and is not built yet. When it is, a send that used it may go out only in the overlap of the inferred window and the location window.

The clinic sheet targets live in `clinic_sheet_targets`, one row per tab,
pointing at `business_locations`, so each sheet carries its clinic's wall
clock (Dane America/Los_Angeles, the other two America/New_York). The
poller and the push webhook read that table and hand the flow
`clinic_location_id` and `clinic_timezone` with each new patient. The live
BA Fitness flow still keys its s_clinic branch off `clinic_name`; wiring it
to the location row is a follow-up. Do not add Weight Loss Champion in the
timezone work.
