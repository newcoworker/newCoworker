import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  grantAlwaysAllowRule,
  listActiveAlwaysAllowRules,
  matchingAlwaysAllowRule,
  revokeAlwaysAllowRule
} from "@/lib/owner-approvals/rules";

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

const LIVE = {
  id: "rule-1",
  action_kind: "send_email",
  flow_id: "flow-1",
  label: "Email to Eli",
  created_at: "2026-12-16T00:00:00.000Z",
  revoked_at: null
};

describe("always-allow rules", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists live rules and skips junk", async () => {
    const db = mockDb({
      owner_always_allow_rules: [
        {
          data: [LIVE, null, { id: "x" }, { id: "y", action_kind: "  ", label: "n" }, { id: "z", action_kind: "send_sms", label: "  " }, { ...LIVE, id: "gone", revoked_at: "2026-01-01T00:00:00.000Z" }, { id: "wide", action_kind: "send_sms", label: "Texts", flow_id: "", created_at: 4 }],
          error: null
        }
      ]
    });
    const rows = await listActiveAlwaysAllowRules("biz", db as never);
    expect(rows).toEqual([
      {
        id: "rule-1",
        actionKind: "send_email",
        flowId: "flow-1",
        label: "Email to Eli",
        createdAt: "2026-12-16T00:00:00.000Z"
      },
      { id: "wide", actionKind: "send_sms", flowId: null, label: "Texts", createdAt: "" }
    ]);
  });

  it("uses the service client when the caller does not pass one", async () => {
    const db = mockDb({
      owner_always_allow_rules: [
        { data: [], error: null },
        { data: [], error: null },
        { data: null, error: { message: "down" } }
      ]
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    expect(await listActiveAlwaysAllowRules("biz")).toEqual([]);
    expect(await revokeAlwaysAllowRule({ businessId: "biz", ruleId: "rule-1" })).toEqual({
      ok: false,
      reason: "not_found"
    });
    await expect(
      grantAlwaysAllowRule({
        businessId: "biz",
        actionKind: "send_email",
        flowId: null,
        label: "Email",
        createdBy: null
      })
    ).resolves.toEqual({ ok: false, reason: "error" });
  });

  it("returns an empty list on a query error, a non-array, or a throw", async () => {
    const errored = mockDb({ owner_always_allow_rules: [{ data: null, error: { message: "down" } }] });
    expect(await listActiveAlwaysAllowRules("biz", errored as never)).toEqual([]);
    const weird = mockDb({ owner_always_allow_rules: [{ data: { id: "nope" }, error: null }] });
    expect(await listActiveAlwaysAllowRules("biz", weird as never)).toEqual([]);
    const throwing = { from: () => { throw new Error("boom"); } };
    expect(await listActiveAlwaysAllowRules("biz", throwing as never)).toEqual([]);
  });

  it("matches a live rule for the scope", async () => {
    const db = mockDb({
      owner_always_allow_rules: [{ data: [{ ...LIVE, action_kind: "owner_email_task", flow_id: null, label: "Email tasks" }], error: null }]
    });
    const match = await matchingAlwaysAllowRule("biz", { actionKind: "owner_email_task", flowId: null }, db as never);
    expect(match?.id).toBe("rule-1");
  });

  it("refuses a grant that is not a routine action or has no label", async () => {
    const db = mockDb({});
    expect(
      await grantAlwaysAllowRule(
        { businessId: "biz", actionKind: "delete_contact", flowId: null, label: "Nope", createdBy: "sms:+1555" },
        db as never
      )
    ).toEqual({ ok: false, reason: "not_allowed" });
    expect(
      await grantAlwaysAllowRule(
        { businessId: "biz", actionKind: "send_email", flowId: null, label: "   ", createdBy: null },
        db as never
      )
    ).toEqual({ ok: false, reason: "not_allowed" });
    expect(db.from).not.toHaveBeenCalled();
  });

  it("inserts a new rule", async () => {
    const writes: { table: string; op: string; row: unknown }[] = [];
    const db = mockDb({ owner_always_allow_rules: [{ data: LIVE, error: null }] }, writes);
    const result = await grantAlwaysAllowRule(
      { businessId: "biz", actionKind: " Send_Email ", flowId: "flow-1", label: "Email to Eli", createdBy: "dash" },
      db as never
    );
    expect(result).toMatchObject({ ok: true, created: true }); // pragma: allowlist secret
    expect(writes[0]).toMatchObject({ op: "insert", row: { action_kind: "send_email", flow_id: "flow-1" } });
  });

  it("treats an unreadable insert as an error", async () => {
    const db = mockDb({ owner_always_allow_rules: [{ data: { id: 1 }, error: null }] });
    const result = await grantAlwaysAllowRule(
      { businessId: "biz", actionKind: "send_email", flowId: null, label: "Email", createdBy: null },
      db as never
    );
    expect(result).toEqual({ ok: false, reason: "error" });
  });

  it("returns the existing rule when the live grant already exists", async () => {
    const db = mockDb({
      owner_always_allow_rules: [
        { data: null, error: { code: "23505", message: "duplicate key" } },
        { data: [LIVE], error: null }
      ]
    });
    const result = await grantAlwaysAllowRule(
      { businessId: "biz", actionKind: "send_email", flowId: "flow-1", label: "Email to Eli", createdBy: null },
      db as never
    );
    expect(result).toMatchObject({ ok: true, created: false, rule: { id: "rule-1" } }); // pragma: allowlist secret
  });

  it("reports a conflict when the duplicate row cannot be read back", async () => {
    const byMessage = mockDb({
      owner_always_allow_rules: [
        { data: null, error: { message: "duplicate key value" } },
        { data: [{ id: "bad" }], error: null }
      ]
    });
    expect(
      await grantAlwaysAllowRule(
        { businessId: "biz", actionKind: "send_email", flowId: null, label: "Email", createdBy: null },
        byMessage as never
      )
    ).toEqual({ ok: false, reason: "conflict" });

    const byError = mockDb({
      owner_always_allow_rules: [
        { data: null, error: { code: "23505" } },
        { data: null, error: { message: "down" } }
      ]
    });
    expect(
      await grantAlwaysAllowRule(
        { businessId: "biz", actionKind: "send_sms", flowId: "flow-9", label: "Text", createdBy: null },
        byError as never
      )
    ).toEqual({ ok: false, reason: "conflict" });
  });

  it("returns an error on any other insert failure", async () => {
    const db = mockDb({ owner_always_allow_rules: [{ data: null, error: { code: "42501" } }] });
    expect(
      await grantAlwaysAllowRule(
        { businessId: "biz", actionKind: "send_email", flowId: null, label: "Email", createdBy: null },
        db as never
      )
    ).toEqual({ ok: false, reason: "error" });
  });

  it("revokes a live rule and reports a miss", async () => {
    const ok = mockDb({ owner_always_allow_rules: [{ data: [{ id: "rule-1" }], error: null }] });
    expect(await revokeAlwaysAllowRule({ businessId: "biz", ruleId: "rule-1" }, ok as never)).toEqual({ ok: true }); // pragma: allowlist secret
    const missing = mockDb({ owner_always_allow_rules: [{ data: [], error: null }] });
    expect(await revokeAlwaysAllowRule({ businessId: "biz", ruleId: "rule-1" }, missing as never)).toEqual({
      ok: false,
      reason: "not_found"
    });
    const notArray = mockDb({ owner_always_allow_rules: [{ data: null, error: null }] });
    expect(await revokeAlwaysAllowRule({ businessId: "biz", ruleId: "rule-1" }, notArray as never)).toEqual({
      ok: false,
      reason: "not_found"
    });
    const failed = mockDb({ owner_always_allow_rules: [{ data: null, error: { message: "down" } }] });
    expect(await revokeAlwaysAllowRule({ businessId: "biz", ruleId: "rule-1" }, failed as never)).toEqual({
      ok: false,
      reason: "error"
    });
    expect(await revokeAlwaysAllowRule({ businessId: "biz", ruleId: "rule-1" }, { from: () => { throw new Error("boom"); } } as never)).toEqual({
      ok: false,
      reason: "error"
    });
  });
});
