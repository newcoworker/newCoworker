/**
 * Setmore Pro cores for the calendar tools.
 *
 * A connected account books a real appointment. The owner's default service
 * and staff win, then the model's service id, then the closest duration and
 * the first staff member. Auth failures surface as setmore_auth_failed.
 * There is no needs_reauth column on this table: the owner pastes a new
 * refresh token to recover. Transport failures throw and handlers map them
 * to the usual calendar_lookup_failed / calendar_book_failed details.
 */
import type { CalendarToolResult } from "@/lib/calendar-tools/handlers";
import { getActiveSetmoreConnection, type SetmoreConnectionRow } from "@/lib/db/setmore-connections";
import {
  createSetmoreAppointment,
  createSetmoreCustomer,
  cancelSetmoreAppointment,
  listSetmoreServices,
  listSetmoreStaff,
  rescheduleSetmoreAppointment,
  searchSetmoreSlots,
  SetmoreApiError,
  type SetmoreService,
  type SetmoreStaff
} from "@/lib/setmore/client";

const MAX_SLOTS = 3;

function authOrDisabled(err: unknown): CalendarToolResult | null {
  if (!(err instanceof SetmoreApiError)) return null;
  if (err.code === "auth_failed") return { ok: false, detail: "setmore_auth_failed" };
  if (err.code === "disabled") return { ok: false, detail: "calendar_not_connected" };
  return null;
}

function splitName(name: string): { firstName: string; lastName: string } {
  const trimmed = name.trim();
  const space = trimmed.indexOf(" ");
  if (space === -1) return { firstName: trimmed || "Guest", lastName: "Customer" };
  return { firstName: trimmed.slice(0, space), lastName: trimmed.slice(space + 1) };
}

async function resolveService(
  conn: SetmoreConnectionRow,
  explicit: string | undefined,
  durationMinutes: number
): Promise<SetmoreService | "no_services"> {
  const pinned = explicit?.trim() || conn.default_service_key;
  if (pinned) return { key: pinned, name: null, durationMinutes: null };
  const services = await listSetmoreServices(conn);
  if (services.length === 0) return "no_services";
  let best = services[0];
  for (const candidate of services.slice(1)) {
    const bestGap = Math.abs((best.durationMinutes ?? durationMinutes) - durationMinutes);
    const gap = Math.abs((candidate.durationMinutes ?? durationMinutes) - durationMinutes);
    if (gap < bestGap) best = candidate;
  }
  return best;
}

async function resolveStaff(conn: SetmoreConnectionRow): Promise<SetmoreStaff | "no_staff"> {
  const pinned = conn.default_staff_key?.trim();
  if (pinned) return { key: pinned, name: null };
  const staff = await listSetmoreStaff(conn);
  return staff[0] ?? "no_staff";
}

export async function findSetmoreSlots(
  businessId: string,
  args: {
    windowStart: Date;
    windowEnd: Date;
    durationMinutes: number;
    purpose?: string;
    serviceId?: string;
    timezone: string;
  }
): Promise<CalendarToolResult> {
  const conn = await getActiveSetmoreConnection(businessId);
  if (!conn) return { ok: false, detail: "calendar_not_connected" };
  try {
    const service = await resolveService(conn, args.serviceId, args.durationMinutes);
    if (service === "no_services") return { ok: false, detail: "setmore_no_services" };
    const staff = await resolveStaff(conn);
    if (staff === "no_staff") return { ok: false, detail: "setmore_no_staff" };
    const startMs = Math.max(args.windowStart.getTime(), Date.now());
    const endMs = args.windowEnd.getTime();
    if (endMs <= startMs) return { ok: false, detail: "invalid_window" };
    const found = await searchSetmoreSlots(conn, {
      staffKey: staff.key,
      serviceKey: service.key,
      windowStart: new Date(startMs),
      windowEnd: new Date(endMs),
      timeZone: args.timezone,
      durationMinutes: service.durationMinutes ?? args.durationMinutes
    });
    return {
      ok: true,
      data: {
        slots: found.slice(0, MAX_SLOTS),
        timezone: args.timezone,
        purpose: args.purpose ?? null,
        durationMinutes: service.durationMinutes ?? args.durationMinutes,
        provider: "setmore",
        serviceId: service.key,
        serviceName: service.name,
        staffKey: staff.key
      }
    };
  } catch (err) {
    const known = authOrDisabled(err);
    if (known) return known;
    throw err;
  }
}

export async function bookSetmoreAppointment(
  businessId: string,
  args: {
    startIso: string;
    endIso: string;
    summary: string;
    attendeeName: string;
    attendeeEmail?: string;
    attendeePhone?: string;
    notes?: string;
    serviceId?: string;
  },
  fallbackPhone?: string | null
): Promise<CalendarToolResult> {
  const conn = await getActiveSetmoreConnection(businessId);
  if (!conn) return { ok: false, detail: "calendar_not_connected" };
  try {
    const requestedMinutes = Math.max(
      1,
      Math.round((new Date(args.endIso).getTime() - new Date(args.startIso).getTime()) / 60_000)
    );
    const service = await resolveService(conn, args.serviceId, requestedMinutes);
    if (service === "no_services") return { ok: false, detail: "setmore_no_services" };
    const staff = await resolveStaff(conn);
    if (staff === "no_staff") return { ok: false, detail: "setmore_no_staff" };
    const person = splitName(args.attendeeName);
    const customerKey = await createSetmoreCustomer(conn, {
      firstName: person.firstName,
      lastName: person.lastName,
      email: args.attendeeEmail ?? null,
      phone: args.attendeePhone ?? fallbackPhone ?? null
    });
    const comment = [args.summary, args.notes ?? ""].map((line) => line.trim()).filter((line) => line.length > 0).join("\n");
    const appointmentKey = await createSetmoreAppointment(conn, {
      staffKey: staff.key,
      serviceKey: service.key,
      customerKey,
      startIso: new Date(args.startIso).toISOString(),
      endIso: new Date(args.endIso).toISOString(),
      comment
    });
    return {
      ok: true,
      data: {
        eventId: appointmentKey,
        htmlLink: null,
        provider: "setmore",
        calendar: "setmore",
        serviceId: service.key,
        serviceName: service.name
      }
    };
  } catch (err) {
    const known = authOrDisabled(err);
    if (known) return known;
    throw err;
  }
}

export async function rescheduleSetmoreAppointmentForBusiness(
  businessId: string,
  appointmentId: string,
  newStartIso: string,
  newEndIso: string
): Promise<CalendarToolResult> {
  const conn = await getActiveSetmoreConnection(businessId);
  if (!conn) return { ok: false, detail: "calendar_not_connected" };
  try {
    // Time only. Sending the owner's current defaults would move a visit that
    // was booked with a different service or staff member onto those defaults.
    await rescheduleSetmoreAppointment(conn, appointmentId, {
      startIso: new Date(newStartIso).toISOString(),
      endIso: new Date(newEndIso).toISOString()
    });
    return {
      ok: true,
      data: {
        eventId: appointmentId,
        provider: "setmore",
        startIso: new Date(newStartIso).toISOString(),
        endIso: new Date(newEndIso).toISOString(),
        rescheduled: true
      }
    };
  } catch (err) {
    const known = authOrDisabled(err);
    if (known) return known;
    throw err;
  }
}

export async function cancelSetmoreAppointmentForBusiness(
  businessId: string,
  appointmentId: string
): Promise<CalendarToolResult> {
  const conn = await getActiveSetmoreConnection(businessId);
  if (!conn) return { ok: false, detail: "calendar_not_connected" };
  try {
    await cancelSetmoreAppointment(conn, appointmentId);
    return { ok: true, data: { eventId: appointmentId, provider: "setmore", cancelled: true } };
  } catch (err) {
    const known = authOrDisabled(err);
    if (known) return known;
    throw err;
  }
}
