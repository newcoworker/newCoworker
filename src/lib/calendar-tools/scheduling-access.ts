/**
 * Scheduling-platform calendars for the Bookings read/write card.
 *
 * Vagaro, Acuity, Cal.com, and Calendly are read with their own booking
 * APIs. The owner can exclude a non-booking account. They are not write
 * extras: a second scheduling platform would book the guest twice.
 */
import { getPublicAcuityConnection } from "@/lib/db/acuity-connections";
import { getPublicCalConnection } from "@/lib/db/cal-connections";
import { listCalendlyConnections } from "@/lib/db/calendly-connections";
import { getPublicVagaroConnection } from "@/lib/db/vagaro-connections";
import { calendarAccessRef, type CalendarAccessKind } from "@/lib/calendar-tools/calendar-access";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";

type SchedulingCalendarChoice = {
  ref: string;
  provider: "vagaro" | "acuity" | "cal" | "calendly";
  label: string;
  email: string | null;
  needsReauth: boolean;
  /** The precedence winner. The card keeps Read and Write locked on. */
  alwaysIncluded: boolean;
};

const LABELS: Record<SchedulingCalendarChoice["provider"], string> = {
  vagaro: "Vagaro",
  acuity: "Acuity",
  cal: "Cal.com",
  calendly: "Calendly"
};

export async function listSchedulingCalendarChoices(
  businessId: string
): Promise<SchedulingCalendarChoice[]> {
  const booking = await resolveCalendarConnection(businessId);
  const [vagaro, acuity, cal, calendly] = await Promise.all([
    getPublicVagaroConnection(businessId),
    getPublicAcuityConnection(businessId),
    getPublicCalConnection(businessId),
    listCalendlyConnections(businessId)
  ]);
  const choices: SchedulingCalendarChoice[] = [];
  const push = (
    provider: SchedulingCalendarChoice["provider"],
    id: string,
    email: string | null,
    needsReauth: boolean,
    active: boolean
  ) => {
    if (!active) return;
    const ref = calendarAccessRef(provider as CalendarAccessKind, id);
    const isBooking =
      booking?.provider === provider && booking.connectionId.toLowerCase() === id.toLowerCase();
    const trimmed = email?.trim() ? email.trim() : null;
    choices.push({
      ref,
      provider,
      label: trimmed ? `${LABELS[provider]}: ${trimmed}` : LABELS[provider],
      email: trimmed,
      needsReauth,
      alwaysIncluded: isBooking
    });
  };
  if (vagaro) push("vagaro", vagaro.id, null, vagaro.needs_reauth === true, vagaro.is_active !== false);
  if (acuity) push("acuity", acuity.id, null, acuity.needs_reauth === true, acuity.is_active !== false);
  if (cal) {
    push(
      "cal",
      cal.id,
      cal.account_email ?? cal.account_name ?? cal.username,
      cal.needs_reauth === true,
      cal.is_active !== false
    );
  }
  for (const row of calendly) {
    push("calendly", row.id, row.account_email, row.needs_reauth === true, row.is_active !== false);
  }
  return choices;
}
