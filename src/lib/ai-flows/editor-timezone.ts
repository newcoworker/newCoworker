/**
 * Timezone written into a flow when the editor enables a window that does
 * not already have one. Never the browser zone: an owner in Phoenix editing
 * a Toronto business must not stamp America/Phoenix onto that tenant.
 *
 * Order: the business's own `businesses.timezone`, then the flow's
 * `timeWindow.timezone`, then `FLOW_TIMEZONE_LAST_RESORT`. A zone already
 * stored on the flow is left alone (`savedOrEditorTimezone`).
 */
import { FLOW_TIMEZONE_LAST_RESORT } from "../../../supabase/functions/_shared/flow_timezone_fallback";

export { FLOW_TIMEZONE_LAST_RESORT };

export type FlowEditorTimezoneInput = {
  businessTimezone?: string | null;
  /** The flow's own timeWindow.timezone, when one is already set. */
  timeWindowTimezone?: string | null;
};

/** Blank and non-strings are "no zone". A trimmed IANA name is kept as written. */
export function normalizeBusinessTimezone(zone: string | null | undefined): string | null {
  if (typeof zone !== "string") return null;
  const trimmed = zone.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveFlowEditorTimezone(input: FlowEditorTimezoneInput = {}): string {
  const business = normalizeBusinessTimezone(input.businessTimezone);
  if (business) return business;
  const windowZone = normalizeBusinessTimezone(input.timeWindowTimezone);
  if (windowZone) return windowZone;
  return FLOW_TIMEZONE_LAST_RESORT;
}

/**
 * A timezone already stored on the flow wins, including America/Phoenix on a
 * tenant that actually saved it. Only a missing zone takes the editor default.
 */
export function savedOrEditorTimezone(
  saved: string | null | undefined,
  input: FlowEditorTimezoneInput = {}
): string {
  const existing = normalizeBusinessTimezone(saved);
  if (existing) return existing;
  return resolveFlowEditorTimezone(input);
}

/** Quiet hours written when the editor turns that checkbox on. */
export function defaultEnabledQuietHours(input: FlowEditorTimezoneInput = {}): {
  timezone: string;
  noSendAfter: string;
  resumeAt: string;
} {
  return {
    timezone: resolveFlowEditorTimezone(input),
    noSendAfter: "22:00",
    resumeAt: "08:30"
  };
}

/** Offer window written when the editor turns that checkbox on. */
export function defaultEnabledOfferWindow(input: FlowEditorTimezoneInput = {}): {
  timezone: string;
  quietStart: string;
  quietEnd: string;
  graceMinutes: number;
} {
  return {
    timezone: resolveFlowEditorTimezone(input),
    quietStart: "21:00",
    quietEnd: "08:30",
    graceMinutes: 10
  };
}

/** Flow-level business-hours gate written when that checkbox is turned on. */
export function defaultEnabledTimeWindow(input: FlowEditorTimezoneInput = {}): {
  timezone: string;
  start: string;
  end: string;
} {
  return {
    timezone: resolveFlowEditorTimezone(input),
    start: "09:00",
    end: "17:00"
  };
}

/**
 * Per-call window written when that checkbox is turned on. `outside: "skip"`
 * matches the previous editor default: a follow-up attempt drops only the
 * call and lets the rest of the run continue.
 */
export function defaultEnabledCallWindow(input: FlowEditorTimezoneInput = {}): {
  timezone: string;
  start: string;
  end: string;
  outside: "skip";
} {
  return {
    timezone: resolveFlowEditorTimezone(input),
    start: "08:30",
    end: "21:00",
    outside: "skip"
  };
}
