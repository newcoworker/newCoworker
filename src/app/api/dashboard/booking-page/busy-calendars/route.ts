/**
 * Which connected accounts block booking open times, besides the booking
 * account itself.
 *
 * GET  /api/dashboard/booking-page/busy-calendars?businessId=<uuid>
 *        → { provider, accountEmail, accounts, writeCalendarId,
 *            accountWarnings, staleAccounts }
 * PUT  same URL, body { connectionRefs: string[] }
 *
 * `connectionRefs` are Integrations accounts already connected. Each one
 * is read with its own token. The booking account is always included and
 * is not stored.
 *
 * Bookings keep writing to the shared write calendar.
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
import { readSelectedConnectionPrimaryBusy } from "@/lib/calendar-tools/busy-source-read";
import {
  BUSY_SOURCE_REF_MAX,
  normalizeBusySourceRefsForSave
} from "@/lib/calendar-tools/busy-sources";
import {
  listBusySourceAccounts,
  listSelectedBusyConnections,
  saveBusySourceRefs
} from "@/lib/calendar-tools/busy-source-store";

export const dynamic = "force-dynamic";

const READ_RATE = { interval: 60 * 1000, maxRequests: 60 };
const WRITE_RATE = { interval: 60 * 1000, maxRequests: 20 };

const querySchema = z.object({ businessId: z.string().uuid() });

const putSchema = z.object({
  connectionRefs: z.array(z.string()).max(BUSY_SOURCE_REF_MAX + 5)
});

async function authedBusinessId(request: Request): Promise<string> {
  const user = await getAuthUser();
  if (!user) throw Object.assign(new Error("Authentication required"), { status: 401 });
  const url = new URL(request.url);
  const { businessId } = querySchema.parse({ businessId: url.searchParams.get("businessId") });
  if (!user.isAdmin) await requireBusinessRole(businessId, "manage_settings");
  return businessId;
}

function validationMessage(detail: "invalid_connection" | "too_many_accounts"): string {
  if (detail === "too_many_accounts") return "Ten connected accounts is the limit.";
  return "That account is not a connected calendar.";
}

type AccountWarning = { ref: string; reason: "unreadable" };

type AccountProbe = { warnings: AccountWarning[]; stale: boolean };

async function probeSelectedAccounts(
  businessId: string,
  booking: { provider: string; connectionId: string; providerConfigKey: string } | null
): Promise<AccountProbe> {
  if (!booking) return { warnings: [], stale: false };
  const { connections, stale } = await listSelectedBusyConnections(businessId, booking);
  if (connections.length === 0) return { warnings: [], stale };
  const now = new Date();
  const windowEnd = new Date(now.getTime() + 60 * 60 * 1000);
  const warnings: AccountWarning[] = [];
  await Promise.all(
    connections.map(async (link) => {
      try {
        const read = await readSelectedConnectionPrimaryBusy(businessId, link, now, windowEnd);
        if (!read || !read.complete) warnings.push({ ref: link.ref, reason: "unreadable" });
      } catch (err) {
        logger.warn("busy-calendars: selected account probe failed", {
          businessId,
          ref: link.ref,
          error: err instanceof Error ? err.message : String(err)
        });
        warnings.push({ ref: link.ref, reason: "unreadable" });
      }
    })
  );
  return { warnings, stale };
}

async function busyCalendarPayload(businessId: string, probe: AccountProbe) {
  const conn = await resolveCalendarConnection(businessId);
  const [listed, shared] = await Promise.all([
    listBusySourceAccounts(businessId),
    getSharedCalendar(businessId)
  ]);
  const bookingAccount = listed.accounts.find((account) => account.alwaysIncluded) ?? null;
  return {
    provider: conn?.provider ?? null,
    accountEmail: bookingAccount?.email ?? null,
    accounts: listed.accounts,
    accountWarnings: probe.warnings,
    staleAccounts: probe.stale,
    writeCalendarId: shared?.calendarId ?? null
  };
}

export async function GET(request: Request) {
  try {
    const businessId = await authedBusinessId(request);
    const limiter = rateLimit(`booking-busy-calendars-read:${businessId}`, READ_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, please wait a moment.", 429);
    }

    const conn = await resolveCalendarConnection(businessId);
    const probe = await probeSelectedAccounts(businessId, conn);
    return successResponse(await busyCalendarPayload(businessId, probe));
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
      const issues = parsed.error.issues;
      if (issues.some((issue) => issue.code === "too_big" && issue.path[0] === "connectionRefs")) {
        return errorResponse("VALIDATION_ERROR", validationMessage("too_many_accounts"));
      }
      return errorResponse("VALIDATION_ERROR", validationMessage("invalid_connection"));
    }

    const conn = await resolveCalendarConnection(businessId);
    const listed = await listBusySourceAccounts(businessId);
    const selectable = new Set(
      listed.accounts.filter((account) => !account.alwaysIncluded).map((account) => account.ref)
    );
    const normalized = normalizeBusySourceRefsForSave(parsed.data.connectionRefs, selectable);
    if (!normalized.ok) {
      return errorResponse(
        "VALIDATION_ERROR",
        validationMessage(normalized.detail === "too_many" ? "too_many_accounts" : "invalid_connection")
      );
    }
    const saved = await saveBusySourceRefs(businessId, normalized.refs);
    if (!saved.ok) {
      return errorResponse("NOT_FOUND", "Open Bookings once, then try again.");
    }

    const probe = await probeSelectedAccounts(businessId, conn);
    return successResponse(await busyCalendarPayload(businessId, probe));
  } catch (error) {
    return handleRouteError(error);
  }
}
