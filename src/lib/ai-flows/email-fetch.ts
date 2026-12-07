/**
 * On-demand single-mailbox reader for the `email_extract` flow step.
 *
 * Unlike the email-TRIGGER poller (email-poll.ts), which sweeps every watched
 * mailbox on a cron tick, this reads ONE connected mailbox right now and returns
 * the single best-matching recent inbound message, so a running flow can pull
 * lead details out of an alert email mid-run (e.g. HomeLight's "Client Details"
 * email when the portal contact card is delayed).
 *
 * The ai-flow-worker (Deno) holds no mailbox tokens, so it calls the gateway-guarded
 * /api/internal/aiflow-email-fetch route, which invokes this. Matching: the most
 * recent inbox message (within `lookbackMinutes`) whose sender contains
 * `fromContains` AND whose subject+body contains EVERY `bodyContains` term (all
 * case-insensitive; an empty list/term matches everything). A term that is only
 * a name (letters, with internal apostrophes or hyphens) matches as a whole
 * word, so Tim does not match Timeframe. Other terms stay substrings.
 * Requiring multiple terms (e.g. first name AND city) disambiguates two leads
 * who share a first name within the same window. When `subjectFirstName` is
 * set, the chosen message's subject must name that first name the same way.
 * `requireHomeLightSubject` also requires the "Contact information for" prefix.
 * Those two checks are lockstep with subjectNamesFirstName and
 * isHomeLightContactEmailSubject in the worker shared module.
 *
 * Read-only and best-effort: a miss returns `{ found: false }` (the step simply
 * backfills nothing), and a provider/connection error throws (the worker retries).
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { getWorkspaceOAuthConnection } from "@/lib/db/workspace-oauth-connections";
import { isEmailProviderConfigKey, providerFromKey } from "@/lib/voice-tools/connections";
import { htmlToText, type InboundEmailMessage } from "@/lib/ai-flows/trigger-eval";
import { parseFromAddress, gmailBodyText, gmailHeader } from "@/lib/ai-flows/email-poll";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Most recent inbox messages to read+scan per call (one page is plenty). */
export const EMAIL_FETCH_MAX_MESSAGES = 25;

export type EmailFetchQuery = {
  businessId: string;
  connectionId: string;
  /** Sender substring filter (case-insensitive); "" → any sender. */
  fromContains?: string;
  /** Body/subject substring filters (case-insensitive); ALL required; []/blank → any message. */
  bodyContains?: string[];
  /** How far back to look (minutes). */
  lookbackMinutes: number;
  /**
   * When set, skip a message whose subject does not name this first name as
   * a whole word, and keep looking. A newer wrong-lead email must not hide
   * this lead's older message.
   */
  subjectFirstName?: string;
  /** With subjectFirstName, also require the HomeLight contact-email prefix. */
  requireHomeLightSubject?: boolean;
};

export type EmailFetchResult =
  | { found: true; subject: string; from: string; bodyText: string; receivedAt?: string }
  | { found: false; unknown?: boolean; skippedSubject?: string };

/**
 * Opt-in reader behaviors, passed only by the rerun-skipifbooked oneshot
 * for its provider-side reply check. The worker's email_extract step uses
 * the defaults (main's behavior): the inbox folder, no provider-side
 * sender filter, and a failed per-message fetch skipped, so a live tenant
 * flow that extracts lead details from a sender-domain filter is
 * unaffected. The oneshot passes all three: it needs the provider-side
 * sender filter and the all-folders read to tell a clean miss from a
 * reply buried under newer mail, and a half-read mailbox must never
 * report a clean miss there.
 */
export type EmailFetchOptions = {
  /** Outlook reads /me/messages (all folders) instead of the inbox folder; Gmail drops in:inbox. */
  allFolders?: boolean;
  /** Filter by sender on the provider side (Gmail from: / Graph $search) when the caller passes a full address. */
  providerSenderFilter?: boolean;
  /** Throw when a per-message Gmail fetch fails instead of skipping that message. */
  failOnMessageError?: boolean;
};

/**
 * A fromContains that is a full address filters on the provider side
 * (Gmail `from:` / Graph `$search="from:<address>"`); a bare name or
 * domain substring cannot be expressed as a provider filter, so it stays a
 * client-side substring match in pickBestMatch. The reply check always
 * passes a full address, so it always filters provider-side.
 */
function providerFromAddress(fromContains: string): string {
  const from = fromContains.trim();
  return from.includes("@") ? from : "";
}

type MailboxLink = { connectionId: string; providerConfigKey: string };

/** Escape a name for a RegExp. Same set as the worker's subjectNamesFirstName. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A match term that is only a personal name. Letters from any alphabet
 * count, so José is a name and not a substring of Joséfina. Digits, spaces,
 * and other punctuation stay on the substring path (a price fragment, a
 * city and state, a full subject line).
 */
function isNameMatchTerm(term: string): boolean {
  return /^[\p{L}]+(?:[-'][\p{L}]+)*$/u.test(term);
}

/** Whole-word boundary. A letter or digit on either side is not a match. */
function namePattern(name: string): RegExp {
  return new RegExp(
    `(?<![\\p{L}\\p{N}_-])${escapeRegExp(name)}(?![\\p{L}\\p{N}_-])`,
    "iu"
  );
}

/**
 * Whether `text` names `firstName` as a whole word. A hyphen counts as a
 * word character, so Tim does not match Timeframe or Tim-K, and Joseph does
 * not match Josephine. Lockstep with subjectNamesFirstName in
 * supabase/functions/_shared/ai_flows/homelight_contact_retry.ts.
 */
export function emailSubjectNamesFirstName(
  subject: string | null | undefined,
  firstName: string | null | undefined
): boolean {
  const text = String(subject ?? "").trim();
  const name = String(firstName ?? "").trim();
  if (!text || !name) return false;
  return namePattern(name).test(text);
}

/**
 * Whether the subject is HomeLight's contact email for this lead.
 * Lockstep with isHomeLightContactEmailSubject in the worker shared module.
 */
export function emailSubjectIsHomeLightContact(
  subject: string | null | undefined,
  firstName: string | null | undefined
): boolean {
  const text = String(subject ?? "").trim();
  if (!/^contact information for\s+/i.test(text)) return false;
  return emailSubjectNamesFirstName(text, firstName);
}

export type PickBestMatchOptions = {
  subjectFirstName?: string;
  requireHomeLightSubject?: boolean;
  /**
   * When no message wins, the newest subject that failed the subject guard.
   * The worker must treat that as a skipped subject, not as a clean miss.
   */
  skipped?: { subject?: string };
};

/**
 * Pick the most recent message that passes the from filter AND contains EVERY
 * body term. Pure + exported for unit tests. `receivedAt` (ISO) drives recency;
 * messages without one sort last (treated as oldest) so a dated match always
 * wins. Blank terms are ignored; an empty term list means "no body filter".
 * A name term matches as a whole word. When subjectFirstName is set, a message
 * whose subject fails that check is skipped so an older matching message can
 * still win.
 */
export function pickBestMatch(
  messages: InboundEmailMessage[],
  fromContains: string,
  bodyContains: string[],
  options: PickBestMatchOptions = {}
): InboundEmailMessage | null {
  const from = fromContains.trim().toLowerCase();
  const terms = bodyContains
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map((t) => ({ raw: t, lower: t.toLowerCase(), name: isNameMatchTerm(t) }));
  const firstName = (options.subjectFirstName ?? "").trim();
  let best: InboundEmailMessage | null = null;
  let bestMs = -Infinity;
  let skippedMessage: InboundEmailMessage | null = null;
  let skippedMs = -Infinity;
  for (const m of messages) {
    if (from && !m.fromEmail.toLowerCase().includes(from)) continue;
    if (firstName) {
      const subjectOk = options.requireHomeLightSubject
        ? emailSubjectIsHomeLightContact(m.subject, firstName)
        : emailSubjectNamesFirstName(m.subject, firstName);
      if (!subjectOk) {
        const skippedAt = m.receivedAt ? Date.parse(m.receivedAt) : Number.NaN;
        const skippedSort = Number.isFinite(skippedAt) ? skippedAt : -Infinity;
        if (skippedMessage === null || skippedSort > skippedMs) {
          skippedMessage = m;
          skippedMs = skippedSort;
        }
        continue;
      }
    }
    const originalHay = `${m.subject}\n${m.bodyText}`;
    const hay = originalHay.toLowerCase();
    const termsOk = terms.every((t) =>
      t.name ? emailSubjectNamesFirstName(originalHay, t.raw) : hay.includes(t.lower)
    );
    if (!termsOk) continue;
    const ms = m.receivedAt ? Date.parse(m.receivedAt) : Number.NaN;
    const sortMs = Number.isFinite(ms) ? ms : -Infinity;
    if (best === null || sortMs > bestMs) {
      best = m;
      bestMs = sortMs;
    }
  }
  if (best === null && skippedMessage && options.skipped) {
    options.skipped.subject = skippedMessage.subject;
  }
  return best;
}

/**
 * Read the most recent messages after a moment from one Gmail mailbox.
 * By default the search is `after:<t> in:inbox` (main's behavior) and a
 * failed per-message fetch is skipped. With the oneshot opt-ins the
 * search is `from:"<addr>" after:<t>` when the caller filters by a full
 * address, with no `in:inbox`, so a reply the owner archived (or that
 * landed outside the inbox) is still found, and a failed per-message
 * fetch throws instead of being skipped, so a half-read mailbox never
 * reports a clean miss. Returns whether the 25-message cap was hit: with
 * the cap hit and no match, the caller cannot tell a miss from a reply
 * buried under newer mail, so the result is unknown, not a clean miss.
 */
async function readGmailInbox(
  businessId: string,
  link: MailboxLink,
  sinceMs: number,
  fromContains: string,
  options: EmailFetchOptions = {}
): Promise<{ messages: InboundEmailMessage[]; capped: boolean }> {
  const from = options.providerSenderFilter ? providerFromAddress(fromContains) : "";
  // Gmail splits an unquoted from: value at a plus, so quote the address;
  // strip any double quote from the value so it cannot break out of the quotes.
  const safeFrom = from.replace(/"/g, "");
  const parts = [from ? `from:"${safeFrom}"` : "", `after:${Math.floor(sinceMs / 1000)}`];
  if (!options.allFolders) parts.push("in:inbox");
  const query = parts.filter((p) => p.length > 0).join(" ");
  const q = encodeURIComponent(query);
  const page = await workspaceProxyForBusiness(businessId, link, {
    endpoint: `/gmail/v1/users/me/messages?maxResults=${EMAIL_FETCH_MAX_MESSAGES}&q=${q}`,
    method: "GET"
  });
  if (!page) throw new Error("email_not_connected");
  const d = page.data as { messages?: Array<{ id?: string }> };
  const ids = (d?.messages ?? [])
    .map((m) => m.id)
    .filter((id): id is string => typeof id === "string")
    .slice(0, EMAIL_FETCH_MAX_MESSAGES);
  const out: InboundEmailMessage[] = [];
  for (const id of ids) {
    const res = await workspaceProxyForBusiness(businessId, link, {
      endpoint: `/gmail/v1/users/me/messages/${id}?format=full`,
      method: "GET"
    });
    if (!res) {
      if (options.failOnMessageError) throw new Error("email_not_connected");
      continue;
    }
    const msg = res.data as {
      payload?: (Parameters<typeof gmailBodyText>[0]) & { headers?: Array<{ name?: string; value?: string }> };
      internalDate?: string;
    };
    const headers = msg.payload?.headers;
    const internalMs = Number(msg.internalDate);
    out.push({
      id,
      fromEmail: parseFromAddress(gmailHeader(headers, "From")),
      subject: gmailHeader(headers, "Subject"),
      bodyText: gmailBodyText(msg.payload),
      receivedAt:
        msg.internalDate && Number.isFinite(internalMs)
          ? new Date(internalMs).toISOString()
          : undefined
    });
  }
  return { messages: out, capped: ids.length >= EMAIL_FETCH_MAX_MESSAGES };
}

type GraphMessage = {
  id?: string;
  subject?: string;
  from?: { emailAddress?: { address?: string } };
  body?: { contentType?: string; content?: string };
  receivedDateTime?: string;
};

/**
 * Read the most recent messages after a moment from one Outlook mailbox.
 * By default the read stays in the inbox folder
 * (`/me/mailFolders/inbox/messages`, main's behavior) with no
 * server-side sender filter, a server-side receivedDateTime filter, and
 * newest-first ordering. The $filter always leads with receivedDateTime:
 * Graph requires every $orderby property to appear in $filter first, in
 * the same order, or it returns 400 InefficientFilter. With the oneshot
 * opt-ins the read is across ALL folders (`/me/messages`, not the inbox
 * folder), so a reply the owner filed away is still found, and the sender
 * filter moves to Graph `$search="from:<address>"`: the `eq` comparison
 * is case-sensitive, so a mixed-case From missed the reply. $search is
 * case-insensitive, and the receivedDateTime window, the newest-first
 * sort, and the lowercased address comparison all happen in code, so a
 * $search hit from another address or outside the window never counts.
 * Returns whether the 25-message cap was hit: with the cap hit and no
 * match, the result is unknown, not a clean miss. On the $search path the
 * cap only counts when the oldest returned hit is still at or after the
 * run start, since $search has no received-time filter and a sender with
 * 25 older hits cannot hide an in-window reply past them.
 */
async function readMicrosoftInbox(
  businessId: string,
  link: MailboxLink,
  sinceMs: number,
  fromContains: string,
  options: EmailFetchOptions = {}
): Promise<{ messages: InboundEmailMessage[]; capped: boolean }> {
  const sinceIso = new Date(sinceMs).toISOString();
  const from = options.providerSenderFilter ? providerFromAddress(fromContains) : "";
  const endpoint = options.allFolders
    ? "/v1.0/me/messages"
    : "/v1.0/me/mailFolders/inbox/messages";
  const params = from
    ? `$search=${encodeURIComponent(`"from:${from.replace(/"/g, "")}"`)}` +
      `&$top=${EMAIL_FETCH_MAX_MESSAGES}` +
      `&$select=id,subject,from,body,receivedDateTime`
    : `$filter=${encodeURIComponent(`receivedDateTime ge ${sinceIso}`)}` +
      `&$orderby=${encodeURIComponent("receivedDateTime desc")}` +
      `&$top=${EMAIL_FETCH_MAX_MESSAGES}` +
      `&$select=id,subject,from,body,receivedDateTime`;
  const res = await workspaceProxyForBusiness(businessId, link, {
    endpoint: `${endpoint}?${params}`,
    method: "GET"
  });
  if (!res) throw new Error("email_not_connected");
  const d = res.data as { value?: GraphMessage[] };
  const messages = (d?.value ?? [])
    .filter((r): r is GraphMessage & { id: string } => typeof r.id === "string")
    .map((r) => ({
      id: r.id,
      fromEmail: r.from?.emailAddress?.address ?? "",
      subject: r.subject ?? "",
      bodyText:
        r.body?.contentType?.toLowerCase() === "html"
          ? htmlToText(r.body?.content ?? "")
          : (r.body?.content ?? ""),
      receivedAt: r.receivedDateTime
    }));
  const capped = messages.length >= EMAIL_FETCH_MAX_MESSAGES;
  if (!from) return { messages, capped };
  const wanted = from.toLowerCase();
  const filtered = messages
    .map((m) => ({ m, ms: m.receivedAt ? Date.parse(m.receivedAt) : NaN }))
    .filter(
      (x) =>
        Number.isFinite(x.ms) && x.ms >= sinceMs && x.m.fromEmail.toLowerCase() === wanted
    )
    .sort((a, b) => b.ms - a.ms)
    .map((x) => x.m);
  // $search has no received-time filter, so a sender with 25 older hits
  // would report capped even though every unseen hit is older still and
  // no in-window reply can exist past them. On this path only count the
  // cap when the oldest returned hit is still at or after the run start
  // (Graph returns $search results newest first). A hit with no parseable
  // date keeps the cap, failing closed.
  const receivedMs = messages.map((m) => (m.receivedAt ? Date.parse(m.receivedAt) : Number.NaN));
  const searchCapped =
    capped &&
    (receivedMs.some((ms) => !Number.isFinite(ms)) || Math.min(...receivedMs) >= sinceMs);
  return { messages: filtered, capped: searchCapped };
}

/**
 * Read the connected mailbox and return the best-matching recent inbound
 * message, or `{ found: false }` on no match. When the 25-message cap was
 * hit with no match, the result is `{ found: false, unknown: true }`: a
 * reply may be buried under newer mail, so the caller must treat it as
 * unknown, not a clean miss. Throws when the connection is missing / not
 * an email connection (permanent: the worker maps to step fail) or the
 * provider read errors (transient: the worker retries).
 */
export async function findMatchingInboundEmail(
  query: EmailFetchQuery,
  client?: SupabaseClient,
  options: EmailFetchOptions = {}
): Promise<EmailFetchResult> {
  const db = client ?? (await createSupabaseServiceClient());
  const conn = await getWorkspaceOAuthConnection(query.businessId, query.connectionId, db);
  if (!conn) throw new Error("connection_not_found");
  if (!isEmailProviderConfigKey(conn.provider_config_key)) {
    throw new Error("not_email_connection");
  }
  const link: MailboxLink = {
    connectionId: conn.connection_id,
    providerConfigKey: conn.provider_config_key
  };
  const sinceMs = Date.now() - query.lookbackMinutes * 60_000;
  const fromContains = query.fromContains ?? "";
  const { messages, capped } =
    providerFromKey(conn.provider_config_key) === "google"
      ? await readGmailInbox(query.businessId, link, sinceMs, fromContains, options)
      : await readMicrosoftInbox(query.businessId, link, sinceMs, fromContains, options);
  const skipped: { subject?: string } = {};
  const best = pickBestMatch(messages, fromContains, query.bodyContains ?? [], {
    subjectFirstName: query.subjectFirstName,
    requireHomeLightSubject: query.requireHomeLightSubject,
    skipped
  });
  // A page of messages whose subjects fail the guard is not "no email".
  // The worker must not write noMatchVars for that, or a later read cannot
  // replace the stamped miss. The 25-message page is unchanged.
  if (!best && skipped.subject) return { found: false, skippedSubject: skipped.subject };
  if (!best) return capped ? { found: false, unknown: true } : { found: false }; // pragma: allowlist secret
  return {
    found: true,
    subject: best.subject,
    from: best.fromEmail,
    bodyText: best.bodyText,
    ...(best.receivedAt ? { receivedAt: best.receivedAt } : {})
  };
}
