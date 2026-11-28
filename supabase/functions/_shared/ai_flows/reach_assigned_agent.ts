/**
 * Ring the dialed contact's assigned agent FIRST on a reach ladder.
 *
 * `reachTeammate.reachAssignedAgentFirst` means the worker prepends the
 * contact's owning employee to the authored refs at dial time, so the
 * teammate who already owns the lead gets the first chance at the live
 * transfer. The bridge itself needs no change: it rings whatever targets it
 * receives, in order.
 *
 * This module is the pure ordering rule only (no I/O, no clock), like
 * reach_rotation.ts: the worker resolves the agent with
 * `resolveAssignedAgentMember` (contact_owner_target.ts), calls this after
 * rotation, and the prepended target then passes through the same
 * availability filter as every other rung. Rotation still orders the
 * authored refs exactly as before because the prepend happens after it.
 */
import type { AssignedAgentMember } from "../contact_owner_target.ts";

/** One resolved reach-ladder rung, in ring order. */
export type ReachLadderTarget = {
  name: string;
  e164: string;
  /** ai_flow_team_members.id for an employee ref, contacts.id for a contact ref. */
  refId: string;
  source: "employee" | "contact";
};

/** The assigned agent, as resolved by `resolveAssignedAgentMember`. */
export type AssignedAgent = Pick<AssignedAgentMember, "memberId" | "name" | "phone">;

/**
 * Which roster member owns the rotation cursor stamp (`last_reach_first_at`)
 * after the availability filter: the first AUTHORED rung that rings. The
 * prepended assigned agent never takes the stamp: the cursor belongs to the
 * authored rotation winner, so the next lead still rotates among the
 * authored refs even though the owner rang first on this call. When the
 * winner was filtered out by availability, the stamp falls to the next
 * authored rung, which is today's rule for the authored list.
 *
 * With no prepended agent this is exactly today's rule (whoever rings
 * first), including a contact rung yielding no stamp, since a contact has
 * no roster row to stamp. A contact rung ahead of the authored refs after
 * a prepend likewise yields no stamp.
 */
export function selectReachStampMemberId(
  rung: readonly { memberId?: string }[],
  prependedAgentMemberId: string | null | undefined
): string | undefined {
  if (!prependedAgentMemberId) return rung[0]?.memberId;
  return rung.find((t) => t.memberId !== prependedAgentMemberId)?.memberId;
}

/**
 * Prepend the assigned agent to the resolved ladder, first, unless they are
 * already on it: an employee ref with the same roster id is the same person,
 * and they must never be rung twice on one call. When already listed they
 * keep their (possibly rotated) position instead of moving first.
 *
 * A null agent is a no-op (the contact has no assigned agent, or the lookup
 * missed): the authored ladder is returned unchanged. Never mutates the
 * input.
 */
export function prependAssignedAgentToLadder(
  targets: readonly ReachLadderTarget[],
  agent: AssignedAgent | null
): ReachLadderTarget[] {
  if (!agent) return [...targets];
  if (targets.some((t) => t.source === "employee" && t.refId === agent.memberId)) {
    return [...targets];
  }
  return [
    { name: agent.name, e164: agent.phone, refId: agent.memberId, source: "employee" as const },
    ...targets
  ];
}
