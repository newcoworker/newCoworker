/**
 * Which calendars the coworker reads, and which extra calendars also
 * receive a copy of a new booking.
 *
 * GET  /api/dashboard/booking-page/busy-calendars?businessId=<uuid>
 * PUT  same URL, body { readExclusions: string[], writeExtras: string[] }
 *
 * Read defaults to every connected calendar. Write defaults to the
 * booking calendar. The booking calendar cannot be excluded and cannot
 * be removed from writes.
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
  CALENDAR_ACCESS_REF_MAX,
  normalizeCalendarAccessRefsForSave
} from "@/lib/calendar-tools/calendar-access";
import {
  ensureCalendarAccess,
  listBusySourceAccounts,
  listSelectedBusyConnections,
  saveCalendarAccess
} from "@/lib/calendar-tools/busy-source-store";
import { listSchedulingCalendarChoices } from "@/lib/calendar-tools/scheduling-access";

export const dynamic = "force-dynamic";

const READ_RATE = { interval: 60 * 1000, maxRequests: 60 };
const WRITE_RATE = { interval: 60 * 1000, maxRequests: 20 };

const querySchema = z.object({ businessId: z.string().uuid() });

const putSchema = z.object({
  readExclusions: z.array(z.string()).max(CALENDAR_ACCESS_REF_MAX + 5),
  writeExtras: z.array(z.string()).max(CALENDAR_ACCESS_REF_MAX + 5)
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
  if (detail === "too_many_accounts") return "30 connected accounts is the limit.";
  return "That account is not a connected calendar.";
}

type AccountWarning = { ref: string; reason: "unreadable" };

type AccountProbe = { warnings: AccountWarning[]; stale: boolean };

type AccountView = {
  ref: string;
  provider: string;
  label: string;
  email: string | null;
  alwaysIncluded: boolean;
  selected: boolean;
  write: boolean;
  canWrite: boolean;
  needsReauth: boolean;
};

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

async function accountViews(businessId: string): Promise<{
  accounts: AccountView[];
  accountEmail: string | null;
}> {
  const [listed, scheduling, policy] = await Promise.all([
    listBusySourceAccounts(businessId),
    listSchedulingCalendarChoices(businessId),
    ensureCalendarAccess(businessId)
  ]);
  const writes = new Set(policy.writeExtras);
  const excluded = new Set(policy.readExclusions);
  const bookingAccount = listed.accounts.find((account) => account.alwaysIncluded) ?? null;
  const accounts: AccountView[] = [
    ...listed.accounts.map((account) => ({
      ref: account.ref,
      provider: account.provider,
      label: account.label,
      email: account.email,
      alwaysIncluded: account.alwaysIncluded,
      selected: account.selected,
      write: account.alwaysIncluded || writes.has(account.ref),
      canWrite: !account.alwaysIncluded,
      needsReauth: account.needsReauth
    })),
    ...scheduling.map((account) => ({
      ref: account.ref,
      provider: account.provider,
      label: account.label,
      email: account.email,
      alwaysIncluded: account.alwaysIncluded,
      selected: account.alwaysIncluded || !excluded.has(account.ref),
      write: account.alwaysIncluded,
      canWrite: false,
      needsReauth: account.needsReauth
    }))
  ];
  return { accounts, accountEmail: bookingAccount?.email ?? null };
}

async function busyCalendarPayload(businessId: string, probe: AccountProbe) {
  const conn = await resolveCalendarConnection(businessId);
  const [views, shared] = await Promise.all([
    accountViews(businessId),
    getSharedCalendar(businessId)
  ]);
  return {
    provider: conn?.provider ?? null,
    accountEmail: views.accountEmail,
    accounts: views.accounts,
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
      if (issues.some((issue) => issue.code === "too_big")) {
        return errorResponse("VALIDATION_ERROR", validationMessage("too_many_accounts"));
      }
      return errorResponse("VALIDATION_ERROR", validationMessage("invalid_connection"));
    }

    const views = await accountViews(businessId);
    const exclusionAllowed = new Set(
      views.accounts.filter((account) => !account.alwaysIncluded).map((account) => account.ref)
    );
    const writeAllowed = new Set(
      views.accounts.filter((account) => account.canWrite).map((account) => account.ref)
    );
    const exclusions = normalizeCalendarAccessRefsForSave(
      parsed.data.readExclusions,
      exclusionAllowed
    );
    if (!exclusions.ok) {
      return errorResponse(
        "VALIDATION_ERROR",
        validationMessage(exclusions.detail === "too_many" ? "too_many_accounts" : "invalid_connection")
      );
    }
    const extras = normalizeCalendarAccessRefsForSave(parsed.data.writeExtras, writeAllowed);
    if (!extras.ok) {
      return errorResponse(
        "VALIDATION_ERROR",
        validationMessage(extras.detail === "too_many" ? "too_many_accounts" : "invalid_connection")
      );
    }
    // Writing a calendar implies reading it.
    const extraSet = new Set(extras.refs);
    const readExclusions = exclusions.refs.filter((ref) => !extraSet.has(ref));
    const saved = await saveCalendarAccess(businessId, {
      readExclusions,
      writeExtras: extras.refs
    });
    if (!saved.ok) {
      return errorResponse("NOT_FOUND", "Open Bookings once, then try again.");
    }

    const conn = await resolveCalendarConnection(businessId);
    const probe = await probeSelectedAccounts(businessId, conn);
    return successResponse(await busyCalendarPayload(businessId, probe));
  } catch (error) {
    return handleRouteError(error);
  }
}
