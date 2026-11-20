/**
 * One rule for the STOP / ALTO line, and a refusal for a cut-off text.
 *
 * The opt-out footer goes on the first lead-facing outbound in a thread and
 * is not repeated on later texts. AiFlow sends, assistant replies, warm-call
 * follow-ups, and model-written scheduled texts all call `guardLeadOutboundSms`.
 * STOP / HELP / START keyword replies do not: those catalog bodies already
 * say how to opt out, and rewriting them would break the carrier contract.
 *
 * A text that is clearly unfinished (the Nov 2026 HQ follow-ups ended
 * "my call went" and "I am", then the footer was glued on) is refused.
 * Callers regenerate or fall back, and they log a warn. A control token
 * such as "Y" is left exactly as written: appending a sentence there is
 * what broke partner replies that expect the literal body.
 */

import {
  bodyHasOptOutInstruction,
  ensureStopLanguage,
  splitTrailingOptOut,
  stopSuffixForLocale
} from "./ai_flows/compliance.ts";

export { bodyHasOptOutInstruction };
import { normalizeE164 } from "./normalize_e164.ts";
import { edgeIsVpsReadMode, edgeReadMovedRowsOrNull } from "./residency.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

/**
 * Words that cannot finish a sentence. The two HQ follow-ups ended on
 * "went" and "am" with no object, then "Reply STOP to opt out." was appended.
 */
/**
 * Copulas and the verb from the HQ clip. Prepositions and pronouns are
 * absent on purpose: "Count me in", "thank you", and "see you then" are
 * finished texts, and refusing them would fail the AiFlow step.
 * The two real failures ended on "went" and "am", with no closing punctuation.
 */
const DANGLING_LAST_WORD = new Set([
  "am",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "im",
  "i'm",
  "went",
  "gonna"
]);

/**
 * A partner control token ("Y", "1", "OK"). Not a sentence, so no footer.
 * A short greeting is not one of these: "Hi", "Yes", and "Sure" are real
 * first texts and still need the opt-out line.
 */
export function isSmsControlToken(body: string): boolean {
  const text = body.trim();
  if (!text || /\s/.test(text)) return false;
  if (/^\d{1,6}$/.test(text)) return true;
  if (/^[A-Za-z]$/.test(text)) return true;
  return /^ok$/i.test(text);
}

/**
 * Phrases that already told the recipient how to opt out. The lead footer is
 * "Reply STOP" or "Responde ALTO". Spanish HELP and START catalog replies say
 * "Responda STOP para cancelar." instead, and that still counts: the next
 * text in the thread must not add a second line.
 */
const OPT_OUT_HISTORY_PHRASES = ["Reply STOP", "Responde ALTO", "Responda STOP", "Responde STOP"] as const;

/** Drop one trailing opt-out sentence, English or Spanish. The words in the middle stay. */
export function stripTrailingOptOutFooter(body: string): string {
  let text = body.trim();
  let previous = "";
  while (text && text !== previous) {
    previous = text;
    text = splitTrailingOptOut(text)?.content.trim() ?? text;
  }
  return text;
}

/**
 * Why a body must not be sent, or null when it is safe.
 *
 * A trailing opt-out sentence is removed first. The HQ bugs ended with a
 * period only because the footer is itself a sentence, so judging the
 * glued string would have called them complete.
 * A trailing ellipsis is a deliberate cut marker from `truncateAtWord`, not
 * a mid-word crash, so it is allowed.
 */
export function smsBodyIncompleteReason(body: string): string | null {
  const content = stripTrailingOptOutFooter(body);
  if (!content) return "empty";
  if (isSmsControlToken(content)) return null;
  if (/(?:\.{3}|…)\s*$/.test(content)) return null;
  if (/[,:;]\s*$/.test(content) || /(?:\s|^)[-]\s*$/.test(content)) return "dangling_punctuation";
  if (/[.!?]["')\]]*\s*$/.test(content)) return null;
  const last = content.trim().split(/\s+/).pop() as string;
  const word = last.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "").toLowerCase();
  if (word && DANGLING_LAST_WORD.has(word)) return "dangling_word";
  return null;
}

/**
 * Append the locale footer, or strip one that is already trailing.
 * `alreadyOnThread` means an earlier outbound in this thread already carried
 * the instruction. A control token is never rewritten.
 */
export function applyLeadOptOutFooter(
  body: string,
  opts: { alreadyOnThread: boolean; locale?: string | null }
): string {
  const content = stripTrailingOptOutFooter(body);
  if (!content || isSmsControlToken(content)) return content;
  if (opts.alreadyOnThread) return content;
  // The strip above removed a trailing footer. Putting it back must look for
  // a real instruction, not the word "stop": "Come stop by tomorrow." is not
  // an opt-out line, and it still has to carry one on the first text.
  if (bodyHasOptOutInstruction(content)) return content;
  return ensureStopLanguage(content, stopSuffixForLocale(opts.locale));
}

type ReadResult = { data: unknown; error: { message: string } | null };

/**
 * Finish a query that already names its table literally. The table name
 * stays at the call site so the residency scan can see it. Clients differ:
 * some chain a second eq and limit, some only offer maybeSingle, and a test
 * double is itself thenable.
 */
async function readColumn(
  selected: {
    eq?: (column: string, value: string) => unknown;
    limit?: (n: number) => unknown;
    maybeSingle?: () => unknown;
    then?: (onFulfilled: (value: ReadResult) => unknown, onRejected?: (reason: unknown) => unknown) => unknown;
  },
  phoneColumn: string,
  phone: string,
  column: string,
  label: string
): Promise<string[] | null> {
  try {
    const filtered = typeof selected.eq === "function" ? selected.eq(phoneColumn, phone) : selected;
    const withDeleted =
      filtered && typeof (filtered as { is?: unknown }).is === "function"
        ? (filtered as { is: (column: string, value: null) => unknown }).is("deleted_at", null)
        : filtered;
    // Ask the database for a row that already contains the opt-out sentence.
    // A plain limit of recent rows misses the original STOP once a thread is
    // long, because later sends no longer repeat it.
    const phrase = OPT_OUT_HISTORY_PHRASES.map((item) => `${column}.ilike.%${item}%`).join(",");
    const matched =
      withDeleted && typeof (withDeleted as { or?: unknown }).or === "function"
        ? (withDeleted as { or: (filters: string) => unknown }).or(phrase)
        : withDeleted;
    const narrowed = matched as {
      limit?: (n: number) => unknown;
      maybeSingle?: () => unknown;
      then?: (onFulfilled: (value: ReadResult) => unknown, onRejected?: (reason: unknown) => unknown) => unknown;
    };
    const pending =
      typeof narrowed.limit === "function"
        ? narrowed.limit(1)
        : typeof narrowed.maybeSingle === "function"
          ? narrowed.maybeSingle()
          : narrowed;
    const result = (await pending) as ReadResult;
    if (!result || result.error) return null;
    if (result.data == null) return [];
    const rows = Array.isArray(result.data) ? result.data : [result.data];
    return rows.map((row) => {
      const value = (row as Record<string, unknown> | null)?.[column];
      return typeof value === "string" ? value : "";
    });
  } catch (err) {
    console.warn(
      `opt-out footer history: ${label} read failed`,
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

async function readPreferredLanguage(db: Db, businessId: string, phone: string): Promise<string | null> {
  try {
    // contacts is a KEPT table: the purge leaves it central, and central is
    // the write ingress, so a box read would only be a staler copy.
    const selected = db.from("contacts").select("preferred_language").eq("business_id", businessId);
    const filtered = typeof selected.eq === "function" ? selected.eq("customer_e164", phone) : selected;
    const pending = typeof filtered.limit === "function" ? filtered.limit(1) : filtered;
    const result = (await pending) as ReadResult;
    if (!result || result.error || result.data == null) return null;
    const row = Array.isArray(result.data) ? result.data[0] : result.data;
    const language = (row as { preferred_language?: unknown } | null)?.preferred_language;
    return language === "es" || language === "en" ? language : null;
  } catch {
    return null;
  }
}

/**
 * Whether this contact has already been sent an opt-out instruction.
 *
 * Null means the history could not be read. Callers then leave the body
 * alone: stripping might remove the only footer, and appending might repeat
 * one we failed to see. `sms_outbound_log` is a moved table, so a vps tenant
 * is read from the box. `sms_inbound_jobs` stays central.
 */
export async function leadThreadHasOptOutFooter(
  db: Db,
  businessId: string,
  toE164: string
): Promise<boolean | null> {
  const phone = toE164.trim();
  if (!businessId.trim() || !phone) return null;
  // sms_inbound_jobs stays central. It is not one of the purged tables.
  const replies = await readColumn(
    db.from("sms_inbound_jobs").select("assistant_reply_text").eq("business_id", businessId),
    "customer_e164",
    phone,
    "assistant_reply_text",
    "sms_inbound_jobs"
  );
  let outbound: string[] | null = null;
  try {
    const vps = await edgeIsVpsReadMode(db, businessId);
    if (vps) {
      // Same narrowing as the central arm. A plain limit misses the original
      // STOP once later sends drop the footer, and a soft-deleted row must
      // not count as a footer the contact still has.
      const rows = await edgeReadMovedRowsOrNull<{ body?: string | null }>(db, businessId, {
        table: "sms_outbound_log",
        columns: ["body"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "to_e164", op: "eq", value: phone },
          { column: "deleted_at", op: "is", value: null },
          {
            or: OPT_OUT_HISTORY_PHRASES.map((item) => [
              { column: "body", op: "ilike", value: `%${item}%` }
            ])
          }
        ],
        limit: 1
      });
      outbound = rows === null ? null : rows.map((row) => (typeof row.body === "string" ? row.body : ""));
    } else {
      // Non-vps tenants still hold sms_outbound_log centrally. The vps arm
      // above is the box read, so this branch is never the purged copy.
      outbound = await readColumn(
        db.from("sms_outbound_log").select("body").eq("business_id", businessId),
        "to_e164",
        phone,
        "body",
        "sms_outbound_log"
      );
    }
  } catch (err) {
    console.warn(
      "opt-out footer history: outbound read failed",
      err instanceof Error ? err.message : String(err)
    );
    outbound = null;
  }
  if (outbound === null || replies === null) return null;
  return [...outbound, ...replies].some(bodyHasOptOutInstruction);
}

export type GuardedLeadSms = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Is this send going to the run's lead? The opt-out footer belongs on the
 * customer's first SMS only, so a send to any other number (an owner alert
 * down the send_sms path, a partner text) must not carry it. Both sides are
 * normalized, because the lead var is often hand-typed ("(503) 438-7410")
 * while the resolved recipient is E.164.
 *
 * Fails CLOSED toward the footer: an unknown, placeholder, or unparseable
 * lead phone reads as "this could be the lead", so a lead text never loses
 * its opt-out line because the extraction had not run yet.
 */
export function isLeadSmsRecipient(leadPhone: unknown, toE164: string): boolean {
  if (typeof leadPhone !== "string") return true;
  const lead = normalizeE164(leadPhone);
  if (lead === null) return true;
  const to = normalizeE164(toE164);
  if (to === null) return true;
  return lead === to;
}

/**
 * Refuse a cut-off body. Otherwise append or strip the footer from what the
 * thread has already been sent. A history read that fails leaves the body
 * unchanged. `skipFooter` sends a non-lead recipient's text as authored:
 * the cut-off refusal still applies, but no thread history is read and no
 * footer is appended (an owner alert is not a consumer text).
 */
export async function guardLeadOutboundSms(
  db: Db,
  args: {
    businessId: string;
    toE164: string | string[];
    body: string;
    locale?: string | null;
    skipFooter?: boolean;
  }
): Promise<GuardedLeadSms> {
  const reason = smsBodyIncompleteReason(args.body);
  if (reason) return { ok: false, reason };
  if (args.skipFooter === true) return { ok: true, text: args.body.trim() };
  const recipients = (Array.isArray(args.toE164) ? args.toE164 : [args.toE164])
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (recipients.length === 0) return { ok: true, text: args.body.trim() };
  const flags = await Promise.all(
    recipients.map((to) => leadThreadHasOptOutFooter(db, args.businessId, to))
  );
  if (flags.some((flag) => flag === null)) return { ok: true, text: args.body.trim() };
  const passed = args.locale === "es" || args.locale === "en" ? args.locale : null;
  const locale =
    passed ??
    (recipients.length === 1 ? await readPreferredLanguage(db, args.businessId, recipients[0]) : null);
  return {
    ok: true,
    text: applyLeadOptOutFooter(args.body, {
      alreadyOnThread: flags.every((flag) => flag === true),
      locale
    })
  };
}
