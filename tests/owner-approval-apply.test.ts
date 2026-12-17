import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { answerOwnerApprovalReply } from "@/lib/owner-approvals/apply-reply";

type Result = { data: unknown; error: { code?: string; message?: string } | null };

function mockDb(queues: Record<string, Result[]>, writes: { table: string; op: string; row: unknown }[] = []) {
  return {
    from: vi.fn((table: string) => {
      const queue = queues[table] ?? [];
      const take = () => queue.shift() ?? { data: null, error: { message: `empty ${table}` } };
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const method of ["select", "eq", "is", "order", "limit", "filter", "in"]) {
        builder[method] = vi.fn(chain);
      }
      builder.insert = vi.fn((row: unknown) => {
        writes.push({ table, op: "insert", row });
        return builder;
      });
      builder.update = vi.fn((row: unknown) => {
        writes.push({ table, op: "update", row });
        return builder;
      });
      builder.single = vi.fn(() => Promise.resolve(take()));
      builder.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(take()).then(onFulfilled, onRejected);
      return builder;
    })
  };
}

// answerOwnerApprovalReply compares these to Date.now() and has no injected clock.
// RECENT stays inside the 24 hour fallback window. FUTURE stays unexpired.
const RECENT = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const FUTURE = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
const EXPIRED_CREATED = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
const EXPIRED_AT = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

function flowRow(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    updated_at: RECENT,
    context: {
      approval: {
        prompted_at: RECENT,
        expires_at: FUTURE,
        action_label: "email to Eli",
        action_kinds: ["send_email"],
        flow_id: "flow-1",
        options: ["approve", "skip", "cancel"],
        ...extra
      }
    }
  };
}

function taskRow(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    subject: "Call the vendor",
    body: "Ask about Tuesday.",
    action_label: "Call the vendor",
    created_at: RECENT,
    expires_at: FUTURE,
    ...extra
  };
}

function dbFor(runs: Result, tasks: Result, extra: Record<string, Result[]> = {}) {
  return mockDb({
    ai_flow_runs: [runs],
    owner_delegated_tasks: [tasks],
    ...extra
  });
}

describe("answerOwnerApprovalReply", () => {
  it("uses the service client when the caller does not pass one", async () => {
    const db = mockDb({
      ai_flow_runs: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: [], error: null }]
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" })).toBeNull();
  });

  it("ignores text that is not an approval command", async () => {
    const db = mockDb({});
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "hello", decidedBy: "dash" }, db as never)).toBeNull();
    expect(db.from).not.toHaveBeenCalled();
  });

  it("fails closed when the flow lookup errors", async () => {
    const runsDown = dbFor({ data: null, error: { message: "down" } }, { data: [], error: null });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, runsDown as never)).toBeNull();
  });

  it("asks instead of approving when the task lookup fails", async () => {
    const writes: { table: string; op: string; row: unknown }[] = [];
    const tasksDown = mockDb(
      {
        ai_flow_runs: [{ data: [flowRow("run-1")], error: null }],
        owner_delegated_tasks: [{ data: null, error: { message: "down" } }]
      },
      writes
    );
    const text = await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, tasksDown as never);
    expect(text).toContain("couldn't check email tasks");
    expect(text).not.toContain("1 yes");
    expect(writes).toEqual([]);

    const columnMissing = mockDb({
      ai_flow_runs: [{ data: [flowRow("run-1")], error: null }],
      owner_delegated_tasks: [
        {
          data: null,
          error: { code: "42703", message: 'column "body" of relation "owner_delegated_tasks" does not exist' }
        }
      ]
    });
    const held = await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, columnMissing as never);
    expect(held).toContain("action name");
  });

  it("still approves a named flow, or any flow when the task table is missing", async () => {
    const named = mockDb({
      ai_flow_runs: [
        { data: [flowRow("run-1")], error: null },
        { data: [{ id: "run-1" }], error: null }
      ],
      owner_delegated_tasks: [{ data: null, error: { message: "down" } }]
    });
    expect(
      await answerOwnerApprovalReply({ businessId: "biz", reply: "yes email to Eli", decidedBy: "dash" }, named as never)
    ).toBe("Approved: email to Eli");

    const missing = mockDb({
      ai_flow_runs: [
        { data: [flowRow("run-1")], error: null },
        { data: [{ id: "run-1" }], error: null }
      ],
      owner_delegated_tasks: [{ data: null, error: { code: "42P01", message: 'relation "owner_delegated_tasks" does not exist' } }]
    });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, missing as never)).toBe(
      "Approved: email to Eli"
    );
  });

  it("returns null when nothing is open, including an expired task", async () => {
    const empty = dbFor({ data: null, error: null }, { data: null, error: null });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, empty as never)).toBeNull();
    const expired = dbFor(
      { data: [], error: null },
      { data: [taskRow("old", { created_at: EXPIRED_CREATED, expires_at: EXPIRED_AT }), { id: "" }, { subject: "no id" }, { id: "noclock" }], error: null }
    );
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, expired as never)).toBeNull();
  });

  it("asks which gate when more than one is open and does not write", async () => {
    const writes: { table: string; op: string; row: unknown }[] = [];
    const db = mockDb(
      {
        ai_flow_runs: [{ data: [flowRow("a"), flowRow("b", { action_label: "text to Ana" })], error: null }],
        owner_delegated_tasks: [{ data: [], error: null }]
      },
      writes
    );
    const text = await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, db as never);
    expect(text).toContain("did not run any of them");
    expect(writes).toEqual([]);
  });

  it("refuses always allow on a gate that is not routine", async () => {
    const db = dbFor(
      { data: [flowRow("call", { action_kinds: ["place_ai_call"], action_label: "call to Eli" })], error: null },
      { data: [], error: null }
    );
    const text = await answerOwnerApprovalReply({ businessId: "biz", reply: "always allow", decidedBy: "dash" }, db as never);
    expect(text).toContain("can't always allow");
  });

  it("approves, skips, and cancels a flow gate", async () => {
    const writes: { table: string; op: string; row: unknown }[] = [];
    const approve = mockDb(
      {
        ai_flow_runs: [
          { data: [flowRow("run-1"), { id: 9, updated_at: EXPIRED_CREATED, context: null }], error: null },
          { data: [{ id: "run-1" }], error: null }
        ],
        owner_delegated_tasks: [{ data: [], error: null }]
      },
      writes
    );
    const approved = await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, approve as never);
    expect(approved).toBe("Approved: email to Eli");
    expect(writes[0]).toMatchObject({ table: "ai_flow_runs", op: "update", row: { status: "queued" } });

    const skip = mockDb({
      ai_flow_runs: [
        { data: [{ ...flowRow("run-1"), context: null }], error: null },
        { data: [{ id: "run-1" }], error: null }
      ],
      owner_delegated_tasks: [{ data: [], error: null }]
    });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "skip", decidedBy: "dash" }, skip as never)).toContain("Skipped");

    const cancel = mockDb({
      ai_flow_runs: [
        { data: [{ id: "run-1", updated_at: RECENT, context: ["nope"] }], error: null },
        { data: [{ id: "run-1" }], error: null }
      ],
      owner_delegated_tasks: [{ data: [], error: null }]
    });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "no", decidedBy: "dash" }, cancel as never)).toContain("Canceled");
  });

  it("reports a failed or raced flow update", async () => {
    const failed = mockDb({
      ai_flow_runs: [
        { data: [flowRow("run-1")], error: null },
        { data: null, error: { message: "down" } }
      ],
      owner_delegated_tasks: [{ data: [], error: null }]
    });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, failed as never)).toBe(
      "I couldn't apply that. Nothing was changed."
    );
    const raced = mockDb({
      ai_flow_runs: [
        { data: [flowRow("run-1")], error: null },
        { data: [], error: null }
      ],
      owner_delegated_tasks: [{ data: [], error: null }]
    });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, raced as never)).toBe(
      "That request was already handled, no change made."
    );
  });

  it("saves an always-allow rule when the approve asked for one", async () => {
    const saved = mockDb({
      ai_flow_runs: [
        { data: [flowRow("run-1")], error: null },
        { data: [{ id: "run-1" }], error: null }
      ],
      owner_delegated_tasks: [{ data: [], error: null }],
      owner_always_allow_rules: [{ data: { id: "rule-1", action_kind: "send_email", flow_id: "flow-1", label: "email to Eli", created_at: RECENT, revoked_at: null }, error: null }]
    });
    const text = await answerOwnerApprovalReply({ businessId: "biz", reply: "always allow", decidedBy: "dash" }, saved as never);
    expect(text).toContain("always allow this from now on");

    const unsaved = mockDb({
      ai_flow_runs: [
        { data: [flowRow("run-1", { action_label: "" })], error: null },
        { data: [{ id: "run-1" }], error: null }
      ],
      owner_delegated_tasks: [{ data: [], error: null }],
      owner_always_allow_rules: [{ data: null, error: { message: "down" } }]
    });
    const missed = await answerOwnerApprovalReply({ businessId: "biz", reply: "always allow", decidedBy: "dash" }, unsaved as never);
    expect(missed).toContain("couldn't save the always-allow rule");
  });

  it("accepts or rejects an email task and files a to-do when it is accepted", async () => {
    const writes: { table: string; op: string; row: unknown }[] = [];
    const accept = mockDb(
      {
        ai_flow_runs: [{ data: [], error: null }],
        owner_delegated_tasks: [
          { data: [taskRow("task-1", { action_label: null, subject: null, body: null, expires_at: undefined })], error: null },
          { data: [{ id: "task-1" }], error: null },
          { data: [{ id: "task-1" }], error: null }
        ],
        todos: [{ data: { id: "todo-1" }, error: null }]
      },
      writes
    );
    const accepted = await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, accept as never);
    expect(accepted).toContain("Approved:");
    expect(writes.some((write) => write.table === "todos" && write.op === "insert")).toBe(true); // pragma: allowlist secret

    const reject = mockDb({
      ai_flow_runs: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: [taskRow("task-1")], error: null },
        { data: [{ id: "task-1" }], error: null }
      ]
    });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "no", decidedBy: "dash" }, reject as never)).toContain("Canceled:");

    const todoFailed = mockDb({
      ai_flow_runs: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: [taskRow("task-1")], error: null },
        { data: [{ id: "task-1" }], error: null }
      ],
      todos: [{ data: null, error: { message: "down" } }]
    });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, todoFailed as never)).toContain(
      "couldn't file the to-do"
    );

    const todoBlank = mockDb({
      ai_flow_runs: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: [taskRow("task-1")], error: null },
        { data: [{ id: "task-1" }], error: null }
      ],
      todos: [{ data: { id: 4 }, error: null }]
    });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, todoBlank as never)).toContain(
      "couldn't file the to-do"
    );

    const linkFailed = mockDb({
      ai_flow_runs: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: [taskRow("task-1")], error: null },
        { data: [{ id: "task-1" }], error: null },
        { data: null, error: { message: "link" } }
      ],
      todos: [{ data: { id: "todo-1" }, error: null }]
    });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, linkFailed as never)).toContain(
      "couldn't file the to-do"
    );
  });

  it("reports a failed or raced email task, and a rule that did not save", async () => {
    const failed = mockDb({
      ai_flow_runs: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: [taskRow("task-1")], error: null },
        { data: null, error: { message: "down" } }
      ]
    });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, failed as never)).toBe(
      "I couldn't apply that. Nothing was changed."
    );
    const raced = mockDb({
      ai_flow_runs: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: [taskRow("task-1")], error: null },
        { data: [], error: null }
      ]
    });
    expect(await answerOwnerApprovalReply({ businessId: "biz", reply: "yes", decidedBy: "dash" }, raced as never)).toBe(
      "That request was already handled, no change made."
    );
    const ruleMiss = mockDb({
      ai_flow_runs: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: [taskRow("task-1")], error: null },
        { data: [{ id: "task-1" }], error: null },
        { data: [{ id: "task-1" }], error: null }
      ],
      todos: [{ data: { id: "todo-1" }, error: null }],
      owner_always_allow_rules: [{ data: null, error: { message: "down" } }]
    });
    const text = await answerOwnerApprovalReply({ businessId: "biz", reply: "always allow", decidedBy: "dash" }, ruleMiss as never);
    expect(text).toContain("couldn't save the always-allow rule");

    const ruleSaved = mockDb({
      ai_flow_runs: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: [taskRow("task-1", { subject: "" })], error: null },
        { data: [{ id: "task-1" }], error: null },
        { data: [{ id: "task-1" }], error: null }
      ],
      todos: [{ data: { id: "todo-1" }, error: null }],
      owner_always_allow_rules: [
        {
          data: { id: "rule-1", action_kind: "owner_email_task", flow_id: null, label: "Call the vendor", created_at: RECENT, revoked_at: null },
          error: null
        }
      ]
    });
    const saved = await answerOwnerApprovalReply({ businessId: "biz", reply: "always allow", decidedBy: "dash" }, ruleSaved as never);
    expect(saved).toContain("always allow this from now on");
  });
});
