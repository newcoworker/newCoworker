import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/lib/db/businesses", () => ({ getBusiness: vi.fn() }));
vi.mock("@/lib/db/vps-ssh-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/vps-ssh-keys")>();
  return { ...actual, listActiveVpsSshKeys: vi.fn() };
});
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn(async () => undefined) }));
vi.mock("@/lib/admin/ops-kick", () => ({
  kickAdminOpsWorker: vi.fn(async () => ({ ok: true }))
}));
vi.mock("@/lib/admin/ops-jobs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/admin/ops-jobs")>();
  return {
    ...actual,
    insertAdminOpsJob: vi.fn(),
    listAdminOpsJobs: vi.fn(),
    listOpenSwapJobs: vi.fn(async () => []),
    getAdminOpsJob: vi.fn(),
    cancelAdminOpsJob: vi.fn()
  };
});

import { GET as listJobs, POST as createJob } from "@/app/api/admin/ops/jobs/route";
import { GET as emailWorkerStatus } from "@/app/api/admin/ops/email-worker/route";
import { GET as getJob } from "@/app/api/admin/ops/jobs/[jobId]/route";
import { POST as cancelJob } from "@/app/api/admin/ops/jobs/[jobId]/cancel/route";
import { POST as resumeJob } from "@/app/api/admin/ops/jobs/[jobId]/resume/route";
import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { listActiveVpsSshKeys } from "@/lib/db/vps-ssh-keys";
import { recordSystemLog } from "@/lib/db/system-logs";
import { kickAdminOpsWorker } from "@/lib/admin/ops-kick";
import {
  cancelAdminOpsJob,
  getAdminOpsJob,
  insertAdminOpsJob,
  listAdminOpsJobs,
  listOpenSwapJobs,
  type OpsJobRow
} from "@/lib/admin/ops-jobs";

const BIZ = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const JOB = "33333333-3333-4333-8333-333333333333";

function row(partial: Partial<OpsJobRow> = {}): OpsJobRow {
  return {
    id: JOB,
    kind: "box_verify",
    scope: "tenant",
    business_id: BIZ,
    dry_run: false,
    params: {},
    status: "queued",
    actor_email: "ops@example.com",
    log: "plain",
    step_index: 0,
    step_total: 1,
    targets: [{ businessId: BIZ, businessName: "Acme", vpsId: "9" }],
    results: [],
    inflight_index: null,
    error: null,
    lease_until: null,
    created_at: "2026-10-16T00:00:00.000Z",
    updated_at: "2026-10-16T00:00:00.000Z",
    started_at: null,
    finished_at: null,
    ...partial
  };
}

function key(businessId: string, createdAt: string) {
  return { business_id: businessId, hostinger_vps_id: `vps-${businessId.slice(0, 4)}`, created_at: createdAt } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireAdmin).mockResolvedValue({ userId: "admin-1", email: "ops@example.com", isAdmin: true } as never);
  vi.mocked(getBusiness).mockImplementation(async (id: string) => ({ id, name: id === BIZ ? "Acme" : null }) as never);
  vi.mocked(listActiveVpsSshKeys).mockResolvedValue([
    key(BIZ, "2026-10-01T00:00:00.000Z"),
    key(OTHER, "2026-10-02T00:00:00.000Z")
  ]);
  vi.mocked(insertAdminOpsJob).mockImplementation(async (input) =>
    row({
      kind: input.kind,
      scope: input.scope,
      business_id: input.businessId,
      dry_run: input.dryRun,
      params: input.params,
      actor_email: input.actorEmail,
      step_total: input.stepTotal,
      targets: input.targets
    })
  );
  vi.mocked(kickAdminOpsWorker).mockResolvedValue({ ok: true });
});

describe("GET /api/admin/ops/jobs", () => {
  it("clamps the limit and redacts secrets in the log", async () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-secret-value";
    vi.mocked(listAdminOpsJobs).mockResolvedValue([row({ log: "saw service-role-secret-value" })]);
    const res = await listJobs(new Request("http://localhost/api/admin/ops/jobs?limit=10"));
    expect(res.status).toBe(200);
    expect(listAdminOpsJobs).toHaveBeenCalledWith(10);
    const body = await res.json();
    expect(body.data.jobs[0].log).not.toContain("service-role-secret-value");
    expect(body.data.jobs[0]).not.toHaveProperty("lease_until");

    await listJobs(new Request("http://localhost/api/admin/ops/jobs?limit=0"));
    await listJobs(new Request("http://localhost/api/admin/ops/jobs?limit=51"));
    await listJobs(new Request("http://localhost/api/admin/ops/jobs?limit=1.5"));
    await listJobs(new Request("http://localhost/api/admin/ops/jobs"));
    expect(vi.mocked(listAdminOpsJobs).mock.calls.slice(1).every((call) => call[0] === 30)).toBe(true);
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  it("turns an auth failure into a forbidden response", async () => {
    vi.mocked(requireAdmin).mockRejectedValueOnce(Object.assign(new Error("mfa"), { status: 403 }));
    const res = await listJobs(new Request("http://localhost/api/admin/ops/jobs"));
    expect(res.status).toBe(403);
  });
});

describe("POST /api/admin/ops/jobs", () => {
  it("rejects a bad body and a scope with no box", async () => {
    const bad = await createJob(new Request("http://localhost/api/admin/ops/jobs", { method: "POST", body: "not-json" }));
    expect(bad.status).toBe(400);
    const none = await createJob(
      new Request("http://localhost/api/admin/ops/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "box_verify", scope: "tenant", businessId: "99999999-9999-4999-8999-999999999999" })
      })
    );
    expect(none.status).toBe(404);
  });

  it("queues a tenant dry-run without an audit row", async () => {
    const res = await createJob(
      new Request("http://localhost/api/admin/ops/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "update_chat_worker", scope: "tenant", businessId: BIZ, dryRun: true })
      })
    );
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.data.workerStarted).toBe(true);
    expect(body.data.workerNote).toBeNull();
    expect(body.data.job.id).toBe(JOB);
    expect(recordSystemLog).not.toHaveBeenCalled();
    expect(insertAdminOpsJob).toHaveBeenCalledWith(expect.objectContaining({
      stepTotal: 1,
      actorEmail: "ops@example.com",
      targets: [{ businessId: BIZ, businessName: "Acme", vpsId: "vps-1111" }]
    }));
  });

  it("audits a root command, falls back to the user id, and reports a skipped worker", async () => {
    vi.mocked(requireAdmin).mockResolvedValueOnce({ userId: "admin-1", email: null, isAdmin: true } as never);
    vi.mocked(getBusiness).mockResolvedValueOnce(null);
    vi.mocked(kickAdminOpsWorker).mockResolvedValueOnce({ ok: false, skipped: "INTERNAL_CRON_SECRET is not set" });
    const res = await createJob(
      new Request("http://localhost/api/admin/ops/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "vps_exec",
          scope: "tenant",
          businessId: BIZ,
          confirm: true,
          command: "id",
          commandEcho: "id"
        })
      })
    );
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.data.workerStarted).toBe(false);
    expect(body.data.workerNote).toMatch(/INTERNAL_CRON_SECRET/);
    expect(body.data.job.params).toEqual({ command: "id", timeoutSec: 120 });
    expect(insertAdminOpsJob).toHaveBeenCalledWith(expect.objectContaining({
      actorEmail: "admin-1",
      targets: [expect.objectContaining({ businessName: BIZ })]
    }));
    expect(recordSystemLog).toHaveBeenCalledWith(expect.objectContaining({ event: "admin_vps_exec", level: "warn" }));
  });

  it("queues a fleet posture check with no boxes as one step", async () => {
    vi.mocked(listActiveVpsSshKeys).mockResolvedValueOnce([]);
    const res = await createJob(
      new Request("http://localhost/api/admin/ops/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "vps_posture_check", scope: "fleet" })
      })
    );
    expect(res.status).toBe(202);
    expect(insertAdminOpsJob).toHaveBeenCalledWith(expect.objectContaining({ stepTotal: 1, targets: [], businessId: null }));
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("requires fleet confirmation on a real fleet redeploy", async () => {
    const res = await createJob(
      new Request("http://localhost/api/admin/ops/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "redeploy_deploy_client",
          scope: "fleet",
          dryRun: false,
          confirm: true,
          fleetAck: "FLEET"
        })
      })
    );
    expect(res.status).toBe(202);
    expect(insertAdminOpsJob).toHaveBeenCalledWith(expect.objectContaining({
      stepTotal: 2,
      params: { ref: "bundle" },
      dryRun: false
    }));
    expect(recordSystemLog).toHaveBeenCalledWith(expect.objectContaining({ event: "admin_ops_queued" }));
  });

  it("queues the email worker without a tenant box", async () => {
    vi.mocked(listActiveVpsSshKeys).mockClear();
    const dry = await createJob(
      new Request("http://localhost/api/admin/ops/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "deploy_email_worker", scope: "fleet", dryRun: true })
      })
    );
    expect(dry.status).toBe(202);
    const dryBody = await dry.json();
    expect(dryBody.data.job.params).toEqual({ versionId: "", deployedAt: "" });
    expect(insertAdminOpsJob).toHaveBeenCalledWith(expect.objectContaining({
      kind: "deploy_email_worker",
      stepTotal: 1,
      dryRun: true,
      targets: [{ businessId: "platform", businessName: "nc-email-inbound", vpsId: "" }]
    }));
    expect(listActiveVpsSshKeys).not.toHaveBeenCalled();

    const tenant = await createJob(
      new Request("http://localhost/api/admin/ops/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "deploy_email_worker", scope: "tenant", businessId: BIZ, dryRun: true })
      })
    );
    expect(tenant.status).toBe(400);

    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    const status = await emailWorkerStatus();
    expect(status.status).toBe(200);
    const statusBody = await status.json();
    expect(statusBody.data.scriptName).toBe("nc-email-inbound");
    expect(statusBody.data.missingEnv).toEqual(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]);

    vi.mocked(requireAdmin).mockRejectedValueOnce(Object.assign(new Error("mfa"), { status: 403 }));
    expect((await emailWorkerStatus()).status).toBe(403);
  });
});

describe("job read, cancel, and resume", () => {
  function ctx(jobId = JOB) {
    return { params: Promise.resolve({ jobId }) };
  }

  it("returns one job and a 404", async () => {
    vi.mocked(getAdminOpsJob).mockResolvedValueOnce(row());
    const ok = await getJob(new Request("http://localhost"), ctx());
    expect(ok.status).toBe(200);
    vi.mocked(getAdminOpsJob).mockResolvedValueOnce(null);
    const missing = await getJob(new Request("http://localhost"), ctx());
    expect(missing.status).toBe(404);
    const bad = await getJob(new Request("http://localhost"), ctx("nope"));
    expect(bad.status).toBe(400);
  });

  it("cancels a live job and refuses a finished one", async () => {
    vi.mocked(cancelAdminOpsJob).mockResolvedValueOnce(row({ status: "cancelled" }));
    const ok = await cancelJob(new Request("http://localhost", { method: "POST" }), ctx());
    expect(ok.status).toBe(200);
    vi.mocked(cancelAdminOpsJob).mockResolvedValueOnce(null);
    const gone = await cancelJob(new Request("http://localhost", { method: "POST" }), ctx());
    expect(gone.status).toBe(409);
  });

  it("resumes a queued job and refuses a finished one", async () => {
    vi.mocked(getAdminOpsJob).mockResolvedValueOnce(null);
    expect((await resumeJob(new Request("http://localhost", { method: "POST" }), ctx())).status).toBe(404);

    vi.mocked(getAdminOpsJob).mockResolvedValueOnce(row({ status: "succeeded" }));
    expect((await resumeJob(new Request("http://localhost", { method: "POST" }), ctx())).status).toBe(409);

    vi.mocked(getAdminOpsJob).mockResolvedValueOnce(row({ status: "running" }));
    vi.mocked(kickAdminOpsWorker).mockResolvedValueOnce({ ok: false, skipped: "worker returned 500" });
    const resumed = await resumeJob(new Request("http://localhost", { method: "POST" }), ctx());
    expect(resumed.status).toBe(200);
    const body = await resumed.json();
    expect(body.data.workerStarted).toBe(false);
    expect(body.data.workerNote).toMatch(/500/);
  });

  it("queues a confirmed swap and refuses a second one while one is open", async () => {
    const other = "6cc2d7ba-a007-49d4-93a4-586967e147f1";
    vi.mocked(listOpenSwapJobs).mockResolvedValueOnce([
      row({
        kind: "swap_vps",
        status: "pending",
        params: { otherBusinessId: other }
      })
    ]);
    const conflict = await createJob(
      new Request("http://localhost/api/admin/ops/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "swap_vps",
          scope: "tenant",
          businessId: BIZ,
          otherBusinessId: other,
          confirm: true,
          swapAck: other,
          dryRun: false
        })
      })
    );
    expect(conflict.status).toBe(409);
    expect(insertAdminOpsJob).not.toHaveBeenCalled();

    const dry = await createJob(
      new Request("http://localhost/api/admin/ops/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "swap_vps",
          scope: "tenant",
          businessId: BIZ,
          otherBusinessId: other,
          dryRun: true
        })
      })
    );
    expect(dry.status).toBe(202);
    expect(listOpenSwapJobs).toHaveBeenCalledTimes(1);
    expect(insertAdminOpsJob).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "swap_vps", dryRun: true, stepTotal: 1 })
    );

    vi.mocked(insertAdminOpsJob).mockClear();
    const live = await createJob(
      new Request("http://localhost/api/admin/ops/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "swap_vps",
          scope: "tenant",
          businessId: BIZ,
          otherBusinessId: other,
          confirm: true,
          swapAck: other,
          dryRun: false
        })
      })
    );
    expect(live.status).toBe(202);
    expect(insertAdminOpsJob).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "swap_vps",
        stepTotal: 3,
        params: { otherBusinessId: other }
      })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ otherBusinessId: other })
      })
    );
  });

  it("resumes a swap that is waiting on an unreachable VM", async () => {
    vi.mocked(getAdminOpsJob).mockResolvedValueOnce(row({ kind: "swap_vps", status: "pending" }));
    const res = await resumeJob(new Request("http://localhost", { method: "POST" }), ctx());
    expect(res.status).toBe(200);
    expect(kickAdminOpsWorker).toHaveBeenCalled();
  });

  it("refuses to resume a step whose lease is still held", async () => {
    vi.mocked(getAdminOpsJob).mockResolvedValueOnce(
      row({ status: "running", lease_until: new Date(Date.now() + 60_000).toISOString() })
    );
    const res = await resumeJob(new Request("http://localhost", { method: "POST" }), ctx());
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.message).toMatch(/still running/);
    expect(kickAdminOpsWorker).not.toHaveBeenCalled();
  });
});
