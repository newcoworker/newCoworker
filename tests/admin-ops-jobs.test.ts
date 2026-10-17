import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClient = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClient())
}));

import {
  cancelAdminOpsJob,
  claimAdminOpsJob,
  getAdminOpsJob,
  insertAdminOpsJob,
  listAdminOpsJobs,
  listOpenSwapJobs,
  markAdminOpsInflight,
  saveAdminOpsJob,
  toPublicOpsJob,
  type OpsJobRow
} from "@/lib/admin/ops-jobs";

function chain() {
  const qb: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const name of ["insert", "update", "select", "eq", "in", "is", "or", "order", "limit"]) {
    qb[name] = vi.fn(() => qb);
  }
  qb.single = vi.fn();
  qb.maybeSingle = vi.fn();
  return qb;
}

const raw = {
  id: "22222222-2222-4222-8222-222222222222",
  kind: "box_verify",
  scope: "tenant",
  business_id: "11111111-1111-4111-8111-111111111111",
  dry_run: false,
  params: { leftover: "no" },
  status: "queued",
  actor_email: "ops@example.com",
  log: "plain",
  step_index: 0,
  step_total: 1,
  targets: [{ businessId: "11111111-1111-4111-8111-111111111111", businessName: "Acme", vpsId: "9" }],
  results: [],
  inflight_index: null,
  error: null,
  lease_until: null,
  created_at: "2026-10-16T00:00:00.000Z",
  updated_at: "2026-10-16T00:00:00.000Z",
  started_at: null,
  finished_at: null
};

describe("admin ops job rows", () => {
  beforeEach(() => {
    defaultClient.mockReset();
  });

  async function read(data: unknown): Promise<OpsJobRow> {
    const qb = chain();
    qb.maybeSingle.mockResolvedValueOnce({ data, error: null });
    defaultClient.mockReturnValue({ from: () => qb });
    const job = await getAdminOpsJob(raw.id);
    if (!job) throw new Error("expected a job row");
    return job;
  }

  it("rejects a row that is not a job", async () => {
    const qb = chain();
    defaultClient.mockReturnValue({ from: () => qb });
    for (const data of [
      {},
      { kind: "box_verify" },
      { kind: "box_verify", scope: "tenant", status: "nope" },
      { kind: "box_verify", scope: "tenant", status: "queued" }
    ]) {
      qb.maybeSingle.mockResolvedValueOnce({ data, error: null });
    }
    await expect(getAdminOpsJob(raw.id)).rejects.toThrow(/unknown kind/);
    await expect(getAdminOpsJob(raw.id)).rejects.toThrow(/unknown scope/);
    await expect(getAdminOpsJob(raw.id)).rejects.toThrow(/unknown status/);
    await expect(getAdminOpsJob(raw.id)).rejects.toThrow(/missing id/);
  });

  it("fills defaults and drops malformed targets", async () => {
    const job = await read({
      id: raw.id,
      kind: "update_chat_worker",
      scope: "fleet",
      status: "running",
      targets: [{ businessId: "b1" }, { nope: true }, "x"],
      results: [{ ok: true }, { ok: false, businessId: "b1", detail: "exit 1" }, null],
      params: null,
      dry_run: "yes"
    });
    expect(job.business_id).toBeNull();
    expect(job.dry_run).toBe(false);
    expect(job.targets).toEqual([{ businessId: "b1", businessName: "b1", vpsId: "" }]);
    expect(job.results).toEqual([
      { businessId: "", ok: true, detail: "" },
      { businessId: "b1", ok: false, detail: "exit 1" }
    ]);
    expect(job.step_index).toBe(0);
    expect(job.actor_email).toBe("");

    const stamped = await read({
      id: raw.id,
      kind: "box_verify",
      scope: "tenant",
      status: "failed",
      targets: null,
      results: null,
      inflight_index: 2,
      error: "boom",
      lease_until: "2026-10-16T00:00:00.000Z",
      finished_at: "2026-10-16T01:00:00.000Z"
    });
    expect(stamped.targets).toEqual([]);
    expect(stamped.results).toEqual([]);
    expect(stamped.inflight_index).toBe(2);
    expect(stamped.error).toBe("boom");
    expect(stamped.lease_until).toBe("2026-10-16T00:00:00.000Z");
    expect(stamped.finished_at).toBe("2026-10-16T01:00:00.000Z");
  });

  it("redacts the public log and hides leftover params", async () => {
    const job = await read({ ...raw, kind: "vps_exec", params: { command: "id", timeoutSec: 30 }, log: "id sees service-role-secret-value" });
    const pub = toPublicOpsJob(job, ["service-role-secret-value"]);
    expect(pub.log).not.toContain("service-role-secret-value");
    expect(pub.params).toEqual({ command: "id", timeoutSec: 30 });
    expect(pub).not.toHaveProperty("lease_until");
  });

  it("inserts and throws on a write error", async () => {
    const qb = chain();
    qb.single.mockResolvedValueOnce({ data: raw, error: null });
    defaultClient.mockReturnValue({ from: () => qb });
    const job = await insertAdminOpsJob({
      kind: "box_verify",
      scope: "tenant",
      businessId: raw.business_id,
      dryRun: false,
      params: {},
      actorEmail: "ops@example.com",
      stepTotal: 1,
      targets: raw.targets
    });
    expect(job.id).toBe(raw.id);
    expect(qb.insert).toHaveBeenCalled();

    qb.single.mockResolvedValueOnce({ data: null, error: null });
    await expect(
      insertAdminOpsJob({
        kind: "box_verify",
        scope: "fleet",
        businessId: null,
        dryRun: false,
        params: {},
        actorEmail: "ops@example.com",
        stepTotal: 0,
        targets: []
      })
    ).rejects.toThrow(/unknown kind/);

    qb.single.mockResolvedValueOnce({ data: null, error: { message: "boom" } });
    await expect(
      insertAdminOpsJob({
        kind: "box_verify",
        scope: "fleet",
        businessId: null,
        dryRun: true,
        params: {},
        actorEmail: "ops@example.com",
        stepTotal: 0,
        targets: []
      })
    ).rejects.toThrow(/boom/);
  });

  it("gets, lists, and surfaces query errors", async () => {
    const qb = chain();
    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: { message: "read" } });
    defaultClient.mockReturnValue({ from: () => qb });
    await expect(getAdminOpsJob(raw.id)).rejects.toThrow(/read/);

    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    expect(await getAdminOpsJob(raw.id)).toBeNull();

    qb.maybeSingle.mockResolvedValueOnce({ data: raw, error: null });
    expect((await getAdminOpsJob(raw.id))?.kind).toBe("box_verify");

    qb.limit.mockImplementationOnce(() => Promise.resolve({ data: null, error: { message: "list" } }));
    await expect(listAdminOpsJobs(5)).rejects.toThrow(/list/);

    qb.limit.mockImplementationOnce(() => Promise.resolve({ data: [raw], error: null }));
    expect(await listAdminOpsJobs(5)).toHaveLength(1);

    qb.limit.mockImplementationOnce(() => Promise.resolve({ data: null, error: null }));
    expect(await listAdminOpsJobs(5)).toEqual([]);
  });

  it("claims a free lease, stamps started_at once, and skips a held lease", async () => {
    const qb = chain();
    const now = new Date("2026-10-16T00:00:00.000Z");
    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: { message: "claim" } });
    defaultClient.mockReturnValue({ from: () => qb });
    await expect(claimAdminOpsJob(raw.id, 1000, now)).rejects.toThrow(/claim/);
    expect(qb.or).toHaveBeenCalledWith(
      'lease_until.is.null,lease_until.lt."2026-10-16T00:00:00.000Z"'
    );
    expect(qb.in).toHaveBeenCalledWith("status", ["queued", "running", "pending"]);

    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    expect(await claimAdminOpsJob(raw.id, 1000, now)).toBeNull();

    qb.maybeSingle.mockResolvedValueOnce({ data: { ...raw, started_at: now.toISOString(), status: "running" }, error: null });
    const held = await claimAdminOpsJob(raw.id, 1000, now);
    expect(held?.started_at).toBe(now.toISOString());
    expect(qb.update).toHaveBeenCalledTimes(3);

    qb.maybeSingle.mockResolvedValueOnce({ data: { ...raw, status: "running" }, error: null });
    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: { message: "stamp" } });
    await expect(claimAdminOpsJob(raw.id, 1000, now)).rejects.toThrow(/started_at/);

    qb.maybeSingle.mockResolvedValueOnce({ data: { ...raw, status: "running" }, error: null });
    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    const unstamped = await claimAdminOpsJob(raw.id, 1000, now);
    expect(unstamped?.started_at).toBeNull();

    qb.maybeSingle.mockResolvedValueOnce({ data: { ...raw, status: "running" }, error: null });
    qb.maybeSingle.mockResolvedValueOnce({
      data: { ...raw, status: "running", started_at: now.toISOString() },
      error: null
    });
    const stamped = await claimAdminOpsJob(raw.id, 1000, now);
    expect(stamped?.started_at).toBe(now.toISOString());
  });

  it("marks inflight, saves progress, and cancels a live job", async () => {
    const qb = chain();
    defaultClient.mockReturnValue({ from: () => qb });
    qb.update.mockImplementationOnce(() => ({
      ...qb,
      eq: () => Promise.resolve({ error: { message: "inflight" } })
    }));
    await expect(markAdminOpsInflight(raw.id, 0)).rejects.toThrow(/inflight/);

    qb.update.mockImplementation(() => qb);
    qb.eq.mockImplementation(() => Promise.resolve({ error: null }));
    await markAdminOpsInflight(raw.id, 1);

    const stored: OpsJobRow = {
      id: raw.id,
      kind: "box_verify",
      scope: "tenant",
      business_id: raw.business_id,
      dry_run: false,
      params: raw.params,
      status: "queued",
      actor_email: raw.actor_email,
      log: raw.log,
      step_index: 0,
      step_total: 1,
      targets: raw.targets,
      results: [],
      inflight_index: null,
      error: null,
      lease_until: null,
      created_at: raw.created_at,
      updated_at: raw.updated_at,
      started_at: null,
      finished_at: null
    };
    qb.eq.mockImplementation(() => qb);
    qb.maybeSingle.mockResolvedValueOnce({ data: { id: raw.id }, error: null });
    await expect(saveAdminOpsJob(stored)).resolves.toBe(true);
    expect(qb.in).toHaveBeenCalledWith("status", ["queued", "running"]);
    expect(qb.update).toHaveBeenCalledWith(expect.objectContaining({ params: stored.params }));

    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    await expect(saveAdminOpsJob(stored)).resolves.toBe(false);

    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: { message: "save" } });
    await expect(saveAdminOpsJob(stored)).rejects.toThrow(/save/);
    qb.eq.mockImplementation(() => qb);
    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: { message: "cancel" } });
    await expect(cancelAdminOpsJob(raw.id, new Date())).rejects.toThrow(/cancel/);
    qb.maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    expect(await cancelAdminOpsJob(raw.id, new Date())).toBeNull();
    qb.maybeSingle.mockResolvedValueOnce({ data: { ...raw, status: "cancelled" }, error: null });
    expect((await cancelAdminOpsJob(raw.id, new Date()))?.status).toBe("cancelled");
    expect(qb.in).toHaveBeenCalledWith("status", ["queued", "running", "pending"]);
  });

  it("parses a pending swap and lists open swaps", async () => {
    const pending = await read({ ...raw, kind: "swap_vps", status: "pending" });
    expect(pending.status).toBe("pending");
    const qb = chain();
    defaultClient.mockReturnValue({ from: () => qb });
    qb.in.mockResolvedValueOnce({ data: null, error: { message: "open" } });
    await expect(listOpenSwapJobs()).rejects.toThrow(/open/);
    qb.in.mockResolvedValueOnce({ data: null, error: null });
    await expect(listOpenSwapJobs()).resolves.toEqual([]);
    qb.in.mockResolvedValueOnce({ data: [{ ...raw, kind: "swap_vps", status: "pending" }], error: null });
    const rows = await listOpenSwapJobs();
    expect(rows.map((row) => row.status)).toEqual(["pending"]);
    expect(qb.eq).toHaveBeenCalledWith("kind", "swap_vps");
    const explicit = chain();
    explicit.in.mockResolvedValueOnce({ data: [], error: null });
    await expect(listOpenSwapJobs({ from: () => explicit } as never)).resolves.toEqual([]);
    expect(qb.in).toHaveBeenCalledWith("status", ["queued", "running", "pending"]);
  });
});
