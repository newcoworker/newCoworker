/**
 * A claim only means ownership. It never confirms the teammate spoke with
 * the lead.
 *
 * The spoke check is a route_to_team step that reuses the claim mechanic:
 * its offer asks "Did you speak with them yet? Reply 1 = YES", so a bare
 * "1" answering that question sets claimed_agent and the claimed notice
 * reads "confirmed they spoke with ...". That overload broke on Dec 25
 * 2026: the step's unclaimed-reminder ladder sent the generic claim copy
 * ("still unclaimed... Reply '1, <name>' to claim this one"), the teammate
 * replied with the named claim form, and the owner was told she had
 * confirmed they spoke. She had only claimed ownership.
 *
 * Two rules keep the meanings apart:
 * - A spoke-check reminder repeats the spoke question and never invites a
 *   claim (offer_reminders.ts, kind "spoke_check").
 * - A named claim reply ("1, <name>") on a spoke-check step sets ownership
 *   only: the owner notice is the neutral claimed line, and claimed_agent
 *   stays "none" so the flow's not-reached-yet follow-up (the weekly AI
 *   calls gated on claimed_agent = "none") still runs. Only a bare "1"
 *   answering the spoke question confirms spoke.
 *
 * Pure and dependency-free so vitest can pin every combination.
 */

/** The templates that identify a route_to_team step. */
export type SpokeCheckTemplates = {
  offerTemplate?: string;
  claimedNotifyTemplate?: string;
};

/**
 * Is this route_to_team step a spoke check rather than a claim offer? The
 * offer asking whether they spoke, or a claimed notice asserting they
 * confirmed they spoke, is the tell: on such a step a "1" is an answer
 * about a conversation, not just a claim, so the named claim form must
 * not be read as that answer.
 */
export function isSpokeCheckStep(templates: SpokeCheckTemplates): boolean {
  const offer = templates.offerTemplate ?? "";
  if (/\bdid you speak\b/i.test(offer)) return true;
  if (/\bhave you spoken\b/i.test(offer)) return true;
  const claimed = templates.claimedNotifyTemplate ?? "";
  return /\bconfirmed they spoke\b/i.test(claimed);
}

export type ClaimOutcome = {
  /** The reply answers the spoke question yes. Bare "1" on a spoke check only. */
  spokeConfirmed: boolean;
  /**
   * Send the neutral claimed line instead of the flow's claimed template.
   * True whenever the template would overstate what happened: a late claim
   * (the existing rule) or a named claim on a spoke check.
   */
  neutralNotice: boolean;
  /**
   * Leave claimed_agent = "none" even though ownership was claimed, so
   * steps gated on "nobody confirmed spoke yet" still run. Only a named
   * claim on a live spoke check: a late claim ends the run instead, and an
   * ordinary claim sets claimed_agent exactly as before.
   */
  claimedAgentIsNone: boolean;
};

/** What a claim reply means, given the step it answered and its form. */
export function decideClaimOutcome(args: {
  spokeCheck: boolean;
  /** The reply named the lead ("1, <name>"), the claim form. */
  namedClaim: boolean;
  /** The offer had already lapsed when the reply arrived. */
  lateClaim: boolean;
}): ClaimOutcome {
  if (args.lateClaim) {
    return { spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: false };
  }
  if (args.spokeCheck && args.namedClaim) {
    return { spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: true };
  }
  if (args.spokeCheck) {
    return { spokeConfirmed: true, neutralNotice: false, claimedAgentIsNone: false };
  }
  return { spokeConfirmed: false, neutralNotice: false, claimedAgentIsNone: false };
}
