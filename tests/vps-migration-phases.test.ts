import { describe, expect, it } from "vitest";
import {
  firstIncompletePhase,
  migrationStateFromStatus
} from "@/lib/vps/migration-phases";
import type { LatestMigrationStatus } from "@/lib/provisioning/progress";

function status(
  phase: string,
  logStatus: "thinking" | "success" | "error",
  detail: Record<string, unknown> = {}
): LatestMigrationStatus {
  return {
    phase,
    percent: 25,
    updatedAt: "2026-07-20T12:00:00.000Z",
    logStatus,
    detail
  };
}

describe("firstIncompletePhase", () => {
  it("starts from deploy with no prior row", () => {
    expect(firstIncompletePhase(null)).toBe("deploy");
  });

  it("returns null once the migration is complete", () => {
    expect(firstIncompletePhase(status("migration_complete", "success"))).toBeNull();
  });

  it("resumes a still-building deploy from deploy", () => {
    expect(firstIncompletePhase(status("migration_deploy_waiting", "thinking"))).toBe("deploy");
  });

  it("re-runs a failed deploy, advances past a successful one", () => {
    expect(firstIncompletePhase(status("migration_deploy", "error"))).toBe("deploy");
    expect(firstIncompletePhase(status("migration_deploy", "success"))).toBe("restore");
  });

  it("re-runs a failed restore, advances past a successful one", () => {
    expect(firstIncompletePhase(status("migration_restore", "error"))).toBe("restore");
    expect(firstIncompletePhase(status("migration_restore", "success"))).toBe("verify");
  });

  it("re-runs a failed verify, advances past a successful one", () => {
    expect(firstIncompletePhase(status("migration_verify", "error"))).toBe("verify");
    expect(firstIncompletePhase(status("migration_verify", "success"))).toBe("cutover");
  });

  it("always re-runs cutover: success is recorded as migration_complete, never as a cutover row", () => {
    expect(firstIncompletePhase(status("migration_cutover", "error"))).toBe("cutover");
    expect(firstIncompletePhase(status("migration_cutover", "success"))).toBe("cutover");
  });

  it("starts a pre-migration or unknown-phase row from deploy", () => {
    expect(firstIncompletePhase(status("purchase_pending", "thinking"))).toBe("deploy");
    expect(firstIncompletePhase(status("purchase_pending", "error"))).toBe("deploy");
    expect(firstIncompletePhase(status("something_new", "success"))).toBe("deploy");
  });
});

describe("migrationStateFromStatus", () => {
  it("returns null with no prior row", () => {
    expect(migrationStateFromStatus(null)).toBeNull();
  });

  it("rebuilds the full state from a complete detail bag", () => {
    const state = migrationStateFromStatus(
      status("migration_deploy", "success", {
        purpose: "term_renewal",
        requestedBy: "term-renewal-sweep",
        tier: "standard",
        vpsSize: "kvm2",
        billingPeriod: "biennial",
        hostingerTerm: "2y",
        oldVmId: 1800985,
        oldBillingId: "hbs-old",
        newVmId: 1900001,
        newBillingId: "hbs-new",
        orderId: "ord-1",
        backupPath: "backups/biz.tgz",
        budgetStartedAtMs: 1783000000000,
        waitingVmId: 2206540,
        restoreError: "boom",
        restoreFailedAt: "2026-07-20T12:05:00.000Z",
        decisionEmailSent: true
      })
    );
    expect(state).toEqual({
      purpose: "term_renewal",
      requestedBy: "term-renewal-sweep",
      tier: "standard",
      vpsSize: "kvm2",
      billingPeriod: "biennial",
      hostingerTerm: "2y",
      oldVmId: 1800985,
      oldBillingId: "hbs-old",
      newVmId: 1900001,
      newBillingId: "hbs-new",
      orderId: "ord-1",
      backupPath: "backups/biz.tgz",
      budgetStartedAtMs: 1783000000000,
      waitingVmId: 2206540,
      restoreError: "boom",
      restoreFailedAt: "2026-07-20T12:05:00.000Z",
      decisionEmailSent: true
    });
  });

  it("falls back to defaults for a sparse detail bag", () => {
    const state = migrationStateFromStatus(status("migration_deploy", "success", {}));
    expect(state).toEqual({
      purpose: "term_renewal",
      requestedBy: "term-renewal-sweep",
      tier: "standard",
      vpsSize: "kvm2",
      billingPeriod: null,
      hostingerTerm: null,
      oldVmId: null,
      oldBillingId: null,
      newVmId: null,
      newBillingId: null,
      orderId: null,
      backupPath: null,
      budgetStartedAtMs: Date.parse("2026-07-20T12:00:00.000Z"),
      waitingVmId: null,
      restoreError: null,
      restoreFailedAt: null,
      decisionEmailSent: false
    });
  });

  it("treats wrong-typed detail values as missing", () => {
    const state = migrationStateFromStatus(
      status("migration_deploy", "success", {
        purpose: 7,
        requestedBy: null,
        tier: ["standard"],
        vpsSize: 2,
        oldVmId: "1800985",
        newVmId: Number.NaN,
        budgetStartedAtMs: "not-a-date",
        decisionEmailSent: "yes"
      })
    );
    expect(state?.purpose).toBe("term_renewal");
    expect(state?.requestedBy).toBe("term-renewal-sweep");
    expect(state?.tier).toBe("standard");
    expect(state?.vpsSize).toBe("kvm2");
    expect(state?.oldVmId).toBeNull();
    expect(state?.newVmId).toBeNull();
    expect(state?.budgetStartedAtMs).toBe(Date.parse("2026-07-20T12:00:00.000Z"));
    expect(state?.decisionEmailSent).toBe(false);
  });
});
