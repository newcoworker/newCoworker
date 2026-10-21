/**
 * Copy a confirmed booking onto the extra calendars the owner checked,
 * and onto the owner's busy-read account when the booking landed somewhere
 * else.
 *
 * These copies carry no attendees and ask Google not to email anyone, so
 * the guest is not invited twice. A copy failure does not undo the booking.
 * The event ids are stored on the booking row. Reschedule and cancel still
 * do not move these copies. A connection that already received the booking
 * is not copied again.
 */
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { bookCaldavAppointment } from "@/lib/calendar-tools/caldav";
import { ownerCopyConnection } from "@/lib/calendar-tools/booking-write-target";
import { listWriteExtraConnections } from "@/lib/calendar-tools/busy-source-store";
import { wallClockInZone } from "@/lib/calendar-tools/wall-clock";
import {
  effectiveWriteTargets,
  type WrittenCalendarRecord
} from "@/lib/calendar-tools/write-account";
import { logger } from "@/lib/logger";

type WriteExtraMirror = {
  written: string[];
  failures: string[];
  events: WrittenCalendarRecord[];
};

type WriteExtraEvent = {
  summary: string;
  startIso: string;
  endIso: string;
  description: string;
};

type WriteTarget = {
  ref: string;
  provider: "google" | "microsoft" | "caldav";
  connectionId: string;
  providerConfigKey: string;
  writeRole?: "owner";
};

export async function mirrorBookingToWriteExtras(
  businessId: string,
  event: WriteExtraEvent,
  alreadyWritten?: { connectionId: string; providerConfigKey: string } | null
): Promise<WriteExtraMirror> {
  const written: string[] = [];
  const failures: string[] = [];
  const events: WrittenCalendarRecord[] = [];
  let extras: WriteTarget[] = [];
  try {
    extras = await listWriteExtraConnections(businessId);
  } catch (err) {
    logger.warn("calendar write extras: could not load the list", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  let owner: WriteTarget | null = null;
  try {
    const copy = await ownerCopyConnection(businessId);
    if (copy) owner = { ...copy, writeRole: "owner" };
  } catch (err) {
    logger.warn("calendar write extras: could not load the owner copy", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  const order = effectiveWriteTargets({
    explicitRefs: extras.map((extra) => extra.ref),
    copyRef: owner?.ref ?? null,
    canonicalRef: null
  });
  const targets: WriteTarget[] = [];
  for (const ref of order) {
    if (owner && owner.ref === ref) {
      targets.push(owner);
      continue;
    }
    for (const extra of extras) {
      if (extra.ref === ref) targets.push(extra);
    }
  }
  const pending = targets.filter((target) => {
    if (!alreadyWritten) return true;
    return (
      target.connectionId !== alreadyWritten.connectionId ||
      target.providerConfigKey !== alreadyWritten.providerConfigKey
    );
  });
  const start = new Date(event.startIso);
  const end = new Date(event.endIso);
  for (const extra of pending) {
    try {
      const eventId = await writeOne(businessId, extra, event, start, end);
      if (eventId) {
        written.push(extra.ref);
        events.push({
          role: extra.writeRole === "owner" ? "owner" : "extra",
          provider: extra.provider,
          calendarId: "primary",
          eventId,
          accountRef: extra.ref,
          accountEmail: null,
          connectionId: extra.connectionId,
          providerConfigKey: extra.providerConfigKey
        });
      } else {
        failures.push(extra.ref);
      }
    } catch (err) {
      logger.warn("calendar write extras: mirror failed", {
        businessId,
        ref: extra.ref,
        error: err instanceof Error ? err.message : String(err)
      });
      failures.push(extra.ref);
    }
  }
  return { written, failures, events };
}

async function writeOne(
  businessId: string,
  extra: WriteTarget,
  event: WriteExtraEvent,
  start: Date,
  end: Date
): Promise<string | null> {
  if (extra.provider === "caldav") {
    const result = await bookCaldavAppointment(businessId, {
      startIso: event.startIso,
      endIso: event.endIso,
      summary: event.summary,
      description: event.description
    });
    if (!result.ok) return null;
    const id = (result.data as { eventId?: unknown } | undefined)?.eventId;
    return typeof id === "string" && id.length > 0 ? id : null;
  }
  const link = { connectionId: extra.connectionId, providerConfigKey: extra.providerConfigKey };
  if (extra.provider === "google") {
    const res = await workspaceProxyForBusiness(businessId, link, {
      endpoint: "/calendar/v3/calendars/primary/events",
      method: "POST",
      params: { sendUpdates: "none" },
      data: {
        summary: event.summary,
        description: event.description,
        start: { dateTime: start.toISOString(), timeZone: "UTC" },
        end: { dateTime: end.toISOString(), timeZone: "UTC" }
      }
    });
    const id = (res?.data as { id?: string } | undefined)?.id;
    return typeof id === "string" && id.length > 0 ? id : null;
  }
  const res = await workspaceProxyForBusiness(businessId, link, {
    endpoint: "/v1.0/me/events",
    method: "POST",
    data: {
      subject: event.summary,
      body: { contentType: "Text", content: event.description },
      start: { dateTime: wallClockInZone(start, "UTC"), timeZone: "UTC" },
      end: { dateTime: wallClockInZone(end, "UTC"), timeZone: "UTC" }
    }
  });
  const id = (res?.data as { id?: string } | undefined)?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}
