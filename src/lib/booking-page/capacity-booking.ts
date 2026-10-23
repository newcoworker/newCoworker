/**
 * The database edge between a slot search or a booking and the capacity
 * tables. A slot read that fails leaves the caller on today's
 * one-booking-per-slot rule. A claim or a move that throws refuses, because
 * the caller has already skipped the one-booking lock and must not keep an
 * appointment that holds no staff or equipment.
 */

import { listMeetingTypes } from "@/lib/booking-page/meeting-types";
import {
  claimCapacity,
  findDedupeIdByEvent,
  loadCapacityForMeeting,
  moveCapacityHolds
} from "@/lib/booking-page/capacity-store";
import type { CapacityPlan, Interval, RefBusy } from "@/lib/booking-page/capacity";
import { shapeCapacityBusy, matchMeetingByHint } from "@/lib/booking-page/capacity-window";
import { loadStaffCalendarPartition } from "@/lib/booking-page/capacity-calendars";
import { logger } from "@/lib/logger";

const LEDGER_PAD_MS = 60 * 60 * 1000;

export async function meetingUsesResources(
  businessId: string,
  meetingTypeId: string | null | undefined
): Promise<boolean> {
  if (!meetingTypeId) return false;
  try {
    const loaded = await loadCapacityForMeeting(businessId, meetingTypeId, {
      start: new Date(),
      end: new Date(Date.now() + 60_000)
    });
    return (loaded?.plan.requirements.length ?? 0) > 0;
  } catch (err) {
    logger.warn("booking-capacity: requirement read failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

export async function shapeBusyForMeeting(args: {
  businessId: string;
  meetingTypeId?: string | null;
  meetingName?: string | null;
  busy: Interval[];
  window: Interval;
  padMs?: number;
  excludeDedupeId?: string;
}): Promise<{ busy: Interval[]; plan: CapacityPlan; needsStaffCalendars: boolean } | null> {
  try {
    const meetingTypeId =
      args.meetingTypeId ??
      (args.meetingName
        ? await resolveMeetingId(args.businessId, { summary: args.meetingName })
        : null);
    if (!meetingTypeId) return null;
    const loaded = await loadCapacityForMeeting(args.businessId, meetingTypeId, args.window);
    if (!loaded) return null;
    const needsStaffCalendars = loaded.resourceRefs.some((r) => r.calendarRef);
    let busy = args.busy;
    let byRef: RefBusy[] = [];
    if (needsStaffCalendars) {
      const parted = await loadStaffCalendarPartition(
        args.businessId,
        args.window.start,
        args.window.end
      );
      if (parted) {
        busy = parted.locationBusy;
        byRef = parted.byRef;
      }
    }
    const shaped = shapeCapacityBusy({
      busy,
      plan: loaded.plan,
      byRef,
      resourceRefs: loaded.resourceRefs,
      window: args.window,
      padMs: args.padMs ?? LEDGER_PAD_MS,
      ...(args.excludeDedupeId ? { excludeDedupeId: args.excludeDedupeId } : {})
    });
    return { ...shaped, needsStaffCalendars };
  } catch (err) {
    logger.warn("booking-capacity: slot shaping failed", {
      businessId: args.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

export type CapacityHoldResult =
  | { ok: true }
  | { ok: false; message: string; resource?: string };

async function resolveMeetingId(
  businessId: string,
  hint: { meetingTypeId?: string | null; summary?: string | null }
): Promise<string | null> {
  const types = await listMeetingTypes(businessId);
  const match = matchMeetingByHint(types, {
    id: hint.meetingTypeId,
    name: hint.summary
  });
  return match?.id ?? null;
}

/**
 * Attach holds to a booking that already has a ledger row. A meeting that
 * names nothing is a no-op. A shortage, or a thrown attach, reports failure
 * so the caller can cancel the calendar event (which drops the row) or
 * delete a platform booking. Returning success here would keep the booking
 * after the one-booking lock was skipped.
 */
export async function claimMeetingForBooking(args: {
  businessId: string;
  meetingTypeId?: string | null;
  summary?: string | null;
  dedupeId?: string | null;
  eventId?: string | null;
  start: Date;
  end: Date;
}): Promise<CapacityHoldResult> {
  try {
    const meetingTypeId = await resolveMeetingId(args.businessId, args);
    if (!meetingTypeId) return { ok: true };
    const loaded = await loadCapacityForMeeting(args.businessId, meetingTypeId, {
      start: args.start,
      end: args.end
    });
    if (!loaded) return { ok: true };
    const dedupeId =
      args.dedupeId ??
      (args.eventId ? await findDedupeIdByEvent(args.businessId, args.eventId) : null);
    if (!dedupeId) {
      return {
        ok: false,
        message: "That time could not be reserved. Please pick another."
      };
    }
    const held = await claimCapacity(
      args.businessId,
      dedupeId,
      meetingTypeId,
      args.start,
      args.end
    );
    if (held.ok) return { ok: true };
    const resource = held.resource;
    return {
      ok: false,
      ...(resource ? { resource } : {}),
      message: resource
        ? `${resource} is already booked at that time. Offer a different time.`
        : "That time is no longer available. Offer a different time."
    };
  } catch (err) {
    logger.warn("booking-capacity: claim attach failed", {
      businessId: args.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return {
      ok: false,
      message: "That time could not be reserved. Please pick another."
    };
  }
}

export async function moveBookingCapacity(
  dedupeId: string | null,
  start: Date,
  end: Date
): Promise<{ ok: true; constrained: boolean } | { ok: false; message: string }> {
  if (!dedupeId) return { ok: true, constrained: false };
  try {
    const moved = await moveCapacityHolds(dedupeId, start, end);
    if (moved.ok) return { ok: true, constrained: moved.constrained };
    const resource = moved.resource;
    return {
      ok: false,
      message: resource
        ? `${resource} is not free at that time.`
        : "That time does not have the staff or equipment this meeting needs."
    };
  } catch (err) {
    logger.warn("booking-capacity: move failed", {
      dedupeId,
      error: err instanceof Error ? err.message : String(err)
    });
    return {
      ok: false,
      message: "That time could not be reserved. Please pick another."
    };
  }
}
