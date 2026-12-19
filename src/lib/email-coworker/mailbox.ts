/**
 * Inbox reads for the email coworker.
 *
 * Separate from the AiFlow trigger poller (src/lib/ai-flows/email-poll.ts)
 * because this surface needs what that one deliberately drops: the
 * provider CONVERSATION id and the RFC Message-Id. Ownership matching and
 * threaded replies are impossible without both. Parsing helpers are shared
 * with the trigger poller so body extraction cannot drift between them.
 */

import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { gmailBodyText, gmailHeader, parseFromAddress } from "@/lib/ai-flows/email-poll";
import { htmlToText } from "@/lib/ai-flows/trigger-eval";
import { internetHeader } from "@/lib/outreach/inbound-reply";

export type MailboxLink = { connectionId: string; providerConfigKey: string };

export type InboxMessage = {
  /** Provider message id (Gmail id / Graph id). */
  id: string;
  /** Gmail threadId / Graph conversationId. */
  threadId: string;
  /** Sender, always lower cased: callers compare it against stored addresses. */
  fromEmail: string;
  subject: string;
  bodyText: string;
  /** RFC Message-Id header, for In-Reply-To on the answer. */
  messageRef: string | null;
  /** RFC In-Reply-To, when the provider returned one. */
  inReplyTo?: string;
  /** RFC References, when the provider returned one. */
  references?: string;
  receivedAt?: string;
};

/** How far back a poll looks. Wider than the tick interval so a skipped
 * tick never loses mail (the seen ledger absorbs the re-reads). */
export const INBOX_LOOKBACK_MINUTES = 30;

/** Per-poll read ceiling for one mailbox. */
export const INBOX_MAX_MESSAGES = 25;

/**
 * The address the CONNECTED MAILBOX itself sends from, which is not
 * necessarily the dashboard login: a tenant can sign in as one address and
 * connect a shared mailbox (New Coworker HQ signs in as one Google account
 * and corresponds from team@). The poller needs the real one to recognize
 * its own sent copies, or the coworker can answer itself.
 *
 * Null when the provider will not say; callers fall back to a weaker
 * check rather than skipping the guard entirely.
 */
export async function fetchMailboxAddress(
  businessId: string,
  provider: "google" | "microsoft",
  link: MailboxLink
): Promise<string | null> {
  const res = await workspaceProxyForBusiness(businessId, link, {
    endpoint:
      provider === "google"
        ? "/gmail/v1/users/me/profile"
        : "/v1.0/me?$select=mail,userPrincipalName",
    method: "GET"
  });
  if (!res) return null;
  const data = res.data as {
    emailAddress?: unknown;
    mail?: unknown;
    userPrincipalName?: unknown;
  };
  const raw =
    provider === "google"
      ? data?.emailAddress
      : typeof data?.mail === "string" && data.mail
        ? data.mail
        : data?.userPrincipalName;
  return typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : null;
}

/**
 * Recent inbox messages with conversation ids attached. Gmail needs a
 * list-then-get (ids only come back from the list); Graph returns
 * everything in one select.
 */
export async function fetchInboxWithThreads(
  businessId: string,
  provider: "google" | "microsoft",
  link: MailboxLink,
  sinceMs: number,
  limit = INBOX_MAX_MESSAGES
): Promise<InboxMessage[]> {
  return provider === "google"
    ? fetchGmail(businessId, link, sinceMs, limit)
    : fetchGraph(businessId, link, sinceMs, limit);
}

async function fetchGmail(
  businessId: string,
  link: MailboxLink,
  sinceMs: number,
  limit: number
): Promise<InboxMessage[]> {
  // `-from:me` covers what fetchMailboxAddress cannot: Gmail's profile returns
  // the ACCOUNT address, while a shared mailbox corresponds from a send-as
  // ALIAS, and only the provider knows the alias list. HQ is exactly that
  // shape (signs in as newcoworkerteam@gmail.com, writes as team@), so its own
  // replies came back through the catch-all and the coworker answered them.
  const q = encodeURIComponent(`in:inbox after:${Math.floor(sinceMs / 1000)} -from:me`);
  const list = await workspaceProxyForBusiness(businessId, link, {
    endpoint: `/gmail/v1/users/me/messages?maxResults=${limit}&q=${q}`,
    method: "GET"
  });
  if (!list) throw new Error("email_not_connected");
  const ids: string[] = [];
  for (const m of (list.data as { messages?: Array<{ id?: string }> })?.messages ?? []) {
    if (typeof m.id === "string") ids.push(m.id);
  }

  const out: InboxMessage[] = [];
  for (const id of ids.slice(0, limit)) {
    const res = await workspaceProxyForBusiness(businessId, link, {
      endpoint: `/gmail/v1/users/me/messages/${id}?format=full`,
      method: "GET"
    });
    /* c8 ignore next -- link verified above; a mid-loop revoke just skips it */
    if (!res) continue;
    const msg = res.data as {
      threadId?: string;
      internalDate?: string;
      payload?: Parameters<typeof gmailBodyText>[0] & {
        headers?: Parameters<typeof gmailHeader>[0];
      };
    };
    const headers = msg.payload?.headers;
    const internalMs = Number(msg.internalDate);
    out.push({
      id,
      threadId: typeof msg.threadId === "string" ? msg.threadId : "",
      fromEmail: parseFromAddress(gmailHeader(headers, "From")).toLowerCase(),
      subject: gmailHeader(headers, "Subject"),
      bodyText: gmailBodyText(msg.payload, gmailHeader(headers, "Subject")),
      messageRef: gmailHeader(headers, "Message-Id") || null,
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
  return out;
}

async function fetchGraph(
  businessId: string,
  link: MailboxLink,
  sinceMs: number,
  limit: number
): Promise<InboxMessage[]> {
  const sinceIso = new Date(sinceMs).toISOString();
  const params =
    `$filter=${encodeURIComponent(`receivedDateTime ge ${sinceIso}`)}` +
    `&$orderby=${encodeURIComponent("receivedDateTime desc")}` +
    `&$top=${limit}` +
    "&$select=id,conversationId,internetMessageId,internetMessageHeaders,subject,from,body,receivedDateTime";
  // mailFolders/inbox only: /me/messages spans Sent, and answering our own
  // sent mail is exactly the loop this surface must never enter.
  const res = await workspaceProxyForBusiness(businessId, link, {
    endpoint: `/v1.0/me/mailFolders/inbox/messages?${params}`,
    method: "GET"
  });
  if (!res) throw new Error("email_not_connected");
  const rows =
    (
      res.data as {
        value?: Array<{
          id?: string;
          conversationId?: string;
          internetMessageId?: string;
          internetMessageHeaders?: Array<{ name?: string; value?: string }>;
          subject?: string;
          from?: { emailAddress?: { address?: string } };
          body?: { contentType?: string; content?: string };
          receivedDateTime?: string;
        }>;
      }
    )?.value ?? [];
  const out: InboxMessage[] = [];
  for (const r of rows) {
    if (typeof r.id !== "string") continue;
    const inReplyTo = internetHeader(r.internetMessageHeaders, "In-Reply-To");
    const references = internetHeader(r.internetMessageHeaders, "References");
    out.push({
      id: r.id,
      threadId: typeof r.conversationId === "string" ? r.conversationId : "",
      fromEmail: (r.from?.emailAddress?.address ?? "").toLowerCase(),
      subject: r.subject ?? "",
      bodyText:
        r.body?.contentType?.toLowerCase() === "html"
          ? htmlToText(r.body?.content ?? "")
          : (r.body?.content ?? ""),
      messageRef: r.internetMessageId ?? null,
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references ? { references } : {}),
      receivedAt: r.receivedDateTime
    });
  }
  return out;
}
