// Pins the loop contract from src/lib/coworker-channels/worker.ts.
// Run: node --test execution/loop.test.mjs execution/store.test.mjs (from vps/coworker-worker/).
// No network, no Supabase: every dependency is injected.

import test from "node:test";
import assert from "node:assert/strict";
import { processCoworkerJobs, MAX_JOBS_PER_RUN } from "./loop.mjs";

const silentLogger = { warn: () => {}, error: () => {} };

function job(id, channel = "telegram") {
  return { id, channel, business_id: "biz-1", conversation_id: "conv-1" };
}

function queue(jobs) {
  const remaining = [...jobs];
  return async () => remaining.shift() ?? null;
}

test("empty queue: reclaim runs, no jobs, zero counts", async () => {
  const result = await processCoworkerJobs({
    reclaim: async () => 2,
    claim: queue([]),
    fail: async () => {},
    adapterFor: () => null,
    businessId: "biz-1",
    logger: silentLogger,
  });
  assert.deepEqual(result, { reclaimed: 2, processed: 0, failed: 0 });
});

test("reclaim failure is best effort: drain continues", async () => {
  const result = await processCoworkerJobs({
    reclaim: async () => {
      throw new Error("reclaim down");
    },
    claim: queue([job("j1")]),
    fail: async () => {},
    adapterFor: () => ({ runJob: async () => true }),
    businessId: "biz-1",
    logger: silentLogger,
  });
  assert.deepEqual(result, { reclaimed: 0, processed: 1, failed: 0 });
});

test("claim failure breaks the pass without failing jobs", async () => {
  const failed = [];
  const result = await processCoworkerJobs({
    reclaim: async () => 0,
    claim: async () => {
      throw new Error("db down");
    },
    fail: async (f) => {
      failed.push(f);
    },
    adapterFor: () => ({ runJob: async () => true }),
    businessId: "biz-1",
    logger: silentLogger,
  });
  assert.deepEqual(result, { reclaimed: 0, processed: 0, failed: 0 });
  assert.deepEqual(failed, []);
});

test("unknown channel fails terminally and the batch continues", async () => {
  const failed = [];
  const result = await processCoworkerJobs({
    reclaim: async () => 0,
    claim: queue([job("j1", "whatsapp"), job("j2")]),
    fail: async (f) => {
      failed.push(f);
    },
    adapterFor: (channel) => (channel === "telegram" ? { runJob: async () => true } : null),
    businessId: "biz-1",
    logger: silentLogger,
  });
  assert.deepEqual(result, { reclaimed: 0, processed: 1, failed: 1 });
  assert.deepEqual(failed, [
    { jobId: "j1", errorCode: "unknown_channel", errorDetail: "whatsapp", terminal: true },
  ]);
});

test("adapter true counts processed, false counts failed (not an error)", async () => {
  const result = await processCoworkerJobs({
    reclaim: async () => 0,
    claim: queue([job("j1"), job("j2")]),
    fail: async () => {},
    adapterFor: () => ({
      runJob: async (j) => j.id === "j1",
    }),
    businessId: "biz-1",
    logger: silentLogger,
  });
  assert.deepEqual(result, { reclaimed: 0, processed: 1, failed: 1 });
});

test("adapter throw becomes a retryable worker_crash and the batch continues", async () => {
  const failed = [];
  const result = await processCoworkerJobs({
    reclaim: async () => 0,
    claim: queue([job("j1"), job("j2")]),
    fail: async (f) => {
      failed.push(f);
    },
    adapterFor: () => ({
      runJob: async (j) => {
        if (j.id === "j1") throw new Error("boom");
        return true;
      },
    }),
    businessId: "biz-1",
    logger: silentLogger,
  });
  assert.deepEqual(result, { reclaimed: 0, processed: 1, failed: 1 });
  assert.equal(failed[0].jobId, "j1");
  assert.equal(failed[0].errorCode, "worker_crash");
  assert.equal(failed[0].errorDetail, "boom");
  assert.equal(failed[0].terminal, false);
});

test("batch caps at MAX_JOBS_PER_RUN even with more jobs queued", async () => {
  const jobs = Array.from({ length: MAX_JOBS_PER_RUN + 5 }, (_, i) => job(`j${i}`));
  const result = await processCoworkerJobs({
    reclaim: async () => 0,
    claim: queue(jobs),
    fail: async () => {},
    adapterFor: () => ({ runJob: async () => true }),
    businessId: "biz-1",
    logger: silentLogger,
  });
  assert.equal(result.processed, MAX_JOBS_PER_RUN);
});

test("claim receives workerId and this worker's businessId on every call", async () => {
  const seen = [];
  await processCoworkerJobs({
    reclaim: async () => 0,
    claim: async (workerId, businessId) => {
      seen.push([workerId, businessId]);
      return null;
    },
    fail: async () => {},
    adapterFor: () => null,
    businessId: "biz-1",
    logger: silentLogger,
  });
  assert.equal(seen.length, 1);
  assert.match(seen[0][0], /^coworker-worker-[a-z0-9]{8}$/);
  assert.equal(seen[0][1], "biz-1");
});

test("fail throwing does not take the pass down", async () => {
  const result = await processCoworkerJobs({
    reclaim: async () => 0,
    claim: queue([job("j1", "nope"), job("j2")]),
    fail: async () => {
      throw new Error("fail rpc down");
    },
    adapterFor: (channel) => (channel === "telegram" ? { runJob: async () => true } : null),
    businessId: "biz-1",
    logger: silentLogger,
  });
  assert.deepEqual(result, { reclaimed: 0, processed: 1, failed: 1 });
});
