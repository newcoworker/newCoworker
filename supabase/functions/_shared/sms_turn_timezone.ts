/**
 * The clock one SMS turn speaks on.
 *
 * The texter is either a recipient (a customer or lead texting in) or
 * staff (the owner or a team member texting their own line). The two
 * audiences resolve differently, and the resolver in timezone.ts owns
 * that order; this helper only maps the turn to an audience:
 *
 * Recipient: contact, then location, then business. A teammate zone
 * never decides a recipient clock.
 * Staff: team member, then location, then business. A contact zone
 * never decides a staff clock.
 *
 * An inbound SMS job carries no location yet, so callers pass null
 * there and the chain falls through to the business zone. Null out
 * means nothing resolved; the caller falls back to the UTC date line.
 */
import { resolveTimezone } from "./timezone.ts";

export type SmsTurnTimezoneInput = {
  /** True when the texter is the owner or a team member (job.staff_kind). */
  isStaff: boolean;
  /** contacts.timezone for the texter, recipient turns only. */
  contactTimezone?: string | null;
  /** ai_flow_team_members.timezone for the texter, staff turns only. */
  teamMemberTimezone?: string | null;
  /** business_locations.timezone for the turn's location, when one is known. */
  locationTimezone?: string | null;
  /** businesses.timezone, the fallback for every turn. */
  businessTimezone?: string | null;
};

export function resolveSmsTurnTimezone(input: SmsTurnTimezoneInput): string | null {
  return resolveTimezone({
    audience: input.isStaff ? "staff" : "recipient",
    contactTimezone: input.contactTimezone,
    teamMemberTimezone: input.teamMemberTimezone,
    locationTimezone: input.locationTimezone,
    businessTimezone: input.businessTimezone
  }).zone;
}
