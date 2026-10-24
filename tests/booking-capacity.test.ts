/**
 * Capacity math for concurrent bookings.
 *
 * The rules are the ones BizBlasts already ships: a staff member is busy
 * for the whole appointment, identical equipment is a counted pool, two
 * services conflict only when they share a scarce resource, and an outside
 * calendar event is not the same thing as one of our own bookings.
 */
import { describe, expect, it } from "vitest";

import {
  capacitySlotOpen,
  describeCapacity,
  partitionCapacityBusy,
  subtractIntervals,
  type CapacityPlan
} from "@/lib/booking-page/capacity";
import { computePublicSlots } from "@/lib/booking-page/slots";

const LASER = "11111111-1111-4111-8111-111111111111";
const BEDS = "22222222-2222-4222-8222-222222222222";
const ANA = "33333333-3333-4333-8333-333333333333";

function plan(overrides: Partial<CapacityPlan> = {}): CapacityPlan {
  return {
    requirements: [{ resourceId: BEDS, quantity: 1 }],
    resources: [
      {
        id: BEDS,
        name: "Red light bed",
        kind: "equipment",
        quantity: 5,
        active: true,
        employeeId: null
      },
      {
        id: LASER,
        name: "Laser",
        kind: "equipment",
        quantity: 1,
        active: true,
        employeeId: null
      },
      {
        id: ANA,
        name: "Ana",
        kind: "staff",
        quantity: 1,
        active: true,
        employeeId: "emp-ana"
      }
    ],
    holds: [],
    staffBlocks: [],
    members: [
      { id: "emp-ana", active: true, weeklySchedule: { mon: [["09:00", "17:00"]] } }
    ],
    timeOff: [],
    ...overrides
  };
}

const SLOT = {
  start: new Date("2026-01-05T15:00:00Z"),
  end: new Date("2026-01-05T15:30:00Z")
};

describe("capacitySlotOpen", () => {
  it("lets five red-light beds book the same slot and refuses the sixth", () => {
    const holds = [0, 1, 2, 3].map((n) => ({
      resourceId: BEDS,
      quantity: 1,
      start: SLOT.start,
      end: SLOT.end,
      dedupeId: `bed-${n}`
    }));
    expect(capacitySlotOpen(plan({ holds }), SLOT, "America/New_York", 0).ok).toBe(true);
    holds.push({
      resourceId: BEDS,
      quantity: 1,
      start: SLOT.start,
      end: SLOT.end,
      dedupeId: "bed-4"
    });
    const full = capacitySlotOpen(plan({ holds }), SLOT, "America/New_York", 0);
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.resourceName).toBe("Red light bed");
  });

  it("lets a different service use the same time when it needs a different machine", () => {
    const holds = [
      {
        resourceId: BEDS,
        quantity: 5,
        start: SLOT.start,
        end: SLOT.end,
        dedupeId: "beds-full"
      }
    ];
    const laser = plan({
      requirements: [{ resourceId: LASER, quantity: 1 }],
      holds
    });
    expect(capacitySlotOpen(laser, SLOT, "America/New_York", 0).ok).toBe(true);
  });

  it("refuses a second laser while the only laser is in use", () => {
    const laser = plan({
      requirements: [{ resourceId: LASER, quantity: 1 }],
      holds: [
        {
          resourceId: LASER,
          quantity: 1,
          start: SLOT.start,
          end: SLOT.end,
          dedupeId: "laser-1"
        }
      ]
    });
    expect(capacitySlotOpen(laser, SLOT, "America/New_York", 0).ok).toBe(false);
  });

  it("treats an operator-free service as open while the esthetician is off", () => {
    const beds = plan({
      timeOff: [{ memberId: "emp-ana", startsOn: "2026-01-05", endsOn: "2026-01-05" }]
    });
    expect(capacitySlotOpen(beds, SLOT, "America/New_York", 0).ok).toBe(true);
  });

  it("blocks a service that needs Ana when she is off, busy, or off shift", () => {
    const needsAna = plan({
      requirements: [
        { resourceId: LASER, quantity: 1 },
        { resourceId: ANA, quantity: 1 }
      ]
    });
    const off = capacitySlotOpen(
      plan({
        ...needsAna,
        timeOff: [{ memberId: "emp-ana", startsOn: "2026-01-05", endsOn: "2026-01-05" }]
      }),
      SLOT,
      "America/New_York",
      0
    );
    expect(off.ok).toBe(false);
    if (!off.ok) expect(off.resourceName).toBe("Ana");

    const calendar = capacitySlotOpen(
      plan({
        ...needsAna,
        staffBlocks: [
          {
            resourceId: ANA,
            start: new Date("2026-01-05T14:00:00Z"),
            end: new Date("2026-01-05T16:00:00Z")
          }
        ]
      }),
      SLOT,
      "America/New_York",
      0
    );
    expect(calendar.ok).toBe(false);

    // Sunday: her weekly schedule is Monday only. 2026-01-04 is a Sunday.
    const sunday = capacitySlotOpen(needsAna, {
      start: new Date("2026-01-04T15:00:00Z"),
      end: new Date("2026-01-04T15:30:00Z")
    }, "America/New_York", 0);
    expect(sunday.ok).toBe(false);
  });

  it("does not let a booking touch the next one across the buffer, and does let them touch with no buffer", () => {
    const earlier = {
      resourceId: LASER,
      quantity: 1,
      start: new Date("2026-01-05T14:30:00Z"),
      end: SLOT.start,
      dedupeId: "earlier"
    };
    const laser = plan({
      requirements: [{ resourceId: LASER, quantity: 1 }],
      holds: [earlier]
    });
    expect(capacitySlotOpen(laser, SLOT, "America/New_York", 0).ok).toBe(true);
    expect(capacitySlotOpen(laser, SLOT, "America/New_York", 10).ok).toBe(false);
  });

  it("ignores the booking being moved so a reschedule can keep its own machines", () => {
    const laser = plan({
      requirements: [{ resourceId: LASER, quantity: 1 }],
      holds: [
        {
          resourceId: LASER,
          quantity: 1,
          start: SLOT.start,
          end: SLOT.end,
          dedupeId: "mine"
        }
      ]
    });
    expect(
      capacitySlotOpen(laser, SLOT, "America/New_York", 0, "mine").ok
    ).toBe(true);
  });

  it("counts a staff pool by quantity and refuses a person who is not on the roster", () => {
    const pool = plan({
      requirements: [{ resourceId: ANA, quantity: 1 }],
      resources: plan().resources.map((r) =>
        r.id === ANA ? { ...r, employeeId: null, quantity: 2 } : r
      ),
      holds: [
        {
          resourceId: ANA,
          quantity: 1,
          start: SLOT.start,
          end: SLOT.end,
          dedupeId: "other"
        }
      ]
    });
    expect(capacitySlotOpen(pool, SLOT, "America/New_York", 0, "mine").ok).toBe(true);

    const missingPerson = plan({
      requirements: [{ resourceId: ANA, quantity: 1 }],
      members: []
    });
    expect(capacitySlotOpen(missingPerson, SLOT, "America/New_York", 0).ok).toBe(false);

    const inactive = plan({
      requirements: [{ resourceId: ANA, quantity: 1 }],
      members: [{ id: "emp-ana", active: false, weeklySchedule: null }]
    });
    expect(capacitySlotOpen(inactive, SLOT, "America/New_York", 0).ok).toBe(false);

    const alwaysOn = plan({
      requirements: [{ resourceId: ANA, quantity: 1 }],
      members: [{ id: "emp-ana", active: true, weeklySchedule: null }],
      staffBlocks: [
        {
          resourceId: ANA,
          start: new Date("2026-01-05T18:00:00Z"),
          end: new Date("2026-01-05T19:00:00Z")
        }
      ]
    });
    expect(
      capacitySlotOpen(
        alwaysOn,
        { start: new Date("2026-01-04T15:00:00Z"), end: new Date("2026-01-04T15:30:00Z") },
        "America/New_York",
        0
      ).ok
    ).toBe(true);
  });

  it("fails closed when a required resource is inactive or missing", () => {
    const inactive = plan({
      resources: plan().resources.map((r) =>
        r.id === BEDS ? { ...r, active: false } : r
      )
    });
    expect(capacitySlotOpen(inactive, SLOT, "America/New_York", 0).ok).toBe(false);
    const missing = plan({ requirements: [{ resourceId: "missing", quantity: 1 }] });
    const refused = capacitySlotOpen(missing, SLOT, "America/New_York", 0);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.resourceName).toBe("required resource");
  });
});

describe("subtractIntervals", () => {
  it("removes our own bookings from free/busy and keeps a wider outside event", () => {
    const busy = [
      { start: new Date("2026-01-05T15:00:00Z"), end: new Date("2026-01-05T17:00:00Z") }
    ];
    const ours = [
      { start: new Date("2026-01-05T15:00:00Z"), end: new Date("2026-01-05T15:30:00Z") }
    ];
    const left = subtractIntervals(busy, ours);
    expect(left).toEqual([
      { start: new Date("2026-01-05T15:30:00Z"), end: new Date("2026-01-05T17:00:00Z") }
    ]);
  });

  it("splits a busy span around a booking in the middle and ignores a hole outside it", () => {
    const busy = [
      { start: new Date("2026-01-05T15:00:00Z"), end: new Date("2026-01-05T17:00:00Z") }
    ];
    const left = subtractIntervals(busy, [
      { start: new Date("2026-01-05T15:30:00Z"), end: new Date("2026-01-05T16:00:00Z") },
      { start: new Date("2026-01-05T12:00:00Z"), end: new Date("2026-01-05T13:00:00Z") }
    ]);
    expect(left).toEqual([
      { start: new Date("2026-01-05T15:00:00Z"), end: new Date("2026-01-05T15:30:00Z") },
      { start: new Date("2026-01-05T16:00:00Z"), end: new Date("2026-01-05T17:00:00Z") }
    ]);
  });

  it("drops a span that is exactly one of our bookings", () => {
    const span = {
      start: new Date("2026-01-05T15:00:00Z"),
      end: new Date("2026-01-05T15:30:00Z")
    };
    expect(subtractIntervals([span], [span])).toEqual([]);
  });
});

describe("partitionCapacityBusy", () => {
  it("keeps a staff calendar off the location and removes our own holds", () => {
    const window = {
      start: new Date("2026-01-05T13:00:00Z"),
      end: new Date("2026-01-06T13:00:00Z")
    };
    const split = partitionCapacityBusy({
      locationBusy: [
        { start: new Date("2026-01-05T15:00:00Z"), end: new Date("2026-01-05T15:30:00Z") },
        { start: new Date("2026-01-05T21:00:00Z"), end: new Date("2026-01-05T22:00:00Z") }
      ],
      byRef: [
        {
          ref: "google:ana",
          complete: true,
          busy: [{ start: new Date("2026-01-05T15:00:00Z"), end: new Date("2026-01-05T16:00:00Z") }]
        },
        {
          ref: "google:front-desk",
          complete: true,
          busy: [{ start: new Date("2026-01-05T18:00:00Z"), end: new Date("2026-01-05T19:00:00Z") }]
        }
      ],
      resourceRefs: [{ resourceId: ANA, calendarRef: "google:ana" }],
      holds: [{ start: new Date("2026-01-05T15:00:00Z"), end: new Date("2026-01-05T15:30:00Z") }],
      window
    });
    expect(split.complete).toBe(true);
    expect(split.staffBlocks).toEqual([
      {
        resourceId: ANA,
        start: new Date("2026-01-05T15:00:00Z"),
        end: new Date("2026-01-05T16:00:00Z")
      }
    ]);
    expect(split.locationBusy).toEqual([
      { start: new Date("2026-01-05T21:00:00Z"), end: new Date("2026-01-05T22:00:00Z") },
      { start: new Date("2026-01-05T18:00:00Z"), end: new Date("2026-01-05T19:00:00Z") }
    ]);
  });

  it("blocks a linked staff resource for the whole window when that calendar cannot be read", () => {
    const window = {
      start: new Date("2026-01-05T13:00:00Z"),
      end: new Date("2026-01-06T13:00:00Z")
    };
    const split = partitionCapacityBusy({
      locationBusy: [],
      byRef: [{ ref: "google:ana", complete: false, busy: [] }],
      resourceRefs: [{ resourceId: ANA, calendarRef: "google:ana" }],
      holds: [],
      window
    });
    expect(split.complete).toBe(false);
    expect(split.staffBlocks).toEqual([
      { resourceId: ANA, start: window.start, end: window.end }
    ]);
  });

  it("closes the location when an account that is not a staff calendar cannot be read", () => {
    const window = {
      start: new Date("2026-01-05T13:00:00Z"),
      end: new Date("2026-01-06T13:00:00Z")
    };
    const split = partitionCapacityBusy({
      locationBusy: [],
      byRef: [{ ref: "google:front", complete: false, busy: [] }],
      resourceRefs: [{ resourceId: ANA, calendarRef: "google:ana" }],
      holds: [],
      window
    });
    expect(split.locationBusy).toEqual([{ start: window.start, end: window.end }]);
    expect(split.staffBlocks).toEqual([]);
    expect(split.complete).toBe(false);
  });
});

describe("describeCapacity", () => {
  it("names equipment and says when no staff member is required", () => {
    expect(describeCapacity(plan())).toBe("1 Red light bed, no staff member");
  });

  it("names the staff member a service needs", () => {
    const laser = plan({
      requirements: [
        { resourceId: LASER, quantity: 1 },
        { resourceId: ANA, quantity: 1 }
      ]
    });
    expect(describeCapacity(laser)).toBe("1 Laser, 1 Ana");
  });

  it("returns null when the meeting has no resource requirements", () => {
    expect(describeCapacity(plan({ requirements: [] }))).toBeNull();
  });

  it("names a requirement whose resource row is gone", () => {
    expect(
      describeCapacity({
        requirements: [{ resourceId: "missing", quantity: 1 }],
        resources: []
      })
    ).toBe("1 required resource, no staff member");
  });
});

describe("computePublicSlots capacity", () => {
  const input = {
    now: new Date("2026-01-05T16:00:00Z"),
    timezone: "America/Phoenix",
    durationMinutes: 30,
    busy: [] as { start: Date; end: Date }[],
    businessHours: { mon: { open: "09:00", close: "17:00" } },
    policy: {
      minNoticeMinutes: 0,
      maxAdvanceDays: 0,
      bufferMinutes: 0,
      maxDailyBookings: null,
      requireStaffOnShift: false
    },
    roster: [],
    timeOff: [],
    existingBookingStarts: []
  };

  it("drops slots a resource cannot take and keeps the slot a moved booking already holds", () => {
    const closed = computePublicSlots({
      ...input,
      capacity: plan({
        resources: plan().resources.map((r) => (r.id === BEDS ? { ...r, active: false } : r))
      })
    });
    expect(closed).toEqual([]);

    const open = computePublicSlots({ ...input, capacity: plan({ requirements: [] }) });
    expect(open.length).toBeGreaterThan(0);

    const held = new Date("2026-01-05T16:00:00Z");
    const laser = plan({
      requirements: [{ resourceId: LASER, quantity: 1 }],
      holds: [
        {
          resourceId: LASER,
          quantity: 1,
          start: held,
          end: new Date("2026-01-05T16:30:00Z"),
          dedupeId: "mine"
        }
      ]
    });
    const blocked = computePublicSlots({ ...input, capacity: laser }).map((s) => s.startIso);
    expect(blocked).not.toContain(held.toISOString());
    const moving = computePublicSlots({
      ...input,
      capacity: laser,
      excludeDedupeId: "mine"
    }).map((s) => s.startIso);
    expect(moving).toContain(held.toISOString());
  });
});
