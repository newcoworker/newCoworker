/**
 * Owner/staff SMS command to stop AI follow-up for a named lead.
 *
 * This is deliberately narrower than carrier STOP handling: a bare carrier
 * keyword returns null here and keeps its existing opt-out path. The caller
 * must still gate this parser to roster members and the business owner, so a
 * customer saying "stop ..." never reaches it.
 */
import {
  matchFollowUpTarget,
  type FollowUpCandidate
} from "./follow_up_reply.ts";

function tidyName(raw: string): string {
  return raw
    .trim()
    .replace(/^[\s\-:;,.]+/, "")
    .replace(/[\s!.?]+$/, "")
    .trim();
}

function usableName(raw: string): string | null {
  const name = tidyName(raw);
  if (!name) return null;
  const lower = name.toLowerCase();
  // "Stop by tomorrow" is an errand, not a lead name. The follow-up phrases
  // are handled by their own patterns before the generic Stop pattern.
  if (/^(?:by|following up|follow(?:\s|-)?ups?)\b/.test(lower)) return null;
  if (/^(?:stop|stopall|unsubscribe|cancel|end|quit)$/.test(lower)) return null;
  return name;
}

/**
 * Parse a staff stop-follow-up command and return the named lead.
 *
 * Accepted, case-insensitively:
 *   Stop Test Lead A
 *   S, Test Lead A
 *   S Test Lead A
 *   Stop follow up for Test Lead A
 *   Stop follow-up for Test Lead A
 *   Stop following up with Test Lead A
 *   Stop follow ups for Test Lead A
 *   Test Lead A, S
 */
export function parseFollowUpStopReply(text: string): string | null {
  const line = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")[0].trim();
  if (!line) return null;

  const patterns = [
    /^stop\s+following\s+up\s+with\s+(.+)$/i,
    /^stop\s+follow(?:\s|-)?ups?\s+for\s+(.+)$/i,
    /^s\s*,\s*(.+)$/i,
    /^s\s+(.+)$/i,
    /^stop\s+(.+)$/i,
    /^(.+?)\s*,\s*s$/i
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(line);
    if (match) return usableName(match[1]);
  }
  return null;
}

/**
 * Rows fetched per pattern set for the named-contact lookup, one past the
 * old 100 cap. The pattern sets are a superset of every possible name
 * match, so uniqueness is only sound when every fetch comes back under
 * this limit. At the limit a set may be truncated: a common first
 * name can look unique while another match sits outside the window, and
 * stopping the wrong lead cancels their runs and scheduled texts. The
 * caller must refuse and ask for a more specific name instead.
 */
export const FOLLOW_UP_STOP_LOOKUP_LIMIT = 101;

function escapeIlike(value: string): string {
  return value.replace(/[%_\\]/g, "\\$&");
}

/**
 * Ilike pattern sets for the named-contact lookup, one query per set.
 *
 * The name matcher (leadNamesMatch) accepts initials and accent-folded
 * names, so a plain every-token substring query is NOT a superset of its
 * matches: "John S." never substring-matches the stored "John Smith", and
 * that older contact was excluded, letting a different contact be stopped
 * as if unique. Each set below covers one shape a match can take, and the
 * caller unions them before filtering with the matcher:
 * - every full typed token as a substring (initials dropped, so a typed
 *   initial still fetches the full stored name);
 * - each full token replaced by its stored-initial forms ("John Smith"
 *   also fetches "John S.", "John S", "J. Smith");
 * - every full token truncated to two letters, so accent or punctuation
 *   differences later in a token ("Jose Garcia" vs the accented stored
 *   form) still fetch.
 * Initials-only typing has no anchor token: one unfiltered set, and the
 * truncation guard decides whether uniqueness is sound.
 */
export function followUpStopLookupPatternSets(name: string): string[][] {
  const tokens = name
    .split(/\s+/)
    .map((token) => token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(Boolean);
  const full = tokens.filter((token) => token.length > 1);
  if (full.length === 0) return [[]];
  const substring = (token: string) => `%${escapeIlike(token)}%`;
  const sets: string[][] = [full.map(substring)];
  full.forEach((token, index) => {
    const initial = escapeIlike(token[0]!);
    const others = full.filter((_, i) => i !== index).map(substring);
    for (const form of [
      `% ${initial}.%`,
      `% ${initial} %`,
      `% ${initial}`,
      `${initial}. %`,
      `${initial} %`
    ]) {
      sets.push([...others, form]);
    }
  });
  const truncated = full.map((token) => substring(token.slice(0, 2)));
  if (truncated.some((pattern, i) => pattern !== sets[0]![i])) {
    sets.push(truncated);
  }
  return sets;
}

export function followUpStopLookupTruncated(rowCount: number): boolean {
  return rowCount >= FOLLOW_UP_STOP_LOOKUP_LIMIT;
}

export function followUpStopTruncatedText(name: string): string {
  return (
    `Too many contacts match "${name}" to tell which lead you mean, so ` +
    "nothing was stopped. Reply with the full name, for example " +
    `\"Stop ${name} Smith\".`
  );
}

export type FollowUpStopCandidate = FollowUpCandidate & {
  tags: string[];
  neverAutoFollowUp: boolean;
};

export type FollowUpStopEffects = {
  updateContact: (candidate: FollowUpStopCandidate, nextTags: string[]) => Promise<void>;
  cancelFollowUpRuns: (candidate: FollowUpStopCandidate) => Promise<number>;
  cancelScheduledSms: (candidate: FollowUpStopCandidate) => Promise<number>;
  reply: (text: string, keySuffix: string) => Promise<void>;
};

export type FollowUpStopOutcome =
  | { kind: "not_staff" }
  | { kind: "none" }
  | { kind: "ambiguous"; names: string[] }
  | { kind: "already_stopped"; candidate: FollowUpStopCandidate }
  | {
      kind: "stopped";
      candidate: FollowUpStopCandidate;
      canceledRuns: number;
      canceledScheduledSms: number;
    };

const NEEDS_FOLLOW_UP_TAG = "needs follow up";

/**
 * Resolve and apply a stop command. Ambiguous and no-match outcomes perform
 * no mutations. A single match always runs the cancellation effects, even if
 * the contact flag was already set, so a repeat can clean up work created
 * after the first command while still confirming the lead was already stopped.
 */
export async function handleFollowUpStopReply(args: {
  isStaff: boolean;
  name: string;
  candidates: readonly FollowUpStopCandidate[];
  effects: FollowUpStopEffects;
}): Promise<FollowUpStopOutcome> {
  if (!args.isStaff) return { kind: "not_staff" };
  const match = matchFollowUpTarget(args.candidates, args.name);
  if (match.kind === "none") {
    await args.effects.reply(
      `No contact with that name was found for "${args.name}", so nothing was stopped.`,
      "fu-stop-none"
    );
    return { kind: "none" };
  }
  if (match.kind === "ambiguous") {
    const names = match.candidates.map((candidate) => candidate.name);
    await args.effects.reply(
      `Which one should I stop follow-up for? Matching: ${names.join("; ")}. ` +
        "Reply with the full name, for example \"Stop " +
        `${names[0]}".`,
      "fu-stop-ambiguous"
    );
    return { kind: "ambiguous", names };
  }

  const candidate = args.candidates.find(
    (row) => row.contactId === match.candidate.contactId
  ) as FollowUpStopCandidate;
  const alreadyStopped =
    candidate.neverAutoFollowUp &&
    !candidate.tags.some((tag) => tag.trim().toLowerCase() === NEEDS_FOLLOW_UP_TAG);
  const nextTags = candidate.tags.filter(
    (tag) => tag.trim().toLowerCase() !== NEEDS_FOLLOW_UP_TAG
  );
  await args.effects.updateContact(candidate, nextTags);
  const canceledRuns = await args.effects.cancelFollowUpRuns(candidate);
  const canceledScheduledSms = await args.effects.cancelScheduledSms(candidate);
  const who = candidate.name.trim() || args.name;
  if (alreadyStopped && canceledRuns === 0 && canceledScheduledSms === 0) {
    await args.effects.reply(
      `${who} was already stopped for AI follow-up. No follow-up runs or scheduled texts are pending.`,
      "fu-stop-already"
    );
    return { kind: "already_stopped", candidate };
  }
  await args.effects.reply(
    `Stopped AI follow-up for ${who}. I removed the follow-up tag, canceled ` +
      `${canceledRuns} follow-up run${canceledRuns === 1 ? "" : "s"} and ` +
      `${canceledScheduledSms} scheduled text${canceledScheduledSms === 1 ? "" : "s"}. ` +
      "Inbound messages from them will still be answered.",
    "fu-stop-ok"
  );
  return { kind: "stopped", candidate, canceledRuns, canceledScheduledSms };
}
