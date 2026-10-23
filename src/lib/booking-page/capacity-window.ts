/**
 * Pure shaping of a busy list once a meeting names staff or equipment.
 * The database read lives in capacity-booking.ts. This file only decides.
 */

import {
  partitionCapacityBusy,
  subtractIntervals,
  type CapacityPlan,
  type Interval,
  type RefBusy
} from "@/lib/booking-page/capacity";

export function matchMeetingByHint<T extends { id: string; name: string }>(
  types: T[],
  hint: { id?: string | null; name?: string | null }
): T | null {
  const id = hint.id?.trim();
  if (id) {
    const byId = types.find((t) => t.id === id);
    return byId ?? null;
  }
  const name = hint.name?.trim().toLowerCase();
  if (!name) return null;
  const exact = types.filter((t) => t.name.trim().toLowerCase() === name);
  if (exact.length === 1) return exact[0];
  const contained = types.filter((t) => {
    const theirs = t.name.trim().toLowerCase();
    return theirs.length > 0 && (name.includes(theirs) || theirs.includes(name));
  });
  return contained.length === 1 ? contained[0] : null;
}

/**
 * Meetings with no page belong on the original (primary) page. A second
 * brand only shows the meetings pointed at it.
 */
export function meetingsForPage<T extends { page_id?: string | null }>(
  types: T[],
  page: { id: string; is_primary?: boolean }
): T[] {
  return types.filter((t) => {
    if (t.page_id && t.page_id === page.id) return true;
    if (t.page_id) return false;
    return page.is_primary !== false;
  });
}

/**
 * Drop the one-hour ledger pad that stands in for a booking we already
 * count as a hold. A block that merely starts at the same instant but is
 * not that pad is left for `subtractIntervals`.
 */
export function relaxHeldLedger(busy: Interval[], holds: Interval[], padMs: number): Interval[] {
  const holdStarts = new Set(holds.map((h) => h.start.getTime()));
  return busy.filter((block) => {
    if (!holdStarts.has(block.start.getTime())) return true;
    return block.end.getTime() - block.start.getTime() !== padMs;
  });
}

export function shapeCapacityBusy(input: {
  busy: Interval[];
  plan: CapacityPlan;
  byRef: RefBusy[];
  resourceRefs: { resourceId: string; calendarRef: string | null }[];
  window: Interval;
  padMs: number;
  excludeDedupeId?: string;
}): { busy: Interval[]; plan: CapacityPlan } {
  const holds = input.plan.holds.filter((h) => h.dedupeId !== input.excludeDedupeId);
  const holes = holds.map((h) => ({ start: h.start, end: h.end }));
  const linked = input.resourceRefs.some((r) => r.calendarRef);
  if (linked && input.byRef.length > 0) {
    const parted = partitionCapacityBusy({
      locationBusy: input.busy,
      byRef: input.byRef,
      resourceRefs: input.resourceRefs,
      holds: holes,
      window: input.window
    });
    return {
      busy: parted.locationBusy,
      plan: { ...input.plan, staffBlocks: parted.staffBlocks }
    };
  }
  const relaxed = relaxHeldLedger(input.busy, holes, input.padMs);
  return {
    busy: subtractIntervals(relaxed, holes),
    plan: input.plan
  };
}
