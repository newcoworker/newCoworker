/**
 * Recognizing a human reply to outreach we sent.
 *
 * The inbox triage flow and the email coworker do not share a mailbox, and
 * a tenant can prospect from a mailbox no flow watches. A reply is outreach
 * when it sits on a thread we sent, or when In-Reply-To / References names
 * a message id we stored. Either signal is enough to record the reply and
 * to stop a classifier treating the person as bulk mail.
 */

import { randomUUID } from "node:crypto";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { tenantEmailDomain } from "@/lib/email/tenant-mailbox";
import type { DataApiFilter } from "@/lib/residency/contract";
import { isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import { noteProspectReply } from "./reply";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** How many referenced ids one inbound message is allowed to look up. */
const MAX_REFERENCED_IDS = 8;

const COWORKER_COLUMNS = "thread_id, correspondent_email, last_sent_message_ref";
const EMAIL_LOG_COLUMNS = "to_email, thread_id, message_ref, provider_message_id";

export type OutreachReplyHint = {
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  fromEmail?: string | null;
};

export type OutreachReplyMatch = {
  matched: boolean;
  correspondentEmails: string[];
};

export type OutreachInboxMessage = OutreachReplyHint & {
  bodyText?: string | null;
};

/** RFC Message-Id for one outreach send. Stored on email_log.message_ref. */
export function outreachRfcMessageId(id: string = randomUUID()): string {
  return `<outreach.${id}@${tenantEmailDomain()}>`;
}

/**
 * One internet-message header value, compared case-insensitively on the name.
 * Empty when the header is missing, which is the normal case.
 */
export function internetHeader(
  headers: Array<{ name?: string; value?: string }> | null | undefined,
  name: string
): string {
  const want = name.trim().toLowerCase();
  if (!want) return "";
  for (const header of headers ?? []) {
    if ((header.name ?? "").trim().toLowerCase() !== want) continue;
    const value = (header.value ?? "").trim();
    if (value) return value;
  }
  return "";
}

/** Angle-bracket message ids, else whitespace tokens that look like ids. */
function referencedMessageIds(header: string | null | undefined): string[] {
  const raw = (header ?? "").trim();
  if (!raw) return [];
  const bracketed = raw.match(/<[^<>\s]+@[^<>\s]+>/g);
  const tokens =
    bracketed && bracketed.length > 0
      ? bracketed
      : raw.split(/\s+/).filter((token) => token.includes("@"));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokens) {
    const value = token.trim();
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= MAX_REFERENCED_IDS) break;
  }
  return out;
}

function idVariants(id: string): string[] {
  const trimmed = id.trim();
  const inner = trimmed.replace(/^<|>$/g, "");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of [trimmed, inner, `<${inner}>`]) {
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

type LookupRow = Record<string, unknown>;

type FilterBuilder = {
  eq: (column: string, value: string) => FilterBuilder;
  in: (column: string, values: string[]) => FilterBuilder;
  limit: (count: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

function keptRows(data: unknown): LookupRow[] {
  if (!Array.isArray(data)) return [];
  return data.filter((row): row is LookupRow => !!row && typeof row === "object");
}

async function lookupCoworkerThreads(
  db: SupabaseClient,
  filters: Array<[string, string]>,
  inn?: [string, string[]]
): Promise<LookupRow[] | null> {
  try {
    let query = db.from("email_coworker_threads").select(COWORKER_COLUMNS) as unknown as FilterBuilder;
    for (const [column, value] of filters) query = query.eq(column, value);
    if (inn) query = query.in(inn[0], inn[1]);
    const { data, error } = await query.limit(5);
    if (error) return null;
    return keptRows(data);
  } catch {
    return null;
  }
}

/**
 * Outbound email_log rows that prove this message answers mail we sent.
 * email_log is purged from central for a vps tenant, and a follow-up reply
 * often arrives after that keep window, so the box copy is the one that
 * still has the send.
 */
async function lookupOutboundEmailLog(
  businessId: string,
  db: SupabaseClient,
  vps: boolean,
  filters: Array<[string, string]>,
  inn?: [string, string[]]
): Promise<LookupRow[] | null> {
  if (vps) {
    try {
      const boxFilters: DataApiFilter[] = filters.map(([column, value]) => ({
        column,
        op: "eq",
        value
      }));
      if (inn) boxFilters.push({ column: inn[0], op: "in", value: inn[1] });
      const rows = await readMovedRows<LookupRow>(businessId, {
        table: "email_log",
        columns: EMAIL_LOG_COLUMNS.split(", "),
        filters: boxFilters,
        limit: 5
      });
      return keptRows(rows);
    } catch {
      return null;
    }
  }
  try {
    let query = db.from("email_log").select(EMAIL_LOG_COLUMNS) as unknown as FilterBuilder;
    for (const [column, value] of filters) query = query.eq(column, value);
    if (inn) query = query.in(inn[0], inn[1]);
    const { data, error } = await query.limit(5);
    if (error) return null;
    return keptRows(data);
  } catch {
    return null;
  }
}

async function outreachReadIsOnBox(businessId: string, db: SupabaseClient): Promise<boolean> {
  try {
    return await isVpsReadMode(businessId, db);
  } catch {
    return false;
  }
}

/** Statuses that mean we already sent this prospect mail. */
const EMAILED_STATUSES = new Set(["sent", "replied", "booked", "unsubscribed"]);

/**
 * A ledger row we have already mailed. `sent_at` covers a later status
 * (a bounce marks the row failed) that still had a real send behind it.
 * A draft we have not sent is not a reply target.
 */
function prospectWasEmailed(row: LookupRow): boolean {
  const status = typeof row.status === "string" ? row.status : "";
  if (EMAILED_STATUSES.has(status)) return true;
  return typeof row.sent_at === "string" && row.sent_at.trim() !== "";
}

/**
 * Outlook send does not return a conversation id and cannot stamp a
 * Message-ID we choose, so In-Reply-To will not name anything we stored.
 * The sender is the remaining proof, and only on a message that is itself
 * a reply. A newsletter from the same address has no In-Reply-To, and
 * matching it would treat the footer word "unsubscribe" as an opt-out.
 * Null on a read failure, false when the address is not one we emailed.
 */
async function lookupEmailedProspect(
  db: SupabaseClient,
  businessId: string,
  email: string
): Promise<boolean | null> {
  try {
    let query = db.from("outreach_prospects").select("status, sent_at") as unknown as FilterBuilder;
    query = query.eq("business_id", businessId);
    query = query.eq("email", email);
    const { data, error } = await query.limit(1);
    if (error) return null;
    const row = keptRows(data)[0];
    if (!row) return false;
    return prospectWasEmailed(row);
  } catch {
    return null;
  }
}

function absorb(rows: LookupRow[], emails: Set<string>): boolean {
  if (rows.length === 0) return false;
  for (const row of rows) {
    for (const key of ["correspondent_email", "to_email"] as const) {
      const value = row[key];
      if (typeof value !== "string") continue;
      const email = value.trim().toLowerCase();
      if (email.includes("@")) emails.add(email);
    }
  }
  return true;
}

/**
 * Whether this inbound message answers outreach we sent. Null on a read
 * failure, which is the same degrade as "we have not replied": the poll
 * still classifies the mail, it just does not claim the outreach signal.
 */
export async function findOutreachReply(
  businessId: string,
  msg: OutreachReplyHint,
  db: SupabaseClient
): Promise<OutreachReplyMatch | null> {
  const threadId = msg.threadId?.trim() ?? "";
  const fromEmail = msg.fromEmail?.trim().toLowerCase() ?? "";
  const sender = fromEmail.includes("@") ? fromEmail : "";
  // A reply header is required for the sender fallback. Without it, mail
  // from a prospect we already emailed (a newsletter, a receipt) is not a
  // reply to the pitch, and its footer must not unsubscribe them.
  const replyHeader = Boolean((msg.inReplyTo ?? "").trim() || (msg.references ?? "").trim());
  const referenced = [
    ...referencedMessageIds(msg.inReplyTo),
    ...referencedMessageIds(msg.references)
  ];
  const variants: string[] = [];
  const seen = new Set<string>();
  for (const id of referenced) {
    for (const variant of idVariants(id)) {
      const key = variant.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      variants.push(variant);
    }
  }
  if (!threadId && variants.length === 0 && !(sender && replyHeader)) {
    return { matched: false, correspondentEmails: [] };
  }

  const vps = await outreachReadIsOnBox(businessId, db);
  const emails = new Set<string>();
  let matched = false;

  if (threadId) {
    const threads = await lookupCoworkerThreads(db, [
      ["business_id", businessId],
      ["thread_id", threadId]
    ]);
    if (threads === null) return null;
    if (absorb(threads, emails)) matched = true;

    const logged = await lookupOutboundEmailLog(businessId, db, vps, [
      ["business_id", businessId],
      ["direction", "outbound"],
      ["thread_id", threadId]
    ]);
    if (logged === null) return null;
    if (absorb(logged, emails)) matched = true;
  }

  if (!matched && variants.length > 0) {
    const byRef = await lookupOutboundEmailLog(
      businessId,
      db,
      vps,
      [
        ["business_id", businessId],
        ["direction", "outbound"]
      ],
      ["message_ref", variants]
    );
    if (byRef === null) return null;
    if (absorb(byRef, emails)) matched = true;
  }

  if (!matched && variants.length > 0) {
    const byProvider = await lookupOutboundEmailLog(
      businessId,
      db,
      vps,
      [
        ["business_id", businessId],
        ["direction", "outbound"]
      ],
      ["provider_message_id", variants]
    );
    if (byProvider === null) return null;
    if (absorb(byProvider, emails)) matched = true;
  }

  if (!matched && variants.length > 0) {
    const bySent = await lookupCoworkerThreads(
      db,
      [["business_id", businessId]],
      ["last_sent_message_ref", variants]
    );
    if (bySent === null) return null;
    if (absorb(bySent, emails)) matched = true;
  }

  if (!matched && sender && replyHeader) {
    const emailed = await lookupEmailedProspect(db, businessId, sender);
    if (emailed === null) return null;
    if (emailed) {
      emails.add(sender);
      matched = true;
    }
  }

  return { matched, correspondentEmails: [...emails] };
}

/**
 * Record ledger replies for inbox messages that answer outreach we sent.
 * Returns how many messages matched. A read failure on one message skips
 * that message and continues.
 */
export async function scanOutreachInboxReplies(
  businessId: string,
  messages: OutreachInboxMessage[],
  db: SupabaseClient,
  deps?: {
    find?: typeof findOutreachReply;
    note?: typeof noteProspectReply;
  }
): Promise<number> {
  const find = deps?.find ?? findOutreachReply;
  const note = deps?.note ?? noteProspectReply;
  let matched = 0;
  for (const message of messages) {
    let hit: OutreachReplyMatch | null = null;
    try {
      hit = await find(businessId, message, db);
    } catch {
      continue;
    }
    if (!hit?.matched) continue;
    matched += 1;
    await note(
      businessId,
      [message.fromEmail, ...hit.correspondentEmails],
      message.bodyText ?? "",
      db
    );
  }
  return matched;
}
