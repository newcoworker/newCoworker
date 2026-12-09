import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  beginPlanChangeAttempt,
  claimPlanChangeRollback,
  listStalePlanChangeAttempts,
  updatePlanChangeAttempt
} from "@/lib/db/plan-change-attempts";

/** Chainable query builder whose terminal call resolves to `result`. */
function builder(result: unknown, terminal: string) {
  const b: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const m of ["from", "upsert", "select", "eq", "in", "lt", "order", "update"]) {
    b[m] = vi.fn(() => b);
  }
  b[terminal] = vi.fn(async () => result);
  return b;
}

const INPUT = {
  stripeSubscriptionId: "sub_new",
  businessId: "biz-1",
  flow: "changePlan" as const,
  oldVmId: "1001",
  oldVpsSize: "kvm2",
  oldBusinessStatus: "online"
};

beforeEach(() => vi.clearAllMocks());

describe("db/plan-change-attempts", () => {
  it("beginPlanChangeAttempt inserts a pending row and reports it started", async () => {
    const db = builder({ data: [{ stripe_subscription_id: "sub_new" }], error: null }, "select");
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(beginPlanChangeAttempt(INPUT)).resolves.toEqual({ started: true });
    expect(db.from).toHaveBeenCalledWith("plan_change_attempts");
    expect(db.upsert).toHaveBeenCalledWith(
      {
        stripe_subscription_id: "sub_new",
        business_id: "biz-1",
        flow: "changePlan",
        old_vm_id: "1001",
        old_vps_size: "kvm2",
        old_business_status: "online",
        status: "pending"
      },
      { onConflict: "stripe_subscription_id", ignoreDuplicates: true }
    );
  });

  it("beginPlanChangeAttempt returns the existing row on a duplicate", async () => {
    const existing = { stripe_subscription_id: "sub_new", status: "pending" };
    const db = builder({ data: [], error: null }, "select");
    db.maybeSingle = vi.fn(async () => ({ data: existing, error: null }));
    // After the upsert's select, the lookup's select must keep chaining.
    db.select = vi
      .fn()
      .mockImplementationOnce(async () => ({ data: [], error: null }))
      .mockImplementation(() => db);
    await expect(beginPlanChangeAttempt(INPUT, db as never)).resolves.toEqual({
      started: false,
      existing
    });
  });

  it("beginPlanChangeAttempt throws on an insert error or a vanished row", async () => {
    const err = builder({ data: null, error: { message: "boom" } }, "select");
    await expect(beginPlanChangeAttempt(INPUT, err as never)).rejects.toThrow(
      "beginPlanChangeAttempt: boom"
    );

    const db = builder({}, "maybeSingle");
    db.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    db.select = vi
      .fn()
      .mockImplementationOnce(async () => ({ data: null, error: null }))
      .mockImplementation(() => db);
    await expect(beginPlanChangeAttempt(INPUT, db as never)).rejects.toThrow(
      "insert skipped but no row for sub_new"
    );
  });

  it("beginPlanChangeAttempt surfaces a failed duplicate lookup", async () => {
    const db = builder({}, "maybeSingle");
    db.maybeSingle = vi.fn(async () => ({ data: null, error: { message: "nope" } }));
    db.select = vi
      .fn()
      .mockImplementationOnce(async () => ({ data: [], error: null }))
      .mockImplementation(() => db);
    await expect(beginPlanChangeAttempt(INPUT, db as never)).rejects.toThrow(
      "getPlanChangeAttempt: nope"
    );
    expect(db.eq).toHaveBeenCalledWith("stripe_subscription_id", "sub_new");
  });

  it("updatePlanChangeAttempt patches with a fresh updated_at, and throws on error", async () => {
    const db = builder({ error: null }, "eq");
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await updatePlanChangeAttempt("sub_new", { status: "committed" });
    expect(db.update).toHaveBeenCalledWith({ status: "committed", updated_at: expect.any(String) });
    const bad = builder({ error: { message: "x" } }, "eq");
    await expect(updatePlanChangeAttempt("sub_new", {}, bad as never)).rejects.toThrow(
      "updatePlanChangeAttempt: x"
    );
  });

  it("claimPlanChangeRollback moves only rows in the allowed statuses", async () => {
    const db = builder({ data: { status: "rolling_back" }, error: null }, "maybeSingle");
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(claimPlanChangeRollback("sub_new", ["pending"])).resolves.toEqual({
      status: "rolling_back"
    });
    expect(db.update).toHaveBeenCalledWith({ status: "rolling_back", updated_at: expect.any(String) });
    expect(db.in).toHaveBeenCalledWith("status", ["pending"]);
    expect(db.lt).not.toHaveBeenCalled();
    const none = builder({ data: null, error: null }, "maybeSingle");
    await expect(
      claimPlanChangeRollback("sub_new", ["pending"], undefined, none as never)
    ).resolves.toBeNull();
    const bad = builder({ data: null, error: { message: "y" } }, "maybeSingle");
    await expect(
      claimPlanChangeRollback("sub_new", ["pending"], undefined, bad as never)
    ).rejects.toThrow("claimPlanChangeRollback: y");
  });

  it("claimPlanChangeRollback with a staleness bound only takes rows last written before it", async () => {
    const db = builder({ data: { status: "rolling_back" }, error: null }, "maybeSingle");
    await claimPlanChangeRollback(
      "sub_new",
      ["pending", "rolling_back"],
      "2026-12-08T11:25:00.000Z",
      db as never
    );
    expect(db.in).toHaveBeenCalledWith("status", ["pending", "rolling_back"]);
    expect(db.lt).toHaveBeenCalledWith("updated_at", "2026-12-08T11:25:00.000Z");
  });

  it("listStalePlanChangeAttempts lists open rows older than the cutoff", async () => {
    const db = builder({ data: [{ status: "pending" }], error: null }, "limit");
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(listStalePlanChangeAttempts("2026-12-08T00:00:00.000Z")).resolves.toEqual([
      { status: "pending" }
    ]);
    expect(db.in).toHaveBeenCalledWith("status", ["pending", "rolling_back"]);
    expect(db.lt).toHaveBeenCalledWith("updated_at", "2026-12-08T00:00:00.000Z");
    const empty = builder({ data: null, error: null }, "limit");
    await expect(listStalePlanChangeAttempts("t", empty as never)).resolves.toEqual([]);
    const bad = builder({ data: null, error: { message: "z" } }, "limit");
    await expect(listStalePlanChangeAttempts("t", bad as never)).rejects.toThrow(
      "listStalePlanChangeAttempts: z"
    );
  });
});
