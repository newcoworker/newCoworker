/**
 * Setmore REST client.
 *
 * Refresh-token exchange, services, staff, slots, customers, and
 * appointments. Paths are centralized so a merchant can adjust them in
 * one place. Setmore has no sandbox: every call takes an injected fetch
 * in tests. Pro is on for a business once a refresh token is saved.
 *
 * Host: https://developer.setmore.com/api/v1
 * Refresh: GET /o/oauth2/token?refreshToken=
 * Access tokens are cached in this process only. A cold instance exchanges
 * once. The refresh token itself stays in setmore_connections, encrypted.
 */
import { logger } from "@/lib/logger";

const SETMORE_DEFAULT_API_BASE = "https://developer.setmore.com/api/v1";

/** Host for the Setmore REST client. Tests inject fetch and rarely need this. */
function setmoreApiBase(): string {
  const raw = process.env.SETMORE_API_BASE_URL?.trim() ?? "";
  if (raw.length === 0) return SETMORE_DEFAULT_API_BASE;
  return raw.replace(/\/+$/, "");
}

const SETMORE_TOKEN_PATH = "/o/oauth2/token";
const SETMORE_SERVICES_PATH = "/bookingapi/services";
const SETMORE_STAFF_PATH = "/bookingapi/staffs";
const SETMORE_SLOTS_PATH = "/bookingapi/slots";
const SETMORE_APPOINTMENT_CREATE_PATH = "/bookingapi/appointment/create";
const SETMORE_APPOINTMENTS_PATH = "/bookingapi/appointments";
const SETMORE_CUSTOMER_CREATE_PATH = "/bookingapi/customer/create";

const SETMORE_REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_EXPIRY_SLACK_MS = 60_000;
const DEFAULT_TOKEN_TTL_S = 600;
const MAX_SLOT_DAYS = 14;
const SLOT_STEP_MS = 12 * 60 * 60 * 1000;

export class SetmoreApiError extends Error {
  constructor(
    public readonly code: "auth_failed" | "request_failed" | "upstream_timeout" | "upstream_unreachable",
    message: string,
    public readonly status?: number
  ) {
    super(message);
    this.name = "SetmoreApiError";
  }
}

type SetmoreFetch = (url: string, init: RequestInit) => Promise<Response>;

type SetmoreTokenConn = {
  id: string;
  business_id: string;
  refreshToken: string;
};

type CachedToken = { accessToken: string; expiresAtMs: number };
const tokenCache = new Map<string, CachedToken>();

export function clearSetmoreTokenCache(connectionId?: string): void {
  if (connectionId) tokenCache.delete(connectionId);
  else tokenCache.clear();
}

function resolveFetch(fetchImpl?: SetmoreFetch): SetmoreFetch {
  return fetchImpl ?? ((url, init) => fetch(url, init));
}

async function fetchWithTimeout(fetchImpl: SetmoreFetch, url: string, init: RequestInit): Promise<Response> {
  const ac = new AbortController();
  const timeout = setTimeout(() => ac.abort(), SETMORE_REQUEST_TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...init, signal: ac.signal });
  } catch (err) {
    const aborted = (err as Error)?.name === "AbortError";
    throw new SetmoreApiError(
      aborted ? "upstream_timeout" : "upstream_unreachable",
      aborted ? "Setmore API timed out" : "Setmore API unreachable"
    );
  } finally {
    clearTimeout(timeout);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readExpires(source: Record<string, unknown> | null): number | null {
  const raw = source?.expires_in ?? source?.expiresIn;
  return typeof raw === "number" && raw > 0 ? raw : null;
}

function readAccessToken(body: unknown): { token: string; expiresIn: number | null } | null {
  const root = asRecord(body);
  if (!root) return null;
  const data = asRecord(root.data);
  const nested = asRecord(data?.token);
  const layers: Array<Record<string, unknown> | null> = [nested, data, root];
  for (const layer of layers) {
    const token = str(layer?.access_token);
    if (token) return { token, expiresIn: readExpires(layer) ?? readExpires(data) ?? readExpires(root) };
  }
  return null;
}

/**
 * Exchange a refresh token for an access token. Saving a connection calls
 * this before the row is written, so a token Setmore rejects never lands.
 */
export async function exchangeSetmoreRefreshToken(
  refreshToken: string,
  fetchImpl?: SetmoreFetch
): Promise<{ accessToken: string; expiresIn: number | null }> {
  const fetchFn = resolveFetch(fetchImpl);
  const url = new URL(`${setmoreApiBase()}${SETMORE_TOKEN_PATH}`);
  url.searchParams.set("refreshToken", refreshToken);
  const res = await fetchWithTimeout(fetchFn, url.toString(), { method: "GET" });
  if (!res.ok) {
    throw new SetmoreApiError(
      res.status === 401 || res.status === 403 || res.status === 400 ? "auth_failed" : "request_failed",
      `Setmore token exchange failed (${res.status})`,
      res.status
    );
  }
  const body = await res.json().catch(() => null);
  const parsed = readAccessToken(body);
  if (!parsed) {
    throw new SetmoreApiError("auth_failed", "Setmore token exchange returned no access_token");
  }
  return { accessToken: parsed.token, expiresIn: parsed.expiresIn };
}

async function getSetmoreAccessToken(
  conn: SetmoreTokenConn,
  fetchImpl?: SetmoreFetch
): Promise<string> {
  const cached = tokenCache.get(conn.id);
  if (cached && cached.expiresAtMs - TOKEN_EXPIRY_SLACK_MS > Date.now()) {
    return cached.accessToken;
  }
  const exchanged = await exchangeSetmoreRefreshToken(conn.refreshToken, fetchImpl);
  tokenCache.set(conn.id, {
    accessToken: exchanged.accessToken,
    expiresAtMs: Date.now() + (exchanged.expiresIn ?? DEFAULT_TOKEN_TTL_S) * 1000
  });
  return exchanged.accessToken;
}

type SetmoreRequest = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
};

async function readJson(res: Response): Promise<unknown> {
  if (res.status === 204) return null;
  const text = await res.text().catch(() => "");
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function setmoreRequest(
  conn: SetmoreTokenConn,
  req: SetmoreRequest,
  fetchImpl?: SetmoreFetch,
  retrying = false
): Promise<unknown> {
  const fetchFn = resolveFetch(fetchImpl);
  const token = await getSetmoreAccessToken(conn, fetchFn);
  const url = new URL(`${setmoreApiBase()}${req.path}`);
  for (const [key, value] of Object.entries(req.query ?? {})) url.searchParams.set(key, value);
  const res = await fetchWithTimeout(fetchFn, url.toString(), {
    method: req.method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(req.body === undefined ? {} : { "Content-Type": "application/json" })
    },
    ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) })
  });
  if (res.status === 401 && !retrying) {
    tokenCache.delete(conn.id);
    return setmoreRequest(conn, req, fetchFn, true);
  }
  if (!res.ok) {
    logger.warn("setmore api call failed", {
      businessId: conn.business_id,
      path: req.path,
      status: res.status
    });
    throw new SetmoreApiError(
      res.status === 401 ? "auth_failed" : "request_failed",
      `Setmore API ${req.method} ${req.path} failed (${res.status})`,
      res.status
    );
  }
  return readJson(res);
}

function itemsOf(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) return payload.filter((item) => asRecord(item)).map((item) => item as Record<string, unknown>);
  const body = asRecord(payload);
  if (!body) return [];
  if (Array.isArray(body.data)) return body.data.filter((item) => asRecord(item)).map((item) => item as Record<string, unknown>);
  const data = asRecord(body.data);
  for (const key of ["services", "staffs", "staff", "slots", "appointments", "data"]) {
    const list = data?.[key] ?? body[key];
    if (Array.isArray(list)) {
      return list.filter((item) => asRecord(item) || typeof item === "string").map((item) =>
        typeof item === "string" ? { start_time: item } : (item as Record<string, unknown>)
      );
    }
  }
  if (Array.isArray(body.items)) {
    return body.items.filter((item) => asRecord(item)).map((item) => item as Record<string, unknown>);
  }
  return [];
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0 && Number.isFinite(Number(value))) return Number(value);
  return null;
}

export type SetmoreService = { key: string; name: string | null; durationMinutes: number | null };
export type SetmoreStaff = { key: string; name: string | null };

export async function listSetmoreServices(conn: SetmoreTokenConn, fetchImpl?: SetmoreFetch): Promise<SetmoreService[]> {
  const payload = await setmoreRequest(conn, { method: "GET", path: SETMORE_SERVICES_PATH }, fetchImpl);
  const services: SetmoreService[] = [];
  for (const item of itemsOf(payload)) {
    const key = str(item.key) ?? str(item.service_key) ?? str(item.id);
    if (!key) continue;
    services.push({
      key,
      name: str(item.service_name) ?? str(item.name),
      durationMinutes: num(item.duration) ?? num(item.duration_minutes)
    });
  }
  return services;
}

export async function listSetmoreStaff(conn: SetmoreTokenConn, fetchImpl?: SetmoreFetch): Promise<SetmoreStaff[]> {
  const payload = await setmoreRequest(conn, { method: "GET", path: SETMORE_STAFF_PATH }, fetchImpl);
  const staff: SetmoreStaff[] = [];
  for (const item of itemsOf(payload)) {
    const key = str(item.key) ?? str(item.staff_key) ?? str(item.id);
    if (!key) continue;
    const name = [str(item.first_name), str(item.last_name)].filter(Boolean).join(" ");
    staff.push({ key, name: name.length > 0 ? name : str(item.name) });
  }
  return staff;
}

function formatDay(ms: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(new Date(ms));
  } catch {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(new Date(ms));
  }
}

function daysInWindow(start: Date, end: Date, timeZone: string): string[] {
  const dates: string[] = [];
  const seen = new Set<string>();
  let cursor = start.getTime();
  const last = end.getTime();
  while (cursor < last && dates.length < MAX_SLOT_DAYS) {
    const key = formatDay(cursor, timeZone);
    if (!seen.has(key)) {
      seen.add(key);
      dates.push(key);
    }
    cursor += SLOT_STEP_MS;
  }
  // The 12-hour step can stop before a window that only spills a few hours
  // into the next local day. Ask for that last day too. The end is exclusive,
  // so the instant that still belongs to the window is one millisecond earlier.
  if (last > start.getTime() && dates.length < MAX_SLOT_DAYS) {
    const key = formatDay(last - 1, timeZone);
    if (!seen.has(key)) {
      seen.add(key);
      dates.push(key);
    }
  }
  return dates;
}

function slotStartIso(item: Record<string, unknown>): string | null {
  const raw = str(item.start_time) ?? str(item.start) ?? str(item.slot);
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export async function searchSetmoreSlots(
  conn: SetmoreTokenConn,
  args: {
    staffKey: string;
    serviceKey: string;
    windowStart: Date;
    windowEnd: Date;
    timeZone: string;
    durationMinutes: number;
  },
  fetchImpl?: SetmoreFetch
): Promise<Array<{ startIso: string; endIso: string }>> {
  const slots: Array<{ startIso: string; endIso: string }> = [];
  const startMs = args.windowStart.getTime();
  const endMs = args.windowEnd.getTime();
  for (const selectedDate of daysInWindow(args.windowStart, args.windowEnd, args.timeZone)) {
    const payload = await setmoreRequest(
      conn,
      {
        method: "POST",
        path: SETMORE_SLOTS_PATH,
        body: {
          staff_key: args.staffKey,
          service_key: args.serviceKey,
          selected_date: selectedDate
        }
      },
      fetchImpl
    );
    for (const item of itemsOf(payload)) {
      const startIso = slotStartIso(item);
      if (!startIso) continue;
      const ms = Date.parse(startIso);
      if (ms < startMs || ms >= endMs) continue;
      const endRaw = str(item.end_time) ?? str(item.end);
      const endMsParsed = endRaw ? Date.parse(endRaw) : NaN;
      slots.push({
        startIso,
        endIso: Number.isFinite(endMsParsed)
          ? new Date(endMsParsed).toISOString()
          : new Date(ms + args.durationMinutes * 60_000).toISOString()
      });
    }
  }
  slots.sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso));
  return slots;
}

function readKey(payload: unknown): string | null {
  const root = asRecord(payload);
  if (!root) return null;
  const data = asRecord(root.data);
  const nested = asRecord(data?.customer) ?? asRecord(data?.appointment) ?? asRecord(root.customer) ?? asRecord(root.appointment);
  const layers = [nested, data, root];
  for (const layer of layers) {
    const key = str(layer?.key) ?? str(layer?.customer_key) ?? str(layer?.appointment_key) ?? str(layer?.id);
    if (key) return key;
  }
  return null;
}

export async function createSetmoreCustomer(
  conn: SetmoreTokenConn,
  input: { firstName: string; lastName: string; email?: string | null; phone?: string | null },
  fetchImpl?: SetmoreFetch
): Promise<string> {
  const payload = await setmoreRequest(
    conn,
    {
      method: "POST",
      path: SETMORE_CUSTOMER_CREATE_PATH,
      body: {
        first_name: input.firstName,
        last_name: input.lastName,
        email_id: input.email?.trim() ?? "",
        cell_phone: input.phone?.trim() ?? ""
      }
    },
    fetchImpl
  );
  const key = readKey(payload);
  if (!key) throw new SetmoreApiError("request_failed", "Setmore customer create returned no key");
  return key;
}

export async function createSetmoreAppointment(
  conn: SetmoreTokenConn,
  input: {
    staffKey: string;
    serviceKey: string;
    customerKey: string;
    startIso: string;
    endIso: string;
    comment?: string | null;
  },
  fetchImpl?: SetmoreFetch
): Promise<string> {
  const payload = await setmoreRequest(
    conn,
    {
      method: "POST",
      path: SETMORE_APPOINTMENT_CREATE_PATH,
      body: {
        staff_key: input.staffKey,
        service_key: input.serviceKey,
        customer_key: input.customerKey,
        start_time: input.startIso,
        end_time: input.endIso,
        ...(input.comment ? { comment: input.comment } : {})
      }
    },
    fetchImpl
  );
  const key = readKey(payload);
  if (!key) throw new SetmoreApiError("request_failed", "Setmore appointment create returned no key");
  return key;
}

export async function rescheduleSetmoreAppointment(
  conn: SetmoreTokenConn,
  appointmentKey: string,
  input: { startIso: string; endIso: string; staffKey?: string | null; serviceKey?: string | null },
  fetchImpl?: SetmoreFetch
): Promise<void> {
  await setmoreRequest(
    conn,
    {
      method: "PUT",
      path: `${SETMORE_APPOINTMENTS_PATH}/${encodeURIComponent(appointmentKey)}`,
      body: {
        start_time: input.startIso,
        end_time: input.endIso,
        ...(input.staffKey ? { staff_key: input.staffKey } : {}),
        ...(input.serviceKey ? { service_key: input.serviceKey } : {})
      }
    },
    fetchImpl
  );
}

export async function cancelSetmoreAppointment(
  conn: SetmoreTokenConn,
  appointmentKey: string,
  fetchImpl?: SetmoreFetch
): Promise<void> {
  await setmoreRequest(
    conn,
    { method: "DELETE", path: `${SETMORE_APPOINTMENTS_PATH}/${encodeURIComponent(appointmentKey)}` },
    fetchImpl
  );
}

function isCancelled(item: Record<string, unknown>): boolean {
  const status = (str(item.status) ?? str(item.appointment_status) ?? "").toLowerCase();
  return status === "cancelled" || status === "canceled" || item.cancelled === true || item.canceled === true;
}

export async function listSetmoreBusyAppointments(
  conn: SetmoreTokenConn,
  windowStart: Date,
  windowEnd: Date,
  fetchImpl?: SetmoreFetch
): Promise<Array<{ start: Date; end: Date }>> {
  const payload = await setmoreRequest(
    conn,
    {
      method: "GET",
      path: SETMORE_APPOINTMENTS_PATH,
      query: {
        start_time: windowStart.toISOString(),
        end_time: windowEnd.toISOString()
      }
    },
    fetchImpl
  );
  const blocks: Array<{ start: Date; end: Date }> = [];
  for (const item of itemsOf(payload)) {
    if (isCancelled(item)) continue;
    const startIso = slotStartIso(item);
    const endRaw = str(item.end_time) ?? str(item.end);
    if (!startIso || !endRaw) continue;
    const endMs = Date.parse(endRaw);
    const startMs = Date.parse(startIso);
    if (!Number.isFinite(endMs) || endMs <= startMs) continue;
    if (startMs >= windowEnd.getTime() || endMs <= windowStart.getTime()) continue;
    blocks.push({ start: new Date(startMs), end: new Date(endMs) });
  }
  return blocks;
}
