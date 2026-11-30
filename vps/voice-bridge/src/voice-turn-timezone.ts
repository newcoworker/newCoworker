/**
 * The clock one voice call speaks on.
 *
 * The caller is either a recipient (a customer or lead calling in) or
 * staff (the owner or a team member calling their own line). The two
 * audiences resolve differently, and the resolver in timezone.ts owns
 * that order; this helper only maps the call to an audience:
 *
 * Recipient: contact, then location, then business. A teammate zone
 * never decides a recipient clock.
 * Staff: team member, then location, then business. A contact zone
 * never decides a staff clock.
 *
 * No location is known on a voice call yet, so callers pass null there
 * and the chain falls through to the business zone, the same posture as
 * the SMS turn helper. Null out means nothing resolved; the caller falls
 * back to the UTC date line.
 *
 * Kept dependency-free in its own module so repo-root tests and typecheck
 * can import it without the bridge's runtime deps (@google/genai, ws)
 * that are only installed on the VPS.
 */
import { resolveTimezone } from "./timezone.js";

export type VoiceTurnTimezoneInput = {
  /** True when the caller is the owner or a team member (callerIdentity). */
  isStaff: boolean;
  /** contacts.timezone for the caller, recipient calls only. */
  contactTimezone?: string | null;
  /** ai_flow_team_members.timezone for the caller, staff calls only. */
  teamMemberTimezone?: string | null;
  /** business_locations.timezone for the call's location, when one is known. */
  locationTimezone?: string | null;
  /** businesses.timezone, the fallback for every call. */
  businessTimezone?: string | null;
};

export function resolveVoiceTurnTimezone(input: VoiceTurnTimezoneInput): string | null {
  return resolveTimezone({
    audience: input.isStaff ? "staff" : "recipient",
    contactTimezone: input.contactTimezone,
    teamMemberTimezone: input.teamMemberTimezone,
    locationTimezone: input.locationTimezone,
    businessTimezone: input.businessTimezone
  }).zone;
}
