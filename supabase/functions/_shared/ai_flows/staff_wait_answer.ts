/**
 * A staff or owner text resumes a parked wait_for_reply only when it looks
 * like the answer that wait asked for. A sentence is an owner turn, even
 * when some unrelated flow is parked on this number.
 *
 * Amy Laidlaw, 2026-10-20: "David Lane will be claiming France Chester Brown
 * Lead." resumed a wait about a different lead. The job was stored done,
 * suppress_reply, with no assistant text and attempt_count 0.
 *
 * Digit claims ("1", "1, Name") are also offer replies. The webhook handles
 * those before this gate, so a HomeLight "1" still claims. This module only
 * decides whether a leftover staff text may resume a wait.
 */
import { normalizeOfferReply, parseClaimWithTimeframe } from "./claim_timeframe.ts";

const KEYWORDS = new Set([
  "yes",
  "no",
  "y",
  "n",
  "ok",
  "okay",
  "yeah",
  "yep",
  "yup",
  "nope",
  "booked",
  "confirmed",
  "confirm",
  "done",
  "stop",
  "pass",
  "sure",
  "book",
  "cancel",
  "cancelled",
  "canceled"
]);

/**
 * True for a bare offer digit, a "1, name" / "2, reason" reply, or a single
 * keyword. A sentence, including one that starts with "yes", is not an answer.
 */
function staffMessageAnswersParkedWait(body: string): boolean {
  const normalized = normalizeOfferReply(body).replace(/[.!]+$/g, "").trim();
  if (!normalized) return false;
  if (/^(?:[1-9]|86)$/.test(normalized)) return true;
  if (parseClaimWithTimeframe(body)) return true;
  return KEYWORDS.has(normalized.toLowerCase());
}

/**
 * Resume the sender's parked wait only for a plausible answer. Prose returns
 * owner_turn and does not call resume, so the webhook cannot store a done
 * job with no reply.
 */
export async function resumeStaffParkedWait<T extends { resumedIds: readonly string[] }>(
  body: string,
  resume: () => Promise<T>
): Promise<{ take: boolean; result: T | null }> {
  if (!staffMessageAnswersParkedWait(body)) return { take: false, result: null };
  const result = await resume();
  return { take: result.resumedIds.length > 0, result };
}
