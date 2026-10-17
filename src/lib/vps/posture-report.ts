/**
 * Read-only billing posture report, the same wording as
 * `debug/vps-posture-check.ts`.
 *
 * The cron's two write calls are replaced with recorders. Findings the
 * check believes it healed are labelled WOULD AUTO-HEAL, and the writes it
 * would have made are listed under their own heading.
 */

import {
  checkVpsBillingPosture,
  isLapseRiskFinding,
  selectEmailWorthyFindings,
  type BillingPostureDeps,
  type BillingPostureFinding
} from "@/lib/vps/billing-posture";

type PostureReportInput = {
  checkedTenantVms: number;
  checkedPoolBoxes: number;
  findings: BillingPostureFinding[];
  heldTransient: BillingPostureFinding[];
  wouldHaveWritten: string[];
  /** When set, only findings for this business are printed. Pool-only findings stay on the fleet report. */
  businessId: string | null;
};

function label(finding: BillingPostureFinding, held: ReadonlySet<BillingPostureFinding>): string {
  if (held.has(finding)) {
    return "LAPSE RISK, emailed only if this lookup already failed in the last 48h";
  }
  return isLapseRiskFinding(finding) ? "LAPSE RISK" : "advisory";
}

function visibleFindings(input: PostureReportInput): BillingPostureFinding[] {
  if (!input.businessId) return input.findings;
  return input.findings.filter((finding) => finding.businessId === input.businessId);
}

function formatPostureReport(input: PostureReportInput): string {
  const held = new Set(input.heldTransient);
  const findings = visibleFindings(input);
  const lines: string[] = [
    "",
    "== VPS billing posture (read-only) ==",
    `checked ${input.checkedTenantVms} tenant VMs, ${input.checkedPoolBoxes} pooled boxes`
  ];
  if (input.businessId) {
    lines.push(`showing findings for business ${input.businessId} only`);
  }

  if (findings.length === 0) {
    lines.push("", "CLEAN: no findings, so the cron would send no email at all.");
  } else {
    const needsHuman = findings.filter((finding) => !finding.autoHealed);
    const healed = findings.filter((finding) => finding.autoHealed);
    lines.push(
      "",
      `${findings.length} finding(s): ${needsHuman.length} needing a human, ${healed.length} the cron would auto-heal.`
    );
    for (const finding of needsHuman) {
      lines.push(
        "",
        `[${label(finding, held)}] ${finding.kind}`,
        `  vm       : ${finding.vmId ?? "none"}`,
        `  business : ${finding.businessName ?? finding.businessId ?? "none"}`,
        `  sub      : ${finding.hostingerBillingSubscriptionId ?? "none"}`,
        `  expires  : ${finding.expiresAt ?? "unknown"}`,
        `  ${finding.detail}`
      );
    }
    for (const finding of healed) {
      lines.push(
        "",
        `[WOULD AUTO-HEAL] ${finding.kind}`,
        `  vm       : ${finding.vmId ?? "none"}`,
        `  business : ${finding.businessName ?? finding.businessId ?? "none"}`,
        `  ${finding.detail}`
      );
    }
  }

  if (input.wouldHaveWritten.length > 0 && !input.businessId) {
    lines.push("", "== NOT PERFORMED (this script never writes) ==");
    for (const line of input.wouldHaveWritten) lines.push(`  - ${line}`);
    lines.push("", "The real cron at 13:00 UTC would do the above.");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Run the production posture check with its two writes replaced by recorders.
 * Nothing is emailed and nothing is written.
 */
export async function runReadOnlyPostureReport(
  deps: Omit<BillingPostureDeps, "enableAutoRenewal" | "retireLapsedPoolVps">,
  businessId: string | null
): Promise<string> {
  const wouldHaveWritten: string[] = [];
  const result = await checkVpsBillingPosture({
    ...deps,
    enableAutoRenewal: async (subscriptionId) => {
      wouldHaveWritten.push(
        `enable Hostinger auto-renew on subscription ${subscriptionId} (a renewal CHARGE)`
      );
    },
    retireLapsedPoolVps: async (vmId, reason) => {
      wouldHaveWritten.push(`retire vps_inventory row for VM ${vmId} (${reason})`);
      return true;
    }
  });
  const { heldTransient } = await selectEmailWorthyFindings(result.findings, async () => "warn");
  return formatPostureReport({
    checkedTenantVms: result.checkedTenantVms,
    checkedPoolBoxes: result.checkedPoolBoxes,
    findings: result.findings,
    heldTransient,
    wouldHaveWritten,
    businessId
  });
}
