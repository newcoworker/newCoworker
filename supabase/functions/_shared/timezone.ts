/**
 * One IANA check, and the clock a send or a staff alert should use.
 *
 * Next and the edge workers import this file. The voice bridge cannot, so
 * vps/voice-bridge/src/timezone.ts is a byte-identical copy. The lockstep
 * test in tests/timezone-resolve.test.ts fails if they drift.
 *
 * Recipient (a customer or patient): contact, then location, then business.
 * Staff (a schedule, an offer window, a staff alert): team member, then
 * location, then business. A teammate zone is never a recipient clock.
 *
 * A step-authored literal IANA zone is the LOCATION-level default: it sits
 * below a known contact zone and above the location row, so a flow that
 * hardcodes a zone (a Denver quiet-hours window) never beats the lead's own
 * clock. An author lock (explicitLocked) is opt-in, default off, and no
 * existing flow sets one. Blank or "recipient" means resolve. An explicit
 * name Intl will not accept does not fall through to a different clock,
 * unless a known contact zone exists, which beats a literal that is not
 * a zone at all.
 */

/** Step and trigger sentinel: resolve a clock instead of using a fixed zone. */
export const RECIPIENT_TIMEZONE = "recipient";

export type TimezoneAudience = "recipient" | "staff";

export type ResolvedTimezoneSource =
  | "explicit"
  | "contact"
  | "team_member"
  | "location"
  | "business"
  | "unresolved";

export type ResolvedTimezone = {
  zone: string | null;
  source: ResolvedTimezoneSource;
};

export type ResolveTimezoneInput = {
  audience: TimezoneAudience;
  /**
   * Step or trigger zone. A real IANA name is the location-level default:
   * it beats the location row and the business, but not a known contact
   * zone (recipient) or team member zone (staff is unchanged: the literal
   * still wins there). Blank or "recipient" resolves. Anything else that
   * is not a zone stays unresolved.
   */
  explicit?: string | null;
  /**
   * Opt-in author lock: when true, a valid literal wins over the contact
   * zone, the old behavior. Default off, and no existing flow sets it.
   * Only meaningful for the recipient audience.
   */
  explicitLocked?: boolean;
  contactTimezone?: string | null;
  teamMemberTimezone?: string | null;
  locationTimezone?: string | null;
  businessTimezone?: string | null;
};

/**
 * True when `tz` is an IANA name Intl can format with. Does not trim:
 * a caller that stores the original string must not start accepting padding.
 */
export function isValidIanaTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Trimmed IANA name, or null. "recipient" is the resolve sentinel, not a zone. */
export function normalizeIanaTimezone(tz: string | null | undefined): string | null {
  if (typeof tz !== "string") return null;
  const trimmed = tz.trim();
  if (!trimmed || trimmed.toLowerCase() === RECIPIENT_TIMEZONE) return null;
  return isValidIanaTimezone(trimmed) ? trimmed : null;
}

function firstZone(
  candidates: ReadonlyArray<{ zone: string | null | undefined; source: ResolvedTimezoneSource }>
): ResolvedTimezone {
  for (const candidate of candidates) {
    const zone = normalizeIanaTimezone(candidate.zone);
    if (zone) return { zone, source: candidate.source };
  }
  return { zone: null, source: "unresolved" };
}

export function resolveTimezone(input: ResolveTimezoneInput): ResolvedTimezone {
  const raw = typeof input.explicit === "string" ? input.explicit.trim() : "";
  if (raw && raw.toLowerCase() !== RECIPIENT_TIMEZONE) {
    const zone = normalizeIanaTimezone(raw);
    if (!zone) {
      // A named clock we cannot use never falls through to a different
      // clock, unless a known contact zone exists: the literal is not a
      // zone at all, so the contact is the only valid clock on the run.
      if (input.audience === "recipient") {
        const contact = normalizeIanaTimezone(input.contactTimezone);
        if (contact) return { zone: contact, source: "contact" };
      }
      return { zone: null, source: "unresolved" };
    }
    // A locked literal wins, the old behavior, opt-in only.
    if (input.explicitLocked === true) return { zone, source: "explicit" };
    if (input.audience === "recipient") {
      // A step literal is the location-level default: the contact beats it.
      const contact = normalizeIanaTimezone(input.contactTimezone);
      if (contact) return { zone: contact, source: "contact" };
      return { zone, source: "explicit" };
    }
    return { zone, source: "explicit" };
  }
  if (input.audience === "staff") {
    return firstZone([
      { zone: input.teamMemberTimezone, source: "team_member" },
      { zone: input.locationTimezone, source: "location" },
      { zone: input.businessTimezone, source: "business" }
    ]);
  }
  return firstZone([
    { zone: input.contactTimezone, source: "contact" },
    { zone: input.locationTimezone, source: "location" },
    { zone: input.businessTimezone, source: "business" }
  ]);
}
