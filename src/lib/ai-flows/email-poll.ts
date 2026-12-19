/**
 * Inbound-email trigger poller.
 *
 * Driven by /api/internal/aiflow-email-poll (which the ai-flow-worker's cron
 * tick kicks ~1/min): finds every ENABLED flow whose trigger channel is
 * "email", reads the watched mailbox's recent inbox messages through the same
 * workspace connection the send path uses, evaluates the flow's conditions over
 * subject + body, and enqueues a queued ai_flow_run per match.
 *
 * Exactly-once: the run's dedupe_key is `email:<provider message id>` and
 * ai_flow_runs has a unique (flow_id, dedupe_key) index, so re-reading the
 * same messages never double-enqueues. Read efficiency: ai_flow_email_seen
 * markers record every (flow, message) evaluation, match or not, so the
 * per-poll read cap is only spent on unevaluated mail; the markers are an
 * optimization, not a correctness dependency (losing them just re-reads, and
 * the dedupe keys absorb that).
 *
 * Failure isolation: one mailbox failing (revoked grant, missing read scope,
 * provider 5xx) logs to system_logs and moves on; it can never block other
 * tenants' flows or the worker tick that kicked the poll.
 *
 * Mark-handled: when a Gmail message starts a run of a flow that can itself
 * answer the email (the flow has a send_email step), the message is marked
 * read in the owner's mailbox (best-effort, once per message even if several
 * flows matched), so the inbox reflects that the AI coworker handled it.
 * This is the write half of the gmail.modify grant the Google OAuth
 * verification declares: read, reply from the owner's address, mark handled.
 * Notify-only flows (e.g. inbox triage that texts the owner) leave read
 * state alone: the owner still has to read those emails, and a triage flow
 * silently marking them read makes the inbox lie about what needs attention.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { connectionEmail } from "@/lib/email/mailbox-options";
import { tenantEmailDomain } from "@/lib/email/tenant-mailbox";
import { getWorkspaceOAuthConnection } from "@/lib/db/workspace-oauth-connections";
import { getBusinessTimezone } from "@/lib/db/businesses";
import { isEmailProviderConfigKey, providerFromKey } from "@/lib/voice-tools/connections";
import { enqueueAiFlowRun } from "@/lib/ai-flows/db";
import {
  buildEmailThreadContext,
  emailTriggerScope,
  evaluateTriggerConditions,
  formatRelationshipHint,
  htmlToText,
  looksLikeStrippedTemplate,
  EMAIL_THREAD_PRIOR_MAX,
  type EmailThreadPriorMessage,
  type InboundEmailMessage
} from "@/lib/ai-flows/trigger-eval";
import { recordFailure, recordSystemLog } from "@/lib/db/system-logs";
import { providerFailureDetail } from "@/lib/workspace/failure-detail";
import {
  listPriorEmailLogForThreadAndSender,
  recordInboundTriggerEmail,
  type PriorEmailLogRow
} from "@/lib/db/email-log";
import { findContactsByEmails } from "@/lib/db/contact-emails";
import { findOutreachReply, internetHeader, type OutreachReplyMatch } from "@/lib/outreach/inbound-reply";
import { noteProspectReply } from "@/lib/outreach/reply";
import type { TriggerCondition } from "@/lib/ai-flows/schema";
import {
  resolveFromMatchesRefValues,
  type ContactRefSupabase
} from "../../../supabase/functions/_shared/ai_flows/contact_ref";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** How far back each poll looks. Must exceed the poll interval (~1 min). */
export const EMAIL_POLL_LOOKBACK_MINUTES = 15;

/** Provider page size per list request. */
export const EMAIL_POLL_PAGE_SIZE = 25;

/**
 * Hard cap on messages READ (bodies fetched + conditions evaluated) per
 * mailbox per poll. Messages every flow on the mailbox has already evaluated
 * (per ai_flow_email_seen markers, written for matches AND non-matches) are
 * filtered out BEFORE the cap is applied, neither provider guarantees list
 * order, so the cap must never be allowed to repeatedly select the same
 * already-read subset and starve the rest. With that filter, each poll reads
 * up to 100 unevaluated messages, so a burst drains at ~100/minute and only
 * a burst that outruns that for the whole lookback window loses mail (the
 * poller logs an overflow warning whenever a poll can't cover the remainder,
 * so that is visible instead of silent).
 */
export const EMAIL_POLL_MAX_MESSAGES = 100;

/**
 * Runaway-chain guard on provider list pagination per mailbox per poll.
 * Sized so it never binds before read throughput does: mail stays in the
 * lookback window for LOOKBACK minutes and the poller evaluates up to
 * MAX_MESSAGES per minute-tick, so LOOKBACK × MAX_MESSAGES is the most a
 * mailbox can ever drain before mail ages out, and this many pages lists
 * exactly that volume. It therefore only stops buggy or looping pagination
 * chains, never a drainable backlog.
 */
export const EMAIL_POLL_MAX_LIST_PAGES =
  (EMAIL_POLL_LOOKBACK_MINUTES * EMAIL_POLL_MAX_MESSAGES) / EMAIL_POLL_PAGE_SIZE;

/**
 * Page cap on one message's Microsoft attachment listing ($top=100 per
 * page). Bounds a looping @odata.nextLink chain; a message with more
 * attachments than this still reports the first thousand.
 */
const MICROSOFT_ATTACHMENT_MAX_PAGES = 10;

/** How long evaluation markers are kept (≫ lookback, so never re-read). */
export const EMAIL_SEEN_RETENTION_MINUTES = 24 * 60;

/** Resolves which message ids every flow on the mailbox has already evaluated. */
type HandledLookup = (messageIds: string[]) => Promise<Set<string>>;

type EmailFlow = {
  id: string;
  business_id: string;
  connectionId: string;
  /**
   * One condition list per email trigger the flow has ON THIS MAILBOX (OR
   * semantics): a message matches the flow when any list matches. A flow
   * watching two different mailboxes appears once per mailbox group.
   */
  conditionSets: TriggerCondition[][];
  /**
   * Whether the flow can answer the email itself (a send_email step anywhere
   * in its step tree, branch arms included). Only such flows mark the
   * triggering Gmail message read; notify-only flows must leave the owner's
   * unread state alone.
   */
  handlesEmail: boolean;
};

export type EmailPollResult = {
  flows: number;
  mailboxes: number;
  messages: number;
  enqueued: number;
};

/** "Display Name <user@host>" → "user@host" (already-bare addresses pass through). */
export function parseFromAddress(raw: string): string {
  const m = /<([^<>]+)>/.exec(raw);
  return (m ? m[1] : raw).trim();
}

type GmailPart = {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailPart[];
};

/** Base64url → utf8 (Node's base64 decoder is tolerant and never throws). */
function b64UrlDecode(data: string): string {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

/** Flatten a Gmail payload part tree, parents before children. */
function gmailParts(payload: GmailPart | undefined): GmailPart[] {
  if (!payload) return [];
  const flat: GmailPart[] = [];
  const walk = (part: GmailPart) => {
    flat.push(part);
    for (const child of part.parts ?? []) walk(child);
  };
  walk(payload);
  return flat;
}

/**
 * Pull readable text out of a Gmail `payload` part tree: prefer a real
 * text/plain part, falling back to the text/html part collapsed properly
 * when the plain part carries no evidence of its own. Pure + exported for
 * tests.
 *
 * The fallback cases, all seen live on automated mail:
 * - the plain part is tag-stripped template source (some senders flatten
 *   their HTML naively, leaving stylesheets and `*|MC:...|*` merge tags in
 *   the "text"; same detection as the tenant-mailbox worker);
 * - the plain part is only the subject line repeated (a payment receipt
 *   whose amount, paid date and invoice number lived solely in the HTML
 *   part classified as automated mail because the classifier saw the
 *   subject twice and nothing else);
 * - the plain part is thin next to a much richer HTML part (under ~200
 *   chars and the HTML text at least 3x longer).
 * When the HTML part collapses to nothing, the plain part stands.
 */
export function gmailBodyText(payload: GmailPart | undefined, subject?: string): string {
  const flat = gmailParts(payload);
  const plain = flat.find((part) => part.mimeType === "text/plain" && part.body?.data);
  const html = flat.find((part) => part.mimeType === "text/html" && part.body?.data);
  const plainText = plain ? b64UrlDecode(plain.body!.data!) : "";
  const htmlText = html ? htmlToText(b64UrlDecode(html.body!.data!)) : "";
  if (!htmlText.trim()) return plainText;
  if (!plainText.trim()) return htmlText;
  if (looksLikeStrippedTemplate(plainText)) return htmlText;
  const collapse = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
  const subjectText = collapse(subject ?? "");
  if (subjectText && collapse(plainText) === subjectText) return htmlText;
  const plainLength = plainText.trim().length;
  if (plainLength < 200 && htmlText.trim().length >= plainLength * 3) return htmlText;
  return plainText;
}

/** The raw text/html part of a Gmail message, when one is present. */
export function gmailBodyHtml(payload: GmailPart | undefined): string | undefined {
  const html = gmailParts(payload).find(
    (part) => part.mimeType === "text/html" && part.body?.data
  );
  return html ? b64UrlDecode(html.body!.data!) : undefined;
}

/**
 * Attachment metadata from a Gmail payload: every part with a non-empty
 * filename, nested parts included, minus inline parts. An image embedded
 * in the HTML body carries a filename too, but it is body decoration, not
 * something the sender attached: a Content-Disposition starting with
 * "inline" marks it, and so does a Content-ID on an image part whose
 * disposition is not "attachment". Large parts carry body.attachmentId
 * instead of inline data; the metadata is read either way and nothing
 * here throws on a part with no body at all.
 */
export function gmailAttachments(
  payload: GmailPart | undefined
): NonNullable<InboundEmailMessage["attachments"]> {
  const isInlinePart = (part: GmailPart): boolean => {
    const disposition = gmailHeader(part.headers, "Content-Disposition").trim().toLowerCase();
    if (disposition.startsWith("inline")) return true;
    return (
      (part.mimeType ?? "").toLowerCase().startsWith("image/") &&
      gmailHeader(part.headers, "Content-ID").trim().length > 0 &&
      !disposition.startsWith("attachment")
    );
  };
  return gmailParts(payload)
    .filter((part) => (part.filename ?? "").trim().length > 0 && !isInlinePart(part))
    .map((part) => ({
      filename: part.filename!.trim(),
      mimeType: part.mimeType ?? "application/octet-stream",
      sizeBytes: part.body?.size ?? 0,
      ...(part.body?.attachmentId ? { attachmentId: part.body.attachmentId } : {})
    }));
}

/**
 * The raw text/calendar (ICS) part of a Gmail message, when one is attached.
 * A calendar invite's DTSTART is the machine-readable start time; the body
 * prose is the fallback. Empty when the message carries no ICS part, so the
 * invite helper falls back to the body text.
 */
export function gmailIcsText(payload: GmailPart | undefined): string {
  const ics = gmailParts(payload).find(
    (part) => part.mimeType === "text/calendar" && part.body?.data
  );
  return ics ? b64UrlDecode(ics.body!.data!) : "";
}

type GmailHeader = { name?: string; value?: string };

/** Case-insensitive Gmail header lookup. */
export function gmailHeader(headers: GmailHeader[] | undefined, name: string): string {
  const h = (headers ?? []).find((x) => (x.name ?? "").toLowerCase() === name.toLowerCase());
  return h?.value ?? "";
}

type MailboxFetch = { messages: InboundEmailMessage[]; overflowed: boolean };

async function fetchGmailMessages(
  businessId: string,
  link: { connectionId: string; providerConfigKey: string },
  sinceMs: number,
  alreadyHandled: HandledLookup
): Promise<MailboxFetch> {
  // `-from:me` is the loop breaker, and it has to be the PROVIDER's idea of
  // "me", not ours. Live, Aug 7 2026: the sales arm replied-all, which cc'd
  // team@newcoworker.com (our own alias, since the Cloudflare catch-all
  // forwards it into this very mailbox). The reply came straight back as
  // genuinely RECEIVED mail, matched the flow again, drafted another reply,
  // and went round six times before Brian stopped it.
  //
  // `in:inbox` does not help: a self-addressed message really is delivered to
  // the inbox. Nor does an address list of ours, because the send went out as
  // a send-as ALIAS (team@) rather than the account (newcoworkerteam@). Gmail
  // resolves `me` to the account AND every configured send-as alias, which is
  // exactly the set we cannot enumerate ourselves. Verified against the live
  // HQ mailbox: it drops all seven self-sent copies and keeps the real lead.
  const q = encodeURIComponent(`in:inbox after:${Math.floor(sinceMs / 1000)} -from:me`);
  // List the whole lookback window first (id-only pages are cheap), Gmail's
  // list order is NOT guaranteed, so capping mid-listing could repeatedly
  // keep the same arbitrary subset and starve the rest across ticks.
  const ids: string[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  do {
    const page = await workspaceProxyForBusiness(businessId, link, {
      endpoint:
        `/gmail/v1/users/me/messages?maxResults=${EMAIL_POLL_PAGE_SIZE}&q=${q}` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""),
      method: "GET"
    });
    if (!page) throw new Error("email_not_connected");
    const d = page.data as { messages?: Array<{ id?: string }>; nextPageToken?: string };
    for (const m of d?.messages ?? []) {
      if (typeof m.id === "string") ids.push(m.id);
    }
    pageToken = d?.nextPageToken;
    pages += 1;
    // The page guard lists more ids than the lookback window can ever drain
    // (see EMAIL_POLL_MAX_LIST_PAGES), so hitting it means mail is arriving
    // faster than it can possibly be evaluated, flagged as overflow below.
  } while (pageToken && pages < EMAIL_POLL_MAX_LIST_PAGES);
  let overflowed = pageToken !== undefined;
  // Already-evaluated messages must not consume the read budget, so a burst
  // larger than one poll's cap still drains across subsequent ticks.
  const handled = await alreadyHandled(ids);
  const pending = ids.filter((id) => !handled.has(id));
  if (pending.length > EMAIL_POLL_MAX_MESSAGES) {
    overflowed = true;
    pending.length = EMAIL_POLL_MAX_MESSAGES;
  }
  const out: InboundEmailMessage[] = [];
  for (const id of pending) {
    const res = await workspaceProxyForBusiness(businessId, link, {
      endpoint: `/gmail/v1/users/me/messages/${id}?format=full`,
      method: "GET"
    });
    /* c8 ignore next -- the link verified above; a mid-loop revoke just skips the message */
    if (!res) continue;
    const msg = res.data as {
      payload?: GmailPart & { headers?: GmailHeader[] };
      internalDate?: string;
      threadId?: string;
    };
    const headers = msg.payload?.headers;
    // internalDate is epoch-ms-as-string; a malformed value must degrade to
    // "no timestamp", not throw and abort the whole mailbox poll.
    const internalMs = Number(msg.internalDate);
    const icsText = gmailIcsText(msg.payload);
    const subject = gmailHeader(headers, "Subject");
    const bodyHtml = gmailBodyHtml(msg.payload);
    const attachments = gmailAttachments(msg.payload);
    out.push({
      id,
      fromEmail: parseFromAddress(gmailHeader(headers, "From")),
      subject,
      bodyText: gmailBodyText(msg.payload, subject),
      ...(bodyHtml ? { bodyHtml } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      // The ICS part, when the message carries one: its DTSTART is the
      // machine-readable invite start. Omitted when absent, like threadId.
      ...(icsText ? { icsText } : {}),
      // Gmail groups a conversation under one threadId, which every reply
      // shares. Carried through to {{trigger.thread_id}} so a notify step can
      // cool down per CONVERSATION instead of texting once per reply.
      ...(typeof msg.threadId === "string" && msg.threadId.trim()
        ? { threadId: msg.threadId.trim() }
        : {}),
      // The RFC Message-Id, which In-Reply-To and References carry. Same
      // header read the email coworker's own fetcher does
      // (src/lib/email-coworker/mailbox.ts); a reply into this thread needs
      // it alongside the threadId.
      ...(gmailHeader(headers, "Message-Id").trim()
        ? { messageRef: gmailHeader(headers, "Message-Id").trim() }
        : {}),
      // Who else was on the message. An introduction puts the PROSPECT here
      // and the introducer in From, so a reply addressed only to From reaches
      // the person doing the favor and never the lead.
      ...(gmailHeader(headers, "To").trim() ? { toRecipients: gmailHeader(headers, "To") } : {}),
      ...(gmailHeader(headers, "Cc").trim() ? { ccRecipients: gmailHeader(headers, "Cc") } : {}),
      ...(gmailHeader(headers, "In-Reply-To").trim()
        ? { inReplyTo: gmailHeader(headers, "In-Reply-To").trim() }
        : {}),
      ...(gmailHeader(headers, "References").trim()
        ? { references: gmailHeader(headers, "References").trim() }
        : {}),
      receivedAt:
        msg.internalDate && Number.isFinite(internalMs)
          ? new Date(internalMs).toISOString()
          : undefined
    });
  }
  return { messages: out, overflowed };
}

/**
 * Mark a Gmail message read once a run has been enqueued for it (remove the
 * UNREAD label via users.messages.modify). Only called for flows that can
 * answer the email themselves (send_email step); see the header comment.
 * Best-effort by design: the run is already durably enqueued, so a failure
 * here only logs a warning; it must never fail the poll or the run.
 * Microsoft mailboxes are untouched (their granted scope set has no
 * equivalent commitment).
 */
export async function markGmailMessageHandled(
  businessId: string,
  link: { connectionId: string; providerConfigKey: string },
  messageId: string
): Promise<void> {
  try {
    const res = await workspaceProxyForBusiness(businessId, link, {
      endpoint: `/gmail/v1/users/me/messages/${messageId}/modify`,
      method: "POST",
      data: { removeLabelIds: ["UNREAD"] }
    });
    if (!res) throw new Error("email_not_connected");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await recordSystemLog({
      businessId,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_email_mark_read_failed",
      message: `Could not mark triggering email read: ${message}`,
      payload: { message_id: messageId }
    });
  }
}

type GraphMessage = {
  id?: string;
  conversationId?: string;
  internetMessageId?: string;
  internetMessageHeaders?: Array<{ name?: string; value?: string }>;
  subject?: string;
  from?: { emailAddress?: { address?: string } };
  body?: { contentType?: string; content?: string };
  receivedDateTime?: string;
  isDraft?: boolean;
  hasAttachments?: boolean;
};

async function fetchMicrosoftMessages(
  businessId: string,
  link: { connectionId: string; providerConfigKey: string },
  sinceMs: number,
  alreadyHandled: HandledLookup
): Promise<MailboxFetch> {
  const sinceIso = new Date(sinceMs).toISOString();
  const params =
    `$filter=${encodeURIComponent(`receivedDateTime ge ${sinceIso}`)}` +
    `&$orderby=${encodeURIComponent("receivedDateTime desc")}` +
    `&$top=${EMAIL_POLL_PAGE_SIZE}` +
    `&$select=id,conversationId,internetMessageId,internetMessageHeaders,subject,from,body,receivedDateTime,hasAttachments`;
  // mailFolders/inbox only, /me/messages spans Sent/Drafts too, and a flow
  // must never trigger on mail the owner sent.
  let endpoint = `/v1.0/me/mailFolders/inbox/messages?${params}`;
  const rows: Array<GraphMessage & { id: string }> = [];
  let overflowed = false;
  let pages = 0;
  for (;;) {
    const res = await workspaceProxyForBusiness(businessId, link, { endpoint, method: "GET" });
    if (!res) throw new Error("email_not_connected");
    const d = res.data as { value?: GraphMessage[]; "@odata.nextLink"?: string };
    // Graph pages carry full bodies, so the budget is enforced while paging,
    // but only NEW messages count against it, letting later ticks page past
    // the already-handled head of a burst down to the unprocessed remainder.
    const pageRows = (d?.value ?? []).filter(
      (r): r is GraphMessage & { id: string } => typeof r.id === "string"
    );
    const handled = await alreadyHandled(pageRows.map((r) => r.id));
    rows.push(...pageRows.filter((r) => !handled.has(r.id)));
    pages += 1;
    const next = d?.["@odata.nextLink"];
    if (!next) break;
    // The page guard spans more mail than the lookback window can ever
    // drain (see EMAIL_POLL_MAX_LIST_PAGES), so even an all-handled backlog
    // (e.g. right after adding a new flow) never hides reachable mail,
    // hitting either bound means the remainder genuinely can't be read yet.
    if (rows.length >= EMAIL_POLL_MAX_MESSAGES || pages >= EMAIL_POLL_MAX_LIST_PAGES) {
      overflowed = true;
      break;
    }
    // nextLink is an absolute Graph URL; the proxy wants the path + query.
    const u = new URL(next);
    endpoint = u.pathname + u.search;
  }
  // A partial last page can overshoot the cap; enforce it exactly.
  if (rows.length > EMAIL_POLL_MAX_MESSAGES) {
    rows.length = EMAIL_POLL_MAX_MESSAGES;
    overflowed = true;
  }
  const messages: InboundEmailMessage[] = [];
  for (const r of rows) {
    const inReplyTo = internetHeader(r.internetMessageHeaders, "In-Reply-To");
    const references = internetHeader(r.internetMessageHeaders, "References");
    const threadId = r.conversationId?.trim() ?? "";
    const messageRef = r.internetMessageId?.trim() ?? "";
    const isHtml = r.body?.contentType?.toLowerCase() === "html";
    // Attachment names only when Graph says there are any: one extra call
    // per such message, best-effort, so a failed listing degrades to the
    // metadata-free message this path always produced.
    let attachments: InboundEmailMessage["attachments"];
    if (r.hasAttachments) {
      try {
        // Page the listing: Graph's default page can cut a many-attachment
        // message short, losing filenames and attachment_count. Inline
        // parts (images embedded in the body) are not attachments.
        const listed: Array<{
          name?: string;
          contentType?: string;
          size?: number;
          isInline?: boolean;
        }> = [];
        let attEndpoint =
          `/v1.0/me/messages/${encodeURIComponent(r.id)}/attachments` +
          `?$select=name,contentType,size,isInline&$top=100`;
        for (let page = 0; page < MICROSOFT_ATTACHMENT_MAX_PAGES; page++) {
          const attRes = await workspaceProxyForBusiness(businessId, link, {
            endpoint: attEndpoint,
            method: "GET"
          });
          if (!attRes) throw new Error("email_not_connected");
          const attData = attRes.data as {
            value?: typeof listed;
            "@odata.nextLink"?: string;
          };
          listed.push(...(attData?.value ?? []));
          const next = attData?.["@odata.nextLink"];
          if (!next) break;
          // nextLink is an absolute Graph URL; the proxy wants path + query.
          const u = new URL(next);
          attEndpoint = u.pathname + u.search;
        }
        attachments = listed
          .filter((a) => (a.name ?? "").trim().length > 0 && a.isInline !== true)
          .map((a) => ({
            filename: a.name!.trim(),
            mimeType: a.contentType ?? "application/octet-stream",
            sizeBytes: a.size ?? 0
          }));
      } catch (e) {
        console.error(
          "microsoft attachment listing",
          e instanceof Error ? e.message : String(e)
        );
        attachments = undefined;
      }
    }
    messages.push({
      id: r.id,
      fromEmail: r.from?.emailAddress?.address ?? "",
      subject: r.subject ?? "",
      bodyText: isHtml ? htmlToText(r.body?.content ?? "") : (r.body?.content ?? ""),
      ...(isHtml && r.body?.content ? { bodyHtml: r.body.content } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(threadId ? { threadId } : {}),
      ...(messageRef ? { messageRef } : {}),
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references ? { references } : {}),
      receivedAt: r.receivedDateTime
    });
  }
  return { messages, overflowed };
}

/**
 * Whether a stored step tree ALWAYS answers the email: an unconditional
 * `send_email` on the trunk.
 *
 * This used to accept a send_email ANYWHERE, including inside a branch arm or
 * behind a `when` guard. That held while a flow was either a responder or a
 * notifier, and broke the moment one flow became both: the HQ inbox triage
 * grew a reply arm for sales leads, flipped to "answers email", and started
 * marking Zapier newsletters read on the way past. The header comment on this
 * module already warned that "a triage flow silently marking them read makes
 * the inbox lie about what needs attention", the predicate was just too
 * generous to honor it.
 *
 * Deliberately conservative. A `when`, a branch arm, or an approval gate all
 * mean the send MIGHT not happen, and the poll cannot know at enqueue time
 * whether it will. Guessing wrong in this direction leaves a message unread
 * that we answered, which the owner notices and shrugs at; guessing wrong the
 * other way hides mail nobody has looked at.
 *
 * A flow that wants a conditionally-answered message marked read should say
 * so where it knows the answer: an `email_organize` step with
 * `markRead: true` on the arm that did the replying.
 *
 * Schema-tolerant like collectRawWorkspaceConnectionRefs: stored definitions
 * can predate the current schema, and unknown shapes contribute nothing.
 */
function rawStepsSendEmail(steps: unknown[]): boolean {
  for (const raw of steps) {
    if (!raw || typeof raw !== "object") continue;
    const step = raw as { type?: unknown; when?: unknown };
    // Trunk only, and unguarded: nested arms are conditional by construction.
    if (step.type === "send_email" && step.when === undefined) return true;
  }
  return false;
}

function emailFlowsFrom(
  rows: Array<{ id: string; business_id: string; definition: unknown }>
): EmailFlow[] {
  const out: EmailFlow[] = [];
  for (const row of rows) {
    const def = row.definition as {
      trigger?: { channel?: string; connectionId?: unknown; conditions?: unknown };
      triggers?: Array<{ channel?: string; connectionId?: unknown; conditions?: unknown }>;
      steps?: unknown[];
    } | null;
    const handlesEmail = Array.isArray(def?.steps) && rawStepsSendEmail(def.steps);
    // Collect every email trigger in the flow's set, merging the ones that
    // watch the same mailbox into one entry (OR across condition lists) so a
    // flow never appears twice in a mailbox group (the seen-marker math and
    // the per-flow ref cache both key on flow id).
    const byConnection = new Map<string, TriggerCondition[][]>();
    for (const trig of [def?.trigger, ...(def?.triggers ?? [])]) {
      if (trig?.channel !== "email" || typeof trig.connectionId !== "string") continue;
      const sets = byConnection.get(trig.connectionId) ?? [];
      sets.push(Array.isArray(trig.conditions) ? (trig.conditions as TriggerCondition[]) : []);
      byConnection.set(trig.connectionId, sets);
    }
    for (const [connectionId, conditionSets] of byConnection) {
      out.push({ id: row.id, business_id: row.business_id, connectionId, conditionSets, handlesEmail });
    }
  }
  return out;
}

/**
 * Is this message one of OURS coming back at us?
 *
 * The second layer of the self-reply guard. `-from:me` handles Gmail using the
 * provider's own alias list, but Outlook has no equivalent in its filter and a
 * forwarded self-send lands in the inbox there too. This catches what we can
 * name without the provider's help: the account behind the OAuth grant, and
 * anything on the tenant email domain, which is where the AI mailbox and the
 * catch-all aliases (team@, contact@) live.
 *
 * It is deliberately not the only guard. It cannot know a send-as alias on an
 * unrelated domain, which is why the Gmail query carries `-from:me` as well.
 */
export function isOwnOutboundSender(
  fromEmail: string,
  accountEmail: string | null | undefined,
  tenantDomain: string
): boolean {
  const from = fromEmail.trim().toLowerCase();
  if (!from) return false;
  const account = (accountEmail ?? "").trim().toLowerCase();
  if (account && from === account) return true;
  const at = from.lastIndexOf("@");
  return at !== -1 && from.slice(at + 1) === tenantDomain.trim().toLowerCase();
}

/**
 * Of these conversation ids, which has this business already SENT on?
 *
 * The signal behind {{trigger.thread_has_our_reply}}. A message on a thread we
 * are already part of is the next turn of a correspondence, never a broadcast,
 * and that holds regardless of how the sender words the subject. Live, Aug 9
 * 2026: Google acknowledged our own OAuth verification request on a thread
 * Brian had replied to on Jul 30, and it was filed as routine and binned.
 *
 * Best-effort by design. A read failure returns an empty set, which is exactly
 * the behaviour before this existed, so a database blip degrades the triage
 * rather than stopping the poll.
 */
export async function threadsWeHaveRepliedOn(
  businessId: string,
  threadIds: string[],
  db: SupabaseClient
): Promise<Set<string>> {
  const wanted = [...new Set(threadIds.filter((t) => t.trim()))];
  if (wanted.length === 0) return new Set();
  try {
    const { data, error } = await db
      .from("email_log")
      .select("thread_id")
      .eq("business_id", businessId)
      .eq("direction", "outbound")
      .in("thread_id", wanted);
    if (error) throw new Error(error.message);
    return new Set(
      ((data ?? []) as Array<{ thread_id?: string | null }>)
        .map((r) => r.thread_id ?? "")
        .filter(Boolean)
    );
  } catch (e) {
    console.error("threadsWeHaveRepliedOn", e instanceof Error ? e.message : String(e));
    return new Set();
  }
}

/** Page size for the flow listing, paged so no flow is silently skipped. */
export const EMAIL_POLL_FLOW_PAGE = 100;

/**
 * Max distinct threads whose provider history is fetched per mailbox per
 * poll. One provider call per thread, so a burst cannot turn the poll into a
 * fan-out; threads past the cap keep the email_log signal only.
 */
const EMAIL_THREAD_HISTORY_MAX_THREADS = 25;

/** Prior-thread history for one conversation, as the poller assembles it. */
export type EmailThreadHistory = {
  /** Prior messages on the thread, oldest first, current messages excluded. */
  prior: EmailThreadPriorMessage[];
  /** True when a message on the thread was sent from the connected mailbox. */
  hasOurSentReply: boolean;
};

/**
 * Read one conversation back from the provider: the prior messages for the
 * classify context, and whether WE have sent on it.
 *
 * The email_log signal behind threadsWeHaveRepliedOn only knows about
 * PLATFORM sends. A reply sent from the connected mailbox itself (Brian
 * answering from Gmail, or from Outlook) leaves no platform row, so the
 * thread read as brand new: live, Nov 20 2026, Luis Casas's 29-run thread
 * ("Re: [Contact form] Quick idea") classified sales_lead 13 times because
 * every Gmail reply from Brian was invisible to the poller. The provider
 * thread is the only place that reply exists.
 *
 * Gmail: threads.get returns every message in the conversation, sent ones
 * included (labelIds SENT, or a From on our account / tenant domain).
 * Microsoft: /me/messages spans Sent too, so a conversationId filter over it
 * sees our replies the same way. Either way the current message(s) are
 * excluded from the prior lines: they are the payload, not the context.
 *
 * Best-effort by design, like threadsWeHaveRepliedOn: a failure returns an
 * empty history, which degrades to the email_log signal alone.
 */
export async function fetchEmailThreadHistory(
  businessId: string,
  link: { connectionId: string; providerConfigKey: string },
  threadId: string,
  currentMessageIds: ReadonlySet<string>,
  accountEmail: string | null | undefined,
  tenantDomain: string,
  isGoogleMailbox: boolean
): Promise<EmailThreadHistory> {
  const empty: EmailThreadHistory = { prior: [], hasOurSentReply: false };
  if (!threadId.trim()) return empty;
  try {
    if (isGoogleMailbox) {
      const res = await workspaceProxyForBusiness(businessId, link, {
        endpoint: `/gmail/v1/users/me/threads/${encodeURIComponent(threadId.trim())}?format=full`,
        method: "GET"
      });
      if (!res) throw new Error("email_not_connected");
      const d = res.data as {
        messages?: Array<{
          id?: string;
          labelIds?: string[];
          internalDate?: string;
          payload?: GmailPart & { headers?: GmailHeader[] };
        }>;
      };
      const prior: EmailThreadPriorMessage[] = [];
      let hasOurSentReply = false;
      for (const m of d?.messages ?? []) {
        const id = typeof m.id === "string" ? m.id : "";
        // A draft is unsent: it is not a turn in the thread, and it must
        // not set hasOurSentReply or appear in prior as "us".
        if ((m.labelIds ?? []).includes("DRAFT")) continue;
        const from = parseFromAddress(gmailHeader(m.payload?.headers, "From"));
        // SENT is the provider's own word for "from this mailbox", which
        // catches a send-as alias on an unrelated domain that no address
        // list of ours could name; the address check is the backstop.
        const ours =
          (m.labelIds ?? []).includes("SENT") ||
          isOwnOutboundSender(from, accountEmail, tenantDomain);
        if (ours) hasOurSentReply = true;
        if (!id || currentMessageIds.has(id)) continue;
        const snippet = gmailBodyText(
          m.payload,
          gmailHeader(m.payload?.headers, "Subject")
        )
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 200);
        if (!snippet) continue;
        const ms = Number(m.internalDate);
        prior.push({
          from: from || "(unknown)",
          ...(Number.isFinite(ms) ? { date: new Date(ms).toISOString() } : {}),
          snippet,
          ...(ours ? { ours: true } : {})
        });
      }
      // Gmail returns the thread oldest first; keep the newest prior lines.
      return { prior: prior.slice(-EMAIL_THREAD_PRIOR_MAX), hasOurSentReply };
    }
    // Graph requires every $orderby property to also appear in $filter,
    // so a conversationId-only filter cannot order by receivedDateTime:
    // the request would 400 with InefficientFilter and the catch below
    // would return an empty history, silently dropping sent-reply
    // detection and thread context for Outlook tenants. Leading the
    // filter with a receivedDateTime range makes $orderby=receivedDateTime
    // desc legal (the same query the inbox poller uses), so the newest 50
    // come back first instead of an unordered oldest 50 on long threads.
    // The in-code sort below stays as a backstop.
    const conv = threadId.trim().replace(/'/g, "''");
    const params =
      `$filter=${encodeURIComponent(`receivedDateTime ge 1970-01-01T00:00:00Z and conversationId eq '${conv}'`)}` +
      `&$orderby=${encodeURIComponent("receivedDateTime desc")}` +
      `&$top=50` +
      `&$select=id,subject,from,body,receivedDateTime,isDraft`;
    const res = await workspaceProxyForBusiness(businessId, link, {
      endpoint: `/v1.0/me/messages?${params}`,
      method: "GET"
    });
    if (!res) throw new Error("email_not_connected");
    const d = res.data as { value?: GraphMessage[] };
    const prior: EmailThreadPriorMessage[] = [];
    let hasOurSentReply = false;
    for (const r of d?.value ?? []) {
      const id = typeof r.id === "string" ? r.id : "";
      // A draft is unsent: it is not a turn in the thread, and it must
      // not set hasOurSentReply or appear in prior as "us".
      if (r.isDraft) continue;
      const from = r.from?.emailAddress?.address ?? "";
      const ours = isOwnOutboundSender(from, accountEmail, tenantDomain);
      if (ours) hasOurSentReply = true;
      if (!id || currentMessageIds.has(id)) continue;
      const raw =
        r.body?.contentType?.toLowerCase() === "html"
          ? htmlToText(r.body?.content ?? "")
          : (r.body?.content ?? "");
      const snippet = raw.replace(/\s+/g, " ").trim().slice(0, 200);
      if (!snippet) continue;
      prior.push({
        from: from || "(unknown)",
        ...(r.receivedDateTime ? { date: r.receivedDateTime } : {}),
        snippet,
        ...(ours ? { ours: true } : {})
      });
    }
    // The provider returns newest first; sort oldest first by
    // receivedDateTime as a backstop, so the newest prior turns survive
    // the slice below. Messages with no date sort first; they are still
    // context.
    prior.sort((a, b) => (Date.parse(a.date ?? "") || 0) - (Date.parse(b.date ?? "") || 0));
    return { prior: prior.slice(-EMAIL_THREAD_PRIOR_MAX), hasOurSentReply };
  } catch (e) {
    console.error("fetchEmailThreadHistory", e instanceof Error ? e.message : String(e));
    return empty;
  }
}

/**
 * Prior email_log rows for one message, as thread-context lines.
 *
 * The provider thread is the primary source; these rows fill in only when it
 * came back empty (a provider failure, or a thread the provider cannot see).
 * Same-thread rows only: a sender's mail on OTHER threads is relationship
 * evidence, not thread context, and feeds the hint line instead. The current
 * message's own row (logged by an earlier tick that re-read it) is excluded.
 */
export function priorLogRowsAsThreadContext(
  rows: PriorEmailLogRow[],
  threadId: string | undefined,
  currentMessageId: string
): EmailThreadPriorMessage[] {
  if (!threadId) return [];
  return rows
    .filter((r) => r.thread_id === threadId && r.provider_message_id !== currentMessageId)
    .slice(0, EMAIL_THREAD_PRIOR_MAX)
    .reverse()
    .map((r) => {
      const snippet = `${r.subject ?? ""} ${r.body_preview ?? ""}`
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200);
      return {
        from: (r.from_email ?? "").trim() || "(unknown)",
        ...(r.created_at ? { date: r.created_at } : {}),
        snippet,
        ...(r.direction === "outbound" ? { ours: true } : {})
      };
    })
    .filter((p) => p.snippet.length > 0);
}

export type EmailPollDeps = {
  findOutreachReply?: typeof findOutreachReply;
  noteProspectReply?: typeof noteProspectReply;
};

/** Poll every watched mailbox once and enqueue runs for matching messages. */
export async function pollEmailTriggers(
  client?: SupabaseClient,
  deps?: EmailPollDeps
): Promise<EmailPollResult> {
  const db = client ?? (await createSupabaseServiceClient());
  const flowRows: Array<{ id: string; business_id: string; definition: unknown }> = [];
  for (let offset = 0; ; offset += EMAIL_POLL_FLOW_PAGE) {
    const { data, error } = await db
      .from("ai_flows")
      .select("id, business_id, definition")
      .eq("enabled", true)
      .is("deleted_at", null)
      .or("definition->trigger->>channel.eq.email,definition->triggers.not.is.null")
      .order("id", { ascending: true })
      .range(offset, offset + EMAIL_POLL_FLOW_PAGE - 1);
    if (error) {
      // Nothing listed yet → surface the failure. A LATER page failing must
      // not discard the flows already in hand, poll those mailboxes this
      // tick and let the next tick retry the full listing.
      if (flowRows.length === 0) throw new Error(`pollEmailTriggers: ${error.message}`);
      console.error("pollEmailTriggers flow listing page", error.message);
      break;
    }
    const batch = (data ?? []) as typeof flowRows;
    flowRows.push(...batch);
    if (batch.length < EMAIL_POLL_FLOW_PAGE) break;
  }

  const flows = emailFlowsFrom(flowRows);
  const result: EmailPollResult = { flows: flows.length, mailboxes: 0, messages: 0, enqueued: 0 };
  if (flows.length === 0) return result;

  // Evaluation markers only matter inside the lookback window; prune old
  // ones so the table can't grow unboundedly (best-effort, a failed prune
  // just leaves rows for the next tick).
  const cutoff = new Date(Date.now() - EMAIL_SEEN_RETENTION_MINUTES * 60_000).toISOString();
  const { error: pruneErr } = await db.from("ai_flow_email_seen").delete().lt("seen_at", cutoff);
  if (pruneErr) console.error("ai_flow_email_seen prune", pruneErr.message);

  const byMailbox = new Map<string, EmailFlow[]>();
  for (const f of flows) {
    const key = `${f.business_id}:${f.connectionId}`;
    byMailbox.set(key, [...(byMailbox.get(key) ?? []), f]);
  }

  const sinceMs = Date.now() - EMAIL_POLL_LOOKBACK_MINUTES * 60_000;
  for (const group of byMailbox.values()) {
    const { business_id: businessId, connectionId } = group[0];
    result.mailboxes += 1;
    try {
      const conn = await getWorkspaceOAuthConnection(businessId, connectionId, db);
      if (!conn || !isEmailProviderConfigKey(conn.provider_config_key)) {
        throw new Error(conn ? "not_email_connection" : "connection_not_found");
      }
      const link = {
        connectionId: conn.connection_id,
        providerConfigKey: conn.provider_config_key
      };
      // The business timezone, once per mailbox group: a calendar invite's
      // start renders in it (Nov 20 2026: the triage text copied the
      // invite's GMT+8 wall time). Best-effort: a failed lookup leaves the
      // invite var out of the scope rather than failing the tick.
      let businessTimezone: string | null = null;
      try {
        businessTimezone = await getBusinessTimezone(businessId, db);
      } catch (e) {
        console.error(
          "business timezone lookup",
          e instanceof Error ? e.message : String(e)
        );
      }
      // A message counts as handled once EVERY flow on this mailbox has an
      // evaluation marker for it (markers are written for matches and
      // non-matches alike, below). This is what lets a >cap burst drain
      // across ticks, already-read messages stop consuming the per-poll
      // read budget, while a freshly added flow (no markers yet) still gets
      // the in-window backlog re-read and evaluated for it; existing flows'
      // re-evaluations are absorbed by the run dedupe keys.
      const flowIds = group.map((f) => f.id);
      const alreadyHandled: HandledLookup = async (messageIds) => {
        const counts = new Map<string, number>();
        for (let i = 0; i < messageIds.length; i += 100) {
          const chunk = messageIds.slice(i, i + 100);
          const { data, error } = await db
            .from("ai_flow_email_seen")
            .select("message_id")
            .in("flow_id", flowIds)
            .in("message_id", chunk);
          if (error) throw new Error(`seen lookup: ${error.message}`);
          for (const row of (data ?? []) as Array<{ message_id: string }>) {
            counts.set(row.message_id, (counts.get(row.message_id) ?? 0) + 1);
          }
        }
        const handled = new Set<string>();
        for (const [id, n] of counts) {
          if (n >= flowIds.length) handled.add(id);
        }
        // The email coworker reads the SAME inbox for replies on threads the
        // assistant started, and a message it has claimed must not also fire
        // a flow: the tenant would get two uncoordinated answers to one
        // email. Its claim is written before its turn, so this is
        // best-effort ordering (both polls run each tick); the common case,
        // a reply arriving while the coworker already holds the thread, is
        // covered. Failure here is non-fatal: flows behave as before.
        try {
          for (let i = 0; i < messageIds.length; i += 100) {
            const chunk = messageIds.slice(i, i + 100);
            const { data, error } = await db
              .from("email_coworker_seen")
              .select("message_id")
              .eq("business_id", businessId)
              .in("message_id", chunk);
            if (error) throw new Error(error.message);
            for (const row of (data ?? []) as Array<{ message_id: string }>) {
              handled.add(row.message_id);
            }
          }
        } catch (e) {
          console.error("email coworker claim lookup", e);
        }
        return handled;
      };
      const isGoogleMailbox = providerFromKey(conn.provider_config_key) === "google";
      const { messages, overflowed } = isGoogleMailbox
        ? await fetchGmailMessages(businessId, link, sinceMs, alreadyHandled)
        : await fetchMicrosoftMessages(businessId, link, sinceMs, alreadyHandled);
      if (overflowed) {
        // This poll could not cover every in-window message (read cap hit,
        // or the listing guard cut a pathological page chain). Later ticks
        // keep draining (evaluated messages don't count against the budget),
        // but a burst that outruns ~cap/minute for the whole lookback window
        // loses mail, surface it rather than dropping silently.
        await recordSystemLog({
          businessId,
          source: "aiflow",
          level: "warn",
          event: "ai_flow_email_poll_overflow",
          message:
            "Email poll could not cover every in-window message this tick; remainder deferred to later polls",
          payload: { connection_id: connectionId, messages_read: messages.length }
        });
      }
      // Drop anything we sent before it can match a flow. See
      // isOwnOutboundSender: this is the provider-agnostic half of the guard.
      const accountEmail = connectionEmail(conn.metadata ?? {});
      const tenantDomain = tenantEmailDomain();
      const ownSent = messages.filter((m) =>
        isOwnOutboundSender(m.fromEmail, accountEmail, tenantDomain)
      );
      if (ownSent.length > 0) {
        // Loud, because reaching here means the query-level guard let one
        // through and something is cc'ing us onto our own conversations.
        await recordSystemLog({
          businessId,
          source: "aiflow",
          level: "warn",
          event: "ai_flow_email_poll_self_sent_skipped",
          message: "Skipped inbound mail sent from one of our own addresses",
          payload: {
            connection_id: connectionId,
            count: ownSent.length,
            from: [...new Set(ownSent.map((m) => m.fromEmail))].slice(0, 5)
          }
        });
      }
      const inbound = messages.filter(
        (m) => !isOwnOutboundSender(m.fromEmail, accountEmail, tenantDomain)
      );
      result.messages += inbound.length;
      // Pre-resolve each flow's from_matches saved-contact refs ONCE for this
      // poll (not per message) to live identity values (phones + emails). A
      // resolution failure fails CLOSED for that flow only.
      const refValuesByFlow = new Map<string, Map<string, string[]> | undefined>();
      for (const flow of group) {
        try {
          // Cast: the full supabase-js builder type recurses too deep for TS
          // to check structurally against the resolver's minimal chain type.
          // Refs are resolved over ALL the flow's condition lists at once (the
          // resolver returns a ref->values map keyed per condition ref).
          refValuesByFlow.set(
            flow.id,
            await resolveFromMatchesRefValues(
              db as unknown as ContactRefSupabase,
              businessId,
              flow.conditionSets.flat()
            )
          );
        } catch (e) {
          console.error("email from_matches ref resolution", e);
          refValuesByFlow.set(flow.id, undefined);
        }
      }
      const seenRows: Array<{ flow_id: string; message_id: string }> = [];
      // Messages already marked read this poll: several flows can match the
      // same message, but the mailbox write should happen once.
      const markedHandled = new Set<string>();
      // Which of these conversations have we already SENT on? Batched once
      // per poll rather than per message: this is a small IN over the
      // thread ids in hand, and the answer is the same for every flow on the
      // mailbox. A failure here degrades to "we have not replied", which is
      // the pre-existing behaviour, never a thrown poll.
      const repliedThreads = await threadsWeHaveRepliedOn(
        businessId,
        inbound.map((m) => m.threadId).filter((t): t is string => Boolean(t)),
        db
      );
      // Prior-thread context for classify, and mailbox-sent replies. Same
      // once-per-poll batching as repliedThreads: one provider call per
      // distinct thread (capped), one email_log read for thread + sender
      // history, one contacts scan for the relationship hint. Every leg is
      // best-effort, so a failure here degrades to the context-free scope
      // the poller built before, never a thrown poll. The context is for
      // classify only: trigger conditions test the newest message
      // (scope.newestText), never this block, so a keyword in an older
      // message, or in the relationship hint, cannot fire a flow the new
      // mail does not match.
      const threadIds = [
        ...new Set(inbound.map((m) => m.threadId).filter((t): t is string => Boolean(t)))
      ];
      const currentIdsByThread = new Map<string, Set<string>>();
      for (const m of inbound) {
        if (!m.threadId) continue;
        const ids = currentIdsByThread.get(m.threadId) ?? new Set<string>();
        ids.add(m.id);
        currentIdsByThread.set(m.threadId, ids);
      }
      const histories = new Map<string, EmailThreadHistory>();
      for (const tid of threadIds.slice(0, EMAIL_THREAD_HISTORY_MAX_THREADS)) {
        histories.set(
          tid,
          await fetchEmailThreadHistory(
            businessId,
            link,
            tid,
            // Every tid comes from an inbound message, and the map holds an
            // entry for every inbound message with a thread id, so get()
            // cannot miss here; no fallback to cover.
            currentIdsByThread.get(tid)!, 
            accountEmail,
            tenantDomain,
            isGoogleMailbox
          )
        );
      }
      const senderEmails = [...new Set(inbound.map((m) => m.fromEmail).filter(Boolean))];
      const priorLogRows = await listPriorEmailLogForThreadAndSender(
        businessId,
        threadIds,
        senderEmails,
        db
      );
      let contactLinks = new Map<string, { customerE164: string; displayName: string | null }>();
      try {
        contactLinks = await findContactsByEmails(businessId, senderEmails, db);
      } catch (e) {
        console.error("email thread contact lookup", e instanceof Error ? e.message : String(e));
      }
      const findReply = deps?.findOutreachReply ?? findOutreachReply;
      const noteReply = deps?.noteProspectReply ?? noteProspectReply;
      for (const msg of inbound) {
        let outreachReply = false;
        try {
          const match: OutreachReplyMatch | null = await findReply(
            businessId,
            {
              threadId: msg.threadId ?? null,
              inReplyTo: msg.inReplyTo ?? null,
              references: msg.references ?? null,
              fromEmail: msg.fromEmail
            },
            db
          );
          if (match?.matched) {
            outreachReply = true;
            await noteReply(
              businessId,
              [msg.fromEmail, ...match.correspondentEmails],
              msg.bodyText,
              db
            );
          }
        } catch (e) {
          console.error("outreach reply record", e instanceof Error ? e.message : String(e));
        }
        const history = msg.threadId ? histories.get(msg.threadId) : undefined;
        // A reply sent from the connected mailbox counts exactly like a
        // platform send: the Luis thread read as brand new for 29 runs
        // because Brian's Gmail replies left no platform row.
        const mailboxSentReply = Boolean(history?.hasOurSentReply);
        const senderKey = msg.fromEmail.trim().toLowerCase();
        // Inbound history from this sender, and our outbound mail TO this
        // sender, counted separately: prior inbound alone is a one-way
        // automated sender, and calling it an exchanged conversation
        // misled the classifier on a payment receipt. Recipient fields
        // are raw header / CSV strings, so each entry is unwrapped before
        // comparing, never substring-matched.
        const recipientHasSender = (field: string | null | undefined) =>
          (field ?? "")
            .split(",")
            .map((entry) => parseFromAddress(entry).trim().toLowerCase())
            .includes(senderKey);
        const senderInboundRows = priorLogRows.filter(
          (r) =>
            r.direction !== "outbound" &&
            (r.from_email ?? "").trim().toLowerCase() === senderKey &&
            r.provider_message_id !== msg.id
        );
        const senderOutboundRows = priorLogRows.filter(
          (r) =>
            r.direction === "outbound" &&
            r.provider_message_id !== msg.id &&
            (recipientHasSender(r.to_email) ||
              recipientHasSender(r.cc_email) ||
              recipientHasSender(r.bcc_email))
        );
        const weReplied = Boolean(
          senderOutboundRows.length > 0 ||
            (msg.threadId && repliedThreads.has(msg.threadId)) ||
            mailboxSentReply ||
            outreachReply
        );
        const providerPrior = history?.prior ?? [];
        const prior =
          providerPrior.length > 0
            ? providerPrior
            : priorLogRowsAsThreadContext(priorLogRows, msg.threadId, msg.id);
        const contact = contactLinks.get(senderKey);
        // priorLogRows is newest first, so the first matching row of the
        // relevant kind carries the most recent date.
        const lastRelationshipRow = weReplied
          ? priorLogRows.find(
              (r) => senderInboundRows.includes(r) || senderOutboundRows.includes(r)
            )
          : senderInboundRows[0];
        const relationship = formatRelationshipHint({
          senderEmail: msg.fromEmail,
          contactName: contact?.displayName ?? null,
          hasContact: Boolean(contact),
          priorInboundCount: senderInboundRows.length,
          priorOutboundCount: senderOutboundRows.length,
          weReplied,
          lastDate: lastRelationshipRow?.created_at ?? null
        });
        const threadContext = buildEmailThreadContext(prior, relationship);
        const scope = emailTriggerScope(
          {
            ...msg,
            weRepliedOnThread: Boolean(
              (msg.threadId && repliedThreads.has(msg.threadId)) ||
                outreachReply ||
                mailboxSentReply
            ),
            outreachReply,
            ...(threadContext ? { threadContext } : {})
          },
          // accountEmail so the connected mailbox drops out of others_*: the
          // prospect is whoever is left after us and the sender.
          {
            connectionId,
            ...(accountEmail ? { selfEmail: accountEmail } : {}),
            businessTimezone
          }
        );
        for (const flow of group) {
          seenRows.push({ flow_id: flow.id, message_id: msg.id });
          if (
            !flow.conditionSets.some((conditions) =>
              evaluateTriggerConditions(
                conditions,
                scope.windowText,
                scope.from,
                refValuesByFlow.get(flow.id),
                undefined,
                // Newest message only: windowText carries the prior-thread
                // context block and the reply markers for the classifier,
                // and a keyword in either must not satisfy a condition the
                // new mail does not. Same newest-only rule as scope.url.
                scope.newestText
              )
            )
          )
            continue;
          // Log the email BEFORE enqueuing, so its row id can ride in the
          // trigger scope. A send_email step answering this conversation
          // resolves the thread off that row, and a scope built before the
          // row existed carried an empty {{trigger.email_log_id}}: the reply
          // went out as a NEW conversation with a "Re:" subject, un-cc'd and
          // unclaimed, while looking correct in the sent folder.
          //
          // run_id is stamped after the enqueue below. An enqueue that then
          // no-ops (an earlier tick already claimed this message) leaves one
          // run-less row on the Emails page, which is the honest record: the
          // mail did arrive.
          const emailLogId = await recordInboundTriggerEmail(
            {
              businessId,
              fromEmail: msg.fromEmail,
              subject: msg.subject,
              bodyText: msg.bodyText,
              ...(msg.bodyHtml ? { bodyHtml: msg.bodyHtml } : {}),
              ...(msg.attachments && msg.attachments.length > 0
                ? {
                    attachments: msg.attachments.map((a) => ({
                      filename: a.filename,
                      mime_type: a.mimeType,
                      size_bytes: a.sizeBytes,
                      // Bytes stay in the connected mailbox; the row names
                      // the file so the reading pane lists it, with no
                      // download until a copy is stored.
                      storage_path: null
                    }))
                  }
                : {}),
              flowId: flow.id,
              runId: null,
              providerMessageId: msg.id,
              ...(msg.threadId ? { threadId: msg.threadId } : {}),
              ...(msg.messageRef ? { messageRef: msg.messageRef } : {}),
              ...(msg.toRecipients ? { toRecipients: msg.toRecipients } : {}),
              ...(msg.ccRecipients ? { ccRecipients: msg.ccRecipients } : {})
            },
            db
          );
          const run = await enqueueAiFlowRun(
            {
              businessId,
              flowId: flow.id,
              trigger: emailLogId ? { ...scope, email_log_id: emailLogId } : scope,
              dedupeKey: `email:${msg.id}`
            },
            db
          );
          if (!run) {
            // Another tick claimed this message first and logged its own row.
            // Drop ours rather than leaving a duplicate on the Emails page:
            // logging moved ahead of the enqueue for the scope's sake, and a
            // lost race must not become visible clutter.
            if (emailLogId) {
              const { error: delErr } = await db
                .from("email_log")
                .delete()
                .eq("business_id", businessId)
                .eq("id", emailLogId);
              if (delErr) console.error("email_log dedupe cleanup", delErr.message);
            }
            continue;
          }
          result.enqueued += 1;
          if (emailLogId) {
            const { error: linkErr } = await db
              .from("email_log")
              .update({ run_id: run.id })
              .eq("business_id", businessId)
              .eq("id", emailLogId);
            if (linkErr) console.error("email_log run link", linkErr.message);
          }
          // Only a flow that answers the email itself may mark it read; a
          // notify-only run leaves the message for the owner to read.
          if (isGoogleMailbox && flow.handlesEmail && !markedHandled.has(msg.id)) {
            markedHandled.add(msg.id);
            await markGmailMessageHandled(businessId, link, msg.id);
          }
          await recordSystemLog({
            businessId,
            source: "aiflow",
            level: "info",
            event: "ai_flow_run_enqueued_email",
            message: `Inbound email from ${scope.from} triggered a run`,
            payload: { flow_id: flow.id, message_id: msg.id, subject: scope.subject }
          });
        }
      }
      if (seenRows.length > 0) {
        // Mark every (flow, message) pair evaluated, match or not, so the
        // next poll's read budget only goes to genuinely new mail. Written
        // after the whole batch: a crash mid-batch re-reads it next tick and
        // the run dedupe keys absorb the repeat enqueues.
        const { error: seenErr } = await db
          .from("ai_flow_email_seen")
          .upsert(seenRows, { onConflict: "flow_id,message_id", ignoreDuplicates: true });
        if (seenErr) throw new Error(`seen record: ${seenErr.message}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // recordFailure, not recordSystemLog: this poll is kicked ~1/min and its
      // lookback is EMAIL_POLL_LOOKBACK_MINUTES, so a single failed tick has
      // already been retried, from the same window, before anyone could read
      // the row. Logging that at `error` put it on the fleet System Errors
      // feed, which is a claim that a human should look. Live, 2026-08-22: one
      // 20-second Gmail timeout on the HQ mailbox sat there as a system error
      // while the very next tick polled fine and the next inbound email
      // triggered its flow normally.
      //
      // So the first failure inside the window is a `warn` (still in the
      // per-business log tail, out of the error feed) and a repeat is an
      // `error`, because by then the retry that would have cleared it has been
      // and gone. Mail is only actually LOST once failures cover the whole
      // lookback window, and the escalation window is sized to match it.
      //
      // A permanently broken mailbox (revoked grant, connection_not_found)
      // needs no special case: it fails every tick, so it escalates on the
      // second one, roughly a minute in.
      await recordFailure({
        businessId,
        source: "aiflow",
        event: "ai_flow_email_poll_failed",
        message: `Email-trigger poll failed: ${message}`,
        // The connection id alone could not tell a 20-second abort from a DNS
        // failure from a 401; the detail carries whichever of code / status /
        // endpoint / body the throw actually had.
        payload: { connection_id: connectionId, ...providerFailureDetail(err) }
      });
    }
  }
  return result;
}
