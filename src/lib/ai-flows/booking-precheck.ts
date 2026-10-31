/**
 * Pre-send booking check for AiFlow runs.
 *
 * A lead who ALREADY booked must get zero booking outreach, greeting
 * included. The check looks at the connected scheduling provider and at
 * every Google, Microsoft, and CalDAV calendar the business reads, so an
 * appointment created directly on the owner's Google calendar counts even
 * when bookings are written to Cal.com.
 * The provider webhooks only observe bookings made while a run exists, so a
 * booking that predates the run (or the observers themselves: Tim Tsai,
 * Jul 18 2026) is invisible to them. On Calendly the 1/min booking-goal
 * sweep's young-run widening catches that case ~1 min later, which can
 * still lose the race against the run's first send; the sweep is
 * Calendly-only, so on Vagaro and Acuity this check is the only guard. The
 * ai-flow-worker therefore calls POST /api/internal/aiflow-booking-precheck
 * synchronously before a run's FIRST communication step; this module is
 * that route's core.
 *
 * Given a business + run, it answers "does this run's lead have an active
 * booking with a future start on the connected provider?" and, on a hit,
 * fires the standard `appointment_booked` goal machinery for the lead
 * (jumping any OTHER parked runs; the claimed run itself is `running` and
 * is jumped in-process by the worker when this returns booked).
 *
 * The provider lookup itself lives in the shared attendee-bookings module
 * (`lookupProviderBookingsForAttendee`, existence mode: one adapter per
 * provider, same call pattern this module used before the extraction); this
 * module keeps the run/flow gating, the goal firing, and the fail-open
 * reason mapping.
 *
 * Provider trouble still FAILS OPEN (booked:false plus a reason): the worker
 * sends, and on Calendly the young-run sweep remains the safety net. An
 * unreadable calendar is different. A thrown search, or a read that failed
 * (null, thrown, or an error page) with no matching event, sets
 * calendarUnread so the worker holds the outreach message and retries for
 * 30 minutes before it sends. A full page and a connection that needs
 * reauth are incomplete without being unreadable: retrying them cannot
 * succeed, so those still send.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  listCalendlyCalendarConnections,
  resolveCalendarConnection
} from "@/lib/voice-tools/connections";
import {
  lookupProviderBookingsForAttendee,
  hasAttendeeBookingAdapter,
  ATTENDEE_BOOKING_EVENT_SCAN,
  ATTENDEE_BOOKING_INVITEE_FETCH_CAP,
  ATTENDEE_BOOKING_HORIZON_DAYS,
  type AttendeeAdapterProvider,
  type AttendeeBookingDeps
} from "@/lib/calendar-tools/attendee-bookings";
import { readBookingSearchHorizonDays } from "@/lib/booking-page/search-horizon";
import { finishCalendarCircuitProbe } from "@/lib/calendar-tools/calendar-circuit-store";
import { searchWorkspaceCalendars } from "@/lib/calendar-tools/event-search";
import { extractLeadIdentity } from "../../../supabase/functions/_shared/ai_flows/engine";
import {
  fireBookingGoalsForInvitees,
  inviteePhoneE164
} from "@/lib/ai-flows/calendly-booking-goals";
import { recordSystemLog } from "@/lib/db/system-logs";
import { logger } from "@/lib/logger";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Upcoming events scanned by the phone-match fallback. */
export const PRECHECK_EVENT_SCAN = ATTENDEE_BOOKING_EVENT_SCAN;
/** Per-check cap on invitee fetches in the phone-match fallback. */
export const PRECHECK_INVITEE_FETCH_CAP = ATTENDEE_BOOKING_INVITEE_FETCH_CAP;
/** How far ahead a booking's start may be and still count. */
export const PRECHECK_HORIZON_DAYS = ATTENDEE_BOOKING_HORIZON_DAYS;

export type BookingPrecheckResult = {
  /** An active future-start booking exists for this run's lead. */
  booked: boolean;
  /** Parked runs the goal machinery fast-forwarded on a hit. */
  jumpedRuns: number;
  /** Why the check answered the way it did (diagnostics/telemetry). */
  reason:
    | "booked"
    | "no_booking_found"
    | "run_not_found"
    | "flow_without_booking_goal"
    | "provider_unsupported"
    | "no_lead_identifiers"
    | "calendly_refused"
    | "vagaro_refused"
    | "acuity_refused"
    | "cal_refused"
    | "google_refused"
    | "microsoft_refused"
    | "caldav_refused";
  /**
   * True when a calendar read failed and no matching event came back (the
   * search threw, or `unreadable` was set). The worker holds the outreach
   * message and retries. A full page, a needs-reauth connection, and a
   * booking found on a partial read do not set this.
   */
  calendarUnread: boolean;
};

/**
 * Per-provider fail-open reason and human-facing label, keyed exhaustively
 * on AttendeeAdapterProvider: registering a future adapter provider fails
 * typecheck right here until this module decides how it degrades.
 */
const REFUSED_REASON = {
  google: "google_refused",
  microsoft: "microsoft_refused",
  caldav: "caldav_refused",
  calendly: "calendly_refused",
  vagaro: "vagaro_refused",
  acuity: "acuity_refused",
  cal: "cal_refused"
} as const satisfies Record<AttendeeAdapterProvider, BookingPrecheckResult["reason"]>;

const PROVIDER_LABEL = {
  google: "Google",
  microsoft: "Microsoft",
  caldav: "CalDAV",
  calendly: "Calendly",
  vagaro: "Vagaro",
  acuity: "Acuity",
  cal: "Cal.com"
} as const satisfies Record<AttendeeAdapterProvider, string>;

export type BookingPrecheckDeps = AttendeeBookingDeps & {
  /** Injectable goal-firing helper (tests). */
  fireGoals?: typeof fireBookingGoalsForInvitees;
  /** Injectable multi-account Calendly lister (tests). */
  listCalendlyConnections?: typeof listCalendlyCalendarConnections;
  /**
   * The circuit probe sets this. The calendar read skips a fresh snapshot
   * and hits the provider, so the breaker records that outcome.
   */
  forceCalendarRefresh?: boolean;
  /**
   * Per-attempt budget for the calendar search. The route leaves this
   * unset and the search uses its own default.
   */
  providerCallTimeoutMs?: number;
};

type RunRow = {
  id: string;
  flow_id: string;
  context: Record<string, unknown> | null;
};

/** The lead's identities as the run context carries them. */
export function leadIdentifiersFromContext(context: Record<string, unknown> | null): {
  phones: string[];
  emails: string[];
  /** A real name, skipping placeholders such as "none" or "customer". */
  name: string | null;
} {
  const vars = (context?.vars ?? {}) as Record<string, unknown>;
  const trigger = (context?.trigger ?? {}) as Record<string, unknown>;
  const phones = new Set<string>();
  const emails = new Set<string>();
  const phoneKeys = [
    "lead_phone",
    "subscriber_phone",
    "patient_phone",
    "contact_phone",
    "invitee_phone",
    "attendee_phone",
    "customer_phone",
    "seller_phone",
    "buyer_phone",
    "phone"
  ];
  for (const raw of [...phoneKeys.map((key) => vars[key]), trigger.from]) {
    if (typeof raw !== "string") continue;
    const e164 = inviteePhoneE164(raw);
    if (e164) phones.add(e164);
  }
  const identity = extractLeadIdentity(vars);
  if (identity.email?.includes("@")) emails.add(identity.email);
  return { phones: [...phones], emails: [...emails], name: identity.name };
}

/**
 * Does this run's lead hold an active future-start booking on the connected
 * provider (Calendly, Vagaro or Acuity)? Fires the `appointment_booked`
 * goal machinery on a hit. A refused scheduling provider degrades to
 * booked:false so the caller sends. A failed calendar read sets
 * calendarUnread instead, and the worker holds the send. A full page or a
 * connection that needs reauth does not.
 */
/** Info lines are 1 in 20 checks. Warnings (unread, thrown) always log. */
export const PRECHECK_INFO_SAMPLE_EVERY = 20;

export function shouldSamplePrecheckInfo(runId: string): boolean {
  let hash = 0;
  for (let i = 0; i < runId.length; i += 1) {
    hash = (hash * 33 + runId.charCodeAt(i)) >>> 0;
  }
  return hash % PRECHECK_INFO_SAMPLE_EVERY === 0;
}

export async function bookingPrecheckForRun(
  businessId: string,
  runId: string,
  deps: BookingPrecheckDeps = {},
  client?: SupabaseClient
): Promise<BookingPrecheckResult> {
  const started = Date.now();
  const stats = { providerCalls: 0 };
  try {
    const result = await bookingPrecheckForRunInner(businessId, runId, deps, client, stats);
    const fields = {
      businessId,
      runId,
      latencyMs: Date.now() - started,
      providerCalls: stats.providerCalls,
      booked: result.booked,
      calendarUnread: result.calendarUnread,
      reason: result.reason
    };
    if (result.calendarUnread) logger.warn("booking precheck finished", fields);
    else if (shouldSamplePrecheckInfo(runId)) logger.info("booking precheck finished", fields);
    return result;
  } catch (err) {
    logger.warn("booking precheck failed", {
      businessId,
      runId,
      latencyMs: Date.now() - started,
      providerCalls: stats.providerCalls,
      error: err instanceof Error ? err.message : String(err)
    });
    throw err;
  }
}

async function bookingPrecheckForRunInner(
  businessId: string,
  runId: string,
  deps: BookingPrecheckDeps,
  client: SupabaseClient | undefined,
  stats: { providerCalls: number }
): Promise<BookingPrecheckResult> {
  const resolveConnection = deps.resolveConnection ?? resolveCalendarConnection;
  const listConnections = deps.listCalendlyConnections ?? listCalendlyCalendarConnections;
  const fireGoals = deps.fireGoals ?? fireBookingGoalsForInvitees;
  const db = client ?? (await createSupabaseServiceClient());

  // Set when the calendar search throws or returns incomplete with no hit.
  // Early returns (missing run, no identifiers) leave it false.
  let calendarUnread = false;
  const none = (reason: BookingPrecheckResult["reason"]): BookingPrecheckResult => ({
    booked: false,
    jumpedRuns: 0,
    reason,
    calendarUnread
  });

  // The run must exist and belong to the business the bearer claims.
  const { data: runRow, error: runErr } = await db
    .from("ai_flow_runs")
    .select("id, flow_id, context")
    .eq("id", runId)
    .eq("business_id", businessId)
    .maybeSingle();
  if (runErr || !runRow) return none("run_not_found");
  const run = runRow as RunRow;

  // Only flows that actually watch appointment_booked pay a Calendly call.
  const { data: flowRow, error: flowErr } = await db
    .from("ai_flows")
    .select("definition, enabled")
    .eq("id", run.flow_id)
    .maybeSingle();
  const flow = flowRow as { definition?: unknown; enabled?: boolean } | null;
  // Disabled or missing flows do not send, so they do not pay for a lookup.
  // A flow with no appointment_booked goal still looks: outreach that is
  // not a booking pitch should stop too. The worker decides whether to
  // jump to a goal or only skip lead-facing sends.
  if (flowErr || !flow?.enabled) {
    return none("flow_without_booking_goal");
  }

  const { phones, emails, name } = leadIdentifiersFromContext(run.context);
  if (phones.length === 0 && emails.length === 0 && !name) return none("no_lead_identifiers");

  // Scheduling platforms cannot search by name. A name with no phone and
  // no email still checks Google, Outlook, and CalDAV below.
  const canAskProvider = phones.length > 0 || emails.length > 0;
  const conn = canAskProvider ? await resolveConnection(businessId) : null;
  let booked = false;
  let anyOk = false;
  let refused: BookingPrecheckResult["reason"] | null = null;

  if (conn && hasAttendeeBookingAdapter(conn.provider)) {
    const refusedReason = REFUSED_REASON[conn.provider];
    // Calendly: a business can link SEVERAL accounts, and a booking on ANY of
    // them counts (e.g. a lead booking on a teammate's own Calendly). Other
    // providers stay single-connection. Never fall back to `[conn]`: that
    // primary may already be flagged needs_reauth (filtered out of the active
    // list) and using it would present a dead token.
    const lookupConns =
      conn.provider === "calendly" ? await listConnections(businessId) : [conn];
    if (lookupConns.length === 0) {
      refused = refusedReason;
    } else {
      try {
        for (const lookupConn of lookupConns) {
          const res = await lookupProviderBookingsForAttendee(
            businessId,
            lookupConn,
            { phones, email: emails[0] ?? null },
            deps,
            { mode: "existence" }
          );
          // A refused account must not stop the search: another linked account
          // may hold the booking, and skipping it would fail-open a send to a
          // lead who already booked (Bugbot High on PR #1349). Only when EVERY
          // account refused does the whole check degrade to the refusal reason.
          if (!res.ok) continue;
          anyOk = true;
          if (res.bookings.length > 0) {
            booked = true;
            break;
          }
        }
        if (!anyOk) refused = refusedReason;
      } catch (err) {
        // Vagaro and Acuity transport trouble surfaces as a throw (see the
        // shared module's failure contract); fail open exactly as before the
        // extraction. A throwing CALENDLY transport propagates, also as before:
        // its production transport signals trouble by returning null, so a
        // throw is an unexpected bug the route's error handling should surface.
        if (conn.provider === "calendly") throw err;
        logger.warn(`booking precheck: ${conn.provider} lookup refused (failing open)`, {
          businessId,
          error: err instanceof Error ? err.message : String(err)
        });
        refused = refusedReason;
      }
    }
  } else if (!conn && canAskProvider) {
    refused = "provider_unsupported";
  }

  // Included read calendars, out to this business's Book up to window.
  // 14 days when the booking page has no setting. Name, phone, and email
  // are all checked, whichever the lead actually has. A name matches whole
  // words, so a lead named Ann is not treated as booked for "Annual review".
  // This is what sees a Google or Outlook event when the booking account
  // is Cal.com, Vagaro, or Acuity.
  const email = emails[0] ?? "";
  // A probe still reads calendars after a scheduling-platform hit. Skipping
  // that read would consume the half-open claim without an outcome.
  const probeStillReads = deps.forceCalendarRefresh === true;
  if ((!booked || probeStillReads) && (email.includes("@") || phones.length > 0 || name)) {
    try {
      const horizon = await readBookingSearchHorizonDays(businessId, db);
      const search =
        deps.searchReadCalendars ??
        ((id: string, input: Parameters<typeof searchWorkspaceCalendars>[1]) =>
          searchWorkspaceCalendars(id, input, {
            useSnapshot: true,
            forceRefresh: deps.forceCalendarRefresh === true,
            stats,
            ...(typeof deps.providerCallTimeoutMs === "number"
              ? { providerCallTimeoutMs: deps.providerCallTimeoutMs }
              : {})
          }));
      const found = await search(businessId, {
        email: email.includes("@") ? email : null,
        phone: phones,
        name,
        days: horizon
      });
      if (found.events.length > 0) {
        booked = true;
        anyOk = true;
      } else if (found.unreadable) {
        // A failed read with no match is not "nobody is booked". The worker
        // holds the message and retries the check. A full page or a
        // needs-reauth connection is incomplete without this flag, and still
        // sends: another try cannot finish that read.
        calendarUnread = true;
      }
      // A refresh that never reached the provider comes back unreadable and
      // does not record an outcome. Closing then would release every waiting
      // bulk run while that calendar is still down.
      if (deps.forceCalendarRefresh && !found.unreadable) {
        await finishCalendarCircuitProbe(businessId);
      }
    } catch (err) {
      calendarUnread = true;
      logger.warn("booking precheck: calendar search failed", {
        businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  if (!booked) {
    if (!anyOk && refused) return none(refused);
    return none("no_booking_found");
  }

  // Fire the standard goal machinery with the run's own lead identity: it
  // fans out over the matched contact row's numbers and jumps every OTHER
  // parked run for this lead (the claimed run is `running`, the worker
  // jumps it in-process on this result).
  const fired = await fireGoals(db, businessId, [
    {
      status: "active",
      ...(emails[0] ? { email: emails[0] } : {}),
      ...(phones[0] ? { text_reminder_number: phones[0] } : {}),
      ...(name ? { name } : {})
    }
  ]).catch((err) => {
    logger.warn("booking precheck: goal firing failed (booked stands)", {
      businessId,
      runId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { goalsFired: 0, jumpedRuns: 0 };
  });

  await recordSystemLog({
    businessId,
    source: "aiflow",
    level: "info",
    event: "ai_flow_booking_precheck_hit",
    message:
      `A lead already had an upcoming ${
        conn && hasAttendeeBookingAdapter(conn.provider) ? PROVIDER_LABEL[conn.provider] : "calendar"
      } ` +
      "booking when their flow reached its first message; follow-ups were skipped",
    payload: { run_id: runId, jumped_runs: fired.jumpedRuns }
  });

  return { booked: true, jumpedRuns: fired.jumpedRuns, reason: "booked", calendarUnread: false };
}
