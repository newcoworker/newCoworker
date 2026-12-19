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
 * Contacts fetched per page of the named-contact lookup. PostgREST caps a
 * single response at 1000 rows by default, so pages stay at that size.
 */
export const FOLLOW_UP_STOP_CONTACT_PAGE_SIZE = 1000;

/**
 * Safety cap on contacts scanned for one stop command. Uniqueness is only
 * sound when the matcher has seen every contact the business has, so the
 * lookup paginates until exhausted instead of guessing from a filtered
 * subset. The cap exists only so a pathological contact table cannot make
 * one staff text page forever; at 20000 contacts it is far past any
 * ordinary business, and past it the caller refuses rather than deciding
 * uniqueness on a partial set. Stopping the wrong lead cancels their runs
 * and scheduled texts, so a refusal is the only safe answer there.
 */
export const FOLLOW_UP_STOP_CONTACT_SCAN_LIMIT = 20000;

/** One page of contacts, shaped like a PostgREST range response. */
export type FollowUpStopContactPage<Row> = {
  data: readonly Row[] | null;
  error: unknown;
};

/**
 * Fetch every contact row for the stop lookup, page by page.
 *
 * The name matcher accepts initials, accent-folded names, and punctuation
 * variants ("John S." for "John Smith", "Eric Oscar" for the accented
 * stored form, "OBrien" for "O'Brien"), so no substring filter on the
 * stored name is a superset of its matches: any ilike pattern narrow
 * enough to stay small can miss a variant, and any pattern broad enough
 * to catch them (a two-letter prefix) truncates on common names and
 * refuses valid unique stops. Scanning the business's contacts and
 * letting the JS matcher decide avoids both failure modes.
 *
 * `fetchPage(from, to)` returns the inclusive range, ordered
 * deterministically by the caller so pages cannot overlap or skip rows.
 * One row past the scan limit is probed so exactly-at-limit businesses
 * still resolve. On error or past the limit, `rows` is empty: a partial
 * set must never decide uniqueness.
 */
export async function fetchFollowUpStopContacts<Row>(
  fetchPage: (from: number, to: number) => Promise<FollowUpStopContactPage<Row>>
): Promise<{ rows: Row[]; truncated: boolean; error: unknown }> {
  const rows: Row[] = [];
  while (rows.length <= FOLLOW_UP_STOP_CONTACT_SCAN_LIMIT) {
    const wanted = Math.min(
      FOLLOW_UP_STOP_CONTACT_PAGE_SIZE,
      FOLLOW_UP_STOP_CONTACT_SCAN_LIMIT + 1 - rows.length
    );
    const { data, error } = await fetchPage(rows.length, rows.length + wanted - 1);
    if (error) return { rows: [], truncated: false, error };
    const page = data ?? [];
    rows.push(...page);
    if (page.length < wanted) return { rows, truncated: false, error: null };
  }
  return { rows: [], truncated: true, error: null };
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
