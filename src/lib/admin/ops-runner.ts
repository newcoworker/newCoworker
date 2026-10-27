/**
 * One step of an admin ops job.
 *
 * The HTTP handler claims the row, calls this, saves, and if targets
 * remain, kicks a fresh invocation. Each invocation does one box, so a
 * fleet redeploy is not stuck inside a single request timeout.
 */

import { appendCappedLog, stepIsRetryable, type OpsKind } from "@/lib/admin/ops-catalog";
import type { OpsJobRow, OpsStepResult, OpsTarget } from "@/lib/admin/ops-jobs";

/**
 * How long one invocation owns the row. Must stay longer than
 * `maxDuration` on the admin ops worker route (1800s). A shorter lease
 * lets Resume claim the row and start the next box while this invocation
 * is still inside the function.
 */
export const OPS_LEASE_MS = 40 * 60 * 1000;
const BOX_VERIFY_TIMEOUT_MS = 60_000;
const OUTPUT_TAIL = 8_000;

type OpsSshResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
};

type OpsSshKey = {
  id: string;
  ssh_username: string;
  private_key_pem: string;
  host_key_fingerprint?: string | null;
};

type OpsSwapTick = "next" | "again" | "wait";

export type OpsRunnerDeps = {
  now: () => Date;
  redact: (text: string) => string;
  isCancelled: (id: string) => Promise<boolean>;
  markInflight: (job: OpsJobRow) => Promise<void>;
  loadKey: (businessId: string) => Promise<OpsSshKey | null>;
  resolveIp: (vpsId: string) => Promise<string | null>;
  sshExec: (opts: {
    host: string;
    username: string;
    privateKeyPem: string;
    command: string;
    timeoutMs: number;
  }) => Promise<OpsSshResult>;
  sshExecPinned: (
    key: OpsSshKey,
    opts: {
      host: string;
      port: number;
      username: string;
      privateKeyPem: string;
      command: string;
      stdin?: string;
      timeoutMs: number;
    }
  ) => Promise<OpsSshResult>;
  sharedNote: (businessId: string) => string | null;
  /**
   * Pack the deployed chat-worker and describe it. No SSH. A throw means
   * the bundle is not safe to ship, so the dry-run fails before any box.
   */
  previewChatWorkerUpdate: () => Promise<string>;
  /**
   * Install the deployed chat-worker on one box. Packs first and throws
   * before SSH when the bundle or the deployed commit is not safe to ship.
   */
  updateChatWorker: (target: OpsTarget) => Promise<{ ok: boolean; detail: string; output: string }>;
  boxVerifyCommand: string;
  postureReport: (businessId: string | null) => Promise<string>;
  migratePreview: (target: OpsTarget, size: string) => Promise<string>;
  migrateApply: (target: OpsTarget, size: string, actor: string) => Promise<{ ok: boolean; detail: string }>;
  redeployPreview: (targets: OpsTarget[]) => Promise<string>;
  redeployOne: (target: OpsTarget) => Promise<{ ok: boolean; detail: string; output: string }>;
  /**
   * One phase of a two-tenant VPS swap. `again` repeats this step on a
   * fresh invocation. `wait` parks the job until a later probe.
   */
  swapTick: (job: OpsJobRow, log: (line: string) => void) => Promise<OpsSwapTick>;
  emailWorkerPreview: () => Promise<{
    ok: boolean;
    detail: string;
    output: string;
    versionId: string | null;
    deployedAt: string | null;
  }>;
  deployEmailWorker: () => Promise<{
    ok: boolean;
    detail: string;
    output: string;
    versionId: string | null;
    deployedAt: string | null;
  }>;
};

export type OpsIo = {
  load: (id: string) => Promise<OpsJobRow | null>;
  claim: (id: string) => Promise<OpsJobRow | null>;
  save: (job: OpsJobRow) => Promise<boolean>;
  kick: (id: string) => Promise<void>;
  deps: OpsRunnerDeps;
};

function cloneJob(job: OpsJobRow): OpsJobRow {
  return {
    ...job,
    params: { ...job.params },
    targets: job.targets.map((target) => ({ ...target })),
    results: job.results.map((result) => ({ ...result }))
  };
}

function note(job: OpsJobRow, deps: OpsRunnerDeps, chunk: string): void {
  job.log = appendCappedLog(job.log, deps.redact(chunk));
}

function targetLabel(target: OpsTarget | undefined): string {
  if (!target) return "job";
  return target.businessName || target.businessId || "job";
}

function pushResult(job: OpsJobRow, result: OpsStepResult): void {
  job.results = [...job.results, result];
}

function finish(job: OpsJobRow, deps: OpsRunnerDeps): { job: OpsJobRow; kickNext: boolean } {
  const failed = job.results.filter((result) => !result.ok);
  job.status = failed.length > 0 ? "failed" : "succeeded";
  job.error = failed.length > 0 ? `${failed.length} of ${job.results.length} target(s) failed` : null;
  job.finished_at = deps.now().toISOString();
  job.lease_until = null;
  job.inflight_index = null;
  const okCount = job.results.length - failed.length;
  note(job, deps, `\n${job.status}: ${okCount}/${job.results.length} succeeded\n`);
  return { job, kickNext: false };
}

function advance(job: OpsJobRow, deps: OpsRunnerDeps): { job: OpsJobRow; kickNext: boolean } {
  job.step_index += 1;
  job.inflight_index = null;
  if (job.step_index < job.step_total) {
    job.lease_until = null;
    job.status = "running";
    return { job, kickNext: true };
  }
  return finish(job, deps);
}

function currentTarget(job: OpsJobRow): OpsTarget {
  const target = job.targets[job.step_index];
  if (!target) throw new Error(`step ${job.step_index} has no target`);
  return target;
}

async function runSsh(
  deps: OpsRunnerDeps,
  target: OpsTarget,
  command: string,
  timeoutMs: number,
  pinned: boolean
): Promise<{ ok: boolean; detail: string; output: string }> {
  const key = await deps.loadKey(target.businessId);
  if (!key) return { ok: false, detail: "no active ssh key", output: "" };
  const ip = await deps.resolveIp(target.vpsId);
  if (!ip) return { ok: false, detail: "no public ip", output: "" };
  const result = pinned
    ? await deps.sshExecPinned(key, {
        host: ip,
        port: 22,
        username: key.ssh_username || "root",
        privateKeyPem: key.private_key_pem,
        command,
        timeoutMs
      })
    : await deps.sshExec({
        host: ip,
        username: key.ssh_username || "root",
        privateKeyPem: key.private_key_pem,
        command,
        timeoutMs
      });
  const raw = result.stderr ? `${result.stdout}\n${result.stderr}` : result.stdout;
  const output = raw.slice(-OUTPUT_TAIL);
  const ok = result.exitCode === 0;
  return { ok, detail: ok ? "ok" : `exit ${result.exitCode ?? "signal"}`, output };
}

async function runOne(job: OpsJobRow, deps: OpsRunnerDeps): Promise<OpsSwapTick> {
  const kind: OpsKind = job.kind;
  if (kind === "swap_vps") {
    return deps.swapTick(job, (line) => note(job, deps, line.endsWith("\n") ? line : `${line}\n`));
  }
  if (kind === "vps_posture_check") {
    const text = await deps.postureReport(job.scope === "tenant" ? job.business_id : null);
    note(job, deps, text.endsWith("\n") ? text : `${text}\n`);
    pushResult(job, { businessId: job.business_id ?? "", ok: true, detail: "report" });
    return "next";
  }

  if (kind === "deploy_email_worker") {
    const outcome = job.dry_run ? await deps.emailWorkerPreview() : await deps.deployEmailWorker();
    note(job, deps, outcome.output ? `\n${outcome.output}\n` : "");
    note(job, deps, `${outcome.detail}\n`);
    if (outcome.versionId) {
      const params: Record<string, unknown> = { ...job.params, versionId: outcome.versionId };
      if (outcome.deployedAt) params.deployedAt = outcome.deployedAt;
      job.params = params;
    }
    pushResult(job, { businessId: "platform", ok: outcome.ok, detail: outcome.detail });
    return "next";
  }

  if (kind === "redeploy_deploy_client" && job.dry_run) {
    const text = await deps.redeployPreview(job.targets);
    note(job, deps, text.endsWith("\n") ? text : `${text}\n`);
    pushResult(job, { businessId: "", ok: true, detail: "dry-run" });
    return "next";
  }

  const target = currentTarget(job);
  const retryable = stepIsRetryable(kind, job.dry_run);
  if (!retryable) {
    await deps.markInflight(job);
    job.inflight_index = job.step_index;
  }

  if (kind === "update_chat_worker") {
    const shared = deps.sharedNote(target.businessId);
    if (shared) note(job, deps, `\n[${targetLabel(target)}] ${shared}\n`);
    if (job.dry_run) {
      const preview = await deps.previewChatWorkerUpdate();
      note(job, deps, preview.endsWith("\n") ? preview : `${preview}\n`);
      note(job, deps, `[${targetLabel(target)}] dry-run, skipping SSH\n`);
      pushResult(job, { businessId: target.businessId, ok: true, detail: "dry-run" });
      return "next";
    }
    const ran = await deps.updateChatWorker(target);
    const output = ran.output.length > OUTPUT_TAIL ? ran.output.slice(-OUTPUT_TAIL) : ran.output;
    if (output) note(job, deps, `\n[${targetLabel(target)}]\n${output}\n`);
    note(job, deps, `[${targetLabel(target)}] ${ran.detail}\n`);
    pushResult(job, { businessId: target.businessId, ok: ran.ok, detail: ran.detail });
    return "next";
  }

  if (kind === "box_verify") {
    const ran = await runSsh(deps, target, deps.boxVerifyCommand, BOX_VERIFY_TIMEOUT_MS, true);
    if (ran.output) note(job, deps, `\n[${targetLabel(target)}]\n${ran.output}\n`);
    note(job, deps, `[${targetLabel(target)}] ${ran.detail}\n`);
    pushResult(job, { businessId: target.businessId, ok: ran.ok, detail: ran.detail });
    return "next";
  }

  if (kind === "vps_exec") {
    const command = typeof job.params.command === "string" ? job.params.command : "";
    const timeoutSec = typeof job.params.timeoutSec === "number" ? job.params.timeoutSec : 120;
    note(job, deps, `\n[${targetLabel(target)}] $ ${command}\n`);
    const ran = await runSsh(deps, target, command, timeoutSec * 1000, false);
    if (ran.output) note(job, deps, `${ran.output}\n`);
    note(job, deps, `[${targetLabel(target)}] ${ran.detail}\n`);
    pushResult(job, { businessId: target.businessId, ok: ran.ok, detail: ran.detail });
    return "next";
  }

  if (kind === "migrate_vps_size") {
    const size = typeof job.params.size === "string" ? job.params.size : "";
    if (job.dry_run) {
      const text = await deps.migratePreview(target, size);
      note(job, deps, `\n[${targetLabel(target)}]\n${text}\n`);
      pushResult(job, { businessId: target.businessId, ok: true, detail: "dry-run" });
      return "next";
    }
    const outcome = await deps.migrateApply(target, size, job.actor_email);
    note(job, deps, `\n[${targetLabel(target)}] ${outcome.detail}\n`);
    pushResult(job, { businessId: target.businessId, ok: outcome.ok, detail: outcome.detail });
    return "next";
  }

  const redeployed = await deps.redeployOne(target);
  if (redeployed.output) note(job, deps, `\n[${targetLabel(target)}]\n${redeployed.output}\n`);
  note(job, deps, `[${targetLabel(target)}] ${redeployed.detail}\n`);
  pushResult(job, { businessId: target.businessId, ok: redeployed.ok, detail: redeployed.detail });
  return "next";
}

async function executeClaimedStep(
  job: OpsJobRow,
  deps: OpsRunnerDeps
): Promise<{ job: OpsJobRow; kickNext: boolean }> {
  const next = cloneJob(job);
  if (next.status === "cancelled" || (await deps.isCancelled(next.id))) {
    next.status = "cancelled";
    next.lease_until = null;
    next.finished_at = next.finished_at ?? deps.now().toISOString();
    return { job: next, kickNext: false };
  }
  if (
    next.inflight_index === next.step_index &&
    next.step_index < next.step_total &&
    !stepIsRetryable(next.kind, next.dry_run)
  ) {
    const target = next.targets[next.step_index];
    note(next, deps, `\n[${targetLabel(target)}] interrupted after it started. Not run again.\n`);
    pushResult(next, {
      businessId: target?.businessId ?? "",
      ok: false,
      detail: "interrupted"
    });
    next.inflight_index = null;
    return advance(next, deps);
  }
  if (next.step_index >= next.step_total) return finish(next, deps);
  let tick: OpsSwapTick = "next";
  try {
    tick = await runOne(next, deps);
  } catch (err) {
    const target = next.targets[next.step_index];
    const message = err instanceof Error ? err.message : String(err);
    note(next, deps, `\n[${targetLabel(target)}] ${message}\n`);
    pushResult(next, { businessId: target?.businessId ?? "", ok: false, detail: message });
    next.inflight_index = null;
  }
  // A swap can hold for an unreachable VM, or repeat after one side
  // installs. A failed swap stops so a later phase does not run.
  if (tick === "wait") {
    next.status = "pending";
    next.lease_until = null;
    next.inflight_index = null;
    return { job: next, kickNext: false };
  }
  if (tick === "again") {
    next.status = "running";
    next.lease_until = null;
    next.inflight_index = null;
    return { job: next, kickNext: true };
  }
  if (next.kind === "swap_vps" && next.results.some((result) => !result.ok)) {
    return finish(next, deps);
  }
  return advance(next, deps);
}

export async function runAdminOpsInvocation(
  jobId: string,
  io: OpsIo
): Promise<"missing" | "busy" | "done" | "kicked"> {
  const existing = await io.load(jobId);
  if (!existing) return "missing";
  if (existing.status === "succeeded" || existing.status === "failed" || existing.status === "cancelled") {
    return "done";
  }
  const claimed = await io.claim(jobId);
  if (!claimed) return "busy";
  const outcome = await executeClaimedStep(claimed, io.deps);
  const saved = await io.save(outcome.job);
  // False means a cancel (or another terminal write) won the row. Do not
  // kick the next box: that invocation would otherwise keep going.
  if (!outcome.kickNext || !saved) return "done";
  await io.kick(outcome.job.id);
  return "kicked";
}
