import { describe, expect, it } from "vitest";
import {
  FLEET_ACK,
  appendCappedLog,
  assessOpsRequest,
  isOpsKind,
  opsAuditEvent,
  opsStepTotal,
  publicOpsParams,
  stepIsRetryable
} from "@/lib/admin/ops-catalog";

const BIZ = "11111111-1111-4111-8111-111111111111";

describe("ops catalog", () => {
  it("recognizes kinds", () => {
    expect(isOpsKind("box_verify")).toBe(true);
    expect(isOpsKind("deploy_email_worker")).toBe(true);
    expect(isOpsKind("rm")).toBe(false);
    expect(isOpsKind(1)).toBe(false);
  });

  it("retries reads and dry-runs, and refuses to retry a root command or a real migrate", () => {
    expect(stepIsRetryable("vps_exec", false)).toBe(false);
    expect(stepIsRetryable("migrate_vps_size", false)).toBe(false);
    expect(stepIsRetryable("migrate_vps_size", true)).toBe(true);
    expect(stepIsRetryable("redeploy_deploy_client", false)).toBe(true);
    expect(stepIsRetryable("box_verify", false)).toBe(true);
    expect(stepIsRetryable("swap_vps", false)).toBe(true);
    expect(stepIsRetryable("deploy_email_worker", false)).toBe(true);
  });

  it("counts steps", () => {
    expect(opsStepTotal("box_verify", false, -1)).toBe(0);
    expect(opsStepTotal("vps_posture_check", false, 4)).toBe(1);
    expect(opsStepTotal("redeploy_deploy_client", true, 4)).toBe(1);
    expect(opsStepTotal("redeploy_deploy_client", false, 4)).toBe(4);
    expect(opsStepTotal("update_chat_worker", true, 2)).toBe(2);
    expect(opsStepTotal("swap_vps", false, -1)).toBe(0);
    expect(opsStepTotal("swap_vps", true, 4)).toBe(1);
    expect(opsStepTotal("swap_vps", false, 1)).toBe(3);
    expect(opsStepTotal("deploy_email_worker", false, -1)).toBe(0);
    expect(opsStepTotal("deploy_email_worker", true, 6)).toBe(1);
    expect(opsStepTotal("deploy_email_worker", false, 0)).toBe(1);
  });

  it("caps the log and keeps the tail", () => {
    expect(appendCappedLog("hi", " there")).toBe("hi there");
    const cap = 200_000;
    const chunk = "x".repeat(cap);
    const capped = appendCappedLog("head", chunk);
    expect(capped.startsWith("\n[earlier log truncated]\n")).toBe(true);
    expect(capped.length).toBe(cap);
    expect(capped.endsWith("x")).toBe(true);
  });

  it("rejects a body that is not an object", () => {
    expect(assessOpsRequest(null).ok).toBe(false);
    expect(assessOpsRequest([]).ok).toBe(false);
    expect(assessOpsRequest("no").ok).toBe(false);
  });

  it("rejects an unknown kind or scope", () => {
    expect(assessOpsRequest({ kind: "nope", scope: "fleet" })).toMatchObject({
      ok: false,
      message: "Unknown operation"
    });
    expect(assessOpsRequest({ kind: "box_verify", scope: "all" })).toMatchObject({
      ok: false,
      message: "Scope must be tenant or fleet"
    });
  });

  it("requires a uuid for a tenant run and drops a business id on a fleet run", () => {
    expect(assessOpsRequest({ kind: "box_verify", scope: "tenant" })).toMatchObject({
      ok: false,
      message: "A tenant run needs a business id"
    });
    expect(assessOpsRequest({ kind: "box_verify", scope: "tenant", businessId: "nope" })).toMatchObject({
      ok: false
    });
    const fleet = assessOpsRequest({
      kind: "box_verify",
      scope: "fleet",
      businessId: BIZ
    });
    expect(fleet).toMatchObject({ ok: true, businessId: null, dryRun: false, destructive: false });
  });

  it("rejects a non-boolean dryRun and a dry-run on actions that do not have one", () => {
    expect(assessOpsRequest({ kind: "box_verify", scope: "fleet", dryRun: "yes" })).toMatchObject({
      ok: false,
      message: "dryRun must be a boolean"
    });
    expect(assessOpsRequest({ kind: "box_verify", scope: "fleet", dryRun: true })).toMatchObject({
      ok: false,
      message: "This action only reads. It has no dry-run switch."
    });
    expect(assessOpsRequest({ kind: "vps_exec", scope: "fleet", dryRun: true })).toMatchObject({
      ok: false,
      message: "vps-exec has no dry-run. It runs the command."
    });
    expect(assessOpsRequest({ kind: "vps_posture_check", scope: "fleet", dryRun: true })).toMatchObject({
      ok: false,
      message: "This action only reads. It has no dry-run switch."
    });
    expect(assessOpsRequest({ kind: "redeploy_deploy_client", scope: "fleet", dryRun: true })).toMatchObject({
      ok: true,
      dryRun: true
    });
  });

  it("requires the command to be typed twice and a timeout in range", () => {
    const base = { kind: "vps_exec", scope: "tenant", businessId: BIZ, confirm: true };
    expect(assessOpsRequest({ ...base, command: "  " })).toMatchObject({ ok: false });
    expect(assessOpsRequest({ ...base, command: "a".repeat(2001), commandEcho: "a".repeat(2001) })).toMatchObject({
      ok: false
    });
    expect(assessOpsRequest({ ...base, command: "echo\0", commandEcho: "echo\0" })).toMatchObject({
      ok: false
    });
    expect(assessOpsRequest({ ...base, command: "docker ps", commandEcho: "docker" })).toMatchObject({
      ok: false,
      message: "Retype the command to confirm"
    });
    expect(assessOpsRequest({ ...base, command: "docker ps", commandEcho: "docker ps", timeoutSec: 9 })).toMatchObject({
      ok: false
    });
    expect(assessOpsRequest({ ...base, command: "docker ps", commandEcho: "docker ps", timeoutSec: 1.5 })).toMatchObject({
      ok: false
    });
    expect(assessOpsRequest({ ...base, command: "docker ps", commandEcho: "docker ps", timeoutSec: "120" })).toMatchObject({
      ok: false
    });
    expect(assessOpsRequest({ ...base, command: 4, commandEcho: 4 })).toMatchObject({ ok: false });
    expect(assessOpsRequest({ ...base, command: "docker ps", commandEcho: 4 })).toMatchObject({
      ok: false,
      message: "Retype the command to confirm"
    });
    expect(assessOpsRequest({ ...base, command: "docker ps", commandEcho: "docker ps", timeoutSec: 541 })).toMatchObject({
      ok: false
    });
    const timed = assessOpsRequest({
      ...base,
      command: "docker ps",
      commandEcho: "docker ps",
      timeoutSec: 30
    });
    expect(timed).toMatchObject({ ok: true, params: { timeoutSec: 30 } });
    const ok = assessOpsRequest({
      ...base,
      command: "  docker ps  ",
      commandEcho: "docker ps"
    });
    expect(ok).toMatchObject({
      ok: true,
      destructive: true,
      params: { command: "docker ps", timeoutSec: 120 }
    });
  });

  it("requires confirm, and FLEET, before a destructive fleet run", () => {
    expect(
      assessOpsRequest({
        kind: "update_chat_worker",
        scope: "fleet",
        dryRun: false
      })
    ).toMatchObject({ ok: false, message: "Confirmation required" });
    expect(
      assessOpsRequest({
        kind: "update_chat_worker",
        scope: "fleet",
        confirm: true,
        fleetAck: "fleet"
      })
    ).toMatchObject({ ok: false, message: `Type ${FLEET_ACK} to confirm a fleet run` });
    const dry = assessOpsRequest({ kind: "update_chat_worker", scope: "fleet", dryRun: true });
    expect(dry).toMatchObject({ ok: true, dryRun: true, destructive: false });
    const live = assessOpsRequest({
      kind: "redeploy_deploy_client",
      scope: "tenant",
      businessId: BIZ,
      confirm: true,
      ref: "main"
    });
    expect(live).toMatchObject({ ok: true, params: { ref: "bundle" } });
  });

  it("requires a hardware size", () => {
    expect(
      assessOpsRequest({ kind: "migrate_vps_size", scope: "fleet", dryRun: true, size: "kvm9" })
    ).toMatchObject({ ok: false, message: "Size must be kvm1, kvm2, kvm4, or kvm8" });
    expect(
      assessOpsRequest({ kind: "migrate_vps_size", scope: "fleet", dryRun: true, size: "kvm2" })
    ).toMatchObject({ ok: true, params: { size: "kvm2" } });
  });

  it("publishes only the safe params", () => {
    expect(publicOpsParams("vps_exec", {})).toEqual({ command: "", timeoutSec: 120 });
    expect(publicOpsParams("vps_exec", { command: "id", timeoutSec: 30 })).toEqual({
      command: "id",
      timeoutSec: 30
    });
    expect(publicOpsParams("migrate_vps_size", {})).toEqual({ size: "" });
    expect(publicOpsParams("redeploy_deploy_client", { ref: "main" })).toEqual({ ref: "bundle" });
    expect(publicOpsParams("box_verify", { secret: "nope" })).toEqual({});
    expect(publicOpsParams("swap_vps", { otherBusinessId: BIZ, swap: { secret: "nope" } })).toEqual({
      otherBusinessId: BIZ
    });
    expect(publicOpsParams("swap_vps", {})).toEqual({ otherBusinessId: "" });
    expect(publicOpsParams("deploy_email_worker", {})).toEqual({ versionId: "", deployedAt: "" });
    expect(publicOpsParams("deploy_email_worker", { versionId: "ver-1", deployedAt: "2026-10-19T00:00:00.000Z", token: "nope" })).toEqual({
      versionId: "ver-1",
      deployedAt: "2026-10-19T00:00:00.000Z"
    });
  });

  it("writes an audit event for destructive runs and skips reads and dry-runs", () => {
    const base = {
      id: "job",
      scope: "tenant" as const,
      businessId: BIZ,
      actorEmail: "ops@example.com",
      dryRun: false,
      targetIds: [BIZ]
    };
    expect(
      opsAuditEvent({
        ...base,
        kind: "box_verify",
        destructive: false,
        params: {}
      })
    ).toBeNull();
    const exec = opsAuditEvent({
      ...base,
      kind: "vps_exec",
      destructive: true,
      params: {}
    });
    expect(exec).toMatchObject({
      level: "warn",
      event: "admin_vps_exec",
      businessId: BIZ,
      payload: { command: "", timeoutSec: 120, jobId: "job" }
    });
    const migrate = opsAuditEvent({
      ...base,
      kind: "migrate_vps_size",
      scope: "fleet",
      businessId: null,
      destructive: true,
      params: {}
    });
    expect(migrate).toMatchObject({
      level: "info",
      event: "admin_ops_queued",
      payload: { size: "" }
    });
    const redeploy = opsAuditEvent({
      ...base,
      kind: "redeploy_deploy_client",
      destructive: true,
      params: {}
    });
    expect(redeploy?.event).toBe("admin_ops_queued");
    expect(redeploy?.payload).not.toHaveProperty("size");
    const swap = opsAuditEvent({
      ...base,
      kind: "swap_vps",
      destructive: true,
      params: { otherBusinessId: "6cc2d7ba-a007-49d4-93a4-586967e147f1" }
    });
    expect(swap?.payload).toMatchObject({ otherBusinessId: "6cc2d7ba-a007-49d4-93a4-586967e147f1" });
    const bare = opsAuditEvent({
      ...base,
      kind: "swap_vps",
      destructive: true,
      params: {}
    });
    expect(bare?.payload).toMatchObject({ otherBusinessId: "" });
  });

  it("requires the other tenant id, typed again, and refuses a fleet swap", () => {
    const other = "6cc2d7ba-a007-49d4-93a4-586967e147f1";
    expect(assessOpsRequest({ kind: "swap_vps", scope: "fleet", dryRun: true })).toMatchObject({
      ok: false,
      message: "Swap is between two tenants. Open one tenant's admin page."
    });
    expect(
      assessOpsRequest({ kind: "swap_vps", scope: "tenant", businessId: BIZ, dryRun: true })
    ).toMatchObject({ ok: false, message: "The other tenant needs a business id" });
    expect(
      assessOpsRequest({
        kind: "swap_vps",
        scope: "tenant",
        businessId: BIZ,
        otherBusinessId: "nope",
        dryRun: true
      })
    ).toMatchObject({ ok: false });
    expect(
      assessOpsRequest({
        kind: "swap_vps",
        scope: "tenant",
        businessId: BIZ,
        otherBusinessId: BIZ.toUpperCase(),
        dryRun: true
      })
    ).toMatchObject({ ok: false, message: "Pick a different tenant" });
    const dry = assessOpsRequest({
      kind: "swap_vps",
      scope: "tenant",
      businessId: BIZ,
      otherBusinessId: `  ${other.toUpperCase()}  `,
      dryRun: true
    });
    expect(dry).toMatchObject({
      ok: true,
      dryRun: true,
      destructive: false,
      params: { otherBusinessId: other }
    });
    expect(
      assessOpsRequest({
        kind: "swap_vps",
        scope: "tenant",
        businessId: BIZ,
        otherBusinessId: other,
        confirm: true
      })
    ).toMatchObject({ ok: false, message: "Type the other tenant's business id to confirm the swap" });
    expect(
      assessOpsRequest({
        kind: "swap_vps",
        scope: "tenant",
        businessId: BIZ,
        otherBusinessId: other,
        confirm: true,
        swapAck: "wrong"
      })
    ).toMatchObject({ ok: false });
    const live = assessOpsRequest({
      kind: "swap_vps",
      scope: "tenant",
      businessId: BIZ,
      otherBusinessId: other,
      confirm: true,
      swapAck: other.toUpperCase()
    });
    expect(live).toMatchObject({ ok: true, destructive: true, params: { otherBusinessId: other } });
  });

  it("treats the email worker as one fleet deploy", () => {
    expect(assessOpsRequest({ kind: "deploy_email_worker", scope: "tenant", businessId: BIZ, dryRun: true })).toMatchObject({
      ok: false,
      message: "The email worker is one platform worker. Run it from the fleet page."
    });
    expect(assessOpsRequest({ kind: "deploy_email_worker", scope: "fleet", dryRun: true })).toMatchObject({
      ok: true,
      dryRun: true,
      destructive: false,
      businessId: null
    });
    expect(assessOpsRequest({ kind: "deploy_email_worker", scope: "fleet", dryRun: false })).toMatchObject({
      ok: false,
      message: "Confirmation required"
    });
    expect(
      assessOpsRequest({ kind: "deploy_email_worker", scope: "fleet", dryRun: false, confirm: true, fleetAck: "nope" })
    ).toMatchObject({ ok: false, message: `Type ${FLEET_ACK} to confirm a fleet run` });
    const live = assessOpsRequest({
      kind: "deploy_email_worker",
      scope: "fleet",
      dryRun: false,
      confirm: true,
      fleetAck: FLEET_ACK
    });
    expect(live).toMatchObject({ ok: true, destructive: true, scope: "fleet" });
    if (!live.ok) return;
    expect(
      opsAuditEvent({
        id: "job",
        kind: live.kind,
        scope: live.scope,
        businessId: live.businessId,
        actorEmail: "ops@example.com",
        dryRun: false,
        destructive: true,
        params: live.params,
        targetIds: []
      })
    ).toMatchObject({ event: "admin_ops_queued", message: expect.stringContaining("deploy_email_worker") });
  });
});
