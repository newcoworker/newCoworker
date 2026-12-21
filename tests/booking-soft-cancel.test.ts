import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

import {
  markBookingCancelled,
  markBookingCancelledByEvent
} from "@/lib/calendar-tools/booking-dedupe";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";

type Res = { data?: unknown; error?: { message: string } | null };
function makeDb(results: Res[]) {
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  let idx = 0;
  const next = () => results[idx++] ?? { data: null, error: null };
  const from = (table: string) => {
    const builder: Record<string, unknown> = {};
    for (const m of ["update", "delete", "select", "eq", "is", "not", "in"]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ table, name: m, args });
        return builder;
      };
    }
    builder.then = (resolve: (v: Res) => unknown) => Promise.resolve(next()).then(resolve);
    return builder;
  };
  return { db: { from }, calls };
}

function script(results: Res[]) {
  const { db, calls } = makeDb(results);
  vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
  return calls;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("markBookingCancelled", () => {
  it("marks a live confirmed row and releases holds and offers", async () => {
    const calls = script([
      { data: [{ id: "claim-1" }], error: null },
      { error: null },
      { error: null }
    ]);
    await markBookingCancelled("claim-1", "dashboard", " ana@example.com ");
    const update = calls.find((c) => c.name === "update");
    expect(update?.args[0]).toMatchObject({
      cancelled_source: "dashboard",
      cancelled_by: "ana@example.com"
    });
    expect((update?.args[0] as { cancelled_at: string }).cancelled_at).toBeTruthy();
    expect(calls).toContainEqual({
      table: "calendar_booking_dedupe",
      name: "not",
      args: ["event_id", "is", null]
    });
    expect(calls).toContainEqual({
      table: "calendar_booking_dedupe",
      name: "is",
      args: ["cancelled_at", null]
    });
    expect(calls).toContainEqual({
      table: "booking_resource_holds",
      name: "in",
      args: ["dedupe_id", ["claim-1"]]
    });
    expect(calls).toContainEqual({
      table: "booking_claim_offers",
      name: "in",
      args: ["dedupe_claim_id", ["claim-1"]]
    });
    expect(calls.some((c) => c.table === "calendar_booking_dedupe" && c.name === "delete")).toBe(
      false
    );
  });

  it("deletes only an unconfirmed hold when no live confirmed row matches", async () => {
    const calls = script([
      { data: [], error: null },
      { error: null }
    ]);
    await markBookingCancelled("claim-1", "assistant");
    expect(calls).toContainEqual({
      table: "calendar_booking_dedupe",
      name: "delete",
      args: []
    });
    expect(calls).toContainEqual({
      table: "calendar_booking_dedupe",
      name: "is",
      args: ["event_id", null]
    });
    // No dependent release for a hold delete.
    expect(calls.some((c) => c.table === "booking_resource_holds")).toBe(false);
  });

  it("null data takes the hold path; hold-delete errors are logged, not thrown", async () => {
    script([
      { data: null, error: null },
      { error: { message: "boom" } }
    ]);
    await expect(markBookingCancelled("claim-1", "other")).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: hold delete on cancel failed",
      expect.objectContaining({ claimId: "claim-1", error: "boom" })
    );
  });

  it("update errors and thrown clients are swallowed and logged", async () => {
    script([{ data: null, error: { message: "boom" } }]);
    await expect(markBookingCancelled("claim-1", "mcp")).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: cancel mark failed",
      expect.objectContaining({ claimId: "claim-1" })
    );

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce(new Error("reset"));
    await expect(markBookingCancelled("claim-1", "mcp")).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: cancel mark threw",
      expect.objectContaining({ error: "reset" })
    );

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("string boom");
    await expect(markBookingCancelled("claim-1", "mcp")).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: cancel mark threw",
      expect.objectContaining({ error: "string boom" })
    );
  });

  it("dependent release errors are logged, not thrown", async () => {
    script([
      { data: [{ id: "claim-1" }], error: null },
      { error: { message: "holds boom" } },
      { error: { message: "offers boom" } }
    ]);
    await expect(markBookingCancelled("claim-1", "manage_link")).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: capacity hold release failed",
      expect.objectContaining({ error: "holds boom" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: claim offer release failed",
      expect.objectContaining({ error: "offers boom" })
    );
  });
});

describe("markBookingCancelledByEvent", () => {
  it("marks every live confirmed row for the event and releases dependents", async () => {
    const calls = script([
      { data: [{ id: "claim-1" }, { id: "claim-2" }], error: null },
      { error: null },
      { error: null }
    ]);
    await markBookingCancelledByEvent(BIZ, "evt-1", "acuity");
    expect(calls).toContainEqual({
      table: "calendar_booking_dedupe",
      name: "eq",
      args: ["business_id", BIZ]
    });
    expect(calls).toContainEqual({
      table: "calendar_booking_dedupe",
      name: "eq",
      args: ["event_id", "evt-1"]
    });
    expect(calls).toContainEqual({
      table: "booking_resource_holds",
      name: "in",
      args: ["dedupe_id", ["claim-1", "claim-2"]]
    });
  });

  it("no rows is a safe no-op with no dependent release", async () => {
    const calls = script([{ data: [], error: null }]);
    await expect(markBookingCancelledByEvent(BIZ, "evt-1", "vagaro")).resolves.toBeUndefined();
    expect(calls.some((c) => c.table === "booking_resource_holds")).toBe(false);
  });

  it("errors and throws are swallowed and logged", async () => {
    script([{ data: null, error: { message: "boom" } }]);
    await expect(markBookingCancelledByEvent(BIZ, "evt-1", "vagaro")).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: by-event cancel mark failed",
      expect.objectContaining({ businessId: BIZ, eventId: "evt-1" })
    );

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce(new Error("reset"));
    await expect(markBookingCancelledByEvent(BIZ, "evt-1", "vagaro")).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: by-event cancel mark threw",
      expect.objectContaining({ error: "reset" })
    );

    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("string boom");
    await expect(markBookingCancelledByEvent(BIZ, "evt-1", "vagaro")).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-dedupe: by-event cancel mark threw",
      expect.objectContaining({ error: "string boom" })
    );
  });

  it("null data releases nothing, and cancelledBy is trimmed onto the stamp", async () => {
    const calls = script([{ data: null, error: null }]);
    await expect(
      markBookingCancelledByEvent(BIZ, "evt-1", "dashboard", " ana@example.com ")
    ).resolves.toBeUndefined();
    expect(calls.find((c) => c.name === "update")?.args[0]).toMatchObject({
      cancelled_source: "dashboard",
      cancelled_by: "ana@example.com"
    });
    expect(calls.some((c) => c.table === "booking_resource_holds")).toBe(false);
  });
});
