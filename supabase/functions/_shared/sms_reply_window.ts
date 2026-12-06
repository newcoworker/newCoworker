/**
 * Quiet window for inbound SMS bursts, and the guard that stops a later
 * run from repeating a reply that was just sent or is still in flight.
 *
 * Tom Granata (the HQ tenant, 2026-11-13 13:20 UTC) sent three texts:
 * "How much" at :53.004, "I'm interested" 5.890s later, "Very" 3.852s after
 * that. The worker cron (`edge-sms-inbound-worker`, every 30s) claimed each
 * one on its own tick and the model sent three replies, the last two both
 * a signup link. Nothing in the path waited for the next bubble.
 *
 * The only burst windows that existed were in `sms_auto_responder.ts`:
 * `NEAR_DUPLICATE_WINDOW_MS` (5s, near-identical wording) and
 * `DUPLICATE_DELIVERY_WINDOW_MS` (30s, byte-identical). They suppress a
 * duplicate copy. They do not combine different messages, and the first
 * gap was 5.890s, outside the 5s window anyway.
 *
 * The quiet window is a sliding one. Each new replyable text from the same
 * contact pushes the oldest open job's `reply_not_before` to
 * `min(anchor.created_at + MAX, triggering.created_at + QUIET)`. The clock
 * never moves earlier, and it never moves past the cap, so a person who
 * keeps typing is still answered. `claim_sms_inbound_jobs` will not take a
 * job whose `reply_not_before` is still ahead. When the window closes, one
 * claim answers the whole burst.
 *
 * Pure helpers live here so the policy unit-tests without a database. The
 * SQL in `20261114184656_sms_reply_quiet_window.sql` is the same arithmetic.
 */

/** How long after the latest text we keep waiting for another bubble. */
export const SMS_REPLY_QUIET_MS = 12_000;

/**
 * Longest a burst may be held, measured from the first text in it.
 * A later bubble cannot push the reply past this.
 */
export const SMS_REPLY_QUIET_MAX_MS = 60_000;

/**
 * How far back a later run looks for a reply it must not repeat.
 * Covers the next cron tick (30s) and a slow send, and lets a real
 * follow-up a few minutes later ask for the link again.
 */
export const SMS_REPLY_REDUNDANCY_WINDOW_MS = 120_000;

/**
 * Word overlap, after URLs and punctuation are stripped, at which two
 * replies are the same answer. Tuned on the two signup replies from the
 * Tom Granata thread (they share the link and the pitch) so they count,
 * and on the pricing reply versus the first signup reply so they do not:
 * the pricing text had no link, and "I'm interested" still deserved one.
 */
const REDUNDANT_JACCARD = 0.75;

/**
 * When the new reply carries a URL the recent reply already used, most of
 * its words being old ones means it is a paraphrase of that send.
 */
const REDUNDANT_NOVEL_WHEN_URL = 0.5;

/**
 * Sits inside the user turn, above `[SMS]`, when the quiet window joined
 * more than one inbound into this reply.
 */
export const SMS_BURST_ANSWER_NOTE =
  "The texter sent the lines below as separate texts a few seconds apart. " +
  "Answer every line in one reply. Do not send a follow-up text that repeats this reply.";

const RECENT_REPLY_HEADER =
  "You already sent the reply below to this texter moments ago. It may still " +
  "be on its way to their phone. They have it, or they are about to. Do not " +
  "send it again and do not paraphrase it. Do not repeat its link, its price, " +
  "or its offer. If their newest text only adds enthusiasm or a short follow-on, " +
  "add only what is new. A brief acknowledgment is enough when nothing new was asked.";

export type ClosedBurst =
  | { action: "wait" }
  | { action: "reply"; burstText: string; parts: number }
  | { action: "skip" };

/** Drop blank parts and join the rest in arrival order. */
export function coalesceInboundTexts(parts: readonly string[]): { text: string; parts: number } {
  const lines = parts.map((p) => p.trim()).filter((p) => p.length > 0);
  return { text: lines.join("\n"), parts: lines.length };
}

/**
 * `min(anchor + max, triggering + quiet)`. `triggering` is the text that
 * just arrived, so a webhook retry of an older row cannot push the clock
 * out to "now".
 */
export function nextReplyNotBefore(
  anchorCreatedAtMs: number,
  triggeringCreatedAtMs: number,
  quietMs: number = SMS_REPLY_QUIET_MS,
  maxMs: number = SMS_REPLY_QUIET_MAX_MS
): number {
  return Math.min(anchorCreatedAtMs + maxMs, triggeringCreatedAtMs + quietMs);
}

/**
 * Whether a new text still belongs to the open burst. It has to land within
 * the quiet gap of the previous bubble and inside the cap measured from the
 * first text. Outside that, it is its own turn and must not push the first
 * reply later.
 */
export function burstContinues(
  anchorCreatedAtMs: number,
  previousCreatedAtMs: number,
  triggeringCreatedAtMs: number
): boolean {
  if (triggeringCreatedAtMs > anchorCreatedAtMs + SMS_REPLY_QUIET_MAX_MS) return false;
  if (triggeringCreatedAtMs > previousCreatedAtMs + SMS_REPLY_QUIET_MS) return false;
  return true;
}

/** Never move an existing stamp earlier. */
export function slideReplyNotBefore(
  currentMs: number | null,
  anchorCreatedAtMs: number,
  triggeringCreatedAtMs: number
): number {
  const next = nextReplyNotBefore(anchorCreatedAtMs, triggeringCreatedAtMs);
  if (currentMs === null || !Number.isFinite(currentMs)) return next;
  return Math.max(currentMs, next);
}

/**
 * True when the worker must not answer yet: the anchor has not hit the cap,
 * and the newest text in the burst is still inside the quiet window.
 * Equal to the boundary counts as closed, matching the SQL `>` checks.
 */
export function replyWindowStillOpen(
  anchorCreatedAtMs: number,
  newestInboundAtMs: number,
  nowMs: number
): boolean {
  if (!(nowMs < anchorCreatedAtMs + SMS_REPLY_QUIET_MAX_MS)) return false;
  return nowMs < newestInboundAtMs + SMS_REPLY_QUIET_MS;
}

/** Prompt block listing replies this contact already has, or null when there are none. */
export function formatRecentReplyBlock(replies: readonly string[]): string | null {
  const lines = replies.map((r) => r.trim()).filter((r) => r.length > 0);
  if (lines.length === 0) return null;
  return [RECENT_REPLY_HEADER, ...lines.map((line) => `You: ${line}`)].join("\n");
}

function replyTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((word) => word.length > 2)
  );
}

function replyUrls(text: string): Set<string> {
  const found = text.toLowerCase().match(/https?:\/\/[^\s)]+/g) ?? [];
  return new Set(found.map((url) => url.replace(/[.,!?]+$/g, "")));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

function novelRatio(candidate: Set<string>, prior: Set<string>): number {
  let novel = 0;
  for (const token of candidate) if (!prior.has(token)) novel += 1;
  return novel / candidate.size;
}

function sharesUrl(a: Set<string>, b: Set<string>): boolean {
  for (const url of a) if (b.has(url)) return true;
  return false;
}

/**
 * True when `candidate` repeats a reply already sent or cached for this
 * contact. A pricing answer and a later signup link are NOT the same
 * reply. Two signup-link paraphrases are.
 */
export function replyIsRedundant(candidate: string, recentReplies: readonly string[]): boolean {
  const next = replyTokens(candidate);
  if (next.size === 0) return false;
  const nextUrls = replyUrls(candidate);
  for (const priorText of recentReplies) {
    const prev = replyTokens(priorText);
    if (prev.size === 0) continue;
    if (jaccard(next, prev) >= REDUNDANT_JACCARD) return true;
    if (sharesUrl(nextUrls, replyUrls(priorText)) && novelRatio(next, prev) <= REDUNDANT_NOVEL_WHEN_URL) {
      return true;
    }
  }
  return false;
}

/** Words that mean the texter asked for something, even with no question mark. */
const INBOUND_ASK_WORDS = new Set([
  "again",
  "book",
  "call",
  "cost",
  "details",
  "how",
  "info",
  "information",
  "link",
  "much",
  "plan",
  "plans",
  "price",
  "quote",
  "schedule",
  "send",
  "what",
  "whats",
  "when",
  "where"
]);

/** A question mark, or a word like "link", "price", or "again". */
function inboundAsksForMore(inbound: string): boolean {
  if (inbound.includes("?")) return true;
  for (const word of replyTokens(inbound)) {
    if (INBOUND_ASK_WORDS.has(word)) return true;
  }
  return false;
}

/**
 * Whether to drop this reply instead of sending it. A question, or any
 * text that asks for a link, a price, or a repeat, always gets an answer.
 * A short acknowledgment whose reply is a near-copy, or a paraphrase that
 * repeats a link just sent, does not.
 */
export function shouldDropRedundantReply(
  inbound: string,
  candidate: string,
  recentReplies: readonly string[]
): boolean {
  if (inboundAsksForMore(inbound)) return false;
  return replyIsRedundant(candidate, recentReplies);
}

// deno-lint-ignore no-explicit-any
type AnyClient = any;

type RecentReplyRow = {
  status?: string | null;
  assistant_reply_text?: string | null;
  rowboat_reply_cached?: string | null;
};

function recentReplyBody(row: RecentReplyRow): string | null {
  if (row.status === "done" && typeof row.assistant_reply_text === "string") {
    const text = row.assistant_reply_text.trim();
    return text.length > 0 ? text : null;
  }
  if (row.status === "processing" && typeof row.rowboat_reply_cached === "string") {
    const text = row.rowboat_reply_cached.trim();
    return text.length > 0 ? text : null;
  }
  return null;
}

/**
 * Replies this contact already has inside the redundancy window: delivered
 * text on done jobs, and a cached reply on a job that is still processing
 * (in flight, not on the dashboard yet). The job being answered is excluded.
 * Best-effort: a lookup failure returns [] and the reply proceeds.
 */
export async function loadRecentOutboundReplies(
  supabase: AnyClient,
  businessId: string,
  customerE164: string,
  excludeJobId: string,
  nowMs: number = Date.now()
): Promise<string[]> {
  try {
    const cutoff = new Date(nowMs - SMS_REPLY_REDUNDANCY_WINDOW_MS).toISOString();
    const { data, error } = await supabase
      .from("sms_inbound_jobs")
      .select("status, assistant_reply_text, rowboat_reply_cached")
      .eq("business_id", businessId)
      .eq("customer_e164", customerE164)
      .neq("id", excludeJobId)
      .gte("updated_at", cutoff)
      .is("deleted_at", null)
      // Newest first, and wider than the prompt cap. Coalesced siblings and
      // other rows with no reply body share this window. Limiting to the
      // eight oldest before filtering dropped the reply that just went out.
      .order("updated_at", { ascending: false })
      .limit(40);
    if (error) {
      console.error("sms_reply_window: recent replies", error);
      return [];
    }
    const rows = (data ?? []) as RecentReplyRow[];
    const newestFirst: string[] = [];
    for (const row of rows) {
      const body = recentReplyBody(row);
      if (body) newestFirst.push(body);
    }
    return newestFirst.slice(0, 8).reverse();
  } catch (e) {
    console.error("loadRecentOutboundReplies", e);
    return [];
  }
}

function closedFromPayload(data: unknown): ClosedBurst {
  let payload = data;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      return { action: "skip" };
    }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { action: "skip" };
  const row = payload as { action?: unknown; burst_text?: unknown; parts?: unknown };
  if (row.action === "wait") return { action: "wait" };
  if (row.action === "reply") {
    const burstText = typeof row.burst_text === "string" ? row.burst_text.trim() : "";
    const parts = typeof row.parts === "number" && Number.isFinite(row.parts) ? row.parts : 0;
    return { action: "reply", burstText, parts };
  }
  return { action: "skip" };
}

/**
 * Close or release the burst for a job the worker has already claimed.
 * `wait` means the claim was handed back (a newer text slid the window).
 * `skip` means this claim is no longer processing (already released or
 * gone); the caller must not answer it. A lookup failure returns an empty
 * reply instead, so the caller answers the one text it claimed. Never throws.
 */
export async function closeSmsReplyBurst(supabase: AnyClient, jobId: string): Promise<ClosedBurst> {
  try {
    const { data, error } = await supabase.rpc("close_sms_reply_burst", { p_job_id: jobId });
    if (error) {
      // The claim is still ours. Answer this one text rather than dropping it.
      console.error("close_sms_reply_burst", error);
      return { action: "reply", burstText: "", parts: 0 };
    }
    return closedFromPayload(data);
  } catch (e) {
    console.error("close_sms_reply_burst", e);
    return { action: "reply", burstText: "", parts: 0 };
  }
}
