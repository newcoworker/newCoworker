/**
 * A claim only means ownership. It never confirms the teammate spoke with
 * the lead.
 *
 * Two different route_to_team steps share the 1/2 reply mechanic:
 * - A CLAIM OFFER asks the teammate to take the lead ("Reply 1 to claim
 *   it, 2 to pass"). A "1" there, bare or named ("1, <name>"), only ever
 *   sets ownership.
 * - A SPOKE CHECK asks whether they already spoke ("Did you speak with
 *   them yet? Reply 1 for yes, 2 for no"). A "1" there answers that
 *   question yes, bare with one lead pending or named ("1, <name>") to
 *   pick which lead when several spoke checks are pending at once. The
 *   name is a lead picker, not a claim form: with more than one pending
 *   lead a bare "1" is rejected as ambiguous and the webhook asks for
 *   "1, <name>", so treating that required follow-up as ownership only
 *   would make a multi-lead spoke confirmation impossible (PR #2599
 *   round 2).
 *
 * The Dec 25 2026 incident sat between the two: a spoke check whose
 * unclaimed-reminder ladder sent the generic claim copy ("still
 * unclaimed... Reply '1, <name>' to claim this one"), so the teammate
 * answered a claim invitation and the owner was told she had confirmed
 * they spoke. The fix is in what each step ASKS: spoke-check reminders
 * repeat the spoke question and never invite a claim (offer_reminders.ts,
 * kind "spoke_check"), the ambiguity prompt for pending spoke checks uses
 * spoke wording (offer_identity.ts), and a claim offer whose claimed
 * template asserts "confirmed they spoke" gets the neutral claimed line
 * instead, because nobody was asked whether they spoke.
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
 * offer asking whether they spoke is the tell, and only that: a claim
 * offer stays a claim offer even when its claimed notice overstates the
 * outcome, because the teammate was never asked the spoke question.
 */
export function isSpokeCheckStep(templates: SpokeCheckTemplates): boolean {
  const offer = templates.offerTemplate ?? "";
  if (/\bdid you speak\b/i.test(offer)) return true;
  return /\bhave you spoken\b/i.test(offer);
}

/**
 * Does the claimed notice assert the teammate confirmed they spoke? True
 * on a spoke check (where a "1" makes it true) and on a claim offer whose
 * template over-claims (where it must not be sent).
 */
export function claimedTemplateAssertsSpoke(templates: SpokeCheckTemplates): boolean {
  const claimed = templates.claimedNotifyTemplate ?? "";
  return /\bconfirmed they spoke\b/i.test(claimed);
}

export type ClaimOutcome = {
  /** The reply answers the spoke question yes. Spoke-check steps only. */
  spokeConfirmed: boolean;
  /**
   * Send the neutral claimed line instead of the flow's claimed template.
   * True whenever the template would overstate what happened: a late claim
   * (the existing rule) or a claim offer whose claimed template asserts
   * they spoke when nobody was asked.
   */
  neutralNotice: boolean;
  /**
   * Leave claimed_agent = "none" even though ownership was claimed, so
   * steps gated on "nobody confirmed spoke yet" still run. Only a claim
   * offer with a spoke-asserting claimed template: a late claim ends the
   * run instead, and an ordinary claim sets claimed_agent exactly as
   * before.
   */
  claimedAgentIsNone: boolean;
};

/**
 * What a "1" reply means, given the step it answered. The reply FORM
 * (bare vs named) never changes the meaning: the name only picks which
 * lead when several are pending, so "1, Jane" on a spoke check is the
 * same yes as a bare "1", and "1, Jane" on a claim offer is the same
 * ownership claim as a bare "1".
 */
export function decideClaimOutcome(args: {
  /** The step's offer asks whether they spoke (isSpokeCheckStep). */
  spokeCheck: boolean;
  /** The claimed template asserts "confirmed they spoke". */
  claimedAssertsSpoke: boolean;
  /** The reply named the lead ("1, <name>") to pick which one. */
  namedClaim: boolean;
  /** The offer had already lapsed when the reply arrived. */
  lateClaim: boolean;
}): ClaimOutcome {
  void args.namedClaim;
  if (args.lateClaim) {
    return { spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: false };
  }
  if (args.spokeCheck) {
    return { spokeConfirmed: true, neutralNotice: false, claimedAgentIsNone: false };
  }
  if (args.claimedAssertsSpoke) {
    return { spokeConfirmed: false, neutralNotice: true, claimedAgentIsNone: true };
  }
  return { spokeConfirmed: false, neutralNotice: false, claimedAgentIsNone: false };
}
