import { describe, expect, it, vi } from "vitest";
import { chargedVmIdFromPurchaseError, runFailoverJob } from "@/lib/vps/failover-job";

const input = {
  businessId: "biz",
  homeVmId: "100",
  tempVmId: null as string | null,
  plan: "kvm2"
};

function deps() {
  return {
    purchase: vi.fn(async () => ({ vmId: "200", spendCents: 900 })),
    adopt: vi.fn(async () => undefined),
    redeploy: vi.fn(
      async (): Promise<{ ok: boolean; detail: string; origin: string | null }> => ({
        ok: true,
        detail: "redeployed",
        origin: "wss://voice.example"
      })
    ),
    quiesce: vi.fn(async () => ({ ok: true, detail: "quiesced" }))
  };
}

describe("chargedVmIdFromPurchaseError", () => {
  it("reads only a PostPurchaseProvisionError with a finite vm id", () => {
    expect(chargedVmIdFromPurchaseError(null)).toBeNull();
    expect(chargedVmIdFromPurchaseError("x")).toBeNull();
    expect(chargedVmIdFromPurchaseError(new Error("no"))).toBeNull();
    expect(
      chargedVmIdFromPurchaseError({ name: "PostPurchaseProvisionError", virtualMachineId: "200" })
    ).toBeNull();
    expect(
      chargedVmIdFromPurchaseError({ name: "PostPurchaseProvisionError", virtualMachineId: Number.NaN })
    ).toBeNull();
    expect(
      chargedVmIdFromPurchaseError({ name: "Other", virtualMachineId: 200 })
    ).toBeNull();
    expect(
      chargedVmIdFromPurchaseError({ name: "PostPurchaseProvisionError", virtualMachineId: 200 })
    ).toBe("200");
  });
});

describe("runFailoverJob", () => {
  it("does not buy a second time when a temp vm is already recorded", async () => {
    const d = deps();
    await expect(
      runFailoverJob({ ...input, kind: "purchase", tempVmId: "200" }, d)
    ).resolves.toEqual({
      tempVmId: "200",
      spendCents: null,
      origin: null,
      detail: "already_purchased"
    });
    expect(d.purchase).not.toHaveBeenCalled();
  });

  it("returns a purchase, and keeps a charged vm id when setup throws", async () => {
    const d = deps();
    await expect(runFailoverJob({ ...input, kind: "purchase" }, d)).resolves.toEqual({
      tempVmId: "200",
      spendCents: 900,
      origin: null,
      detail: "purchased"
    });

    d.purchase.mockRejectedValueOnce({
      name: "PostPurchaseProvisionError",
      virtualMachineId: 201
    });
    await expect(runFailoverJob({ ...input, kind: "purchase" }, d)).resolves.toEqual({
      tempVmId: "201",
      spendCents: null,
      origin: null,
      detail: "charged_unready"
    });

    d.purchase.mockRejectedValueOnce(new Error("card"));
    await expect(runFailoverJob({ ...input, kind: "purchase" }, d)).rejects.toThrow("card");
  });

  it("refuses a temp step without a distinct temp vm", async () => {
    const d = deps();
    await expect(runFailoverJob({ ...input, kind: "adopt", tempVmId: "  " }, d)).rejects.toThrow(
      "missing_temp_vm"
    );
    await expect(runFailoverJob({ ...input, kind: "deploy_temp", tempVmId: "100" }, d)).rejects.toThrow(
      "missing_temp_vm"
    );
    expect(d.adopt).not.toHaveBeenCalled();
  });

  it("adopts, redeploys, and quiesces the temp box", async () => {
    const d = deps();
    await expect(runFailoverJob({ ...input, kind: "adopt", tempVmId: "200" }, d)).resolves.toMatchObject({
      detail: "adopted",
      tempVmId: "200"
    });
    expect(d.adopt).toHaveBeenCalledWith("200");

    await expect(
      runFailoverJob({ ...input, kind: "deploy_temp", tempVmId: "200" }, d)
    ).resolves.toMatchObject({ detail: "redeployed", origin: "wss://voice.example" });
    expect(d.redeploy).toHaveBeenCalledWith("200");

    d.redeploy.mockResolvedValueOnce({ ok: false, detail: "", origin: null });
    await expect(
      runFailoverJob({ ...input, kind: "deploy_temp", tempVmId: "200" }, d)
    ).rejects.toThrow("temp_redeploy_failed");

    await expect(
      runFailoverJob({ ...input, kind: "quiesce_temp", tempVmId: "200" }, d)
    ).resolves.toMatchObject({ detail: "quiesced" });
    d.quiesce.mockResolvedValueOnce({ ok: false, detail: "" });
    await expect(
      runFailoverJob({ ...input, kind: "quiesce_temp", tempVmId: "200" }, d)
    ).rejects.toThrow("quiesce_failed");
  });

  it("redeploys the home box and refuses a blank home id", async () => {
    const d = deps();
    await expect(runFailoverJob({ ...input, kind: "deploy_home", homeVmId: " " }, d)).rejects.toThrow(
      "missing_home_vm"
    );
    await expect(runFailoverJob({ ...input, kind: "deploy_home", tempVmId: "200" }, d)).resolves.toMatchObject({
      detail: "redeployed",
      tempVmId: "200"
    });
    await expect(runFailoverJob({ ...input, kind: "deploy_home" }, d)).resolves.toMatchObject({
      tempVmId: null
    });
    expect(d.redeploy).toHaveBeenCalledWith("100");
    d.redeploy.mockResolvedValueOnce({ ok: false, detail: "", origin: null });
    await expect(runFailoverJob({ ...input, kind: "deploy_home" }, d)).rejects.toThrow(
      "home_redeploy_failed"
    );
    d.redeploy.mockResolvedValueOnce({ ok: false, detail: "ssh", origin: null });
    await expect(runFailoverJob({ ...input, kind: "deploy_home" }, d)).rejects.toThrow("ssh");
  });
});
