/**
 * Normalize a Zapier (or test) JSON body into one Setmore appointment event.
 *
 * Zapier's field names depend on how the owner mapped the step, so several
 * aliases are accepted. Required for a created or rescheduled event: an
 * appointment id plus a start and end. A cancellation can carry only the id.
 */

type SetmoreWebhookAction = "created" | "rescheduled" | "cancelled";

export type ParsedSetmoreWebhook = {
  action: SetmoreWebhookAction;
  externalId: string;
  startsAt: string | null;
  endsAt: string | null;
  title: string | null;
  customerName: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  serviceName: string | null;
  staffName: string | null;
};

const CREATED = new Set([
  "created",
  "create",
  "booked",
  "new",
  "scheduled",
  "confirmed",
  "appointment.created"
]);
const RESCHEDULED = new Set([
  "rescheduled",
  "reschedule",
  "updated",
  "update",
  "changed",
  "appointment.updated",
  "appointment.rescheduled"
]);
const CANCELLED = new Set([
  "cancelled",
  "canceled",
  "cancel",
  "deleted",
  "delete",
  "appointment.cancelled",
  "appointment.canceled"
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asText(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function firstText(sources: Array<Record<string, unknown> | null>, keys: string[]): string | null {
  for (const source of sources) {
    if (!source) continue;
    for (const key of keys) {
      const text = asText(source[key]);
      if (text) return text;
    }
  }
  return null;
}

function allText(sources: Array<Record<string, unknown> | null>, keys: string[]): Array<string | null> {
  const found: Array<string | null> = [];
  for (const source of sources) {
    if (!source) continue;
    for (const key of keys) found.push(asText(source[key]));
  }
  return found;
}

function clip(value: string | null, max: number): string | null {
  if (!value) return null;
  return value.length > max ? value.slice(0, max) : value;
}

/** A clock time we will store. Rejects unparseable strings and absurd years. */
function parseSetmoreInstant(raw: string | null): string | null {
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getUTCFullYear();
  if (year < 2000 || year > 2100) return null;
  return date.toISOString();
}

function classify(candidates: Array<string | null>): SetmoreWebhookAction | null {
  const lowered = candidates
    .filter((value): value is string => value !== null)
    .map((value) => value.trim().toLowerCase());
  if (lowered.some((value) => CANCELLED.has(value))) return "cancelled";
  if (lowered.some((value) => RESCHEDULED.has(value))) return "rescheduled";
  if (lowered.some((value) => CREATED.has(value))) return "created";
  return null;
}

export function parseSetmoreWebhookBody(body: unknown): ParsedSetmoreWebhook | { error: string } {
  const root = asRecord(body);
  if (!root) return { error: "body must be a JSON object" };
  const nested = asRecord(root.appointment) ?? asRecord(root.data) ?? asRecord(root.payload);
  const customer = asRecord(root.customer) ?? asRecord(nested?.customer);
  const sources = [root, nested];

  const action = classify(allText(sources, ["event", "action", "type", "status"]));
  if (!action) return { error: "unknown event. Use created, rescheduled, or cancelled." };

  const externalId = clip(
    firstText(sources, [
      "id",
      "appointment_key",
      "appointmentKey",
      "appointment_id",
      "appointmentId",
      "key"
    ]),
    300
  );
  if (!externalId) return { error: "missing appointment id" };

  const startsAt = parseSetmoreInstant(
    firstText(sources, ["start", "start_time", "startTime", "starts_at", "startsAt"])
  );
  const endsAt = parseSetmoreInstant(
    firstText(sources, ["end", "end_time", "endTime", "ends_at", "endsAt"])
  );
  if (startsAt && endsAt && new Date(endsAt).getTime() <= new Date(startsAt).getTime()) {
    return { error: "end must be after start" };
  }

  const customerName = clip(
    firstText([customer, ...sources], ["customer_name", "customerName", "name", "full_name"]),
    200
  );
  const customerEmail = clip(
    firstText([customer, ...sources], ["customer_email", "customerEmail", "email", "email_id"]),
    200
  );
  const customerPhone = clip(
    firstText([customer, ...sources], ["customer_phone", "customerPhone", "phone", "cell_phone"]),
    40
  );

  return {
    action,
    externalId,
    startsAt,
    endsAt,
    title: clip(firstText(sources, ["title", "summary", "label"]), 200),
    customerName,
    customerEmail,
    customerPhone,
    serviceName: clip(firstText(sources, ["service", "service_name", "serviceName"]), 200),
    staffName: clip(firstText(sources, ["staff", "staff_name", "staffName", "provider"]), 200)
  };
}
