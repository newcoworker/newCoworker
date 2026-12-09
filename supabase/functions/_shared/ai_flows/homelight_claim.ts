/**
 * HomeLight call-mode claim confirmation.
 *
 * A claim click is not proof. The claim counts once HomeLight's claim call
 * reaches us (an inbound call from +14159851909 during this run) or the page
 * shows the referral already claimed by this account's owner. After that
 * call, the flow re-reads the page instead of clicking Claim again. The skip
 * applies only to a HomeLight claim step. An unlinked call counts only
 * after this run's own claim click, so another lead's ring cannot cancel it.
 */

/** HomeLight's caller id on the claim call. */
export const HOMELIGHT_CLAIM_FROM_E164 = "+14159851909";

/**
 * The claim_state value the rest of the HomeLight flow already treats as
 * "we have it" (text sent, or Claimed By this team).
 */
export const HOMELIGHT_CLAIM_CONFIRMED = "claim message sent";

/**
 * Run var that is "yes" only when the HomeLight PORTAL showed the claim.
 * `claim_state` stays the routing flag the flows already key on, and an
 * inbound HomeLight robot call sets it too, but a call reaching us is not
 * the portal confirming: the robot can ring the seller's voicemail and the
 * referral stay unclaimed. Anything an owner or the team reads as "the claim
 * is confirmed" must come from this var, never from `claim_state` alone.
 */
export const HOMELIGHT_PORTAL_CONFIRMED_VAR = "claim_portal_confirmed";

export type ClaimConfirmReason = "inbound_call" | "claimed_by_owner";

/**
 * The page names this account's owner as the claimer. "already claimed by
 * another agent" is a different sentence and does not match. A header such
 * as "New Referral for Amy" does not match either: the words "claimed by"
 * have to be there.
 */
export function pageAlreadyClaimedByOwner(pageText: string, ownerName: string): boolean {
  const tokens = ownerName
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.replace(/[^a-z'-]/g, ""))
    .filter((token) => token.length >= 3);
  if (tokens.length === 0 || !pageText.trim()) return false;
  const last = tokens[tokens.length - 1];
  // The overlay on the referral we just opened. A list does not use this sentence.
  const already = new RegExp(`already claimed by[^\\n.]{0,80}\\b${last}\\b`, "i");
  if (already.test(pageText)) return true;
  // "Claimed By: <owner>" is one column on every row of the referrals list.
  // Another lead's row is not proof this referral is ours. A single-referral
  // page has no list, so that column there is this lead.
  const rows = pageText.match(/data-test=["']referralsList-row["']/g);
  if (rows && rows.length > 1) return false;
  const claimed = new RegExp(`claimed by:?\\s*[^\\n.]{0,80}\\b${last}\\b`, "i");
  return claimed.test(pageText);
}

/**
 * The portal itself shows the claim only when the page names this account's
 * owner as the claimer. The extracted claim_state is NOT evidence: it can be
 * the routing value an earlier inbound HomeLight robot call set, kept by a
 * fillOnlyEmpty re-read of a page that shows no claim at all (a list, an
 * error page, a referral another agent claimed). A call alone, and a stale
 * value, never count as the portal confirming.
 */
export function portalShowsClaim(args: {
  pageText: string;
  ownerName: string;
}): boolean {
  return pageAlreadyClaimedByOwner(args.pageText, args.ownerName);
}

/**
 * The call wins over a button that is still on the page, for ROUTING only
 * (the flow stops clicking Claim again and re-reads the page). The owner
 * line wins over a model answer of NOT CONFIRMED. Otherwise the extracted
 * state is left alone. `portalConfirmed` is the separate, honest answer to
 * "did the HomeLight portal confirm it": a call alone never sets it.
 */
export function confirmClaimState(args: {
  claimState: string;
  pageText: string;
  ownerName: string;
  inboundClaimCall: boolean;
}): { state: string; reason: ClaimConfirmReason | null; portalConfirmed: boolean } {
  const portalConfirmed = portalShowsClaim({ pageText: args.pageText, ownerName: args.ownerName });
  if (args.inboundClaimCall) {
    return { state: HOMELIGHT_CLAIM_CONFIRMED, reason: "inbound_call", portalConfirmed };
  }
  if (pageAlreadyClaimedByOwner(args.pageText, args.ownerName)) {
    return { state: HOMELIGHT_CLAIM_CONFIRMED, reason: "claimed_by_owner", portalConfirmed };
  }
  return { state: args.claimState, reason: null, portalConfirmed };
}

/**
 * A HomeLight claim click, not Clever's Accept and not a portal navigation
 * whose label happens to contain "claim". The id is claim, claim_click,
 * claim_again, and the same family. A stored integration label must name
 * HomeLight. A step with no label still qualifies by id, because the live
 * HomeLight steps are named that way.
 */
export function isHomeLightClaimClick(step: {
  id?: string | null;
  type?: string | null;
  integrationLabel?: string | null;
}): boolean {
  if (step.type !== "browse_action") return false;
  const id = (step.id ?? "").trim();
  if (!/^claim([_-]|$)/i.test(id)) return false;
  const label = (step.integrationLabel ?? "").trim();
  if (label && !/homelight/i.test(label)) return false;
  return true;
}

/**
 * A HomeLight claim call counts for this run when it is from HomeLight, it
 * started at or after the run, and it belongs to this run.
 *
 * A call already linked to this run counts. A call linked to another run
 * does not. An unlinked call counts only at or after this run's Claim click
 * (`clickedAt`). That instant is when the renderer dispatched the click, not
 * when the HTTP response came back: the claim call lands in between. A ring
 * during login, before the click, can belong to a different lead.
 */
export function inboundClaimCallCounts(args: {
  fromE164?: string | null;
  createdAt?: string | null;
  runStartedAt: string;
  linkedRunId?: string | null;
  runId: string;
  /** When this run dispatched its own claim click. Empty means it has not. */
  clickedAt?: string | null;
}): boolean {
  if ((args.fromE164 ?? "") !== HOMELIGHT_CLAIM_FROM_E164) return false;
  if (!args.createdAt || args.createdAt < args.runStartedAt) return false;
  if (args.linkedRunId && args.linkedRunId !== args.runId) return false;
  if (args.linkedRunId === args.runId) return true;
  const clickedAt = (args.clickedAt ?? "").trim();
  if (!clickedAt) return false;
  // Parse both. A database timestamptz (`+00:00`) and `toISOString()` (`Z`)
  // are the same instant and must not lose to a character comparison.
  const createdMs = Date.parse(args.createdAt);
  const clickedMs = Date.parse(clickedAt);
  if (Number.isNaN(createdMs) || Number.isNaN(clickedMs)) return false;
  return createdMs >= clickedMs;
}

/**
 * The instant this run's Claim click was dispatched.
 *
 * `actionStartedAt` is the last click the renderer dispatched. An older
 * container omits it. The anchor is then when we sent the render, which still
 * includes login, and a container redeploy is what removes that overlap. The
 * HTTP return is not an anchor: HomeLight's claim call arrives after the click
 * and before that response, so a stamp taken on return would drop it.
 */
export function claimClickAnchor(args: {
  actionStartedAt?: string | null;
  renderSentAt?: string | null;
}): string {
  const reported = (args.actionStartedAt ?? "").trim();
  if (reported && !Number.isNaN(Date.parse(reported))) return reported;
  const sent = (args.renderSentAt ?? "").trim();
  if (sent && !Number.isNaN(Date.parse(sent))) return sent;
  return "";
}

/**
 * Stamp only when every planned action finished. The last click is then the
 * claim control. A prefix click that lands while the claim control misses is
 * not this run's claim, and an unlinked ring after that prefix must not
 * confirm the lead or skip a later Claim click.
 */
export function claimClickStamp(args: {
  actionsCompleted: number;
  actionsPlanned: number;
  actionStartedAt?: string | null;
  renderSentAt?: string | null;
}): string {
  if (!(args.actionsCompleted >= args.actionsPlanned) || args.actionsPlanned < 1) return "";
  return claimClickAnchor(args);
}

/**
 * After this run's HomeLight claim call has reached us, do not click Claim
 * or Call me again. Clever's Accept step is not this click. The next browse
 * re-reads the page.
 */
export function skipClaimClickAfterInboundCall(
  step: {
    id?: string | null;
    type?: string | null;
    integrationLabel?: string | null;
  },
  inboundClaimCall: boolean
): boolean {
  return inboundClaimCall && isHomeLightClaimClick(step);
}
