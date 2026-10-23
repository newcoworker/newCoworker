/**
 * Per-contact SMS reply mode (contacts.sms_reply_mode), shared logic for the
 * sms-inbound-worker gate and the telnyx-sms-inbound owner-reply routing.
 *
 * 'auto'          → default Coworker reply (unchanged behavior).
 * 'suppress'      → no default reply. AiFlows, logging, interaction counters
 *                   and manual dashboard sends are unaffected.
 * 'forward_owner' → no default reply; forward the text to the owner's cell
 *                   with "What would you like me to say?" and relay the
 *                   owner's next reply back to the customer.
 *
 * Kept dependency-free so it is importable from Vitest (Node) and Deno alike.
 */

export const SMS_REPLY_MODES = ["auto", "suppress", "forward_owner"] as const;
export type SmsReplyMode = (typeof SMS_REPLY_MODES)[number];

/** Sanitize a DB value; anything unknown degrades to 'auto' (fail-open to today's behavior). */
export function resolveSmsReplyMode(value: unknown): SmsReplyMode {
  return SMS_REPLY_MODES.includes(value as SmsReplyMode) ? (value as SmsReplyMode) : "auto";
}

/**
 * How long an unanswered "what would you like me to say?" prompt stays
 * routable. An owner text after this window is treated as a normal staff
 * message (internal assistant), never relayed to a customer, bounding the
 * blast radius of a stale prompt.
 */
export const OWNER_REPLY_PROMPT_FRESHNESS_MS = 6 * 60 * 60 * 1000;

export function isPromptFresh(createdAtIso: string, nowMs: number): boolean {
  const created = Date.parse(createdAtIso);
  if (!Number.isFinite(created)) return false;
  return nowMs - created <= OWNER_REPLY_PROMPT_FRESHNESS_MS;
}

/**
 * The forward the owner receives. Mirrors the Safe-Mode forward truncation
 * contract: inbound body capped at 1000 chars, final SMS capped at 1600.
 */
export function buildOwnerReplyPromptSms(args: {
  /** Contact display name when known, else the E.164. */
  customerLabel: string;
  inboundText: string;
}): string {
  const body = args.inboundText.slice(0, 1000);
  return `[Reply needed] ${args.customerLabel}: ${body}\n\nWhat would you like me to say? Reply here and I'll send it to them.`.slice(
    0,
    1600
  );
}

/** Confirmation the owner gets after their reply is relayed. */
export function buildOwnerReplyAck(customerLabel: string): string {
  return `Sent to ${customerLabel}.`.slice(0, 1600);
}

/**
 * How many open "what would you like me to say?" prompts a single owner
 * reply will consider. Past this, the oldest ones wait for a later text.
 */
export const OWNER_REPLY_PROMPT_SCAN = 10;

/** One unanswered forward_owner prompt the owner's next text might answer. */
export type PendingOwnerPrompt = {
  id: string;
  customerE164: string;
  customerLabel: string;
  createdAt: string;
  /** Body staged while we wait for the owner to name the contact. */
  stagedReply: string | null;
};

export type OwnerReplyChoice =
  | { kind: "none" }
  | { kind: "relay"; promptId: string; text: string; clearIds: string[] }
  | { kind: "ask"; promptIds: string[]; askText: string; stageText: string };

/**
 * Asked when more than one [Reply needed] prompt is still open. The owner's
 * text is not sent until they name the contact.
 */
export function ownerReplyWhichContactText(labels: readonly string[]): string {
  const clean = labels.map((label) => label.trim()).filter((label) => label.length > 0);
  let list = "one of them";
  if (clean.length === 1) list = clean[0];
  else if (clean.length === 2) list = `${clean[0]} or ${clean[1]}`;
  else if (clean.length > 2) {
    list = `${clean.slice(0, -1).join(", ")} or ${clean[clean.length - 1]}`;
  }
  return `Which contact should I send that to? Reply with the name: ${list}.`;
}

/**
 * A 1-2 digit lead, optional separator, then anything that is not itself
 * a number. "1", "86", "1, Fred Stewart", "1. Fred", "1: Fred", and
 * "1- note" are claim and approval commands. A time or a duration
 * ("3:30 works", "2-3 days", "10.5 hours") keeps the separator and is
 * followed by another digit, so it stays a customer reply.
 */
const DIGIT_LED_COMMAND = /^\s*\d{1,2}\s*([,.:-](?!\d).*)?$/;

/**
 * Owner replies that must NEVER be relayed to a customer even when a prompt is
 * pending. Bare digits and digit-led commands ("1, Fred Stewart", "86") are
 * claim vocabulary: relaying them texts the contact the command itself.
 * A bare CALL is the warm-call restart command. Compliance keywords
 * (STOP/HELP/START) are intercepted before this check ever runs.
 */
export function isRelayableOwnerReply(body: string): boolean {
  const trimmed = body.trim();
  if (trimmed.length === 0) return false;
  const command = trimmed.replace(/^[*'"]+|[*'"]+$/g, "").trim();
  if (command.length === 0) return false;
  if (DIGIT_LED_COMMAND.test(command)) return false;
  if (/^call[.!]?$/i.test(command)) return false;
  return true;
}

function foldLabel(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nameHits(prompt: PendingOwnerPrompt, query: string): boolean {
  const q = foldLabel(query);
  if (!q) return false;
  const label = foldLabel(prompt.customerLabel);
  if (label === q || foldLabel(prompt.customerE164) === q) return true;
  if (!label) return false;
  if (label.startsWith(`${q} `) || q.startsWith(`${label} `)) return true;
  return label.split(" ").some((token) => token === q);
}

function stagedBody(prompt: PendingOwnerPrompt, fresh: readonly PendingOwnerPrompt[]): string {
  const own = (prompt.stagedReply ?? "").trim();
  if (own) return own;
  const bodies = fresh.map((row) => (row.stagedReply ?? "").trim()).filter((text) => text.length > 0);
  if (bodies.length === 0) return "";
  const first = bodies[0];
  if (bodies.every((text) => text === first)) return first;
  return "";
}

/**
 * One fresh prompt relays the owner's text to that contact. Two or more
 * never pick the newest: a reply that is only a contact's name sends the
 * staged text to that contact, and anything else asks which contact.
 */
export function chooseOwnerReplyTarget(args: {
  prompts: readonly PendingOwnerPrompt[];
  body: string;
  nowMs: number;
}): OwnerReplyChoice {
  const fresh = args.prompts.filter((prompt) => isPromptFresh(prompt.createdAt, args.nowMs));
  if (fresh.length === 0) return { kind: "none" };
  const body = args.body.trim();
  if (fresh.length === 1) {
    return { kind: "relay", promptId: fresh[0].id, text: body, clearIds: [] };
  }
  const hits = fresh.filter((prompt) => nameHits(prompt, body));
  if (hits.length === 1) {
    const staged = stagedBody(hits[0], fresh);
    if (staged) {
      return {
        kind: "relay",
        promptId: hits[0].id,
        text: staged,
        clearIds: fresh.filter((prompt) => prompt.id !== hits[0].id).map((prompt) => prompt.id)
      };
    }
  }
  return {
    kind: "ask",
    promptIds: fresh.map((prompt) => prompt.id),
    askText: ownerReplyWhichContactText(
      fresh.map((prompt) => prompt.customerLabel.trim() || prompt.customerE164)
    ),
    stageText: body.slice(0, 1600)
  };
}
