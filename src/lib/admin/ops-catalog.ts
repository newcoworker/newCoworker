/**
 * What an admin can start from the fleet page or a tenant page, and the
 * confirmation rules around it.
 *
 * Read-only actions (billing posture, box verify) run as soon as an admin
 * asks. Everything that changes a box requires `confirm: true`, and a fleet
 * run also requires the operator to type FLEET. vps-exec adds a third check:
 * the command must be typed twice, because it is an arbitrary root shell.
 * A VPS swap is tenant-only: the operator types the other tenant's business
 * id, then types it again. The swap keeps both VMs running and leaves
 * renewal as it is.
 */

import { isVpsSize } from "@/lib/vps/size";

const OPS_KINDS = [
  "update_chat_worker",
  "vps_exec",
  "migrate_vps_size",
  "vps_posture_check",
  "box_verify",
  "redeploy_deploy_client",
  "swap_vps",
  "deploy_email_worker"
] as const;

export type OpsKind = (typeof OPS_KINDS)[number];
export type OpsScope = "tenant" | "fleet";

export const FLEET_ACK = "FLEET";
const VPS_EXEC_TIMEOUT_DEFAULT = 120;
const VPS_EXEC_TIMEOUT_MIN = 10;
const VPS_EXEC_TIMEOUT_MAX = 540;
const VPS_EXEC_COMMAND_MAX = 2000;
const OPS_LOG_CAP = 200_000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isOpsKind(value: unknown): value is OpsKind {
  return typeof value === "string" && (OPS_KINDS as readonly string[]).includes(value);
}

function opsKindSupportsDryRun(kind: OpsKind): boolean {
  return (
    kind === "update_chat_worker" ||
    kind === "migrate_vps_size" ||
    kind === "redeploy_deploy_client" ||
    kind === "swap_vps" ||
    kind === "deploy_email_worker"
  );
}

/** Posture and box verify only read. They have no dry-run switch. */
function opsKindIsReadOnly(kind: OpsKind): boolean {
  return kind === "vps_posture_check" || kind === "box_verify";
}

/**
 * A crashed step may be run again when the action is safe to repeat.
 * vps-exec and a real hardware migration are not: the command may have
 * already run, and a second migrate would buy another box.
 */
export function stepIsRetryable(kind: OpsKind, dryRun: boolean): boolean {
  if (kind === "vps_exec") return false;
  if (kind === "migrate_vps_size" && !dryRun) return false;
  return true;
}

/**
 * Posture is one report. A redeploy dry-run resolves the bundle once and
 * lists every target. Every other action is one step per target.
 */
export function opsStepTotal(kind: OpsKind, dryRun: boolean, targetCount: number): number {
  if (targetCount < 0) return 0;
  if (kind === "vps_posture_check" || kind === "deploy_email_worker") return 1;
  if (kind === "redeploy_deploy_client" && dryRun) return 1;
  if (kind === "swap_vps") return dryRun ? 1 : 3;
  return targetCount;
}

export function appendCappedLog(existing: string, chunk: string): string {
  const next = `${existing}${chunk}`;
  if (next.length <= OPS_LOG_CAP) return next;
  const marker = "\n[earlier log truncated]\n";
  const tail = next.slice(next.length - (OPS_LOG_CAP - marker.length));
  return `${marker}${tail}`;
}

export type OpsAssessment =
  | { ok: false; message: string }
  | {
      ok: true;
      kind: OpsKind;
      scope: OpsScope;
      businessId: string | null;
      dryRun: boolean;
      destructive: boolean;
      params: Record<string, unknown>;
    };

function asRecord(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

export function assessOpsRequest(body: unknown): OpsAssessment {
  const record = asRecord(body);
  if (!record) return { ok: false, message: "Invalid request" };

  if (!isOpsKind(record.kind)) {
    return { ok: false, message: "Unknown operation" };
  }
  const kind = record.kind;
  if (record.scope !== "tenant" && record.scope !== "fleet") {
    return { ok: false, message: "Scope must be tenant or fleet" };
  }
  const scope: OpsScope = record.scope;

  let businessId: string | null = null;
  if (scope === "tenant") {
    if (typeof record.businessId !== "string" || !UUID_RE.test(record.businessId)) {
      return { ok: false, message: "A tenant run needs a business id" };
    }
    businessId = record.businessId;
  }

  if (record.dryRun !== undefined && typeof record.dryRun !== "boolean") {
    return { ok: false, message: "dryRun must be a boolean" };
  }
  const dryRun = record.dryRun === true;
  if (dryRun && !opsKindSupportsDryRun(kind)) {
    return {
      ok: false,
      message: opsKindIsReadOnly(kind)
        ? "This action only reads. It has no dry-run switch."
        : "vps-exec has no dry-run. It runs the command."
    };
  }

  const params: Record<string, unknown> = {};
  if (kind === "vps_exec") {
    const command = typeof record.command === "string" ? record.command.trim() : "";
    if (!command || command.length > VPS_EXEC_COMMAND_MAX || command.includes("\0")) {
      return {
        ok: false,
        message: `Command must be 1 to ${VPS_EXEC_COMMAND_MAX} characters`
      };
    }
    const echo = typeof record.commandEcho === "string" ? record.commandEcho.trim() : "";
    if (echo !== command) {
      return { ok: false, message: "Retype the command to confirm" };
    }
    let timeoutSec = VPS_EXEC_TIMEOUT_DEFAULT;
    if (record.timeoutSec !== undefined) {
      if (
        typeof record.timeoutSec !== "number" ||
        !Number.isInteger(record.timeoutSec) ||
        record.timeoutSec < VPS_EXEC_TIMEOUT_MIN ||
        record.timeoutSec > VPS_EXEC_TIMEOUT_MAX
      ) {
        return {
          ok: false,
          message: `Timeout must be an integer from ${VPS_EXEC_TIMEOUT_MIN} to ${VPS_EXEC_TIMEOUT_MAX} seconds`
        };
      }
      timeoutSec = record.timeoutSec;
    }
    params.command = command;
    params.timeoutSec = timeoutSec;
  }

  if (kind === "migrate_vps_size") {
    if (typeof record.size !== "string" || !isVpsSize(record.size)) {
      return { ok: false, message: "Size must be kvm1, kvm2, kvm4, or kvm8" };
    }
    params.size = record.size;
  }

  if (kind === "redeploy_deploy_client") {
    // The server packs the deployment bundle. A client-supplied git ref is
    // not a checkout this process has, so it is not honored.
    params.ref = "bundle";
  }

  if (kind === "deploy_email_worker" && scope !== "fleet") {
    return { ok: false, message: "The email worker is one platform worker. Run it from the fleet page." };
  }

  if (kind === "swap_vps") {
    if (scope !== "tenant") {
      return { ok: false, message: "Swap is between two tenants. Open one tenant's admin page." };
    }
    const other =
      typeof record.otherBusinessId === "string" ? record.otherBusinessId.trim().toLowerCase() : "";
    if (!UUID_RE.test(other)) {
      return { ok: false, message: "The other tenant needs a business id" };
    }
    if (other === businessId!.toLowerCase()) {
      return { ok: false, message: "Pick a different tenant" };
    }
    params.otherBusinessId = other;
  }

  const destructive = !opsKindIsReadOnly(kind) && !dryRun;
  if (destructive && record.confirm !== true) {
    return { ok: false, message: "Confirmation required" };
  }
  if (destructive && scope === "fleet" && record.fleetAck !== FLEET_ACK) {
    return { ok: false, message: `Type ${FLEET_ACK} to confirm a fleet run` };
  }
  if (destructive && kind === "swap_vps") {
    const ack = typeof record.swapAck === "string" ? record.swapAck.trim().toLowerCase() : "";
    if (ack !== params.otherBusinessId) {
      return { ok: false, message: "Type the other tenant's business id to confirm the swap" };
    }
  }

  return { ok: true, kind, scope, businessId, dryRun, destructive, params };
}

/** Fields the browser is allowed to see again. Commands stay, secrets never arrive here. */
export function publicOpsParams(kind: OpsKind, params: Record<string, unknown>): Record<string, unknown> {
  if (kind === "vps_exec") {
    return { command: params.command ?? "", timeoutSec: params.timeoutSec ?? VPS_EXEC_TIMEOUT_DEFAULT };
  }
  if (kind === "migrate_vps_size") return { size: params.size ?? "" };
  if (kind === "redeploy_deploy_client") return { ref: "bundle" };
  if (kind === "swap_vps") return { otherBusinessId: params.otherBusinessId ?? "" };
  if (kind === "deploy_email_worker") {
    return {
      versionId: typeof params.versionId === "string" ? params.versionId : "",
      deployedAt: typeof params.deployedAt === "string" ? params.deployedAt : ""
    };
  }
  return {};
}

export type OpsAuditInput = {
  id: string;
  kind: OpsKind;
  scope: OpsScope;
  businessId: string | null;
  actorEmail: string;
  dryRun: boolean;
  destructive: boolean;
  params: Record<string, unknown>;
  targetIds: string[];
};

export function opsAuditEvent(input: OpsAuditInput): {
  businessId: string | null;
  source: string;
  level: "info" | "warn";
  event: string;
  message: string;
  payload: Record<string, unknown>;
} | null {
  if (!input.destructive) return null;
  const payload: Record<string, unknown> = {
    jobId: input.id,
    scope: input.scope,
    actorEmail: input.actorEmail,
    targetIds: input.targetIds
  };
  if (input.kind === "vps_exec") {
    payload.command = input.params.command ?? "";
    payload.timeoutSec = input.params.timeoutSec ?? VPS_EXEC_TIMEOUT_DEFAULT;
    return {
      businessId: input.businessId,
      source: "admin-ops",
      level: "warn",
      event: "admin_vps_exec",
      message: `${input.actorEmail} queued a ${input.scope} root command`,
      payload
    };
  }
  if (input.kind === "migrate_vps_size") payload.size = input.params.size ?? "";
  if (input.kind === "swap_vps") payload.otherBusinessId = input.params.otherBusinessId ?? "";
  return {
    businessId: input.businessId,
    source: "admin-ops",
    level: "info",
    event: "admin_ops_queued",
    message: `${input.actorEmail} queued ${input.kind} (${input.scope})`,
    payload
  };
}
