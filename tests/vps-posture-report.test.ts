import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BillingPostureFinding } from "@/lib/vps/billing-posture";

vi.mock("@/lib/vps/billing-posture", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/vps/billing-posture")>();
  return {
    ...actual,
    checkVpsBillingPosture: vi.fn()
  };
});

import { checkVpsBillingPosture } from "@/lib/vps/billing-posture";
import { runReadOnlyPostureReport } from "@/lib/vps/posture-report";

function finding(partial: Partial<BillingPostureFinding> = {}): BillingPostureFinding {
  return {
    kind: "tenant_auto_renew_off",
    vmId: 9,
    businessId: "11111111-1111-4111-8111-111111111111",
    businessName: "Acme",
    hostingerBillingSubscriptionId: "sub_1",
    expiresAt: "2026-11-01T00:00:00.000Z",
    autoHealed: false,
    detail: "renewal is off",
    ...partial
  };
}

async function report(opts: {
  findings: BillingPostureFinding[];
  businessId?: string | null;
  checkedTenantVms?: number;
  checkedPoolBoxes?: number;
  write?: boolean;
}): Promise<string> {
  vi.mocked(checkVpsBillingPosture).mockImplementation(async (deps) => {
    if (opts.write) {
      await deps.enableAutoRenewal("sub_1");
      await deps.retireLapsedPoolVps(7, "lapsed");
    }
    return {
      checkedTenantVms: opts.checkedTenantVms ?? 1,
      checkedPoolBoxes: opts.checkedPoolBoxes ?? 0,
      findings: opts.findings
    };
  });
  return runReadOnlyPostureReport({} as never, opts.businessId ?? null);
}

describe("formatPostureReport", () => {
  beforeEach(() => {
    vi.mocked(checkVpsBillingPosture).mockReset();
  });

  it("prints a clean fleet report", async () => {
    const text = await report({
      checkedTenantVms: 2,
      checkedPoolBoxes: 1,
      findings: []
    });
    expect(text).toContain("checked 2 tenant VMs, 1 pooled boxes");
    expect(text).toContain("CLEAN");
    expect(text).not.toContain("NOT PERFORMED");
  });

  it("labels lapse risk, a held flake, an advisory, and a heal", async () => {
    const lapse = finding();
    const held = finding({
      kind: "tenant_vm_unreachable",
      detail: "Hostinger API /vms timed out after 30000ms",
      businessName: null,
      vmId: null,
      hostingerBillingSubscriptionId: null,
      expiresAt: null
    });
    const advisory = finding({
      kind: "stale_assigned_row",
      businessName: null,
      businessId: null,
      detail: "row left behind"
    });
    const healed = finding({
      kind: "pool_box_lapsed_retired",
      autoHealed: true,
      detail: "retired",
      vmId: null,
      businessName: null,
      businessId: null
    });
    const healedNamed = finding({
      kind: "pool_box_lapsed_retired",
      autoHealed: true,
      detail: "retired too",
      vmId: null,
      businessName: null
    });
    const text = await report({
      findings: [lapse, held, advisory, healed, healedNamed],
      write: true
    });
    expect(text).toContain("[LAPSE RISK] tenant_auto_renew_off");
    expect(text).toContain(
      "[VM LOOKUP, emailed only if this lookup already failed in the last 48h] tenant_vm_unreachable"
    );
    expect(text).not.toContain("LAPSE RISK, emailed only if");
    expect(text).toContain("business : 11111111-1111-4111-8111-111111111111");
    expect(text).toContain("vm       : none");
    expect(text).toContain("expires  : unknown");
    expect(text).toContain("[advisory] stale_assigned_row");
    expect(text).toContain("business : none");
    expect(text).toContain("[WOULD AUTO-HEAL] pool_box_lapsed_retired");
    expect(text).toContain("business : none");
    expect(text).toContain(`business : ${finding().businessId}`);
    expect(text).toContain("3 needing a human, 2 the cron would auto-heal");
    expect(text).toContain("NOT PERFORMED");
    expect(text).toContain("13:00 UTC");
  });

  it("filters a tenant report and hides the write list", async () => {
    const mine = finding();
    const other = finding({ businessId: "22222222-2222-4222-8222-222222222222", businessName: "Other" });
    const text = await report({
      checkedTenantVms: 2,
      findings: [mine, other],
      businessId: mine.businessId,
      write: true
    });
    expect(text).toContain(`showing findings for business ${mine.businessId} only`);
    expect(text).toContain("Acme");
    expect(text).not.toContain("Other");
    expect(text).not.toContain("NOT PERFORMED");
  });

  it("prints clean for a tenant with no matching findings", async () => {
    const text = await report({
      findings: [finding({ businessId: "other" })],
      businessId: "11111111-1111-4111-8111-111111111111"
    });
    expect(text).toContain("CLEAN");
  });
});

describe("runReadOnlyPostureReport", () => {
  beforeEach(() => {
    vi.mocked(checkVpsBillingPosture).mockReset();
  });

  it("records the writes the cron would have made and holds a first flake", async () => {
    vi.mocked(checkVpsBillingPosture).mockImplementation(async (deps) => {
      await deps.enableAutoRenewal("sub_test");
      await deps.retireLapsedPoolVps(7, "lapsed");
      return {
        checkedTenantVms: 1,
        checkedPoolBoxes: 1,
        findings: [
          finding({
            kind: "tenant_vm_unreachable",
            detail: "Hostinger API /api/vps/v1/virtual-machines/7 timed out after 30000ms",
            autoHealed: false
          })
        ]
      };
    });
    const text = await runReadOnlyPostureReport({} as never, null);
    expect(text).toContain("enable Hostinger auto-renew on subscription sub_test");
    expect(text).toContain("retire vps_inventory row for VM 7 (lapsed)");
    expect(text).toContain(
      "[VM LOOKUP, emailed only if this lookup already failed in the last 48h] tenant_vm_unreachable"
    );
    expect(text).not.toContain("LAPSE RISK");
  });

  it("labels a hard lookup miss as a VM lookup, not lapse risk or advisory", async () => {
    vi.mocked(checkVpsBillingPosture).mockResolvedValue({
      checkedTenantVms: 1,
      checkedPoolBoxes: 0,
      findings: [
        finding({
          kind: "tenant_vm_unreachable",
          detail: "VM lookup failed: HTTP 404",
          autoHealed: false
        })
      ]
    });
    const text = await runReadOnlyPostureReport({} as never, null);
    expect(text).toContain("[VM LOOKUP] tenant_vm_unreachable");
    expect(text).not.toContain("LAPSE RISK");
    expect(text).not.toContain("[advisory]");
    expect(text).not.toContain("emailed only if this lookup already failed");
  });
});
