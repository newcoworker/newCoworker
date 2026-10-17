import { describe, expect, it, vi } from "vitest";
import {
  bootstrapAfterPostInstall,
  bootstrapUnlessStackPresent,
  recordUnrecordedCharge,
  redeployFailoverVm,
  stageFreshBox
} from "@/lib/vps/failover-bootstrap";
import { chargedVmIdFromPurchaseError } from "@/lib/vps/failover-job";

describe("stageFreshBox", () => {
  it("downloads the archive before prepare, and does not prepare when the download fails", async () => {
    const fetchArchive = vi.fn().mockRejectedValue(new Error("repo tarball HTTP 503"));
    const prepare = vi.fn();
    const afterPrepare = vi.fn();
    const bootstrap = vi.fn();
    await expect(
      stageFreshBox({ fetchArchive, prepare, afterPrepare, bootstrap })
    ).rejects.toThrow(/repo tarball HTTP 503/);
    expect(prepare).not.toHaveBeenCalled();
    expect(afterPrepare).not.toHaveBeenCalled();
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it("does not bootstrap when prepare fails", async () => {
    const fetchArchive = vi.fn().mockResolvedValue(Buffer.from("tar"));
    const prepare = vi.fn().mockRejectedValue(new Error("purchase down"));
    const afterPrepare = vi.fn();
    const bootstrap = vi.fn();
    await expect(
      stageFreshBox({ fetchArchive, prepare, afterPrepare, bootstrap })
    ).rejects.toThrow(/purchase down/);
    expect(afterPrepare).not.toHaveBeenCalled();
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it("does not bootstrap when the post-prepare step fails", async () => {
    const box = { id: "box" };
    const fetchArchive = vi.fn().mockResolvedValue(Buffer.from("tar"));
    const prepare = vi.fn().mockResolvedValue(box);
    const afterPrepare = vi.fn().mockRejectedValue(new Error("inventory down"));
    const bootstrap = vi.fn();
    await expect(
      stageFreshBox({ fetchArchive, prepare, afterPrepare, bootstrap })
    ).rejects.toThrow(/inventory down/);
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it("bootstraps with the archive after prepare and the post-prepare step", async () => {
    const box = { id: "box" };
    const archive = Buffer.from("tar");
    const order: string[] = [];
    const fetchArchive = vi.fn(async () => {
      order.push("fetch");
      return archive;
    });
    const prepare = vi.fn(async () => {
      order.push("prepare");
      return box;
    });
    const afterPrepare = vi.fn(async () => {
      order.push("after");
    });
    const bootstrap = vi.fn(async () => {
      order.push("bootstrap");
    });
    const result = await stageFreshBox({ fetchArchive, prepare, afterPrepare, bootstrap });
    expect(result).toBe(box);
    expect(order).toEqual(["fetch", "prepare", "after", "bootstrap"]);
    expect(bootstrap).toHaveBeenCalledWith(box, archive);
  });

  it("retags a bootstrap failure with the paid vm id so a later retry does not buy again", async () => {
    const box = { id: "box" };
    const fetchArchive = vi.fn().mockResolvedValue(Buffer.from("tar"));
    const prepare = vi.fn().mockResolvedValue(box);
    const afterPrepare = vi.fn().mockResolvedValue(undefined);
    const bootstrap = vi.fn().mockRejectedValue(new Error("exit 7"));
    const paidVmId = vi.fn().mockReturnValue(2071799);
    await expect(
      stageFreshBox({ fetchArchive, prepare, afterPrepare, bootstrap, paidVmId })
    ).rejects.toSatisfy((err: unknown) => {
      expect(chargedVmIdFromPurchaseError(err)).toBe("2071799");
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("exit 7");
      return true;
    });
  });

  it("rethrows a bootstrap failure when no paid vm id is available", async () => {
    const fetchArchive = vi.fn().mockResolvedValue(Buffer.from("tar"));
    const prepare = vi.fn().mockResolvedValue({ id: "box" });
    const afterPrepare = vi.fn().mockResolvedValue(undefined);
    const bootstrap = vi.fn().mockRejectedValue(new Error("adopt bootstrap failed"));
    await expect(
      stageFreshBox({
        fetchArchive,
        prepare,
        afterPrepare,
        bootstrap,
        paidVmId: () => null
      })
    ).rejects.toThrow(/adopt bootstrap failed/);

    await expect(
      stageFreshBox({
        fetchArchive,
        prepare,
        afterPrepare,
        bootstrap
      })
    ).rejects.toThrow(/adopt bootstrap failed/);

    const stringFail = vi.fn().mockRejectedValue("string-fail");
    await expect(
      stageFreshBox({
        fetchArchive,
        prepare,
        afterPrepare,
        bootstrap: stringFail,
        paidVmId: () => 5
      })
    ).rejects.toSatisfy((err: unknown) => {
      expect(chargedVmIdFromPurchaseError(err)).toBe("5");
      expect((err as Error).message).toContain("string-fail");
      return true;
    });
  });
});

describe("bootstrapUnlessStackPresent", () => {
  it("skips the download when the box already finished bootstrap", async () => {
    const fetchArchive = vi.fn();
    const bootstrap = vi.fn();
    await expect(
      bootstrapUnlessStackPresent({ probeExitCode: 0, fetchArchive, bootstrap })
    ).resolves.toBe("present");
    expect(fetchArchive).not.toHaveBeenCalled();
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it("downloads and bootstraps when the completion marker is missing", async () => {
    const archive = Buffer.from("tar");
    const fetchArchive = vi.fn().mockResolvedValue(archive);
    const bootstrap = vi.fn().mockResolvedValue(undefined);
    await expect(
      bootstrapUnlessStackPresent({ probeExitCode: 1, fetchArchive, bootstrap })
    ).resolves.toBe("bootstrapped");
    expect(bootstrap).toHaveBeenCalledWith(archive);
  });

  it("does not bootstrap when the download fails", async () => {
    const fetchArchive = vi.fn().mockRejectedValue(new Error("repo tarball HTTP 503"));
    const bootstrap = vi.fn();
    await expect(
      bootstrapUnlessStackPresent({ probeExitCode: 1, fetchArchive, bootstrap })
    ).rejects.toThrow(/503/);
    expect(bootstrap).not.toHaveBeenCalled();
  });
});

describe("bootstrapAfterPostInstall", () => {
  it("waits for the post-install runner before bootstrap when a script is attached", async () => {
    const order: string[] = [];
    const waitForQuiescence = vi.fn(async () => {
      order.push("wait");
    });
    const bootstrap = vi.fn(async () => {
      order.push("bootstrap");
    });
    await bootstrapAfterPostInstall({ wait: true, waitForQuiescence, bootstrap });
    expect(order).toEqual(["wait", "bootstrap"]);
  });

  it("bootstraps immediately when no post-install script was attached", async () => {
    const waitForQuiescence = vi.fn();
    const bootstrap = vi.fn().mockResolvedValue(undefined);
    await bootstrapAfterPostInstall({ wait: false, waitForQuiescence, bootstrap });
    expect(waitForQuiescence).not.toHaveBeenCalled();
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });

  it("does not bootstrap when the quiescence wait fails", async () => {
    const bootstrap = vi.fn();
    await expect(
      bootstrapAfterPostInstall({
        wait: true,
        waitForQuiescence: vi.fn().mockRejectedValue(new Error("ssh down")),
        bootstrap
      })
    ).rejects.toThrow(/ssh down/);
    expect(bootstrap).not.toHaveBeenCalled();
  });
});

describe("recordUnrecordedCharge", () => {
  it("does not write again after the billing id was stored", async () => {
    const record = vi.fn();
    await recordUnrecordedCharge({ alreadyRecorded: true, chargedVmId: "2071799", record });
    expect(record).not.toHaveBeenCalled();
  });

  it("records a numeric charged vm that was never stored", async () => {
    const record = vi.fn().mockResolvedValue(undefined);
    await recordUnrecordedCharge({ alreadyRecorded: false, chargedVmId: "2071799", record });
    expect(record).toHaveBeenCalledWith(2071799);
  });

  it("skips a missing or non-numeric charged id", async () => {
    const record = vi.fn();
    await recordUnrecordedCharge({ alreadyRecorded: false, chargedVmId: null, record });
    await recordUnrecordedCharge({ alreadyRecorded: false, chargedVmId: "vm-x", record });
    expect(record).not.toHaveBeenCalled();
  });
});

describe("redeployFailoverVm", () => {
  it("bootstraps a temp box before redeploy and leaves the home box alone", async () => {
    const redeploy = vi.fn().mockResolvedValue({ ok: true, detail: "redeployed", origin: null });
    const ensureStack = vi.fn().mockResolvedValue(undefined);
    await redeployFailoverVm({
      vmId: "2071799",
      homeVmId: "1991101",
      redeploy,
      ensureStack
    });
    expect(ensureStack).toHaveBeenCalledTimes(1);
    expect(redeploy).toHaveBeenCalledTimes(1);

    ensureStack.mockClear();
    redeploy.mockClear();
    await redeployFailoverVm({
      vmId: " 1991101 ",
      homeVmId: "1991101",
      redeploy,
      ensureStack
    });
    expect(ensureStack).not.toHaveBeenCalled();
    expect(redeploy).toHaveBeenCalledTimes(1);
  });

  it("does not redeploy when staging the temp stack fails", async () => {
    const redeploy = vi.fn();
    const ensureStack = vi.fn().mockRejectedValue(new Error("bootstrap failed"));
    await expect(
      redeployFailoverVm({
        vmId: "2071799",
        homeVmId: "1991101",
        redeploy,
        ensureStack
      })
    ).rejects.toThrow(/bootstrap failed/);
    expect(redeploy).not.toHaveBeenCalled();
  });
});
