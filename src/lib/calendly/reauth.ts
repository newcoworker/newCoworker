/**
 * Permanent Calendly auth rejection: persist needs_reauth, stop using the
 * dead token, and email the owner (once on the flip, once more after a day
 * if it is still broken, then stop).
 *
 * Calendly in this product is a pasted Personal Access Token, not OAuth.
 * Google/Microsoft already deactivate on invalid_grant in their own token
 * managers; they do not share this path. This module is Calendly-only.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { recordSystemLog } from "@/lib/db/system-logs";
import { getBusinessTimezone } from "@/lib/db/businesses";
import { logger } from "@/lib/logger";
import { buildCalendlyReauthEmail } from "@/lib/email/templates/calendly-reauth";
import {
  calendlyCalendarPauseState,
  getCalendlyConnectionById
} from "@/lib/db/calendly-connections";
import { calendlyDirectRequest } from "@/lib/calendly/client";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import {
  calendlyAccountLabel,
  calendlyReconnectPath,
  calendlyUiPauseCopy,
  formatCalendlyLastHealthy
} from "@/lib/calendly/reauth-copy";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** notifications.kind for the product email + dashboard row. */
const CALENDLY_REAUTH_KIND = "calendly_needs_reauth";

/** Once on the flip, once more after a day, then never. */
const CALENDLY_REAUTH_MAX_EMAILS = 2;

const CALENDLY_REAUTH_REMINDER_MS = 24 * 60 * 60 * 1000;

/**
 * Flip only after this many auth rejections (401, or a 403 that names a
 * revoked or invalid token) whose first and latest are at least
 * CALENDLY_AUTH_REJECT_SPAN_MS apart. A 5xx, timeout, or network error
 * inside that window clears the streak.
 */
const CALENDLY_AUTH_REJECTS_TO_FLIP = 3;
const CALENDLY_AUTH_REJECT_SPAN_MS = 15 * 60 * 1000;

/** Quiet GET /users/me of a flagged row. Inside the 15-30 minute band. */
const CALENDLY_REAUTH_PROBE_INTERVAL_MS = 20 * 60 * 1000;

const REAUTH_EMAIL_COLUMNS =
  "id,business_id,account_name,account_email,last_healthy_at," +
  "reauth_email_count,reauth_email_last_sent_at,needs_reauth";

const REAUTH_DECISION_COLUMNS =
  REAUTH_EMAIL_COLUMNS +
  ",auth_reject_count,auth_reject_first_at,auth_reject_last_at,transient_failure_at";

type ReauthEmailRow = {
  id: string;
  business_id: string;
  account_name: string | null;
  account_email: string | null;
  last_healthy_at: string | null;
  reauth_email_count: number | null;
  reauth_email_last_sent_at: string | null;
  needs_reauth: boolean;
};

type ReauthDecisionRow = ReauthEmailRow & {
  auth_reject_count: number | null;
  auth_reject_first_at: string | null;
  auth_reject_last_at: string | null;
  transient_failure_at: string | null;
};

type ProbeListRow = {
  id: string;
  business_id: string;
  account_name: string | null;
  account_email: string | null;
  reauth_probe_at: string | null;
};

export type CalendlyReauthDeps = {
  client?: SupabaseClient;
  dispatch?: typeof dispatchUrgentNotification;
  now?: () => number;
  /** IANA timezone for the last-check stamp in the product email. */
  getTimezone?: (businessId: string) => Promise<string | null>;
};

type CalendlyDashboardPauseDeps = {
  pauseState?: typeof calendlyCalendarPauseState;
  resolveCalendar?: typeof resolveCalendarConnection;
};

export type MarkCalendlyNeedsReauthResult = {
  /** True only on the healthy → needs_reauth transition. */
  flipped: boolean;
  emailed: boolean;
};

function emailCount(row: Pick<ReauthEmailRow, "reauth_email_count">): number {
  const n = row.reauth_email_count;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

function stampLocale(locale: string): string {
  return locale === "es" ? "es" : "en-US";
}

async function businessTimeZone(
  businessId: string,
  deps: CalendlyReauthDeps
): Promise<string> {
  try {
    const tz = await (deps.getTimezone ?? getBusinessTimezone)(businessId);
    if (typeof tz === "string" && tz.trim().length > 0) return tz.trim();
  } catch {
    // A timezone lookup must never block the reconnect email.
  }
  return "UTC";
}

async function sendReauthEmail(
  row: ReauthEmailRow,
  deps: CalendlyReauthDeps
): Promise<boolean> {
  const dispatch = deps.dispatch ?? dispatchUrgentNotification;
  const accountLabel = calendlyAccountLabel(row);
  const timeZone = await businessTimeZone(row.business_id, deps);
  const lastHealthyLabel = formatCalendlyLastHealthy(
    row.last_healthy_at,
    "en-US",
    timeZone
  );
  const copy = buildCalendlyReauthEmail({
    accountLabel,
    connectionId: row.id,
    lastHealthyLabel
  });
  try {
    const result = await dispatch({
      businessId: row.business_id,
      kind: CALENDLY_REAUTH_KIND,
      summary: copy.summaryLine,
      smsBody: copy.smsBody,
      ctaPath: copy.ctaPath,
      ctaLabel: copy.ctaLabel,
      payload: {
        connection_id: row.id,
        account_email: row.account_email,
        account_name: row.account_name
      },
      emailTemplate: (locale) => {
        const localized = buildCalendlyReauthEmail({
          accountLabel,
          connectionId: row.id,
          lastHealthyLabel: formatCalendlyLastHealthy(
            row.last_healthy_at,
            stampLocale(locale),
            timeZone
          ),
          locale
        });
        return {
          subject: localized.subject,
          heading: localized.heading,
          body: localized.body,
          ctaLabel: localized.ctaLabel,
          ctaPath: localized.ctaPath
        };
      }
    });
    // Any channel row (email, dashboard, SMS) counts: James's owner
    // channel is email + dashboard, and a written dashboard notification
    // is still a delivered product notice even if SMS is off.
    return result.results.length > 0;
  } catch (err) {
    logger.warn("calendly reauth email failed", {
      businessId: row.business_id,
      connectionId: row.id,
      error: String(err)
    });
    return false;
  }
}

async function stampEmailSent(
  db: SupabaseClient,
  row: ReauthEmailRow,
  nextCount: number,
  nowIso: string
): Promise<void> {
  const { data, error } = await db
    .from("calendly_connections")
    .update({
      reauth_email_count: nextCount,
      reauth_email_last_sent_at: nowIso,
      updated_at: nowIso
    })
    .eq("id", row.id)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`stampCalendlyReauthEmail: ${error.message}`);
  if (!data) {
    throw new Error(`stampCalendlyReauthEmail: no row updated for ${row.id}`);
  }
}

function parseIso(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function authRejectCount(row: { auth_reject_count?: number | null }): number {
  const n = row.auth_reject_count;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * A 5xx, timeout, or network stamp at or after the streak's first rejection
 * means that failure sits inside the window. The streak does not count.
 */
function streakWasInterrupted(row: ReauthDecisionRow): boolean {
  const transientMs = parseIso(row.transient_failure_at);
  const firstMs = parseIso(row.auth_reject_first_at);
  if (transientMs === null || firstMs === null) return false;
  return transientMs >= firstMs;
}

type StreakFilter = {
  eq: (column: string, value: unknown) => StreakFilter;
  is: (column: string, value: null) => StreakFilter;
  select: (columns: string) => {
    maybeSingle: () => Promise<{ data: unknown; error: { message: string } | null }>;
  };
};

/** Match the value this decision was computed from, including SQL null. */
function matchObserved(query: StreakFilter, column: string, value: string | number | null): StreakFilter {
  if (value === null) return query.is(column, null);
  return query.eq(column, value);
}

/**
 * Write only if the row is still the one we read. A concurrent
 * noteCalendlyTransientFailure clears the streak; without these filters
 * this write would put the stale count back and could flip needs_reauth.
 */
async function updateHealthyConnection(
  db: SupabaseClient,
  observed: ReauthDecisionRow,
  patch: Record<string, unknown>,
  columns: string
): Promise<ReauthDecisionRow | null> {
  let query = db
    .from("calendly_connections")
    .update(patch)
    .eq("id", observed.id)
    .eq("needs_reauth", false) as unknown as StreakFilter;
  query = matchObserved(query, "auth_reject_count", observed.auth_reject_count);
  query = matchObserved(query, "auth_reject_first_at", observed.auth_reject_first_at);
  query = matchObserved(query, "transient_failure_at", observed.transient_failure_at);
  const { data, error } = await query.select(columns).maybeSingle();
  if (error) throw new Error(`markCalendlyConnectionNeedsReauth: ${error.message}`);
  return (data as ReauthDecisionRow | null) ?? null;
}

/**
 * Record one auth rejection and maybe flip needs_reauth.
 *
 * Callers invoke this when Calendly returned 401, or a 403 whose body says
 * the token is revoked or invalid (`calendly_token_rejected`). A 5xx,
 * timeout, or network error must call noteCalendlyTransientFailure
 * instead: that path never flips, and it clears this streak so a rejection
 * mixed into an outage cannot accumulate. A transient 5xx can be followed
 * by a call here when a 401 lands in the same outage. This function does
 * not assume the caller filtered those out.
 *
 * One rejection does not flip. The row flips after at least 3 rejections
 * spread across at least 15 minutes, with no transient failure in that
 * window. Already-flagged rows are left alone (no extra email).
 */
export async function markCalendlyConnectionNeedsReauth(
  connectionId: string,
  deps: CalendlyReauthDeps = {}
): Promise<MarkCalendlyNeedsReauthResult> {
  const db = deps.client ?? (await createSupabaseServiceClient());
  const nowMs = (deps.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();

  const { data: existing, error: readError } = await db
    .from("calendly_connections")
    .select(REAUTH_DECISION_COLUMNS)
    .eq("id", connectionId)
    .maybeSingle();
  if (readError) {
    throw new Error(`markCalendlyConnectionNeedsReauth: ${readError.message}`);
  }
  if (!existing) {
    return { flipped: false, emailed: false };
  }
  const row = existing as unknown as ReauthDecisionRow;
  if (row.needs_reauth) {
    return { flipped: false, emailed: false };
  }

  const interrupted = streakWasInterrupted(row);
  const priorCount = interrupted ? 0 : authRejectCount(row);
  const firstAt =
    interrupted || priorCount === 0 ? nowIso : (row.auth_reject_first_at ?? nowIso);
  const count = priorCount + 1;
  const spanMs = nowMs - (parseIso(firstAt) ?? nowMs);
  const ready =
    count >= CALENDLY_AUTH_REJECTS_TO_FLIP && spanMs >= CALENDLY_AUTH_REJECT_SPAN_MS;
  const evidence = {
    auth_reject_count: count,
    auth_reject_first_at: firstAt,
    auth_reject_last_at: nowIso,
    updated_at: nowIso
  };

  if (!ready) {
    await updateHealthyConnection(db, row, evidence, "id");
    return { flipped: false, emailed: false };
  }

  const updated = await updateHealthyConnection(
    db,
    row,
    { ...evidence, needs_reauth: true }, // pragma: allowlist secret
    REAUTH_DECISION_COLUMNS
  );
  if (!updated) {
    // Lost the race: another poller flagged the row, or a transient
    // failure cleared the streak after this read.
    return { flipped: false, emailed: false };
  }
  const flagged = updated;

  await recordSystemLog({
    businessId: flagged.business_id,
    source: "aiflow",
    level: "warn",
    event: "calendly_connection_needs_reauth",
    message: `Calendly connection ${calendlyAccountLabel(flagged)} needs a reconnect`,
    payload: {
      connection_id: flagged.id,
      account_email: flagged.account_email
    }
  });

  if (emailCount(flagged) >= CALENDLY_REAUTH_MAX_EMAILS) {
    return { flipped: true, emailed: false };
  }

  const emailed = await sendReauthEmail(flagged, deps);
  if (emailed) {
    await stampEmailSent(db, flagged, emailCount(flagged) + 1, nowIso);
  }
  return { flipped: true, emailed };
}

/**
 * Stamp last_healthy_at on a successful poll/sweep of THIS connection.
 * Never writes on a needs_reauth row (the dead token is not healthy).
 * A success also clears the auth-rejection streak: 401s with a healthy
 * call between them are not a sustained revocation.
 */
export async function stampCalendlyConnectionHealthy(
  connectionId: string,
  deps: CalendlyReauthDeps = {}
): Promise<void> {
  const db = deps.client ?? (await createSupabaseServiceClient());
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();
  const { data, error } = await db
    .from("calendly_connections")
    .update({
      last_healthy_at: nowIso,
      updated_at: nowIso,
      auth_reject_count: 0,
      auth_reject_first_at: null,
      auth_reject_last_at: null,
      transient_failure_at: null
    })
    .eq("id", connectionId)
    .eq("needs_reauth", false)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`stampCalendlyConnectionHealthy: ${error.message}`);
  if (!data) return;
}

/**
 * Record a Calendly 5xx, timeout, or network error. Clears any auth
 * rejection streak so those 401s cannot later flip needs_reauth. Never
 * flips the row, and does not touch a row that is already flagged.
 */
export async function noteCalendlyTransientFailure(
  connectionId: string,
  deps: CalendlyReauthDeps = {}
): Promise<void> {
  const db = deps.client ?? (await createSupabaseServiceClient());
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();
  const { error } = await db
    .from("calendly_connections")
    .update({
      transient_failure_at: nowIso,
      auth_reject_count: 0,
      auth_reject_first_at: null,
      auth_reject_last_at: null,
      updated_at: nowIso
    })
    .eq("id", connectionId)
    .eq("needs_reauth", false)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`noteCalendlyTransientFailure: ${error.message}`);
}

type CalendlyRecoveryProbeDeps = CalendlyReauthDeps & {
  /** GET /users/me with the stored PAT. Defaults to the direct client, which does not consult needs_reauth. */
  request?: (accessToken: string) => Promise<{ data: unknown } | null>;
  /** Decrypt the stored PAT. Null skips this row without stamping the probe clock. */
  loadToken?: (businessId: string, connectionId: string) => Promise<string | null>;
};

async function loadCalendlyProbeToken(
  businessId: string,
  connectionId: string
): Promise<string | null> {
  try {
    const row = await getCalendlyConnectionById(businessId, connectionId);
    return row?.accessToken ?? null;
  } catch (err) {
    logger.warn("calendly reauth probe: token load failed", {
      businessId,
      connectionId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/**
 * Quietly try flagged PATs. calendlyRequest returns null for needs_reauth
 * rows and would never call Calendly, so this uses the stored token with
 * the direct client. On a 2xx, clear the flag and the email cadence. No
 * owner message. A 401 leaves the flag. A 5xx leaves the flag and waits
 * for the next interval.
 */
export async function probeFlaggedCalendlyConnections(
  deps: CalendlyRecoveryProbeDeps = {}
): Promise<{ considered: number; probed: number; recovered: number }> {
  const db = deps.client ?? (await createSupabaseServiceClient());
  const nowMs = (deps.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const request =
    deps.request ??
    ((accessToken: string) =>
      calendlyDirectRequest(accessToken, { endpoint: "/users/me", method: "GET" }));
  const loadToken = deps.loadToken ?? loadCalendlyProbeToken;

  const { data, error } = await db
    .from("calendly_connections")
    .select("id,business_id,account_name,account_email,reauth_probe_at")
    .eq("needs_reauth", true) // pragma: allowlist secret
    .order("reauth_probe_at", { ascending: true, nullsFirst: true }) // pragma: allowlist secret
    .limit(50);
  if (error) throw new Error(`probeFlaggedCalendlyConnections: ${error.message}`);

  const rows = (data ?? []) as unknown as ProbeListRow[];
  let probed = 0;
  let recovered = 0;
  for (const row of rows) {
    const lastProbe = parseIso(row.reauth_probe_at);
    if (lastProbe !== null && nowMs - lastProbe < CALENDLY_REAUTH_PROBE_INTERVAL_MS) continue;

    const token = await loadToken(row.business_id, row.id);
    if (!token) {
      logger.warn("calendly reauth probe: no token", {
        businessId: row.business_id,
        connectionId: row.id
      });
      continue;
    }

    const { data: claimed, error: claimError } = await db
      .from("calendly_connections")
      .update({ reauth_probe_at: nowIso, updated_at: nowIso })
      .eq("id", row.id)
      .eq("needs_reauth", true) // pragma: allowlist secret
      .select("id")
      .maybeSingle();
    if (claimError) {
      logger.warn("calendly reauth probe: claim failed", {
        businessId: row.business_id,
        connectionId: row.id,
        error: claimError.message
      });
      continue;
    }
    if (!claimed) continue;
    probed += 1;

    let result: { data: unknown } | null;
    try {
      result = await request(token);
    } catch (err) {
      logger.warn("calendly reauth probe: request failed", {
        businessId: row.business_id,
        connectionId: row.id,
        error: err instanceof Error ? err.message : String(err)
      });
      continue;
    }
    if (!result) continue;

    const { data: cleared, error: clearError } = await db
      .from("calendly_connections")
      .update({
        needs_reauth: false,
        last_healthy_at: nowIso,
        reauth_email_count: 0,
        reauth_email_last_sent_at: null,
        auth_reject_count: 0,
        auth_reject_first_at: null,
        auth_reject_last_at: null,
        transient_failure_at: null,
        reauth_probe_at: null,
        updated_at: nowIso
      })
      .eq("id", row.id)
      .eq("needs_reauth", true) // pragma: allowlist secret
      .select("id")
      .maybeSingle();
    if (clearError) {
      logger.warn("calendly reauth probe: clear failed", {
        businessId: row.business_id,
        connectionId: row.id,
        error: clearError.message
      });
      continue;
    }
    if (!cleared) continue;
    recovered += 1;
    try {
      await recordSystemLog({
        businessId: row.business_id,
        source: "aiflow",
        level: "info",
        event: "calendly_connection_recovered",
        message: `Calendly connection ${calendlyAccountLabel(row)} is working again`,
        payload: { connection_id: row.id, account_email: row.account_email }
      });
    } catch (err) {
      logger.warn("calendly reauth probe: recovery log failed", {
        businessId: row.business_id,
        connectionId: row.id,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  return { considered: rows.length, probed, recovered };
}

/**
 * Second (and final) product email for rows still flagged after a day.
 * Called from the calendar-poll cron tick so it runs even when the poller
 * is skipping the dead token.
 */
export async function processCalendlyReauthReminders(
  deps: CalendlyReauthDeps = {}
): Promise<{ considered: number; emailed: number }> {
  const db = deps.client ?? (await createSupabaseServiceClient());
  const now = (deps.now ?? Date.now)();
  const nowIso = new Date(now).toISOString();
  const cutoffIso = new Date(now - CALENDLY_REAUTH_REMINDER_MS).toISOString();

  const { data, error } = await db
    .from("calendly_connections")
    .select(REAUTH_EMAIL_COLUMNS)
    .eq("needs_reauth", true)
    .lt("reauth_email_count", CALENDLY_REAUTH_MAX_EMAILS)
    .or(
      `reauth_email_last_sent_at.is.null,reauth_email_last_sent_at.lt."${cutoffIso}"`
    )
    .limit(100);
  if (error) throw new Error(`processCalendlyReauthReminders: ${error.message}`);

  const rows = (data ?? []) as unknown as ReauthEmailRow[];
  let emailed = 0;
  for (const row of rows) {
    const count = emailCount(row);
    if (count >= CALENDLY_REAUTH_MAX_EMAILS) continue;
    const lastSentMs = row.reauth_email_last_sent_at
      ? Date.parse(row.reauth_email_last_sent_at)
      : Number.NaN;
    const due =
      count === 0 ||
      !Number.isFinite(lastSentMs) ||
      now - lastSentMs >= CALENDLY_REAUTH_REMINDER_MS;
    if (!due) continue;
    const sent = await sendReauthEmail(row, deps);
    if (!sent) continue;
    await stampEmailSent(db, row, count + 1, nowIso);
    emailed += 1;
  }
  return { considered: rows.length, emailed };
}

/** Banner payload for every flagged connection on a business. */
export async function listCalendlyReauthBannerState(
  businessId: string,
  client?: SupabaseClient
): Promise<
  Array<{
    id: string;
    accountLabel: string;
    lastHealthyAt: string | null;
    reconnectPath: string;
  }>
> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("calendly_connections")
    .select(
      "id,account_name,account_email,last_healthy_at,needs_reauth,is_active"
    )
    .eq("business_id", businessId)
    .eq("needs_reauth", true)
    .order("created_at", { ascending: true })
    .limit(50);
  if (error) throw new Error(`listCalendlyReauthBannerState: ${error.message}`);
  return ((data ?? []) as Array<{
    id: string;
    account_name: string | null;
    account_email: string | null;
    last_healthy_at: string | null;
  }>).map((row) => {
    const accountLabel = calendlyAccountLabel(row);
    return {
      id: row.id,
      accountLabel,
      lastHealthyAt: row.last_healthy_at,
      reconnectPath: calendlyReconnectPath(row.id)
    };
  });
}

/**
 * Owner-facing pause copy for calendar-triggered flows. Null unless every
 * Calendly account needs reconnect AND calendar follow-ups actually use
 * Calendly (or there is no calendar connected at all).
 */
export async function calendlyDashboardPauseCopy(
  businessId: string,
  deps: CalendlyDashboardPauseDeps = {}
): Promise<string | null> {
  const pauseState = deps.pauseState ?? calendlyCalendarPauseState;
  const resolveCalendar = deps.resolveCalendar ?? resolveCalendarConnection;
  const [pause, conn] = await Promise.all([
    pauseState(businessId),
    resolveCalendar(businessId)
  ]);
  return calendlyUiPauseCopy({
    pausedCopy: pause.pausedCopy,
    resolvedCalendarProvider: conn?.provider ?? null
  });
}

