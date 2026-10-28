// Pins the Supabase call shapes in store.mjs against the central
// src/lib/db/coworker-chat.ts behavior. Run: node --test execution/loop.test.mjs execution/store.test.mjs.
// Fakes stand in for the @supabase/supabase-js client; no network.

import test from "node:test";
import assert from "node:assert/strict";
import {
  claimJob,
  completeJob,
  failJob,
  reclaimStaleJobs,
  getConversationById,
  listMessages,
} from "./store.mjs";

// Minimal fake query builder: records the last call per method.
function fakeClient({ rpcResult = null, rpcError = null, updateError = null } = {}) {
  const calls = [];
  const builder = {
    update: (patch) => {
      calls.push({ method: "update", patch });
      return builder;
    },
    eq: (col, val) => {
      calls.push({ method: "eq", col, val });
      return updateError ? Promise.resolve({ error: updateError }) : Promise.resolve({ error: null });
    },
    select: () => builder,
    order: () => builder,
    limit: () => builder,
    maybeSingle: async () => ({ data: null, error: null }),
  };
  return {
    calls,
    rpc: async (fn, args) => {
      calls.push({ method: "rpc", fn, args });
      return rpcError ? { data: null, error: rpcError } : { data: rpcResult, error: null };
    },
    from: (table) => {
      calls.push({ method: "from", table });
      return builder;
    },
  };
}

test("claim passes worker id AND business id to the claim RPC", async () => {
  const client = fakeClient({ rpcResult: [{ id: "job-1", channel: "telegram" }] });
  const row = await claimJob(client, "w-abc", "biz-1");
  assert.equal(row.id, "job-1");
  assert.deepEqual(client.calls[0], {
    method: "rpc",
    fn: "claim_coworker_job",
    args: { p_worker_id: "w-abc", p_business_id: "biz-1" },
  });
});

test("claim returns null on an empty RPC result", async () => {
  const client = fakeClient({ rpcResult: [] });
  assert.equal(await claimJob(client, "w-abc", "biz-1"), null);
});

test("claim surfaces RPC errors", async () => {
  const client = fakeClient({ rpcError: new Error("rpc exploded") });
  await assert.rejects(() => claimJob(client, "w-abc", "biz-1"), /claimJob: rpc exploded/);
});

test("complete calls coworker_job_complete with the exact arg names", async () => {
  const client = fakeClient();
  await completeJob(client, {
    jobId: "job-1",
    content: "hello",
    historyMaxMessageId: 42,
    externalTs: "123.456",
  });
  assert.deepEqual(client.calls[0], {
    method: "rpc",
    fn: "coworker_job_complete",
    args: {
      p_job_id: "job-1",
      p_content: "hello",
      p_history_max_message_id: 42,
      p_external_ts: "123.456",
    },
  });
});

test("terminal fail marks error with completed_at and clears the claim", async () => {
  const client = fakeClient();
  await failJob(client, {
    jobId: "job-1",
    errorCode: "no_connection",
    errorDetail: undefined,
    terminal: true,
  });
  const update = client.calls.find((c) => c.method === "update");
  assert.equal(update.patch.status, "error");
  assert.equal(update.patch.error_code, "no_connection");
  assert.equal(update.patch.error_detail, null);
  assert.equal(update.patch.claimed_by, null);
  assert.equal(update.patch.claimed_at, null);
  assert.equal(typeof update.patch.completed_at, "string");
});

test("retryable fail requeues without completed_at", async () => {
  const client = fakeClient();
  await failJob(client, {
    jobId: "job-1",
    errorCode: "worker_crash",
    errorDetail: "boom",
    terminal: false,
  });
  const update = client.calls.find((c) => c.method === "update");
  assert.equal(update.patch.status, "queued");
  assert.equal(update.patch.error_detail, "boom");
  assert.equal("completed_at" in update.patch, false);
});

test("reclaim calls the stale RPC and returns the count", async () => {
  const client = fakeClient({ rpcResult: 3 });
  assert.equal(await reclaimStaleJobs(client), 3);
  assert.deepEqual(client.calls[0], {
    method: "rpc",
    fn: "coworker_jobs_reclaim_stale",
    args: undefined,
  });
});

test("reclaim coerces non-numeric results to zero", async () => {
  const client = fakeClient({ rpcResult: null });
  assert.equal(await reclaimStaleJobs(client), 0);
});

test("listMessages reverses newest-first rows to oldest-first", async () => {
  const rows = [
    { id: 3, content: "c" },
    { id: 2, content: "b" },
    { id: 1, content: "a" },
  ];
  const client = fakeClient();
  // Override the builder chain for this test: return rows from limit().
  client.from = () => ({
    select: () => ({
      eq: () => ({
        order: () => ({
          limit: async () => ({ data: rows, error: null }),
        }),
      }),
    }),
  });
  const out = await listMessages(client, "conv-1", 12);
  assert.deepEqual(
    out.map((m) => m.id),
    [1, 2, 3],
  );
});
