/**
 * Missed-callback reminder sweep: when a lead asks for a callback and no
 * platform call to them happens within the window, remind the owner or
 * the assigned teammate.
 *
 * The Joseph Fellenz case (Amy 621a5b0d, Dec 2026): the AI promised a call
 * "tomorrow", Gabrielle claimed him, and nobody called him the next day;
 * he wrote "No response?" at 5:11 PM. There was no setting that watches a
 * promised callback and pages anyone when it never occurs.
 *
 * Source of truth for "a callback was promised" is the agreed-callback
 * to-do (src/lib/ai-flows/agreed-callback.ts): one row per agreement,
 * carrying the [agreed-callback] marker and the promised instant as
 * due_at. The window ends at that promised instant, or, when no time
 * could be parsed, at the agreement time plus the business's configured
 * window (default 24 hours).
 *
 * Call evidence is a voice_call_transcripts row for the business and the
 * contact's number, started after the agreement, with a conversation
 * behind it (completed, or in progress right now). A personal-phone call
 * leaves no such row, so it can never suppress the reminder; that is the
 * brief's rule, not a gap. An errored or missed leg never reached the
 * lead, so it does not count either.
 *
 * One reminder per agreement, ever: the sweep claims the to-do by
 * stamping its details with [missed-callback-reminded] (or
 * [missed-callback-call-found] when a call turns up) BEFORE sending, so
 * an overlapping tick, a retry, or a redeploy mid-sweep can never page
 * twice about the same promise. The claim is conditional on the marker
 * still being absent, so the loser of a race sees zero rows and stands
 * down. A claimed-but-unsent reminder is lost, never doubled: the
 * booking reminders take the same trade on purpose.
 *
 * Delivery rides dispatchUrgentNotification with the contact's number as
 * the "about" phone, so the existing ladder routes the page to the
 * contact's lead owner when one is assigned, else the business owner, on
 * the same urgent channels they already use. The lead is never texted by
 * this sweep.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  dispatchUrgentNotification,
  type DispatchInput
} from "@/lib/notifications/dispatch";
import { formatTodoDueAt } from "@/lib/todos/core";
import { logger } from "@/lib/logger";
import { readMovedRows } from "@/lib/residency/read";
import {
  AGREED_CALLBACK_MARKER,
  MISSED_CALLBACK_CALL_FOUND_MARKER,
  MISSED_CALLBACK_DEFAULT_WINDOW_HOURS,
  MISSED_CALLBACK_MAX_WINDOW_HOURS,
  MISSED_CALLBACK_REMINDED_MARKER
} from "./constants";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Prefix both sweep markers share, so one filter excludes both. */
const MISSED_CALLBACK_MARKER_PREFIX = "[missed-callback-";

/** Per-pass ceiling on opted-in businesses, so one pass stays bounded. */
const MISSED_CALLBACK_BUSINESS_LIMIT = 200;
/** Per-business ceiling on due agreed-callback to-dos per pass. */
const MISSED_CALLBACK_TODO_LIMIT = 50;

export type MissedCallbackReminderResult = {
  scanned: number;
  remindersSent: number;
  callsFound: number;
  skipped: number;
};

export type MissedCallbackSweepOptions = {
  client?: SupabaseClient;
  nowMs?: number;
  /** Override for tests; the route uses dispatchUrgentNotification. */
  dispatch?: (input: DispatchInput) => Promise<unknown>;
};

type BusinessRow = {
  id: string;
  name: string | null;
  timezone: string | null;
  missed_callback_reminder_window_hours?: unknown;
  data_residency_mode?: string | null;
};

type AgreedCallbackTodoRow = {
  id: string;
  business_id: string;
  contact_id: string | null;
  title: string | null;
  details: string | null;
  due_at: string | null;
  created_at: string;
  assignee_employee_id: string | null;
};

type ContactRow = {
  id: string;
  phone_e164: string | null;
  name: string | null;
};

/**
 * The configured window, in hours, clamped to the 1-hour to one-week
 * range the settings route enforces. Anything unreadable falls back to
 * the 24-hour default rather than failing the sweep over a bad value.
 */
export function resolveWindowHours(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return MISSED_CALLBACK_DEFAULT_WINDOW_HOURS;
  }
  return Math.min(Math.floor(value), MISSED_CALLBACK_MAX_WINDOW_HOURS);
}

/**
 * When the reminder window ends for one agreed callback: the promised
 * instant when the to-do carries one, else the agreement time plus the
 * business's window. An unparseable due instant counts as missing, never
 * as a window that already passed.
 */
export function missedCallbackWindowEndMs(
  todo: Pick<AgreedCallbackTodoRow, "due_at" | "created_at">,
  windowHours: number
): number {
  const dueMs = todo.due_at === null ? Number.NaN : Date.parse(todo.due_at);
  if (!Number.isNaN(dueMs)) return dueMs;
  return Date.parse(todo.created_at) + windowHours * 60 * 60 * 1000;
}

/**
 * True when a to-do's reminder window ended more than one window ago:
 * the promise is stale and the sweep must not page for it. The scan
 * query bounds to recent promises (see missedCallbackDueOrFilter), so
 * this is the backstop for rows that reach here anyway.
 */
export function isMissedCallbackWindowStale(
  todo: Pick<AgreedCallbackTodoRow, "due_at" | "created_at">,
  windowHours: number,
  nowMs: number
): boolean {
  const windowEndMs = missedCallbackWindowEndMs(todo, windowHours);
  return windowEndMs < nowMs - windowHours * 60 * 60 * 1000;
}

/**
 * The PostgREST .or() filter for due agreed-callback to-dos. Timestamps
 * are double-quoted: an ISO value carries . and : which break the filter
 * grammar unquoted (lupe 9vts: the unquoted value made the to-do read
 * fail on every pass, and the per-business catch swallowed it, so no
 * reminder ever sent). The filter also bounds the scan to recent
 * promises (lupe 9to4): a due_at within the last window, or, for rows
 * with no due time, a created_at recent enough that the fallback window
 * (created_at + window) ended within the last window. Stale promises
 * never enter the 50-row scan, so the first pass after an owner opts in
 * cannot page once per old to-do and burn the one-reminder guarantee on
 * them. The bound is tied to the business's own window setting.
 */
export function missedCallbackDueOrFilter(nowIso: string, windowHours: number): string {
  const nowMs = Date.parse(nowIso);
  const dueCutoffIso = new Date(nowMs - windowHours * 60 * 60 * 1000).toISOString();
  const createdCutoffIso = new Date(
    nowMs - 2 * windowHours * 60 * 60 * 1000
  ).toISOString();
  return (
    `and(due_at.lte."${nowIso}",due_at.gte."${dueCutoffIso}"),` +
    `and(due_at.is.null,created_at.gte."${createdCutoffIso}")`
  );
}

/** True when the sweep already handled this to-do (reminded or call found). */
export function hasMissedCallbackMarker(details: string | null): boolean {
  const text = details ?? "";
  return (
    text.includes(MISSED_CALLBACK_REMINDED_MARKER) ||
    text.includes(MISSED_CALLBACK_CALL_FOUND_MARKER)
  );
}

/**
 * The owner-facing reminder copy: who, by when, and the fact no platform
 * call is recorded. The due label renders in the business zone, the same
 * clock the lead heard the promise on.
 */
export function buildMissedCallbackSummary(args: {
  contactName: string | null;
  contactPhone: string;
  dueAt: string | null;
  businessZone: string | null;
  now: Date;
}): string {
  const name = (args.contactName ?? "").trim() || "the lead";
  const dueLabel =
    formatTodoDueAt(args.dueAt, args.businessZone, args.now) ?? "the agreed time";
  return (
    `Nobody called ${name} back: the AI promised a callback by ${dueLabel} ` +
    `and no platform call to ${args.contactPhone} is recorded. ` +
    `Please call ${name} at ${args.contactPhone}.`
  );
}

const BUSINESS_COLUMNS =
  "id, name, timezone, missed_callback_reminder_window_hours, data_residency_mode";
const TODO_COLUMNS =
  "id,business_id,contact_id,title,details,due_at,created_at,assignee_employee_id";

/** Businesses with the reminder switched on, oldest first is unnecessary. */
async function listOptedInBusinesses(db: SupabaseClient): Promise<BusinessRow[]> {
  const { data, error } = await db
    .from("businesses")
    .select(BUSINESS_COLUMNS)
    .eq("missed_callback_reminder_enabled", true)
    .limit(MISSED_CALLBACK_BUSINESS_LIMIT);
  if (error) throw new Error(`listOptedInBusinesses: ${error.message}`);
  return (data ?? []) as BusinessRow[];
}

/**
 * Due agreed-callback to-dos for one business: still open, past their
 * promised instant (or with no instant parsed), carrying the agreement
 * marker, and not yet handled by this sweep. The or-filter keeps
 * no-due-time rows in the scan so their fallback window still applies,
 * and bounds both arms to recent promises (see missedCallbackDueOrFilter).
 */
async function listDueAgreedCallbackTodos(
  db: SupabaseClient,
  businessId: string,
  nowIso: string,
  windowHours: number
): Promise<AgreedCallbackTodoRow[]> {
  const { data, error } = await db
    .from("todos")
    .select(TODO_COLUMNS)
    .eq("business_id", businessId)
    .is("completed_at", null)
    .or(missedCallbackDueOrFilter(nowIso, windowHours))
    .ilike("details", `%${AGREED_CALLBACK_MARKER}%`)
    .not("details", "ilike", `%${MISSED_CALLBACK_MARKER_PREFIX}%`)
    .order("due_at", { ascending: true })
    .limit(MISSED_CALLBACK_TODO_LIMIT);
  if (error) throw new Error(`listDueAgreedCallbackTodos: ${error.message}`);
  return (data ?? []) as AgreedCallbackTodoRow[];
}

async function loadContact(
  db: SupabaseClient,
  businessId: string,
  contactId: string
): Promise<ContactRow | null> {
  const { data, error } = await db
    .from("contacts")
    .select("id, phone_e164, name")
    .eq("business_id", businessId)
    .eq("id", contactId)
    .maybeSingle();
  if (error) throw new Error(`loadContact: ${error.message}`);
  return (data as ContactRow | null) ?? null;
}

/**
 * A platform call to the contact since the agreement: a transcript row
 * for the business and the contact's number, started after the agreement
 * was recorded, with a conversation behind it. Only the id is needed.
 *
 * voice_call_transcripts is a PURGED table: residency_purge_business()
 * deletes it from central, so for a vps tenant the call evidence lives
 * on their box and the read goes through readMovedRows. Central tenants
 * read central exactly as before. A down box raises ResidencyReadError,
 * which the sweep counts as a skipped to-do (loud, never a silent miss).
 */
async function findCallSinceAgreement(
  db: SupabaseClient,
  businessId: string,
  phone: string,
  agreementCreatedAt: string,
  vpsReadMode: boolean
): Promise<boolean> {
  if (vpsReadMode) {
    const rows = await readMovedRows<{ id: string }>(businessId, {
      table: "voice_call_transcripts",
      columns: ["id"],
      filters: [
        { column: "business_id", op: "eq", value: businessId },
        { column: "caller_e164", op: "eq", value: phone },
        { column: "started_at", op: "gte", value: agreementCreatedAt },
        { column: "status", op: "in", value: ["completed", "in_progress"] },
        { column: "deleted_at", op: "is", value: null }
      ],
      limit: 1
    });
    return rows.length > 0;
  }
  const { data, error } = await db
    .from("voice_call_transcripts")
    .select("id")
    .eq("business_id", businessId)
    .eq("caller_e164", phone)
    .gte("started_at", agreementCreatedAt)
    .in("status", ["completed", "in_progress"])
    .is("deleted_at", null)
    .limit(1);
  if (error) throw new Error(`findCallSinceAgreement: ${error.message}`);
  return ((data ?? []) as unknown[]).length > 0;
}

/**
 * Claim one to-do for this sweep by stamping its details with the marker.
 * Conditional on the marker still being absent, so two overlapping passes
 * cannot both claim it: the loser matches no row and gets false.
 */
async function claimTodo(
  db: SupabaseClient,
  todo: AgreedCallbackTodoRow,
  marker: string
): Promise<boolean> {
  const nextDetails = `${todo.details ?? ""} ${marker}`.trim();
  const { data, error } = await db
    .from("todos")
    .update({ details: nextDetails })
    .eq("id", todo.id)
    .not("details", "ilike", `%${MISSED_CALLBACK_MARKER_PREFIX}%`)
    .select("id");
  if (error) throw new Error(`claimTodo: ${error.message}`);
  return ((data ?? []) as unknown[]).length > 0;
}

async function processTodo(
  db: SupabaseClient,
  business: BusinessRow,
  todo: AgreedCallbackTodoRow,
  windowHours: number,
  nowMs: number,
  dispatch: (input: DispatchInput) => Promise<unknown>,
  result: MissedCallbackReminderResult
): Promise<void> {
  // Defensive: the scan query already excludes handled to-dos, so a
  // marked row here means the filter and the marker drifted apart.
  if (hasMissedCallbackMarker(todo.details)) {
    result.skipped += 1;
    return;
  }
  const windowEndMs = missedCallbackWindowEndMs(todo, windowHours);
  if (nowMs < windowEndMs) {
    result.skipped += 1;
    return;
  }
  // Stale: the window ended more than one window ago. The promise is
  // long past; paging the owner now would be noise, and claiming the
  // to-do would burn its one reminder on a stale promise.
  if (isMissedCallbackWindowStale(todo, windowHours, nowMs)) {
    result.skipped += 1;
    return;
  }
  if (!todo.contact_id) {
    result.skipped += 1;
    return;
  }
  const contact = await loadContact(db, business.id, todo.contact_id);
  if (!contact || !contact.phone_e164) {
    result.skipped += 1;
    return;
  }
  const phone = contact.phone_e164;
  // The business row is loaded fresh each pass, so its mode is the
  // routing decision: only a vps tenant reads the transcripts from
  // their box. Dual and supabase tenants read central.
  const vpsReadMode = business.data_residency_mode === "vps";
  const callFound = await findCallSinceAgreement(
    db,
    business.id,
    phone,
    todo.created_at,
    vpsReadMode
  );
  const marker = callFound
    ? MISSED_CALLBACK_CALL_FOUND_MARKER
    : MISSED_CALLBACK_REMINDED_MARKER;
  if (!(await claimTodo(db, todo, marker))) {
    // Another tick claimed it first; the reminder is its job now.
    result.skipped += 1;
    return;
  }
  if (callFound) {
    result.callsFound += 1;
    return;
  }
  const summary = buildMissedCallbackSummary({
    contactName: contact.name,
    contactPhone: phone,
    dueAt: todo.due_at,
    businessZone: business.timezone,
    now: new Date(nowMs)
  });
  await dispatch({
    businessId: business.id,
    summary,
    kind: "missed_callback_reminder",
    payload: {
      todoId: todo.id,
      contactId: todo.contact_id,
      dueAt: todo.due_at,
      source: "missed_callback_reminder"
    },
    contactE164: phone,
    ctaPath: "/dashboard/todos"
  });
  result.remindersSent += 1;
}

/** One line for the sweep's warn logs, whatever the failure threw. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * One reminder pass. Per-business and per-to-do failures are isolated: a
 * bad read on one tenant must not stop the rest of the fleet's reminders.
 */
export async function sweepMissedCallbacks(
  options: MissedCallbackSweepOptions = {}
): Promise<MissedCallbackReminderResult> {
  const db = options.client ?? (await createSupabaseServiceClient());
  const nowMs = options.nowMs ?? Date.now();
  const dispatch = options.dispatch ?? dispatchUrgentNotification;
  const result: MissedCallbackReminderResult = {
    scanned: 0,
    remindersSent: 0,
    callsFound: 0,
    skipped: 0
  };

  const businesses = await listOptedInBusinesses(db);
  if (businesses.length === 0) return result;
  const nowIso = new Date(nowMs).toISOString();

  for (const business of businesses) {
    const windowHours = resolveWindowHours(
      business.missed_callback_reminder_window_hours
    );
    try {
      const todos = await listDueAgreedCallbackTodos(db, business.id, nowIso, windowHours);
      for (const todo of todos) {
        result.scanned += 1;
        try {
          await processTodo(db, business, todo, windowHours, nowMs, dispatch, result);
        } catch (err) {
          result.skipped += 1;
          logger.warn("missed-callback-reminders: to-do skipped", {
            businessId: business.id,
            todoId: todo.id,
            error: errorMessage(err)
          });
        }
      }
    } catch (err) {
      logger.warn("missed-callback-reminders: business skipped", {
        businessId: business.id,
        error: errorMessage(err)
      });
    }
  }

  return result;
}
