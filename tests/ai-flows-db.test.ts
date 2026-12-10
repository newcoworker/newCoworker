import { beforeEach, describe, expect, it, vi } from "vitest";
import * as adminAal from "@/lib/auth/admin-aal";
import { summarizeDripAnchor } from "../supabase/functions/_shared/ai_flows/drip_pacing";
import {
  AI_FLOW_NAME_MAX,
  CANCELABLE_RUN_STATUSES,
  cancelAiFlowRun,
  cancelQueuedFlowRuns,
  createAiFlow,
  decideAiFlowApproval,
  deleteAiFlow,
  enqueueAiFlowRun,
  getAiFlow,
  getAiFlowRun,
  listAiFlowRunSteps,
  listAiFlowRuns,
  listAiFlows,
  highestActiveRunStep,
  repaceFlowDrip,
  updateAiFlow
} from "@/lib/ai-flows/db";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

vi.mock("@/lib/residency/row-delete", () => ({
  softDeleteContentRows: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { softDeleteContentRows } from "@/lib/residency/row-delete";

const VALID_DEF = {
  version: 1,
  trigger: { channel: "sms", conditions: [{ type: "has_url" }] },
  steps: [
    { id: "s1", type: "extract_url", saveAs: "lead_url" },
    { id: "s2", type: "notify_owner", message: "got {{trigger.url}}" }
  ]
};

const FLOW_ROW = {
  id: "flow-1",
  business_id: "biz-1",
  name: "ReferralExchange",
  enabled: true,
  definition: VALID_DEF,
  created_by: null,
  created_at: "2026-06-08T00:00:00Z",
  updated_at: "2026-06-08T00:00:00Z"
};

const RUN_ROW = {
  id: "run-1",
  flow_id: "flow-1",
  business_id: "biz-1",
  status: "awaiting_approval",
  context: { trigger: { url: "https://x" } },
  current_step: 1,
  attempt_count: 1,
  last_error: null,
  claimed_at: null,
  dedupe_key: "evt-1",
  created_at: "2026-06-08T00:00:00Z",
  updated_at: "2026-06-08T00:00:00Z"
};

const STEP_ROW = {
  id: "step-1",
  run_id: "run-1",
  business_id: "biz-1",
  step_index: 0,
  step_type: "extract_url",
  status: "done",
  result: { vars: { lead_url: "https://x" } },
  error: null,
  created_at: "2026-06-08T00:00:00Z",
  updated_at: "2026-06-08T00:00:00Z"
};

type StubErr = { message: string } | null;
type StubOpts = {
  array?: unknown;
  maybe?: unknown;
  single?: unknown;
  error?: StubErr;
  singleError?: StubErr;
  // Storage.createSignedUrls stub for the run-step screenshot signer.
  signed?: unknown;
  signedError?: StubErr;
  // Storage.list stub. When omitted, listing throws and signing falls back
  // to every stored path (a list outage must not hide a live capture).
  list?: (...args: any[]) => Promise<any>;
  // Rows for the ai_flow_runs lookup inside listAiFlows (last-run sort). When
  // present, `from("ai_flow_runs")` resolves these instead of `array`.
  runs?: unknown;
};

function makeBuilder(opts: StubOpts) {
   
  const b: any = {};
  for (const m of ["select", "insert", "update", "delete", "eq", "is", "ilike", "in", "order", "limit"]) {
    b[m] = vi.fn(() => b);
  }
  b.maybeSingle = vi.fn(() =>
    Promise.resolve({ data: opts.maybe ?? null, error: opts.error ?? null })
  );
  b.single = vi.fn(() =>
    Promise.resolve({ data: opts.single ?? null, error: opts.singleError ?? opts.error ?? null })
  );
   
  b.then = (resolve: any, reject: any) =>
    Promise.resolve({
      data: "array" in opts ? opts.array : [],
      error: opts.error ?? null
    }).then(resolve, reject);
  return b;
}

function makeDb(opts: StubOpts) {
  const b = makeBuilder(opts);
  // Separate builder for the ai_flow_runs last-run lookup so listAiFlows can
  // fetch flows AND runs from the same db stub without conflating their rows.
  const runsBuilder = makeBuilder({ array: opts.runs });
  const createSignedUrls = vi.fn(() =>
    Promise.resolve({ data: opts.signed ?? null, error: opts.signedError ?? null })
  );
  return {
    builder: b,
    runsBuilder,
    createSignedUrls,
    db: {
      from: vi.fn((table?: string) =>
        table === "ai_flow_runs" && "runs" in opts ? runsBuilder : b
      ),
      storage: {
        from: vi.fn(() => ({
          createSignedUrls,
          ...(opts.list ? { list: opts.list } : {})
        }))
      }
    }
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("resolveDb fallback", () => {
  it("creates a service client when none is passed", async () => {
    const { db } = makeDb({ array: [FLOW_ROW], runs: [] });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
       
      db as any
    );
    expect(await listAiFlows("biz-1")).toEqual([{ ...FLOW_ROW, last_run_at: null }]);
    expect(createSupabaseServiceClient).toHaveBeenCalledTimes(1);
  });
});

describe("listAiFlows", () => {
  it("filters soft-deleted flows out of the owner list", async () => {
    const { db, builder } = makeDb({ array: [FLOW_ROW], runs: [] });
    await listAiFlows("biz-1", db as never);
    expect(builder.is).toHaveBeenCalledWith("deleted_at", null);
  });
  it("attaches last_run_at from the newest run per flow", async () => {
    const { db } = makeDb({
      array: [FLOW_ROW],
      // Newest-first, as the query orders them; first-seen per flow wins.
      runs: [
        { flow_id: "flow-1", created_at: "2026-06-10T00:00:00Z" },
        { flow_id: "flow-1", created_at: "2026-06-09T00:00:00Z" }
      ]
    });
     
    expect(await listAiFlows("biz-1", db as any)).toEqual([
      { ...FLOW_ROW, last_run_at: "2026-06-10T00:00:00Z" }
    ]);
  });
  it("sorts most-recently-run first and puts never-run flows last", async () => {
    const flowA = { ...FLOW_ROW, id: "flow-a", name: "A" };
    const flowB = { ...FLOW_ROW, id: "flow-b", name: "B" };
    const flowC = { ...FLOW_ROW, id: "flow-c", name: "C (never run)" };
    const { db } = makeDb({
      array: [flowA, flowB, flowC],
      runs: [
        { flow_id: "flow-b", created_at: "2026-06-12T00:00:00Z" },
        { flow_id: "flow-a", created_at: "2026-06-11T00:00:00Z" }
      ]
    });
     
    const out = await listAiFlows("biz-1", db as any);
    expect(out.map((f) => f.id)).toEqual(["flow-b", "flow-a", "flow-c"]);
    expect(out[2].last_run_at).toBeNull();
  });
  it("orders an out-of-order pair (later array element ran more recently)", async () => {
    // Input is already created_at-desc; here the SECOND flow ran more recently,
    // exercising the a<b and a-has-run/b-null comparator branches.
    const older = { ...FLOW_ROW, id: "older", name: "older run" };
    const newer = { ...FLOW_ROW, id: "newer", name: "newer run" };
    const never = { ...FLOW_ROW, id: "never", name: "never run" };
    const { db } = makeDb({
      array: [never, newer, older],
      runs: [
        { flow_id: "newer", created_at: "2026-06-12T00:00:00Z" },
        { flow_id: "older", created_at: "2026-06-11T00:00:00Z" }
      ]
    });
     
    const out = await listAiFlows("biz-1", db as any);
    expect(out.map((f) => f.id)).toEqual(["newer", "older", "never"]);
  });
  it("treats a null ai_flow_runs payload as no runs (all flows never-run)", async () => {
    const { db } = makeDb({ array: [FLOW_ROW], runs: null });
     
    expect(await listAiFlows("biz-1", db as any)).toEqual([
      { ...FLOW_ROW, last_run_at: null }
    ]);
  });
  it("keeps stable order for equal last-run times and for multiple never-run flows", async () => {
    const f1 = { ...FLOW_ROW, id: "f1", name: "F1" };
    const f2 = { ...FLOW_ROW, id: "f2", name: "F2" };
    const f3 = { ...FLOW_ROW, id: "f3", name: "F3" };
    const f4 = { ...FLOW_ROW, id: "f4", name: "F4" };
    const { db } = makeDb({
      array: [f1, f2, f3, f4],
      // f1 and f2 share a timestamp (tie); f3 and f4 never ran (both null).
      runs: [
        { flow_id: "f1", created_at: "2026-06-12T00:00:00Z" },
        { flow_id: "f2", created_at: "2026-06-12T00:00:00Z" }
      ]
    });
     
    const out = await listAiFlows("biz-1", db as any);
    expect(out.map((f) => f.id)).toEqual(["f1", "f2", "f3", "f4"]);
  });
  it("defaults to empty when data is null", async () => {
    const { db } = makeDb({ array: null, runs: [] });
     
    expect(await listAiFlows("biz-1", db as any)).toEqual([]);
  });
  it("throws on error", async () => {
    const { db } = makeDb({ array: null, error: { message: "boom" } });
     
    await expect(listAiFlows("biz-1", db as any)).rejects.toThrow("listAiFlows: boom");
  });
});

describe("getAiFlow", () => {
  it("filters soft-deleted flows", async () => {
    const { db, builder } = makeDb({ maybe: FLOW_ROW });
    await getAiFlow("biz-1", "flow-1", db as never);
    expect(builder.is).toHaveBeenCalledWith("deleted_at", null);
  });
  it("returns a row", async () => {
    const { db } = makeDb({ maybe: FLOW_ROW });
     
    expect(await getAiFlow("biz-1", "flow-1", db as any)).toEqual(FLOW_ROW);
  });
  it("returns null when missing", async () => {
    const { db } = makeDb({ maybe: null });
     
    expect(await getAiFlow("biz-1", "x", db as any)).toBeNull();
  });
  it("throws on error", async () => {
    const { db } = makeDb({ maybe: null, error: { message: "bad" } });
     
    await expect(getAiFlow("biz-1", "x", db as any)).rejects.toThrow("getAiFlow: bad");
  });
});

describe("createAiFlow", () => {
  it("inserts with defaults", async () => {
    const { db, builder } = makeDb({ single: FLOW_ROW });
    const row = await createAiFlow(
      { businessId: "biz-1", name: "  ReferralExchange  ", definition: VALID_DEF },
       
      db as any
    );
    expect(row).toEqual(FLOW_ROW);
    expect(builder.insert).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ReferralExchange", enabled: true, created_by: null })
    );
  });
  it("honors an explicit enabled:false (e.g. the duplicate path)", async () => {
    const { db, builder } = makeDb({ single: FLOW_ROW });
    await createAiFlow(
      { businessId: "biz-1", name: "x", enabled: false, definition: VALID_DEF },
      db as any
    );
    expect(builder.insert).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });
  it("honors enabled + createdBy", async () => {
    const { db, builder } = makeDb({ single: FLOW_ROW });
    await createAiFlow(
      { businessId: "biz-1", name: "x", enabled: true, createdBy: "user-1", definition: VALID_DEF },
       
      db as any
    );
    expect(builder.insert).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, created_by: "user-1" })
    );
  });
  it("rejects an empty name", async () => {
    const { db } = makeDb({ single: FLOW_ROW });
    await expect(
       
      createAiFlow({ businessId: "biz-1", name: "   ", definition: VALID_DEF }, db as any)
    ).rejects.toThrow(/name must be/);
  });
  it("rejects an over-long name", async () => {
    const { db } = makeDb({ single: FLOW_ROW });
    await expect(
      createAiFlow(
        { businessId: "biz-1", name: "a".repeat(AI_FLOW_NAME_MAX + 1), definition: VALID_DEF },
         
        db as any
      )
    ).rejects.toThrow(/name must be/);
  });
  it("rejects an invalid definition", async () => {
    const { db } = makeDb({ single: FLOW_ROW });
    await expect(
       
      createAiFlow({ businessId: "biz-1", name: "x", definition: { version: 2 } }, db as any)
    ).rejects.toThrow(/Invalid AiFlow definition/);
  });
  it("throws on db error", async () => {
    const { db } = makeDb({ single: null, error: { message: "dup" } });
    await expect(
       
      createAiFlow({ businessId: "biz-1", name: "x", definition: VALID_DEF }, db as any)
    ).rejects.toThrow("createAiFlow: dup");
  });
});

describe("updateAiFlow", () => {
  it("updates name/enabled/definition", async () => {
    const { db, builder } = makeDb({ single: FLOW_ROW });
    await updateAiFlow(
      { businessId: "biz-1", id: "flow-1", name: "New", enabled: false, definition: VALID_DEF },
       
      db as any
    );
    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({ name: "New", enabled: false })
    );
    expect(builder.is).toHaveBeenCalledWith("deleted_at", null);
  });
  it("stamps edit provenance alongside the change", async () => {
    const { db, builder } = makeDb({ single: FLOW_ROW });
    await updateAiFlow(
      {
        businessId: "biz-1",
        id: "flow-1",
        definition: VALID_DEF,
        editSource: "ai_edit_sms",
        editActor: "+16025551212"
      },
       
      db as any
    );
    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        edit_source: "ai_edit_sms",
        edit_actor: "+16025551212"
      })
    );
  });
  it("a Rowboat dashboard-chat edit passes the fail-closed check", async () => {
    // The Rowboat webhook carries no caller identity, so its confirmed edits
    // and undos stamp the dashboard_chat system label: a non-empty,
    // non-UUID actor that satisfies the stamped-source check.
    const { db, builder } = makeDb({ single: FLOW_ROW });
    await updateAiFlow(
      {
        businessId: "biz-1",
        id: "flow-1",
        definition: VALID_DEF,
        editSource: "ai_edit_dashboard",
        editActor: "dashboard_chat"
      },
       
      db as any
    );
    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        edit_source: "ai_edit_dashboard",
        edit_actor: "dashboard_chat"
      })
    );
  });
  it("a null actor is still stamped, so the history says 'unattributed', not 'unstamped'", async () => {
    const { db, builder } = makeDb({ single: FLOW_ROW });
    await updateAiFlow(
      { businessId: "biz-1", id: "flow-1", definition: VALID_DEF, editActor: null },
       
      db as any
    );
    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({ edit_actor: null })
    );
    expect(builder.update.mock.calls[0][0]).not.toHaveProperty("edit_source");
  });
  it("provenance alone is NOT a change: it never rewrites an already-applied edit's attribution", async () => {
    const { db } = makeDb({ single: FLOW_ROW });
    await expect(
       
      updateAiFlow({ businessId: "biz-1", id: "flow-1", editSource: "mcp" }, db as any)
    ).rejects.toThrow("nothing to update");
  });
  it("fails closed: a stamped source with no actor refuses the write", async () => {
    const { db, builder } = makeDb({ single: FLOW_ROW });
    await expect(
      updateAiFlow(
        { businessId: "biz-1", id: "flow-1", definition: VALID_DEF, editSource: "dashboard" },
        db as any
      )
    ).rejects.toThrow('editSource "dashboard" requires an editActor');
    expect(builder.update).not.toHaveBeenCalled();
  });
  it("fails closed: a stamped source with a null actor refuses the write", async () => {
    const { db, builder } = makeDb({ single: FLOW_ROW });
    await expect(
      updateAiFlow(
        {
          businessId: "biz-1",
          id: "flow-1",
          definition: VALID_DEF,
          editSource: "mcp",
          editActor: null
        },
        db as any
      )
    ).rejects.toThrow('editSource "mcp" requires an editActor');
    expect(builder.update).not.toHaveBeenCalled();
  });
  it("a blank source is treated as unstamped, not as a missing actor", async () => {
    const { db, builder } = makeDb({ single: FLOW_ROW });
    await updateAiFlow(
      {
        businessId: "biz-1",
        id: "flow-1",
        definition: VALID_DEF,
        editSource: "   ",
        editActor: null
      },
      db as any
    );
    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({ edit_source: "   ", edit_actor: null })
    );
  });
  it("fails closed: a stamped source with a blank actor refuses the write", async () => {
    const { db, builder } = makeDb({ single: FLOW_ROW });
    await expect(
      updateAiFlow(
        {
          businessId: "biz-1",
          id: "flow-1",
          definition: VALID_DEF,
          editSource: "mcp",
          editActor: "   "
        },
        db as any
      )
    ).rejects.toThrow('editSource "mcp" requires an editActor');
    expect(builder.update).not.toHaveBeenCalled();
  });
  it("an unstamped write still lands: scripts and one-shots have no actor to stamp", async () => {
    const { db, builder } = makeDb({ single: FLOW_ROW });
    await updateAiFlow(
      { businessId: "biz-1", id: "flow-1", definition: VALID_DEF },
      db as any
    );
    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({ definition: expect.anything() })
    );
    expect(builder.update.mock.calls[0][0]).not.toHaveProperty("edit_source");
    expect(builder.update.mock.calls[0][0]).not.toHaveProperty("edit_actor");
  });
  it("throws when nothing to update", async () => {
    const { db } = makeDb({ single: FLOW_ROW });
    await expect(
       
      updateAiFlow({ businessId: "biz-1", id: "flow-1" }, db as any)
    ).rejects.toThrow("nothing to update");
  });
  it("throws on db error", async () => {
    const { db } = makeDb({ single: null, error: { message: "nope" } });
    await expect(
       
      updateAiFlow({ businessId: "biz-1", id: "flow-1", enabled: true }, db as any)
    ).rejects.toThrow("updateAiFlow: nope");
  });

  it("refuses debug max unless the caller is the platform admin at aal2", async () => {
    process.env.ADMIN_EMAIL = "platform-admin@example.com";
    const maxDef = {
      ...VALID_DEF,
      options: { debugLevel: "max" }
    };
    const created = makeDb({ single: FLOW_ROW });
    await createAiFlow(
      {
        businessId: "biz-1",
        name: "x",
        definition: { ...maxDef, options: { debugLevel: "max", captureStepScreenshots: true } }, // pragma: allowlist secret
        debugActor: { email: "owner@example.com", aal: "aal2", isAdminFlag: true } // pragma: allowlist secret
      },
      created.db as never
    );
    const dropped = created.builder.insert.mock.calls[0][0].definition.options;
    expect(dropped.debugLevel).toBeUndefined();
    expect(dropped.debugMaxUntil).toBeUndefined();
    expect(dropped.captureStepScreenshots).toBe(true); // pragma: allowlist secret
    const allowed = makeDb({ single: FLOW_ROW });
    await createAiFlow(
      {
        businessId: "biz-1",
        name: "x",
        definition: maxDef,
        debugActor: { email: "platform-admin@example.com", aal: "aal2", isAdminFlag: false }
      },
      allowed.db as never
    );
    const written = allowed.builder.insert.mock.calls[0][0].definition.options;
    expect(written.debugLevel).toBe("max");
    expect(Date.parse(written.debugMaxUntil)).toBeGreaterThan(Date.now());
  });

  it("keeps a stored debug max window when a tenant save omits it, and refuses a longer one", async () => {
    process.env.ADMIN_EMAIL = "platform-admin@example.com";
    const until = "2026-11-02T16:00:00.000Z";
    const stored = {
      ...FLOW_ROW,
      definition: { ...VALID_DEF, options: { debugLevel: "max", debugMaxUntil: until, captureStepScreenshots: true } } // pragma: allowlist secret
    };
    const { db, builder } = makeDb({ single: FLOW_ROW, maybe: stored });
    await updateAiFlow(
      { businessId: "biz-1", id: "flow-1", definition: VALID_DEF, debugActor: { email: "owner@example.com", aal: "aal1", isAdminFlag: true } }, // pragma: allowlist secret
      db as never
    );
    expect(builder.update.mock.calls[0][0].definition.options).toMatchObject({
      debugLevel: "max",
      debugMaxUntil: until
    });
    await expect(
      updateAiFlow(
        {
          businessId: "biz-1",
          id: "flow-1",
          definition: { ...VALID_DEF, options: { debugLevel: "max", debugMaxUntil: "2026-12-01T00:00:00.000Z" } },
          debugActor: { email: "owner@example.com", aal: "aal2" }
        },
        db as never
      )
    ).rejects.toThrow(/verified platform admin/);
  });
});

describe("deleteAiFlow", () => {
  it("soft-deletes via residency stamp and forces enabled=false", async () => {
    vi.mocked(softDeleteContentRows).mockResolvedValue({ central: 1, box: null });
    const { db } = makeDb({ array: null });
    await expect(deleteAiFlow("biz-1", "flow-1", "user-1", db as never)).resolves.toBeUndefined();
    expect(softDeleteContentRows).toHaveBeenCalledWith(
      "biz-1",
      "ai_flows",
      [{ column: "id", op: "eq", value: "flow-1" }],
      "user-1",
      { client: db },
      { enabled: false }
    );
  });
  it("is a no-op when nothing was stamped", async () => {
    vi.mocked(softDeleteContentRows).mockResolvedValue({ central: 0, box: 0 });
    const { db } = makeDb({ array: null });
    await expect(deleteAiFlow("biz-1", "flow-1", null, db as never)).resolves.toBeUndefined();
  });
  it("treats a null box count as zero when deciding the no-op", async () => {
    vi.mocked(softDeleteContentRows).mockResolvedValue({ central: 0, box: null });
    const { db } = makeDb({ array: null });
    await expect(deleteAiFlow("biz-1", "flow-1", null, db as never)).resolves.toBeUndefined();
  });
  it("throws on stamp error", async () => {
    vi.mocked(softDeleteContentRows).mockRejectedValue(new Error("x"));
    const { db } = makeDb({ array: null });
    await expect(deleteAiFlow("biz-1", "flow-1", null, db as never)).rejects.toThrow("deleteAiFlow: x");
  });
  it("stringifies a non-Error stamp failure", async () => {
    vi.mocked(softDeleteContentRows).mockRejectedValue("box unreachable");
    const { db } = makeDb({ array: null });
    await expect(deleteAiFlow("biz-1", "flow-1", null, db as never)).rejects.toThrow(
      "deleteAiFlow: box unreachable"
    );
  });
});

describe("enqueueAiFlowRun", () => {
  const input = {
    businessId: "biz-1",
    flowId: "flow-1",
    trigger: { channel: "manual", windowText: "", url: null, from: "owner@x.com" },
    dedupeKey: "manual:abc"
  };

  it("inserts a queued run and returns the row", async () => {
    const { db, builder } = makeDb({ single: RUN_ROW, maybe: { definition: null, deleted_at: null } });
    expect(await enqueueAiFlowRun(input, db as never)).toEqual(RUN_ROW);
    expect(builder.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        flow_id: "flow-1",
        business_id: "biz-1",
        status: "queued",
        context: { trigger: input.trigger },
        current_step: 0,
        dedupe_key: "manual:abc"
      })
    );
  });

  it("refuses to enqueue when the flow is soft-deleted", async () => {
    const { db, builder } = makeDb({
      maybe: { definition: VALID_DEF, deleted_at: "2026-07-28T00:00:00Z" }
    });
    expect(await enqueueAiFlowRun(input, db as never)).toBeNull();
    expect(builder.insert).not.toHaveBeenCalled();
  });

  it("defaults a missing dedupeKey to null", async () => {
    const { db, builder } = makeDb({ single: RUN_ROW });
    await enqueueAiFlowRun({ ...input, dedupeKey: undefined }, db as never);
    expect(builder.insert).toHaveBeenCalledWith(
      expect.objectContaining({ dedupe_key: null })
    );
  });

  it("seeds context.vars when the caller supplies vars (agent enrollments)", async () => {
    const { db, builder } = makeDb({ single: RUN_ROW });
    await enqueueAiFlowRun({ ...input, vars: { lead_phone: "+17808039935" } }, db as never);
    expect(builder.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        context: { trigger: input.trigger, vars: { lead_phone: "+17808039935" } }
      })
    );
  });

  it("an EMPTY vars object is omitted, context stays byte-identical to pre-feature", async () => {
    const { db, builder } = makeDb({ single: RUN_ROW });
    await enqueueAiFlowRun({ ...input, vars: {} }, db as never);
    expect(builder.insert).toHaveBeenCalledWith(
      expect.objectContaining({ context: { trigger: input.trigger } })
    );
  });

  it("passes earliestClaimAt through as earliest_claim_at (drip release)", async () => {
    const { db, builder } = makeDb({ single: RUN_ROW });
    const at = "2026-07-10T21:00:00.000Z";
    await enqueueAiFlowRun({ ...input, earliestClaimAt: at }, db as never);
    expect(builder.insert).toHaveBeenCalledWith(
      expect.objectContaining({ earliest_claim_at: at })
    );
  });

  it("omits earliest_claim_at when not provided, so the run is claimable immediately", async () => {
    const { db, builder } = makeDb({ single: RUN_ROW });
    await enqueueAiFlowRun(input, db as never);
    expect(builder.insert.mock.calls[0][0]).not.toHaveProperty("earliest_claim_at");
  });

  it("returns null on a dedupe collision (23505)", async () => {
    const { db } = makeDb({ singleError: { message: "dup", code: "23505" } as never });
    expect(await enqueueAiFlowRun(input, db as never)).toBeNull();
  });

  it("throws on any other insert error", async () => {
    const { db } = makeDb({ singleError: { message: "boom" } });
    await expect(enqueueAiFlowRun(input, db as never)).rejects.toThrow(
      "enqueueAiFlowRun: boom"
    );
  });
});

describe("enqueueAiFlowRun drip pacing", () => {
  const input = {
    businessId: "biz-1",
    flowId: "flow-1",
    trigger: { channel: "webhook", windowText: "lead", url: null, from: "meta" },
    dedupeKey: "webhook:e1"
  };

  /**
   * Per-table stub: ai_flows resolves the definition read, the ai_flow_runs
   * SELECT (drip last-slot lookup) resolves `lastRow`, and the ai_flow_runs
   * INSERT resolves RUN_ROW. `.not` is only used by the drip lookup.
   */
  function makeDripDb(opts: {
    drip?: { intervalMinutes: number } | null;
    timeWindow?: { timezone: string; start: string; end: string } | null;
    /** Queued step-0 rows the anchor read should see. */
    slotRows?: Array<{
      context?: { drip_slot_at?: string; follow_up_hold_until?: string } | null;
      earliest_claim_at?: string | null;
    }>;
    flowReadThrows?: boolean;
    anchorThrows?: boolean;
  }) {
    const inserts: Record<string, unknown>[] = [];
    const rpcCalls: unknown[] = [];
    const flowsBuilder: Record<string, unknown> = {};
    for (const m of ["select", "eq"]) flowsBuilder[m] = vi.fn(() => flowsBuilder);
    flowsBuilder.maybeSingle = vi.fn(async () => {
      if (opts.flowReadThrows) throw new Error("flows read down");
      return {
        data: {
          definition: {
            drip: opts.drip ?? undefined,
            ...(opts.timeWindow ? { timeWindow: opts.timeWindow } : {})
          }
        },
        error: null
      };
    });
    const runsBuilder: Record<string, unknown> = {};
    for (const m of ["select", "eq", "not", "order", "limit", "range"]) {
      runsBuilder[m] = vi.fn(() => runsBuilder);
    }
    // businesses mode check (isVpsReadMode) shares this builder's maybeSingle.
    runsBuilder.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    runsBuilder.insert = vi.fn((row: Record<string, unknown>) => {
      inserts.push(row);
      return {
        select: () => ({ single: async () => ({ data: RUN_ROW, error: null }) })
      };
    });
    return {
      inserts,
      rpcCalls,
      db: {
        from: vi.fn((table: string) => (table === "ai_flows" ? flowsBuilder : runsBuilder)),
        rpc: vi.fn(async (fn: string, args: unknown) => {
          rpcCalls.push([fn, args]);
          if (opts.anchorThrows) return { data: null, error: { message: "drip lookup down" } };
          const summary = summarizeDripAnchor(opts.slotRows ?? []);
          return {
            data: [
              {
                anchor: summary.anchorMs === null ? null : new Date(summary.anchorMs).toISOString(),
                queued_count: summary.queuedCount
              }
            ],
            error: null
          };
        })
      }
    };
  }

  it("staggers a dripped flow's run after the latest drip marker, and records the slot", async () => {
    const lastIso = new Date(Date.now() + 10 * 60_000).toISOString();
    const { db, inserts, rpcCalls } = makeDripDb({
      drip: { intervalMinutes: 5 },
      slotRows: [{ context: { drip_slot_at: lastIso } }]
    });
    await enqueueAiFlowRun(input, db as never);
    const claimAt = Date.parse(inserts[0].earliest_claim_at as string);
    expect(claimAt).toBe(Date.parse(lastIso) + 5 * 60_000);
    expect((inserts[0].context as { drip_slot_at: string }).drip_slot_at).toBe(
      inserts[0].earliest_claim_at
    );
    expect(rpcCalls).toEqual([
      ["ai_flow_drip_anchor", { p_flow_id: "flow-1", p_business_id: "biz-1" }]
    ]);
  });

  it("a legacy unmarked step-0 claim is the anchor, and a follow-up hold is not", async () => {
    const legacy = new Date(Date.now() + 10 * 60_000).toISOString();
    const held = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
    const { db, inserts } = makeDripDb({
      drip: { intervalMinutes: 1 },
      slotRows: [
        { earliest_claim_at: legacy, context: { trigger: { from: "x" } } as never },
        {
          earliest_claim_at: held,
          context: { follow_up_hold_until: held }
        }
      ]
    });
    await enqueueAiFlowRun(input, db as never);
    expect(Date.parse(inserts[0].earliest_claim_at as string)).toBe(Date.parse(legacy) + 60_000);
    expect((inserts[0].context as { drip_slot_at: string }).drip_slot_at).toBe(
      inserts[0].earliest_claim_at
    );
  });

  it("a far legacy claim with no marker is capped, so the new run starts now", async () => {
    const before = Date.now();
    const far = new Date(before + 10 * 24 * 60 * 60_000).toISOString();
    const { db, inserts } = makeDripDb({
      drip: { intervalMinutes: 1 },
      slotRows: [{ earliest_claim_at: far, context: null }]
    });
    await enqueueAiFlowRun(input, db as never);
    const claim = Date.parse(inserts[0].earliest_claim_at as string);
    expect(claim).toBeGreaterThanOrEqual(before);
    expect(claim).toBeLessThan(before + 5_000);
  });

  it("the first dripped run starts now (no scheduled predecessor)", async () => {
    const before = Date.now();
    const { db, inserts } = makeDripDb({ drip: { intervalMinutes: 5 }, slotRows: [] });
    await enqueueAiFlowRun(input, db as never);
    const claimAt = Date.parse(inserts[0].earliest_claim_at as string);
    expect(claimAt).toBeGreaterThanOrEqual(before);
    expect(claimAt).toBeLessThanOrEqual(Date.now());
  });

  it("a predecessor already in the past never schedules backwards", async () => {
    const before = Date.now();
    const { db, inserts } = makeDripDb({
      drip: { intervalMinutes: 5 },
      slotRows: [{ context: { drip_slot_at: new Date(before - 60 * 60_000).toISOString() } }]
    });
    await enqueueAiFlowRun(input, db as never);
    expect(Date.parse(inserts[0].earliest_claim_at as string)).toBeGreaterThanOrEqual(before);
  });

  it("no drip configured → no stagger (and no earliest_claim_at)", async () => {
    const { db, inserts } = makeDripDb({ drip: null });
    await enqueueAiFlowRun(input, db as never);
    expect(inserts[0]).not.toHaveProperty("earliest_claim_at");
  });

  it("an explicit earliestClaimAt wins over drip (the caller computed its own spacing)", async () => {
    const at = "2026-07-11T09:00:00.000Z";
    const { db, inserts } = makeDripDb({ drip: { intervalMinutes: 5 } });
    await enqueueAiFlowRun({ ...input, earliestClaimAt: at }, db as never);
    expect(inserts[0].earliest_claim_at).toBe(at);
    expect((inserts[0].context as { drip_slot_at: string }).drip_slot_at).toBe(at);
  });

  it("a drip read failure enqueues immediately (pacing is best-effort)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, inserts } = makeDripDb({ flowReadThrows: true });
    await enqueueAiFlowRun(input, db as never);
    expect(inserts[0]).not.toHaveProperty("earliest_claim_at");
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("an anchor read failure also enqueues immediately, with no marker", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, inserts } = makeDripDb({ drip: { intervalMinutes: 1 }, anchorThrows: true });
    await enqueueAiFlowRun(input, db as never);
    expect(inserts[0]).not.toHaveProperty("earliest_claim_at");
    expect(inserts[0].context).toEqual({ trigger: input.trigger });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("a stale far-future marker is ignored and the run starts now", async () => {
    const before = Date.now();
    const far = new Date(before + 10 * 24 * 60 * 60_000).toISOString();
    const { db, inserts } = makeDripDb({
      drip: { intervalMinutes: 1 },
      slotRows: [{ context: { drip_slot_at: far } }]
    });
    await enqueueAiFlowRun(input, db as never);
    const claim = Date.parse(inserts[0].earliest_claim_at as string);
    expect(claim).toBeGreaterThanOrEqual(before);
    expect(claim).toBeLessThan(before + 5_000);
    expect(claim).toBeLessThan(Date.parse(far));
  });

  it("an enrollment outside the window lands at the next open, not after a held marker", async () => {
    // Tuesday 2026-06-09 18:00 Phoenix is after a 09:00-17:00 window.
    const evening = Date.UTC(2026, 5, 9, 18 + 7, 0, 0);
    const nextOpen = Date.UTC(2026, 5, 10, 9 + 7, 0, 0);
    const now = vi.spyOn(Date, "now").mockReturnValue(evening);
    const far = new Date(evening + 3 * 24 * 60 * 60_000).toISOString();
    const { db, inserts } = makeDripDb({
      drip: { intervalMinutes: 1 },
      timeWindow: { timezone: "America/Phoenix", start: "09:00", end: "17:00" },
      slotRows: [{ context: { drip_slot_at: far } }]
    });
    await enqueueAiFlowRun(input, db as never);
    expect(Date.parse(inserts[0].earliest_claim_at as string)).toBe(nextOpen);
    now.mockRestore();
  });
});

describe("enqueueAiFlowRun re-entry gate", () => {
  const input = {
    businessId: "biz-1",
    flowId: "flow-1",
    trigger: { channel: "contact_created", windowText: "x", url: null, from: "+16025550111" },
    dedupeKey: "ce:1"
  };

  /**
   * Per-table stub: ai_flows resolves the definition; on ai_flow_runs the
   * AWAITED builder (`.then`) resolves the re-entry prior-run lookup, the
   * `maybeSingle` terminal resolves the drip last-slot lookup, and `insert`
   * records the row.
   */
  function makeGateDb(opts: {
    definition?: Record<string, unknown> | null;
    flowReadThrows?: boolean;
    priorRuns?: unknown;
    priorRunsError?: { message: string } | null;
    dripLookupThrows?: boolean;
  }) {
    const inserts: Record<string, unknown>[] = [];
    const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
    const flowsBuilder: Record<string, unknown> = {};
    for (const m of ["select", "eq"]) flowsBuilder[m] = vi.fn(() => flowsBuilder);
    flowsBuilder.maybeSingle = vi.fn(async () => {
      if (opts.flowReadThrows) throw new Error("flows read down");
      return { data: { definition: opts.definition ?? null }, error: null };
    });
    const runsBuilder: Record<string, unknown> = {};
    for (const m of ["select", "eq", "or", "not", "order", "limit"]) {
      runsBuilder[m] = (...args: unknown[]) => {
        calls.push({ table: "ai_flow_runs", name: m, args });
        return runsBuilder;
      };
    }
    runsBuilder.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve({
        data: opts.priorRuns ?? [],
        error: opts.priorRunsError ?? null
      }).then(resolve);
    runsBuilder.maybeSingle = async () => ({ data: null, error: null });
    const priorThen = runsBuilder.then as (resolve: (v: unknown) => unknown) => Promise<unknown>;
    runsBuilder.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
      if (opts.dripLookupThrows) {
        return Promise.reject(new Error("drip lookup down")).then(resolve, reject);
      }
      return priorThen(resolve);
    };
    runsBuilder.range = () => runsBuilder;
    runsBuilder.insert = (row: Record<string, unknown>) => {
      inserts.push(row);
      return {
        select: () => ({ single: async () => ({ data: RUN_ROW, error: null }) })
      };
    };
    // The re-entry gate's contact identity expansion: no matching contacts,
    // so the caller's key passes through unchanged.
    const contactsBuilder: Record<string, unknown> = {};
    for (const m of ["select", "eq", "or", "limit"]) {
      contactsBuilder[m] = vi.fn(() => contactsBuilder);
    }
    contactsBuilder.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null }).then(resolve);
    return {
      inserts,
      calls,
      db: {
        from: (table: string) =>
          table === "ai_flows"
            ? flowsBuilder
            : table === "contacts"
              ? contactsBuilder
              : runsBuilder,
        rpc: async () => {
          if (opts.dripLookupThrows) return { data: null, error: { message: "drip lookup down" } };
          return { data: [{ anchor: null, queued_count: 0 }], error: null };
        }
      }
    };
  }

  const NO_REENTRY_DEF = {
    version: 1,
    trigger: { channel: "contact_created", conditions: [] },
    steps: [],
    options: { allowReentry: false }
  };

  it("blocks a contact who already has a (non-test) run: returns null, no insert", async () => {
    const { db, inserts } = makeGateDb({
      definition: NO_REENTRY_DEF,
      priorRuns: [{ id: "r0", context: { trigger: { from: "+16025550111" } } }]
    });
    expect(await enqueueAiFlowRun(input, db as never)).toBeNull();
    expect(inserts).toHaveLength(0);
  });

  it("prior TEST runs don't count, the contact still enrolls", async () => {
    const { db, inserts } = makeGateDb({
      definition: NO_REENTRY_DEF,
      priorRuns: [
        { id: "r0", context: { trigger: { from: "+16025550111", test_mode: true } } }
      ]
    });
    expect(await enqueueAiFlowRun(input, db as never)).toEqual(RUN_ROW);
    expect(inserts).toHaveLength(1);
  });

  it("a first enrollment passes", async () => {
    const { db, inserts } = makeGateDb({ definition: NO_REENTRY_DEF, priorRuns: [] });
    expect(await enqueueAiFlowRun(input, db as never)).toEqual(RUN_ROW);
    expect(inserts).toHaveLength(1);
  });

  it("a non-string trigger.from is treated as no lead identity (gate passes)", async () => {
    const { db, inserts, calls } = makeGateDb({
      definition: NO_REENTRY_DEF,
      priorRuns: [{ id: "r0", context: { trigger: { from: "+16025550111" } } }]
    });
    await enqueueAiFlowRun(
      { ...input, trigger: { ...input.trigger, from: 42 } },
      db as never
    );
    expect(inserts).toHaveLength(1);
    expect(calls.some((c) => c.name === "or")).toBe(false);
  });

  it("a test-mode enqueue bypasses the gate entirely (no prior-run lookup)", async () => {
    const { db, inserts, calls } = makeGateDb({
      definition: NO_REENTRY_DEF,
      priorRuns: [{ id: "r0", context: { trigger: { from: "+16025550111" } } }]
    });
    await enqueueAiFlowRun(
      { ...input, trigger: { ...input.trigger, test_mode: true } },
      db as never
    );
    expect(inserts).toHaveLength(1);
    expect(calls.some((c) => c.name === "or")).toBe(false);
  });

  it("fails OPEN when the definition read throws (gate off, run enqueued)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, inserts } = makeGateDb({
      flowReadThrows: true,
      priorRuns: [{ id: "r0", context: { trigger: { from: "+16025550111" } } }]
    });
    expect(await enqueueAiFlowRun(input, db as never)).toEqual(RUN_ROW);
    expect(inserts).toHaveLength(1);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("fails OPEN when the prior-run lookup errors", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, inserts } = makeGateDb({
      definition: NO_REENTRY_DEF,
      priorRunsError: { message: "runs down" }
    });
    expect(await enqueueAiFlowRun(input, db as never)).toEqual(RUN_ROW);
    expect(inserts).toHaveLength(1);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("a drip last-slot lookup failure still enqueues immediately (drip catch)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, inserts } = makeGateDb({
      definition: {
        version: 1,
        trigger: { channel: "contact_created", conditions: [] },
        steps: [],
        drip: { intervalMinutes: 5 }
      },
      dripLookupThrows: true
    });
    expect(await enqueueAiFlowRun(input, db as never)).toEqual(RUN_ROW);
    expect(inserts[0]).not.toHaveProperty("earliest_claim_at");
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("listAiFlowRuns", () => {
  it("applies flowId + status filters and clamps a large limit", async () => {
    const { db, builder } = makeDb({ array: [RUN_ROW] });
    const rows = await listAiFlowRuns(
      "biz-1",
      { flowId: "flow-1", status: "awaiting_approval", limit: 9999 },
       
      db as any
    );
    expect(rows).toEqual([RUN_ROW]);
    expect(builder.eq).toHaveBeenCalledWith("flow_id", "flow-1");
    expect(builder.eq).toHaveBeenCalledWith("status", "awaiting_approval");
    expect(builder.limit).toHaveBeenCalledWith(200);
  });
  it("uses defaults with no options", async () => {
    const { db, builder } = makeDb({ array: null });
     
    expect(await listAiFlowRuns("biz-1", undefined, db as any)).toEqual([]);
    expect(builder.limit).toHaveBeenCalledWith(50);
  });
  it("throws on error", async () => {
    const { db } = makeDb({ array: null, error: { message: "r" } });
     
    await expect(listAiFlowRuns("biz-1", {}, db as any)).rejects.toThrow("listAiFlowRuns: r");
  });
});

describe("getAiFlowRun", () => {
  it("returns a run", async () => {
    const { db } = makeDb({ maybe: RUN_ROW });
     
    expect(await getAiFlowRun("biz-1", "run-1", db as any)).toEqual(RUN_ROW);
  });
  it("returns null when missing", async () => {
    const { db } = makeDb({ maybe: null });
     
    expect(await getAiFlowRun("biz-1", "x", db as any)).toBeNull();
  });
  it("throws on error", async () => {
    const { db } = makeDb({ maybe: null, error: { message: "e" } });
     
    await expect(getAiFlowRun("biz-1", "x", db as any)).rejects.toThrow("getAiFlowRun: e");
  });
});

describe("listAiFlowRunSteps", () => {
  it("returns steps", async () => {
    const { db } = makeDb({ array: [STEP_ROW] });
     
    expect(await listAiFlowRunSteps("biz-1", "run-1", db as any)).toEqual([STEP_ROW]);
  });
  it("defaults to empty when null", async () => {
    const { db } = makeDb({ array: null });
     
    expect(await listAiFlowRunSteps("biz-1", "run-1", db as any)).toEqual([]);
  });
  it("throws on error", async () => {
    const { db } = makeDb({ array: null, error: { message: "s" } });
     
    await expect(listAiFlowRunSteps("biz-1", "run-1", db as any)).rejects.toThrow(
      "listAiFlowRunSteps: s"
    );
  });
});

describe("listAiFlowRunSteps screenshot signing", () => {
  const STEP_NULL = { ...STEP_ROW, id: "s0", step_index: 0, result: null };
  // A failed browse_action with both screenshots AND both paired page sources.
  const STEP_BOTH = {
    ...STEP_ROW,
    id: "s1",
    step_index: 1,
    step_type: "browse_action",
    status: "failed",
    result: {
      screenshot_path: "biz-1/run-1/s1.jpg",
      screenshot_before_path: "biz-1/run-1/s1-before.jpg",
      source_path: "biz-1/run-1/s1.html",
      source_before_path: "biz-1/run-1/s1-before.html"
    },
    error: "browse_action: action_failed"
  };
  const STEP_MAIN_ONLY = {
    ...STEP_ROW,
    id: "s2",
    step_index: 2,
    step_type: "browse_action",
    result: { screenshot_path: "biz-1/run-1/s2.jpg" }
  };

  it("signs and attaches screenshot + source URLs (before + failure), leaving path-less steps untouched", async () => {
    const { db, createSignedUrls } = makeDb({
      array: [STEP_NULL, STEP_BOTH, STEP_MAIN_ONLY],
      signed: [
        { path: "biz-1/run-1/s1.jpg", signedUrl: "https://signed/s1" },
        { path: "biz-1/run-1/s1-before.jpg", signedUrl: "https://signed/s1-before" },
        { path: "biz-1/run-1/s1.html", signedUrl: "https://signed/s1-src" },
        { path: "biz-1/run-1/s1-before.html", signedUrl: "https://signed/s1-before-src" },
        { path: "biz-1/run-1/s2.jpg", signedUrl: "https://signed/s2" }
      ]
    });

    const out = await listAiFlowRunSteps("biz-1", "run-1", db as any);
    expect(createSignedUrls).toHaveBeenCalledWith(
      [
        "biz-1/run-1/s1.jpg",
        "biz-1/run-1/s1-before.jpg",
        "biz-1/run-1/s1.html",
        "biz-1/run-1/s1-before.html",
        "biz-1/run-1/s2.jpg"
      ],
      600
    );
    expect(out[0].screenshot_url).toBeUndefined();
    expect(out[0].source_url).toBeUndefined();
    expect(out[1].screenshot_url).toBe("https://signed/s1");
    expect(out[1].screenshot_before_url).toBe("https://signed/s1-before");
    expect(out[1].source_url).toBe("https://signed/s1-src");
    expect(out[1].source_before_url).toBe("https://signed/s1-before-src");
    // A step with only a main screenshot keeps the source/before URLs undefined.
    expect(out[2].screenshot_url).toBe("https://signed/s2");
    expect(out[2].screenshot_before_url).toBeUndefined();
    expect(out[2].source_url).toBeUndefined();
    expect(out[2].source_before_url).toBeUndefined();
  });

  it("hides debug max paths from a tenant and signs them for a platform admin", async () => {
    const maxPath = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3/4a3b03f4-1111-4111-8111-111111111111/step-1/attempt-2/action-0-before.jpg";
    const manifest = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3/4a3b03f4-1111-4111-8111-111111111111/step-1/attempt-2/manifest.json";
    const step = {
      ...STEP_ROW,
      result: {
        screenshot_path: maxPath,
        debug_max: {
          manifest_path: manifest,
          actions: [
            { action: "click_text", beforePath: maxPath, afterPath: "" },
            { action: "click_text", afterSourcePath: `${maxPath}.missing` }
          ]
        }
      }
    };
    const hidden = makeDb({
      array: [step],
      signed: [{ path: maxPath, signedUrl: "https://signed/max" }]
    });
    const tenant = await listAiFlowRunSteps("biz-1", "run-1", hidden.db as never);
    expect(tenant[0].result).not.toHaveProperty("debug_max");
    expect(tenant[0].screenshot_url).toBeUndefined();
    expect(hidden.createSignedUrls).not.toHaveBeenCalled();

    const shown = makeDb({
      array: [step],
      signed: [
        { path: maxPath, signedUrl: "https://signed/max" },
        { path: manifest, signedUrl: "https://signed/manifest" }
      ]
    });
    process.env.ADMIN_EMAIL = "platform-admin@example.com";
    const mfa = vi.spyOn(adminAal, "hasAdminMfa");
    const admin = await listAiFlowRunSteps("biz-1", "run-1", shown.db as never, {
      viewerEmail: "platform-admin@example.com",
      viewerAal: "aal2"
    });
    const refused = await listAiFlowRunSteps("biz-1", "run-1", shown.db as never, {
      viewerEmail: "owner@example.com",
      viewerAal: "aal2"
    });
    expect(refused[0].result).not.toHaveProperty("debug_max");
    expect(admin[0].result).toHaveProperty("debug_max");
    expect(admin[0].debug_max_urls?.[maxPath]).toBe("https://signed/max");
    expect(admin[0].debug_max_urls?.[manifest]).toBe("https://signed/manifest");
    expect(admin[0].screenshot_url).toBe("https://signed/max");
    expect(mfa).toHaveBeenCalledWith("platform-admin@example.com", "aal2");
    expect(mfa).toHaveBeenCalledWith("owner@example.com", "aal2");
    mfa.mockRestore();
  });

  it("reads debug max from the hidden column and still hides it from a tenant", async () => {
    const manifest =
      "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3/4a3b03f4-1111-4111-8111-111111111111/step-1/attempt-2/manifest.json";
    const hidden = {
      ...STEP_ROW,
      result: null,
      debug_capture: { manifest_path: manifest, actions: [{ action: "click_text" }] }
    };
    const merged = {
      ...STEP_ROW,
      result: { ok: true }, // pragma: allowlist secret
      debug_capture: { manifest_path: manifest }
    };
    const skipped = { ...STEP_ROW, result: { ok: true }, debug_capture: [] }; // pragma: allowlist secret
    const junk = { ...STEP_ROW, result: { ok: true }, debug_capture: 1 }; // pragma: allowlist secret
    const listed = { ...STEP_ROW, result: [], debug_capture: { manifest_path: manifest } };
    process.env.ADMIN_EMAIL = "platform-admin@example.com";
    const { db } = makeDb({
      array: [hidden, merged, skipped, junk, listed],
      signed: [{ path: manifest, signedUrl: "https://signed/manifest" }]
    });
    const tenant = await listAiFlowRunSteps("biz-1", "run-1", db as never);
    expect(tenant[0].result).not.toHaveProperty("debug_max");
    expect(tenant[0]).not.toHaveProperty("debug_capture");
    expect(tenant[1].result).toEqual({ ok: true }); // pragma: allowlist secret
    expect(tenant[2].result).toEqual({ ok: true }); // pragma: allowlist secret
    expect(tenant[3].result).toEqual({ ok: true }); // pragma: allowlist secret
    expect(tenant[4].result).not.toHaveProperty("debug_max");
    const admin = await listAiFlowRunSteps("biz-1", "run-1", db as never, {
      viewerEmail: "platform-admin@example.com",
      viewerAal: "aal2"
    });
    expect(admin[0].result).toMatchObject({ debug_max: { manifest_path: manifest } });
    expect(admin[0]).not.toHaveProperty("debug_capture");
    expect(admin[0].debug_max_urls?.[manifest]).toBe("https://signed/manifest");
    expect(admin[1].result).toMatchObject({ ok: true, debug_max: { manifest_path: manifest } }); // pragma: allowlist secret
    expect(admin[4].result).toEqual({ debug_max: { manifest_path: manifest } });
  });

  it("skips entries missing a path or signedUrl; signs only the before shot when the main fails", async () => {
    const { db } = makeDb({
      array: [STEP_BOTH],
      // Main entry has no signedUrl and an orphan entry has no path (both
      // skipped); only the before shot signs → step keeps just the before URL.
      signed: [
        { path: "biz-1/run-1/s1.jpg", signedUrl: null },
        { path: null, signedUrl: "https://orphan" },
        { path: "biz-1/run-1/s1-before.jpg", signedUrl: "https://signed/before-only" }
      ]
    });

    const out = await listAiFlowRunSteps("biz-1", "run-1", db as any);
    expect(out[0].screenshot_url).toBeUndefined();
    expect(out[0].screenshot_before_url).toBe("https://signed/before-only");
    // Sources weren't in the signed payload → their URLs stay undefined.
    expect(out[0].source_url).toBeUndefined();
    expect(out[0].source_before_url).toBeUndefined();
  });

  it("leaves URLs off when the signing call errors", async () => {
    const { db } = makeDb({ array: [STEP_BOTH], signedError: { message: "denied" } });

    const out = await listAiFlowRunSteps("biz-1", "run-1", db as any);
    expect(out[0].screenshot_url).toBeUndefined();
    expect(out[0].source_url).toBeUndefined();
  });

  it("tolerates a null signing payload", async () => {
    const { db } = makeDb({ array: [STEP_MAIN_ONLY] });

    const out = await listAiFlowRunSteps("biz-1", "run-1", db as any);
    expect(out[0].screenshot_url).toBeUndefined();
  });

  it("does not sign a capture the bucket listing no longer has", async () => {
    const list = vi.fn(async () => ({
      data: [
        { name: "s2.jpg", id: "file-s2", updated_at: "2026-10-01T00:00:00.000Z" },
        { name: "nested", id: null, updated_at: null }
      ],
      error: null
    }));
    const { db, createSignedUrls } = makeDb({
      array: [STEP_BOTH, STEP_MAIN_ONLY],
      list,
      signed: [{ path: "biz-1/run-1/s2.jpg", signedUrl: "https://signed/s2" }]
    });

    const out = await listAiFlowRunSteps("biz-1", "run-1", db as any);
    expect(list).toHaveBeenCalledWith("biz-1/run-1", {
      limit: 100,
      offset: 0,
      sortBy: { column: "name", order: "asc" }
    });
    expect(createSignedUrls).toHaveBeenCalledWith(["biz-1/run-1/s2.jpg"], 600);
    expect(out[0].screenshot_url).toBeUndefined();
    expect(out[0].screenshot_before_url).toBeUndefined();
    expect(out[0].source_url).toBeUndefined();
    expect(out[1].screenshot_url).toBe("https://signed/s2");
  });

  it("does not sign when the listing has none of the stored paths", async () => {
    const list = vi.fn(async () => ({ data: [], error: null }));
    const { db, createSignedUrls } = makeDb({ array: [STEP_MAIN_ONLY], list });

    const out = await listAiFlowRunSteps("biz-1", "run-1", db as any);
    expect(createSignedUrls).not.toHaveBeenCalled();
    expect(out[0].screenshot_url).toBeUndefined();
  });

  it("signs a path with no folder, and signs nothing when every object is gone", async () => {
    const orphan = {
      ...STEP_MAIN_ONLY,
      result: { screenshot_path: "orphan.jpg" }
    };
    const list = vi.fn(async () => ({ data: [], error: null }));
    const { db, createSignedUrls } = makeDb({
      array: [STEP_MAIN_ONLY, orphan],
      list,
      signed: [{ path: "orphan.jpg", signedUrl: "https://signed/orphan" }]
    });

    const out = await listAiFlowRunSteps("biz-1", "run-1", db as any);
    expect(createSignedUrls).toHaveBeenCalledWith(["orphan.jpg"], 600);
    expect(out[0].screenshot_url).toBeUndefined();
    expect(out[1].screenshot_url).toBe("https://signed/orphan");
  });

  it("signs every path when one prefix cannot be listed", async () => {
    const other = {
      ...STEP_MAIN_ONLY,
      id: "s3",
      result: { screenshot_path: "biz-1/run-2/s3.jpg" }
    };
    const list = vi.fn(async (prefix: string) => {
      if (prefix === "biz-1/run-2") return { data: null, error: { message: "list failed" } };
      return {
        data: [{ name: "s2.jpg", id: "file-s2", updated_at: "2026-10-01T00:00:00.000Z" }],
        error: null
      };
    });
    const { db, createSignedUrls } = makeDb({
      array: [STEP_MAIN_ONLY, other],
      list,
      signed: [
        { path: "biz-1/run-1/s2.jpg", signedUrl: "https://signed/s2" },
        { path: "biz-1/run-2/s3.jpg", signedUrl: "https://signed/s3" }
      ]
    });

    const out = await listAiFlowRunSteps("biz-1", "run-1", db as any);
    expect(createSignedUrls).toHaveBeenCalledWith(
      ["biz-1/run-1/s2.jpg", "biz-1/run-2/s3.jpg"],
      600
    );
    expect(out[0].screenshot_url).toBe("https://signed/s2");
    expect(out[1].screenshot_url).toBe("https://signed/s3");
  });

  it("skips signing entirely when no step has a stored path", async () => {
    const { db, createSignedUrls } = makeDb({ array: [STEP_NULL, STEP_ROW] });

    const out = await listAiFlowRunSteps("biz-1", "run-1", db as any);
    expect(createSignedUrls).not.toHaveBeenCalled();
    expect(out).toEqual([STEP_NULL, STEP_ROW]);
  });
});

describe("decideAiFlowApproval", () => {
  it("approves: flips to queued and records the decision", async () => {
    const { db, builder } = makeDb({ maybe: RUN_ROW, single: { ...RUN_ROW, status: "queued" } });
    const out = await decideAiFlowApproval(
      { businessId: "biz-1", runId: "run-1", decision: "approve", decidedBy: "user-1", note: "ok" },
       
      db as any
    );
    expect(out.status).toBe("queued");
    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "queued" })
    );
  });
  it("skips: re-queues the run with the skip decision recorded (worker skips the gated step)", async () => {
    const { db, builder } = makeDb({ maybe: RUN_ROW, single: { ...RUN_ROW, status: "queued" } });
    const out = await decideAiFlowApproval(
      { businessId: "biz-1", runId: "run-1", decision: "skip", decidedBy: "user-1" },
       
      db as any
    );
    expect(out.status).toBe("queued");
    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "queued",
        context: expect.objectContaining({
          approval: expect.objectContaining({ decision: "skip" })
        })
      })
    );
  });
  it("bypass_quiet_hours: re-queues the run with the bypass decision recorded", async () => {
    const { db, builder } = makeDb({ maybe: RUN_ROW, single: { ...RUN_ROW, status: "queued" } });
    const out = await decideAiFlowApproval(
      { businessId: "biz-1", runId: "run-1", decision: "bypass_quiet_hours", decidedBy: "user-1" },
       
      db as any
    );
    expect(out.status).toBe("queued");
    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "queued",
        context: expect.objectContaining({
          approval: expect.objectContaining({ decision: "bypass_quiet_hours" })
        })
      })
    );
  });
  it("denies: flips to canceled with null decidedBy/note defaults", async () => {
    const { db, builder } = makeDb({ maybe: RUN_ROW, single: { ...RUN_ROW, status: "canceled" } });
    const out = await decideAiFlowApproval(
      { businessId: "biz-1", runId: "run-1", decision: "deny" },
       
      db as any
    );
    expect(out.status).toBe("canceled");
    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "canceled" })
    );
  });
  it("throws when the run is missing", async () => {
    const { db } = makeDb({ maybe: null });
    await expect(
       
      decideAiFlowApproval({ businessId: "biz-1", runId: "x", decision: "approve" }, db as any)
    ).rejects.toThrow("run not found");
  });
  it("throws when the run is not awaiting approval", async () => {
    const { db } = makeDb({ maybe: { ...RUN_ROW, status: "done" } });
    await expect(
       
      decideAiFlowApproval({ businessId: "biz-1", runId: "run-1", decision: "approve" }, db as any)
    ).rejects.toThrow("not awaiting approval");
  });
  it("throws on update error", async () => {
    const { db } = makeDb({ maybe: RUN_ROW, single: null, singleError: { message: "u" } });
    await expect(
       
      decideAiFlowApproval({ businessId: "biz-1", runId: "run-1", decision: "approve" }, db as any)
    ).rejects.toThrow("decideAiFlowApproval: u");
  });
});

describe("cancelAiFlowRun", () => {
  it("stops every waiting state, recording who and from which state", async () => {
    for (const status of CANCELABLE_RUN_STATUSES) {
      const { db, builder } = makeDb({
        maybe: { ...RUN_ROW, status },
        single: { ...RUN_ROW, status: "canceled" }
      });
      const out = await cancelAiFlowRun(
        { businessId: "biz-1", runId: "run-1", canceledBy: "user-1" },
         
        db as any
      );
      expect(out.status).toBe("canceled");
      expect(builder.update).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "canceled",
          claimed_at: null,
          context: expect.objectContaining({
            canceled: expect.objectContaining({ by: "user-1", from_status: status })
          })
        })
      );
      // The write is status-guarded so racing the worker's claim loses cleanly.
      expect(builder.in).toHaveBeenCalledWith("status", [...CANCELABLE_RUN_STATUSES]);
    }
  });
  it("defaults canceledBy to null", async () => {
    const { db, builder } = makeDb({
      maybe: RUN_ROW,
      single: { ...RUN_ROW, status: "canceled" }
    });
     
    await cancelAiFlowRun({ businessId: "biz-1", runId: "run-1" }, db as any);
    expect(builder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ canceled: expect.objectContaining({ by: null }) })
      })
    );
  });
  it("throws when the run is missing", async () => {
    const { db } = makeDb({ maybe: null });
    await expect(
       
      cancelAiFlowRun({ businessId: "biz-1", runId: "x" }, db as any)
    ).rejects.toThrow("run not found");
  });
  it("refuses terminal states", async () => {
    for (const status of ["done", "failed", "canceled"]) {
      const { db } = makeDb({ maybe: { ...RUN_ROW, status } });
      await expect(
         
        cancelAiFlowRun({ businessId: "biz-1", runId: "run-1" }, db as any)
      ).rejects.toThrow(`run is ${status} and cannot be stopped`);
    }
  });
  it("maps a lost race (guarded update matched nothing) to the stoppable error", async () => {
    // Pre-read said awaiting, but the worker claimed the run before the write:
    // PostgREST reports zero rows as PGRST116 on .single().
    const { db } = makeDb({
      maybe: RUN_ROW,
      single: null,
      singleError: { message: "0 rows", code: "PGRST116" } as never
    });
    await expect(
       
      cancelAiFlowRun({ businessId: "biz-1", runId: "run-1" }, db as any)
    ).rejects.toThrow("no longer waiting and cannot be stopped");
  });
  it("throws on update error", async () => {
    const { db } = makeDb({ maybe: RUN_ROW, single: null, singleError: { message: "u" } });
    await expect(
       
      cancelAiFlowRun({ businessId: "biz-1", runId: "run-1" }, db as any)
    ).rejects.toThrow("cancelAiFlowRun: u");
  });
});

describe("highestActiveRunStep", () => {
  it("returns the furthest in-flight index, filtered to non-terminal runs", async () => {
    const { db, builder } = makeDb({ array: [{ current_step: 7 }] });
     
    expect(await highestActiveRunStep("biz-1", "flow-1", db as any)).toBe(7);
    // Reuses CANCELABLE_RUN_STATUSES: "what can be stopped" and "what is
    // still in flight" are the same question, and two lists would drift.
    expect(builder.in).toHaveBeenCalledWith("status", CANCELABLE_RUN_STATUSES);
    expect(builder.order).toHaveBeenCalledWith("current_step", { ascending: false });
    expect(builder.limit).toHaveBeenCalledWith(1);
  });

  it("returns null when nothing is parked, so an edit is judged as unblocked", async () => {
    const { db } = makeDb({ array: [] });
     
    expect(await highestActiveRunStep("biz-1", "flow-1", db as any)).toBeNull();
  });

  it("treats a null result as nothing parked", async () => {
    const { db } = makeDb({ array: null });
     
    expect(await highestActiveRunStep("biz-1", "flow-1", db as any)).toBeNull();
  });

  it("throws on a read error rather than reporting 'nothing in flight'", async () => {
    // Failing open here would let a structural edit through by claiming no
    // runs exist, which is the exact case the check is for.
    const { db } = makeDb({ array: null, error: { message: "boom" } });
    await expect(
       
      highestActiveRunStep("biz-1", "flow-1", db as any)
    ).rejects.toThrow("highestActiveRunStep: boom");
  });
});

describe("drip queue release and re-pace", () => {
  type MemRow = {
    id: string;
    flow_id: string;
    business_id: string;
    status: string;
    current_step: number;
    earliest_claim_at: string | null;
    context: Record<string, unknown> | null;
    created_at: string;
  };

  function memoryDb(opts: {
    definition: Record<string, unknown>;
    rows: MemRow[];
    fail?: "list" | "update" | "null-page" | "null-write";
    /** The worker claims the row between the select and the cancel write. */
    advanceBeforeMatch?: boolean;
    missUpdateIds?: string[];
  }) {
    let inserted = 0;
    const flowRow = {
      id: "flow-1",
      business_id: "biz-1",
      name: "Drip",
      enabled: true,
      definition: opts.definition,
      deleted_at: null,
      created_by: null,
      created_at: "2026-06-01T00:00:00.000Z",
      updated_at: "2026-06-01T00:00:00.000Z"
    };
    const from = (table: string) => {
      const filters: Array<{ kind: "eq" | "in" | "notnull"; col: string; val: unknown }> = [];
      let limit: number | undefined;
      let range: [number, number] | undefined;
      let write: Record<string, unknown> | undefined;
      const builder: Record<string, unknown> = {
        select: () => builder,
        order: () => builder,
        limit: (n: number) => {
          limit = n;
          return builder;
        },
        range: (start: number, end: number) => {
          range = [start, end];
          return builder;
        },
        eq: (col: string, val: unknown) => {
          filters.push({ kind: "eq", col, val });
          return builder;
        },
        is: () => builder,
        in: (col: string, val: unknown) => {
          filters.push({ kind: "in", col, val });
          return builder;
        },
        not: (col: string) => {
          filters.push({ kind: "notnull", col, val: null });
          return builder;
        },
        update: (patch: Record<string, unknown>) => {
          write = patch;
          return builder;
        },
        insert: (row: Record<string, unknown>) => {
          inserted += 1;
          const stored: MemRow = {
            id: `ins-${inserted}`,
            flow_id: String(row.flow_id),
            business_id: String(row.business_id),
            status: String(row.status ?? "queued"),
            current_step: Number(row.current_step ?? 0),
            earliest_claim_at: (row.earliest_claim_at as string) ?? null,
            context: (row.context as Record<string, unknown>) ?? {},
            created_at: new Date().toISOString()
          };
          opts.rows.push(stored);
          return {
            select: () => ({
              single: async () => ({ data: { ...RUN_ROW, ...stored }, error: null })
            })
          };
        },
        single: async () => ({ data: flowRow, error: null }),
        maybeSingle: async () => {
          if (table === "businesses") {
            return { data: { data_residency_mode: "supabase" }, error: null };
          }
          if (table === "ai_flows") return { data: flowRow, error: null };
          return { data: null, error: null };
        },
        then: (resolve: (v: unknown) => unknown) => {
          if (opts.fail === "list" && !write) {
            return Promise.resolve({ data: null, error: { message: "list down" } }).then(resolve);
          }
          if (opts.fail === "update" && write) {
            return Promise.resolve({ data: null, error: { message: "update down" } }).then(resolve);
          }
          if (opts.fail === "null-page" && !write) {
            return Promise.resolve({ data: null, error: null }).then(resolve);
          }
          if (opts.fail === "null-write" && write) {
            return Promise.resolve({ data: null, error: null }).then(resolve);
          }
          if (write && opts.advanceBeforeMatch) {
            for (const row of opts.rows) {
              if (row.status === "queued" && row.current_step === 0) {
                row.status = "running";
                row.current_step = 2;
              }
            }
          }
          const match = (row: MemRow) =>
            filters.every((f) => {
              if (f.kind === "eq") return (row as unknown as Record<string, unknown>)[f.col] === f.val;
              if (f.kind === "in") return (f.val as string[]).includes(row.status);
              const slot = row.context?.drip_slot_at;
              return slot !== undefined && slot !== null;
            });
          if (write) {
            const hit = opts.rows.filter(
              (row) => match(row) && !(opts.missUpdateIds ?? []).includes(row.id)
            );
            for (const row of hit) Object.assign(row, write);
            return Promise.resolve({ data: hit.map((row) => ({ id: row.id })), error: null }).then(
              resolve
            );
          }
          let data = opts.rows.filter(match);
          if (range) data = data.slice(range[0], range[1] + 1);
          else if (limit) data = data.slice(0, limit);
          return Promise.resolve({ data, error: null }).then(resolve);
        }
      };
      return builder;
    };
    return {
      from,
      rpc: async () => {
        const summary = summarizeDripAnchor(
          opts.rows.filter(
            (row) =>
              row.status === "queued" &&
              row.current_step === 0 &&
              row.flow_id === "flow-1" &&
              row.business_id === "biz-1"
          )
        );
        return {
          data: [
            {
              anchor: summary.anchorMs === null ? null : new Date(summary.anchorMs).toISOString(),
              queued_count: summary.queuedCount
            }
          ],
          error: null
        };
      }
    };
  }

  const DRIP_DEF = {
    version: 1,
    trigger: { channel: "webhook", conditions: [] },
    steps: [{ id: "s1", type: "notify_owner", message: "hi" }],
    drip: { intervalMinutes: 1 }
  };

  function row(over: Partial<MemRow> & Pick<MemRow, "id">): MemRow {
    return {
      flow_id: "flow-1",
      business_id: "biz-1",
      status: "queued",
      current_step: 0,
      earliest_claim_at: "2026-11-02T18:00:00.000Z",
      context: { drip_slot_at: "2026-11-02T18:00:00.000Z" },
      created_at: "2026-10-28T12:00:00.000Z",
      ...over
    };
  }

  it("disabling cancels queued step-0 runs and a later enrollment starts now", async () => {
    const rows = [
      row({ id: "step0", created_at: "2026-10-28T12:00:00.000Z" }),
      row({
        id: "held-step2",
        current_step: 2,
        earliest_claim_at: "2026-10-31T18:03:00.000Z",
        context: { trigger: { tag: "Engaged" } },
        created_at: "2026-10-27T12:00:00.000Z"
      }),
      row({ id: "other-flow", flow_id: "flow-2" })
    ];
    const db = memoryDb({ definition: DRIP_DEF, rows });
    await updateAiFlow(
      { businessId: "biz-1", id: "flow-1", enabled: false, runCanceledBy: "user-1" },
      db as never
    );
    expect(rows.find((r) => r.id === "step0")!.status).toBe("canceled");
    expect(rows.find((r) => r.id === "step0")!.context).toEqual(
      expect.objectContaining({
        canceled: expect.objectContaining({ by: "user-1", from_status: "queued", reason: "flow_disabled" })
      })
    );
    expect(rows.find((r) => r.id === "held-step2")!.status).toBe("queued");
    expect(rows.find((r) => r.id === "other-flow")!.status).toBe("queued");

    await updateAiFlow({ businessId: "biz-1", id: "flow-1", enabled: true }, db as never);
    const before = Date.now();
    await enqueueAiFlowRun(
      {
        businessId: "biz-1",
        flowId: "flow-1",
        trigger: { channel: "webhook", windowText: "lead", url: null, from: "meta" }
      },
      db as never
    );
    const enrolled = rows.find((r) => r.id.startsWith("ins-"));
    expect(enrolled).toBeTruthy();
    const claim = Date.parse(enrolled!.earliest_claim_at!);
    expect(claim).toBeGreaterThanOrEqual(before);
    expect(claim).toBeLessThan(before + 5_000);
    expect(rows.find((r) => r.id === "held-step2")!.earliest_claim_at).toBe(
      "2026-10-31T18:03:00.000Z"
    );
  });

  it("re-pace keeps created_at order and spacing and skips holds, later steps, and other flows", async () => {
    const rows = [
      row({ id: "c", created_at: "2026-10-28T12:00:03.000Z" }),
      row({ id: "a", created_at: "2026-10-28T12:00:01.000Z" }),
      row({ id: "b", created_at: "2026-10-28T12:00:01.000Z" }),
      row({
        id: "held",
        created_at: "2026-10-28T12:00:00.000Z",
        earliest_claim_at: "2026-11-05T00:00:00.000Z",
        context: { follow_up_hold_until: "2026-11-05T00:00:00.000Z", drip_slot_at: "2026-10-28T12:00:00.000Z" }
      }),
      row({
        id: "deferred",
        created_at: "2026-10-28T11:00:00.000Z",
        earliest_claim_at: "2026-11-02T20:00:00.000Z",
        context: { drip_slot_at: "2026-11-02T18:00:00.000Z" }
      }),
      row({
        id: "legacy",
        created_at: "2026-10-28T10:00:00.000Z",
        earliest_claim_at: "2026-11-02T18:00:00.000Z",
        context: null
      }),
      row({
        id: "unmarked",
        created_at: "2026-10-28T10:30:00.000Z",
        earliest_claim_at: "2026-11-02T18:10:00.000Z",
        context: { trigger: { from: "+16025550100" } }
      }),
      row({ id: "step2", current_step: 2, context: { drip_slot_at: "2026-11-02T18:00:00.000Z" } }),
      row({ id: "elsewhere", flow_id: "flow-9" })
    ];
    // Same created_at on a and b: id order is the tie break (a before b).
    const before = Date.now();
    const db = memoryDb({ definition: DRIP_DEF, rows, missUpdateIds: ["legacy"] });
    const result = await repaceFlowDrip({ businessId: "biz-1", flowId: "flow-1" }, db as never);
    // legacy's update matches nothing, so it is not counted, but it was eligible.
    // deferred has no follow-up hold, so it is rewritten with the others.
    expect(result.updated).toBe(5);
    expect(result.skipped).toBe(1);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    const a = Date.parse(byId.a.earliest_claim_at!);
    const b = Date.parse(byId.b.earliest_claim_at!);
    const c = Date.parse(byId.c.earliest_claim_at!);
    expect(a).toBeGreaterThanOrEqual(before);
    expect(b - a).toBe(60_000);
    expect(c - b).toBe(60_000);
    expect(byId.a.context).toEqual(expect.objectContaining({ drip_slot_at: byId.a.earliest_claim_at }));
    expect(byId.held.earliest_claim_at).toBe("2026-11-05T00:00:00.000Z");
    expect(byId.deferred.context).toEqual(
      expect.objectContaining({ drip_slot_at: byId.deferred.earliest_claim_at })
    );
    expect(byId.unmarked.context).toEqual({
      trigger: { from: "+16025550100" },
      drip_slot_at: byId.unmarked.earliest_claim_at
    });
    expect(byId.legacy.earliest_claim_at).toBe("2026-11-02T18:00:00.000Z");
    expect(byId.legacy.context).toBeNull();
    expect(byId.step2.earliest_claim_at).toBe("2026-11-02T18:00:00.000Z");
    expect(byId.elsewhere.earliest_claim_at).toBe("2026-11-02T18:00:00.000Z");
  });

  it("bulk cancel stops queued step-0 runs, and includeInFlight also stops later steps", async () => {
    const rows = [
      row({ id: "s0" }),
      row({ id: "s2", current_step: 2 }),
      row({ id: "bare", context: null, earliest_claim_at: null }),
      row({ id: "running", status: "running" }),
      row({ id: "other", flow_id: "flow-2" })
    ];
    const db = memoryDb({ definition: DRIP_DEF, rows });
    const n = await cancelQueuedFlowRuns(
      {
        businessId: "biz-1",
        flowId: "flow-1",
        canceledBy: "user-1",
        reason: "cancel_queued"
      },
      db as never
    );
    expect(n).toBe(2);
    expect(rows.find((r) => r.id === "s0")!.status).toBe("canceled");
    expect(rows.find((r) => r.id === "s2")!.status).toBe("queued");
    const rest = await cancelQueuedFlowRuns(
      {
        businessId: "biz-1",
        flowId: "flow-1",
        canceledBy: "user-1",
        reason: "cancel_queued",
        includeInFlight: true
      },
      db as never
    );
    expect(rest).toBe(1);
    expect(rows.find((r) => r.id === "s2")!.status).toBe("canceled");
    expect(rows.find((r) => r.id === "s2")!.context).toEqual(
      expect.objectContaining({
        canceled: expect.objectContaining({ reason: "cancel_queued", from_status: "queued" })
      })
    );
    expect(rows.find((r) => r.id === "running")!.status).toBe("running");
    expect(rows.find((r) => r.id === "other")!.status).toBe("queued");
  });

  it("does not cancel a step-0 run the worker claims before the write", async () => {
    const rows = [row({ id: "racing", current_step: 0, status: "queued" })];
    const db = memoryDb({ definition: DRIP_DEF, rows, advanceBeforeMatch: true });
    const n = await cancelQueuedFlowRuns(
      { businessId: "biz-1", flowId: "flow-1", reason: "flow_disabled" },
      db as never
    );
    expect(n).toBe(0);
    expect(rows[0].status).toBe("running");
    expect(rows[0].current_step).toBe(2);
  });

  it("pages a full queued set, and surfaces list and update failures", async () => {
    // Same page size as DRIP_QUEUE_PAGE in src/lib/ai-flows/db.ts. One full
    // page is what makes the next query run.
    const page = 200;
    const rows = Array.from({ length: page }, (_, i) =>
      row({ id: `p${i}`, created_at: `2026-10-28T12:${String(i % 60).padStart(2, "0")}:00.000Z` })
    );
    const db = memoryDb({ definition: DRIP_DEF, rows });
    expect(
      await cancelQueuedFlowRuns(
        { businessId: "biz-1", flowId: "flow-1", reason: "cancel_queued", includeInFlight: false },
        db as never
      )
    ).toBe(page);
    expect(rows.every((r) => r.status === "canceled")).toBe(true);

    const pacedRows = Array.from({ length: page + 1 }, (_, i) =>
      row({
        id: `r${i}`,
        created_at: `2026-10-28T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`
      })
    );
    const pacedDb = memoryDb({ definition: DRIP_DEF, rows: pacedRows });
    const paced = await repaceFlowDrip({ businessId: "biz-1", flowId: "flow-1" }, pacedDb as never);
    expect(paced.updated).toBe(page + 1);
    expect(
      Date.parse(pacedRows[1].earliest_claim_at!) - Date.parse(pacedRows[0].earliest_claim_at!)
    ).toBe(60_000);

    const stuck = [row({ id: "stuck" })];
    const miss = memoryDb({ definition: DRIP_DEF, rows: stuck, missUpdateIds: ["stuck"] });
    expect(
      await cancelQueuedFlowRuns(
        { businessId: "biz-1", flowId: "flow-1", reason: "cancel_queued", includeInFlight: true },
        miss as never
      )
    ).toBe(0);
    expect(stuck[0].status).toBe("queued");

    const cancelUpdate = memoryDb({
      definition: DRIP_DEF,
      rows: [row({ id: "y" })],
      fail: "update"
    });
    await expect(
      cancelQueuedFlowRuns(
        { businessId: "biz-1", flowId: "flow-1", reason: "cancel_queued", includeInFlight: true },
        cancelUpdate as never
      )
    ).rejects.toThrow("cancelQueuedFlowRuns: update down");

    const listFail = memoryDb({ definition: DRIP_DEF, rows: [row({ id: "x" })], fail: "list" });
    await expect(
      cancelQueuedFlowRuns(
        { businessId: "biz-1", flowId: "flow-1", reason: "cancel_queued", includeInFlight: true },
        listFail as never
      )
    ).rejects.toThrow("cancelQueuedFlowRuns: list down");

    const updateFail = memoryDb({
      definition: DRIP_DEF,
      rows: [row({ id: "x" })],
      fail: "update"
    });
    await expect(
      repaceFlowDrip({ businessId: "biz-1", flowId: "flow-1" }, updateFail as never)
    ).rejects.toThrow("repaceFlowDrip: update down");
  });

  it("refuses to re-pace a missing flow or a flow with no drip", async () => {
    const missing = {
      from: () => ({
        select: () => missing.from(),
        eq: () => missing.from(),
        is: () => missing.from(),
        maybeSingle: async () => ({ data: null, error: null })
      })
    };
    await expect(
      repaceFlowDrip({ businessId: "biz-1", flowId: "flow-1" }, missing as never)
    ).rejects.toThrow("repaceFlowDrip: flow not found");

    const noDrip = memoryDb({
      definition: { ...DRIP_DEF, drip: undefined },
      rows: []
    });
    await expect(
      repaceFlowDrip({ businessId: "biz-1", flowId: "flow-1" }, noDrip as never)
    ).rejects.toThrow("repaceFlowDrip: flow has no drip interval");
  });

  it("surfaces a re-pace list failure", async () => {
    const db = memoryDb({ definition: DRIP_DEF, rows: [], fail: "list" });
    await expect(
      repaceFlowDrip({ businessId: "biz-1", flowId: "flow-1" }, db as never)
    ).rejects.toThrow("repaceFlowDrip: list down");
  });

  it("treats a null page and a null write as no rows", async () => {
    const none = memoryDb({ definition: DRIP_DEF, rows: [row({ id: "x" })], fail: "null-page" });
    expect(
      await cancelQueuedFlowRuns(
        { businessId: "biz-1", flowId: "flow-1", reason: "cancel_queued", includeInFlight: true },
        none as never
      )
    ).toBe(0);
    const nullWrite = memoryDb({
      definition: DRIP_DEF,
      rows: [row({ id: "x" })],
      fail: "null-write"
    });
    expect(
      await cancelQueuedFlowRuns(
        { businessId: "biz-1", flowId: "flow-1", reason: "flow_disabled", includeInFlight: false },
        nullWrite as never
      )
    ).toBe(0);
    const pacedNone = memoryDb({ definition: DRIP_DEF, rows: [row({ id: "x" })], fail: "null-page" });
    expect(
      (await repaceFlowDrip({ businessId: "biz-1", flowId: "flow-1" }, pacedNone as never)).updated
    ).toBe(0);
    const windowed = {
      ...DRIP_DEF,
      timeWindow: { timezone: "America/Phoenix", start: "09:00", end: "17:00" }
    };
    const blank = memoryDb({
      definition: windowed,
      rows: [row({ id: "x" })],
      fail: "null-write"
    });
    const result = await repaceFlowDrip({ businessId: "biz-1", flowId: "flow-1" }, blank as never);
    expect(result.updated).toBe(0);
    expect(result.skipped).toBe(0);
  });

  it("orders a same-time pair when the later id was queued first", async () => {
    const rows = [
      row({ id: "b", created_at: "2026-10-28T12:00:01.000Z" }),
      row({ id: "a", created_at: "2026-10-28T12:00:01.000Z" })
    ];
    const db = memoryDb({ definition: DRIP_DEF, rows });
    const result = await repaceFlowDrip({ businessId: "biz-1", flowId: "flow-1" }, db as never);
    expect(result.updated).toBe(2);
    expect(Date.parse(rows[0].earliest_claim_at!) - Date.parse(rows[1].earliest_claim_at!)).toBe(60_000);
  });
});
