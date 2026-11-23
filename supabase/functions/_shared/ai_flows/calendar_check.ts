/**
 * What a check_calendar step writes onto the run.
 *
 * "yes" stamps the same booking-gate vars the worker's pre-send check
 * uses, so later texts, emails, and AI calls are skipped (and an
 * appointment_booked goal is jumped to) without every later step needing
 * its own condition. A "no" leaves that gate alone so the 15-minute
 * refresh can still catch a booking made after this step.
 *
 * Real email, phone, and name are copied onto the conventional lead_*
 * vars when those are empty. A holiday-list flow that extracted
 * subscriber_phone still gets seen by the gate's later refresh.
 */
import { isEmptyPhoneValue } from "../contact_key.ts";
import { isPlaceholderLeadName } from "./engine.ts";

/** ISO timestamp of the last pre-send booking answer. */
export const BOOKING_PRECHECK_STAMP_VAR = "__booking_precheck";
/** "1" when that answer found an upcoming booking. */
export const BOOKING_PRECHECK_BOOKED_VAR = "__booking_precheck_booked";

export const CALENDAR_CHECK_YES = "yes";
export const CALENDAR_CHECK_NO = "no";

/**
 * A lead field holding no value: blank, a non-string, or one of the
 * extractors' no-value spellings (the shared EMPTY_PHONE_VALUES set, so a
 * lead_phone of "n/a" no longer blocks a real phone from the calendar
 * check the way "none" already did not).
 */
function blank(value: unknown): boolean {
  return isEmptyPhoneValue(value);
}

export function applyCalendarCheckResult(
  vars: Record<string, unknown>,
  input: {
    saveAs: string;
    scheduled: boolean;
    email: string;
    phone: string;
    name: string;
    nowIso: string;
  }
): void {
  vars[input.saveAs] = input.scheduled ? CALENDAR_CHECK_YES : CALENDAR_CHECK_NO;
  if (input.scheduled) {
    vars[BOOKING_PRECHECK_BOOKED_VAR] = "1";
    vars[BOOKING_PRECHECK_STAMP_VAR] = input.nowIso;
  }
  const email = input.email.trim().toLowerCase();
  if (blank(vars.lead_email) && email.includes("@")) vars.lead_email = email;
  const phone = input.phone.trim();
  if (blank(vars.lead_phone) && /\d/.test(phone)) vars.lead_phone = phone;
  const name = input.name.trim();
  if (blank(vars.lead_name) && name && !isPlaceholderLeadName(name)) vars.lead_name = name;
}
