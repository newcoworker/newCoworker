/**
 * "Does this person already have something on a calendar we read?"
 *
 * Shared by the check_calendar flow step. Looks across every Google,
 * Outlook, and CalDAV calendar the business reads, the same search the
 * pre-send booking gate uses. Scheduling-platform bookings (Cal.com,
 * Calendly) are still the gate's job: this answers the calendar half,
 * which is what sees an appointment typed straight onto the owner's
 * Google calendar.
 *
 * Fails open. A search that throws, or a lead with no email, phone, or
 * real name, answers "not scheduled" so outreach is not blocked by a
 * calendar outage or an empty form.
 */
import { isPlaceholderLeadName } from "../../../supabase/functions/_shared/ai_flows/engine";
import {
  searchWorkspaceCalendars,
  type CalendarEventSearch
} from "@/lib/calendar-tools/event-search";

/** Brett's rule, and the booking page default when no "book up to" is set. */
const CALENDAR_CHECK_DEFAULT_DAYS = 14;
export const CALENDAR_CHECK_MAX_DAYS = 60;

export type CalendarCheckQuery = {
  email?: string | null;
  phone?: string | null;
  name?: string | null;
  days?: number;
};

export type CalendarCheckAnswer = {
  scheduled: boolean;
  reason: "scheduled" | "clear" | "no_identifiers" | "search_failed";
};

function clampCalendarCheckDays(days: number | undefined): number {
  if (days === undefined || !Number.isFinite(days)) return CALENDAR_CHECK_DEFAULT_DAYS;
  return Math.min(CALENDAR_CHECK_MAX_DAYS, Math.max(1, Math.round(days)));
}

function usableEmail(raw: string | null | undefined): string | null {
  const email = (raw ?? "").trim().toLowerCase();
  return email.includes("@") ? email : null;
}

function usablePhone(raw: string | null | undefined): string | null {
  const phone = (raw ?? "").trim();
  if (!/\d/.test(phone)) return null;
  return phone;
}

function usableName(raw: string | null | undefined): string | null {
  const name = (raw ?? "").trim();
  if (!name || isPlaceholderLeadName(name)) return null;
  return name;
}

export async function calendarCheckForLead(
  businessId: string,
  query: CalendarCheckQuery,
  deps?: {
    search?: (
      businessId: string,
      input: {
        email: string | null;
        phone: string | null;
        name: string | null;
        days: number;
      }
    ) => Promise<CalendarEventSearch>;
  }
): Promise<CalendarCheckAnswer> {
  const email = usableEmail(query.email);
  const phone = usablePhone(query.phone);
  const name = usableName(query.name);
  if (!email && !phone && !name) return { scheduled: false, reason: "no_identifiers" };
  const days = clampCalendarCheckDays(query.days);
  try {
    const search =
      deps?.search ??
      ((id: string, input: Parameters<typeof searchWorkspaceCalendars>[1]) =>
        searchWorkspaceCalendars(id, input, { useSnapshot: true }));
    const found = await search(businessId, { email, phone, name, days });
    return found.events.length > 0
      ? { scheduled: true, reason: "scheduled" }
      : { scheduled: false, reason: "clear" };
  } catch {
    return { scheduled: false, reason: "search_failed" };
  }
}
