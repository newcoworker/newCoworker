/**
 * Ring the dialed contact's assigned agent FIRST on a reach ladder.
 *
 * `reachTeammate.reachAssignedAgentFirst` means the worker moves the
 * contact's owning employee to the front of the authored refs at dial time
 * (or prepends them when they are not on the ladder), so the teammate who
 * already owns the lead gets the first chance at the live transfer. The
 * bridge itself needs no change: it rings whatever targets it receives, in
 * order.
 *
 * This module is the pure ordering rule only (no I/O, no clock), like
 * reach_rotation.ts: the worker resolves the agent with
 * `resolveAssignedAgentMember` (contact_owner_target.ts), calls this after
 * rotation, and the moved target then passes through the same availability
 * filter as every other rung. Rotation still orders the authored refs
 * exactly as before because the move happens after it.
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
 * stamp is computed from the authored order (rotated, before any
 * assigned-agent move) against the availability-filtered rung: the first
 * authored rung that survived the filter owns the stamp. A rung never takes
 * the stamp only because it moved to the front: the cursor belongs to the
 * authored rotation winner, so the next lead still rotates among the
 * authored refs even though the owner rang first on this call. If the owner
 * IS the rotation winner they get the stamp, because they won rotation.
 * When the winner was filtered out by availability, the stamp falls to the
 * next authored rung, which is today's rule for the authored list.
 *
 * With no assigned agent this is exactly today's rule (whoever rings
 * first), including a contact rung yielding no stamp, since a contact has
 * no roster row to stamp. A contact rung ahead of the authored refs after
 * a move likewise yields no stamp: the first available authored rung is
 * the contact, so nobody is stamped.
 *
 * `available` is the availability-filtered rung (ring order, after the
 * move); `authoredOrder` is the rotated authored order before the move.
 * Entries match by roster id for employees, and by phone for contact rungs
 * (which carry no roster id).
 */
export function selectReachStampMemberId(
  available: readonly { memberId?: string; e164: string }[],
  authoredOrder: readonly { memberId?: string; e164: string }[]
): string | undefined {
  for (const authored of authoredOrder) {
    const present =
      authored.memberId !== undefined
        ? available.some((t) => t.memberId === authored.memberId)
        : available.some((t) => t.memberId === undefined && t.e164 === authored.e164);
    if (present) return authored.memberId;
  }
  return undefined;
}

/**
 * Ring the assigned agent FIRST: move them to the front of the ladder when
 * they are already an employee ref (dropping the later copy), or prepend
 * them when they are not on the ladder. Either way they ring exactly once
 * and first, and the order of the other refs is kept. A contact ref with
 * the same id string is a different person (contacts-row id vs roster id),
 * so it is never deduped against.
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
  const existing = targets.findIndex(
    (t) => t.source === "employee" && t.refId === agent.memberId
  );
  if (existing >= 0) {
    return [targets[existing], ...targets.slice(0, existing), ...targets.slice(existing + 1)];
  }
  return [
    { name: agent.name, e164: agent.phone, refId: agent.memberId, source: "employee" as const },
    ...targets
  ];
}

/**
 * End the ladder at the business owner. When the assigned teammate is
 * unreachable, the ladder tries the next step and keeps going until the
 * owner rings last, before giving up: the owner is the final rung, not an
 * optional extra. The owner is appended after rotation and after the
 * assigned-agent move, so they never take the rotation stamp and never
 * disturb the authored order; they pass through the same availability
 * filter as every other rung, so time off still skips them.
 *
 * The owner is matched by phone only (a contact rung, no roster row to
 * stamp), so when their number is already on the ladder they ring once,
 * in place. A null owner or an owner with no number is a no-op. Never
 * mutates the input.
 */
export function appendOwnerToLadder(
  targets: readonly ReachLadderTarget[],
  owner: { name: string; e164: string } | null
): ReachLadderTarget[] {
  if (!owner) return [...targets];
  const ownerE164 = owner.e164.trim();
  if (!ownerE164) return [...targets];
  if (targets.some((t) => t.e164 === ownerE164)) return [...targets];
  return [
    ...targets,
    { name: owner.name, e164: ownerE164, refId: "", source: "contact" as const }
  ];
}
