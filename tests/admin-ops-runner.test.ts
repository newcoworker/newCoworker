import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  OPS_LEASE_MS,
  runAdminOpsInvocation,
  type OpsIo,
  type OpsRunnerDeps
} from "@/lib/admin/ops-runner";
import type { OpsJobRow, OpsTarget } from "@/lib/admin/ops-jobs";

const BOX_VERIFY_TIMEOUT_MS = 60_000;

type SshKey = {
  id: string;
  ssh_username: string;
  private_key_pem: string;
  host_key_fingerprint?: string | null;
};

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-10-16T12:00:00.000Z");

const target: OpsTarget = { businessId: BIZ, businessName: "Acme", vpsId: "9" };

function job(partial: Partial<OpsJobRow> = {}): OpsJobRow {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    kind: "box_verify",
    scope: "fleet",
    business_id: null,
    dry_run: false,
    params: {},
    status: "running",
    actor_email: "ops@example.com",
    log: "",
    step_index: 0,
    step_total: 1,
    targets: [target],
    results: [],
    inflight_index: null,
    error: null,
    lease_until: NOW.toISOString(),
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    started_at: NOW.toISOString(),
    finished_at: null,
    ...partial
  };
}

function key(username = "root"): SshKey {
  return { id: "k1", ssh_username: username, private_key_pem: "PEM", host_key_fingerprint: "fp" };
}

function deps(partial: Partial<OpsRunnerDeps> = {}): OpsRunnerDeps {
  return {
    now: () => NOW,
    redact: (text) => text.replaceAll("SECRET", "[redacted]"),
    isCancelled: vi.fn(async () => false),
    markInflight: vi.fn(async () => undefined),
    loadKey: vi.fn(async () => key()),
    resolveIp: vi.fn(async () => "203.0.113.10"),
    sshExec: vi.fn(async () => ({ exitCode: 0, stdout: "out", stderr: "" })),
    sshExecPinned: vi.fn(async () => ({ exitCode: 0, stdout: "pinned", stderr: "" })),
    sharedNote: vi.fn(() => null),
    previewChatWorkerUpdate: vi.fn(async () => "source deployed abc1234"),
    updateChatWorker: vi.fn(async () => ({ ok: true, detail: "ok abc1234", output: "installed" })),
    boxVerifyCommand: "verify-cmd",
    postureReport: vi.fn(async () => "report\n"),
    migratePreview: vi.fn(async () => "preview"),
    migrateApply: vi.fn(async () => ({ ok: true, detail: "new vm 1" })),
    redeployPreview: vi.fn(async () => "dry\n"),
    redeployOne: vi.fn(async () => ({ ok: true, detail: "ok abc", output: "deployed" })),
    swapTick: vi.fn(async () => "next" as const),
    emailWorkerPreview: vi.fn(async () => ({
      ok: true,
      detail: "dry-run",
      output: "preview",
      versionId: null,
      deployedAt: null
    })),
    deployEmailWorker: vi.fn(async () => ({
      ok: true,
      detail: "version ver-1",
      output: "uploaded",
      versionId: "ver-1",
      deployedAt: "2026-10-19T00:00:00.000Z"
    })),
    ...partial
  };
}

async function runStep(row: OpsJobRow, d: OpsRunnerDeps): Promise<{ job: OpsJobRow; kickNext: boolean }> {
  let saved: OpsJobRow | null = null;
  const loaded = row.status === "cancelled" ? { ...row, status: "running" as const } : row;
  const status = await runAdminOpsInvocation(row.id, {
    load: async () => loaded,
    claim: async () => row,
    save: async (job) => {
      saved = job;
      return true;
    },
    kick: async () => undefined,
    deps: d
  });
  if (!saved) throw new Error(`step did not save (${status})`);
  return { job: saved, kickNext: status === "kicked" };
}

describe("executeClaimedStep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stops a job that is already cancelled without asking again", async () => {
    const d = deps({ isCancelled: vi.fn(async () => { throw new Error("should not ask"); }) });
    const done = await runStep(job({ status: "cancelled", finished_at: "earlier" }), d);
    expect(done.kickNext).toBe(false);
    expect(done.job.status).toBe("cancelled");
    expect(done.job.finished_at).toBe("earlier");
    expect(done.job.lease_until).toBeNull();
  });

  it("stamps finished_at when a live job is cancelled mid-flight", async () => {
    const d = deps({ isCancelled: vi.fn(async () => true) });
    const done = await runStep(job(), d);
    expect(done.job.status).toBe("cancelled");
    expect(done.job.finished_at).toBe(NOW.toISOString());
    expect(d.sshExecPinned).not.toHaveBeenCalled();
  });

  it("does not re-run a root command that already started", async () => {
    const d = deps();
    const done = await runStep(
      job({
        kind: "vps_exec",
        inflight_index: 0,
        step_total: 2,
        targets: [target, { ...target, businessId: "other", businessName: "" }]
      }),
      d
    );
    expect(done.kickNext).toBe(true);
    expect(done.job.step_index).toBe(1);
    expect(done.job.results[0]).toMatchObject({ ok: false, detail: "interrupted" });
    expect(done.job.log).toContain("Not run again");
    expect(d.sshExec).not.toHaveBeenCalled();
    expect(done.job.lease_until).toBeNull();
    expect(done.job.status).toBe("running");
  });

  it("finishes when the interrupted step was the last one, even with no target row", async () => {
    const d = deps();
    const done = await runStep(
      job({ kind: "migrate_vps_size", dry_run: false, inflight_index: 0, targets: [], step_total: 1 }),
      d
    );
    expect(done.kickNext).toBe(false);
    expect(done.job.status).toBe("failed");
    expect(done.job.results[0]?.businessId).toBe("");
    expect(done.job.log).toContain("[job]");
    expect(done.job.error).toBe("1 of 1 target(s) failed");
  });

  it("still retries a dry-run whose inflight index was set", async () => {
    const d = deps();
    const done = await runStep(
      job({ kind: "update_chat_worker", dry_run: true, inflight_index: 0 }),
      d
    );
    expect(done.job.results[0]?.detail).toBe("dry-run");
    expect(done.job.status).toBe("succeeded");
    expect(d.markInflight).not.toHaveBeenCalled();
  });

  it("finishes a job whose steps are already done", async () => {
    const d = deps();
    const original = job({ step_index: 1, step_total: 1, results: [{ businessId: BIZ, ok: true, detail: "ok" }] });
    const done = await runStep(original, d);
    expect(done.job.status).toBe("succeeded");
    expect(done.job.log).toContain("succeeded: 1/1 succeeded");
    original.targets.push({ businessId: "mut", businessName: "Mut", vpsId: "1" });
    expect(done.job.targets).toHaveLength(1);
  });

  it("records a thrown Error and a thrown string, then finishes", async () => {
    const d = deps({ postureReport: vi.fn(async () => { throw new Error("posture down"); }) });
    const asError = await runStep(job({ kind: "vps_posture_check", targets: [] }), d);
    expect(asError.job.results[0]?.detail).toBe("posture down");
    expect(asError.job.status).toBe("failed");

    const d2 = deps({ postureReport: vi.fn(async () => { throw "string-fail"; }) });
    const asString = await runStep(job({ kind: "vps_posture_check" }), d2);
    expect(asString.job.results[0]?.detail).toBe("string-fail");
  });

  it("writes a posture report for a tenant and for the fleet", async () => {
    const d = deps({ postureReport: vi.fn(async () => "no-nl") });
    const tenant = await runStep(
      job({ kind: "vps_posture_check", scope: "tenant", business_id: BIZ, targets: [] }),
      d
    );
    expect(d.postureReport).toHaveBeenCalledWith(BIZ);
    expect(tenant.job.log).toContain("no-nl\n");
    expect(tenant.job.results[0]).toMatchObject({ businessId: BIZ, detail: "report" });

    const fleetDeps = deps();
    const fleet = await runStep(job({ kind: "vps_posture_check", scope: "fleet" }), fleetDeps);
    expect(fleetDeps.postureReport).toHaveBeenCalledWith(null);
    expect(fleet.job.log).toContain("report\n");
  });

  it("lists redeploy targets once on a dry-run", async () => {
    const d = deps({ redeployPreview: vi.fn(async () => "listed") });
    const done = await runStep(
      job({ kind: "redeploy_deploy_client", dry_run: true, step_total: 1, targets: [target, target] }),
      d
    );
    expect(d.redeployPreview).toHaveBeenCalledWith([target, target]);
    expect(done.job.log).toContain("listed\n");
    const already = await runStep(
      job({ kind: "redeploy_deploy_client", dry_run: true }),
      deps({ redeployPreview: vi.fn(async () => "listed\n") })
    );
    expect(already.job.log.startsWith("listed\n")).toBe(true);
    expect(done.job.results[0]?.detail).toBe("dry-run");
    expect(d.redeployOne).not.toHaveBeenCalled();
  });

  it("skips SSH on an update dry-run and notes a shared box", async () => {
    const d = deps({ sharedNote: () => "NOTE: co-tenant SECRET" });
    const done = await runStep(job({ kind: "update_chat_worker", dry_run: true }), d);
    expect(done.job.log).toContain("[redacted]");
    expect(done.job.log).toContain("source deployed abc1234");
    expect(done.job.log).toContain("skipping SSH");
    expect(d.previewChatWorkerUpdate).toHaveBeenCalled();
    expect(d.updateChatWorker).not.toHaveBeenCalled();
    expect(d.sshExec).not.toHaveBeenCalled();
    expect(done.job.status).toBe("succeeded");
  });

  it("keeps a preview that already ends in a newline", async () => {
    const d = deps({ previewChatWorkerUpdate: vi.fn(async () => "source deployed abc1234\n") });
    const done = await runStep(job({ kind: "update_chat_worker", dry_run: true }), d);
    expect(done.job.log).toContain("source deployed abc1234\n");
    expect(done.job.log).not.toContain("abc1234\n\n");
    expect(d.sshExec).not.toHaveBeenCalled();
  });

  it("fails an update dry-run when the deployed source cannot be packed", async () => {
    const d = deps({
      previewChatWorkerUpdate: vi.fn(async () => {
        throw new Error("missing its code marker");
      })
    });
    const done = await runStep(job({ kind: "update_chat_worker", dry_run: true }), d);
    expect(done.job.results[0]).toMatchObject({ ok: false, detail: "missing its code marker" });
    expect(d.updateChatWorker).not.toHaveBeenCalled();
    expect(d.sshExec).not.toHaveBeenCalled();
    expect(done.job.status).toBe("failed");
  });

  it("runs the chat-worker update through the service redeploy and keeps only the output tail", async () => {
    const long = "x".repeat(9000);
    const updateChatWorker = vi.fn(async () => ({ ok: true, detail: "ok abc1234", output: long }));
    const d = deps({ updateChatWorker });
    const done = await runStep(job({ kind: "update_chat_worker" }), d);
    expect(updateChatWorker).toHaveBeenCalledWith(target);
    expect(d.previewChatWorkerUpdate).not.toHaveBeenCalled();
    expect(d.sshExec).not.toHaveBeenCalled();
    expect(done.job.log.length).toBeLessThan(9000);
    expect(done.job.log).toContain("x".repeat(100));
    expect(done.job.results[0]?.ok).toBe(true);
    expect(d.markInflight).not.toHaveBeenCalled();
  });

  it("records a missing key, a missing address, and a quiet success", async () => {
    const noKey = await runStep(
      job({ kind: "vps_exec", params: { command: "id" } }),
      deps({ loadKey: vi.fn(async () => null) })
    );
    expect(noKey.job.results[0]?.detail).toBe("no active ssh key");

    const noIp = await runStep(
      job({ kind: "box_verify" }),
      deps({ resolveIp: vi.fn(async () => null) })
    );
    expect(noIp.job.results[0]?.detail).toBe("no public ip");

    const quiet = await runStep(
      job({ kind: "update_chat_worker" }),
      deps({ updateChatWorker: vi.fn(async () => ({ ok: true, detail: "ok", output: "" })) })
    );
    expect(quiet.job.log).toContain("[Acme] ok");
    expect(quiet.job.log).not.toContain("\n\n[Acme]");
    expect(quiet.job.log).not.toContain("git fetch");
  });

  it("pins box verify and reports a signal exit", async () => {
    const d = deps({
      loadKey: vi.fn(async () => key("ubuntu")),
      sshExecPinned: vi.fn(async () => ({ exitCode: null, stdout: "partial", stderr: "" }))
    });
    const done = await runStep(job({ kind: "box_verify" }), d);
    expect(d.sshExecPinned).toHaveBeenCalledWith(
      expect.objectContaining({ ssh_username: "ubuntu" }),
      expect.objectContaining({ port: 22, username: "ubuntu", command: "verify-cmd", timeoutMs: BOX_VERIFY_TIMEOUT_MS })
    );
    expect(done.job.results[0]).toMatchObject({ ok: false, detail: "exit signal" });
    expect(done.job.status).toBe("failed");
  });

  it("runs a root command with the requested timeout and marks it inflight first", async () => {
    const d = deps({ sshExec: vi.fn(async () => ({ exitCode: 2, stdout: "", stderr: "no" })) });
    const done = await runStep(
      job({ kind: "vps_exec", params: { command: "id", timeoutSec: 30 } }),
      d
    );
    expect(d.markInflight).toHaveBeenCalled();
    expect(d.sshExec).toHaveBeenCalledWith(expect.objectContaining({ command: "id", timeoutMs: 30_000 }));
    expect(done.job.log).toContain("$ id");
    expect(done.job.results[0]?.detail).toBe("exit 2");
  });

  it("labels a target by id when it has no name", async () => {
    const nameless = { businessId: BIZ, businessName: "", vpsId: "9" };
    const blank = { businessId: "", businessName: "", vpsId: "9" };
    const byId = await runStep(
      job({ kind: "update_chat_worker", dry_run: true, targets: [nameless] }),
      deps()
    );
    expect(byId.job.log).toContain(`[${BIZ}]`);
    const byJob = await runStep(
      job({ kind: "update_chat_worker", dry_run: true, targets: [blank] }),
      deps()
    );
    expect(byJob.job.log).toContain("[job]");
  });

  it("pins box verify with an empty username and runs a quiet root command", async () => {
    const pinned = await runStep(
      job({ kind: "box_verify" }),
      deps({
        loadKey: vi.fn(async () => key("")),
        sshExecPinned: vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "" }))
      })
    );
    expect(pinned.job.results[0]?.ok).toBe(true);

    const quietDeps = deps({
      loadKey: vi.fn(async () => key("")),
      sshExec: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }))
    });
    const quiet = await runStep(
      job({ kind: "vps_exec", params: { command: "true", timeoutSec: 10 } }),
      quietDeps
    );
    expect(quiet.job.log).toContain("$ true");
    expect(quiet.job.results[0]?.detail).toBe("ok");
    expect(quietDeps.sshExec).toHaveBeenCalledWith(expect.objectContaining({ username: "root" }));
  });

  it("defaults a vps-exec that has no command params", async () => {
    const d = deps();
    await runStep(job({ kind: "vps_exec", params: { command: 1, timeoutSec: "nope" } }), d);
    expect(d.sshExec).toHaveBeenCalledWith(expect.objectContaining({ command: "", timeoutMs: 120_000 }));
  });

  it("previews a size move and applies one", async () => {
    const preview = await runStep(
      job({ kind: "migrate_vps_size", dry_run: true, params: { size: "kvm4" } }),
      deps()
    );
    expect(preview.job.results[0]?.detail).toBe("dry-run");
    expect(preview.job.log).toContain("preview");

    const d = deps({ migrateApply: vi.fn(async () => ({ ok: false, detail: "locked" })) });
    const applied = await runStep(
      job({ kind: "migrate_vps_size", dry_run: false, params: { size: 4 } }),
      d
    );
    expect(d.migrateApply).toHaveBeenCalledWith(target, "", "ops@example.com");
    expect(d.markInflight).toHaveBeenCalled();
    expect(applied.job.status).toBe("failed");
  });

  it("redeploys one box and omits an empty output block", async () => {
    const withOutput = await runStep(job({ kind: "redeploy_deploy_client", dry_run: false }), deps());
    expect(withOutput.job.log).toContain("deployed");
    expect(withOutput.job.results[0]?.detail).toBe("ok abc");

    const quiet = await runStep(
      job({ kind: "redeploy_deploy_client" }),
      deps({ redeployOne: vi.fn(async () => ({ ok: false, detail: "failed", output: "" })) })
    );
    expect(quiet.job.log).not.toContain("deployed");
    expect(quiet.job.status).toBe("failed");
  });

  it("deploys the email worker as one step and records the version", async () => {
    const d = deps();
    const dry = await runStep(job({ kind: "deploy_email_worker", dry_run: true, targets: [] }), d);
    expect(dry.job.status).toBe("succeeded");
    expect(dry.job.results[0]).toMatchObject({ businessId: "platform", detail: "dry-run" });
    expect(dry.job.log).toContain("preview");
    expect(dry.job.params).toEqual({});
    expect(d.deployEmailWorker).not.toHaveBeenCalled();
    expect(d.markInflight).not.toHaveBeenCalled();

    const live = await runStep(job({ kind: "deploy_email_worker", dry_run: false, targets: [] }), deps());
    expect(live.job.status).toBe("succeeded");
    expect(live.job.params).toEqual({ versionId: "ver-1", deployedAt: "2026-10-19T00:00:00.000Z" });
    expect(live.job.log).toContain("uploaded");

    const quiet = await runStep(
      job({ kind: "deploy_email_worker", dry_run: false }),
      deps({
        deployEmailWorker: vi.fn(async () => ({
          ok: true,
          detail: "version only",
          output: "",
          versionId: "ver-2",
          deployedAt: null
        }))
      })
    );
    expect(quiet.job.params).toEqual({ versionId: "ver-2" });
    expect(quiet.job.log.startsWith("version only\n")).toBe(true);

    const failed = await runStep(
      job({ kind: "deploy_email_worker" }),
      deps({ deployEmailWorker: vi.fn(async () => { throw new Error("cf down"); }) })
    );
    expect(failed.job.status).toBe("failed");
    expect(failed.job.results[0]?.detail).toBe("cf down");
  });

  it("turns a missing target into a failed step", async () => {
    const done = await runStep(job({ kind: "box_verify", targets: [] }), deps());
    expect(done.job.results[0]?.detail).toContain("no target");
    expect(done.job.status).toBe("failed");
  });
});

describe("ops lease", () => {
  it("outlasts the worker maxDuration so Resume cannot claim a live step", () => {
    const route = readFileSync("src/app/api/internal/admin-ops-worker/route.ts", "utf8");
    const match = route.match(/export const maxDuration = (\d+);/);
    expect(match?.[1]).toBeTruthy();
    expect(OPS_LEASE_MS).toBeGreaterThan(Number(match?.[1]) * 1000);
  });
});

describe("runAdminOpsInvocation", () => {
  function io(existing: OpsJobRow | null, claimed: OpsJobRow | null = existing): OpsIo & { save: ReturnType<typeof vi.fn>; kick: ReturnType<typeof vi.fn> } {
    return {
      load: vi.fn(async () => existing),
      claim: vi.fn(async () => claimed),
      save: vi.fn(async () => true),
      kick: vi.fn(async () => undefined),
      deps: deps()
    };
  }

  it("returns missing, done, and busy without saving", async () => {
    expect(await runAdminOpsInvocation("x", io(null))).toBe("missing");
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
      const handle = io(job({ status }));
      expect(await runAdminOpsInvocation("x", handle)).toBe("done");
      expect(handle.claim).not.toHaveBeenCalled();
    }
    const busy = io(job(), null);
    expect(await runAdminOpsInvocation("x", busy)).toBe("busy");
    expect(busy.save).not.toHaveBeenCalled();
  });

  it("saves a finished step and kicks the next box", async () => {
    const finished = io(job({ kind: "vps_posture_check", step_total: 1 }));
    expect(await runAdminOpsInvocation(finished.deps ? "id" : "id", finished)).toBe("done");
    expect(finished.save).toHaveBeenCalled();
    expect(finished.kick).not.toHaveBeenCalled();

    const more = io(job({ kind: "box_verify", step_total: 2 }));
    expect(await runAdminOpsInvocation("id", more)).toBe("kicked");
    expect(more.kick).toHaveBeenCalledWith(job().id);
  });

  it("parks, repeats, and stops a swap without walking into the next phase", async () => {
    const swap = job({ kind: "swap_vps", step_index: 0, step_total: 3, targets: [], status: "running" });
    const waiting = await runStep(
      swap,
      deps({
        swapTick: async (_row, log) => {
          log("SECRET");
          log("already\n");
          return "wait";
        }
      })
    );
    expect(waiting.kickNext).toBe(false);
    expect(waiting.job.status).toBe("pending");
    expect(waiting.job.step_index).toBe(0);
    expect(waiting.job.lease_until).toBeNull();
    expect(waiting.job.log).toContain("[redacted]");
    expect(waiting.job.log).not.toContain("SECRET");
    expect(waiting.job.log).toContain("already\n");

    const again = await runStep(
      swap,
      deps({
        swapTick: async () => "again"
      })
    );
    expect(again.kickNext).toBe(true);
    expect(again.job.status).toBe("running");
    expect(again.job.step_index).toBe(0);

    const advanced = await runStep(swap, deps({ swapTick: async () => "next" }));
    expect(advanced.kickNext).toBe(true);
    expect(advanced.job.step_index).toBe(1);

    const refused = await runStep(
      swap,
      deps({
        swapTick: async (row) => {
          row.results = [{ businessId: row.business_id ?? "", ok: false, detail: "no backup" }];
          return "next";
        }
      })
    );
    expect(refused.kickNext).toBe(false);
    expect(refused.job.status).toBe("failed");
    expect(refused.job.step_index).toBe(0);

    const crashed = await runStep(
      swap,
      deps({
        swapTick: async () => {
          throw "swap string";
        }
      })
    );
    expect(crashed.job.status).toBe("failed");
    expect(crashed.job.step_index).toBe(0);
    expect(crashed.job.results[0]?.detail).toBe("swap string");
  });

  it("claims a pending swap instead of treating it as finished", async () => {
    const pending = job({ kind: "swap_vps", status: "pending", step_total: 3, targets: [] });
    const handle = io(pending);
    handle.deps = deps({ swapTick: async () => "wait" });
    expect(await runAdminOpsInvocation(pending.id, handle)).toBe("done");
    expect(handle.claim).toHaveBeenCalled();
    expect(handle.kick).not.toHaveBeenCalled();
    const saved = handle.save.mock.calls[0][0] as OpsJobRow;
    expect(saved.status).toBe("pending");
  });

  it("does not kick the next box when a cancel won the row", async () => {
    const more = io(job({ kind: "box_verify", step_total: 2 }));
    more.save.mockResolvedValue(false);
    expect(await runAdminOpsInvocation("id", more)).toBe("done");
    expect(more.save).toHaveBeenCalled();
    expect(more.kick).not.toHaveBeenCalled();
  });
});
