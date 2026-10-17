import { describe, expect, it } from "vitest";
import { buildOpsAdminOpsStallEmail } from "@/lib/email/templates/ops-admin-ops-stall";

describe("buildOpsAdminOpsStallEmail", () => {
  it("names the job, the step, and the tenant admin page", () => {
    const email = buildOpsAdminOpsStallEmail({
      jobId: "784a7af5-0000-4000-8000-000000000001",
      kind: "redeploy_deploy_client",
      stepIndex: 4,
      stepTotal: 6,
      stallKicks: 4,
      businessId: "biz-1",
      siteUrl: "https://app.example.com"
    });
    expect(email.subject).toContain("re-kicked 4 times");
    expect(email.subject).toContain("redeploy_deploy_client");
    expect(email.text).toContain("784a7af5-0000-4000-8000-000000000001");
    expect(email.text).toContain("Step: 4/6");
    expect(email.text).toContain("Business id: biz-1");
    expect(email.text).not.toMatch(/\u2014/);
    expect(email.html).toContain("https://app.example.com/admin/biz-1");
  });

  it("links a fleet job to the fleet page", () => {
    const email = buildOpsAdminOpsStallEmail({
      jobId: "job-fleet",
      kind: "box_verify",
      stepIndex: 1,
      stepTotal: 3,
      stallKicks: 5,
      businessId: null,
      siteUrl: "https://app.example.com"
    });
    expect(email.text).toContain("Scope: fleet");
    expect(email.html).toContain("https://app.example.com/admin/fleet");
    expect(email.html).not.toContain("/admin/null");
  });
});
