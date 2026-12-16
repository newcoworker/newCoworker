import { beforeEach, describe, expect, it, vi } from "vitest";

const roleMock = vi.fn();
const telnyxSend = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/telnyx/messaging", () => ({
  getTelnyxMessagingForBusiness: vi.fn(async () => ({ messagingProfileId: "p", fromE164: "+15555550199" })),
  sendTelnyxSms: (...args: unknown[]) => telnyxSend(...args)
}));
vi.mock("@/lib/db/business-members", () => ({
  getBusinessRoleForEmail: (...args: unknown[]) => roleMock(...args)
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { hasOwnerHandoffHeaders, ingestOwnerDelegatedEmail } from "@/lib/owner-approvals/email-handoff";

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

const PAYLOAD = {
  to: "coworker@example.com",
  from: "Ada Owner <ada@example.com>",
  subject: "Please reply to this thread",
  text: "Tell them Tuesday works.",
  messageId: "<msg-1@example.com>",
  ccAddresses: ["Coworker <coworker@example.com>"],
  toAddresses: ["Vendor <vendor@example.com>"],
  inReplyTo: "<root@example.com>",
  references: "<root@example.com> <msg-1@example.com>",
  authenticationResults: "mx.cloudflare.net; spf=pass smtp.mailfrom=ada@example.com"
};

const RULE = {
  id: "rule-1",
  action_kind: "owner_email_task",
  flow_id: null,
  label: "Email tasks",
  created_at: "2026-12-16T00:00:00.000Z",
  revoked_at: null
};

describe("hasOwnerHandoffHeaders", () => {
  it("is true when any new header field was sent", () => { // pragma: allowlist secret
    expect(hasOwnerHandoffHeaders({})).toBe(false);
    expect(hasOwnerHandoffHeaders({ ccAddresses: [] })).toBe(true); // pragma: allowlist secret
    expect(hasOwnerHandoffHeaders({ toAddresses: [] })).toBe(true); // pragma: allowlist secret
    expect(hasOwnerHandoffHeaders({ inReplyTo: null })).toBe(true); // pragma: allowlist secret
    expect(hasOwnerHandoffHeaders({ references: "" })).toBe(true); // pragma: allowlist secret
  });
});

describe("ingestOwnerDelegatedEmail", () => {
  beforeEach(() => {
    roleMock.mockReset();
    telnyxSend.mockReset();
    telnyxSend.mockResolvedValue({ id: "m1" });
  });

  it("uses the service client when the caller does not pass one", async () => {
    roleMock.mockResolvedValue(null);
    const db = mockDb({});
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD)).toEqual({ handled: false });
  });

  it("ignores a matching address that did not pass SPF or DKIM", async () => {
    roleMock.mockResolvedValue("owner");
    const db = mockDb({});
    expect(
      await ingestOwnerDelegatedEmail("biz", { ...PAYLOAD, authenticationResults: "" }, db as never)
    ).toEqual({ handled: false });
    expect(
      await ingestOwnerDelegatedEmail(
        "biz",
        { ...PAYLOAD, authenticationResults: "spf=pass smtp.mailfrom=evil@other.test" },
        db as never
      )
    ).toEqual({ handled: false });
    expect(
      await ingestOwnerDelegatedEmail(
        "biz",
        {
          ...PAYLOAD,
          authenticationResults:
            "mx.cloudflare.net; spf=pass smtp.helo=x; spf=fail smtp.mailfrom=ada@example.com"
        },
        db as never
      )
    ).toEqual({ handled: false });
    expect(
      await ingestOwnerDelegatedEmail(
        "biz",
        { ...PAYLOAD, authenticationResults: "other.example; spf=pass smtp.mailfrom=ada@example.com" },
        db as never
      )
    ).toEqual({ handled: false });
    expect(db.from).not.toHaveBeenCalled();
    expect(roleMock).not.toHaveBeenCalled();
  });

  it("rejects a sender address or message id that cannot be stored", async () => {
    const db = mockDb({});
    expect(await ingestOwnerDelegatedEmail("biz", { ...PAYLOAD, from: "x" }, db as never)).toEqual({ handled: false });
    expect(await ingestOwnerDelegatedEmail("biz", { ...PAYLOAD, from: `${"a".repeat(321)}` }, db as never)).toEqual({
      handled: false
    });
    expect(await ingestOwnerDelegatedEmail("biz", { ...PAYLOAD, messageId: "   " }, db as never)).toEqual({ handled: false });
    expect(db.from).not.toHaveBeenCalled();
  });

  it("fails closed when the role lookup throws, and ignores a stranger", async () => {
    roleMock.mockRejectedValue(new Error("down"));
    const db = mockDb({});
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, db as never)).toEqual({ handled: false });
    roleMock.mockResolvedValue(null);
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, db as never)).toEqual({ handled: false });
    expect(db.from).not.toHaveBeenCalled();
  });

  it("holds an authorized email for approval when no rule matches", async () => {
    roleMock.mockResolvedValue("staff");
    const writes: { table: string; op: string; row: unknown }[] = [];
    const addresses = [
      "Coworker <coworker@example.com>",
      "ok@example.com",
      4 as never,
      "  ",
      ...Array.from({ length: 60 }, (_, i) => `p${i}@example.com`)
    ];
    const db = mockDb(
      {
        owner_always_allow_rules: [{ data: [], error: null }],
        owner_delegated_tasks: [{ data: { id: "task-1", status: "needs_approval" }, error: null }]
      },
      writes
    );
    const result = await ingestOwnerDelegatedEmail(
      "biz",
      { ...PAYLOAD, ccAddresses: addresses, subject: "" },
      db as never
    );
    expect(result).toEqual({ handled: true, status: "needs_approval", taskId: "task-1", duplicate: false }); // pragma: allowlist secret
    expect(writes.some((write) => write.table === "notifications")).toBe(true); // pragma: allowlist secret // pragma: allowlist secret
    const row = writes[0]?.row as { source: string; cc_addresses: string[]; action_label: string; sender_role: string };
    expect(row.source).toBe("email_cc");
    expect(row.cc_addresses).toHaveLength(50);
    expect(row.action_label).toBe("Email task");
    expect(row.sender_role).toBe("staff");
  });

  it("texts the owner about a task that still needs approval", async () => {
    roleMock.mockResolvedValue("owner");
    const sendSms = vi.fn(async () => undefined);
    const writes: { table: string; op: string; row: unknown }[] = [];
    const db = mockDb(
      {
        owner_always_allow_rules: [{ data: [], error: null }],
        owner_delegated_tasks: [{ data: { id: "task-1", status: "needs_approval" }, error: null }],
        notifications: [{ data: null, error: null }],
        business_telnyx_settings: [{ data: [{ forward_to_e164: "+15555550100" }], error: null }] // pragma: allowlist secret
      },
      writes
    );
    const result = await ingestOwnerDelegatedEmail("biz", PAYLOAD, db as never, { sendSms });
    expect(result).toMatchObject({ handled: true, status: "needs_approval", duplicate: false }); // pragma: allowlist secret
    expect(sendSms).toHaveBeenCalledWith("+15555550100", expect.stringContaining("Reply yes"));
    const note = writes.find((write) => write.table === "notifications")?.row as { id?: string; kind?: string };
    expect(note.kind).toBe("owner_email_task");
    expect(note.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const viaTelnyx = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: { id: "task-1", status: "needs_approval" }, error: null }],
      notifications: [{ data: null, error: null }],
      business_telnyx_settings: [{ data: [{ forward_to_e164: "+15555550100" }], error: null }]
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, viaTelnyx as never)).toMatchObject({
      status: "needs_approval"
    });
    expect(telnyxSend).toHaveBeenCalled();
  });

  it("keeps the task when the announcement cannot be delivered", async () => {
    roleMock.mockResolvedValue("owner");
    const sendSms = vi.fn(async () => {
      throw new Error("sms down");
    });
    const quiet = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: { id: "task-1", status: "needs_approval" }, error: null }],
      notifications: [{ data: null, error: { message: "note down" } }],
      business_telnyx_settings: [{ data: [{ forward_to_e164: "+15555550100" }], error: null }]
    });
    const read = quiet.from;
    quiet.from = vi.fn((table: string) => {
      if (table === "notifications") throw "boom";
      return read(table);
    }) as typeof quiet.from;
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, quiet as never, { sendSms })).toMatchObject({
      handled: true, // pragma: allowlist secret
      status: "needs_approval"
    });
    const noNumber = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: { id: "task-1", status: "needs_approval" }, error: null }],
      notifications: [{ data: { nope: true }, error: null }], // pragma: allowlist secret
      business_telnyx_settings: [{ data: [{ forward_to_e164: "  " }], error: null }]
    });
    const skipped = vi.fn(async () => undefined);
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, noNumber as never, { sendSms: skipped })).toMatchObject({
      status: "needs_approval"
    });
    expect(skipped).not.toHaveBeenCalled();
    const badSettings = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: { id: "task-1", status: "needs_approval" }, error: null }],
      notifications: [{ data: null, error: null }],
      business_telnyx_settings: [{ data: { forward_to_e164: "+15555550100" }, error: null }]
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, badSettings as never, { sendSms: skipped })).toMatchObject({
      status: "needs_approval"
    });
    const nullNumber = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: { id: "task-1", status: "needs_approval" }, error: null }],
      notifications: [{ data: null, error: null }],
      business_telnyx_settings: [{ data: [{ forward_to_e164: null }], error: null }]
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, nullNumber as never, { sendSms: skipped })).toMatchObject({
      status: "needs_approval"
    });
    const emptySettings = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: { id: "task-1", status: "needs_approval" }, error: null }],
      notifications: [{ data: null, error: null }],
      business_telnyx_settings: [{ data: [], error: null }]
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, emptySettings as never, { sendSms: skipped })).toMatchObject({
      status: "needs_approval"
    });
    const settingsDown = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: { id: "task-1", status: "needs_approval" }, error: null }],
      notifications: [{ data: null, error: null }],
      business_telnyx_settings: [{ data: null, error: { message: "down" } }]
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, settingsDown as never, { sendSms: skipped })).toMatchObject({
      status: "needs_approval"
    });
    const noteError = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: { id: "task-1", status: "needs_approval" }, error: null }],
      notifications: [{ data: null, error: null }],
      business_telnyx_settings: [{ data: [{ forward_to_e164: "+15555550100" }], error: null }]
    });
    const noteRead = noteError.from;
    noteError.from = vi.fn((table: string) => {
      if (table === "notifications") throw new Error("note");
      return noteRead(table);
    }) as typeof noteError.from;
    const stringSms = vi.fn(async () => {
      throw "later";
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, noteError as never, { sendSms: stringSms })).toMatchObject({
      status: "needs_approval"
    });
  });

  it("queues the task and files a to-do when always allow matches", async () => {
    roleMock.mockResolvedValue("owner");
    const writes: { table: string; op: string; row: unknown }[] = [];
    const db = mockDb(
      {
        owner_always_allow_rules: [{ data: [RULE], error: null }],
        owner_delegated_tasks: [
          { data: { id: "task-1", status: "queued" }, error: null },
          { data: null, error: null }
        ],
        todos: [{ data: { id: "todo-1" }, error: null }]
      },
      writes
    );
    const result = await ingestOwnerDelegatedEmail("biz", { ...PAYLOAD, ccAddresses: [] }, db as never);
    expect(result).toEqual({ handled: true, status: "queued", taskId: "task-1", duplicate: false }); // pragma: allowlist secret
    expect(writes.some((write) => write.table === "todos")).toBe(true); // pragma: allowlist secret
    expect((writes[0]?.row as { source: string }).source).toBe("email_to");
  });

  it("still accepts the task when the to-do insert does not return an id", async () => {
    roleMock.mockResolvedValue("manager");
    const db = mockDb({
      owner_always_allow_rules: [{ data: [RULE], error: null }],
      owner_delegated_tasks: [{ data: { id: "task-1", status: "weird" }, error: null }],
      todos: [{ data: { id: 9 }, error: { message: "down" } }]
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, db as never)).toEqual({
      handled: true, // pragma: allowlist secret
      status: "queued",
      taskId: "task-1",
      duplicate: false
    });
  });

  it("returns the existing task when the message was already ingested", async () => {
    roleMock.mockResolvedValue("owner");
    const duplicate = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: null, error: { code: "23505" } },
        { data: [{ id: "task-1", status: "queued" }], error: null }
      ]
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, duplicate as never)).toEqual({
      handled: true, // pragma: allowlist secret
      status: "queued",
      taskId: "task-1",
      duplicate: true // pragma: allowlist secret
    });

    const rejected = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: null, error: { message: "duplicate key" } },
        { data: [{ id: "task-2", status: "rejected" }], error: null }
      ]
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, rejected as never)).toEqual({
      handled: true, // pragma: allowlist secret
      status: "needs_approval",
      taskId: "task-2",
      duplicate: true // pragma: allowlist secret
    });

    const missing = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: null, error: { code: "23505" } },
        { data: [{ id: 3 }], error: null }
      ]
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, missing as never)).toEqual({ handled: false });

    const empty = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [
        { data: null, error: { code: "23505" } },
        { data: null, error: null }
      ]
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, empty as never)).toEqual({ handled: false });
  });

  it("falls through when the insert fails for another reason or returns no id", async () => {
    roleMock.mockResolvedValue("owner");
    const failed = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: null, error: { message: "permission" } }]
    });
    expect(await ingestOwnerDelegatedEmail("biz", PAYLOAD, failed as never)).toEqual({ handled: false });
    const blank = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: { status: "needs_approval" }, error: null }]
    });
    expect(
      await ingestOwnerDelegatedEmail(
        "biz",
        { ...PAYLOAD, ccAddresses: undefined, toAddresses: undefined, inReplyTo: "   ", references: undefined },
        blank as never
      )
    ).toEqual({ handled: false });
    const unnamed = mockDb({
      owner_always_allow_rules: [{ data: [], error: null }],
      owner_delegated_tasks: [{ data: null, error: { code: "42501" } }]
    });
    expect(
      await ingestOwnerDelegatedEmail("biz", { ...PAYLOAD, inReplyTo: undefined, references: undefined }, unnamed as never)
    ).toEqual({ handled: false });
  });
});
