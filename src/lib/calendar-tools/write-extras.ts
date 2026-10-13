/**
 * Copy a confirmed booking onto the extra calendars the owner checked.
 *
 * The precedence winner already holds the real booking. These copies are
 * mirrors on other Google, Outlook, or CalDAV calendars. They carry no
 * attendees and ask Google not to email anyone, so the guest is not
 * invited twice. A mirror failure does not undo the booking.
 *
 * Reschedule and cancel do not update these copies yet: the mirror event
 * id is not stored.
 */
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { bookCaldavAppointment } from "@/lib/calendar-tools/caldav";
import { listWriteExtraConnections } from "@/lib/calendar-tools/busy-source-store";
import { wallClockInZone } from "@/lib/calendar-tools/wall-clock";
import { logger } from "@/lib/logger";

type WriteExtraMirror = {
  written: string[];
  failures: string[];
};

type WriteExtraEvent = {
  summary: string;
  startIso: string;
  endIso: string;
  description: string;
};

export async function mirrorBookingToWriteExtras(
  businessId: string,
  event: WriteExtraEvent
): Promise<WriteExtraMirror> {
  const written: string[] = [];
  const failures: string[] = [];
  let extras;
  try {
    extras = await listWriteExtraConnections(businessId);
  } catch (err) {
    logger.warn("calendar write extras: could not load the list", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { written, failures };
  }
  const start = new Date(event.startIso);
  const end = new Date(event.endIso);
  for (const extra of extras) {
    try {
      const ok = await writeOne(businessId, extra, event, start, end);
      if (ok) written.push(extra.ref);
      else failures.push(extra.ref);
    } catch (err) {
      logger.warn("calendar write extras: mirror failed", {
        businessId,
        ref: extra.ref,
        error: err instanceof Error ? err.message : String(err)
      });
      failures.push(extra.ref);
    }
  }
  return { written, failures };
}

async function writeOne(
  businessId: string,
  extra: { ref: string; provider: "google" | "microsoft" | "caldav"; connectionId: string; providerConfigKey: string },
  event: WriteExtraEvent,
  start: Date,
  end: Date
): Promise<boolean> {
  if (extra.provider === "caldav") {
    const result = await bookCaldavAppointment(businessId, {
      startIso: event.startIso,
      endIso: event.endIso,
      summary: event.summary,
      description: event.description
    });
    return result.ok;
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
    return typeof id === "string" && id.length > 0;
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
  return typeof id === "string" && id.length > 0;
}
