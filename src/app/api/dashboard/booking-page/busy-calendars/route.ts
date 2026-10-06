/**
 * Extra Google calendars that block booking availability.
 *
 * GET  /api/dashboard/booking-page/busy-calendars?businessId=<uuid>
 *        → { provider, accountEmail, calendarIds, writeCalendarId, busyAccounts }
 * PUT  same URL, body { calendarIds: string[] }
 *        → the saved list, plus a freeBusy probe so the owner can see when
 *          a pasted calendar is not shared with the booking account.
 * DELETE same URL, body { id }
 *        → disconnect one busy-source Google account.
 *
 * Bookings keep writing to the shared write calendar. This list only
 * adds calendars whose busy time is subtracted from open slots.
 *
 * Auth matches the Bookings page: getAuthUser + manage_settings.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { logger } from "@/lib/logger";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { getSharedCalendar } from "@/lib/calendar-tools/shared-calendar";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import {
  BUSY_CALENDAR_LIST_MAX,
  freeBusyCalendarWarnings,
  normalizeBusyCalendarIdsForSave,
  type BusyCalendarWarning,
  type FreeBusyCalendarEntry
} from "@/lib/calendar-tools/busy-calendars";
import {
  readGoogleBusyCalendarConfig,
  saveExtraBusyCalendarIds
} from "@/lib/calendar-tools/busy-calendar-store";
import {
  disconnectGoogleBusySource,
  listGoogleBusySources,
  probeGoogleBusySource
} from "@/lib/calendar-tools/busy-google-accounts";
import { connectionInUseMessage } from "@/lib/ai-flows/mailbox-steps";

export const dynamic = "force-dynamic";

const READ_RATE = { interval: 60 * 1000, maxRequests: 60 };
const WRITE_RATE = { interval: 60 * 1000, maxRequests: 20 };

const querySchema = z.object({ businessId: z.string().uuid() });

const putSchema = z.object({
  calendarIds: z.array(z.unknown()).max(BUSY_CALENDAR_LIST_MAX + 5)
});

const deleteSchema = z.object({
  id: z.string().uuid()
});

async function busyAccountsFor(businessId: string) {
  const sources = await listGoogleBusySources(businessId);
  return Promise.all(
    sources.map(async (source) => ({
      id: source.id,
      email: source.email,
      status: await probeGoogleBusySource(businessId, source)
    }))
  );
}

async function authedBusinessId(request: Request): Promise<string> {
  const user = await getAuthUser();
  if (!user) throw Object.assign(new Error("Authentication required"), { status: 401 });
  const url = new URL(request.url);
  const { businessId } = querySchema.parse({ businessId: url.searchParams.get("businessId") });
  if (!user.isAdmin) await requireBusinessRole(businessId, "manage_settings");
  return businessId;
}

function validationMessage(detail: "invalid_calendar_id" | "too_many"): string {
  return detail === "too_many"
    ? "Ten extra calendars is the limit."
    : "That calendar id is not valid.";
}

async function probeExtraCalendars(
  businessId: string,
  conn: { connectionId: string; providerConfigKey: string },
  ids: string[]
): Promise<{ warnings: BusyCalendarWarning[]; accessCheck: "ok" | "unavailable" }> {
  if (ids.length === 0) return { warnings: [], accessCheck: "ok" };
  try {
    const now = new Date();
    const res = await workspaceProxyForBusiness(
      businessId,
      { connectionId: conn.connectionId, providerConfigKey: conn.providerConfigKey },
      {
        endpoint: "/calendar/v3/freeBusy",
        method: "POST",
        data: {
          timeMin: now.toISOString(),
          timeMax: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
          items: ids.map((id) => ({ id }))
        }
      }
    );
    if (!res) return { warnings: [], accessCheck: "unavailable" };
    const data = (res.data ?? null) as { calendars?: Record<string, FreeBusyCalendarEntry> } | null;
    return {
      warnings: freeBusyCalendarWarnings(data?.calendars, ids),
      accessCheck: "ok"
    };
  } catch (err) {
    logger.warn("busy-calendars: access probe failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { warnings: [], accessCheck: "unavailable" };
  }
}

export async function GET(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const limiter = rateLimit(`booking-busy-calendars-read:${businessId}`, READ_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please wait a moment.", 429);
    }

    const conn = await resolveCalendarConnection(businessId);
    if (!conn || conn.provider !== "google") {
      return successResponse({
        provider: conn?.provider ?? null,
        accountEmail: null,
        calendarIds: [],
        writeCalendarId: null,
        busyAccounts: []
      });
    }

    const [config, shared, busyAccounts] = await Promise.all([
      readGoogleBusyCalendarConfig(businessId, conn),
      getSharedCalendar(businessId),
      busyAccountsFor(businessId)
    ]);
    return successResponse({
      provider: "google",
      accountEmail: config.accountEmail,
      calendarIds: config.extraIds,
      writeCalendarId: shared?.calendarId ?? null,
      busyAccounts
    });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PUT(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const limiter = rateLimit(`booking-busy-calendars-write:${businessId}`, WRITE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please wait a moment.", 429);
    }

    const parsed = putSchema.safeParse(await request.json());
    if (!parsed.success) {
      const tooLong = parsed.error.issues.some((issue) => issue.code === "too_big");
      return errorResponse(
        "VALIDATION_ERROR",
        validationMessage(tooLong ? "too_many" : "invalid_calendar_id")
      );
    }
    const normalized = normalizeBusyCalendarIdsForSave(parsed.data.calendarIds);
    if (!normalized.ok) {
      return errorResponse("VALIDATION_ERROR", validationMessage(normalized.detail));
    }

    const conn = await resolveCalendarConnection(businessId);
    if (!conn || conn.provider !== "google") {
      return errorResponse(
        "VALIDATION_ERROR",
        "Extra busy calendars are available for a connected Google calendar."
      );
    }

    const saved = await saveExtraBusyCalendarIds(businessId, conn, normalized.ids);
    if (!saved.ok) {
      return errorResponse("NOT_FOUND", "Connect a Google calendar first.");
    }

    const [config, shared, probe, busyAccounts] = await Promise.all([
      readGoogleBusyCalendarConfig(businessId, conn),
      getSharedCalendar(businessId),
      probeExtraCalendars(businessId, conn, normalized.ids),
      busyAccountsFor(businessId)
    ]);
    return successResponse({
      provider: "google",
      accountEmail: config.accountEmail,
      calendarIds: normalized.ids,
      writeCalendarId: shared?.calendarId ?? null,
      warnings: probe.warnings,
      accessCheck: probe.accessCheck,
      busyAccounts
    });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const limiter = rateLimit(`booking-busy-calendars-write:${businessId}`, WRITE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please wait a moment.", 429);
    }

    const parsed = deleteSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return errorResponse("VALIDATION_ERROR", "That Google account was not found.");
    }

    const removed = await disconnectGoogleBusySource(businessId, parsed.data.id);
    if (!removed.ok && removed.detail === "in_use") {
      return errorResponse("CONFLICT", connectionInUseMessage(removed.flows), 409);
    }
    if (!removed.ok && removed.detail === "not_busy_source") {
      return errorResponse(
        "VALIDATION_ERROR",
        "That account is the booking connection. Disconnect it from Integrations."
      );
    }
    if (!removed.ok) {
      return errorResponse("NOT_FOUND", "That Google account is not connected for busy times.");
    }
    return successResponse({ deleted: true });
  } catch (error) {
    return handleRouteError(error);
  }
}
