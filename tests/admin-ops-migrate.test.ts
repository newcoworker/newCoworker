import { describe, expect, it, vi } from "vitest";
import { applyVpsSizeForOps, type ApplyMigrateDeps } from "@/lib/admin/ops-migrate";
import type { MigrateVpsSizeOutcome } from "@/lib/vps/migrate-size";

const migrated: MigrateVpsSizeOutcome = {
  ok: true,
  fromSize: "kvm2",
  toSize: "kvm4",
  oldVmId: 1,
  newVmId: "77",
  newVmIp: null,
  oldBillingHandling: "stopped"
};

function deps(partial: Partial<ApplyMigrateDeps> = {}): ApplyMigrateDeps {
  return {
    tryClaim: vi.fn(async () => true),
    release: vi.fn(async () => undefined),
    migrate: vi.fn(async () => migrated),
    migrateDeps: {} as ApplyMigrateDeps["migrateDeps"],
    sendOpsEmail: vi.fn(async () => undefined),
    logError: vi.fn(),
    logWarn: vi.fn(),
    ...partial
  };
}

const input = {
  businessId: "11111111-1111-4111-8111-111111111111",
  businessName: "Acme",
  fromSize: "kvm2",
  targetSize: "kvm4" as const,
  requestedBy: "ops@example.com"
};

describe("applyVpsSizeForOps", () => {
  it("refuses a second claim", async () => {
    const d = deps({ tryClaim: vi.fn(async () => false) });
    const result = await applyVpsSizeForOps(input, d);
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/already in flight/);
    expect(d.release).not.toHaveBeenCalled();
  });

  it("returns the new vm id and releases the lock", async () => {
    const d = deps();
    const result = await applyVpsSizeForOps(input, d);
    expect(result).toEqual({ ok: true, detail: "new vm 77" });
    expect(d.release).toHaveBeenCalledWith(input.businessId);
  });

  it("logs an engine failure", async () => {
    const refused: MigrateVpsSizeOutcome = { ok: false, stage: "provision", error: "no capacity" };
    const d = deps({
      migrate: vi.fn(async () => refused)
    });
    const result = await applyVpsSizeForOps(input, d);
    expect(result).toEqual({ ok: false, detail: "provision: no capacity" });
    expect(d.logError).toHaveBeenCalled();
    expect(d.release).toHaveBeenCalled();
  });

  it("emails when the engine throws, and still releases", async () => {
    const d = deps({ migrate: vi.fn(async () => { throw new Error("crash"); }) });
    const result = await applyVpsSizeForOps(input, d);
    expect(result).toEqual({ ok: false, detail: "crash" });
    expect(d.sendOpsEmail).toHaveBeenCalledWith(expect.objectContaining({ phase: "failed", detail: expect.stringContaining("crash") }));
  });

  it("logs a string crash and a failed email", async () => {
    const d = deps({
      migrate: vi.fn(async () => { throw "boom"; }),
      sendOpsEmail: vi.fn(async () => { throw "mail-down"; })
    });
    const result = await applyVpsSizeForOps(input, d);
    expect(result.detail).toBe("boom");
    expect(d.logWarn).toHaveBeenCalledWith("admin ops migration crash email failed", expect.objectContaining({ error: "mail-down" }));
  });

  it("logs an Error from the email and from the lock release", async () => {
    const d = deps({
      migrate: vi.fn(async () => { throw new Error("crash"); }),
      sendOpsEmail: vi.fn(async () => { throw new Error("smtp"); }),
      release: vi.fn(async () => { throw new Error("lock"); })
    });
    await applyVpsSizeForOps(input, d);
    expect(d.logWarn).toHaveBeenCalledWith("admin ops migration crash email failed", expect.objectContaining({ error: "smtp" }));
    expect(d.logWarn).toHaveBeenCalledWith("admin ops migration lock release failed", expect.objectContaining({ error: "lock" }));
  });

  it("logs a string from the lock release", async () => {
    const d = deps({ release: vi.fn(async () => { throw "nope"; }) });
    const result = await applyVpsSizeForOps(input, d);
    expect(result.ok).toBe(true);
    expect(d.logWarn).toHaveBeenCalledWith("admin ops migration lock release failed", expect.objectContaining({ error: "nope" }));
  });
});
