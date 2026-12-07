/**
 * No-reply owner-alert batching (Fix 2): one summary text per burst of
 * no-reply notify_owner results instead of one text per contact.
 *
 * Pure classification/summary helpers plus the durable flush sweep, which
 * reads the batch ledger out of ai_flow_run_steps (a run that queued a
 * batched notify is complete once its step result is recorded there) and
 * sends through the normal notify_owner ladder. No new table, no migration.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  buildNoReplySummary,
  classifyNotifyOwnerForBatch,
  countStaleUnflushedNotifyBatchRows,
  fetchUnflushedNotifyBatchRows,
  flushDueNoReplyBatches,
  isNoReplyCondition,
  noReplyBatchGroupKey,
  notifyBatchListSinceIso,
  shouldFlushBatch,
  NOTIFY_BATCH_HOLD_MS,
  NOTIFY_BATCH_LIST_PAGE_SIZE,
  NOTIFY_BATCH_MAX_MS,
  type NotifyBatchDb,
  type NotifyBatchEntry,
  type NotifyBatchSender,
  type NotifyBatchStore
} from "../supabase/functions/_shared/ai_flows/notify_batch";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";

const NO_REPLY_MESSAGE =
  "BLACK FRIDAY: {{vars.lead_name}} never replied to any of the 3 texts.";

const NO_REPLY_STEP = {
  id: "l4",
  type: "notify_owner",
  message: NO_REPLY_MESSAGE,
  when: { var: "reply3", equals: "no_reply" }
} as unknown as FlowStep;

const NOW = Date.UTC(2026, 11, 4, 20, 0, 0); // Fri Dec 4 2026, 15:00 EST

function entry(overrides: Partial<NotifyBatchEntry> = {}): NotifyBatchEntry {
  const createdAtMs = overrides.createdAtMs ?? NOW - NOTIFY_BATCH_HOLD_MS - 60_000;
  return {
    id: "step-1",
    runId: "run-1",
    businessId: "biz-1",
    flowId: "flow-1",
    stepIndex: 3,
    stepId: "l4",
    destination: "+16128889005",
    leadName: "Cynthia Brown",
    prefix: "BLACK FRIDAY:",
    rest: "any of the 3 texts",
    message: "BLACK FRIDAY: Cynthia Brown never replied to any of the 3 texts.",
    result: { notified: "batched", batch: "no_reply" },
    updatedAtIso: new Date(createdAtMs).toISOString(),
    ...overrides,
    createdAtMs
  };
}

/** In-memory stand-in for the Supabase-backed store. */
function memoryStore(
  entries: NotifyBatchEntry[],
  flowWindow?: { timeWindow?: { timezone: string; start: string; end: string; daysOfWeek?: number[] } } | null
): {
  store: NotifyBatchStore;
  claimed: Set<string>;
  released: string[][];
} {
  const claimed = new Set<string>();
  const released: string[][] = [];
  const store: NotifyBatchStore = {
    listUnflushedEntries: async () => entries.filter((e) => !claimed.has(e.id)),
    claimEntries: async (ids) => {
      const fresh = ids.filter((id) => !claimed.has(id));
      for (const id of fresh) claimed.add(id);
      return fresh;
    },
    releaseEntries: async (ids) => {
      for (const id of ids) claimed.delete(id);
      released.push(ids);
    },
    getFlowDefinition: async () =>
      flowWindow !== undefined
        ? flowWindow
        : { timeWindow: undefined }
  };
  return { store, claimed, released };
}

function recordingSender(outcome: { ok: true } | { ok: false } = { ok: true }): {
  sender: NotifyBatchSender;
  calls: Array<{ message: string; representative: NotifyBatchEntry }>;
} {
  const calls: Array<{ message: string; representative: NotifyBatchEntry }> = [];
  const sender: NotifyBatchSender = {
    sendSummary: async ({ message, representative }) => {
      calls.push({ message, representative });
      return outcome;
    }
  };
  return { sender, calls };
}

describe("isNoReplyCondition", () => {
  it("fires only on a reply var equal to no_reply", () => {
    expect(isNoReplyCondition({ var: "reply3", equals: "no_reply" })).toBe(true);
    expect(isNoReplyCondition({ var: "REPLY3", equals: "NO_REPLY" })).toBe(true);
    expect(isNoReplyCondition({ var: "reply3", equals: " no_reply " })).toBe(true);
  });

  it("does not fire without a when-condition", () => {
    expect(isNoReplyCondition(undefined)).toBe(false);
    expect(isNoReplyCondition(null)).toBe(false);
    expect(isNoReplyCondition({} as never)).toBe(false);
  });

  it("does not fire when the var is not a reply var", () => {
    expect(isNoReplyCondition({ var: "lead_name", equals: "no_reply" })).toBe(false);
    expect(isNoReplyCondition({ var: 42, equals: "no_reply" } as never)).toBe(false);
  });

  it("does not fire when the value is anything but no_reply", () => {
    expect(isNoReplyCondition({ var: "reply3", equals: "replied" })).toBe(false);
    expect(isNoReplyCondition({ var: "reply3", equals: 5 } as never)).toBe(false);
    expect(isNoReplyCondition({ var: "reply3" } as never)).toBe(false);
  });
});

describe("classifyNotifyOwnerForBatch", () => {
  it("batches a no-reply notify gated on a reply var equals no_reply", () => {
    const res = classifyNotifyOwnerForBatch({
      step: NO_REPLY_STEP,
      message: "BLACK FRIDAY: Cynthia Brown never replied to any of the 3 texts.",
      vars: { lead_name: "Cynthia Brown" }
    });
    expect(res.batchable).toBe(true);
    if (res.batchable) {
      expect(res.leadName).toBe("Cynthia Brown");
      expect(res.prefix).toBe("BLACK FRIDAY:");
      expect(res.rest).toBe("any of the 3 texts");
    }
  });

  it("batches on the message signal alone when the step carries no when-condition", () => {
    const step = { id: "l4", type: "notify_owner", message: NO_REPLY_MESSAGE } as unknown as FlowStep;
    const res = classifyNotifyOwnerForBatch({
      step,
      message: "BLACK FRIDAY: Deana Scheddin never replied to any of the 3 texts.",
      vars: { lead_name: "Deana Scheddin" }
    });
    expect(res.batchable).toBe(true);
    if (res.batchable) expect(res.leadName).toBe("Deana Scheddin");
  });

  it("never batches an interested or question alert", () => {
    for (const message of [
      "Cynthia Brown is interested, please reply personally.",
      "Cynthia Brown has a question: \"Do you have Saturday openings?\"",
      "Cynthia Brown replied: \"Yes, tell me more.\""
    ]) {
      expect(
        classifyNotifyOwnerForBatch({ step: NO_REPLY_STEP, message, vars: {} }).batchable
      ).toBe(false);
    }
  });

  it("does not batch an ordinary owner alert with no no-reply signal", () => {
    const res = classifyNotifyOwnerForBatch({
      step: { id: "l4", type: "notify_owner", message: "A new lead arrived" } as unknown as FlowStep,
      message: "A new lead arrived",
      vars: {}
    });
    expect(res.batchable).toBe(false);
  });

  it("reads the lead name from vars, not from a garbled render", () => {
    const res = classifyNotifyOwnerForBatch({
      step: NO_REPLY_STEP,
      message: "BLACK FRIDAY: Cynthia Brown never replied to any of the 3 texts.",
      vars: { lead_name: "  Cynthia Brown " }
    });
    expect(res.batchable).toBe(true);
    if (res.batchable) expect(res.leadName).toBe("Cynthia Brown");
  });

  it("parses a no-reply line with no prefix", () => {
    const res = classifyNotifyOwnerForBatch({
      step: NO_REPLY_STEP,
      message: "Cynthia Brown never replied to any of the 3 texts.",
      vars: { lead_name: "Cynthia Brown" }
    });
    expect(res.batchable).toBe(true);
    if (res.batchable) {
      expect(res.prefix).toBe("");
      expect(res.leadName).toBe("Cynthia Brown");
      expect(res.rest).toBe("any of the 3 texts");
    }
  });

  it("falls back to the name in the message when vars carry no usable name", () => {
    const noName = classifyNotifyOwnerForBatch({
      step: NO_REPLY_STEP,
      message: "BLACK FRIDAY: Cynthia Brown never replied to any of the 3 texts.",
      vars: {}
    });
    expect(noName.batchable).toBe(true);
    if (noName.batchable) expect(noName.leadName).toBe("Cynthia Brown");

    const placeholder = classifyNotifyOwnerForBatch({
      step: NO_REPLY_STEP,
      message: "BLACK FRIDAY: Cynthia Brown never replied to any of the 3 texts.",
      vars: { lead_name: "none", name: "  " }
    });
    expect(placeholder.batchable).toBe(true);
    if (placeholder.batchable) expect(placeholder.leadName).toBe("Cynthia Brown");
  });
});

describe("buildNoReplySummary", () => {
  it("counts and names the contacts", () => {
    expect(
      buildNoReplySummary({
        prefix: "BLACK FRIDAY:",
        rest: "any of the 3 texts",
        names: ["Cynthia Brown", "Deana Scheddin"]
      })
    ).toBe(
      "BLACK FRIDAY: 2 people never replied to any of the 3 texts. Cynthia Brown, Deana Scheddin"
    );
  });

  it("caps a long name list with an and-N-more tail instead of truncating mid-name", () => {
    const names = Array.from({ length: 60 }, (_, i) => `Very Long Contact Name Number ${i + 1}`);
    const summary = buildNoReplySummary({ prefix: "BLACK FRIDAY:", rest: "any of the 3 texts", names });
    expect(summary).toContain("60 people never replied");
    expect(summary).toContain("and");
    expect(summary).toContain("more");
    expect(summary.length).toBeLessThanOrEqual(1500);
  });

  it("says person for one name and drops the prefix when there is none", () => {
    expect(
      buildNoReplySummary({ prefix: "", rest: "any of the 3 texts", names: ["Cynthia Brown"] })
    ).toBe("1 person never replied to any of the 3 texts. Cynthia Brown");
  });

  it("returns just the head when every name is blank", () => {
    // The head counts the raw entries, so two blank entries still say "2 people".
    expect(
      buildNoReplySummary({ prefix: "BLACK FRIDAY:", rest: "any of the 3 texts", names: ["", "   "] })
    ).toBe("BLACK FRIDAY: 2 people never replied to any of the 3 texts.");
  });

  it("falls back to an and-N-more tail when even one name cannot fit", () => {
    const huge = "X".repeat(2000);
    expect(
      buildNoReplySummary({ prefix: "BLACK FRIDAY:", rest: "any of the 3 texts", names: [huge] })
    ).toBe("BLACK FRIDAY: 1 person never replied to any of the 3 texts. and 1 more");
  });
});

describe("shouldFlushBatch", () => {
  it("flushes a couple of minutes after the last event", () => {
    expect(
      shouldFlushBatch({ firstAtMs: NOW - NOTIFY_BATCH_HOLD_MS, lastAtMs: NOW - NOTIFY_BATCH_HOLD_MS, nowMs: NOW })
    ).toBe(true);
    expect(
      shouldFlushBatch({ firstAtMs: NOW - 60_000, lastAtMs: NOW - 60_000, nowMs: NOW })
    ).toBe(false);
  });

  it("flushes at the max from the first event even when events keep arriving", () => {
    expect(
      shouldFlushBatch({ firstAtMs: NOW - NOTIFY_BATCH_MAX_MS, lastAtMs: NOW - 1000, nowMs: NOW })
    ).toBe(true);
  });
});

describe("noReplyBatchGroupKey", () => {
  it("splits on business, flow, step and destination", () => {
    const base = { businessId: "b", flowId: "f", stepId: "l4", destination: "+1" };
    expect(noReplyBatchGroupKey(base)).not.toBe(noReplyBatchGroupKey({ ...base, flowId: "other" }));
    expect(noReplyBatchGroupKey(base)).not.toBe(noReplyBatchGroupKey({ ...base, stepId: "l5" }));
    expect(noReplyBatchGroupKey(base)).not.toBe(noReplyBatchGroupKey({ ...base, destination: "+2" }));
    expect(noReplyBatchGroupKey(base)).toBe(noReplyBatchGroupKey(base));
  });
});

describe("flushDueNoReplyBatches", () => {
  it("one no-reply notify still sends the original body unchanged", async () => {
    const { store } = memoryStore([entry()]);
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(store, sender, NOW);
    expect(res.flushed).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.message).toBe("BLACK FRIDAY: Cynthia Brown never replied to any of the 3 texts.");
  });

  it("many notifies from the same flow and step in one burst become one summary", async () => {
    const entries = ["Cynthia Brown", "Deana Scheddin", "Alex Rivera"].map((leadName, i) =>
      entry({
        id: `step-${i + 1}`,
        runId: `run-${i + 1}`,
        leadName,
        message: `BLACK FRIDAY: ${leadName} never replied to any of the 3 texts.`
      })
    );
    const { store } = memoryStore(entries);
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(store, sender, NOW);
    expect(res.flushed).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.message).toContain("3 people never replied to any of the 3 texts");
    expect(calls[0]?.message).toContain("Cynthia Brown");
    expect(calls[0]?.message).toContain("Deana Scheddin");
    expect(calls[0]?.message).toContain("Alex Rivera");
  });

  it("a different flow or step is not mixed in", async () => {
    const entries = [
      entry({ id: "a1", leadName: "Cynthia Brown" }),
      entry({ id: "a2", runId: "run-2", leadName: "Deana Scheddin" }),
      entry({
        id: "b1",
        runId: "run-3",
        flowId: "flow-2",
        leadName: "Other Flow Person",
        message: "BLACK FRIDAY: Other Flow Person never replied to any of the 3 texts."
      }),
      entry({
        id: "c1",
        runId: "run-4",
        stepId: "l5",
        leadName: "Other Step Person",
        message: "BLACK FRIDAY: Other Step Person never replied to any of the 3 texts."
      })
    ];
    const { store } = memoryStore(entries);
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(store, sender, NOW);
    expect(res.flushed).toBe(3);
    expect(calls).toHaveLength(3);
    const bodies = calls.map((c) => c.message);
    expect(bodies.find((b) => b.includes("Cynthia Brown"))).toContain("2 people");
    expect(bodies.find((b) => b.includes("Other Flow Person"))).not.toContain("Cynthia Brown");
    expect(bodies.find((b) => b.includes("Other Step Person"))).not.toContain("Cynthia Brown");
  });

  it("a singleton after the window has closed is unaffected", async () => {
    const old = entry({ createdAtMs: NOW - NOTIFY_BATCH_MAX_MS - 60_000 });
    const { store } = memoryStore([old]);
    const { sender, calls } = recordingSender();
    await flushDueNoReplyBatches(store, sender, NOW);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.message).toBe(old.message);
  });

  it("does not flush a burst still inside the hold", async () => {
    const fresh = entry({ createdAtMs: NOW - 30_000 });
    const { store } = memoryStore([fresh]);
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(store, sender, NOW);
    expect(res.flushed).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("a flush failure releases the claim so the next tick retries instead of dropping names", async () => {
    const entries = [entry({ id: "a1" }), entry({ id: "a2", runId: "run-2", leadName: "Deana Scheddin" })];
    const { store, claimed, released } = memoryStore(entries);
    const failing = recordingSender({ ok: false });
    const first = await flushDueNoReplyBatches(store, failing.sender, NOW);
    expect(first.failed).toBe(1);
    expect(failing.calls).toHaveLength(1);
    expect(released.length).toBeGreaterThan(0);
    expect(claimed.size).toBe(0);
    const succeeding = recordingSender();
    const second = await flushDueNoReplyBatches(store, succeeding.sender, NOW);
    expect(second.flushed).toBe(1);
    expect(succeeding.calls).toHaveLength(1);
    expect(succeeding.calls[0]?.message).toContain("2 people never replied");
  });

  it("defers the flush while the flow time window is closed", async () => {
    // 15:00 EST is outside 09:00-10:00 America/New_York.
    const { store, claimed, released } = memoryStore([entry()], {
      timeWindow: { timezone: "America/New_York", start: "09:00", end: "10:00" }
    });
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(store, sender, NOW);
    expect(res).toEqual({ flushed: 0, deferred: 1, failed: 0 });
    expect(calls).toHaveLength(0);
    // The window is checked before claiming: no row is claimed or
    // released on a closed-window tick, so a closed window costs no
    // PostgREST calls per entry per minute.
    expect(claimed.size).toBe(0);
    expect(released).toHaveLength(0);
  });

  it("fetches the flow definition once per business and flow per tick", async () => {
    // Two groups share one business and flow (different steps) while the
    // window is closed; both defer, but the definition is read once.
    const entries = [
      entry({ id: "a1", stepId: "l4", leadName: "Cynthia Brown" }),
      entry({
        id: "b1",
        runId: "run-2",
        stepId: "l5",
        leadName: "Deana Scheddin",
        message: "BLACK FRIDAY: Deana Scheddin never replied to any of the 3 texts."
      })
    ];
    const { store, claimed, released } = memoryStore(entries, {
      timeWindow: { timezone: "America/New_York", start: "09:00", end: "10:00" }
    });
    const definitionCalls: Array<[string, string]> = [];
    const counting: NotifyBatchStore = {
      ...store,
      getFlowDefinition: async (businessId, flowId) => {
        definitionCalls.push([businessId, flowId]);
        return store.getFlowDefinition(businessId, flowId);
      }
    };
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(counting, sender, NOW);
    expect(res).toEqual({ flushed: 0, deferred: 2, failed: 0 });
    expect(calls).toHaveLength(0);
    expect(definitionCalls).toEqual([["biz-1", "flow-1"]]);
    expect(claimed.size).toBe(0);
    expect(released).toHaveLength(0);
  });

  it("flushes inside an open window, honoring its days of week", async () => {
    // NOW is Fri Dec 4 2026, 15:00 EST, inside 09:00-17:00 on Fridays.
    const { store } = memoryStore([entry()], {
      timeWindow: { timezone: "America/New_York", start: "09:00", end: "17:00", daysOfWeek: [5] }
    });
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(store, sender, NOW);
    expect(res.flushed).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it("returns an empty result when the ledger cannot be listed", async () => {
    const store: NotifyBatchStore = {
      listUnflushedEntries: async () => {
        throw new Error("db down");
      },
      claimEntries: async () => [],
      releaseEntries: async () => {},
      getFlowDefinition: async () => null
    };
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(store, sender, NOW);
    expect(res).toEqual({ flushed: 0, deferred: 0, failed: 0 });
    expect(calls).toHaveLength(0);
  });

  it("skips a group nothing was claimed for", async () => {
    const { store } = memoryStore([entry()]);
    // Another tick claimed the entries first, so this tick gets none back.
    const noClaim: NotifyBatchStore = { ...store, claimEntries: async () => [] };
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(noClaim, sender, NOW);
    expect(res.flushed).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("skips a group whose claim came back with no matching entry", async () => {
    const { store } = memoryStore([entry()]);
    const foreignClaim: NotifyBatchStore = {
      ...store,
      claimEntries: async () => ["someone-elses-id"]
    };
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(foreignClaim, sender, NOW);
    expect(res).toEqual({ flushed: 0, deferred: 0, failed: 0 });
    expect(calls).toHaveLength(0);
  });

  it("one group's failure does not block the rest of the tick", async () => {
    const entries = [
      entry({ id: "a1", flowId: "flow-1", leadName: "Cynthia Brown" }),
      entry({
        id: "b1",
        runId: "run-2",
        flowId: "flow-2",
        leadName: "Deana Scheddin",
        message: "BLACK FRIDAY: Deana Scheddin never replied to any of the 3 texts."
      })
    ];
    const { store } = memoryStore(entries);
    const flaky: NotifyBatchStore = {
      ...store,
      claimEntries: async (ids, flushId) => {
        if (ids.includes("a1")) throw new Error("claim failed");
        return store.claimEntries(ids, flushId);
      }
    };
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(flaky, sender, NOW);
    expect(res.failed).toBe(1);
    expect(res.flushed).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.message).toContain("Deana Scheddin");
  });
});

describe("planStep: notify_owner batch metadata", () => {
  it("attaches batch info to a no-reply notify_owner action", () => {
    const planned = planStep(NO_REPLY_STEP, { vars: { lead_name: "Cynthia Brown" } });
    expect(planned.ok).toBe(true);
    if (planned.ok) {
      expect(planned.action.kind).toBe("notify_owner");
      if (planned.action.kind === "notify_owner") {
        expect(planned.action.notifyBatch?.stepId).toBe("l4");
        expect(planned.action.notifyBatch?.leadName).toBe("Cynthia Brown");
      }
    }
  });

  it("attaches no batch info to an interested notify_owner action", () => {
    const step = {
      id: "l4",
      type: "notify_owner",
      message: "Cynthia Brown is interested, please reply personally."
    } as unknown as FlowStep;
    const planned = planStep(step, { vars: { lead_name: "Cynthia Brown" } });
    expect(planned.ok).toBe(true);
    if (planned.ok && planned.action.kind === "notify_owner") {
      expect(planned.action.notifyBatch).toBeUndefined();
    }
  });
});

/** Minimal PostgREST stub: records the builder calls, serves rows by .range(). */
type FakeQueryCall = Array<string | number | boolean | null | { ascending: boolean }>;
type FakeBatchResult = {
  data: unknown;
  error: { message: string } | null;
  count?: number | null;
};
class FakeBatchQuery {
  calls: FakeQueryCall[] = [];
  constructor(private respond: (q: FakeBatchQuery) => FakeBatchResult) {}
  eq(column: string, value: unknown): this {
    this.calls.push(["eq", column, value as string | number | boolean | null]);
    return this;
  }
  gte(column: string, value: unknown): this {
    this.calls.push(["gte", column, value as string | number | boolean | null]);
    return this;
  }
  lt(column: string, value: unknown): this {
    this.calls.push(["lt", column, value as string | number | boolean | null]);
    return this;
  }
  is(column: string, value: unknown): this {
    this.calls.push(["is", column, value as string | number | boolean | null]);
    return this;
  }
  order(column: string, options: { ascending: boolean }): this {
    this.calls.push(["order", column, options]);
    return this;
  }
  or(filter: string): this {
    this.calls.push(["or", filter]);
    return this;
  }
  limit(count: number): this {
    this.calls.push(["limit", count]);
    return this;
  }
  range(from: number, to: number): this {
    this.calls.push(["range", from, to]);
    return this;
  }
  then(onF: (v: FakeBatchResult) => unknown, onR?: (e: unknown) => unknown): Promise<unknown> {
    return Promise.resolve(this.respond(this)).then(onF, onR);
  }
}

function stubBatchDb(opts: {
  query?: (table: string, q: FakeBatchQuery) => FakeBatchResult;
}): { db: NotifyBatchDb; queries: FakeBatchQuery[] } {
  const queries: FakeBatchQuery[] = [];
  const db = {
    from: (table: string) => ({
      select: (_columns: string) => {
        const q = new FakeBatchQuery((qq) =>
          opts.query ? opts.query(table, qq) : { data: [], error: null }
        );
        queries.push(q);
        return q;
      }
    })
  };
  return { db: db as unknown as NotifyBatchDb, queries };
}

/**
 * Rows for one page, generated from the requested window. Serves by
 * keyset cursor when the query carries one, and by .range() when it
 * carries that instead (the pre-keyset shape), so the same stub works
 * before and after the paging change. Every row shares one created_at,
 * so the page boundary is a created_at tie and only the (created_at,
 * id) pair separates pages. Ids are zero-padded so lexicographic order
 * matches numeric order.
 */
function pagedBatchRows(total: number) {
  return (_table: string, q: FakeBatchQuery): { data: unknown; error: { message: string } | null } => {
    const rangeCall = q.calls.find((c) => c[0] === "range");
    const orCall = q.calls.find((c) => c[0] === "or");
    const from = rangeCall
      ? ((rangeCall[1] as number) ?? 0)
      : orCall
        ? Number(/id\.gt\.([^)]+)\)/.exec(String(orCall[1] ?? ""))?.[1]?.replace("step-", "") ?? "-1") + 1
        : 0;
    const count = Math.max(0, Math.min(total - from, NOTIFY_BATCH_LIST_PAGE_SIZE));
    const rows = Array.from({ length: count }, (_, i) => ({
      id: `step-${String(from + i).padStart(4, "0")}`,
      run_id: "run-1",
      business_id: "biz-1",
      step_index: 0,
      step_type: "notify_owner",
      status: "done",
      result: { notified: "batched" },
      created_at: new Date(NOW).toISOString(),
      updated_at: new Date(NOW).toISOString(),
      ai_flow_runs: { flow_id: "flow-1" }
    }));
    return { data: rows, error: null };
  };
}

describe("fetchUnflushedNotifyBatchRows", () => {
  const SINCE = new Date(NOW - 24 * 60 * 60 * 1000).toISOString();

  it("filters server-side to batched, unflushed rows only", async () => {
    const { db, queries } = stubBatchDb({ query: pagedBatchRows(2) });
    const rows = await fetchUnflushedNotifyBatchRows(db, SINCE);
    expect(rows).toHaveLength(2);
    expect(queries).toHaveLength(1);
    const calls = queries[0].calls;
    expect(calls).toContainEqual(["eq", "step_type", "notify_owner"]);
    expect(calls).toContainEqual(["eq", "status", "done"]);
    expect(calls).toContainEqual(["gte", "created_at", SINCE]);
    expect(calls).toContainEqual(["eq", "result->>notified", "batched"]);
    expect(calls).toContainEqual(["is", "result->>batch_flushed_at", null]);
    expect(calls).toContainEqual(["order", "created_at", { ascending: true }]);
    expect(calls).toContainEqual(["order", "id", { ascending: true }]);
    expect(calls).toContainEqual(["limit", NOTIFY_BATCH_LIST_PAGE_SIZE]);
    // The first page has no cursor yet, and offset paging is gone: a
    // worker flushing earlier rows between pages must not shift the
    // window, so no .range() call may appear anywhere.
    expect(calls.some((c) => c[0] === "or")).toBe(false);
    expect(calls.some((c) => c[0] === "range")).toBe(false);
  });

  it("pages through every row instead of truncating at the page size", async () => {
    const total = 2 * NOTIFY_BATCH_LIST_PAGE_SIZE + 3;
    const { db, queries } = stubBatchDb({ query: pagedBatchRows(total) });
    const rows = await fetchUnflushedNotifyBatchRows(db, SINCE);
    expect(rows).toHaveLength(total);
    // No offset paging anywhere: every page after the first resumes
    // after the last seen (created_at, id) pair.
    expect(queries).toHaveLength(3);
    expect(queries.flatMap((q) => q.calls).some((c) => c[0] === "range")).toBe(false);
    const nowIso = new Date(NOW).toISOString();
    const secondPageOr = queries[1].calls.find((c) => c[0] === "or");
    expect(secondPageOr).toEqual([
      "or",
      `created_at.gt."${nowIso}",and(created_at.eq."${nowIso}",id.gt.step-0999)`
    ]);
    const thirdPageOr = queries[2].calls.find((c) => c[0] === "or");
    expect(thirdPageOr).toEqual([
      "or",
      `created_at.gt."${nowIso}",and(created_at.eq."${nowIso}",id.gt.step-1999)`
    ]);
    // Every row exactly once, in (created_at, id) order, even though all
    // rows share one created_at: ties must not skip or repeat a name.
    const ids = rows.map((r) => String(r.id));
    expect(new Set(ids).size).toBe(total);
    expect(ids).toEqual(
      Array.from({ length: total }, (_, i) => `step-${String(i).padStart(4, "0")}`)
    );
  });

  it("returns an empty list when nothing matches", async () => {
    const { db, queries } = stubBatchDb({ query: () => ({ data: null, error: null }) });
    const rows = await fetchUnflushedNotifyBatchRows(db, SINCE);
    expect(rows).toEqual([]);
    expect(queries).toHaveLength(1);
  });

  it("throws when the listing fails instead of silently flushing nothing", async () => {
    const { db } = stubBatchDb({
      query: () => ({ data: null, error: { message: "boom" } })
    });
    await expect(fetchUnflushedNotifyBatchRows(db, SINCE)).rejects.toThrow("boom");
  });
});

describe("notifyBatchListSinceIso", () => {
  it("looks back 14 days so a 60h weekend deferral stays listed", () => {
    const since = notifyBatchListSinceIso(NOW);
    expect(since).toBe(new Date(NOW - 14 * 24 * 60 * 60 * 1000).toISOString());
    const sixtyHoursAgo = new Date(NOW - 60 * 60 * 60 * 1000).toISOString();
    expect(sixtyHoursAgo >= since).toBe(true);
    const fifteenDaysAgo = new Date(NOW - 15 * 24 * 60 * 60 * 1000).toISOString();
    expect(fifteenDaysAgo >= since).toBe(false);
  });
});

describe("60h-old deferred entry", () => {
  it("is listed for flushing when the window is 14 days", async () => {
    const rows = [
      {
        id: "step-60h",
        run_id: "run-1",
        business_id: "biz-1",
        step_index: 0,
        step_type: "notify_owner",
        status: "done",
        result: { notified: "batched" },
        created_at: new Date(NOW - 60 * 60 * 60 * 1000).toISOString(),
        updated_at: new Date(NOW - 60 * 60 * 60 * 1000).toISOString(),
        ai_flow_runs: { flow_id: "flow-1" }
      },
      {
        id: "step-15d",
        run_id: "run-2",
        business_id: "biz-1",
        step_index: 0,
        step_type: "notify_owner",
        status: "done",
        result: { notified: "batched" },
        created_at: new Date(NOW - 15 * 24 * 60 * 60 * 1000).toISOString(),
        updated_at: new Date(NOW - 15 * 24 * 60 * 60 * 1000).toISOString(),
        ai_flow_runs: { flow_id: "flow-1" }
      }
    ];
    const { db } = stubBatchDb({
      query: (_table, q) => {
        const gteCall = q.calls.find((c) => c[0] === "gte");
        const since = String(gteCall?.[2] ?? "");
        return { data: rows.filter((r) => r.created_at >= since), error: null };
      }
    });
    const found = await fetchUnflushedNotifyBatchRows(db, notifyBatchListSinceIso(NOW));
    expect(found.map((r) => r.id)).toEqual(["step-60h"]);
  });

  it("flushes once the window opens after a ~60h deferral", async () => {
    // A weekdays-only flow batches at Friday's close; the flush defers
    // through the weekend (about 60h) and must still send on Monday.
    // NOW is Fri Dec 4 2026, 15:00 EST, inside 09:00-17:00 on Fridays.
    const old = entry({ createdAtMs: NOW - 60 * 60 * 60 * 1000 });
    const { store } = memoryStore([old], {
      timeWindow: { timezone: "America/New_York", start: "09:00", end: "17:00", daysOfWeek: [5] }
    });
    const { sender, calls } = recordingSender();
    const res = await flushDueNoReplyBatches(store, sender, NOW);
    expect(res.flushed).toBe(1);
    expect(calls).toHaveLength(1);
  });
});

describe("countStaleUnflushedNotifyBatchRows", () => {
  const CUTOFF = new Date(NOW - 14 * 24 * 60 * 60 * 1000).toISOString();

  it("counts rows older than the cutoff that are still unflushed", async () => {
    const { db, queries } = stubBatchDb({
      query: () => ({ data: null, error: null, count: 3 })
    });
    const count = await countStaleUnflushedNotifyBatchRows(db, CUTOFF);
    expect(count).toBe(3);
    expect(queries).toHaveLength(1);
    const calls = queries[0].calls;
    expect(calls).toContainEqual(["eq", "step_type", "notify_owner"]);
    expect(calls).toContainEqual(["eq", "status", "done"]);
    expect(calls).toContainEqual(["lt", "created_at", CUTOFF]);
    expect(calls).toContainEqual(["eq", "result->>notified", "batched"]);
    expect(calls).toContainEqual(["is", "result->>batch_flushed_at", null]);
  });

  it("returns 0 when the count comes back null", async () => {
    const { db } = stubBatchDb({
      query: () => ({ data: null, error: null, count: null })
    });
    await expect(countStaleUnflushedNotifyBatchRows(db, CUTOFF)).resolves.toBe(0);
  });

  it("throws when the count query fails instead of silently reporting none", async () => {
    const { db } = stubBatchDb({
      query: () => ({ data: null, error: { message: "boom" } })
    });
    await expect(countStaleUnflushedNotifyBatchRows(db, CUTOFF)).rejects.toThrow("boom");
  });
});

describe("releaseEntries (worker store)", () => {
  // The Supabase-backed store in the worker has no direct test harness,
  // so the release behavior is pinned by source assertions, the same
  // pattern other ai-flows tests use for worker code.
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");

  it("checks the release update result instead of ignoring it", () => {
    expect(worker).toContain("released.error");
    expect(worker).toContain("released.data?.length");
  });

  it("retries a missed updated_at guard on batch_flush_id", () => {
    expect(worker).toContain('.eq("result->>batch_flush_id", flushId)');
  });

  it("logs loudly when the release still fails", () => {
    expect(worker).toContain('"notify_batch: release failed for step"');
    expect(worker).toContain("console.error(");
  });

  it("clears the claimed id and the cache only after a successful release", () => {
    // claimedFlushId.delete sits inside the success branch (after the
    // affected-rows check), never on the bare update path.
    const release = worker.slice(worker.indexOf("releaseEntries: async"));
    const successAt = release.indexOf("released.data?.length");
    expect(successAt).toBeGreaterThan(-1);
    expect(release.indexOf("claimedFlushId.delete(id)")).toBeGreaterThan(successAt);
  });
});
