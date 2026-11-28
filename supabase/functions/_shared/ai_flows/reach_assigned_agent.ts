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
