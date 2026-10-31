/**
 * Shared calendar snapshot for the AiFlow pre-send check.
 *
 * Hundreds of runs can become due in the same minute. Each one used to
 * read the same calendars for the same horizon. This module stores one
 * snapshot per business and calendar, and lets one caller refresh it.
 * Everyone else reads the row. The TTL is configurable
 * (`CALENDAR_SNAPSHOT_TTL_MS`), clamped to 2 through 5 minutes, default
 * 3 minutes.
 *
 * The snapshot is opt-in (`useSnapshot`). Only the AiFlow pre-send check
 * turns it on. The duplicate guard and the calendar search tool stay
 * live. The snapshot is that calendar only. A save matches the refresh
 * token from the claim, so an expired owner cannot overwrite a newer one.
 */
import type { CalendarEventInput } from "@/lib/ai-flows/trigger-eval";
import { noteCalendarCircuitOutcome } from "@/lib/calendar-tools/calendar-circuit-store";
import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const TTL_DEFAULT_MS = 180_000;
const TTL_MIN_MS = 120_000;
const TTL_MAX_MS = 300_000;
const LEASE_MS = 20_000;
const WAIT_MS = 5_000;
const POLL_MS = 100;
const KEY_MAX = 400;
const EVENT_CAP = 100;
/**
 * CalDAV has no provider page size. A 100-hit prefix hides a later booking
 * from the pre-send match. Above this, the snapshot is a failed read so the
 * send is held instead of matched against a prefix.
 */
const CALDAV_SNAPSHOT_MAX_HITS = 2000;
const TEXT_CAP = 4_000;
const ATTENDEE_CAP = 40;

export type CalendarReadDeps = {
  store?: SnapshotStore;
  /**
   * AiFlow pre-send only. The duplicate guard and the calendar search
   * tool leave this unset and always read the provider live.
   */
  useSnapshot?: boolean;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  ttlMs?: number;
  waitMs?: number;
  pollMs?: number;
  leaseMs?: number;
  /**
   * Skip a fresh row and read the provider. The circuit probe sets this
   * so a cached failure cannot stand in for a live outcome.
   */
  forceRefresh?: boolean;
};

type SnapshotRow = {
  payload: unknown;
  windowStart: string | null;
  windowEnd: string | null;
  fetchedAt: string | null;
  failed: boolean;
  refreshUntil: string | null;
};

type SnapshotClaim = {
  businessId: string;
  calendarKey: string;
  leaseMs: number;
  ttlMs: number;
  neededStart: string | null;
  neededEnd: string | null;
  checkWindow: boolean;
  nowIso: string;
  token: string;
  force?: boolean;
};

type SnapshotSave = {
  businessId: string;
  calendarKey: string;
  payload: unknown;
  windowStart: string | null;
  windowEnd: string | null;
  fetchedAt: string;
  failed: boolean;
  token: string;
};

type SnapshotStore = {
  read(businessId: string, calendarKey: string): Promise<SnapshotRow | null>;
  claim(input: SnapshotClaim): Promise<boolean>;
  save(input: SnapshotSave): Promise<void>;
  release(businessId: string, calendarKey: string, token: string): Promise<void>;
};

type RawSnapshot = { failed: boolean; payload: unknown };
type NeededWindow = { start: string; end: string };

type QueryError = { message: string } | null;

type UpdateFilter = PromiseLike<{ error: QueryError }> & {
  eq: (column: string, value: string) => UpdateFilter;
};

type SnapshotDb = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: string) => {
        eq: (column: string, value: string) => {
          maybeSingle: () => Promise<{ data: unknown; error: QueryError }>;
        };
      };
    };
    update: (row: Record<string, unknown>) => UpdateFilter;
  };
  rpc: (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{ data: unknown; error: QueryError }>;
};

const flights = new Map<string, Promise<RawSnapshot>>();

function calendarSnapshotTtlMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return TTL_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return TTL_DEFAULT_MS;
  return Math.min(TTL_MAX_MS, Math.max(TTL_MIN_MS, Math.round(parsed)));
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function iso(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function eventKey(provider: string, connectionId: string, calendarId: string | null): string {
  const trimmed = calendarId?.trim() ?? "";
  const id = trimmed.length > 0 ? trimmed : "primary";
  return clip(`events:${provider}:${connectionId}:${id}`, KEY_MAX);
}

function listKey(provider: string, connectionId: string): string {
  return clip(`list:${provider}:${connectionId}`, KEY_MAX);
}

function caldavKey(connectionId: string): string {
  return clip(`events:caldav:${connectionId}:calendar`, KEY_MAX);
}

function snapshotStoreConfigured(): boolean {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return Boolean(url && key);
}

function rowFromData(data: unknown): SnapshotRow | null {
  if (!data || typeof data !== "object") return null;
  const row = data as Record<string, unknown>;
  return {
    payload: row.payload ?? null,
    windowStart: iso(row.window_start),
    windowEnd: iso(row.window_end),
    fetchedAt: iso(row.fetched_at),
    failed: row.failed === true,
    refreshUntil: iso(row.refresh_until)
  };
}

function snapshotStoreFromClient(db: SnapshotDb): SnapshotStore {
  return {
    async read(businessId, calendarKey) {
      const { data, error } = await db
        .from("calendar_event_snapshots")
        .select("payload, window_start, window_end, fetched_at, failed, refresh_until")
        .eq("business_id", businessId)
        .eq("calendar_key", calendarKey)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return rowFromData(data);
    },
    async claim(input) {
      const { data, error } = await db.rpc("claim_calendar_event_snapshot", {
        p_business_id: input.businessId,
        p_calendar_key: input.calendarKey,
        p_lease_seconds: Math.round(input.leaseMs / 1000),
        p_ttl_seconds: Math.round(input.ttlMs / 1000),
        p_needed_start: input.neededStart ?? input.nowIso,
        p_needed_end: input.neededEnd ?? input.nowIso,
        p_check_window: input.checkWindow,
        p_token: input.token,
        p_force: input.force === true
      });
      if (error) throw new Error(error.message);
      return data === true;
    },
    async save(input) {
      const { error } = await db
        .from("calendar_event_snapshots")
        .update({
          payload: input.payload ?? {},
          window_start: input.windowStart,
          window_end: input.windowEnd,
          fetched_at: input.fetchedAt,
          failed: input.failed,
          refresh_until: null
        })
        .eq("business_id", input.businessId)
        .eq("calendar_key", input.calendarKey)
        .eq("refresh_token", input.token);
      if (error) throw new Error(error.message);
    },
    async release(businessId, calendarKey, token) {
      const { error } = await db
        .from("calendar_event_snapshots")
        .update({ refresh_until: null })
        .eq("business_id", businessId)
        .eq("calendar_key", calendarKey)
        .eq("refresh_token", token);
      if (error) throw new Error(error.message);
    }
  };
}

async function resolveStore(deps?: CalendarReadDeps): Promise<SnapshotStore | null> {
  if (deps?.store) return deps.store;
  if (!snapshotStoreConfigured()) return null;
  try {
    const db = await createSupabaseServiceClient();
    return snapshotStoreFromClient(db as unknown as SnapshotDb);
  } catch (err) {
    logger.warn("calendar snapshot: store unavailable, reading the provider", {
      error: errorText(err)
    });
    return null;
  }
}

function isFresh(
  row: SnapshotRow,
  nowMs: number,
  ttlMs: number,
  needed: NeededWindow | null
): boolean {
  if (!row.fetchedAt) return false;
  const fetched = Date.parse(row.fetchedAt);
  if (!Number.isFinite(fetched) || nowMs - fetched >= ttlMs) return false;
  if (row.failed) return true;
  if (!needed) return true;
  if (!row.windowStart || !row.windowEnd) return false;
  const start = Date.parse(row.windowStart);
  const end = Date.parse(row.windowEnd);
  const needStart = Date.parse(needed.start);
  const needEnd = Date.parse(needed.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  if (!Number.isFinite(needStart) || !Number.isFinite(needEnd)) return false;
  return start <= needStart && end >= needEnd;
}

function leaseHeld(row: SnapshotRow | null, nowMs: number): boolean {
  if (!row?.refreshUntil) return false;
  const until = Date.parse(row.refreshUntil);
  return Number.isFinite(until) && until > nowMs;
}

function extendEnd(end: string, ttlMs: number): string {
  const ms = Date.parse(end);
  if (!Number.isFinite(ms)) return end;
  return new Date(ms + ttlMs).toISOString();
}

function dayBucket(needed: NeededWindow | null): string {
  if (!needed) return "list";
  const start = Date.parse(needed.start);
  const end = Date.parse(needed.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "na";
  return String(Math.max(0, Math.round((end - start) / 86_400_000)));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type CoordinateInput = {
  businessId: string;
  calendarKey: string;
  needed: NeededWindow | null;
  deps?: CalendarReadDeps;
  fetch: (window: NeededWindow | null) => Promise<RawSnapshot>;
  payloadOk: (payload: unknown, failed: boolean) => boolean;
  /** Event and CalDAV reads count. A calendar list does not. */
  reportCircuit?: boolean;
};

async function coordinate(input: CoordinateInput): Promise<RawSnapshot> {
  // A probe must not join a cache read that is already in flight. That
  // read can return a fresh failure without calling the provider.
  const key = [
    input.businessId,
    input.calendarKey,
    dayBucket(input.needed),
    input.deps?.forceRefresh ? "force" : "cache"
  ].join("\n");
  const existing = flights.get(key);
  if (existing) return existing;
  let resolveFlight: ((result: RawSnapshot) => void) | null = null;
  const flight = new Promise<RawSnapshot>((resolve) => {
    resolveFlight = resolve;
  });
  flights.set(key, flight);
  void runCoordinate(input).then(
    (result) => {
      resolveFlight!(result);
      flights.delete(key);
    },
    (err: unknown) => {
      logger.warn("calendar snapshot: refresh failed", {
        businessId: input.businessId,
        calendarKey: input.calendarKey,
        error: errorText(err)
      });
      resolveFlight!({ failed: true, payload: null });
      flights.delete(key);
    }
  );
  return flight;
}

async function runCoordinate(input: CoordinateInput): Promise<RawSnapshot> {
  const deps = input.deps;
  const now = deps?.now ?? (() => new Date());
  const sleep = deps?.sleep ?? defaultSleep;
  const ttlMs = deps?.ttlMs ?? calendarSnapshotTtlMs(process.env.CALENDAR_SNAPSHOT_TTL_MS);
  const waitMs = deps?.waitMs ?? WAIT_MS;
  const pollMs = deps?.pollMs ?? POLL_MS;
  const leaseMs = deps?.leaseMs ?? LEASE_MS;
  const store = await resolveStore(deps);
  if (!store) return input.fetch(input.needed);

  const readSafe = async (): Promise<SnapshotRow | null> => {
    try {
      return await store.read(input.businessId, input.calendarKey);
    } catch (err) {
      logger.warn("calendar snapshot: read failed", {
        businessId: input.businessId,
        calendarKey: input.calendarKey,
        error: errorText(err)
      });
      return null;
    }
  };

  const usable = (row: SnapshotRow | null, nowMs: number): boolean =>
    Boolean(row && isFresh(row, nowMs, ttlMs, input.needed) && input.payloadOk(row.payload, row.failed));

  const rawOf = (row: SnapshotRow): RawSnapshot => ({ failed: row.failed, payload: row.payload });

  const claimOnce = async (nowIso: string): Promise<{ owned: boolean; token: string } | null> => {
    const token = crypto.randomUUID();
    try {
      const owned = await store.claim({
        businessId: input.businessId,
        calendarKey: input.calendarKey,
        leaseMs,
        ttlMs,
        neededStart: input.needed?.start ?? null,
        neededEnd: input.needed?.end ?? null,
        checkWindow: input.needed !== null,
        nowIso,
        token,
        force: deps?.forceRefresh === true
      });
      return { owned, token };
    } catch (err) {
      logger.warn("calendar snapshot: claim failed", {
        businessId: input.businessId,
        calendarKey: input.calendarKey,
        error: errorText(err)
      });
      return null;
    }
  };

  const persist = async (
    raw: RawSnapshot,
    window: NeededWindow | null,
    fetchedAt: string,
    token: string
  ): Promise<void> => {
    try {
      await store.save({
        businessId: input.businessId,
        calendarKey: input.calendarKey,
        payload: raw.payload,
        windowStart: window?.start ?? null,
        windowEnd: window?.end ?? null,
        fetchedAt,
        failed: raw.failed,
        token
      });
    } catch (err) {
      logger.warn("calendar snapshot: save failed", {
        businessId: input.businessId,
        calendarKey: input.calendarKey,
        error: errorText(err)
      });
      try {
        await store.release(input.businessId, input.calendarKey, token);
      } catch (releaseErr) {
        logger.warn("calendar snapshot: release failed", {
          businessId: input.businessId,
          calendarKey: input.calendarKey,
          error: errorText(releaseErr)
        });
      }
    }
  };

  const fetchOwned = async (owned: boolean, token: string): Promise<RawSnapshot> => {
    const window = input.needed
      ? { start: input.needed.start, end: extendEnd(input.needed.end, ttlMs) }
      : null;
    try {
      const raw = await input.fetch(window);
      if (owned) {
        await persist(raw, window, now().toISOString(), token);
        if (input.reportCircuit) {
          await noteCalendarCircuitOutcome(input.businessId, !raw.failed, input.calendarKey);
        }
      }
      return raw;
    } catch (err) {
      logger.warn("calendar snapshot: provider read failed", {
        businessId: input.businessId,
        calendarKey: input.calendarKey,
        error: errorText(err)
      });
      const failed = { failed: true, payload: null };
      if (owned) {
        await persist(failed, window, now().toISOString(), token);
        if (input.reportCircuit) {
          await noteCalendarCircuitOutcome(input.businessId, false, input.calendarKey);
        }
      }
      return failed;
    }
  };

  const poll = async (): Promise<RawSnapshot | null> => {
    const polls = Math.max(1, Math.ceil(waitMs / pollMs));
    for (let i = 0; i < polls; i += 1) {
      await sleep(pollMs);
      const nowMs = now().getTime();
      const row = await readSafe();
      if (row && usable(row, nowMs) && !(deps?.forceRefresh && row.failed)) return rawOf(row);
      if (!leaseHeld(row, nowMs)) return null;
    }
    return null;
  };

  const first = await readSafe();
  const started = now();
  if (!deps?.forceRefresh && first && usable(first, started.getTime())) return rawOf(first);

  const claimed = await claimOnce(started.toISOString());
  if (claimed === null) return fetchOwned(false, "");
  if (claimed.owned) return fetchOwned(true, claimed.token);

  const waited = await poll();
  if (waited) return waited;

  const after = await readSafe();
  const later = now();
  if (after && usable(after, later.getTime()) && !(deps?.forceRefresh && after.failed)) return rawOf(after);
  const again = await claimOnce(later.toISOString());
  if (again === null) return fetchOwned(false, "");
  if (again.owned) return fetchOwned(true, again.token);
  return { failed: true, payload: null };
}

function storedEvent(event: CalendarEventInput): Record<string, unknown> | null {
  if (typeof event.id !== "string" || event.id.length === 0) return null;
  if (typeof event.title !== "string") return null;
  const attendees = (event.attendees ?? [])
    .filter((person): person is string => typeof person === "string")
    .slice(0, ATTENDEE_CAP)
    .map((person) => clip(person, 400));
  return {
    id: clip(event.id, 400),
    title: clip(event.title, 500),
    description: clip(event.description ?? "", TEXT_CAP),
    location: clip(event.location ?? "", 500),
    organizerEmail: event.organizerEmail ? clip(event.organizerEmail, 320) : null,
    attendees,
    startIso: event.startIso ?? null,
    endIso: event.endIso ?? null,
    allDay: event.allDay === true,
    cancelled: event.cancelled === true,
    timeZone: event.timeZone ? clip(event.timeZone, 80) : null,
    calendar: event.calendar === "shared" ? "shared" : "primary"
  };
}

function eventsPayloadOk(payload: unknown, failed: boolean): boolean {
  if (failed) return true;
  if (!payload || typeof payload !== "object") return false;
  return Array.isArray((payload as { events?: unknown }).events);
}

function eventInputFromStored(value: unknown): CalendarEventInput | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || row.id.length === 0) return null;
  if (typeof row.title !== "string") return null;
  const attendees = Array.isArray(row.attendees)
    ? row.attendees.filter((person): person is string => typeof person === "string")
    : [];
  return {
    id: row.id,
    title: row.title,
    description: typeof row.description === "string" ? row.description : "",
    location: typeof row.location === "string" ? row.location : "",
    ...(typeof row.organizerEmail === "string" ? { organizerEmail: row.organizerEmail } : {}),
    attendees,
    ...(typeof row.startIso === "string" ? { startIso: row.startIso } : {}),
    ...(typeof row.endIso === "string" ? { endIso: row.endIso } : {}),
    allDay: row.allDay === true,
    cancelled: row.cancelled === true,
    calendar: row.calendar === "shared" ? "shared" : "primary",
    ...(typeof row.timeZone === "string" ? { timeZone: row.timeZone } : {})
  };
}

type EventSnapshotPage = {
  events: CalendarEventInput[];
  failed: boolean;
  overflowed: boolean;
};

function eventPageFromRaw(raw: RawSnapshot): EventSnapshotPage {
  if (raw.failed || !eventsPayloadOk(raw.payload, false)) {
    return { events: [], failed: true, overflowed: false };
  }
  const body = raw.payload as { events: unknown[]; overflowed?: unknown };
  const events: CalendarEventInput[] = [];
  for (const item of body.events) {
    const event = eventInputFromStored(item);
    if (event) events.push(event);
  }
  return {
    events: events.slice(0, EVENT_CAP),
    failed: false,
    overflowed: body.overflowed === true || body.events.length > EVENT_CAP
  };
}

export async function loadEventPageSnapshot(input: {
  businessId: string;
  provider: string;
  connectionId: string;
  calendarId: string | null;
  timeMin: string;
  timeMax: string;
  deps?: CalendarReadDeps;
  fetch: (window: NeededWindow) => Promise<EventSnapshotPage>;
}): Promise<EventSnapshotPage> {
  const needed = { start: input.timeMin, end: input.timeMax };
  // Opt-in. Callers that omit useSnapshot, including the duplicate guard
  // and the search tool, get the provider page with no cache.
  if (input.deps?.useSnapshot !== true) return input.fetch(needed);
  const raw = await coordinate({
    businessId: input.businessId,
    calendarKey: eventKey(input.provider, input.connectionId, input.calendarId),
    needed,
    deps: input.deps,
    reportCircuit: true,
    payloadOk: eventsPayloadOk,
    fetch: async (window) => {
      const page = await input.fetch(window!);
      return {
        failed: page.failed,
        payload: {
          events: page.events.map(storedEvent).filter((event) => event !== null).slice(0, EVENT_CAP),
          overflowed: page.overflowed
        }
      };
    }
  });
  return eventPageFromRaw(raw);
}

type AccountListSnapshot =
  | { kind: "listed"; calendars: { id: string; name: string }[]; truncated: boolean }
  | { kind: "primary"; incomplete: boolean };

function listPayloadOk(payload: unknown, failed: boolean): boolean {
  if (failed) return true;
  if (!payload || typeof payload !== "object") return false;
  const kind = (payload as { kind?: unknown }).kind;
  return kind === "listed" || kind === "primary";
}

function listFromRaw(raw: RawSnapshot): AccountListSnapshot {
  if (raw.failed || !listPayloadOk(raw.payload, false)) return { kind: "primary", incomplete: true };
  const body = raw.payload as {
    kind?: unknown;
    calendars?: unknown;
    truncated?: unknown;
    incomplete?: unknown;
  };
  if (body.kind === "primary") return { kind: "primary", incomplete: body.incomplete === true };
  if (!Array.isArray(body.calendars)) return { kind: "primary", incomplete: true };
  const calendars: { id: string; name: string }[] = [];
  for (const item of body.calendars) {
    if (!item || typeof item !== "object") continue;
    const id = (item as { id?: unknown }).id;
    const name = (item as { name?: unknown }).name;
    if (typeof id !== "string" || id.length === 0) continue;
    calendars.push({ id, name: typeof name === "string" ? name : "" });
  }
  if (calendars.length === 0) return { kind: "primary", incomplete: true };
  return { kind: "listed", calendars, truncated: body.truncated === true };
}

export async function loadListSnapshot(input: {
  businessId: string;
  provider: string;
  connectionId: string;
  deps?: CalendarReadDeps;
  fetch: () => Promise<AccountListSnapshot>;
}): Promise<AccountListSnapshot> {
  if (input.deps?.useSnapshot !== true) return input.fetch();
  const raw = await coordinate({
    businessId: input.businessId,
    calendarKey: listKey(input.provider, input.connectionId),
    needed: null,
    deps: input.deps,
    payloadOk: listPayloadOk,
    fetch: async () => {
      const outcome = await input.fetch();
      const failed = outcome.kind === "primary" && outcome.incomplete;
      return { failed, payload: outcome };
    }
  });
  return listFromRaw(raw);
}

type CachedCalendarHit = {
  id: string;
  title: string;
  start: string | null;
  end: string | null;
  allDay: boolean;
  attendees: { name: string | null; email: string | null }[];
  description?: string;
  location?: string;
  calendar: {
    provider: "google" | "microsoft" | "caldav";
    label: string;
    ref: string;
  };
};

function hitsPayloadOk(payload: unknown, failed: boolean): boolean {
  if (failed) return true;
  if (!payload || typeof payload !== "object") return false;
  return Array.isArray((payload as { hits?: unknown }).hits);
}

function hitFromStored(value: unknown): CachedCalendarHit | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || row.id.length === 0) return null;
  if (typeof row.title !== "string") return null;
  const calendar = row.calendar;
  if (!calendar || typeof calendar !== "object") return null;
  const cal = calendar as Record<string, unknown>;
  const provider = cal.provider === "microsoft" || cal.provider === "caldav" ? cal.provider : "google";
  if (typeof cal.label !== "string" || typeof cal.ref !== "string") return null;
  const attendees: { name: string | null; email: string | null }[] = [];
  if (Array.isArray(row.attendees)) {
    for (const person of row.attendees) {
      if (!person || typeof person !== "object") continue;
      const name = (person as { name?: unknown }).name;
      const email = (person as { email?: unknown }).email;
      attendees.push({
        name: typeof name === "string" ? name : null,
        email: typeof email === "string" ? email : null
      });
    }
  }
  return {
    id: row.id,
    title: row.title,
    start: typeof row.start === "string" ? row.start : null,
    end: typeof row.end === "string" ? row.end : null,
    allDay: row.allDay === true,
    attendees,
    description: typeof row.description === "string" ? row.description : "",
    location: typeof row.location === "string" ? row.location : "",
    calendar: { provider, label: cal.label, ref: cal.ref }
  };
}

function hitsFromRaw(raw: RawSnapshot): { hits: CachedCalendarHit[]; failed: boolean; overflowed: boolean } {
  if (raw.failed || !hitsPayloadOk(raw.payload, false)) {
    return { hits: [], failed: true, overflowed: false };
  }
  const body = raw.payload as { hits: unknown[]; overflowed?: unknown };
  const hits: CachedCalendarHit[] = [];
  for (const item of body.hits) {
    const hit = hitFromStored(item);
    if (hit) hits.push(hit);
  }
  if (body.overflowed === true && hits.length === 0) {
    return { hits: [], failed: true, overflowed: true };
  }
  return {
    hits,
    failed: false,
    overflowed: body.overflowed === true
  };
}

function storedHit(hit: CachedCalendarHit): Record<string, unknown> | null {
  if (hit.id.length === 0) return null;
  return {
    id: clip(hit.id, 400),
    title: clip(hit.title, 500),
    start: hit.start,
    end: hit.end,
    allDay: hit.allDay === true,
    description: clip(hit.description ?? "", TEXT_CAP),
    location: clip(hit.location ?? "", 500),
    attendees: hit.attendees.slice(0, ATTENDEE_CAP).map((person) => ({
      name: person.name === null ? null : clip(person.name, 200),
      email: person.email === null ? null : clip(person.email, 320)
    })),
    calendar: hit.calendar
  };
}

export async function loadCaldavSnapshot(input: {
  businessId: string;
  connectionId: string;
  timeMin: string;
  timeMax: string;
  deps?: CalendarReadDeps;
  fetch: (window: NeededWindow) => Promise<{ hits: CachedCalendarHit[]; failed: boolean; overflowed?: boolean }>;
}): Promise<{ hits: CachedCalendarHit[]; failed: boolean; overflowed: boolean }> {
  const needed = { start: input.timeMin, end: input.timeMax };
  if (input.deps?.useSnapshot !== true) {
    const live = await input.fetch(needed);
    return { hits: live.hits, failed: live.failed, overflowed: live.overflowed === true };
  }
  const raw = await coordinate({
    businessId: input.businessId,
    calendarKey: caldavKey(input.connectionId),
    needed,
    deps: input.deps,
    reportCircuit: true,
    payloadOk: hitsPayloadOk,
    fetch: async (window) => {
      const page = await input.fetch(window!);
      if (page.failed) {
        return { failed: true, payload: { hits: [], overflowed: false } };
      }
      const hits = page.hits.map(storedHit).filter((hit) => hit !== null);
      if (page.overflowed === true || hits.length > CALDAV_SNAPSHOT_MAX_HITS) {
        // The provider answered. Do not store this as a failure: the circuit
        // breaker would open on a reachable calendar. The empty overflow is
        // still unreadable to the precheck, so the send is held.
        return { failed: false, payload: { hits: [], overflowed: true } };
      }
      return { failed: false, payload: { hits, overflowed: false } };
    }
  });
  return hitsFromRaw(raw);
}
