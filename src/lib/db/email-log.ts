/**
 * Email activity reads/writes for the owner dashboard Emails page.
 *
 * `email_log` is the append-only record of coworker email activity:
 *   - outbound `ai_flow` rows: flow `send_email` steps sent via Resend
 *     (written by the ai-flow-worker Edge function)
 *   - outbound `owner_mailbox` rows: flow sends through the owner's
 *     connected Gmail/Outlook (also written by the worker)
 *   - outbound `dashboard_chat` / `sms_assistant` / `voice_assistant` rows:
 *     owner-mailbox sends the assistant made from those surfaces (written
 *     by the tool adapters via recordOutboundAssistantEmail)
 *   - inbound `email_trigger` rows: emails that triggered a flow run
 *     (written by the email-trigger poller in this app)
 *
 * Every helper scopes by `business_id` so one business can never read
 * another's mail.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { escapeLikeLiteral, isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import type { DataApiFilter } from "@/lib/residency/contract";
import type { EmailDeliveryStatus } from "@/lib/email/delivery";
import { softDeleteContentRows } from "@/lib/residency/row-delete";
import {
  DASHBOARD_PAGE_SIZE,
  decodeKeysetCursor,
  ilikeOrFilter,
  keysetOrFilter,
  quoteFilterLiteral,
  readNullsLastPage,
  sliceKeysetPage,
  type KeysetCursor,
  type SortDir
} from "@/lib/dashboard/keyset";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/**
 * Column projection for residency (box) reads, mirrors EMAIL_LOG_SELECT.
 *
 * Exported so tests/residency-box-schema-columns.test.ts can DERIVE the
 * columns vps/data-api/schema.sql must declare, rather than hand-listing them
 * (which is how `importance`, `thread_id` and `message_ref` all went missing
 * from the box unnoticed). The data-api interpolates column names into SQL, so
 * a missing one fails the whole statement rather than returning blanks.
 */
export const EMAIL_LOG_BOX_COLUMNS = [
  "id",
  "business_id",
  "direction",
  "to_email",
  "from_email",
  "subject",
  "body_preview",
  "cc_email",
  "bcc_email",
  "source",
  "run_id",
  "flow_id",
  "provider_message_id",
  "created_at",
  "is_read",
  "archived_at",
  "folder",
  "labels",
  "importance",
  "delivery_status",
  "delivery_error_code",
  "delivery_error_message",
  "delivery_updated_at"
];

export type EmailLogSource =
  | "ai_flow"
  | "owner_mailbox"
  | "email_trigger"
  | "dashboard_chat"
  | "sms_assistant"
  | "voice_assistant"
  // The verified owner asked from the Slack surface (EMAIL_SEND block
  // fulfilled by src/lib/slack/worker.ts).
  | "slack_assistant"
  // Same, from the Telegram surface (src/lib/telegram/adapter.ts).
  | "telegram_assistant"
  // Same, from Microsoft Teams (src/lib/teams/adapter.ts).
  | "teams_assistant"
  | "google_chat_assistant"
  | "tenant_mailbox_inbound"
  | "tenant_mailbox_outbound"
  // Owner typed + sent this email by hand from the dashboard Emails page
  // (reply-in-thread or compose-new), sent from their connected mailbox.
  | "owner_manual"
  // The email coworker answered a correspondent inside a thread the
  // assistant itself started (src/lib/email-coworker/turn.ts).
  | "email_coworker"
  // Booking confirmation or reminder for a public-page booking
  // (src/lib/booking-page/reminders.ts).
  | "booking_reminder"
  // A platform alert email (src/lib/notifications/dispatch.ts). Logged so the
  // one class of mail an owner cannot fall back from has a record of the
  // message and its delivery receipt; EXCLUDED from the dashboard Emails
  // page, which is the coworker's correspondence with customers rather than
  // the platform's mail to the owner.
  | "notification";

/**
 * Attachment metadata as stored inline on email_log.attachments. `storage_path`
 * is the object key the bytes live under; it stays server-side (the dashboard
 * fetches signed URLs, never the raw path).
 *
 * `bucket` names the private Storage bucket holding the bytes. Inbound mail omits
 * it (the bytes live in `email-attachments`, which the reader treats as the
 * default). Outbound flow mail copies a browse screenshot into
 * `email-attachments` under the same business and stores that path, so the
 * email does not depend on the 90-day screenshot bucket. Rows written before
 * that copy still name `aiflow-screenshots` until the backfill rewrites them.
 */
export type StoredAttachment = {
  filename: string;
  mime_type: string;
  size_bytes: number;
  /**
   * Object key of the stored bytes, or null when only the metadata was
   * captured (connected-mailbox mail: the bytes stay in Gmail / Outlook).
   * Readers must list the filename with no download URL for a null path.
   */
  storage_path: string | null;
  bucket?: string;
};

export type EmailLogRow = {
  id: string;
  business_id: string;
  direction: "outbound" | "inbound";
  to_email: string | null;
  from_email: string | null;
  subject: string | null;
  body_preview: string | null;
  /** Comma-separated cc recipients, or null when none. */
  cc_email: string | null;
  /** Comma-separated bcc recipients, or null when none. */
  bcc_email: string | null;
  source: EmailLogSource;
  run_id: string | null;
  flow_id: string | null;
  provider_message_id: string | null;
  created_at: string;
  /** False until the owner or an organize step marks it read. */
  is_read: boolean;
  /** Set when archived; null means Inbox (when not deleted). */
  archived_at: string | null;
  /** In-app folder name; null means Inbox. */
  folder: string | null;
  /** In-app labels (Gmail-like multi-label). */
  labels: string[];
  /**
   * Model-assigned 1-10 relative importance, written by an `email_organize`
   * step. Null when nothing ever scored this message.
   *
   * DISPLAY AND SORT ONLY. Never branch alerting, routing, or digest behavior
   * on it: the value comes from a language model, and models cluster and drift
   * on unanchored numeric scales, which is good enough to order a list and not
   * good enough to decide whether to wake someone. Routing lives on the named
   * `classify` categories, which are prose a human can edit when they misfire.
   */
  importance: number | null;
  /**
   * Provider delivery receipt for an outbound row, keyed by
   * provider_message_id (src/lib/email/delivery.ts). Null on inbound rows,
   * on sends predating 2026-08-26, and on sends whose provider returned no
   * id: null therefore means UNKNOWN, never "delivered".
   */
  delivery_status: EmailDeliveryStatus | null;
  delivery_error_code: string | null;
  delivery_error_message: string | null;
  delivery_updated_at: string | null;
};

// The list query intentionally omits `body_full`: it loads up to 200 rows and
// the list only renders `body_preview`. Full bodies (potentially large) are
// fetched on demand via getEmailBody when a message is opened in the reading
// pane, see /api/dashboard/emails/[id].
const EMAIL_LOG_SELECT =
  "id, business_id, direction, to_email, from_email, subject, body_preview, cc_email, bcc_email, source, run_id, flow_id, provider_message_id, created_at, is_read, archived_at, folder, labels, importance, delivery_status, delivery_error_code, delivery_error_message, delivery_updated_at";

/** Join a recipient list into the stored CSV form, or null when empty. */
function recipientsToCsv(recipients?: string[] | null): string | null {
  if (!recipients || recipients.length === 0) return null;
  return recipients.join(", ");
}

export const EMAIL_LOG_DEFAULT_LIMIT = 50;
export const EMAIL_LOG_MAX_LIMIT = 200;

export type ListEmailLogFilters = {
  limit?: number;
  /** inbound | outbound */
  direction?: "inbound" | "outbound";
  /**
   * When true: Inbox view (inbound, not archived, folder null).
   * When false: only archived rows.
   */
  inbox?: boolean;
  unreadOnly?: boolean;
  folder?: string | null;
  /** Match rows whose labels array contains this value. */
  label?: string | null;
  /** Restrict to these email_log.source values. */
  sources?: EmailLogSource[];
  /**
   * Drop these email_log.source values. An exclusion rather than widening
   * `sources` to "everything else", so a source added later shows up on the
   * Emails page by default instead of silently vanishing from it.
   */
  excludeSources?: EmailLogSource[];
};

function normalizeEmailLogRow(row: EmailLogRow): EmailLogRow {
  return {
    ...row,
    is_read: row.is_read === true,
    archived_at: row.archived_at ?? null,
    folder: row.folder ?? null,
    labels: Array.isArray(row.labels) ? row.labels : [],
    importance: typeof row.importance === "number" ? row.importance : null,
    // A box running an image older than the receipts migration returns rows
    // without these columns at all. Undefined would read as "not null" to a
    // truthiness check downstream, so they are pinned to null here.
    delivery_status: row.delivery_status ?? null,
    delivery_error_code: row.delivery_error_code ?? null,
    delivery_error_message: row.delivery_error_message ?? null,
    delivery_updated_at: row.delivery_updated_at ?? null
  };
}

type EmailLogSort = "created_at" | "subject" | "importance";

export type EmailLogPage = {
  rows: EmailLogRow[];
  nextCursor: string | null;
};

export type ListEmailLogPageOptions = ListEmailLogFilters & {
  cursor?: string | null;
  query?: string | null;
  sort?: EmailLogSort;
  dir?: SortDir;
  /**
   * Connected mailbox address. An empty string means the chip was selected
   * but the address is unknown and more than one mailbox is connected, so
   * the page must not widen to every connected mailbox.
   */
  ourAddress?: string | null;
};

const EMAIL_SEARCH_COLUMNS = ["subject", "from_email", "to_email", "body_preview"] as const;
const NO_MAILBOX_MATCH_ID = "00000000-0000-0000-0000-000000000000";

type EmailQuery = {
  eq: (column: string, value: unknown) => EmailQuery;
  is: (column: string, value: null) => EmailQuery;
  not: (column: string, op: string, value: unknown) => EmailQuery;
  neq: (column: string, value: string) => EmailQuery;
  in: (column: string, value: readonly string[]) => EmailQuery;
  contains: (column: string, value: string[]) => EmailQuery;
  or: (filters: string) => EmailQuery;
  order: (column: string, options: { ascending: boolean }) => EmailQuery;
  limit: (count: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

function emailKeysetFilter(column: string, cursor: KeysetCursor, dir: SortDir): string {
  if (column === "importance" && /^-?\d+(?:\.\d+)?$/.test(cursor.at)) {
    const op = dir === "desc" ? "lt" : "gt";
    const id = quoteFilterLiteral(cursor.id);
    return `importance.${op}.${cursor.at},and(importance.eq.${cursor.at},id.${op}.${id})`;
  }
  return keysetOrFilter(column, cursor, dir);
}

function applyCentralEmailFilters(q: EmailQuery, options: ListEmailLogFilters): EmailQuery {
  let next = q;
  if (options.inbox === true) {
    next = next.eq("direction", "inbound").is("archived_at", null).is("folder", null);
  } else if (options.direction) {
    next = next.eq("direction", options.direction);
  }
  if (options.inbox === false) next = next.not("archived_at", "is", null);
  if (options.unreadOnly) next = next.eq("is_read", false);
  if (options.folder) next = next.eq("folder", options.folder);
  if (options.sources?.length) next = next.in("source", options.sources);
  if (options.excludeSources?.length) {
    next = next.not("source", "in", `(${options.excludeSources.join(",")})`);
  }
  if (options.label) next = next.contains("labels", [options.label]);
  return next;
}

function emailBoxFilters(businessId: string, options: ListEmailLogFilters): DataApiFilter[] {
  const filters: DataApiFilter[] = [
    { column: "business_id", op: "eq", value: businessId },
    { column: "deleted_at", op: "is", value: null }
  ];
  if (options.inbox === true) {
    filters.push({ column: "direction", op: "eq", value: "inbound" });
    filters.push({ column: "archived_at", op: "is", value: null });
    filters.push({ column: "folder", op: "is", value: null });
  } else if (options.direction) {
    filters.push({ column: "direction", op: "eq", value: options.direction });
  }
  if (options.inbox === false) {
    filters.push({ column: "archived_at", op: "is", value: null, negate: true });
  }
  if (options.unreadOnly) filters.push({ column: "is_read", op: "eq", value: false });
  if (options.folder) filters.push({ column: "folder", op: "eq", value: options.folder });
  if (options.sources?.length) {
    filters.push({ column: "source", op: "in", value: options.sources });
  }
  if (options.excludeSources?.length) {
    filters.push({
      column: "source",
      op: "in",
      value: options.excludeSources,
      negate: true
    });
  }
  if (options.label) filters.push({ column: "labels", op: "contains", value: [options.label] });
  return filters;
}

/**
 * Case-insensitive pins for one mailbox address.
 *
 * ILIKE with no wildcard is equality, so a stored `Owner@Example.com` matches
 * the lowercased address the client compares. The other patterns are the
 * shapes `extractEmailAddresses` accepts: `Name <addr>`, and a comma-separated
 * list with or without a single space after the comma. The comma is a literal
 * immediately against the address, so a leading `%` cannot swallow a longer
 * local-part. A bare `%addr%` is intentionally absent: it also matches a
 * different mailbox that merely ends with this one.
 */
function mailboxAddressPatterns(address: string): string[] {
  const escaped = escapeLikeLiteral(address.trim().toLowerCase());
  return [
    escaped,
    `%<${escaped}>`,
    `%<${escaped}>,%`,
    `${escaped},%`,
    `%,${escaped}`,
    `%,${escaped},%`,
    `%, ${escaped}`,
    `%, ${escaped},%`
  ];
}

/**
 * Pin a connected mailbox without a substring match.
 *
 * Outbound mail is ours on `from_email`. Inbound mail is ours on `to_email`.
 * Matching both columns pulls in the other mailbox when one address is a
 * suffix of another.
 */
function ourAddressOrFilter(address: string): string {
  const patterns = mailboxAddressPatterns(address).map((pattern) => quoteFilterLiteral(pattern));
  const columnMatch = (column: string) =>
    patterns.map((pattern) => `${column}.ilike.${pattern}`).join(",");
  const outbound = `and(direction.eq.outbound,or(${columnMatch("from_email")}))`;
  const inbound = `and(direction.eq.inbound,or(${columnMatch("to_email")}))`;
  return `${outbound},${inbound}`;
}

function ourAddressBoxFilter(address: string): DataApiFilter {
  const patterns = mailboxAddressPatterns(address);
  const arms = (direction: "inbound" | "outbound", column: string) =>
    patterns.map((pattern) => [
      { column: "direction", op: "eq" as const, value: direction },
      { column, op: "ilike" as const, value: pattern }
    ]);
  return {
    or: [...arms("outbound", "from_email"), ...arms("inbound", "to_email")]
  };
}

function pushEmailSearch(filters: DataApiFilter[], options: ListEmailLogPageOptions): void {
  const query = options.query?.trim() ?? "";
  if (query) {
    const pattern = `%${escapeLikeLiteral(query)}%`;
    filters.push({
      or: EMAIL_SEARCH_COLUMNS.map((column) => [{ column, op: "ilike" as const, value: pattern }])
    });
  }
  if (options.ourAddress === "") {
    filters.push({ column: "id", op: "eq", value: NO_MAILBOX_MATCH_ID });
  } else if (options.ourAddress) {
    filters.push(ourAddressBoxFilter(options.ourAddress));
  }
}

/**
 * One page of the Emails list. Search and sort run here, across the whole
 * log, not over whatever the browser has already loaded.
 *
 * `created_at` is never null. Subject and importance sort nulls (and blank
 * subjects) last, in either direction, matching the list the page used to
 * sort in the browser.
 */
export async function listEmailLogPage(
  businessId: string,
  options: ListEmailLogPageOptions = {},
  client?: SupabaseClient
): Promise<EmailLogPage> {
  const db = client ?? (await createSupabaseServiceClient());
  const raw = options.limit;
  const limit = Math.max(
    1,
    Math.min(
      typeof raw === "number" && Number.isFinite(raw) ? raw : DASHBOARD_PAGE_SIZE,
      100
    )
  );
  const sort: EmailLogSort = options.sort ?? "created_at";
  const dir: SortDir = options.dir ?? "desc";
  const ascending = dir === "asc";
  const cursor = decodeKeysetCursor(options.cursor);
  const vpsReadMode = await isVpsReadMode(businessId, db);
  if (vpsReadMode) {
    const filters = emailBoxFilters(businessId, options);
    pushEmailSearch(filters, options);
    const read = async (phaseCursor: KeysetCursor | null, count: number, nulls: boolean) => {
      const pageFilters = [...filters];
      if (sort !== "created_at") {
        if (nulls) {
          pageFilters.push(
            sort === "subject"
              ? {
                  or: [
                    [{ column: "subject", op: "is", value: null }],
                    [{ column: "subject", op: "eq", value: "" }]
                  ]
                }
              : { column: sort, op: "is", value: null }
          );
        } else if (sort === "subject") {
          pageFilters.push({ column: "subject", op: "is", value: null, negate: true });
          pageFilters.push({ column: "subject", op: "eq", value: "", negate: true });
        } else {
          pageFilters.push({ column: sort, op: "is", value: null, negate: true });
        }
      }
      if (nulls && phaseCursor) {
        pageFilters.push({ column: "id", op: "gt", value: phaseCursor.id });
      } else if (phaseCursor) {
        const op = ascending ? "gt" : "lt";
        const at =
          sort === "importance" && /^-?\d+(?:\.\d+)?$/.test(phaseCursor.at)
            ? Number(phaseCursor.at)
            : phaseCursor.at;
        pageFilters.push({
          or: [
            [{ column: sort, op, value: at }],
            [
              { column: sort, op: "eq", value: at },
              { column: "id", op, value: phaseCursor.id }
            ]
          ]
        });
      }
      const rows = await readMovedRows<EmailLogRow>(businessId, {
        table: "email_log",
        columns: EMAIL_LOG_BOX_COLUMNS,
        filters: pageFilters,
        order: nulls
          ? [{ column: "id", ascending: true }]
          : [
              { column: sort, ascending },
              { column: "id", ascending }
            ],
        limit: count
      });
      return rows.map(normalizeEmailLogRow);
    };
    if (sort === "created_at") {
      if (cursor?.at === "") return { rows: [], nextCursor: null };
      return sliceKeysetPage(await read(cursor, limit + 1, false), limit, (row) => ({
        at: row.created_at,
        id: row.id
      }));
    }
    return readNullsLastPage({
      limit,
      cursor: options.cursor,
      readValues: (phaseCursor, count) => read(phaseCursor, count, false),
      readNulls: (afterId, count) =>
        read(afterId ? { at: "", id: afterId } : null, count, true),
      cursorOf: (row) => ({
        at: sort === "subject" ? row.subject || "" : row.importance == null ? "" : String(row.importance),
        id: row.id
      })
    });
  }

  const base = () =>
    applyCentralEmailFilters(
      db.from("email_log").select(EMAIL_LOG_SELECT).eq("business_id", businessId).is("deleted_at", null) as unknown as EmailQuery,
      options
    );
  const searched = (q: EmailQuery) => {
    let next = q;
    const search = ilikeOrFilter(EMAIL_SEARCH_COLUMNS, options.query);
    if (search) next = next.or(search);
    if (options.ourAddress === "") next = next.eq("id", NO_MAILBOX_MATCH_ID);
    else if (options.ourAddress) next = next.or(ourAddressOrFilter(options.ourAddress));
    return next;
  };
  const finish = async (q: EmailQuery) => {
    const { data, error } = await q
      .order(sort, { ascending })
      .order("id", { ascending })
      .limit(limit + 1);
    if (error) throw new Error(`listEmailLogPage: ${error.message}`);
    return ((data as EmailLogRow[] | null) ?? []).map(normalizeEmailLogRow);
  };
  if (sort === "created_at") {
    if (cursor?.at === "") return { rows: [], nextCursor: null };
    let q = searched(base());
    if (cursor) q = q.or(emailKeysetFilter("created_at", cursor, dir));
    return sliceKeysetPage(await finish(q), limit, (row) => ({ at: row.created_at, id: row.id }));
  }
  return readNullsLastPage({
    limit,
    cursor: options.cursor,
    readValues: async (phaseCursor, count) => {
      let q = searched(base());
      q = sort === "subject" ? q.not("subject", "is", null).neq("subject", "") : q.not(sort, "is", null);
      if (phaseCursor) q = q.or(emailKeysetFilter(sort, phaseCursor, dir));
      const { data, error } = await q.order(sort, { ascending }).order("id", { ascending }).limit(count);
      if (error) throw new Error(`listEmailLogPage: ${error.message}`);
      return ((data as EmailLogRow[] | null) ?? []).map(normalizeEmailLogRow);
    },
    readNulls: async (afterId, count) => {
      let q = searched(base());
      q =
        sort === "subject"
          ? q.or('subject.is.null,subject.eq.""')
          : q.is(sort, null);
      if (afterId) q = q.or(`id.gt.${quoteFilterLiteral(afterId)}`);
      // The null tail is ordered by id alone. The sort column is null, so
      // ordering by it would not distinguish the rows.
      const { data, error } = await q.order("id", { ascending: true }).limit(count);
      if (error) throw new Error(`listEmailLogPage: ${error.message}`);
      return ((data as EmailLogRow[] | null) ?? []).map(normalizeEmailLogRow);
    },
    cursorOf: (row) => ({
      at: sort === "subject" ? row.subject || "" : row.importance == null ? "" : String(row.importance),
      id: row.id
    })
  });
}

/**
 * Of these conversations, which has an AiFlow already answered?
 *
 * The discriminator is `run_id`: the flow worker stamps its own run on every
 * email it logs, while the coworker (`recordOutboundAssistantEmail`) and the
 * outreach sweep both write `run_id: null`. So this asks precisely "did a
 * GATED flow reply here", not "did anything of ours reply here".
 *
 * That distinction is the whole point. A flow reply means Brian approved it at
 * a gate, and every later message on that conversation should go back through
 * the same gate rather than out unseen: he did not gate the first email to a
 * stranger and then mean "send whatever you like after that". But a thread the
 * COWORKER owns (an outreach pitch, a booking follow-up) is its job to carry,
 * and blocking on any outbound row would have stopped it after its own first
 * reply, breaking the multi-turn budget it is built around.
 *
 * Best-effort and fails OPEN: a read error costs at most one duplicate reply,
 * while failing closed would silence the coworker on every thread it owns.
 */
export async function threadsAnsweredByFlow(
  businessId: string,
  threadIds: string[],
  client?: SupabaseClient
): Promise<Set<string>> {
  const wanted = [...new Set(threadIds.map((t) => t.trim()).filter(Boolean))];
  if (wanted.length === 0) return new Set();
  const db = client ?? (await createSupabaseServiceClient());
  const out = new Set<string>();
  try {
    const { data, error } = await db
      .from("email_log")
      .select("thread_id")
      .eq("business_id", businessId)
      .eq("direction", "outbound")
      .not("run_id", "is", null)
      .in("thread_id", wanted);
    if (error) throw new Error(error.message);
    for (const row of (data ?? []) as Array<{ thread_id?: string | null }>) {
      if (row.thread_id) out.add(row.thread_id);
    }
  } catch (e) {
    console.error("threadsAnsweredByFlow", e instanceof Error ? e.message : String(e));
  }
  return out;
}

/**
 * One email_log row by id, scoped by business so a guessed uuid can never read
 * another tenant's mail. Returns null when the id does not belong to the
 * business, is soft-deleted, or does not exist.
 *
 * Why this exists: the Emails page renders only the newest 100 rows, and the
 * reading pane resolves its selection against that array. An owner tapping a
 * deep link from an SMS alert days later, or on a busy mailbox, would open the
 * page to nothing. This fetches the one row the link names so it can be merged
 * into the list regardless of age.
 */
export async function getEmailLogRow(
  businessId: string,
  id: string,
  client?: SupabaseClient
): Promise<EmailLogRow | null> {
  const rowId = id.trim();
  if (!rowId) return null;
  const db = client ?? (await createSupabaseServiceClient());
  const vpsReadMode = await isVpsReadMode(businessId, db);
  if (vpsReadMode) {
    const rows = await readMovedRows<EmailLogRow>(businessId, {
      table: "email_log",
      columns: EMAIL_LOG_BOX_COLUMNS,
      filters: [
        { column: "business_id", op: "eq", value: businessId },
        { column: "deleted_at", op: "is", value: null },
        { column: "id", op: "eq", value: rowId }
      ],
      order: [{ column: "created_at", ascending: false }],
      limit: 1
    });
    const row = rows[0];
    return row ? normalizeEmailLogRow(row) : null;
  }
  const { data, error } = await db
    .from("email_log")
    .select(EMAIL_LOG_SELECT)
    .eq("business_id", businessId)
    .eq("id", rowId)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw new Error(`getEmailLogRow: ${error.message}`);
  return data ? normalizeEmailLogRow(data as unknown as EmailLogRow) : null;
}

/**
 * Email activity to/from a specific address, newest-first. Powers the
 * "Email history" rollup on a customer/contact profile: a profile carries an
 * optional `email`, and this returns every logged message that came FROM that
 * address (inbound) or was sent TO it (outbound), unifying email with the
 * SMS/voice history already shown there.
 *
 * Matching is case-insensitive. The address is wrapped as an anchored,
 * literal `ilike` value, `%`/`_` (legal in local-parts like `joe_smith`) are
 * escaped so they don't act as wildcards, and the double-quote +
 * backslash dance mirrors listCustomerMemories so reserved chars (`.`, `,`)
 * inside the address can't split the filter string.
 */
export async function listEmailLogForAddress(
  businessId: string,
  email: string,
  options: { limit?: number } = {},
  client?: SupabaseClient
): Promise<EmailLogRow[]> {
  const normalized = email.trim();
  if (!normalized) return [];
  const db = client ?? (await createSupabaseServiceClient());
  const raw = options.limit;
  const limit = Math.max(
    1,
    Math.min(
      typeof raw === "number" && Number.isFinite(raw) ? raw : EMAIL_LOG_DEFAULT_LIMIT,
      EMAIL_LOG_MAX_LIMIT
    )
  );
    const vpsReadMode = await isVpsReadMode(businessId, db);
  if (vpsReadMode) {
    // The generic data-api contract has no OR filter groups, so the
    // from/to disjunction becomes two selects merged + deduped by id.
    // One query now that the wire grammar has OR groups: this used to be two
    // round-trips merged in JS, with a comment saying adding OR "for one call
    // site is not" worth it. It is now three call sites, and this mirrors
    // central's .or(from_email.ilike,to_email.ilike) exactly.
    const likeValue = escapeLikeLiteral(normalized);
    const rows = await readMovedRows<EmailLogRow>(businessId, {
      table: "email_log",
      columns: EMAIL_LOG_BOX_COLUMNS,
      order: [{ column: "created_at", ascending: false }],
      limit,
      filters: [
        { column: "business_id", op: "eq", value: businessId },
        { column: "deleted_at", op: "is", value: null },
        {
          or: [
            [{ column: "from_email", op: "ilike", value: likeValue }],
            [{ column: "to_email", op: "ilike", value: likeValue }]
          ]
        }
      ]
    });
    // Belt-and-braces exact match (case-insensitive): the escaped ILIKE is
    // already literal under the database's default backslash escape, but the
    // rollup must never show someone else's mail if a server setting ever
    // changes LIKE escape semantics, mirror findCustomerByEmail's JS
    // re-check.
    const wanted = normalized.toLowerCase();
    return rows.filter(
      (row) => row.from_email?.toLowerCase() === wanted || row.to_email?.toLowerCase() === wanted
    );
  }
  // See listCustomerMemories for the full rationale on this two-step escape.
  const escapedForLike = normalized.replace(/[%_]/g, (m) => `\\${m}`);
  const escapedForFilter = escapedForLike.replace(/["\\]/g, "\\$&");
  const pattern = `"${escapedForFilter}"`;
  const { data, error } = await db
    .from("email_log")
    .select(EMAIL_LOG_SELECT)
    .eq("business_id", businessId)
    .is("deleted_at", null)
    .or(`from_email.ilike.${pattern},to_email.ilike.${pattern}`)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`listEmailLogForAddress: ${error.message}`);
  return (data ?? []) as unknown as EmailLogRow[];
}

export type EmailLogBody = {
  body_preview: string | null;
  /** Full plain-text body; null on rows predating full-body capture. */
  body_full: string | null;
  /** Raw HTML alternative; null for text-only mail and rows predating capture. */
  body_html: string | null;
  /** Stored attachment metadata (storage paths resolved to signed URLs upstream). */
  attachments: StoredAttachment[];
};

/**
 * Full body + attachment metadata for a single email, scoped by business so one
 * tenant can never read another's mail. Loaded on demand when the reading pane
 * opens (the list query omits these). Returns null when the id doesn't belong
 * to the business.
 */
export async function getEmailBody(
  businessId: string,
  id: string,
  client?: SupabaseClient
): Promise<EmailLogBody | null> {
  const db = client ?? (await createSupabaseServiceClient());
  type BodyRow = {
    body_preview: string | null;
    body_full: string | null;
    body_html?: string | null;
    attachments: StoredAttachment[] | null;
  };
    const vpsReadMode = await isVpsReadMode(businessId, db);
  if (vpsReadMode) {
    const rows = await readMovedRows<BodyRow>(businessId, {
      table: "email_log",
      columns: ["body_preview", "body_full", "body_html", "attachments"],
      filters: [
        { column: "business_id", op: "eq", value: businessId },
        { column: "id", op: "eq", value: id },
        { column: "deleted_at", op: "is", value: null }
      ],
      limit: 1
    });
    const boxRow = rows[0];
    if (!boxRow) return null;
    return {
      body_preview: boxRow.body_preview,
      body_full: boxRow.body_full,
      body_html: boxRow.body_html ?? null,
      attachments: boxRow.attachments ?? []
    };
  }
  const { data, error } = await db
    .from("email_log")
    .select("body_preview, body_full, body_html, attachments")
    .eq("business_id", businessId)
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw new Error(`getEmailBody: ${error.message}`);
  if (!data) return null;
  const row = data as BodyRow;
  return {
    body_preview: row.body_preview,
    body_full: row.body_full,
    body_html: row.body_html ?? null,
    attachments: row.attachments ?? []
  };
}

/**
 * Owner-facing delete of one logged email: SOFT (deleted_at stamp,
 * residency-aware, admin-restorable) but indistinguishable from a hard
 * delete in the dashboard, every reader above filters the stamp. Returns
 * the stamped-row count (0 when unknown/already deleted; idempotent).
 */
export async function softDeleteEmailLogEntry(
  businessId: string,
  id: string,
  deletedBy: string | null,
  client?: SupabaseClient
): Promise<number> {
  const result = await softDeleteContentRows(
    businessId,
    "email_log",
    [{ column: "id", op: "eq", value: id }],
    deletedBy,
    client ? { client } : {}
  );
  return Math.max(result.central, result.box ?? 0);
}

export type RecordInboundTriggerEmailInput = {
  businessId: string;
  fromEmail: string;
  subject: string;
  bodyText: string;
  /** Raw HTML alternative for reading-pane rendering, when captured. */
  bodyHtml?: string | null;
  /** Attachment metadata; storage_path is null when bytes were not copied. */
  attachments?: StoredAttachment[];
  flowId: string;
  runId: string | null;
  providerMessageId: string;
  /** Provider conversation id (Gmail threadId), when the provider has one. */
  threadId?: string;
  /** RFC Message-Id header, what In-Reply-To/References carry on a reply. */
  messageRef?: string;
  /** Raw To / Cc headers, so a reply can reach everyone who was on it. */
  toRecipients?: string;
  ccRecipients?: string;
};

/**
 * Record an inbound email that triggered a flow run. Best-effort by design,
 * the run is already enqueued, so a logging failure only logs to console.
 */
export async function recordInboundTriggerEmail(
  input: RecordInboundTriggerEmailInput,
  client?: SupabaseClient
): Promise<string | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.from("email_log").insert({
    business_id: input.businessId,
    direction: "inbound",
    to_email: input.toRecipients?.trim() || null,
    cc_email: input.ccRecipients?.trim() || null,
    // Stored exactly as the provider sent it, including 'Name <address>'
    // display forms: lowercasing on write mangled display names on the
    // Emails page and activity feed, and the prior-mail lookup compares
    // case-insensitively in the database instead (see
    // listPriorEmailLogForThreadAndSender), so no normalization is needed
    // here.
    from_email: input.fromEmail,
    subject: input.subject,
    body_preview: input.bodyText.slice(0, 500),
    body_full: input.bodyText,
    body_html: input.bodyHtml ?? null,
    attachments: input.attachments ?? [],
    source: "email_trigger",
    run_id: input.runId,
    flow_id: input.flowId,
    provider_message_id: input.providerMessageId,
    // Normalized to null, never "": a blank identifier reads as real and
    // would thread a reply against nothing.
    thread_id: input.threadId?.trim() || null,
    message_ref: input.messageRef?.trim() || null,
    is_read: true
  })
    .select("id")
    .single();
  if (error) {
    console.error("recordInboundTriggerEmail", error.message);
    return null;
  }
  // The row id, so the poller can put it in the trigger scope as
  // {{trigger.email_log_id}}. A send_email step answering this conversation
  // resolves the thread off this row, so a null here degrades to a reply that
  // opens its own thread rather than one that fails.
  return (data as { id?: string } | null)?.id ?? null;
}

export type RecordTenantMailboxInboundInput = {
  businessId: string;
  /** The tenant address the mail was sent TO (e.g. amy@newcoworker.com). */
  toEmail: string;
  fromEmail: string;
  subject: string;
  bodyText: string;
  /** Raw HTML alternative for reading-pane rendering (sanitized at display). */
  bodyHtml?: string | null;
  /** Flow run this inbound mail enqueued, when it matched a tenant_email flow. */
  flowId?: string | null;
  runId?: string | null;
  providerMessageId?: string | null;
  /** Attachment metadata (bytes already uploaded to the bucket by the worker). */
  attachments?: StoredAttachment[];
};

/**
 * Record an inbound email delivered to the tenant's AI mailbox so it shows on
 * the dashboard Emails page. Best-effort: a logging failure never blocks the
 * webhook's 200 (mail is already accepted by Cloudflare at that point).
 *
 * Returns the inserted row id (null on failure) so the caller can backfill
 * the flow/run linkage AFTER enqueueing, the row must exist BEFORE any run
 * does, because doc_extract's tenant-ownership gate reads this row's
 * attachment paths (a run racing ahead of the log row would fail its
 * document read).
 */
export async function recordTenantMailboxInbound(
  input: RecordTenantMailboxInboundInput,
  client?: SupabaseClient
): Promise<string | null> {
  try {
    const db = client ?? (await createSupabaseServiceClient());
    const { data, error } = await db
      .from("email_log")
      .insert({
        business_id: input.businessId,
        direction: "inbound",
        to_email: input.toEmail,
        // Stored exactly as the provider sent it, like
        // recordInboundTriggerEmail: the prior-mail lookup compares
        // case-insensitively in the database, and lowercasing here would
        // mangle 'Name <address>' display names on the Emails page.
        from_email: input.fromEmail,
        subject: input.subject,
        body_preview: input.bodyText.slice(0, 500),
        body_full: input.bodyText,
        body_html: input.bodyHtml ?? null,
        attachments: input.attachments ?? [],
        source: "tenant_mailbox_inbound",
        run_id: input.runId ?? null,
        flow_id: input.flowId ?? null,
        provider_message_id: input.providerMessageId ?? null,
        is_read: false,
        folder: null,
        labels: []
      })
      .select("id")
      .maybeSingle();
    if (error) {
      console.error("recordTenantMailboxInbound", error.message);
      return null;
    }
    return (data as { id?: string } | null)?.id ?? null;
  } catch (err) {
    console.error("recordTenantMailboxInbound", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Backfill the flow/run linkage on an inbound mailbox row once runs exist
 * (the row itself is written BEFORE enqueueing, see above). Best-effort.
 */
export async function linkTenantMailboxInboundRun(
  businessId: string,
  emailLogId: string,
  linkage: { flowId: string; runId: string },
  client?: SupabaseClient
): Promise<void> {
  try {
    const db = client ?? (await createSupabaseServiceClient());
    const { error } = await db
      .from("email_log")
      .update({ flow_id: linkage.flowId, run_id: linkage.runId })
      .eq("business_id", businessId)
      .eq("id", emailLogId);
    if (error) console.error("linkTenantMailboxInboundRun", error.message);
  } catch (err) {
    console.error("linkTenantMailboxInboundRun", err instanceof Error ? err.message : err);
  }
}

export type PriorEmailLogRow = {
  id: string;
  thread_id: string | null;
  direction: string | null;
  from_email: string | null;
  /** Recipients, so outbound rows addressed to a sender are recognizable. */
  to_email: string | null;
  cc_email: string | null;
  bcc_email: string | null;
  subject: string | null;
  body_preview: string | null;
  provider_message_id: string | null;
  created_at: string | null;
};

/**
 * Prior email_log rows for the threads and senders in hand, newest first.
 *
 * The email poller's classify context: recent messages on the same provider
 * thread (both directions, so our own platform sends count) plus prior
 * correspondence from the same sender on other threads and our outbound
 * mail addressed to that sender (the relationship evidence, inbound and
 * outbound counted separately by the caller). The thread axis is a plain
 * `.in()` query; the sender axis is escaped exact ilike patterns
 * (case-insensitive in the database, so stored provider casing matches any
 * query casing), because an interpolated OR predicate is one unescaped
 * parenthesis away from a broken query.
 *
 * The sender axis runs as two separately capped query sets, inbound
 * (from_email) and outbound (recipient columns), each chunked into small
 * sender batches. One combined filter for a whole poll (up to 100 distinct
 * senders, 25 ilike predicates each) can exceed PostgREST/URL limits, and
 * one shared newest-50 cap lets newer inbound volume evict the older
 * outbound reply that proves the relationship. Chunking keeps every
 * filter small, the separate outbound cap keeps inbound from evicting
 * outbound evidence, and each query's failure is isolated: a failed chunk
 * or axis degrades to no rows from that leg only, never discarding the
 * other legs' results.
 *
 * Best-effort by design, like threadsWeHaveRepliedOn: a read failure
 * degrades the triage to the context-free behaviour it had before, never
 * a thrown poll. Bounded to recent rows (50 per query, newest first), so
 * a long thread cannot grow the run context.
 */
const PRIOR_EMAIL_LOG_LIMIT = 50;
/** Senders per inbound chunk: one from_email predicate each. */
const PRIOR_SENDER_INBOUND_CHUNK = 10;
/**
 * Senders per outbound chunk: 24 recipient predicates each (8 boundary
 * patterns x to/cc/bcc), so 2 senders keep a filter at 48 predicates.
 */
const PRIOR_SENDER_OUTBOUND_CHUNK = 2;

export async function listPriorEmailLogForThreadAndSender(
  businessId: string,
  threadIds: string[],
  senderEmails: string[],
  client?: SupabaseClient
): Promise<PriorEmailLogRow[]> {
  const threads = [...new Set(threadIds.map((t) => t.trim()).filter(Boolean))];
  // Dedupe after trimming. No lowercasing: the comparison is
  // case-insensitive in the database (escaped exact ilike below), and
  // from_email is stored with its original casing.
  const senders = [...new Set(senderEmails.map((s) => s.trim()).filter(Boolean))];
  if (threads.length === 0 && senders.length === 0) return [];
  const columns =
    "id, thread_id, direction, from_email, to_email, cc_email, bcc_email, subject, body_preview, provider_message_id, created_at";
  let db: SupabaseClient;
  try {
    db = client ?? (await createSupabaseServiceClient());
  } catch (e) {
    console.error(
      "listPriorEmailLogForThreadAndSender",
      e instanceof Error ? e.message : String(e)
    );
    return [];
  }
  const chunksOf = (values: string[], size: number): string[][] => {
    const chunks: string[][] = [];
    for (let i = 0; i < values.length; i += size) chunks.push(values.slice(i, i + size));
    return chunks;
  };
  // One query leg, isolated: an error (or a thrown client) logs and yields
  // no rows for this leg only.
  const runLeg = async (
    label: string,
    build: () => PromiseLike<{ data: unknown; error: { message: string } | null }>
  ): Promise<PriorEmailLogRow[]> => {
    try {
      const { data, error } = await build();
      if (error) throw new Error(error.message);
      return (data ?? []) as PriorEmailLogRow[];
    } catch (e) {
      console.error(
        "listPriorEmailLogForThreadAndSender",
        `${label}: ${e instanceof Error ? e.message : String(e)}`
      );
      return [];
    }
  };
  const threadLeg: Promise<PriorEmailLogRow[]> =
    threads.length > 0
      ? runLeg("thread axis", () =>
        db
          .from("email_log")
          .select(columns)
          .eq("business_id", businessId)
          .in("thread_id", threads)
          .order("created_at", { ascending: false })
          .limit(PRIOR_EMAIL_LOG_LIMIT)
        )
      : Promise.resolve([]);
  const senderLegs: Array<Promise<PriorEmailLogRow[]>> = [];
  // Case-insensitive in the database: one escaped exact ilike per sender,
  // the same two layers listEmailLogForAddress uses (LIKE metacharacters
  // first, then the filter-grammar quote), so a row stored as
  // "Luis@Agency.example.com" matches a query for
  // "luis@agency.example.com" without rewriting the stored value. Postgres
  // text `=` is case-sensitive, so `.in("from_email", senders)` never
  // matched across casing.
  for (const chunk of chunksOf(senders, PRIOR_SENDER_INBOUND_CHUNK)) {
    senderLegs.push(
      runLeg("sender inbound axis", () =>
        db
          .from("email_log")
          .select(columns)
          .eq("business_id", businessId)
          .or(
            chunk
              .map((s) => `from_email.ilike.${quoteFilterLiteral(escapeLikeLiteral(s))}`)
              .join(",")
          )
          .order("created_at", { ascending: false })
          .limit(PRIOR_EMAIL_LOG_LIMIT)
      )
    );
  }
  for (const chunk of chunksOf(senders, PRIOR_SENDER_OUTBOUND_CHUNK)) {
    senderLegs.push(
      runLeg("sender outbound axis", () =>
        db
          .from("email_log")
          .select(columns)
          .eq("business_id", businessId)
          // Our outbound mail TO these senders, on any of the three
          // recipient columns, using the same boundary patterns as
          // mailboxAddressPatterns so a longer address that merely ends
          // with the sender never matches. The direction arm keeps
          // inbound mail that merely cc's a sender from consuming this
          // leg's cap; the JS re-check below still decides exact
          // membership.
          .or(
            `and(direction.eq.outbound,or(${chunk
              .flatMap((s) =>
                ["to_email", "cc_email", "bcc_email"].flatMap((column) =>
                  mailboxAddressPatterns(s).map(
                    (pattern) => `${column}.ilike.${quoteFilterLiteral(pattern)}`
                  )
                )
              )
              .join(",")}))`
          )
          .order("created_at", { ascending: false })
          .limit(PRIOR_EMAIL_LOG_LIMIT)
      )
    );
  }
  const [threadRows, ...senderLegRows] = await Promise.all([threadLeg, ...senderLegs]);
  // Belt-and-braces exact match (case-insensitive) on the sender axis
  // only: the escaped ILIKE is already literal under the database's
  // default backslash escape, but the relationship hint must never count
  // someone else's mail if a server setting ever changes LIKE escape
  // semantics, mirror listEmailLogForAddress's JS re-check. Thread-axis
  // rows match on thread, any sender, so they pass through untouched.
  const wantedSenders = new Set(senders.map((s) => s.toLowerCase()));
  const recipientMatches = (field: string | null) =>
    (field ?? "")
      .split(",")
      .map((entry) => {
        const m = /<([^<>]+)>/.exec(entry);
        return (m ? m[1] : entry).trim().toLowerCase();
      })
      .some((addr) => wantedSenders.has(addr));
  const senderRows = senderLegRows.flat().filter(
    (row) =>
      (row.from_email != null && wantedSenders.has(row.from_email.toLowerCase())) ||
      (row.direction === "outbound" &&
        (recipientMatches(row.to_email) ||
          recipientMatches(row.cc_email) ||
          recipientMatches(row.bcc_email)))
  );
  const seen = new Set<string>();
  const rows: PriorEmailLogRow[] = [];
  for (const row of [...threadRows, ...senderRows]) {
    if (!row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    rows.push(row);
  }
  rows.sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
  // Cap the merged context, but never at the expense of outbound
  // relationship evidence: rows past the cap that are outbound to a sender
  // in hand are kept (newest first, up to one more cap's worth), so newer
  // inbound volume cannot slice the older outbound reply back out.
  const capped = rows.slice(0, PRIOR_EMAIL_LOG_LIMIT);
  if (rows.length > PRIOR_EMAIL_LOG_LIMIT) {
    const kept = new Set(capped.map((r) => r.id));
    for (const row of rows.slice(PRIOR_EMAIL_LOG_LIMIT)) {
      if (capped.length >= PRIOR_EMAIL_LOG_LIMIT * 2) break;
      if (
        row.direction === "outbound" &&
        !kept.has(row.id) &&
        (recipientMatches(row.to_email) ||
          recipientMatches(row.cc_email) ||
          recipientMatches(row.bcc_email))
      ) {
        capped.push(row);
        kept.add(row.id);
      }
    }
    capped.sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
  }
  return capped;
}

export type RecordOutboundAssistantEmailInput = {
  businessId: string;
  toEmail: string;
  subject: string;
  bodyText: string;
  /**
   * Conversation id this reply went out on (Gmail threadId / Graph
   * conversationId), when the send was threaded. Without it the row cannot
   * answer "have we already replied on this thread", which is what
   * threadsWeHaveRepliedOn asks: every outbound row in production carried
   * NULL until Aug 10 2026, so that signal could never fire.
   */
  threadId?: string;
  /** Surface the assistant sent from. */
  source:
    | "dashboard_chat"
    | "sms_assistant"
    | "voice_assistant"
    | "slack_assistant"
    | "telegram_assistant"
    | "teams_assistant"
    | "google_chat_assistant"
  | "google_chat_assistant"
    | "email_coworker"
    | "booking_reminder";
  /**
   * The mailbox address the mail went out from, as reported by the
   * owner-mailbox send result (`fromEmail`). Required so no surface can
   * silently fall back to a dash on the Emails page; null only when the
   * connection's metadata carries no address.
   */
  fromEmail: string | null;
  providerMessageId?: string | null;
  /** Optional cc recipients (already normalized to valid addresses). */
  ccEmails?: string[];
  /** Optional bcc recipients (already normalized to valid addresses). */
  bccEmails?: string[];
};

/**
 * Record an owner-mailbox email the assistant sent from chat/SMS/voice so it
 * shows on the dashboard Emails page. Best-effort by design, the email is
 * already out, so a logging failure only logs to console.
 */
export async function recordOutboundAssistantEmail(
  input: RecordOutboundAssistantEmailInput,
  client?: SupabaseClient
): Promise<void> {
  try {
    const db = client ?? (await createSupabaseServiceClient());
    const { error } = await db.from("email_log").insert({
      business_id: input.businessId,
      direction: "outbound",
      to_email: input.toEmail,
      from_email: input.fromEmail,
      subject: input.subject,
      body_preview: input.bodyText.slice(0, 500),
      body_full: input.bodyText,
      cc_email: recipientsToCsv(input.ccEmails),
      bcc_email: recipientsToCsv(input.bccEmails),
      source: input.source,
      run_id: null,
      flow_id: null,
      provider_message_id: input.providerMessageId ?? null,
      // The conversation this went out on, when the caller threaded it.
      // Without this an outbound row is invisible to any "have we already
      // replied here" question: threadsWeHaveRepliedOn matches on thread_id,
      // and every outbound row in production carried NULL until Aug 10 2026,
      // so the signal it feeds could never fire.
      thread_id: input.threadId?.trim() || null,
      is_read: true
    });
    if (error) console.error("recordOutboundAssistantEmail", error.message);
  } catch (err) {
    console.error("recordOutboundAssistantEmail", err instanceof Error ? err.message : err);
  }
}

export type RecordNotificationEmailInput = {
  businessId: string;
  toEmail: string;
  subject: string;
  bodyText: string;
  /** The Resend id, so a delivery receipt can find this row later. */
  providerMessageId: string | null;
  /** The verified sending address the alert went out from. */
  fromEmail: string | null;
};

/**
 * Record a platform alert email so its delivery receipt has somewhere to
 * land.
 *
 * Alerts were the only outbound mail with no row anywhere: the notifications
 * table records that we DECIDED to alert and that the send call returned, and
 * that is not the same claim as "the message arrived". For an owner whose SMS
 * does not deliver and whose WhatsApp is blocked, email is the last channel
 * standing, and it was the one we could say least about.
 *
 * Best-effort by design, matching recordOutboundAssistantEmail: the email is
 * already gone, so a logging failure must not fail the dispatch that sent it.
 */
export async function recordNotificationEmail(
  input: RecordNotificationEmailInput,
  client?: SupabaseClient
): Promise<void> {
  try {
    const db = client ?? (await createSupabaseServiceClient());
    const { error } = await db.from("email_log").insert({
      business_id: input.businessId,
      direction: "outbound",
      to_email: input.toEmail,
      from_email: input.fromEmail,
      subject: input.subject,
      body_preview: input.bodyText.slice(0, 500),
      body_full: input.bodyText,
      source: "notification",
      run_id: null,
      flow_id: null,
      provider_message_id: input.providerMessageId,
      // Never an inbox item: nobody triages the platform's own mail.
      is_read: true,
      // The send returned, which is all `sent` has ever meant. A receipt
      // upgrades it to delivered, or replaces it with the bounce.
      delivery_status: input.providerMessageId ? "sent" : null
    });
    if (error) console.error("recordNotificationEmail", error.message);
  } catch (err) {
    console.error("recordNotificationEmail", err instanceof Error ? err.message : err);
  }
}

export type RecordBillingOwnerEmailInput = {
  businessId: string;
  toEmail: string;
  /** payment-declined, cancel-confirmation, or refund-issued. */
  template: string;
  subject: string;
  bodyText: string;
  providerMessageId: string | null;
  status: "sent" | "failed";
  errorMessage?: string | null;
};

/**
 * Record an owner billing email sent through Resend (payment declined,
 * cancel confirmation, refund issued).
 *
 * source stays `notification`: platform mail to the owner, excluded from
 * the customer Emails page. `email_log.source` has no `billing` value, and
 * widening that check would also require a residency box schema regen.
 * The template rides in `labels` as ["billing", template].
 *
 * Best-effort, matching recordNotificationEmail. The message is already
 * out (or the send already failed), so a logging failure must not change
 * the billing outcome.
 */
export async function recordBillingOwnerEmail(
  input: RecordBillingOwnerEmailInput,
  client?: SupabaseClient
): Promise<void> {
  try {
    const db = client ?? (await createSupabaseServiceClient());
    const failed = input.status === "failed";
    const fromEmail = process.env.MAILER_EMAIL?.trim() || null;
    const { error } = await db.from("email_log").insert({
      business_id: input.businessId,
      direction: "outbound",
      to_email: input.toEmail,
      from_email: fromEmail,
      subject: input.subject,
      body_preview: input.bodyText.slice(0, 500),
      body_full: input.bodyText,
      source: "notification",
      run_id: null,
      flow_id: null,
      provider_message_id: input.providerMessageId ?? null,
      labels: ["billing", input.template],
      is_read: true,
      delivery_status: failed ? "failed" : input.providerMessageId ? "sent" : null,
      ...(failed
        ? {
            delivery_error_message: input.errorMessage ?? null,
            delivery_error_code: "send_failed",
            delivery_updated_at: new Date().toISOString()
          }
        : {})
    });
    if (error) console.error("recordBillingOwnerEmail", error.message);
  } catch (err) {
    console.error("recordBillingOwnerEmail", err instanceof Error ? err.message : err);
  }
}

export type OrganizeTenantEmailInput = {
  businessId: string;
  emailLogId?: string | null;
  providerMessageId?: string | null;
  markRead?: boolean;
  markUnread?: boolean;
  archive?: boolean;
  unarchive?: boolean;
  addLabels?: string[];
  removeLabels?: string[];
  /** null or "" clears folder back to Inbox. */
  moveToFolder?: string | null;
};

/**
 * Apply in-app organization to one email_log row (AI mailbox). Returns true
 * when a row was updated.
 */
export async function organizeTenantEmailLog(
  input: OrganizeTenantEmailInput,
  client?: SupabaseClient
): Promise<boolean> {
  if (!input.emailLogId && !input.providerMessageId) return false;
  const db = client ?? (await createSupabaseServiceClient());
  let q = db
    .from("email_log")
    .select("id, is_read, archived_at, folder, labels")
    .eq("business_id", input.businessId)
    .is("deleted_at", null);
  if (input.emailLogId) q = q.eq("id", input.emailLogId);
  else q = q.eq("provider_message_id", input.providerMessageId!);
  const { data, error } = await q.maybeSingle();
  if (error) throw new Error(`organizeTenantEmailLog: ${error.message}`);
  if (!data) return false;
  const row = data as {
    id: string;
    is_read: boolean | null;
    archived_at: string | null;
    folder: string | null;
    labels: string[] | null;
  };

  const patch: Record<string, unknown> = {};
  if (input.markRead) patch.is_read = true;
  if (input.markUnread) patch.is_read = false;
  if (input.archive) {
    patch.archived_at = new Date().toISOString();
  }
  if (input.unarchive) {
    patch.archived_at = null;
  }
  if (input.moveToFolder !== undefined) {
    const folder = (input.moveToFolder ?? "").trim();
    patch.folder = folder.length > 0 ? folder.slice(0, 120) : null;
  }
  const labels = (Array.isArray(row.labels) ? row.labels : []).filter(
    (l): l is string => typeof l === "string" && l.length > 0
  );
  let labelsChanged = false;
  for (const add of input.addLabels ?? []) {
    const t = add.trim().slice(0, 120);
    if (!t) continue;
    if (!labels.some((l) => l.toLowerCase() === t.toLowerCase())) {
      labels.push(t);
      labelsChanged = true;
    }
  }
  for (const rem of input.removeLabels ?? []) {
    const t = rem.trim().toLowerCase();
    if (!t) continue;
    const next = labels.filter((l) => l.toLowerCase() !== t);
    if (next.length !== labels.length) {
      labels.length = 0;
      labels.push(...next);
      labelsChanged = true;
    }
  }
  if (labelsChanged) patch.labels = labels.slice(0, 50);
  if (Object.keys(patch).length === 0) return true;

  const { error: updErr } = await db
    .from("email_log")
    .update(patch)
    .eq("business_id", input.businessId)
    .eq("id", row.id);
  if (updErr) throw new Error(`organizeTenantEmailLog update: ${updErr.message}`);
  return true;
}

/** Valid range for {@link setEmailLogImportance}, mirroring the DB check. */
export const EMAIL_IMPORTANCE_MIN = 1;
export const EMAIL_IMPORTANCE_MAX = 10;

/**
 * Coerce a model-produced importance score to a storable 1-10 integer, or null.
 *
 * Deliberately lenient about SHAPE and strict about RANGE. The value arrives as
 * a rendered template string ("6", " 6 ", "6/10", ""), because it comes from a
 * language model asked for a number, and asking is not the same as receiving.
 * A leading integer is taken; anything with no leading integer is null, which
 * reads as "never scored" rather than a wrong score.
 *
 * Out-of-range values are CLAMPED, not rejected. A model that answers 0 or 11
 * has still expressed "least" or "most", and the DB check constraint would
 * otherwise turn that into a failed step over a display field.
 */
export function coerceEmailImportance(raw: unknown): number | null {
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;
  const match = /^-?\d+/.exec(text);
  if (!match) return null;
  const n = Number.parseInt(match[0], 10);
  if (!Number.isFinite(n)) return null;
  return Math.min(EMAIL_IMPORTANCE_MAX, Math.max(EMAIL_IMPORTANCE_MIN, n));
}

/**
 * Write the display-only importance score onto one email_log row, found by row
 * id or provider message id. Returns true when a row was updated.
 *
 * Separate from organizeTenantEmailLog because importance is an APP-SIDE
 * annotation with no provider counterpart: a connected Gmail or Outlook message
 * gets its labels at the provider and its score here, so this has to run on
 * every path, not just the AI-mailbox one.
 */
export async function setEmailLogImportance(
  businessId: string,
  target: { emailLogId?: string | null; providerMessageId?: string | null },
  importance: number | null,
  client?: SupabaseClient
): Promise<boolean> {
  const emailLogId = target.emailLogId?.trim() || null;
  const providerMessageId = target.providerMessageId?.trim() || null;
  if (!emailLogId && !providerMessageId) return false;
  const db = client ?? (await createSupabaseServiceClient());
  let q = db
    .from("email_log")
    .update({ importance })
    .eq("business_id", businessId)
    .is("deleted_at", null);
  q = emailLogId ? q.eq("id", emailLogId) : q.eq("provider_message_id", providerMessageId!);
  // .select() so a write matching ZERO rows is visible: the client reports no
  // error for an update that matched nothing, and a silent miss here would
  // read as "scored" while the Emails page shows a blank forever.
  const { data, error } = await q.select("id");
  if (error) throw new Error(`setEmailLogImportance: ${error.message}`);
  return (data ?? []).length > 0;
}

/**
 * The identity needed to answer INSIDE an existing conversation, or null when
 * this row cannot be replied into.
 *
 * Shaped to drop straight into `sendFromMailboxConnection`'s `thread`
 * argument. Null (rather than a partial object) when the row predates the
 * reply feature, came from a provider that exposes no conversation id, or
 * does not exist: the caller then sends unthreaded, which still delivers the
 * mail instead of failing the step over a missing header.
 *
 * `thread_id` is the load-bearing one. Gmail files by it, and without it a
 * `References` header alone will not put the reply in the right conversation,
 * so a row holding only a message_ref is treated as unthreadable.
 */
export async function getEmailLogThreadIdentity(
  businessId: string,
  emailLogId: string,
  client?: SupabaseClient
): Promise<{
  threadId: string;
  inReplyToMessageRef?: string;
  providerMessageId?: string;
  /**
   * Everyone else who was on the original, so a reply reaches them too, kept
   * in the SLOT they arrived in. An introduction names the PROSPECT here while
   * the introducer sits in From, and answering only From reaches the person
   * doing the favor.
   *
   * Split rather than flattened because a reply should read like the thread it
   * is on: someone the sender put on To is a participant, and demoting them to
   * Cc says they are a bystander. Live, Aug 8 2026, the referral put the
   * prospect on To with no Cc at all, and the reply invented one.
   */
  replyToRecipients: string[];
  replyCcRecipients: string[];
} | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("email_log")
    .select("id, thread_id, message_ref, provider_message_id, to_email, cc_email")
    .eq("business_id", businessId)
    .eq("id", emailLogId)
    .maybeSingle();
  if (error) {
    console.error("getEmailLogThreadIdentity", error.message);
    return null;
  }
  const row = data as {
    thread_id?: string | null;
    message_ref?: string | null;
    provider_message_id?: string | null;
    to_email?: string | null;
    cc_email?: string | null;
  } | null;
  const threadId = row?.thread_id?.trim();
  if (!threadId) return null;
  const messageRef = row?.message_ref?.trim();
  const providerMessageId = row?.provider_message_id?.trim();
  // Split the raw headers into addresses. Display names are dropped: the
  // send path wants bare addresses, and "Name <a@b.c>" would fail its
  // validation.
  const addresses = (header: string | null | undefined): string[] => [
    ...new Set(
      (header ?? "")
        .split(",")
        .map((raw) => {
          const m = /<([^<>]+)>/.exec(raw);
          return (m ? m[1] : raw).trim().toLowerCase();
        })
        .filter((a) => a.includes("@"))
    )
  ];
  const replyToRecipients = addresses(row?.to_email);
  const ccSet = new Set(replyToRecipients);
  return {
    threadId,
    ...(messageRef ? { inReplyToMessageRef: messageRef } : {}),
    ...(providerMessageId ? { providerMessageId } : {}),
    replyToRecipients,
    // Never repeat an address across both slots: some clients show the
    // duplicate, and it reads as sloppy on a reply going to a prospect.
    replyCcRecipients: addresses(row?.cc_email).filter((a) => !ccSet.has(a))
  };
}
