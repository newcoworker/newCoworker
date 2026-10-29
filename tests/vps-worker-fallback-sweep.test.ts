import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Coverage for the shared VPS worker fallback sweeper
 * (src/lib/vps/worker-heartbeat.ts, PR #2152).
 *
 * The sweeper only flips `fallback_active` flags and writes `system_logs`
 * rows; it never executes runs itself. These tests drive every branch of
 * that contract through a fake Supabase query builder: the module's
 * `.from().select().eq()/lt()/...` chains are awaited thenables, so the
 * fake records each call (table, filters, update/insert payload) and
 * resolves from per-test scripted outcomes. That keeps the suite hermetic
 * (no live Supabase) while letting each test assert exactly which tables
 * were read, which flags were written, and which log rows were emitted.
 */

const { createClientMock, loggerWarnMock, loggerInfoMock } = vi.hoisted(() => ({
  createClientMock: vi.fn(),
  loggerWarnMock: vi.fn(),
  loggerInfoMock: vi.fn()
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: createClientMock
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: loggerInfoMock,
    warn: loggerWarnMock,
    error: vi.fn()
  }
}));

import { runVpsWorkerFallbackSweep } from "@/lib/vps/worker-heartbeat";

type WorkerType =
  | "aiflow"
  | "coworker"
  | "messenger"
  | "social"
  | "email"
  | "sms"
  | "outreach";

type HeartbeatRow = {
  business_id: string;
  worker_type: WorkerType;
  last_seen_at: string;
  worker_version: string | null;
  fallback_active: boolean;
  fallback_activated_at: string | null;
};

type DbError = { message: string };
type QueryOutcome = { data: unknown; error: DbError | null };
type ThrowOutcome = { throws: unknown };
type Step = { error: DbError | null } | ThrowOutcome;

type Harness = {
  stale: QueryOutcome | ThrowOutcome;
  active: QueryOutcome | ThrowOutcome;
  queues: Partial<Record<string, QueryOutcome | ThrowOutcome>>;
  updates: Step[];
  inserts: Step[];
  builders: FakeQuery[];
  insertPayloads: Array<Record<string, unknown>>;
};

let harness: Harness;

function defaultHarness(): Harness {
  return {
    stale: { data: [], error: null },
    active: { data: [], error: null },
    queues: {},
    updates: [],
    inserts: [],
    builders: [],
    insertPayloads: []
  };
}

function isThrow(
  outcome: QueryOutcome | ThrowOutcome | Step
): outcome is ThrowOutcome {
  return "throws" in outcome;
}

/** Minimal thenable stand-in for a Supabase PostgREST builder. */
class FakeQuery {
  readonly table: string;
  readonly calls: Array<[string, unknown[]]> = [];
  updatePayload: Record<string, unknown> | undefined;

  constructor(table: string) {
    this.table = table;
    harness.builders.push(this);
  }

  select(...args: unknown[]): this {
    this.calls.push(["select", args]);
    return this;
  }

  eq(...args: unknown[]): this {
    this.calls.push(["eq", args]);
    return this;
  }

  lt(...args: unknown[]): this {
    this.calls.push(["lt", args]);
    return this;
  }

  gte(...args: unknown[]): this {
    this.calls.push(["gte", args]);
    return this;
  }

  lte(...args: unknown[]): this {
    this.calls.push(["lte", args]);
    return this;
  }

  or(...args: unknown[]): this {
    this.calls.push(["or", args]);
    return this;
  }

  in(...args: unknown[]): this {
    this.calls.push(["in", args]);
    return this;
  }

  limit(...args: unknown[]): this {
    this.calls.push(["limit", args]);
    return this;
  }

  update(payload: Record<string, unknown>): this {
    this.calls.push(["update", [payload]]);
    this.updatePayload = payload;
    return this;
  }

  insert(payload: Record<string, unknown>): Promise<QueryOutcome> {
    this.calls.push(["insert", [payload]]);
    harness.insertPayloads.push(payload);
    const step = harness.inserts.shift() ?? { error: null };
    if (isThrow(step)) return Promise.reject(step.throws);
    return Promise.resolve({ data: null, error: step.error });
  }

  private resolve(): QueryOutcome {
    if (this.updatePayload !== undefined) {
      const step = harness.updates.shift() ?? { error: null };
      if (isThrow(step)) throw step.throws;
      return { data: null, error: step.error };
    }
    if (this.table === "vps_worker_heartbeats") {
      if (this.calls.some(([method]) => method === "lt")) {
        if (isThrow(harness.stale)) throw harness.stale.throws;
        return harness.stale;
      }
      if (
        this.calls.some(
          ([method, args]) => method === "eq" && args[0] === "fallback_active"
        )
      ) {
        if (isThrow(harness.active)) throw harness.active.throws;
        return harness.active;
      }
      throw new Error(`unexpected heartbeats query: ${JSON.stringify(this.calls)}`);
    }
    const outcome = harness.queues[this.table] ?? { data: [], error: null };
    if (isThrow(outcome)) throw outcome.throws;
    return outcome;
  }

  // Awaited by the module (`const { data, error } = await builder...`).
  then(
    onFulfilled?: (value: QueryOutcome) => unknown,
    onRejected?: (reason: unknown) => unknown
  ): Promise<unknown> {
    try {
      return Promise.resolve(this.resolve()).then(onFulfilled, onRejected);
    } catch (err) {
      return Promise.reject(err).then(onFulfilled, onRejected);
    }
  }
}

function makeDb(): { from: (table: string) => FakeQuery } {
  return { from: (table: string) => new FakeQuery(table) };
}

function hbRow(overrides: Partial<HeartbeatRow> = {}): HeartbeatRow {
  return {
    business_id: "biz-1",
    worker_type: "aiflow",
    last_seen_at: "2026-10-28T11:00:00.000Z",
    worker_version: "1.2.3",
    fallback_active: false,
    fallback_activated_at: null,
    ...overrides
  };
}

function queueWithRow(table: string): void {
  harness.queues[table] = { data: [{ id: "queued-1" }], error: null };
}

function queueEmpty(table: string): void {
  harness.queues[table] = { data: [], error: null };
}

function heartbeatQueries(): FakeQuery[] {
  return harness.builders.filter((b) => b.table === "vps_worker_heartbeats");
}

function updateQueries(): FakeQuery[] {
  return harness.builders.filter((b) => b.updatePayload !== undefined);
}

function callsOf(builder: FakeQuery, method: string): unknown[][] {
  return builder.calls
    .filter(([m]) => m === method)
    .map(([, args]) => args);
}

beforeEach(() => {
  harness = defaultHarness();
  createClientMock.mockReset();
  createClientMock.mockResolvedValue(makeDb());
  loggerWarnMock.mockClear();
  loggerInfoMock.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("stale cutoff and the no-row case", () => {
  it("queries heartbeats older than 5 minutes and active rows at/after the cutoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-28T12:00:00.000Z"));
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary).toEqual({
      staleChecked: 0,
      activated: 0,
      deactivated: 0,
      stillActive: 0
    });
    const queries = heartbeatQueries();
    expect(queries).toHaveLength(2);
    // Workers report every 60s; 5 minutes of silence is the staleness line.
    expect(callsOf(queries[0], "lt")).toEqual([
      ["last_seen_at", "2026-10-28T11:55:00.000Z"]
    ]);
    expect(callsOf(queries[1], "eq")).toContainEqual(["fallback_active", true]);
    expect(callsOf(queries[1], "gte")).toEqual([
      ["last_seen_at", "2026-10-28T11:55:00.000Z"]
    ]);
    expect(updateQueries()).toHaveLength(0);
    expect(harness.insertPayloads).toHaveLength(0);
  });

  it("returns a zero summary and touches nothing when no heartbeat rows exist", async () => {
    // Tenants with no heartbeat row were never migrated: their central
    // sweeps stay primary, and this sweeper has nothing to do for them.
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary).toEqual({
      staleChecked: 0,
      activated: 0,
      deactivated: 0,
      stillActive: 0
    });
    expect(updateQueries()).toHaveLength(0);
    expect(harness.insertPayloads).toHaveLength(0);
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });

  it("treats null stale/active data as empty", async () => {
    harness.stale = { data: null, error: null };
    harness.active = { data: null, error: null };
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary).toEqual({
      staleChecked: 0,
      activated: 0,
      deactivated: 0,
      stillActive: 0
    });
    expect(updateQueries()).toHaveLength(0);
  });

  it("throws when the stale-heartbeat query fails", async () => {
    const failure = { message: "stale query boom" };
    harness.stale = { data: null, error: failure };
    await expect(runVpsWorkerFallbackSweep()).rejects.toBe(failure);
  });

  it("throws when the active-heartbeat query fails", async () => {
    const failure = { message: "active query boom" };
    harness.active = { data: null, error: failure };
    await expect(runVpsWorkerFallbackSweep()).rejects.toBe(failure);
  });
});

describe("activation", () => {
  it("activates a stale worker with queued work and logs a warn row", async () => {
    const row = hbRow();
    harness.stale = { data: [row], error: null };
    queueWithRow("ai_flow_runs");
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary).toEqual({
      staleChecked: 1,
      activated: 1,
      deactivated: 0,
      stillActive: 0
    });

    const updates = updateQueries();
    expect(updates).toHaveLength(1);
    expect(updates[0].table).toBe("vps_worker_heartbeats");
    expect(updates[0].updatePayload).toMatchObject({ fallback_active: true });
    expect(updates[0].updatePayload?.fallback_activated_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/
    );
    expect(callsOf(updates[0], "eq")).toEqual([
      ["business_id", "biz-1"],
      ["worker_type", "aiflow"]
    ]);

    expect(harness.insertPayloads).toHaveLength(1);
    const log = harness.insertPayloads[0];
    expect(log).toMatchObject({
      business_id: "biz-1",
      source: "vps-worker-fallback",
      level: "warn",
      event: "fallback_activated",
      payload: {
        worker_type: "aiflow",
        worker_version: "1.2.3",
        last_seen_at: "2026-10-28T11:00:00.000Z"
      }
    });
    expect(log.message as string).toContain("stale since 2026-10-28T11:00:00.000Z");

    // The aiflow queue check: status queued, claim window open, capped at 1.
    const queue = harness.builders.find((b) => b.table === "ai_flow_runs");
    expect(queue).toBeDefined();
    expect(callsOf(queue as FakeQuery, "eq")).toEqual([
      ["business_id", "biz-1"],
      ["status", "queued"]
    ]);
    expect(callsOf(queue as FakeQuery, "or")[0][0] as string).toContain(
      "earliest_claim_at.is.null"
    );
    expect(callsOf(queue as FakeQuery, "limit")).toEqual([[1]]);
  });

  it("does not flag a stale worker with no queued work, and logs nothing", async () => {
    harness.stale = { data: [hbRow()], error: null };
    queueEmpty("ai_flow_runs");
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary).toEqual({
      staleChecked: 1,
      activated: 0,
      deactivated: 0,
      stillActive: 0
    });
    expect(updateQueries()).toHaveLength(0);
    expect(harness.insertPayloads).toHaveLength(0);
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });

  it("does not flag a stale worker whose queue query returns null data", async () => {
    harness.stale = { data: [hbRow()], error: null };
    harness.queues["ai_flow_runs"] = { data: null, error: null };
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary.activated).toBe(0);
    expect(updateQueries()).toHaveLength(0);
    expect(harness.insertPayloads).toHaveLength(0);
  });

  it("counts an already-active stale row as stillActive without re-flagging or logging", async () => {
    harness.stale = { data: [hbRow({ fallback_active: true })], error: null };
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary).toEqual({
      staleChecked: 1,
      activated: 0,
      deactivated: 0,
      stillActive: 1
    });
    // Still-active rows skip the queue check entirely.
    expect(
      harness.builders.some((b) => b.table === "ai_flow_runs")
    ).toBe(false);
    expect(updateQueries()).toHaveLength(0);
    expect(harness.insertPayloads).toHaveLength(0);
  });

  it("falls through without flagging for an unknown worker type", async () => {
    harness.stale = {
      data: [hbRow({ worker_type: "bogus" as WorkerType })],
      error: null
    };
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary).toEqual({
      staleChecked: 1,
      activated: 0,
      deactivated: 0,
      stillActive: 0
    });
    expect(updateQueries()).toHaveLength(0);
    expect(harness.insertPayloads).toHaveLength(0);
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });

  it("a queue error is logged per row and does not block other stale rows", async () => {
    const badRow = hbRow({ business_id: "biz-bad", worker_type: "coworker" });
    const goodRow = hbRow({ business_id: "biz-good", worker_type: "aiflow" });
    harness.stale = { data: [badRow, goodRow], error: null };
    harness.queues["coworker_jobs"] = {
      data: null,
      error: { message: "coworker queue boom" }
    };
    queueWithRow("ai_flow_runs");
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary.activated).toBe(1);
    expect(summary.staleChecked).toBe(2);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "vps-worker-fallback: stale row failed",
      expect.objectContaining({ business_id: "biz-bad", worker_type: "coworker" })
    );
    // The good row still activated despite the bad row before it.
    expect(updateQueries()).toHaveLength(1);
    expect(callsOf(updateQueries()[0], "eq")).toContainEqual([
      "business_id",
      "biz-good"
    ]);
  });

  it("a throwing queue check is logged with its Error message and does not block others", async () => {
    const badRow = hbRow({ business_id: "biz-bad", worker_type: "coworker" });
    const goodRow = hbRow({ business_id: "biz-good", worker_type: "aiflow" });
    harness.stale = { data: [badRow, goodRow], error: null };
    harness.queues["coworker_jobs"] = { throws: new Error("db down") };
    queueWithRow("ai_flow_runs");
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary.activated).toBe(1);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "vps-worker-fallback: stale row failed",
      expect.objectContaining({ business_id: "biz-bad", error: "db down" })
    );
  });

  it("an activation update error is logged and does not count as activated", async () => {
    harness.stale = { data: [hbRow()], error: null };
    queueWithRow("ai_flow_runs");
    harness.updates = [{ error: { message: "update boom" } }];
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary.activated).toBe(0);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "vps-worker-fallback: stale row failed",
      expect.objectContaining({ business_id: "biz-1", worker_type: "aiflow" })
    );
    // The flag write failed, so no transition log row is emitted.
    expect(harness.insertPayloads).toHaveLength(0);
  });

  it("an activation update rejection is logged with its Error message", async () => {
    harness.stale = { data: [hbRow()], error: null };
    queueWithRow("ai_flow_runs");
    harness.updates = [{ throws: new Error("update rejected") }];
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary.activated).toBe(0);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "vps-worker-fallback: stale row failed",
      expect.objectContaining({ error: "update rejected" })
    );
  });

  it("a failed activation-log insert warns but still counts the activation", async () => {
    harness.stale = { data: [hbRow()], error: null };
    queueWithRow("ai_flow_runs");
    harness.inserts = [{ error: { message: "log boom" } }];
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary.activated).toBe(1);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "vps-worker-fallback: system_logs insert failed",
      expect.objectContaining({
        business_id: "biz-1",
        worker_type: "aiflow",
        event: "fallback_activated",
        error: "log boom"
      })
    );
  });

  it("a successful activation-log insert does not warn", async () => {
    harness.stale = { data: [hbRow()], error: null };
    queueWithRow("ai_flow_runs");
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary.activated).toBe(1);
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });
});

describe("per-worker-type queue checks", () => {
  const cases: Array<{
    workerType: WorkerType;
    table: string;
    distinguishingCall: [string, unknown[]];
  }> = [
    {
      workerType: "aiflow",
      table: "ai_flow_runs",
      distinguishingCall: ["or", [expect.stringContaining("earliest_claim_at")]]
    },
    {
      workerType: "coworker",
      table: "coworker_jobs",
      distinguishingCall: ["eq", ["status", "queued"]]
    },
    {
      workerType: "messenger",
      table: "messenger_jobs",
      distinguishingCall: ["eq", ["status", "queued"]]
    },
    {
      workerType: "social",
      table: "social_posts",
      distinguishingCall: ["eq", ["status", "scheduled"]]
    },
    {
      workerType: "email",
      table: "email_campaigns",
      distinguishingCall: ["in", ["status", ["scheduled", "sending"]]]
    },
    {
      workerType: "sms",
      table: "scheduled_sms",
      distinguishingCall: ["eq", ["status", "pending"]]
    },
    {
      workerType: "outreach",
      table: "outreach_prospects",
      distinguishingCall: ["eq", ["status", "queued"]]
    }
  ];

  it.each(cases)(
    "$workerType activates from its $table queue when work is queued",
    async ({ workerType, table, distinguishingCall }) => {
      harness.stale = { data: [hbRow({ worker_type: workerType })], error: null };
      queueWithRow(table);
      const summary = await runVpsWorkerFallbackSweep();
      expect(summary.activated).toBe(1);
      const queue = harness.builders.find((b) => b.table === table);
      expect(queue).toBeDefined();
      expect(callsOf(queue as FakeQuery, distinguishingCall[0])).toContainEqual(
        distinguishingCall[1]
      );
      expect(harness.insertPayloads[0]).toMatchObject({
        level: "warn",
        event: "fallback_activated",
        payload: expect.objectContaining({ worker_type: workerType })
      });
    }
  );

  it.each(cases)(
    "$workerType stays unflagged when its $table queue is empty",
    async ({ workerType, table }) => {
      harness.stale = { data: [hbRow({ worker_type: workerType })], error: null };
      queueEmpty(table);
      const summary = await runVpsWorkerFallbackSweep();
      expect(summary.activated).toBe(0);
      expect(updateQueries()).toHaveLength(0);
      expect(harness.insertPayloads).toHaveLength(0);
    }
  );

  it.each(cases)(
    "$workerType stays unflagged when its $table query returns null data",
    async ({ workerType, table }) => {
      // Exercises the `data?.length ?? 0` null side for every case, not
      // just aiflow: v8 counts each case's return as its own branch site.
      harness.stale = { data: [hbRow({ worker_type: workerType })], error: null };
      harness.queues[table] = { data: null, error: null };
      const summary = await runVpsWorkerFallbackSweep();
      expect(summary.activated).toBe(0);
      expect(updateQueries()).toHaveLength(0);
      expect(harness.insertPayloads).toHaveLength(0);
    }
  );

  it.each(cases)(
    "$workerType queue error is contained to that row",
    async ({ workerType, table }) => {
      harness.stale = {
        data: [hbRow({ business_id: "biz-bad", worker_type: workerType })],
        error: null
      };
      harness.queues[table] = {
        data: null,
        error: { message: `${table} boom` }
      };
      const summary = await runVpsWorkerFallbackSweep();
      expect(summary).toEqual({
        staleChecked: 1,
        activated: 0,
        deactivated: 0,
        stillActive: 0
      });
      expect(loggerWarnMock).toHaveBeenCalledWith(
        "vps-worker-fallback: stale row failed",
        expect.objectContaining({ business_id: "biz-bad" })
      );
      expect(updateQueries()).toHaveLength(0);
    }
  );

  it("social checks publish_at due and sms checks send_at due", async () => {
    harness.stale = {
      data: [
        hbRow({ business_id: "biz-s", worker_type: "social" }),
        hbRow({ business_id: "biz-m", worker_type: "sms" })
      ],
      error: null
    };
    queueWithRow("social_posts");
    queueWithRow("scheduled_sms");
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary.activated).toBe(2);
    const social = harness.builders.find((b) => b.table === "social_posts");
    const sms = harness.builders.find((b) => b.table === "scheduled_sms");
    expect(callsOf(social as FakeQuery, "lte")[0][0]).toBe("publish_at");
    expect(callsOf(sms as FakeQuery, "lte")[0][0]).toBe("send_at");
  });
});

describe("deactivation", () => {
  it("clears the flag and logs an info row when a flagged worker resumes", async () => {
    const row = hbRow({
      fallback_active: true,
      fallback_activated_at: "2026-10-28T11:00:00.000Z",
      last_seen_at: "2026-10-28T11:59:00.000Z"
    });
    harness.active = { data: [row], error: null };
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary).toEqual({
      staleChecked: 0,
      activated: 0,
      deactivated: 1,
      stillActive: 0
    });
    const updates = updateQueries();
    expect(updates).toHaveLength(1);
    expect(updates[0].table).toBe("vps_worker_heartbeats");
    expect(updates[0].updatePayload).toMatchObject({
      fallback_active: false,
      fallback_activated_at: null
    });
    expect(callsOf(updates[0], "eq")).toEqual([
      ["business_id", "biz-1"],
      ["worker_type", "aiflow"]
    ]);
    expect(harness.insertPayloads).toHaveLength(1);
    expect(harness.insertPayloads[0]).toMatchObject({
      business_id: "biz-1",
      source: "vps-worker-fallback",
      level: "info",
      event: "fallback_deactivated"
    });
    expect(harness.insertPayloads[0].message as string).toContain("resumed");
  });

  it("a deactivation update error is logged and does not count", async () => {
    harness.active = { data: [hbRow({ fallback_active: true })], error: null };
    harness.updates = [{ error: { message: "clear boom" } }];
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary.deactivated).toBe(0);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "vps-worker-fallback: deactivation failed",
      expect.objectContaining({ business_id: "biz-1", worker_type: "aiflow" })
    );
    expect(harness.insertPayloads).toHaveLength(0);
  });

  it("a deactivation update rejection is logged with its Error message", async () => {
    harness.active = { data: [hbRow({ fallback_active: true })], error: null };
    harness.updates = [{ throws: new Error("clear rejected") }];
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary.deactivated).toBe(0);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "vps-worker-fallback: deactivation failed",
      expect.objectContaining({ error: "clear rejected" })
    );
  });

  it("a failed deactivation-log insert warns but still counts the deactivation", async () => {
    harness.active = { data: [hbRow({ fallback_active: true })], error: null };
    harness.inserts = [{ error: { message: "log boom" } }];
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary.deactivated).toBe(1);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "vps-worker-fallback: system_logs insert failed",
      expect.objectContaining({
        event: "fallback_deactivated",
        error: "log boom"
      })
    );
  });

  it("a stale-row failure does not prevent a resumed worker from deactivating", async () => {
    const badRow = hbRow({ business_id: "biz-bad", worker_type: "coworker" });
    harness.stale = { data: [badRow], error: null };
    harness.queues["coworker_jobs"] = {
      data: null,
      error: { message: "queue boom" }
    };
    harness.active = {
      data: [hbRow({ business_id: "biz-good", fallback_active: true })],
      error: null
    };
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary).toEqual({
      staleChecked: 1,
      activated: 0,
      deactivated: 1,
      stillActive: 0
    });
  });
});

describe("mixed sweep", () => {
  it("counts stillActive, activated and deactivated together and never executes runs", async () => {
    harness.stale = {
      data: [
        hbRow({ business_id: "biz-still", fallback_active: true }),
        hbRow({ business_id: "biz-activate", worker_type: "sms" }),
        hbRow({ business_id: "biz-idle", worker_type: "email" })
      ],
      error: null
    };
    harness.active = {
      data: [hbRow({ business_id: "biz-resumed", fallback_active: true })],
      error: null
    };
    queueWithRow("scheduled_sms");
    queueEmpty("email_campaigns");
    const summary = await runVpsWorkerFallbackSweep();
    expect(summary).toEqual({
      staleChecked: 3,
      activated: 1,
      deactivated: 1,
      stillActive: 1
    });
    // The sweeper only writes flags and log rows: updates go to the
    // heartbeat table, inserts go to system_logs, nothing else is written,
    // and no run-execution table is ever touched.
    for (const update of updateQueries()) {
      expect(update.table).toBe("vps_worker_heartbeats");
    }
    const insertBuilders = harness.builders.filter((b) =>
      b.calls.some(([m]) => m === "insert")
    );
    expect(insertBuilders.every((b) => b.table === "system_logs")).toBe(true);
    expect(harness.insertPayloads).toHaveLength(2);
    expect(
      harness.insertPayloads.map((p) => p.event).sort()
    ).toEqual(["fallback_activated", "fallback_deactivated"]);
  });
});
