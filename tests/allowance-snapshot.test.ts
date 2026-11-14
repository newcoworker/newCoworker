import { describe, expect, it, vi } from "vitest";

import {
  fetchAllowanceSnapshot,
  formatAllowanceDate,
  formatAllowanceUnits,
  type AllowanceRpc
} from "@/lib/plans/allowance-snapshot";

const SNAP = {
  resource: "sms",
  window_start: "2026-11-18",
  window_start_at: "2026-11-18T15:00:00.000Z",
  plan_cap: 5000,
  plan_used: 5000,
  pack_used: 1332,
  overage_units: 21,
  sent_units: 6353,
  packs: [
    {
      id: "pack-1",
      purchased: 2500,
      remaining: 1168,
      expires_at: "2026-12-08T00:00:00.000Z",
      purchased_at: "2026-11-01T00:00:00.000Z",
      debited_this_window: 1332
    }
  ]
};

describe("formatAllowanceUnits", () => {
  it("keeps a fractional text unit and prints whole numbers without a decimal", () => {
    expect(formatAllowanceUnits(2.2)).toBe("2.2");
    expect(formatAllowanceUnits(6353)).toBe("6,353");
    expect(formatAllowanceUnits(Number.NaN)).toBe("0");
  });
});

describe("formatAllowanceDate", () => {
  it("prints a UTC date and returns blank when there is no expiry", () => {
    expect(formatAllowanceDate("2026-12-08T00:00:00.000Z")).toBe("Dec 8, 2026");
    expect(formatAllowanceDate(null)).toBe("");
    expect(formatAllowanceDate("not-a-date")).toBe("");
  });
});

function rpcReturning(data: unknown): AllowanceRpc {
  return { rpc: async () => ({ data, error: null }) };
}

describe("fetchAllowanceSnapshot payload", () => {
  it("reads the shared SMS totals and each pack's remaining and expiry", async () => {
    const snap = await fetchAllowanceSnapshot(rpcReturning(SNAP), "biz-1", "sms");
    expect(snap).toEqual({
      resource: "sms",
      windowStart: "2026-11-18",
      windowStartAt: "2026-11-18T15:00:00.000Z",
      planCap: 5000,
      planUsed: 5000,
      packUsed: 1332,
      overageUnits: 21,
      sentUnits: 6353,
      packs: [
        {
          id: "pack-1",
          purchased: 2500,
          remaining: 1168,
          expiresAt: "2026-12-08T00:00:00.000Z",
          purchasedAt: "2026-11-01T00:00:00.000Z",
          debitedThisWindow: 1332
        }
      ]
    });
  });

  it("keeps a null expiry, which is how an additional pack says it does not expire", async () => {
    const snap = await fetchAllowanceSnapshot(rpcReturning({
      ...SNAP,
      resource: "chat",
      plan_cap: "10000000",
      packs: [{ id: "credit-1", purchased: 5, remaining: 5, expires_at: null, purchased_at: "" }]
    }), "biz-1", "chat");
    expect(snap?.planCap).toBe(10_000_000);
    expect(snap?.packs[0]).toMatchObject({
      id: "credit-1",
      expiresAt: null,
      purchasedAt: null,
      debitedThisWindow: 0
    });
  });

  it("returns null for a missing payload and drops a pack row with no id", async () => {
    await expect(fetchAllowanceSnapshot(rpcReturning(null), "biz-1", "sms")).resolves.toBeNull();
    await expect(fetchAllowanceSnapshot(rpcReturning([]), "biz-1", "sms")).resolves.toBeNull();
    await expect(fetchAllowanceSnapshot(rpcReturning("nope"), "biz-1", "sms")).resolves.toBeNull();
    const snap = await fetchAllowanceSnapshot(rpcReturning({
      packs: [
        { remaining: 3 },
        null,
        "x",
        { id: "blank-expiry", purchased: 1, remaining: 1, expires_at: "", purchased_at: 4 }
      ],
      plan_cap: null,
      plan_used: "nope",
      overage_units: true,
      sent_units: -4
    }), "biz-1", "sms");
    expect(snap).toEqual({
      resource: "",
      windowStart: "",
      windowStartAt: "",
      planCap: null,
      planUsed: 0,
      packUsed: 0,
      overageUnits: 0,
      sentUnits: 0,
      packs: [
        {
          id: "blank-expiry",
          purchased: 1,
          remaining: 1,
          expiresAt: null,
          purchasedAt: null,
          debitedThisWindow: 0
        }
      ]
    });
  });

  it("treats a non-array packs field as no packs", async () => {
    const snap = await fetchAllowanceSnapshot(
      rpcReturning({ packs: { id: "nope" }, plan_cap: 0 }),
      "biz-1",
      "chat"
    );
    expect(snap?.packs).toEqual([]);
    expect(snap?.planCap).toBeNull();
  });
});

describe("fetchAllowanceSnapshot", () => {
  it("calls the shared RPC and parses the payload", async () => {
    const db: AllowanceRpc = {
      rpc: vi.fn(async () => ({ data: SNAP, error: null }))
    };
    const snap = await fetchAllowanceSnapshot(db, "biz-1", "sms");
    expect(db.rpc).toHaveBeenCalledWith("usage_allowance_snapshot", {
      p_business_id: "biz-1",
      p_resource: "sms"
    });
    expect(snap?.sentUnits).toBe(6353);
    expect(snap?.overageUnits).toBe(21);
  });

  it("returns null when the RPC errors or throws", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const db: AllowanceRpc = {
      rpc: vi.fn(async () => ({ data: SNAP, error: { message: "down" } }))
    };
    await expect(fetchAllowanceSnapshot(db, "biz-1", "chat")).resolves.toBeNull();

    const throwing: AllowanceRpc = {
      rpc: vi.fn(async () => {
        throw new Error("boom");
      })
    };
    await expect(fetchAllowanceSnapshot(throwing, "biz-1", "voice")).resolves.toBeNull();

    const weird: AllowanceRpc = {
      rpc: vi.fn(async () => {
        throw "nope";
      })
    };
    await expect(fetchAllowanceSnapshot(weird, "biz-1", "sms")).resolves.toBeNull();
    errSpy.mockRestore();
  });
});
