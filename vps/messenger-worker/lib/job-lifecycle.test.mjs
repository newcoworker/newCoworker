// Tests for the job lifecycle client (lib/job-lifecycle.mjs) using a fake
// Supabase client that records RPC params and update chains.
// Run: node --test lib/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  claimMessengerJob,
  completeMessengerJob,
  failMessengerJob,
  requeueMessengerJob,
  reclaimStaleMessengerJobs,
} from "./job-lifecycle.mjs";

// Minimal fake: .rpc records calls and returns canned data; .from().update()
// builds a thenable that records the values + eq filters and resolves
// { error } on await, mirroring the real client's awaited builder.
function makeFakeClient({ rpcData = {}, rpcError = null, updateError = null } = {}) {
  const calls = [];
  const updateBuilder = (table) => {
    const state = { table, values: null, filters: [] };
    const builder = {
      update(values) {
        state.values = values;
        return builder;
      },
      eq(col, val) {
        state.filters.push([col, val]);
        return builder;
      },
      then(resolve) {
        calls.push({ type: "update", ...state });
        resolve({ error: updateError });
      },
    };
    return builder;
  };
  return {
    calls,
    rpc: async (name, params) => {
      calls.push({ type: "rpc", name, params });
      if (rpcError) return { data: null, error: rpcError };
      return { data: rpcData[name] ?? [], error: null };
    },
    from: (table) => ({ update: (values) => updateBuilder(table).update(values) }),
  };
}

test("claim returns the first row, or null when drained", async () => {
  const job = { id: "job-1", status: "processing" };
  const db = makeFakeClient({ rpcData: { claim_messenger_job: [job] } });
  assert.deepEqual(await claimMessengerJob(db, "worker-1"), job);
  assert.deepEqual(db.calls[0], {
    type: "rpc",
    name: "claim_messenger_job",
    params: { p_worker_id: "worker-1" },
  });

  const empty = makeFakeClient({ rpcData: { claim_messenger_job: [] } });
  assert.equal(await claimMessengerJob(empty, "worker-1"), null);
});

test("claim passes p_business_id through when scoped", async () => {
  const db = makeFakeClient({ rpcData: { claim_messenger_job: [] } });
  await claimMessengerJob(db, "worker-1", { businessId: "biz-1" });
  assert.deepEqual(db.calls[0].params, { p_worker_id: "worker-1", p_business_id: "biz-1" });
});

test("claim throws on RPC error", async () => {
  const db = makeFakeClient({ rpcError: { message: "boom" } });
  await assert.rejects(() => claimMessengerJob(db, "worker-1"), /claimMessengerJob: boom/);
});

test("complete returns the numeric message id", async () => {
  const db = makeFakeClient({ rpcData: { messenger_job_complete: 42 } });
  assert.equal(await completeMessengerJob(db, "job-1", "hello", 7), 42);
  assert.deepEqual(db.calls[0], {
    type: "rpc",
    name: "messenger_job_complete",
    params: { p_job_id: "job-1", p_content: "hello", p_history_max_message_id: 7 },
  });
});

test("complete throws on non-numeric message id", async () => {
  const db = makeFakeClient({ rpcData: { messenger_job_complete: "nope" } });
  await assert.rejects(
    () => completeMessengerJob(db, "job-1", "hello", 7),
    /non-numeric message id/
  );
});

test("fail guards to the claim generation and truncates code/detail", async () => {
  const db = makeFakeClient();
  const now = () => new Date("2026-10-28T12:00:00.000Z");
  await failMessengerJob(db, "job-1", "x".repeat(150), "y".repeat(600), "claimed-at-1", { now });
  const call = db.calls[0];
  assert.equal(call.type, "update");
  assert.equal(call.table, "messenger_jobs");
  assert.equal(call.values.status, "error");
  assert.equal(call.values.error_code.length, 100);
  assert.equal(call.values.error_detail.length, 500);
  assert.equal(call.values.completed_at, "2026-10-28T12:00:00.000Z");
  assert.deepEqual(call.filters, [
    ["id", "job-1"],
    ["status", "processing"],
    ["claimed_at", "claimed-at-1"],
  ]);
});

test("requeue resets status and clears the claim", async () => {
  const db = makeFakeClient();
  await requeueMessengerJob(db, "job-1", "claimed-at-1");
  const call = db.calls[0];
  assert.deepEqual(call.values, { status: "queued", claimed_by: null, claimed_at: null });
  assert.deepEqual(call.filters, [
    ["id", "job-1"],
    ["status", "processing"],
    ["claimed_at", "claimed-at-1"],
  ]);
});

test("fail/requeue throw on update error", async () => {
  const db = makeFakeClient({ updateError: { message: "db down" } });
  await assert.rejects(
    () => failMessengerJob(db, "job-1", "code", "detail", "claimed-at-1"),
    /failMessengerJob: db down/
  );
  await assert.rejects(
    () => requeueMessengerJob(db, "job-1", "claimed-at-1"),
    /requeueMessengerJob: db down/
  );
});

test("reclaim returns the count, coercing non-numeric to 0", async () => {
  const db = makeFakeClient({ rpcData: { messenger_jobs_reclaim_stale: 3 } });
  assert.equal(await reclaimStaleMessengerJobs(db), 3);
  const nan = makeFakeClient({ rpcData: { messenger_jobs_reclaim_stale: "junk" } });
  assert.equal(await reclaimStaleMessengerJobs(nan), 0);
});
