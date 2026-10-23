/**
 * How many of a service can happen at once.
 *
 * This is the BizBlasts booking model, kept as pure functions so the public
 * page, the AI tools, and the database claim all agree:
 *
 * - A staff member (BizBlasts `staff_members`) is one person. Their shift,
 *   their time off, and their own calendar decide whether they can take the
 *   slot. Two services that both need that person cannot overlap.
 * - Identical equipment (BizBlasts rental `quantity_available`, and the
 *   `spots` count on an experience service) is a pool. Five red-light beds
 *   allow five overlapping bookings of a service that needs one bed.
 * - Requirements are combined: a laser facial needs the laser AND Ana. A
 *   red-light session that lists only the bed is operator-free, so Ana
 *   being off does not close it.
 * - Services that name no resources are not constrained here. Callers keep
 *   the existing one-booking-per-slot rule.
 * - Google free/busy is binary. `subtractIntervals` takes our own hold
 *   windows back out of that answer so the first of five beds does not
 *   look like the room is closed. Time we did not write stays busy.
 */

import {
  isWithinWeeklyWindows,
  localClock,
  parseWeeklyWindows
} from "../../../supabase/functions/_shared/ai_flows/engine";

export type CapacityKind = "equipment" | "staff";

export type CapacityResource = {
  id: string;
  name: string;
  kind: CapacityKind;
  quantity: number;
  active: boolean;
  employeeId: string | null;
};

export type CapacityRequirement = {
  resourceId: string;
  quantity: number;
};

export type CapacityHold = {
  resourceId: string;
  quantity: number;
  start: Date;
  end: Date;
  dedupeId: string;
};

/** Busy time that belongs to one staff resource, not the whole location. */
export type CapacityStaffBlock = {
  resourceId: string;
  start: Date;
  end: Date;
};

export type CapacityMember = {
  id: string;
  active: boolean;
  weeklySchedule: unknown;
};

export type CapacityTimeOff = {
  memberId: string;
  /** Inclusive YYYY-MM-DD, business-local. */
  startsOn: string;
  endsOn: string;
};

export type CapacityPlan = {
  requirements: CapacityRequirement[];
  resources: CapacityResource[];
  holds: CapacityHold[];
  staffBlocks: CapacityStaffBlock[];
  members: CapacityMember[];
  timeOff: CapacityTimeOff[];
};

export type CapacityRefusal = { ok: false; resourceName: string };
export type CapacityAnswer = { ok: true } | CapacityRefusal;

export type Interval = { start: Date; end: Date };

const MISSING_RESOURCE = "required resource";

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && aEnd > bStart;
}

/**
 * True when this person can work the slot start. Same rule as
 * `memberAvailableAt`: time off blocks the day, and a missing schedule
 * means always on shift.
 */
function memberCovers(
  member: CapacityMember,
  timeOff: CapacityTimeOff[],
  start: Date,
  timezone: string
): boolean {
  if (!member.active) return false;
  const clock = localClock(start, timezone);
  const off = timeOff.some(
    (t) => t.memberId === member.id && t.startsOn <= clock.isoDate && clock.isoDate <= t.endsOn
  );
  if (off) return false;
  const windows = parseWeeklyWindows(member.weeklySchedule);
  return windows === null || isWithinWeeklyWindows(windows, clock);
}

/**
 * Can this service start now, given what is already held?
 *
 * `bufferMinutes` pads each existing hold on both sides, matching the
 * page's buffer between meetings. The slot itself is not padded, so the
 * buffer is counted once. A hold that ends exactly when the slot starts
 * does not overlap when the buffer is 0.
 *
 * `excludeDedupeId` drops the booking being moved, so a reschedule is not
 * blocked by the machines it already holds.
 */
export function capacitySlotOpen(
  plan: CapacityPlan,
  slot: Interval,
  timezone: string,
  bufferMinutes: number,
  excludeDedupeId?: string
): CapacityAnswer {
  const bufferMs = bufferMinutes * 60_000;
  const slotStart = slot.start.getTime();
  const slotEnd = slot.end.getTime();
  const byId = new Map(plan.resources.map((r) => [r.id, r]));

  for (const need of plan.requirements) {
    const resource = byId.get(need.resourceId);
    if (!resource || !resource.active) {
      return { ok: false, resourceName: resource?.name ?? MISSING_RESOURCE };
    }

    if (resource.kind === "staff" && resource.employeeId) {
      const member = plan.members.find((m) => m.id === resource.employeeId);
      if (!member || !memberCovers(member, plan.timeOff, slot.start, timezone)) {
        return { ok: false, resourceName: resource.name };
      }
      const blocked = plan.staffBlocks.some(
        (b) =>
          b.resourceId === resource.id &&
          overlaps(slotStart, slotEnd, b.start.getTime(), b.end.getTime())
      );
      if (blocked) return { ok: false, resourceName: resource.name };
    }

    let used = 0;
    for (const hold of plan.holds) {
      if (hold.resourceId !== resource.id) continue;
      if (excludeDedupeId && hold.dedupeId === excludeDedupeId) continue;
      const holdStart = hold.start.getTime() - bufferMs;
      const holdEnd = hold.end.getTime() + bufferMs;
      if (overlaps(slotStart, slotEnd, holdStart, holdEnd)) used += hold.quantity;
    }
    if (used + need.quantity > resource.quantity) {
      return { ok: false, resourceName: resource.name };
    }
  }
  return { ok: true };
}

/**
 * Punch `holes` out of `busy`. Used to take our own booking windows back
 * out of a provider free/busy answer, which cannot tell five overlapping
 * events from one. A hole that covers only the middle of a busy span
 * leaves the two sides. A span we fully explain disappears. An outside
 * event that sticks out past our booking stays busy.
 */
export function subtractIntervals(busy: Interval[], holes: Interval[]): Interval[] {
  let spans = busy.map((b) => ({ start: b.start.getTime(), end: b.end.getTime() }));
  for (const hole of holes) {
    const holeStart = hole.start.getTime();
    const holeEnd = hole.end.getTime();
    const next: Array<{ start: number; end: number }> = [];
    for (const span of spans) {
      if (holeEnd <= span.start || holeStart >= span.end) {
        next.push(span);
        continue;
      }
      if (holeStart > span.start) next.push({ start: span.start, end: holeStart });
      if (holeEnd < span.end) next.push({ start: holeEnd, end: span.end });
    }
    spans = next;
  }
  return spans
    .filter((s) => s.end > s.start)
    .map((s) => ({ start: new Date(s.start), end: new Date(s.end) }));
}

export type RefBusy = { ref: string; busy: Interval[]; complete: boolean };

/**
 * Split a free/busy read into location busy and per-staff blocks.
 *
 * The booking account (primary and the shared write calendar) is the
 * location. A selected account whose ref is stored on a resource blocks
 * that resource only, which is how Ana's calendar can be full while the
 * red-light beds stay bookable. A selected account that is not linked to
 * a resource still blocks the location, same as today's Bookings setting.
 * An unread linked account blocks that resource for the whole window
 * rather than offering a time we could not check. An unread account that
 * is not linked to a resource blocks the location for the whole window,
 * because that calendar still applies to every service.
 *
 * Hold windows are then removed from the location. Those are events we
 * wrote, and the hold rows already count them.
 */
export function partitionCapacityBusy(input: {
  locationBusy: Interval[];
  byRef: RefBusy[];
  resourceRefs: { resourceId: string; calendarRef: string | null }[];
  holds: Interval[];
  window: Interval;
}): { locationBusy: Interval[]; staffBlocks: CapacityStaffBlock[]; complete: boolean } {
  const staffBlocks: CapacityStaffBlock[] = [];
  let complete = true;
  const location = [...input.locationBusy];
  for (const read of input.byRef) {
    if (!read.complete) complete = false;
    const owners = input.resourceRefs.filter((r) => r.calendarRef === read.ref);
    if (owners.length === 0) {
      if (read.complete) location.push(...read.busy);
      else location.push({ start: input.window.start, end: input.window.end });
      continue;
    }
    if (!read.complete) {
      for (const owner of owners) {
        staffBlocks.push({
          resourceId: owner.resourceId,
          start: input.window.start,
          end: input.window.end
        });
      }
      continue;
    }
    for (const owner of owners) {
      for (const block of read.busy) {
        staffBlocks.push({ resourceId: owner.resourceId, start: block.start, end: block.end });
      }
    }
  }
  return {
    locationBusy: subtractIntervals(location, input.holds),
    staffBlocks,
    complete
  };
}

/**
 * One line for the coworker: "1 Red light bed, no staff member" or
 * "1 Laser, 1 Ana". Null when this meeting does not use resources, so the
 * prompt stays exactly what it was for every other business.
 */
export function describeCapacity(
  plan: Pick<CapacityPlan, "requirements" | "resources">
): string | null {
  if (plan.requirements.length === 0) return null;
  const byId = new Map(plan.resources.map((r) => [r.id, r]));
  const parts: string[] = [];
  let needsStaff = false;
  for (const need of plan.requirements) {
    const resource = byId.get(need.resourceId);
    const name = resource?.name ?? MISSING_RESOURCE;
    parts.push(`${need.quantity} ${name}`);
    if (resource?.kind === "staff") needsStaff = true;
  }
  if (!needsStaff) parts.push("no staff member");
  return parts.join(", ");
}
