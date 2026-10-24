/**
 * Pure decisions that sit between a busy read and the slot walk:
 * which meeting the model named, which meetings a brand page shows,
 * and which of our own bookings to take back out of free/busy.
 */
import { describe, expect, it } from "vitest";

import type { CapacityPlan } from "@/lib/booking-page/capacity";
import {
  matchMeetingByHint,
  meetingsForPage,
  shapeCapacityBusy
} from "@/lib/booking-page/capacity-window";

const MEETINGS = [
  { id: "red", name: "Red light" },
  { id: "laser", name: "Laser facial" },
  { id: "consult", name: "Consult" }
];

describe("matchMeetingByHint", () => {
  it("prefers an id, then one exact name, then one contained name", () => {
    expect(matchMeetingByHint(MEETINGS, { id: "laser", name: "Red light" })?.id).toBe("laser");
    expect(matchMeetingByHint(MEETINGS, { id: "missing" })).toBeNull();
    expect(matchMeetingByHint(MEETINGS, { name: "  laser facial " })?.id).toBe("laser");
    expect(matchMeetingByHint(MEETINGS, { name: "book a laser facial please" })?.id).toBe("laser");
    expect(matchMeetingByHint(MEETINGS, { name: "  " })).toBeNull();
    expect(matchMeetingByHint(MEETINGS, {})).toBeNull();
  });

  it("refuses an ambiguous name", () => {
    const twins = [
      { id: "a", name: "Facial" },
      { id: "b", name: "Facial" }
    ];
    expect(matchMeetingByHint(twins, { name: "Facial" })).toBeNull();
    expect(matchMeetingByHint(twins, { name: "face" })).toBeNull();
    expect(matchMeetingByHint([{ id: "blank", name: "  " }], { name: "anything" })).toBeNull();
  });
});

describe("meetingsForPage", () => {
  const types = [
    { id: "a", page_id: "page-1" },
    { id: "b", page_id: "page-2" },
    { id: "c", page_id: null },
    { id: "d" }
  ];

  it("keeps unassigned meetings on the primary page only", () => {
    expect(meetingsForPage(types, { id: "page-1", is_primary: true }).map((t) => t.id)).toEqual([
      "a",
      "c",
      "d"
    ]);
    expect(meetingsForPage(types, { id: "page-2", is_primary: false }).map((t) => t.id)).toEqual([
      "b"
    ]);
    expect(meetingsForPage(types, { id: "page-1" }).map((t) => t.id)).toContain("c");
  });
});

describe("relaxHeldLedger and shapeCapacityBusy", () => {
  const start = new Date("2026-01-05T15:00:00Z");
  const end = new Date("2026-01-05T15:30:00Z");
  const pad = 60 * 60 * 1000;
  const plan: CapacityPlan = {
    requirements: [],
    resources: [],
    holds: [
      { resourceId: "bed", quantity: 1, start, end, dedupeId: "keep" },
      { resourceId: "bed", quantity: 1, start, end, dedupeId: "move" }
    ],
    staffBlocks: [],
    members: [],
    timeOff: []
  };

  it("drops only the one-hour pad that starts with a hold", () => {
    const later = { start: new Date("2026-01-05T18:00:00Z"), end: new Date("2026-01-05T19:00:00Z") };
    const shaped = shapeCapacityBusy({
      busy: [{ start, end: new Date(start.getTime() + pad) }, { start, end }, later],
      plan,
      byRef: [],
      resourceRefs: [],
      window: { start, end: later.end },
      padMs: pad
    });
    expect(shaped.busy).toEqual([later]);
  });

  it("subtracts holds when no staff calendar is linked", () => {
    const shaped = shapeCapacityBusy({
      busy: [{ start, end: new Date(start.getTime() + pad) }],
      plan,
      byRef: [],
      resourceRefs: [{ resourceId: "bed", calendarRef: null }],
      window: { start, end: new Date(start.getTime() + pad) },
      padMs: pad,
      excludeDedupeId: "move"
    });
    expect(shaped.busy).toEqual([]);
    expect(shaped.plan.staffBlocks).toEqual([]);
  });

  it("puts a linked calendar on the staff resource and takes holds off the room", () => {
    const shaped = shapeCapacityBusy({
      busy: [{ start, end }],
      plan,
      byRef: [
        {
          ref: "google:ana",
          complete: true,
          busy: [{ start, end: new Date("2026-01-05T16:00:00Z") }]
        }
      ],
      resourceRefs: [{ resourceId: "ana", calendarRef: "google:ana" }],
      window: { start, end: new Date("2026-01-05T20:00:00Z") },
      padMs: pad
    });
    expect(shaped.busy).toEqual([]);
    expect(shaped.plan.staffBlocks).toEqual([
      { resourceId: "ana", start, end: new Date("2026-01-05T16:00:00Z") }
    ]);
  });

  it("falls back to subtraction when a link exists but the partition read is empty", () => {
    const shaped = shapeCapacityBusy({
      busy: [{ start, end }],
      plan: { ...plan, holds: [] },
      byRef: [],
      resourceRefs: [{ resourceId: "ana", calendarRef: "google:ana" }],
      window: { start, end },
      padMs: pad
    });
    expect(shaped.busy).toEqual([{ start, end }]);
  });
});
