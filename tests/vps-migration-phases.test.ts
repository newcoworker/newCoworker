import { describe, expect, it } from "vitest";
import {
  firstIncompletePhase,
  isResumableMigrationStatus,
  migrationIdFor,
  migrationStateFromStatus
} from "@/lib/vps/migration-phases";
import type { LatestMigrationStatus } from "@/lib/provisioning/progress";

function status(
  phase: string,
  logStatus: "thinking" | "success" | "error",
  detail: Record<string, unknown> = {}
): NonNullable<LatestMigrationStatus> {
  return {
    phase,
    percent: 25,
    updatedAt: "2026-07-20T12:00:00.000Z",
    logStatus,
    detail
  };
}

describe("migrationIdFor", () => {
  it("scopes an attempt by purpose and first budget start", () => {
    expect(migrationIdFor("term_renewal", 1783000000000)).toBe(
      "term_renewal:1783000000000"
    );
    expect(migrationIdFor("contract_upgrade", 1783000000000)).not.toBe(
      migrationIdFor("term_renewal", 1783000000000)
    );
    expect(migrationIdFor("term_renewal", 1783000000001)).not.toBe(
      migrationIdFor("term_renewal", 1783000000000)
    );
  });
});

describe("isResumableMigrationStatus", () => {
  const nowMs = Date.parse("2026-07-20T12:00:00.000Z");

  it("is false with no prior row", () => {
    expect(isResumableMigrationStatus(null, nowMs)).toBe(false);
  });

  it("is false for a complete row, however recent", () => {
    expect(
      isResumableMigrationStatus(status("migration_complete", "success"), nowMs)
    ).toBe(false);
  });

  it("is true for a recent incomplete row", () => {
    expect(
      isResumableMigrationStatus(status("migration_deploy_waiting", "thinking"), nowMs)
    ).toBe(true);
    expect(
      isResumableMigrationStatus(status("migration_restore", "error"), nowMs)
    ).toBe(true);
  });

  it("is false once the row is past the 6-hour resume horizon", () => {
    const old: LatestMigrationStatus = {
      ...status("migration_deploy", "error"),
      updatedAt: "2026-07-20T05:59:00.000Z"
    };
    expect(isResumableMigrationStatus(old, nowMs)).toBe(false);
  });

  it("is true just inside the 6-hour resume horizon", () => {
    const recent: LatestMigrationStatus = {
      ...status("migration_deploy", "error"),
      updatedAt: "2026-07-20T06:01:00.000Z"
    };
    expect(isResumableMigrationStatus(recent, nowMs)).toBe(true);
  });

  it("is false when the row timestamp does not parse", () => {
    const bad: LatestMigrationStatus = {
      ...status("migration_deploy", "error"),
      updatedAt: "not-a-date"
    };
    expect(isResumableMigrationStatus(bad, nowMs)).toBe(false);
  });
});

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
      migrationId: "term_renewal:1783000000000",
      paidThroughAt: null,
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
      migrationId: `term_renewal:${Date.parse("2026-07-20T12:00:00.000Z")}`,
      paidThroughAt: null,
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

  it("carries the migration id and paid-through stamp", () => {
    const state = migrationStateFromStatus(
      status("migration_deploy", "success", {
        purpose: "term_renewal",
        migrationId: "term_renewal:1783000000000",
        paidThroughAt: "2027-07-21T12:00:00.000Z",
        budgetStartedAtMs: 1783000000000
      })
    );
    expect(state?.migrationId).toBe("term_renewal:1783000000000");
    expect(state?.paidThroughAt).toBe("2027-07-21T12:00:00.000Z");
  });

  it("derives the migration id and a null paid-through for rows written before them", () => {
    const state = migrationStateFromStatus(
      status("migration_deploy", "success", {
        purpose: "term_renewal",
        budgetStartedAtMs: 1783000000000
      })
    );
    expect(state?.migrationId).toBe("term_renewal:1783000000000");
    expect(state?.paidThroughAt).toBeNull();
  });
});
