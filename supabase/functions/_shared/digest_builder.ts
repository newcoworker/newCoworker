/**
 * Pure digest-model builder for the notifications-digest Edge function.
 *
 * Why this exists: the original digest counted only `coworker_logs`, a table
 * that nothing but voice captures writes to, so every digest skipped with
 * "no_activity" while the business had chats, texts, and AiFlow runs. The
 * IO shell (../notifications-digest/index.ts) now aggregates the REAL
 * activity tables and hands plain rows to these helpers, which decide
 * whether anything happened and shape the email.
 *
 * Kept dependency-free (no supabase-js, no Deno APIs) so the module is unit
 * tested from vitest under the shared 100% coverage gate.
 */

export type DigestWindow = "daily" | "weekly";

export type DigestCallRow = {
  caller_e164: string | null;
  status: string;
  started_at: string;
};

export type DigestAiFlowRun = {
  flowName: string;
  status: string;
  created_at: string;
  /** ai_flow_runs.context, { vars: {...}, routing: {...}, ... } */
  context: Record<string, unknown>;
};

export type DigestCustomerRow = {
  display_name: string | null;
  customer_e164: string;
};

/** One customer texting conversation rolled up for the window. */
export type DigestSmsThread = {
  /** Customer-side phone (E.164) or short code. */
  counterpart: string;
  inbound: number;
  outbound: number;
  /** Most recent message timestamp in the thread (ISO). */
  lastAt: string;
};

export type DigestOutreachOptOut = {
  email: string;
  name: string;
  at: string;
  detail?: string;
};

/**
 * A contact who opted out (STOP) during the window, read from the contacts
 * do_not_contact flag itself. Distinct from {@link DigestOutreachOptOut}:
 * that is a prospect unsubscribing from outreach email, this is a customer
 * texting STOP to the business number. The flag is the source of truth: a
 * dashboard notice is only a delivery receipt, so an opt-out whose owner
 * has dashboard alerts or the system category off, or whose notice predates
 * #2319 (no stored contact name), still lists here, with the name from the
 * contact record.
 */
export type DigestContactOptOut = {
  /** Display name, falling back to the phone when the row carries none. */
  name: string;
  phone: string;
  at: string;
  /** The opt-out keyword as texted, defaulting to "STOP". */
  quote?: string;
  /**
   * Merged-contact alias numbers, when any. Matching only, never displayed:
   * attachStoppedFlows matches a run whose context holds any of these, and
   * the renderer prints opt.phone only.
   */
  aliases?: string[];
  /** Follow-up flows the opt-out stopped, when any. */
  stoppedFlows?: string[];
  /**
   * Set when the stopped-flows load hit its safety ceiling, so the list
   * may be partial; the renderer appends an "(incomplete list)" note to
   * the Stopped line.
   */
  stoppedFlowsIncomplete?: boolean;
};

export type DigestActivity = {
  /** Dashboard chat turns (dashboard_chat_jobs rows in window). */
  chatTurns: number;
  /** Inbound customer texts (sms_inbound_jobs rows in window). */
  smsInbound: number;
  /** Outbound texts (sum of daily_usage.sms_sent over the window dates). */
  smsOutbound: number;
/**
 * Outbound texts to CUSTOMERS only: AI replies plus sms_outbound_log rows
 * whose source is customer-directed (excludes {@link OWNER_DIRECTED_SMS_SOURCES},
 * which page the owner or the roster, not a customer). Feeds the
 * digest_customer_facing_only send gate; optional so callers that never
 * gate on it (the dashboard backfill script) need not compute it.
 */
  smsOutboundCustomer?: number;
  /**
   * Per-customer texting conversations in the window, so the dashboard can
   * deep-link each text event straight into its thread instead of the
   * messages index. Empty when no counterpart could be parsed (the event
   * builder then falls back to a single index roll-up).
   */
  smsThreads: DigestSmsThread[];
  calls: DigestCallRow[];
  aiFlowRuns: DigestAiFlowRun[];
  newCustomers: DigestCustomerRow[];
  /** coworker_logs rows with status=urgent_alert in window. */
  urgentAlerts: number;
  /** notifications rows with status=sent in window. */
  notificationsDelivered: number;
  /**
   * Prospects who unsubscribed during the window. Optional so a caller that
   * does not query the ledger still typechecks. Counted as customer-facing:
   * a quiet day with an opt-out still sends the summary.
   */
  outreachOptOuts?: DigestOutreachOptOut[];
  /**
   * Contacts who opted out (STOP) during the window. Optional so a caller
   * that does not query the notices still typechecks. Counted as
   * customer-facing: a quiet day with an opt-out still sends the summary,
   * whatever the opt_out_sms_alerts toggle is set to.
   */
  contactOptOuts?: DigestContactOptOut[];
};

/**
 * sms_outbound_log sources that page the owner or the roster. They are not
 * customer traffic, so the customer-facing digest gate leaves them out.
 * Missed-call auto-texts and in-call follow-ups stay in: those go to the
 * caller.
 */
export const OWNER_DIRECTED_SMS_SOURCES = [
  "owner_notify",
  "owner_alert",
  "agent_offer",
  "voice_owner_summary",
  "voice_transfer_alert",
  "voice_missed_live"
] as const;

/** PostgREST `.not(column, "in", ...)` value for {@link OWNER_DIRECTED_SMS_SOURCES}. */
export function ownerDirectedSmsSourceNotIn(): string {
  return `(${OWNER_DIRECTED_SMS_SOURCES.map((source) => `"${source}"`).join(",")})`;
}

/** A single text message reduced to what the thread grouping needs. */
export type DigestSmsMessage = {
  counterpart: string;
  direction: "inbound" | "outbound";
  /** ISO timestamp. */
  at: string;
};

/**
 * A renderable customer phone: full E.164 (`+1…`) or a bare 3–8 digit short
 * code (lead sources like ReferralExchange text from short codes). Mirrors
 * `isRenderableSender` in src/lib/db/sms-history.ts; duplicated because the
 * Edge runtime cannot import from src/.
 */
export function isRenderableSmsSender(value: string): boolean {
  return value.startsWith("+") || /^\d{3,8}$/.test(value);
}

/**
 * Pluck the customer-side phone from a Telnyx inbound webhook envelope
 * (`{ data: { payload: { from } } }`). Returns null for unrecognized shapes.
 * Mirrors `customerE164FromPayload` in src/lib/db/sms-history.ts.
 */
export function smsCounterpartFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const data = (payload as { data?: { payload?: Record<string, unknown> } }).data;
  const inner = data?.payload;
  if (!inner) return null;
  const from = inner["from"] as { phone_number?: string } | string | undefined;
  if (typeof from === "string" && isRenderableSmsSender(from)) return from;
  if (
    from &&
    typeof from === "object" &&
    typeof from.phone_number === "string" &&
    isRenderableSmsSender(from.phone_number)
  ) {
    return from.phone_number;
  }
  return null;
}

/**
 * Group individual text messages into per-counterpart threads, most-recent
 * activity first. Pure so it can be unit-tested without the Edge runtime.
 */
export function groupSmsThreads(messages: DigestSmsMessage[]): DigestSmsThread[] {
  const byCounterpart = new Map<string, DigestSmsThread>();
  for (const m of messages) {
    const existing = byCounterpart.get(m.counterpart);
    if (existing) {
      if (m.direction === "inbound") existing.inbound += 1;
      else existing.outbound += 1;
      if (m.at > existing.lastAt) existing.lastAt = m.at;
    } else {
      byCounterpart.set(m.counterpart, {
        counterpart: m.counterpart,
        inbound: m.direction === "inbound" ? 1 : 0,
        outbound: m.direction === "outbound" ? 1 : 0,
        lastAt: m.at
      });
    }
  }
  return Array.from(byCounterpart.values()).sort((a, b) =>
    a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0
  );
}

export const AI_FLOW_RECAP_MAX_RUNS = 10;
const ACTIONS_TAKEN_MAX_CHARS = 220;

/**
 * One-line routing summary from a run's context.routing, who was offered
 * the lead and who (if anyone) claimed it. Mirrors
 * src/lib/ai-flows/run-stats.ts (the owner runs page), ported here because
 * the Edge runtime cannot import from src/.
 */
export function routingSummary(context: Record<string, unknown>): string | null {
  const routing = context.routing as Record<string, unknown> | undefined;
  if (!routing || typeof routing !== "object") return null;
  const tried = Array.isArray(routing.tried) ? routing.tried.length : 0;
  const hasCurrentOffer = typeof routing.offered === "string" && routing.offered !== "";
  const claimedName = typeof routing.claimed_name === "string" ? routing.claimed_name : "";
  const claimedBy = typeof routing.claimed_by === "string" ? routing.claimed_by : "";
  const claimed = claimedName || claimedBy;
  const offers = tried + (hasCurrentOffer || claimed ? 1 : 0);
  if (offers === 0) return null;
  const offersPart = `offered to ${offers} agent${offers === 1 ? "" : "s"}`;
  if (claimed) return `${offersPart} · claimed by ${claimed}`;
  if (hasCurrentOffer) return `${offersPart} · awaiting reply`;
  return `${offersPart} · no claim (owner fallback)`;
}

/** Well-known extracted-lead var names, in display order. */
const LEAD_VAR_KEYS = [
  ["lead_name", "name"],
  ["lead_phone", "phone"],
  ["lead_email", "email"]
] as const;

function extractLeadSummary(vars: Record<string, unknown>): string | null {
  const parts: string[] = [];
  for (const aliases of LEAD_VAR_KEYS) {
    for (const key of aliases) {
      const value = vars[key];
      if (typeof value === "string" && value.trim()) {
        parts.push(value.trim());
        break;
      }
    }
  }
  return parts.length > 0 ? `lead: ${parts.join(", ")}` : null;
}

/**
 * One recap line per AiFlow run: name, status, routing ("offered to 3
 * agents · claimed by …"), extracted lead fields, and the run's
 * actions_taken log (capped so one chatty run can't flood the email).
 */
export function buildAiFlowRecapLine(run: DigestAiFlowRun): string {
  const vars = (run.context.vars ?? {}) as Record<string, unknown>;
  const segments: string[] = [`${run.flowName}, ${run.status}`];

  const routing = routingSummary(run.context);
  if (routing) segments.push(routing);

  const lead = extractLeadSummary(vars);
  if (lead) segments.push(lead);

  const actions = vars.actions_taken;
  if (typeof actions === "string" && actions.trim()) {
    const trimmed = actions.trim();
    segments.push(
      trimmed.length > ACTIONS_TAKEN_MAX_CHARS
        ? `${trimmed.slice(0, ACTIONS_TAKEN_MAX_CHARS - 1)}…`
        : trimmed
    );
  }

  return segments.join(" · ");
}

/**
 * The ids of a business's flows that opted OUT of the digest
 * (`definition.options.hideFromDigest`), so the caller can exclude their runs
 * from the query rather than filtering afterwards.
 *
 * Filtering at the QUERY is the point. The runs read is capped (25 rows), so a
 * chatty flow does not merely add noise, it evicts the runs the owner actually
 * wants: HQ's Gmail triage ran 17 times on Aug 17 2026 and would have pushed
 * every other flow off the end of a post-filtered list.
 *
 * Reads the stored JSON defensively rather than through the parsed type. A
 * definition in the table can predate any given schema version, and this is a
 * display concern: an unreadable shape means "not hidden", never a throw that
 * costs the business its whole digest.
 */
export function hiddenDigestFlowIds(
  rows: Array<{ id?: unknown; definition?: unknown }>
): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (typeof row?.id !== "string" || !row.id) continue;
    const def = row.definition;
    if (!def || typeof def !== "object" || Array.isArray(def)) continue;
    const options = (def as { options?: unknown }).options;
    if (!options || typeof options !== "object" || Array.isArray(options)) continue;
    if ((options as { hideFromDigest?: unknown }).hideFromDigest === true) out.push(row.id);
  }
  return out;
}

export function totalDigestEvents(a: DigestActivity): number {
  return (
    a.chatTurns +
    a.smsInbound +
    a.smsOutbound +
    a.calls.length +
    a.aiFlowRuns.length +
    a.newCustomers.length +
    (a.outreachOptOuts?.length ?? 0) +
    (a.contactOptOuts?.length ?? 0)
  );
}

export function hasDigestActivity(a: DigestActivity): boolean {
  return totalDigestEvents(a) > 0;
}

/**
 * The digest_customer_facing_only send gate: did anything happen that a
 * customer drove (or that demands the owner's attention)? Counts inbound
 * texts, customer-directed outbound texts, calls, new customers, and urgent
 * alerts. Deliberately ignores dashboard chat turns (the owner's own usage),
 * AiFlow runs (background housekeeping like scheduled inbox triage), owner-
 * directed sends, and delivered-notification counts, all of which the owner
 * either caused or was already told about in real time. When the gate
 * passes, the email body still renders every section, including those.
 */
export function hasCustomerFacingDigestActivity(a: DigestActivity): boolean {
  return (
    a.smsInbound > 0 ||
    (a.smsOutboundCustomer ?? 0) > 0 ||
    a.calls.length > 0 ||
    a.newCustomers.length > 0 ||
    a.urgentAlerts > 0 ||
    (a.outreachOptOuts?.length ?? 0) > 0 ||
    (a.contactOptOuts?.length ?? 0) > 0
  );
}

export type DigestSection = { heading: string; lines: string[] };

/**
 * One clickable event for the dashboard notifications list. `href` is always
 * a dashboard-relative path (never absolute) so the client can render it as
 * an internal link without an allowlist.
 */
export type DigestEventLink = { label: string; href: string; at?: string };

/** Cap stored on the notifications row so one busy week can't bloat payload JSON. */
export const DIGEST_EVENT_LINKS_MAX = 30;

/**
 * Per-event deep links recorded on the digest's notifications row, so the
 * dashboard can expand a "Daily summary (5 events)" notification into the
 * actual events it counted, each linking to the relevant page.
 */
export function buildDigestEventLinks(activity: DigestActivity): DigestEventLink[] {
  // Non-text detail (calls, AiFlows, new customers) plus per-conversation text
  // deep links. These fill whatever budget is left after the guaranteed
  // summary events below.
  const detail: DigestEventLink[] = [];
  for (const c of activity.calls) {
    detail.push({
      label: `Call: ${c.caller_e164 ?? "unknown caller"} (${c.status})`,
      href: "/dashboard/calls",
      at: c.started_at
    });
  }
  for (const r of activity.aiFlowRuns) {
    detail.push({
      label: `AiFlow: ${r.flowName} (${r.status})`,
      href: "/dashboard/aiflows",
      at: r.created_at
    });
  }
  for (const opt of activity.outreachOptOuts ?? []) {
    const who = opt.name ? `${opt.email} (${opt.name})` : opt.email;
    const why = opt.detail ? `: ${opt.detail}` : "";
    detail.push({
      label: `Prospect opted out: ${who}${why}`,
      href: "/dashboard/marketing",
      ...(opt.at ? { at: opt.at } : {})
    });
  }
  for (const opt of activity.contactOptOuts ?? []) {
    const who = opt.name && opt.name !== opt.phone ? `${opt.name} (${opt.phone})` : opt.phone;
    detail.push({
      label: `Contact opted out: ${who}`,
      href: `/dashboard/customers/${encodeURIComponent(opt.phone)}`,
      ...(opt.at ? { at: opt.at } : {})
    });
  }
  for (const cust of activity.newCustomers) {
    const who = cust.display_name
      ? `${cust.display_name} (${cust.customer_e164})`
      : cust.customer_e164;
    detail.push({
      label: `New customer: ${who}`,
      href: `/dashboard/customers/${encodeURIComponent(cust.customer_e164)}`
    });
  }
  // One clickable event per conversation, deep-linked to that thread so the
  // owner sees the actual texts (the "log") instead of the messages index.
  const threadLinks: DigestEventLink[] = activity.smsThreads.map((t) => ({
    label: `Texts with ${t.counterpart}: ${t.inbound} received, ${t.outbound} sent`,
    href: `/dashboard/messages/${encodeURIComponent(t.counterpart)}`,
    at: t.lastAt
  }));

  // Chat is always shown when present (reserved from the cap below).
  const chat: DigestEventLink[] = [];
  if (activity.chatTurns > 0) {
    chat.push({
      label: `Dashboard chat: ${activity.chatTurns} turn${activity.chatTurns === 1 ? "" : "s"}`,
      href: "/dashboard/chat"
    });
  }

  const hasTexts = activity.smsInbound > 0 || activity.smsOutbound > 0;
  const parsedInbound = activity.smsThreads.reduce((s, t) => s + t.inbound, 0);
  const parsedOutbound = activity.smsThreads.reduce((s, t) => s + t.outbound, 0);
  // True when some texts have no per-thread link (unparseable counterpart) and
  // would otherwise be invisible in the events list.
  const hasUnlinkedTexts =
    activity.smsInbound > parsedInbound || activity.smsOutbound > parsedOutbound;

  // Common case: every text maps to a thread AND everything fits under the cap,
  // emit the per-conversation deep links with no redundant index roll-up.
  if (
    hasTexts &&
    !hasUnlinkedTexts &&
    detail.length + threadLinks.length + chat.length <= DIGEST_EVENT_LINKS_MAX
  ) {
    return [...detail, ...threadLinks, ...chat];
  }

  if (!hasTexts) {
    // No texts: reserve chat from the cap, fill the rest with non-text detail.
    const budget = Math.max(0, DIGEST_EVENT_LINKS_MAX - chat.length);
    return [...detail.slice(0, budget), ...chat];
  }

  // Texts exist but can't all be shown individually (unparseable counterpart,
  // or more per-thread links than the cap allows). Guarantee an index roll-up
  // that covers EVERY text, reserve it and chat from the cap, then fill the
  // remaining budget with non-text + per-thread detail.
  const rollup: DigestEventLink = {
    label: `Texts: ${activity.smsInbound} received, ${activity.smsOutbound} sent`,
    href: "/dashboard/messages"
  };
  const budget = Math.max(0, DIGEST_EVENT_LINKS_MAX - chat.length - 1);
  const shownDetail = [...detail, ...threadLinks].slice(0, budget);
  return [...shownDetail, rollup, ...chat];
}

export type DigestEmailModel = {
  subject: string;
  intro: string;
  sections: DigestSection[];
  /** Short roll-up recorded on the notifications row. */
  activitySummary: string;
};

/** Ledger rows from the digest query, dropping anything without an email. */
export function outreachOptOutsFromRows(rows: unknown): DigestOutreachOptOut[] {
  if (!Array.isArray(rows)) return [];
  const out: DigestOutreachOptOut[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as {
      email?: unknown;
      business_name?: unknown;
      updated_at?: unknown;
      status_detail?: unknown;
    };
    const email = typeof record.email === "string" ? record.email.trim() : "";
    if (!email) continue;
    const name = typeof record.business_name === "string" ? record.business_name.trim() : "";
    const at = typeof record.updated_at === "string" ? record.updated_at : "";
    const detail = typeof record.status_detail === "string" ? record.status_detail.trim() : "";
    out.push({ email, name, at, ...(detail ? { detail } : {}) });
  }
  return out;
}

/**
 * contacts rows flagged do_not_contact, dropping anything without a phone.
 * One entry per phone: a second STOP re-flags the same contact row, so the
 * query returns one row per contact; dedupe here anyway so a repeated row
 * can never double-count. The name comes from the contact record, falling
 * back to the phone; the quote is the stored opt-out excerpt, defaulting to
 * "STOP". The flag carries no stopped-flows list; attachStoppedFlows adds
 * one from the canceled runs.
 */
export function contactOptOutsFromRows(rows: unknown): DigestContactOptOut[] {
  if (!Array.isArray(rows)) return [];
  const out: DigestContactOptOut[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as {
      customer_e164?: unknown;
      alias_e164s?: unknown;
      display_name?: unknown;
      do_not_contact_at?: unknown;
      do_not_contact_quote?: unknown;
    };
    const phone =
      typeof record.customer_e164 === "string" ? record.customer_e164.trim() : "";
    if (!phone) continue;
    if (seen.has(phone)) continue;
    seen.add(phone);
    const name =
      typeof record.display_name === "string" && record.display_name.trim()
        ? record.display_name.trim()
        : phone;
    const at = typeof record.do_not_contact_at === "string" ? record.do_not_contact_at : "";
    const quote =
      typeof record.do_not_contact_quote === "string" &&
      record.do_not_contact_quote.trim()
        ? record.do_not_contact_quote.trim()
        : "STOP";
    // Aliases ride along for matching only: a merged contact whose run
    // context holds the alias still gets its Stopped list. Trimmed, blank
    // entries dropped, deduped; a row with no real alias keeps its exact
    // shape, with no aliases key.
    const aliases: string[] = [];
    if (Array.isArray(record.alias_e164s)) {
      for (const alias of record.alias_e164s) {
        if (typeof alias !== "string") continue;
        const trimmed = alias.trim();
        if (!trimmed || aliases.includes(trimmed)) continue;
        aliases.push(trimmed);
      }
    }
    out.push(aliases.length > 0 ? { name, phone, at, quote, aliases } : { name, phone, at, quote });
  }
  return out;
}

export function windowLabel(window: DigestWindow): { title: string; span: string } {
  return window === "weekly"
    ? { title: "Weekly summary", span: "the last 7 days" }
    : { title: "Daily summary", span: "the last 24 hours" };
}

/**
 * Where a canceled run's context carries the contact phone: the trigger
 * sender, the lead phone var, the number a reply is awaited from, and the
 * number a call is awaited to. ai_flow_runs has no direct contact key (the
 * columns are flow_id, business_id, status, context and run bookkeeping),
 * so the normalized E.164 is the join key.
 */
const STOPPED_RUN_PHONE_PATHS: Array<readonly [string, string]> = [
  ["trigger", "from"],
  ["vars", "lead_phone"],
  ["waiting_reply", "from"],
  ["waiting_call", "to"]
];

function stoppedRunPhones(context: unknown): string[] {
  if (!context || typeof context !== "object") return [];
  const record = context as Record<string, unknown>;
  const out: string[] = [];
  for (const [section, field] of STOPPED_RUN_PHONE_PATHS) {
    const part = record[section];
    if (!part || typeof part !== "object") continue;
    const value = (part as Record<string, unknown>)[field];
    if (typeof value === "string" && value.trim()) out.push(value.trim());
  }
  return out;
}

function stoppedRunFlowName(run: { ai_flows?: unknown }): string {
  const flow = Array.isArray(run.ai_flows) ? run.ai_flows[0] : run.ai_flows;
  if (!flow || typeof flow !== "object") return "AiFlow";
  const name = (flow as { name?: unknown }).name;
  return typeof name === "string" && name.trim() ? name.trim() : "AiFlow";
}

/**
 * Paging for the stopped-flows load. The Deno shell
 * (../notifications-digest/index.ts) calls this; it lives here against a
 * structural client type so the unit suite can drive it with an in-memory
 * PostgREST stand-in, because the Deno file cannot be imported in vitest.
 *
 * The old read ordered by created_at desc with .limit(100), so a long
 * nurture run created before the window and canceled inside it sorted last
 * and dropped first. This orders by the cancel time desc with the id
 * tie-break, so paging never skips or repeats a row at a page boundary,
 * and pages until exhausted. The ceiling is a safety valve, never silent:
 * hitting it returns incomplete: true, and the caller logs it and shows
 * it on the Stopped lines.
 */
export const STOPPED_RUNS_PAGE_SIZE = 100;
export const STOPPED_RUNS_CEILING = 1000;

/**
 * The supabase-js chain loadStoppedRuns needs, structurally typed so this
 * module stays dependency-free (no supabase-js import) and unit testable.
 * Two stages, matching the real client: .from() returns a table builder
 * with only .select(), and .select() returns the filter builder carrying
 * the eq/gte/order/range chain.
 */
export type StoppedRunsTable = {
  select: (columns: string) => StoppedRunsQuery;
};

export type StoppedRunsQuery = {
  eq: (column: string, value: string) => StoppedRunsQuery;
  gte: (column: string, value: string) => StoppedRunsQuery;
  order: (column: string, options: { ascending: boolean }) => StoppedRunsQuery;
  range: (from: number, to: number) => PromiseLike<{
    data: unknown;
    error: { message: string } | null;
  }>;
};

export type StoppedRunsClient = {
  from: (table: string) => StoppedRunsTable;
};

export async function loadStoppedRuns(
  client: StoppedRunsClient,
  businessId: string,
  sinceIso: string,
  opts?: { pageSize?: number; ceiling?: number }
): Promise<{ runs: unknown[]; incomplete: boolean }> {
  const pageSize = opts?.pageSize ?? STOPPED_RUNS_PAGE_SIZE;
  const ceiling = opts?.ceiling ?? STOPPED_RUNS_CEILING;
  const fetchPage = (offset: number) =>
    client
      .from("ai_flow_runs")
      .select("id, context, created_at, ai_flows(name)")
      .eq("business_id", businessId)
      .eq("status", "canceled")
      .eq("context->canceled->>by", "do_not_contact")
      .gte("context->canceled->>at", sinceIso)
      .order("context->canceled->>at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + pageSize - 1);
  const runs: unknown[] = [];
  let incomplete = false;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await fetchPage(offset);
    if (error) throw new Error(error.message);
    const batch = Array.isArray(data) ? data : [];
    runs.push(...batch);
    if (batch.length < pageSize) break;
    if (runs.length >= ceiling) {
      // Full page at the ceiling: peek once to learn whether more rows
      // exist, so ending exactly at the ceiling is not misreported.
      const next = await fetchPage(offset + pageSize);
      if (next.error) throw new Error(next.error.message);
      if (Array.isArray(next.data) && next.data.length > 0) incomplete = true;
      break;
    }
  }
  if (runs.length > ceiling) {
    // More rows were loaded than the ceiling allows: those extra rows are
    // themselves proof the list is partial, even when the peek came back
    // empty or the last page was short and broke the loop before any
    // ceiling check. Truncating without this note would silently drop
    // runs (Bugbot thread on the r4 head).
    runs.length = ceiling;
    incomplete = true;
  }
  return { runs, incomplete };
}

/**
 * Attach the stopped-flow names to parsed contact opt-outs, from the
 * ai_flow_runs rows canceled by do_not_contact. Runs arrive newest first
 * and the names keep that order, deduped, so the same flow stopped twice
 * lists once. A run with no flow name lists as "AiFlow", the same fallback
 * the AiFlow recap uses. Contacts with no matching run are returned
 * unchanged, with no stoppedFlows key, so the renderer shows no Stopped
 * line for them. A run matches a contact through its primary number or
 * any of its aliases (see DigestContactOptOut.aliases); the alias set is
 * per contact, so one contact's alias can never attach a run to another.
 * When opts.incomplete is set (the load hit its safety ceiling), every
 * opt-out that gains a Stopped list also gains stoppedFlowsIncomplete, so
 * the renderer can say the list may be partial.
 */
export function attachStoppedFlows(
  optOuts: DigestContactOptOut[],
  runs: unknown,
  opts?: { incomplete?: boolean }
): DigestContactOptOut[] {
  if (!Array.isArray(runs) || runs.length === 0) return optOuts;
  const byPhone = new Map<string, string[]>();
  // First run index per flow name, so a contact matched through several
  // keys (primary plus aliases) still lists flows newest first.
  const firstSeen = new Map<string, number>();
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (!run || typeof run !== "object") continue;
    const record = run as { context?: unknown; ai_flows?: unknown };
    const name = stoppedRunFlowName(record);
    if (!firstSeen.has(name)) firstSeen.set(name, i);
    for (const phone of stoppedRunPhones(record.context)) {
      const list = byPhone.get(phone) ?? [];
      if (!list.includes(name)) list.push(name);
      byPhone.set(phone, list);
    }
  }
  return optOuts.map((opt) => {
    // A run attaches when any of its four context phones equals the
    // contact's primary or one of its aliases. The key set is per contact,
    // so contact A's alias can never attach a run to contact B. Blank
    // alias entries match nothing (stoppedRunPhones drops blanks).
    const flows: string[] = [];
    for (const key of [opt.phone, ...(opt.aliases ?? [])]) {
      const names = byPhone.get(key);
      if (!names) continue;
      for (const name of names) {
        if (!flows.includes(name)) flows.push(name);
      }
    }
    if (flows.length === 0) return opt;
    // Every name in flows came from byPhone, so it is in firstSeen: the
    // non-null assertions hold by construction.
    flows.sort((a, b) => firstSeen.get(a)! - firstSeen.get(b)!);
    return {
      ...opt,
      stoppedFlows: flows,
      ...(opts?.incomplete ? { stoppedFlowsIncomplete: true } : {})
    };
  });
}

export function buildDigestEmailModel(opts: {
  window: DigestWindow;
  businessName: string;
  activity: DigestActivity;
}): DigestEmailModel {
  const { window, businessName, activity } = opts;
  const { title, span } = windowLabel(window);
  const total = totalDigestEvents(activity);
  const sections: DigestSection[] = [];

  const convoLines: string[] = [];
  if (activity.chatTurns > 0) {
    convoLines.push(`Dashboard chat: ${activity.chatTurns} turn${activity.chatTurns === 1 ? "" : "s"}`);
  }
  if (activity.smsInbound > 0 || activity.smsOutbound > 0) {
    convoLines.push(
      `Texts: ${activity.smsInbound} received, ${activity.smsOutbound} sent`
    );
  }
  if (convoLines.length > 0) {
    sections.push({ heading: "Conversations", lines: convoLines });
  }

  if (activity.calls.length > 0) {
    const lines = activity.calls.slice(0, 10).map((c) => {
      const who = c.caller_e164 ?? "unknown caller";
      return `${who}, ${c.status}`;
    });
    if (activity.calls.length > 10) {
      lines.push(`…and ${activity.calls.length - 10} more`);
    }
    sections.push({
      heading: `Calls (${activity.calls.length})`,
      lines
    });
  }

  if (activity.aiFlowRuns.length > 0) {
    const shown = activity.aiFlowRuns.slice(0, AI_FLOW_RECAP_MAX_RUNS);
    const lines = shown.map(buildAiFlowRecapLine);
    if (activity.aiFlowRuns.length > AI_FLOW_RECAP_MAX_RUNS) {
      lines.push(`…and ${activity.aiFlowRuns.length - AI_FLOW_RECAP_MAX_RUNS} more runs`);
    }
    sections.push({
      heading: `AiFlow runs (${activity.aiFlowRuns.length})`,
      lines
    });
  }

  const optOuts = activity.outreachOptOuts ?? [];
  if (optOuts.length > 0) {
    const lines = optOuts.slice(0, 10).map((opt) => {
      const who = opt.name ? `${opt.email} (${opt.name})` : opt.email;
      return opt.detail ? `Prospect opted out: ${who} (${opt.detail})` : `Prospect opted out: ${who}`;
    });
    if (optOuts.length > 10) lines.push(`…and ${optOuts.length - 10} more`);
    sections.push({ heading: "Prospecting", lines });
  }

  const contactOptOuts = activity.contactOptOuts ?? [];
  if (contactOptOuts.length > 0) {
    const lines = contactOptOuts.slice(0, 10).map((opt) => {
      const who = opt.name && opt.name !== opt.phone ? `${opt.name} (${opt.phone})` : opt.phone;
      const base = `${who} texted "${opt.quote ?? "STOP"}"`;
      const stopped =
        opt.stoppedFlows && opt.stoppedFlows.length > 0
          ? `. Stopped: ${opt.stoppedFlows.join(", ")}${opt.stoppedFlowsIncomplete ? " (incomplete list)" : ""}`
          : "";
      return base + stopped;
    });
    if (contactOptOuts.length > 10) lines.push(`…and ${contactOptOuts.length - 10} more`);
    sections.push({ heading: `Opt-outs (${contactOptOuts.length})`, lines });
  }

  if (activity.newCustomers.length > 0) {
    const lines = activity.newCustomers.slice(0, 10).map((c) => {
      return c.display_name ? `${c.display_name} (${c.customer_e164})` : c.customer_e164;
    });
    if (activity.newCustomers.length > 10) {
      lines.push(`…and ${activity.newCustomers.length - 10} more`);
    }
    sections.push({
      heading: `New customers (${activity.newCustomers.length})`,
      lines
    });
  }

  const statusLines = [
    `Urgent alerts: ${activity.urgentAlerts}`,
    `Notifications delivered: ${activity.notificationsDelivered}`
  ];
  sections.push({ heading: "Status", lines: statusLines });

  const subject = `${title}, ${businessName} (${total} event${total === 1 ? "" : "s"})`;
  const intro = `Hi, here's what your AI Coworker handled over ${span}.`;
  const parts = [
    `${total} events`,
    activity.calls.length > 0 ? `${activity.calls.length} calls` : null,
    activity.smsInbound + activity.smsOutbound > 0
      ? `${activity.smsInbound + activity.smsOutbound} texts`
      : null,
    activity.aiFlowRuns.length > 0 ? `${activity.aiFlowRuns.length} AiFlow runs` : null,
    activity.urgentAlerts > 0 ? `${activity.urgentAlerts} urgent` : null
  ].filter((p): p is string => p !== null);
  const activitySummary = parts.join(", ");

  return { subject, intro, sections, activitySummary };
}
