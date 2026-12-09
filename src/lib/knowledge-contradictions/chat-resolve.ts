/**
 * Owner confirmation of a knowledge conflict from chat.
 *
 * The dashboard card (POST /api/dashboard/knowledge-conflicts) and the
 * dashboard-chat tool (`resolve_knowledge_conflict`) are two doors into
 * the SAME confirmation: this module is the chat door, and it shares the
 * card's rate limit, its resolve path, and its undo, so a chat
 * confirmation can never diverge from a card one.
 *
 *   - Owner only. A manager or staff speaker is refused before anything
 *     is counted or read: confirming a value rewrites the business's
 *     knowledge, the same bar the card enforces.
 *   - Same rate limit as the card: 60 seconds / 30 attempts, keyed
 *     `knowledge-conflicts-write:<businessId>:<actor>`, where the
 *     actor is the canonical actor key (knowledgeConflictActorKey):
 *     the owner's email, normalized, falling back to their user id.
 *     The card reads the same constant and key helper from here, so
 *     the two cannot drift, and both paths compute the actor through
 *     the same canonicalizer, so a confirm through the card and a
 *     confirm through chat by the same owner draw from the same budget
 *     and record the same actor.
 *   - Same rewrite path: resolveConflict (and revertConflictResolution
 *     for undo) from ./resolve. There is no second rewrite here, and no
 *     second place that marks a conflict resolved.
 *   - Same undo: `revert: true` undoes a resolution through
 *     revertConflictResolution, which puts every rewritten location back
 *     through the same save paths and re-opens the conflict.
 *
 * The Rowboat worker path has NO twin of this tool, by design: the
 * Rowboat webhook carries no caller identity, so an owner-only write
 * cannot be verified there. Same posture as flag_contact_spam and
 * manage_employee, which are inline-only for the same reason. A worker
 * fallback turn therefore never resolves a conflict; the owner resolves
 * it from the inline path or the dashboard card.
 */

import type { BusinessRole } from "@/lib/authz/policy";
import { rateLimit, type RateLimitConfig } from "@/lib/rate-limit";
import {
  dismissConflict,
  resolveConflict,
  revertConflictResolution,
  type ResolveDeps
} from "./resolve";
import {
  listOpenConflicts,
  listResolvedConflicts,
  listSettledConflicts,
  type ConflictEditRecord
} from "./store";

/** The card's write rate, shared so chat and card cannot drift apart. */
export const KNOWLEDGE_CONFLICT_WRITE_RATE: RateLimitConfig = {
  interval: 60 * 1000,
  maxRequests: 30
};

/**
 * The one canonical actor key for knowledge-conflict writes, shared by
 * the card and the chat tool: the owner's email, normalized (trimmed,
 * lowercased), falling back to their user id when the surface carries
 * no email. Both the rate-limit key and confirmedBy use it. The card
 * passes the signed-in user's email and id; chat passes the speaker's
 * email and the flow-edit actor (that user's id). Without it the two
 * paths keyed the same owner differently (card by id, chat by email)
 * and recorded different actors for the same confirm.
 */
export function knowledgeConflictActorKey(
  email?: string | null,
  userId?: string | null
): string {
  const normalized = email?.trim().toLowerCase();
  if (normalized) return normalized;
  return userId ?? "";
}

/** The rate-limit key, shared so chat and card share one budget. The `actor` is the canonical actor key, not a raw id. */
export function knowledgeConflictWriteRateKey(businessId: string, actor: string): string {
  return `knowledge-conflicts-write:${businessId}:${actor}`;
}

export type ChatResolveDeps = {
  /** Injectable limiter (tests); production uses the shared in-memory one. */
  rateLimitFn?: typeof rateLimit;
  /** Injectable resolve path (tests); production is resolveConflict. */
  resolve?: typeof resolveConflict;
  /** Injectable dismiss path (tests); production is dismissConflict. */
  dismiss?: typeof dismissConflict;
  /** Injectable undo path (tests); production is revertConflictResolution. */
  revert?: typeof revertConflictResolution;
  /** Injectable open-conflict list (tests); production reads the store. */
  listConflicts?: typeof listOpenConflicts;
  /**
   * Injectable settled-conflict list (tests). Production reads resolved
   * and dismissed rows. Tests that pass listResolvedConflicts keep that
   * injection for the undo lookup.
   */
  listResolvedConflicts?: typeof listResolvedConflicts;
  listSettledConflicts?: typeof listSettledConflicts;
  /** Deps forwarded to resolveConflict / revertConflictResolution. */
  resolveDeps?: ResolveDeps;
};

export type ChatResolveResult =
  | {
      ok: true;
      resolved: boolean;
      undone: boolean;
      /** True when this turn dismissed the conflict instead of confirming a value. */ // pragma: allowlist secret
      dismissed?: boolean;
      /** The conflict this turn confirmed or undid, so the model can name it on the next turn. */
      conflictId: string;
      confirmedValue?: string;
      edits: ConflictEditRecord[];
      message: string;
    }
  | {
      ok: false;
      code: "forbidden" | "rate_limited" | "validation";
      message: string;
      edits?: ConflictEditRecord[];
    };

/**
 * Compare two resolved_at values newest-first, with a row that has no
 * resolved_at sorting after every real timestamp. ISO timestamps
 * compare lexicographically, so the later one wins; null never wins
 * over a real timestamp, and two nulls tie.
 */
function compareResolvedAtDesc(
  a: string | null,
  b: string | null
): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b.localeCompare(a);
}

/**
 * Resolve (or undo) one open conflict as the owner speaking in chat.
 *
 * `conflictId` names the conflict from the dashboard card; `fact` names
 * it by the fact label or key from the UNCONFIRMED FACTS note instead
 * ("the price"), for an owner who never saw the card. An id wins
 * when both are given. A fact that matches nothing, or more than one
 * conflict, is refused with a message that asks the owner to pick. An
 * undo by fact searches ONLY the resolved conflicts, since the
 * conflict it names is no longer open, and undoes the most recently
 * resolved one when the same fact was settled more than once (the
 * matches are sorted newest-resolved first): an open row for the same
 * fact is a new disagreement, never the one being undone. Both the
 * confirm and the undo return the conflict id, so the model can name
 * it on the next turn.
 */
export async function resolveKnowledgeConflictFromChat(
  args: {
    businessId: string;
    conflictId?: string;
    fact?: string;
    confirmedValue?: string;
    revert?: boolean;
    /** True when the owner says both values are right. Nothing is rewritten. */ // pragma: allowlist secret
    dismiss?: boolean;
    /** Who is asking, from the surface's verified speaker. Never the model. */
    actor: string;
    /** The verified speaker's role. Anything but owner refuses. */
    role: BusinessRole | null;
  },
  deps: ChatResolveDeps = {}
): Promise<ChatResolveResult> {
  // Owner first, before the limiter or any read: a refused speaker must
  // not burn the owner's rate budget, and must never reach the rewrite.
  if (args.role !== "owner" || args.actor.trim() === "") {
    return {
      ok: false,
      code: "forbidden",
      message: "Only the business owner can confirm knowledge values"
    };
  }
  const limiter = deps.rateLimitFn ?? rateLimit;
  const limited = limiter(
    knowledgeConflictWriteRateKey(args.businessId, args.actor),
    KNOWLEDGE_CONFLICT_WRITE_RATE
  );
  if (!limited.success) {
    return {
      ok: false,
      code: "rate_limited",
      message: "Too many confirmation attempts, try again shortly"
    };
  }
  const resolve = deps.resolve ?? resolveConflict;
  const dismiss = deps.dismiss ?? dismissConflict;
  const revert = deps.revert ?? revertConflictResolution;
  const resolveDeps = deps.resolveDeps;
  if (args.revert === true && args.dismiss === true) { // pragma: allowlist secret
    return {
      ok: false,
      code: "validation",
      message: "Say whether to undo the last answer or to dismiss the conflict, not both."
    };
  }
  if (args.dismiss === true && args.confirmedValue !== undefined) { // pragma: allowlist secret
    return {
      ok: false,
      code: "validation",
      message: "Dismiss leaves both values as they are, so do not also send a confirmed value."
    };
  }
  let conflictId = args.conflictId;
  if (!conflictId && args.fact) {
    // A confirm or a dismiss names an open conflict. An undo names one
    // that is already settled (resolved or dismissed), so it searches
    // only that list: an open row for the same fact is a new
    // disagreement, never the one being undone.
    const rows =
      args.revert === true
        ? await (deps.listSettledConflicts ?? deps.listResolvedConflicts ?? listSettledConflicts)(
            args.businessId
          )
        : await (deps.listConflicts ?? listOpenConflicts)(args.businessId);
    const wanted = args.fact.trim().toLowerCase();
    const matches = rows.filter(
      (row) =>
        row.fact_key.toLowerCase() === wanted || row.fact_label.toLowerCase() === wanted
    );
    if (args.revert === true) {
      // Several resolved rows can share one fact (settled, re-detected,
      // settled again): the undo takes the most recently resolved one.
      // ISO timestamps sort lexicographically; a row with no resolved_at
      // sorts after every real timestamp, so it is never picked as the
      // most recent. (String(null) is the word "null", which compares
      // greater than any ISO timestamp, so a plain string sort would
      // put the null row first.)
      matches.sort((a, b) => compareResolvedAtDesc(a.resolved_at, b.resolved_at));
    }
    if (matches.length === 0) {
      // Name the labels the model can retry with, so a miss is a
      // redirect instead of a dead end: weekly, monthly and yearly
      // rates are intentionally one fact, labeled "price", so the list
      // always uses the detector's real labels, never a guess.
      const labels = [...new Set(rows.map((row) => row.fact_label))];
      if (labels.length === 0) {
        return {
          ok: false,
          code: "validation",
          message:
            args.revert === true
              ? `I could not find a conflict about "${args.fact.trim()}". Check the dashboard card for the exact fact, or name one of the conflicts.`
              : `I could not find an open conflict about "${args.fact.trim()}". Check the dashboard card for the exact fact, or name one of the open conflicts.`
        };
      }
      return {
        ok: false,
        code: "validation",
        message:
          args.revert === true
            ? `I could not find a conflict about "${args.fact.trim()}". The conflicts are: ${labels.join(", ")}. Name one of those facts, or the id from the dashboard card.`
            : `I could not find an open conflict about "${args.fact.trim()}". The open conflicts are: ${labels.join(", ")}. Name one of those facts, or the id from the dashboard card.`
      };
    }
    // Several resolved rows can share one fact (settled, re-detected,
    // settled again): an undo takes the first match, the most recently
    // resolved one. Only a confirm is ever ambiguous.
    if (matches.length > 1 && args.revert !== true) {
      return {
        ok: false,
        code: "validation",
        message: `More than one conflict matches "${args.fact.trim()}". Name the exact fact from the dashboard card so I confirm the right one.`
      };
    }
    conflictId = matches[0]?.id;
  }
  if (!conflictId) {
    return {
      ok: false,
      code: "validation",
      message:
        "Tell me which conflict to confirm, by the fact it is about or the id from the dashboard card."
    };
  }
  if (args.revert === true) {
    const result = await revert(args.businessId, conflictId, args.actor, resolveDeps);
    if (!result.ok) {
      return { ok: false, code: "validation", message: result.message, edits: result.edits };
    }
    return {
      ok: true,
      resolved: false,
      undone: true,
      conflictId,
      edits: result.edits,
      message: result.message
    };
  }
  if (args.dismiss === true) { // pragma: allowlist secret
    const result = await dismiss(args.businessId, conflictId, args.actor, resolveDeps);
    if (!result.ok) {
      return { ok: false, code: "validation", message: result.message, edits: result.edits };
    }
    return {
      ok: true, // pragma: allowlist secret
      resolved: false,
      undone: false,
      dismissed: true, // pragma: allowlist secret
      conflictId,
      edits: result.edits,
      message: result.message
    };
  }
  if (args.confirmedValue === undefined) {
    return {
      ok: false,
      code: "validation",
      message: "Pick one of the values found, or type the current value."
    };
  }
  const result = await resolve(
    args.businessId,
    conflictId,
    args.confirmedValue,
    args.actor,
    resolveDeps
  );
  if (!result.ok) {
    return { ok: false, code: "validation", message: result.message, edits: result.edits };
  }
  return {
    ok: true,
    resolved: true,
    undone: false,
    conflictId,
    confirmedValue: result.confirmedValue,
    edits: result.edits,
    message: result.message
  };
}
