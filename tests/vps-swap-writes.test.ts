import { beforeEach, describe, expect, it, vi } from "vitest";

const createSupabaseServiceClient = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: () => createSupabaseServiceClient()
}));

import { reassignInventoryForSwap, setBusinessVpsPointer } from "@/lib/vps/swap-writes";

const FROM = "056034a7-e84c-444d-8d15-747eeb1fa899";
const TO = "6cc2d7ba-a007-49d4-93a4-586967e147f1";

function chain() {
  const qb: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const name of ["update", "select", "eq", "in"]) {
    qb[name] = vi.fn(() => qb);
  }
  qb.maybeSingle = vi.fn();
  return qb;
}

describe("reassignInventoryForSwap", () => {
  beforeEach(() => {
    createSupabaseServiceClient.mockReset();
  });

  it("moves the owner and leaves billing, plan, expiry, and renewal alone", async () => {
    const qb = chain();
    const client = { from: vi.fn(() => qb) };
    qb.maybeSingle
      .mockResolvedValueOnce({
        data: { vm_id: 2017320, state: "assigned", assigned_business_id: FROM },
        error: null
      })
      .mockResolvedValueOnce({
        data: { vm_id: 2017320, assigned_business_id: TO },
        error: null
      });
    await reassignInventoryForSwap(
      {
        vmId: 2017320,
        fromBusinessId: FROM,
        toBusinessId: TO,
        notes: "Swapped. VM was not stopped. Renewal was not turned off.",
        now: new Date("2026-10-17T08:00:00.000Z")
      },
      client as never
    );
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
    const patch = qb.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch).toEqual({
      assigned_business_id: TO,
      assigned_at: "2026-10-17T08:00:00.000Z",
      notes: "Swapped. VM was not stopped. Renewal was not turned off.",
      updated_at: "2026-10-17T08:00:00.000Z"
    });
    expect(patch).not.toHaveProperty("hostinger_billing_subscription_id");
    expect(patch).not.toHaveProperty("plan");
    expect(patch).not.toHaveProperty("expires_at");
    expect(patch).not.toHaveProperty("never_renew");
    expect(patch).not.toHaveProperty("state");
    expect(qb.in).toHaveBeenCalledWith("assigned_business_id", [FROM, TO]);
  });

  it("accepts a retry when the row already names the incoming tenant", async () => {
    const qb = chain();
    qb.maybeSingle
      .mockResolvedValueOnce({
        data: { state: "assigned", assigned_business_id: TO },
        error: null
      })
      .mockResolvedValueOnce({ data: { assigned_business_id: TO }, error: null });
    createSupabaseServiceClient.mockResolvedValue({ from: () => qb });
    await reassignInventoryForSwap({
      vmId: 2017320,
      fromBusinessId: FROM,
      toBusinessId: TO,
      notes: "again"
    });
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });

  it("refuses a read error, a missing row, the wrong state, or the wrong owner", async () => {
    const qb = chain();
    const client = { from: () => qb };
    const input = { vmId: 2017320, fromBusinessId: FROM, toBusinessId: TO, notes: "n" };
    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: { message: "read" } });
    await expect(reassignInventoryForSwap(input, client as never)).rejects.toThrow(/read/);
    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    await expect(reassignInventoryForSwap(input, client as never)).rejects.toThrow(/no row/);
    qb.maybeSingle.mockResolvedValueOnce({ data: { state: "available", assigned_business_id: FROM }, error: null });
    await expect(reassignInventoryForSwap(input, client as never)).rejects.toThrow(/available/);
    qb.maybeSingle.mockResolvedValueOnce({ data: { state: "assigned", assigned_business_id: null }, error: null });
    await expect(reassignInventoryForSwap(input, client as never)).rejects.toThrow(/nobody/);
    qb.maybeSingle.mockResolvedValueOnce({
      data: { state: "assigned", assigned_business_id: "other" },
      error: null
    });
    await expect(reassignInventoryForSwap(input, client as never)).rejects.toThrow(/other/);
  });

  it("refuses a write error or a read-back that is not the incoming tenant", async () => {
    const qb = chain();
    const client = { from: () => qb };
    const input = { vmId: 9, fromBusinessId: FROM, toBusinessId: TO, notes: "n" };
    qb.maybeSingle
      .mockResolvedValueOnce({ data: { state: "assigned", assigned_business_id: FROM }, error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "write" } });
    await expect(reassignInventoryForSwap(input, client as never)).rejects.toThrow(/write/);
    qb.maybeSingle
      .mockResolvedValueOnce({ data: { state: "assigned", assigned_business_id: FROM }, error: null })
      .mockResolvedValueOnce({ data: null, error: null });
    await expect(reassignInventoryForSwap(input, client as never)).rejects.toThrow(/changed under us/);
    qb.maybeSingle
      .mockResolvedValueOnce({ data: { state: "assigned", assigned_business_id: FROM }, error: null })
      .mockResolvedValueOnce({ data: { assigned_business_id: FROM }, error: null });
    await expect(reassignInventoryForSwap(input, client as never)).rejects.toThrow(/changed under us/);
  });
});

describe("setBusinessVpsPointer", () => {
  beforeEach(() => {
    createSupabaseServiceClient.mockReset();
  });

  it("writes the vm id and plan, then reads them back", async () => {
    const qb = chain();
    const client = { from: vi.fn(() => qb) };
    qb.maybeSingle.mockResolvedValueOnce({
      data: { hostinger_vps_id: "2017320", vps_size: "kvm2" },
      error: null
    });
    await setBusinessVpsPointer(
      { businessId: TO, vmId: "2017320", plan: "kvm2" },
      client as never
    );
    expect(qb.update).toHaveBeenCalledWith({ hostinger_vps_id: "2017320", vps_size: "kvm2" });
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();

    const own = chain();
    own.maybeSingle.mockResolvedValueOnce({
      data: { hostinger_vps_id: "2019601", vps_size: "kvm4" },
      error: null
    });
    createSupabaseServiceClient.mockResolvedValue({ from: () => own });
    await setBusinessVpsPointer({ businessId: FROM, vmId: "2019601", plan: "kvm4" });
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });

  it("throws when the write fails or the read-back disagrees", async () => {
    const qb = chain();
    const client = { from: () => qb };
    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: { message: "pointer" } });
    await expect(
      setBusinessVpsPointer({ businessId: FROM, vmId: "1", plan: "kvm2" }, client as never)
    ).rejects.toThrow(/pointer/);
    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    await expect(
      setBusinessVpsPointer({ businessId: FROM, vmId: "1", plan: "kvm2" }, client as never)
    ).rejects.toThrow(/no row written/);
    qb.maybeSingle.mockResolvedValueOnce({
      data: { hostinger_vps_id: "2", vps_size: "kvm2" },
      error: null
    });
    await expect(
      setBusinessVpsPointer({ businessId: FROM, vmId: "1", plan: "kvm2" }, client as never)
    ).rejects.toThrow(/read-back/);
    qb.maybeSingle.mockResolvedValueOnce({
      data: { hostinger_vps_id: "1", vps_size: "kvm4" },
      error: null
    });
    await expect(
      setBusinessVpsPointer({ businessId: FROM, vmId: "1", plan: "kvm2" }, client as never)
    ).rejects.toThrow(/kvm4/);
  });
});
