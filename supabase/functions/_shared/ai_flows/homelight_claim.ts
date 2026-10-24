/**
 * HomeLight call-mode claim confirmation.
 *
 * A claim click is not proof. The claim counts once HomeLight's claim call
 * reaches us (an inbound call from +14159851909 during this run) or the page
 * shows the referral already claimed by this account's owner. After that
 * call, the flow re-reads the page instead of clicking Claim again.
 */

import { isPartnerLeadClaimStep } from "./claim_failure_alert.ts";

/** HomeLight's caller id on the claim call. */
export const HOMELIGHT_CLAIM_FROM_E164 = "+14159851909";

/**
 * The claim_state value the rest of the HomeLight flow already treats as
 * "we have it" (text sent, or Claimed By this team).
 */
export const HOMELIGHT_CLAIM_CONFIRMED = "claim message sent";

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
  const re = new RegExp(
    `already claimed by[^\\n.]{0,80}\\b${last}\\b|claimed by:?\\s*[^\\n.]{0,80}\\b${last}\\b`,
    "i"
  );
  return re.test(pageText);
}

/**
 * The call wins over a button that is still on the page. The owner line
 * wins over a model answer of NOT CONFIRMED. Otherwise the extracted state
 * is left alone.
 */
export function confirmClaimState(args: {
  claimState: string;
  pageText: string;
  ownerName: string;
  inboundClaimCall: boolean;
}): { state: string; reason: ClaimConfirmReason | null } {
  if (args.inboundClaimCall) {
    return { state: HOMELIGHT_CLAIM_CONFIRMED, reason: "inbound_call" };
  }
  if (pageAlreadyClaimedByOwner(args.pageText, args.ownerName)) {
    return { state: HOMELIGHT_CLAIM_CONFIRMED, reason: "claimed_by_owner" };
  }
  return { state: args.claimState, reason: null };
}

/**
 * A HomeLight claim call counts for this run when it started at or after the
 * run and is not already linked to a different run. A call linked to this
 * run counts. An unlinked call during the run counts, because the wait step
 * links it only after it parks.
 */
export function inboundClaimCallCounts(args: {
  fromE164?: string | null;
  createdAt?: string | null;
  runStartedAt: string;
  linkedRunId?: string | null;
  runId: string;
}): boolean {
  if ((args.fromE164 ?? "") !== HOMELIGHT_CLAIM_FROM_E164) return false;
  if (!args.createdAt || args.createdAt < args.runStartedAt) return false;
  if (args.linkedRunId && args.linkedRunId !== args.runId) return false;
  return true;
}

/**
 * After the claim call has reached us, do not click Claim or Call me again.
 * The next browse_extract re-reads the page.
 */
export function skipClaimClickAfterInboundCall(
  step: {
    id?: string | null;
    type?: string | null;
    actions?: ReadonlyArray<{ target?: string | null }> | null;
  },
  inboundClaimCall: boolean
): boolean {
  return inboundClaimCall && isPartnerLeadClaimStep(step);
}
