import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: (...a: unknown[]) => defaultClientSpy(...a)
}));

const resolveBusinessByAddress = vi.fn();
vi.mock("@/lib/email/tenant-mailbox", () => ({
  resolveBusinessByAddress: (...a: unknown[]) => resolveBusinessByAddress(...a)
}));

const enqueueAiFlowRun = vi.fn();
vi.mock("@/lib/ai-flows/db", () => ({
  enqueueAiFlowRun: (...a: unknown[]) => enqueueAiFlowRun(...a)
}));

const recordTenantMailboxInbound = vi.fn();
const linkTenantMailboxInboundRun = vi.fn();
vi.mock("@/lib/db/email-log", () => ({
  recordTenantMailboxInbound: (...a: unknown[]) => recordTenantMailboxInbound(...a),
  linkTenantMailboxInboundRun: (...a: unknown[]) => linkTenantMailboxInboundRun(...a)
}));

const recordSystemLog = vi.fn();
vi.mock("@/lib/db/system-logs", () => ({
  recordSystemLog: (...a: unknown[]) => recordSystemLog(...a)
}));

const findCustomerByEmail = vi.fn();
const recordInteractionAndIncrement = vi.fn();
vi.mock("@/lib/customer-memory/db", () => ({
  findCustomerByEmail: (...a: unknown[]) => findCustomerByEmail(...a),
  recordInteractionAndIncrement: (...a: unknown[]) => recordInteractionAndIncrement(...a)
}));

const handoffMock = vi.fn();
vi.mock("@/lib/owner-approvals/email-handoff", () => ({
  hasOwnerHandoffHeaders: (payload: {
    ccAddresses?: unknown;
    toAddresses?: unknown;
    inReplyTo?: unknown;
    references?: unknown;
  }) =>
    payload.ccAddresses !== undefined ||
    payload.toAddresses !== undefined ||
    payload.inReplyTo !== undefined ||
    payload.references !== undefined,
  ingestOwnerDelegatedEmail: (...args: unknown[]) => handoffMock(...args)
}));

import { processInboundTenantEmail } from "@/lib/email/inbound";

/** A db whose ai_flows query resolves to the given flow rows (or error). */
function flowsDb(result: { data: unknown; error: unknown }) {
  const builder: Record<string, unknown> = {};
  builder.select = vi.fn(() => builder);
  builder.eq = vi.fn(() => builder);
  builder.is = vi.fn(() => builder);
  // loadTenantEmailFlows chains .select().eq().eq().is().or(); the .or (which
  // admits flows whose EXTRA triggers include tenant_email) is the terminal.
  builder.or = vi.fn(() => Promise.resolve(result));
  builder.filter = vi.fn(() => builder);
  builder.in = vi.fn(() => builder);
  builder.limit = vi.fn(() => builder);
  return { from: vi.fn(() => builder), filter: builder.filter };
}

const PAYLOAD = {
  to: "amy@newcoworker.com",
  from: "Jane Lead <jane@example.com>",
  subject: "Interested in a quote",
  text: "Please call me about https://lead.example.com/123",
  messageId: "<msg-1@example.com>"
};

beforeEach(() => {
  defaultClientSpy.mockReset();
  resolveBusinessByAddress.mockReset();
  enqueueAiFlowRun.mockReset();
  recordTenantMailboxInbound.mockReset();
  recordTenantMailboxInbound.mockResolvedValue("log-1");
  linkTenantMailboxInboundRun.mockReset();
  linkTenantMailboxInboundRun.mockResolvedValue(undefined);
  recordSystemLog.mockReset();
  findCustomerByEmail.mockReset();
  findCustomerByEmail.mockResolvedValue(null);
  recordInteractionAndIncrement.mockReset();
  recordInteractionAndIncrement.mockResolvedValue(undefined);
  handoffMock.mockReset();
});

describe("processInboundTenantEmail", () => {
  it("turns an authorized owner CC into a task and does not start a customer flow", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    handoffMock.mockResolvedValue({ handled: true, status: "needs_approval", taskId: "task-1", duplicate: false }); // pragma: allowlist secret
    const db = flowsDb({ data: [], error: null });
    const res = await processInboundTenantEmail(
      { ...PAYLOAD, ccAddresses: ["coworker@example.com"] },
      db as never
    );
    expect(res).toEqual({ matched: true, businessId: "biz-1", enqueued: 0, ownerTask: "needs_approval" }); // pragma: allowlist secret
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
    expect(recordTenantMailboxInbound).toHaveBeenCalled();
  });

  it("keeps a stranger's CC on the customer path", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    handoffMock.mockResolvedValue({ handled: false });
    const db = flowsDb({
      data: [{ id: "flow-any", definition: { trigger: { channel: "tenant_email" } } }],
      error: null
    });
    enqueueAiFlowRun.mockResolvedValue({ id: "run-1" });
    const res = await processInboundTenantEmail(
      { ...PAYLOAD, ccAddresses: ["someone@example.com"] },
      db as never
    );
    expect(res).toEqual({ matched: true, businessId: "biz-1", enqueued: 1 }); // pragma: allowlist secret
    expect(enqueueAiFlowRun).toHaveBeenCalled();
  });

  it("returns matched:false for an unknown recipient (no logging)", async () => {
    resolveBusinessByAddress.mockResolvedValue(null);
    const res = await processInboundTenantEmail(PAYLOAD, flowsDb({ data: [], error: null }) as never);
    expect(res).toEqual({ matched: false });
    expect(recordTenantMailboxInbound).not.toHaveBeenCalled();
  });

  it("removes orphaned attachments when the recipient is unknown", async () => {
    resolveBusinessByAddress.mockResolvedValue(null);
    const remove = vi.fn().mockResolvedValue({ data: [], error: null });
    const storageFrom = vi.fn(() => ({ remove }));
    const db = { from: vi.fn(), storage: { from: storageFrom } };
    const res = await processInboundTenantEmail(
      {
        ...PAYLOAD,
        attachments: [
          {
            filename: "a.pdf",
            mimeType: "application/pdf",
            size: 10,
            path: "inbound/_msg-1_example.com_/0-a.pdf"
          },
          // Foreign path (another message's namespace) must be ignored, never
          // removed, otherwise a secret-holder could delete others' objects.
          { filename: "evil.pdf", mimeType: "application/pdf", size: 1, path: "inbound/victim/0-x.pdf" }
        ]
      },
      db as never
    );
    expect(res).toEqual({ matched: false });
    expect(storageFrom).toHaveBeenCalledWith("email-attachments");
    expect(remove).toHaveBeenCalledWith(["inbound/_msg-1_example.com_/0-a.pdf"]);
    expect(recordTenantMailboxInbound).not.toHaveBeenCalled();
  });

  it("fails closed when a from_matches contact ref cannot be resolved", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    // The flows-only db stub has no contacts/roster query support, so ref
    // resolution throws, the flow must fail closed (no run) without breaking
    // the inbound path.
    const db = flowsDb({
      data: [
        {
          id: "flow-ref",
          definition: {
            trigger: {
              channel: "tenant_email",
              conditions: [
                {
                  type: "from_matches",
                  ref: { source: "contact", id: "22222222-2222-4222-8222-222222222222" }
                }
              ]
            }
          }
        }
      ],
      error: null
    });
    const res = await processInboundTenantEmail(PAYLOAD, db as never);
    expect(res).toEqual({ matched: true, businessId: "biz-1", enqueued: 0 });
    expect(enqueueAiFlowRun).not.toHaveBeenCalled();
  });

  it("logs inbound mail and enqueues each matching flow", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const db = flowsDb({
      data: [
        { id: "flow-match", definition: { trigger: { channel: "tenant_email", conditions: [{ type: "has_url" }] } } },
        { id: "flow-skip", definition: { trigger: { channel: "tenant_email", conditions: [{ type: "contains", value: "zzz" }] } } },
        { id: "flow-anymatch", definition: { trigger: { channel: "tenant_email" } } }
      ],
      error: null
    });
    enqueueAiFlowRun.mockResolvedValueOnce({ id: "run-1" }).mockResolvedValueOnce({ id: "run-2" });

    const res = await processInboundTenantEmail(PAYLOAD, db as never);

    expect(res).toEqual({ matched: true, businessId: "biz-1", enqueued: 2 });
    expect(db.filter).toHaveBeenCalledWith("context->vars->>lead_email", "ilike", "jane@example.com");
    expect(enqueueAiFlowRun).toHaveBeenCalledTimes(2);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-1", flowId: "flow-match", dedupeKey: "email:<msg-1@example.com>" }),
      db
    );
    expect(recordSystemLog).toHaveBeenCalledTimes(2);
    // The log row is written BEFORE any run exists (doc_extract's ownership
    // gate reads it), so the record call carries no linkage yet…
    expect(recordTenantMailboxInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        toEmail: "amy@newcoworker.com",
        fromEmail: "jane@example.com",
        flowId: null,
        runId: null,
        providerMessageId: "<msg-1@example.com>"
      }),
      db
    );
    // …and the first run's linkage is backfilled afterwards.
    expect(linkTenantMailboxInboundRun).toHaveBeenCalledWith(
      "biz-1",
      "log-1",
      { flowId: "flow-match", runId: "run-1" },
      db
    );
  });

  it("skips the linkage backfill when the log write failed or nothing matched", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    // Log write failed → no id → no backfill even though a run enqueued.
    recordTenantMailboxInbound.mockResolvedValueOnce(null);
    const db = flowsDb({
      data: [{ id: "flow-match", definition: { trigger: { channel: "tenant_email" } } }],
      error: null
    });
    enqueueAiFlowRun.mockResolvedValueOnce({ id: "run-1" });
    await processInboundTenantEmail(PAYLOAD, db as never);
    expect(linkTenantMailboxInboundRun).not.toHaveBeenCalled();

    // No matching flow → no run → no backfill.
    const noMatch = flowsDb({ data: [], error: null });
    await processInboundTenantEmail(PAYLOAD, noMatch as never);
    expect(linkTenantMailboxInboundRun).not.toHaveBeenCalled();
  });

  it("a failed log write leaves the trigger document-less (the ownership gate would refuse it)", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    recordTenantMailboxInbound.mockResolvedValueOnce(null);
    const db = flowsDb({
      data: [{ id: "flow-doc", definition: { trigger: { channel: "tenant_email" } } }],
      error: null
    });
    enqueueAiFlowRun.mockResolvedValueOnce({ id: "run-1" });
    await processInboundTenantEmail(
      {
        ...PAYLOAD,
        attachments: [
          {
            filename: "renewal.pdf",
            mimeType: "application/pdf",
            size: 10,
            path: "inbound/_msg-1_example.com_/0-renewal.pdf"
          }
        ]
      },
      db as never
    );
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: expect.objectContaining({ document: "", document_name: "" })
      }),
      db
    );
  });

  it("exposes the first image attachment as trigger.image (email-attachments ref)", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const db = flowsDb({
      data: [{ id: "flow-img", definition: { trigger: { channel: "tenant_email" } } }],
      error: null
    });
    enqueueAiFlowRun.mockResolvedValueOnce({ id: "run-img" });

    await processInboundTenantEmail(
      {
        ...PAYLOAD,
        attachments: [
          // Non-image first: it must be skipped in favor of the jpeg.
          {
            filename: "quote.pdf",
            mimeType: "application/pdf",
            size: 10,
            path: "inbound/_msg-1_example.com_/0-quote.pdf"
          },
          {
            filename: "face.jpg",
            mimeType: "IMAGE/JPEG",
            size: 20,
            path: "inbound/_msg-1_example.com_/1-face.jpg"
          }
        ]
      },
      db as never
    );

    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: expect.objectContaining({
          image: "email-attachments:inbound/_msg-1_example.com_/1-face.jpg",
          // The pdf (first) is the document, image and document coexist.
          document: "email-attachments:inbound/_msg-1_example.com_/0-quote.pdf",
          document_name: "quote.pdf"
        })
      }),
      db
    );
  });

  it("matches a document by filename extension when the sender ships it as octet-stream", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const db = flowsDb({
      data: [{ id: "flow-doc", definition: { trigger: { channel: "tenant_email" } } }],
      error: null
    });
    enqueueAiFlowRun.mockResolvedValueOnce({ id: "run-doc" });

    await processInboundTenantEmail(
      {
        ...PAYLOAD,
        attachments: [
          {
            filename: "renewal.PDF",
            mimeType: "application/octet-stream",
            size: 10,
            path: "inbound/_msg-1_example.com_/0-renewal.PDF"
          }
        ]
      },
      db as never
    );

    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: expect.objectContaining({
          document: "email-attachments:inbound/_msg-1_example.com_/0-renewal.PDF",
          document_name: "renewal.PDF"
        })
      }),
      db
    );
  });

  it("exposes a Word attachment as trigger.document", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const db = flowsDb({
      data: [{ id: "flow-doc", definition: { trigger: { channel: "tenant_email" } } }],
      error: null
    });
    enqueueAiFlowRun.mockResolvedValueOnce({ id: "run-docx" });

    await processInboundTenantEmail(
      {
        ...PAYLOAD,
        attachments: [
          {
            filename: "renewal.docx",
            mimeType:
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            size: 10,
            path: "inbound/_msg-1_example.com_/0-renewal.docx"
          }
        ]
      },
      db as never
    );

    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: expect.objectContaining({
          document: "email-attachments:inbound/_msg-1_example.com_/0-renewal.docx",
          document_name: "renewal.docx"
        })
      }),
      db
    );
  });

  it("leaves the trigger document-less for an extensionless attachment (even with a document MIME)", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const db = flowsDb({
      data: [{ id: "flow-doc", definition: { trigger: { channel: "tenant_email" } } }],
      error: null
    });
    enqueueAiFlowRun.mockResolvedValueOnce({ id: "run-noext" });

    await processInboundTenantEmail(
      {
        ...PAYLOAD,
        attachments: [
          // Declared as PDF but stored without an extension: doc_extract
          // classifies by path suffix, so exposing this ref could only fail,
          // the trigger stays document-less and the step skips gracefully.
          {
            filename: "renewal",
            mimeType: "application/pdf",
            size: 10,
            path: "inbound/_msg-1_example.com_/0-renewal"
          }
        ]
      },
      db as never
    );

    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: expect.objectContaining({ document: "", document_name: "" })
      }),
      db
    );
  });

  it("fires flows whose tenant_email trigger lives in the EXTRA triggers array (multi-trigger OR)", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const db = flowsDb({
      data: [
        {
          // Primary is SMS; tenant_email is one of the extras, must fire once.
          id: "flow-multi",
          definition: {
            trigger: { channel: "sms", conditions: [] },
            triggers: [
              { channel: "tenant_email", conditions: [{ type: "contains", value: "zzz" }] },
              { channel: "tenant_email", conditions: [{ type: "has_url" }] }
            ]
          }
        },
        {
          // Extras with no tenant_email trigger anywhere → skipped.
          id: "flow-no-email",
          definition: { trigger: { channel: "sms", conditions: [] }, triggers: [{ channel: "manual" }] }
        }
      ],
      error: null
    });
    enqueueAiFlowRun.mockResolvedValueOnce({ id: "run-1" });

    const res = await processInboundTenantEmail(PAYLOAD, db as never);
    expect(res).toEqual({ matched: true, businessId: "biz-1", enqueued: 1 });
    expect(enqueueAiFlowRun).toHaveBeenCalledTimes(1);
    expect(enqueueAiFlowRun).toHaveBeenCalledWith(
      expect.objectContaining({ flowId: "flow-multi" }),
      db
    );
  });

  it("records message-scoped attachments and drops foreign paths", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const db = flowsDb({ data: [], error: null });
    await processInboundTenantEmail(
      {
        ...PAYLOAD,
        attachments: [
          {
            filename: "quote.pdf",
            mimeType: "application/pdf",
            size: 2048,
            path: "inbound/_msg-1_example.com_/0-quote.pdf"
          },
          // Path outside this message's namespace, must be dropped so it can't
          // be bound to this tenant's row and signed by the dashboard.
          { filename: "secret.pdf", mimeType: "application/pdf", size: 9, path: "inbound/other/0-secret.pdf" }
        ]
      },
      db as never
    );
    expect(recordTenantMailboxInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          {
            filename: "quote.pdf",
            mime_type: "application/pdf",
            size_bytes: 2048,
            storage_path: "inbound/_msg-1_example.com_/0-quote.pdf"
          }
        ]
      }),
      db
    );
  });

  it("stores the html alternative when the worker forwards one (null otherwise)", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const db = flowsDb({ data: [], error: null });
    await processInboundTenantEmail({ ...PAYLOAD, html: "<p>Hello</p>" }, db as never);
    expect(recordTenantMailboxInbound).toHaveBeenCalledWith(
      expect.objectContaining({ bodyHtml: "<p>Hello</p>" }),
      db
    );
    recordTenantMailboxInbound.mockClear();
    const db2 = flowsDb({ data: [], error: null });
    await processInboundTenantEmail(PAYLOAD, db2 as never);
    expect(recordTenantMailboxInbound).toHaveBeenCalledWith(
      expect.objectContaining({ bodyHtml: null }),
      db2
    );
  });

  it("treats a duplicate (null enqueue) as already-handled and logs once", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const db = flowsDb({
      data: [{ id: "flow-dupe", definition: { trigger: { channel: "tenant_email", conditions: [] } } }],
      error: null
    });
    enqueueAiFlowRun.mockResolvedValue(null); // already enqueued by an earlier delivery

    const res = await processInboundTenantEmail(PAYLOAD, db as never);
    expect(res).toEqual({ matched: true, businessId: "biz-1", enqueued: 0 });
    expect(recordSystemLog).not.toHaveBeenCalled();
    expect(recordTenantMailboxInbound).toHaveBeenCalledWith(
      expect.objectContaining({ flowId: null, runId: null }),
      db
    );
  });

  it("handles a bare From address and a flow set with no matching rows", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const db = flowsDb({ data: null, error: null }); // null data → treated as []
    const res = await processInboundTenantEmail(
      { ...PAYLOAD, from: "jane@example.com" },
      db as never
    );
    expect(res).toEqual({ matched: true, businessId: "biz-1", enqueued: 0 });
    expect(recordTenantMailboxInbound).toHaveBeenCalledWith(
      expect.objectContaining({ fromEmail: "jane@example.com", flowId: null, runId: null }),
      db
    );
  });

  it("rolls inbound mail up to a matching customer profile as an email interaction", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    findCustomerByEmail.mockResolvedValue({ customerE164: "+15555550123", displayName: "Jane" });
    const db = flowsDb({ data: [], error: null });

    const res = await processInboundTenantEmail({ ...PAYLOAD, from: "jane@example.com" }, db as never);

    expect(res).toEqual({ matched: true, businessId: "biz-1", enqueued: 0 });
    expect(findCustomerByEmail).toHaveBeenCalledWith("biz-1", "jane@example.com", db);
    expect(recordInteractionAndIncrement).toHaveBeenCalledWith(
      "biz-1",
      "+15555550123",
      "email",
      {},
      db
    );
  });

  it("skips the rollup (no interaction) when the sender isn't a known customer", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    findCustomerByEmail.mockResolvedValue(null);
    const db = flowsDb({ data: [], error: null });

    await processInboundTenantEmail({ ...PAYLOAD, from: "stranger@example.com" }, db as never);

    expect(recordInteractionAndIncrement).not.toHaveBeenCalled();
  });

  it("never lets a rollup failure break inbound processing", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    findCustomerByEmail.mockRejectedValue(new Error("lookup boom"));
    const db = flowsDb({ data: [], error: null });

    const res = await processInboundTenantEmail({ ...PAYLOAD, from: "jane@example.com" }, db as never);

    expect(res).toEqual({ matched: true, businessId: "biz-1", enqueued: 0 });
    expect(recordTenantMailboxInbound).toHaveBeenCalled();
  });

  it("stringifies a non-Error rollup failure when logging it (never assumes Error)", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    findCustomerByEmail.mockRejectedValue("weird non-error");
    const db = flowsDb({ data: [], error: null });

    const res = await processInboundTenantEmail({ ...PAYLOAD, from: "jane@example.com" }, db as never);

    expect(res).toEqual({ matched: true, businessId: "biz-1", enqueued: 0 });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "customer_email_rollup_failed",
        payload: expect.objectContaining({ error: "weird non-error" })
      })
    );
  });

  it("surfaces an ai_flows query error", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const db = flowsDb({ data: null, error: { message: "down" } });
    await expect(processInboundTenantEmail(PAYLOAD, db as never)).rejects.toThrow(
      "loadTenantEmailFlows: down"
    );
  });

  it("uses the default client when none is injected", async () => {
    resolveBusinessByAddress.mockResolvedValue(null);
    defaultClientSpy.mockResolvedValueOnce(flowsDb({ data: [], error: null }));
    await expect(processInboundTenantEmail(PAYLOAD)).resolves.toEqual({ matched: false });
  });
});

describe("inbound row is persisted before stop/pause on response", () => {
  /**
   * The pause start is inferred as the pause-write time (until minus days),
   * so an email_log row written AFTER the pause stamp has a created_at after
   * the pause start. On wake the opening reply then looks new and the
   * backstop adds a second window, one reply becomes a 10-day pause. The
   * log write must land before the ai_flow_runs pause update.
   */
  it("writes email_log before the ai_flow_runs pause update", async () => {
    resolveBusinessByAddress.mockResolvedValue("biz-1");
    const writes: string[] = [];
    recordTenantMailboxInbound.mockImplementation(async () => {
      writes.push("email_log");
      return "log-1";
    });
    const run = {
      id: "run-1",
      flow_id: "flow-pause",
      status: "queued",
      context: {
        vars: { lead_email: "jane@example.com" },
        trigger: { from: "jane@example.com" }
      },
      revision: 5,
      earliest_claim_at: null
    };
    const flow = {
      id: "flow-pause",
      definition: {
        trigger: { channel: "tenant_email", conditions: [] },
        options: { pauseOnResponse: { days: 5 } }
      }
    };
    // One scripted result per terminal await, in call order: stop run
    // lookup, stop flow lookup, pause run lookup, pause flow lookup, pause
    // update, tenant-email flow load. The same script serves both orders,
    // only the recorded write order differs.
    const results = [
      { data: [run], error: null },
      { data: [flow], error: null },
      { data: [run], error: null },
      { data: [flow], error: null },
      { data: [{ id: "run-1" }], error: null },
      { data: [flow], error: null }
    ];
    let idx = 0;
    const next = () => results[idx++] ?? { data: null, error: null };
    const from = (table: string) => {
      const builder: Record<string, unknown> = {};
      for (const m of ["select", "update", "eq", "is", "or", "in", "limit", "filter"]) {
        builder[m] = (...args: unknown[]) => {
          if (m === "update" && table === "ai_flow_runs") writes.push("ai_flow_runs:pause");
          return builder;
        };
      }
      builder["then"] = (resolve: (v: unknown) => unknown) => Promise.resolve(next()).then(resolve);
      return builder;
    };
    enqueueAiFlowRun.mockResolvedValueOnce({ id: "run-1" });

    const res = await processInboundTenantEmail(PAYLOAD, { from } as never);

    expect(res).toEqual({ matched: true, businessId: "biz-1", enqueued: 1 });
    expect(writes).toEqual(["email_log", "ai_flow_runs:pause"]);
  });
});
