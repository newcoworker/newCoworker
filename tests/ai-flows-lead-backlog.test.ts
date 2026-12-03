import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: (...a: unknown[]) => defaultClientSpy(...a)
}));

const processWebhookFlowEvent = vi.fn();
vi.mock("@/lib/ai-flows/webhook-events", () => ({
  processWebhookFlowEvent: (...a: unknown[]) => processWebhookFlowEvent(...a),
  // Faithful stand-in for the real key: explicit event id (trimmed, capped)
  // wins; otherwise a deterministic payload digest.
  webhookEventKey: (e: { data: unknown; eventId?: string }) =>
    e.eventId && e.eventId.trim()
      ? e.eventId.trim().slice(0, 180)
      : `digest(${JSON.stringify(e.data)})`
}));

const recordSystemLog = vi.fn();
vi.mock("@/lib/db/system-logs", () => ({
  recordSystemLog: (...a: unknown[]) => recordSystemLog(...a)
}));

const enqueueAiFlowRun = vi.fn();
vi.mock("@/lib/ai-flows/db", () => ({
  enqueueAiFlowRun: (...a: unknown[]) => enqueueAiFlowRun(...a)
}));

// Round 2: the lead-backlog promote/record steps go through the shared
// identity core. Mocked so the unit tests assert the CALL (fail-first);
// the real core is covered by tests/contacts-identity.test.ts and the itest.
const upsertContactIdentity = vi.fn();
const recordImportedPhoneMismatch = vi.fn();
vi.mock("@/lib/contacts/identity", () => ({
  upsertContactIdentity: (...a: unknown[]) => upsertContactIdentity(...a),
  recordImportedPhoneMismatch: (...a: unknown[]) => recordImportedPhoneMismatch(...a)
}));

import {
  DEFAULT_BACKLOG_SOURCE,
  MAX_BACKLOG_ROWS,
  expectedTriggerFields,
  flowHasWebhookTrigger,
  importLeadBacklog,
  missingSheetFields,
  parseLeadBacklog
} from "@/lib/ai-flows/lead-backlog";

const DB = { fake: "db" };
const BASE_MS = Date.parse("2026-07-10T20:00:00.000Z");

/** processWebhookFlowEvent result shorthands. */
const ENQUEUED = { enqueued: 1, flowsEvaluated: 2, flowsMatched: 1 };
const DUPLICATE = { enqueued: 0, flowsEvaluated: 2, flowsMatched: 1 };
const NO_MATCH = { enqueued: 0, flowsEvaluated: 2, flowsMatched: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(BASE_MS);
  processWebhookFlowEvent.mockResolvedValue(ENQUEUED);
  enqueueAiFlowRun.mockResolvedValue({ id: "run-1" });
  upsertContactIdentity.mockResolvedValue({
    kind: "updated",
    via: "phone_promoted",
    contactId: "c1",
    before: null
  });
  recordImportedPhoneMismatch.mockResolvedValue(["+16025551234"]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("parseLeadBacklog", () => {
  it("parses a sheet into normalized header-keyed rows", () => {
    const res = parseLeadBacklog("Full Name,Phone Number\nJane,+16025551234\nBob,+16025555678");
    expect(res).toEqual({
      ok: true,
      headers: ["full_name", "phone_number"],
      rows: [
        { full_name: "Jane", phone_number: "+16025551234" },
        { full_name: "Bob", phone_number: "+16025555678" }
      ]
    });
  });

  it("surfaces a structural CSV error", () => {
    const res = parseLeadBacklog('name\n"broken');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/quote/i);
  });

  it("rejects a header-only sheet", () => {
    const res = parseLeadBacklog("name,phone\n");
    expect(res).toEqual({ ok: false, error: "The sheet has a header but no lead rows." });
  });

  it("rejects a sheet over the row cap", () => {
    const csv = ["name", ...Array.from({ length: MAX_BACKLOG_ROWS + 1 }, (_, i) => `lead-${i}`)].join(
      "\n"
    );
    const res = parseLeadBacklog(csv);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(`limit is ${MAX_BACKLOG_ROWS}`);
  });
});

describe("flowHasWebhookTrigger", () => {
  it("detects the primary trigger, extra triggers, and neither", () => {
    expect(flowHasWebhookTrigger({ trigger: { channel: "webhook" } })).toBe(true);
    expect(
      flowHasWebhookTrigger({
        trigger: { channel: "sms" },
        triggers: [{ channel: "manual" }, { channel: "webhook" }]
      })
    ).toBe(true);
    expect(flowHasWebhookTrigger({ trigger: { channel: "email" } })).toBe(false);
    expect(flowHasWebhookTrigger(null)).toBe(false);
  });
});

describe("expectedTriggerFields", () => {
  it("collects extract_text field names across trunk, branch arms, and else paths (deduped)", () => {
    const def = {
      steps: [
        { type: "extract_text", fields: [{ name: "lead_name" }, { name: "lead_phone" }] },
        // Reads a fetched page / a mailbox, says nothing about the sheet.
        { type: "browse_extract", fields: [{ name: "portal_only" }] },
        { type: "email_extract", fields: [{ name: "mailbox_only" }] },
        {
          type: "branch",
          branches: [
            { steps: [{ type: "extract_text", fields: [{ name: "product" }] }] }
          ],
          else: [
            { type: "extract_text", fields: [{ name: "lead_name" }, { name: 7 }] }
          ]
        }
      ]
    };
    expect(expectedTriggerFields(def)).toEqual(["lead_name", "lead_phone", "product"]);
  });

  it("returns [] for a definition with no steps (or no extract_text)", () => {
    expect(expectedTriggerFields(null)).toEqual([]);
    expect(expectedTriggerFields({ steps: [{ type: "send_sms" }] })).toEqual([]);
    // Malformed extract_text without a fields array must not crash.
    expect(expectedTriggerFields({ steps: [{ type: "extract_text" }] })).toEqual([]);
  });
});

describe("missingSheetFields", () => {
  const MDR_HEADERS = [
    "originating_number",
    "terminating_number",
    "on-net",
    "createtimestamp(utc)",
    "cost",
    "rate",
    "direction",
    "status",
    "message_body"
  ];
  const MDR_ROWS = [
    {
      originating_number: "73339",
      terminating_number: "+16028053377",
      cost: "0.004000",
      message_body: "Your verification code is 482913"
    }
  ];

  it("flags name/email/product as missing from a billing export, but not phone (shape match)", () => {
    expect(
      missingSheetFields(
        ["lead_name", "lead_phone", "lead_email", "product"],
        MDR_HEADERS,
        MDR_ROWS
      )
    ).toEqual(["lead_name", "lead_email", "product"]);
  });

  it("matches fields to columns by meaningful tokens, synonyms, and camelCase", () => {
    const headers = ["full_name", "mobile", "e-mail", "productType"];
    const rows = [{ full_name: "Jane", mobile: "call me", "e-mail": "n/a", productType: "auto" }];
    expect(
      missingSheetFields(["lead_name", "leadPhone", "lead_email", "product"], headers, rows)
    ).toEqual([]);
  });

  it("email value shape satisfies an email field under an unrelated column name", () => {
    expect(
      missingSheetFields(["lead_email"], ["col_a"], [{ col_a: "jane@example.com" }])
    ).toEqual([]);
    expect(missingSheetFields(["lead_email"], ["col_a"], [{ col_a: "not-an-email" }])).toEqual([
      "lead_email"
    ]);
  });

  it("phone shape tolerates formatting characters but NOT decimals", () => {
    expect(
      missingSheetFields(["lead_phone"], ["weird"], [{ weird: "(602) 555-1234" }])
    ).toEqual([]);
    // A billing amount must not read as a phone number.
    expect(missingSheetFields(["lead_phone"], ["cost"], [{ cost: "0.004000" }])).toEqual([
      "lead_phone"
    ]);
  });

  it("stays quiet on fields with only generic tokens", () => {
    expect(missingSheetFields(["details"], ["cost"], [{ cost: "1" }])).toEqual([]);
  });
});

describe("importLeadBacklog", () => {
  it("sends each row as a webhook event: empty cells dropped, default source, drip staggered", async () => {
    const rows = [
      { full_name: "Jane", phone: "+16025551234", notes: "" },
      { full_name: "Bob", phone: "+16025555678", notes: "warm" }
    ];
    const summary = await importLeadBacklog("biz-1", rows, {}, DB as never);

    expect(processWebhookFlowEvent).toHaveBeenNthCalledWith(
      1,
      "biz-1",
      {
        source: DEFAULT_BACKLOG_SOURCE,
        data: { full_name: "Jane", phone: "+16025551234" },
        eventId: 'digest({"full_name":"Jane","phone":"+16025551234"})'
      },
      DB,
      // Owner-initiated import: internal origin, exempt from the webhook
      // tier gate.
      { origin: "internal" }
    );
    // Row 2 releases one default interval (60s) after row 1.
    expect(processWebhookFlowEvent).toHaveBeenNthCalledWith(
      2,
      "biz-1",
      expect.objectContaining({ data: { full_name: "Bob", phone: "+16025555678", notes: "warm" } }),
      DB,
      { origin: "internal", earliestClaimAt: new Date(BASE_MS + 60_000).toISOString() }
    );
    expect(summary).toEqual({
      totalRows: 2,
      enqueued: 2,
      duplicates: 0,
      unmatched: 0,
      skipped: 0,
      held: 0,
      heldMismatches: [],
      errors: [],
      flowsEvaluated: 2,
      rows: [
        { row: 2, status: "enqueued" },
        { row: 3, status: "enqueued", earliestClaimAt: new Date(BASE_MS + 60_000).toISOString() }
      ]
    });
  });

  it("suffixes identical digest-keyed rows so both fire, and regenerates the SAME ids on re-upload", async () => {
    const rows = [{ name: "Twin" }, { name: "Twin" }, { name: "Other" }];
    await importLeadBacklog("biz-1", rows, {}, DB as never);
    const firstIds = processWebhookFlowEvent.mock.calls.map(
      (c) => (c[1] as { eventId: string }).eventId
    );
    expect(firstIds).toEqual([
      'digest({"name":"Twin"})',
      'digest({"name":"Twin"})#1',
      'digest({"name":"Other"})'
    ]);

    // A re-upload of the same sheet produces the same keys in the same order,
    // so every row dedupes against its first import.
    processWebhookFlowEvent.mockClear();
    await importLeadBacklog("biz-1", rows, {}, DB as never);
    const secondIds = processWebhookFlowEvent.mock.calls.map(
      (c) => (c[1] as { eventId: string }).eventId
    );
    expect(secondIds).toEqual(firstIds);
  });

  it("rows sharing an EXPLICIT id are the same lead, no occurrence suffix", async () => {
    const rows: Record<string, string>[] = [
      { lead_id: "L-1", name: "a" },
      { lead_id: "L-1", name: "a-updated" }
    ];
    await importLeadBacklog("biz-1", rows, {}, DB as never);
    const ids = processWebhookFlowEvent.mock.calls.map(
      (c) => (c[1] as { eventId: string }).eventId
    );
    expect(ids).toEqual(["backlog_import:L-1", "backlog_import:L-1"]);
  });

  it("namespaces the row's explicit id column by source, preferring event_id > lead_id > id", async () => {
    const rows: Record<string, string>[] = [
      { event_id: "E-1", lead_id: "L-1", id: "1", name: "a" },
      { lead_id: " L-2 ", name: "b" },
      { id: "3", name: "c" }
    ];
    await importLeadBacklog("biz-1", rows, { source: "  my_sheet  " }, DB as never);
    const eventIds = processWebhookFlowEvent.mock.calls.map((c) => (c[1] as { eventId?: string }).eventId);
    expect(eventIds).toEqual(["my_sheet:E-1", "my_sheet:L-2", "my_sheet:3"]);
    expect(processWebhookFlowEvent.mock.calls[0][1]).toMatchObject({ source: "my_sheet" });
  });

  it("bounds an over-long source label and falls back on a blank one", async () => {
    await importLeadBacklog("biz-1", [{ a: "x" }], { source: `  ${"s".repeat(200)}` }, DB as never);
    expect((processWebhookFlowEvent.mock.calls[0][1] as { source: string }).source).toBe(
      "s".repeat(120)
    );
    await importLeadBacklog("biz-1", [{ a: "x" }], { source: "   " }, DB as never);
    expect((processWebhookFlowEvent.mock.calls[1][1] as { source: string }).source).toBe(
      DEFAULT_BACKLOG_SOURCE
    );
  });

  it("clamps the drip interval (floor, min 0, max 3600) and treats non-finite as the default", async () => {
    const rows = [{ a: "1" }, { a: "2" }];
    await importLeadBacklog("biz-1", rows, { dripIntervalSeconds: 999999 }, DB as never);
    expect(processWebhookFlowEvent.mock.calls[1][3]).toEqual({
      origin: "internal",
      earliestClaimAt: new Date(BASE_MS + 3600_000).toISOString()
    });

    processWebhookFlowEvent.mockClear();
    await importLeadBacklog("biz-1", rows, { dripIntervalSeconds: -5 }, DB as never);
    // Clamped to 0 = all immediate (no earliestClaimAt rides along).
    expect(processWebhookFlowEvent.mock.calls[1][3]).toEqual({ origin: "internal" });

    processWebhookFlowEvent.mockClear();
    await importLeadBacklog("biz-1", rows, { dripIntervalSeconds: Number.NaN }, DB as never);
    expect(processWebhookFlowEvent.mock.calls[1][3]).toEqual({
      origin: "internal",
      earliestClaimAt: new Date(BASE_MS + 60_000).toISOString()
    });

    processWebhookFlowEvent.mockClear();
    await importLeadBacklog("biz-1", rows, { dripIntervalSeconds: 90.9 }, DB as never);
    expect(processWebhookFlowEvent.mock.calls[1][3]).toEqual({
      origin: "internal",
      earliestClaimAt: new Date(BASE_MS + 90_000).toISOString()
    });
  });

  it("classifies duplicate and unmatched rows without stopping the rest", async () => {
    processWebhookFlowEvent
      .mockResolvedValueOnce(DUPLICATE)
      .mockResolvedValueOnce(NO_MATCH)
      .mockResolvedValueOnce(ENQUEUED);
    const summary = await importLeadBacklog(
      "biz-1",
      [{ a: "1" }, { a: "2" }, { a: "3" }],
      { dripIntervalSeconds: 0 },
      DB as never
    );
    expect(summary.enqueued).toBe(1);
    expect(summary.duplicates).toBe(1);
    expect(summary.unmatched).toBe(1);
    expect(summary.rows.map((r) => r.status)).toEqual(["duplicate", "no_match", "enqueued"]);
  });

  it("duplicate/unmatched rows do NOT consume a drip slot, the next new lead fires immediately", async () => {
    processWebhookFlowEvent
      .mockResolvedValueOnce(DUPLICATE)
      .mockResolvedValueOnce(NO_MATCH)
      .mockResolvedValueOnce(ENQUEUED)
      .mockResolvedValueOnce(ENQUEUED);
    await importLeadBacklog(
      "biz-1",
      [{ a: "1" }, { a: "2" }, { a: "3" }, { a: "4" }],
      {},
      DB as never
    );
    // Rows 1-3 were all offered slot 0 (immediate); only row 3's enqueue
    // consumed it, so row 4 gets slot 1.
    expect(processWebhookFlowEvent.mock.calls.map((c) => c[3])).toEqual([
      { origin: "internal" },
      { origin: "internal" },
      { origin: "internal" },
      { origin: "internal", earliestClaimAt: new Date(BASE_MS + 60_000).toISOString() }
    ]);
  });

  it("a row whose enqueue throws is reported and the rest still land (slot unaffected)", async () => {
    processWebhookFlowEvent
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValueOnce(ENQUEUED)
      .mockRejectedValueOnce("weird non-error")
      .mockResolvedValueOnce(ENQUEUED);
    const summary = await importLeadBacklog(
      "biz-1",
      [{ a: "1" }, { a: "2" }, { a: "3" }, { a: "4" }],
      {},
      DB as never
    );
    expect(summary.enqueued).toBe(2);
    expect(summary.errors).toEqual([
      { row: 2, message: "db down" },
      { row: 4, message: "Unexpected error" }
    ]);
    expect(summary.rows.map((r) => r.status)).toEqual([
      "error",
      "enqueued",
      "error",
      "enqueued"
    ]);
    // Failed rows never CONSUME a slot: row 1 was offered slot 0 and failed,
    // so row 2 enqueued at slot 0; row 3 was offered slot 1 and failed, so
    // row 4 re-used slot 1 instead of drifting to slot 2.
    expect(processWebhookFlowEvent.mock.calls.map((c) => c[3])).toEqual([
      { origin: "internal" },
      { origin: "internal" },
      { origin: "internal", earliestClaimAt: new Date(BASE_MS + 60_000).toISOString() },
      { origin: "internal", earliestClaimAt: new Date(BASE_MS + 60_000).toISOString() }
    ]);
  });

  it("skips all-empty rows without consuming a drip slot", async () => {
    const summary = await importLeadBacklog(
      "biz-1",
      [{ a: "1", b: "" }, { a: "", b: "" }, { a: "3" }],
      {},
      DB as never
    );
    expect(processWebhookFlowEvent).toHaveBeenCalledTimes(2);
    // The row AFTER the skip still gets slot 1 (base + 60s), not slot 2.
    expect(processWebhookFlowEvent.mock.calls[1][3]).toEqual({
      origin: "internal",
      earliestClaimAt: new Date(BASE_MS + 60_000).toISOString()
    });
    expect(summary.skipped).toBe(1);
    expect(summary.rows).toEqual([
      { row: 2, status: "enqueued" },
      { row: 3, status: "skipped" },
      { row: 4, status: "enqueued", earliestClaimAt: new Date(BASE_MS + 60_000).toISOString() }
    ]);
  });

  it("records one summary system log for the import", async () => {
    await importLeadBacklog("biz-1", [{ a: "1" }], { source: "sheet" }, DB as never);
    expect(recordSystemLog).toHaveBeenCalledTimes(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        source: "aiflow",
        event: "lead_backlog_import",
        payload: expect.objectContaining({
          source_label: "sheet",
          total_rows: 1,
          enqueued: 1,
          duplicates: 0,
          unmatched: 0,
          skipped: 0,
          flows_evaluated: 2
        })
      }),
      DB
    );
  });

  it("targeted mode enqueues the chosen flow per row (scope, dedupe, drip) and skips trigger matching", async () => {
    enqueueAiFlowRun.mockResolvedValueOnce({ id: "run-1" }).mockResolvedValueOnce(null);
    const summary = await importLeadBacklog(
      "biz-1",
      [
        { name: "Jane", phone: "+16025551234" },
        { lead_id: "L-9", name: "Bob" }
      ],
      { flowId: "flow-target" },
      DB as never
    );

    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
    expect(enqueueAiFlowRun).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        businessId: "biz-1",
        flowId: "flow-target",
        dedupeKey: 'webhook:digest({"name":"Jane","phone":"+16025551234"})',
        trigger: expect.objectContaining({
          channel: "webhook",
          from: "backlog_import",
          windowText: "name: Jane\nphone: +16025551234"
        })
      }),
      DB
    );
    // Row 2: explicit id key, drip slot 1 (row 1 enqueued), null = duplicate.
    expect(enqueueAiFlowRun).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        dedupeKey: "webhook:backlog_import:L-9",
        earliestClaimAt: new Date(BASE_MS + 60_000).toISOString()
      }),
      DB
    );
    expect(summary.enqueued).toBe(1);
    expect(summary.duplicates).toBe(1);
    expect(summary.flowsEvaluated).toBe(1);
    expect(summary.rows.map((r) => r.status)).toEqual(["enqueued", "duplicate"]);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ target_flow_id: "flow-target" })
      }),
      DB
    );
  });

  it("targeted mode normalizes the dedupe key exactly like the webhook path (180-char cap)", async () => {
    const longId = "x".repeat(300);
    await importLeadBacklog(
      "biz-1",
      [{ lead_id: longId, name: "a" }],
      { flowId: "flow-target" },
      DB as never
    );
    const key = (enqueueAiFlowRun.mock.calls[0][0] as { dedupeKey: string }).dedupeKey;
    expect(key).toBe(`webhook:${`backlog_import:${longId}`.slice(0, 180)}`);
  });

  it("targeted mode reports a throwing enqueue as a row error and continues", async () => {
    enqueueAiFlowRun
      .mockRejectedValueOnce(new Error("insert failed"))
      .mockResolvedValueOnce({ id: "run-2" });
    const summary = await importLeadBacklog(
      "biz-1",
      [{ a: "1" }, { a: "2" }],
      { flowId: "flow-target" },
      DB as never
    );
    expect(summary.errors).toEqual([{ row: 2, message: "insert failed" }]);
    expect(summary.rows.map((r) => r.status)).toEqual(["error", "enqueued"]);
  });

  it("uses the default service client when none is injected", async () => {
    defaultClientSpy.mockResolvedValueOnce(DB);
    await importLeadBacklog("biz-1", [{ a: "1" }]);
    expect(defaultClientSpy).toHaveBeenCalledTimes(1);
    expect(processWebhookFlowEvent).toHaveBeenCalledWith(
      "biz-1",
      expect.anything(),
      DB,
      { origin: "internal" }
    );
  });

  it("holds a row whose email matches a customer with a different real phone", async () => {
    // Scripted contacts lookup: Jane's email matches a customer on another
    // number; Bob's email matches nobody.
    const heldDb = {
      from: () => {
        let pattern = "";
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          ilike: (_col: string, pat: string) => {
            pattern = pat;
            return builder;
          },
          limit: () => builder,
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve({
              data: pattern.includes("jane@example.com")
                ? [{ id: "c1", customer_e164: "+15550009999", type: "customer" }]
                : [],
              error: null
            }).then(resolve)
        };
        return builder;
      }
    };
    const rows = [
      { full_name: "Jane", phone: "+16025551234", email: "jane@example.com" },
      { full_name: "Bob", phone: "+16025555678", email: "bob@example.com" }
    ];
    const summary = await importLeadBacklog("biz-1", rows, {}, heldDb as never);

    // The held row never enqueues (no flow run, no text to either number);
    // the clean row enqueues normally and takes the first drip slot.
    expect(processWebhookFlowEvent).toHaveBeenCalledTimes(1);
    expect(processWebhookFlowEvent.mock.calls[0][1]).toMatchObject({
      data: { full_name: "Bob", phone: "+16025555678", email: "bob@example.com" }
    });
    expect(summary).toMatchObject({
      totalRows: 2,
      enqueued: 1,
      held: 1,
      heldMismatches: [
        {
          row: 2,
          contactId: "c1",
          email: "jane@example.com",
          establishedPhone: "+15550009999",
          importedPhone: "+16025551234"
        }
      ]
    });
    expect(summary.rows).toEqual([
      { row: 2, status: "held" },
      { row: 3, status: "enqueued" }
    ]);
    // Item 2: the held row's mismatch is recorded on the established
    // contact; the clean row records nothing.
    expect(recordImportedPhoneMismatch).toHaveBeenCalledTimes(1);
    expect(recordImportedPhoneMismatch).toHaveBeenCalledWith(
      heldDb,
      "biz-1",
      "c1",
      "+16025551234"
    );
  });

  it("records the mismatch even when the record call throws, the row stays held", async () => {
    recordImportedPhoneMismatch.mockRejectedValueOnce(new Error("record down"));
    const heldDb = {
      from: () => {
        let pattern = "";
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          ilike: (_col: string, pat: string) => {
            pattern = pat;
            return builder;
          },
          limit: () => builder,
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve({
              data: pattern.includes("jane@example.com")
                ? [{ id: "c1", customer_e164: "+15550009999", type: "customer" }]
                : [],
              error: null
            }).then(resolve)
        };
        return builder;
      }
    };
    const rows = [
      { full_name: "Jane", phone: "+16025551234", email: "jane@example.com" },
      { full_name: "Bob", phone: "+16025555678", email: "bob@example.com" }
    ];
    const summary = await importLeadBacklog("biz-1", rows, {}, heldDb as never);
    expect(processWebhookFlowEvent).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ totalRows: 2, enqueued: 1, held: 1 });
    expect(summary.rows.map((r) => r.status)).toEqual(["held", "enqueued"]);
  });

  it("records nothing on non-held rows", async () => {
    const rows = [{ full_name: "Jane", phone: "+16025551234", email: "jane@example.com" }];
    const summary = await importLeadBacklog("biz-1", rows, {}, DB as never);
    expect(summary).toMatchObject({ totalRows: 1, enqueued: 1, held: 0 });
    expect(recordImportedPhoneMismatch).not.toHaveBeenCalled();
    expect(upsertContactIdentity).not.toHaveBeenCalled();
  });

  /** Scripted contacts lookup keyed by the ilike pattern's email. */
  function scriptedContactsDb(
    match: (emailPattern: string) => Array<{ id?: string; customer_e164?: string; type?: string }>
  ) {
    return {
      from: () => {
        let pattern = "";
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          ilike: (_col: string, pat: string) => {
            pattern = pat;
            return builder;
          },
          limit: () => builder,
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve({ data: match(pattern), error: null }).then(resolve)
        };
        return builder;
      }
    };
  }

  it("promotes an email-keyed placeholder onto the row phone before enqueue (item 1)", async () => {
    const db = scriptedContactsDb((pattern) =>
      pattern.includes("jane@example.com")
        ? [{ id: "c1", customer_e164: "email:jane@example.com", type: "customer" }]
        : []
    );
    const rows = [{ full_name: "Jane", phone: "+16025551234", email: "jane@example.com" }];
    const summary = await importLeadBacklog("biz-1", rows, {}, db as never);

    expect(upsertContactIdentity).toHaveBeenCalledTimes(1);
    expect(upsertContactIdentity).toHaveBeenCalledWith(db, "biz-1", {
      key: "+16025551234",
      email: "jane@example.com",
      patch: { updated_at: new Date(BASE_MS).toISOString() },
      insert: { email: "jane@example.com" }
    });
    expect(recordImportedPhoneMismatch).not.toHaveBeenCalled();
    expect(processWebhookFlowEvent).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ totalRows: 1, enqueued: 1, held: 0 });
    expect(summary.rows).toEqual([{ row: 2, status: "enqueued" }]);
  });

  it("does NOT promote when the email matches no contact", async () => {
    const db = scriptedContactsDb(() => []);
    const rows = [{ full_name: "Jane", phone: "+16025551234", email: "jane@example.com" }];
    const summary = await importLeadBacklog("biz-1", rows, {}, db as never);
    expect(upsertContactIdentity).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ totalRows: 1, enqueued: 1, held: 0 });
  });

  it("does NOT promote when the email matches two contacts", async () => {
    const db = scriptedContactsDb((pattern) =>
      pattern.includes("jane@example.com")
        ? [
            { id: "c1", customer_e164: "email:jane@example.com", type: "customer" },
            { id: "c2", customer_e164: "email:jane@example.com", type: "customer" }
          ]
        : []
    );
    const rows = [{ full_name: "Jane", phone: "+16025551234", email: "jane@example.com" }];
    const summary = await importLeadBacklog("biz-1", rows, {}, db as never);
    expect(upsertContactIdentity).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ totalRows: 1, enqueued: 1, held: 0 });
  });

  it("does NOT promote a phone-keyed mismatch, the row stays held (item 1 + 2)", async () => {
    const db = scriptedContactsDb((pattern) =>
      pattern.includes("jane@example.com")
        ? [{ id: "c1", customer_e164: "+15550009999", type: "customer" }]
        : []
    );
    const rows = [{ full_name: "Jane", phone: "+16025551234", email: "jane@example.com" }];
    const summary = await importLeadBacklog("biz-1", rows, {}, db as never);
    expect(upsertContactIdentity).not.toHaveBeenCalled();
    expect(recordImportedPhoneMismatch).toHaveBeenCalledTimes(1);
    expect(recordImportedPhoneMismatch).toHaveBeenCalledWith(db, "biz-1", "c1", "+16025551234");
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ totalRows: 1, enqueued: 0, held: 1 });
    expect(summary.rows).toEqual([{ row: 2, status: "held" }]);
  });

  it("a failing promote is fail-open, the row still enqueues", async () => {
    upsertContactIdentity.mockRejectedValueOnce(new Error("promote down"));
    const db = scriptedContactsDb((pattern) =>
      pattern.includes("jane@example.com")
        ? [{ id: "c1", customer_e164: "email:jane@example.com", type: "customer" }]
        : []
    );
    const rows = [{ full_name: "Jane", phone: "+16025551234", email: "jane@example.com" }];
    const summary = await importLeadBacklog("biz-1", rows, {}, db as never);
    expect(upsertContactIdentity).toHaveBeenCalledTimes(1);
    expect(processWebhookFlowEvent).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ totalRows: 1, enqueued: 1, held: 0 });
  });

  it("refuses an over-long E.164 row phone (item 7, shared normalizer 15-digit max)", async () => {
    // 16 digits: the old local normalizer accepted any +-prefixed run of
    // 7+ digits and would have held this row on the email match; the
    // shared normalizeE164 refuses it, so the row enqueues as before.
    const db = scriptedContactsDb((pattern) =>
      pattern.includes("jane@example.com")
        ? [{ id: "c1", customer_e164: "+15550009999", type: "customer" }]
        : []
    );
    const rows = [{ full_name: "Jane", phone: "+1234567890123456", email: "jane@example.com" }];
    const summary = await importLeadBacklog("biz-1", rows, {}, db as never);
    expect(processWebhookFlowEvent).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ totalRows: 1, enqueued: 1, held: 0 });
    expect(upsertContactIdentity).not.toHaveBeenCalled();
    expect(recordImportedPhoneMismatch).not.toHaveBeenCalled();
  });

  it("refuses a bare 7-digit row phone (item 7, shared normalizer)", async () => {
    const db = scriptedContactsDb((pattern) =>
      pattern.includes("jane@example.com")
        ? [{ id: "c1", customer_e164: "+15550009999", type: "customer" }]
        : []
    );
    const rows = [{ full_name: "Jane", phone: "5551234", email: "jane@example.com" }];
    const summary = await importLeadBacklog("biz-1", rows, {}, db as never);
    expect(processWebhookFlowEvent).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ totalRows: 1, enqueued: 1, held: 0 });
    expect(upsertContactIdentity).not.toHaveBeenCalled();
    expect(recordImportedPhoneMismatch).not.toHaveBeenCalled();
  });

  it("enqueues normally when the mismatch lookup cannot run (fail-open)", async () => {
    // The shared fake DB has no `from` method: the lookup throws, the row
    // still enqueues exactly as it did before the hold existed.
    const rows = [{ full_name: "Jane", phone: "+16025551234", email: "jane@example.com" }];
    const summary = await importLeadBacklog("biz-1", rows, {}, DB as never);
    expect(processWebhookFlowEvent).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ totalRows: 1, enqueued: 1, held: 0 });
    expect(summary.rows).toEqual([{ row: 2, status: "enqueued" }]);
  });

  it("normalizes international and unusable row phones before the hold lookup", async () => {
    // Scripted contacts lookup: no email matches, so nothing is held. The
    // point is the phone normalization feeding the lookup: an international
    // number keeps its + prefix, a too-short number is unusable (no lookup
    // match is possible either way, so both rows enqueue).
    const lookupDb = {
      from: () => {
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          ilike: () => builder,
          limit: () => builder,
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve({ data: [], error: null }).then(resolve)
        };
        return builder;
      }
    };
    const rows = [
      { full_name: "Intl", phone: "+442071234567", email: "intl@example.com" },
      { full_name: "Short", phone: "12345", email: "short@example.com" }
    ];
    const summary = await importLeadBacklog("biz-1", rows, {}, lookupDb as never);
    expect(processWebhookFlowEvent).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ totalRows: 2, enqueued: 2, held: 0 });
    expect(summary.rows).toEqual([
      { row: 2, status: "enqueued" },
      { row: 3, status: "enqueued", earliestClaimAt: new Date(BASE_MS + 60_000).toISOString() }
    ]);
  });

  it("holds only a real mismatch: same phone, short-code contact, and lookup errors all enqueue", async () => {
    // Pattern-based contacts lookup: a 10-digit US number normalizes to
    // +1, a lookup error fails open, the same phone is not a mismatch, and
    // a short-code contact has no real phone to conflict with.
    const lookupDb = {
      from: () => {
        let pattern = "";
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          ilike: (_col: string, pat: string) => {
            pattern = pat;
            return builder;
          },
          limit: () => builder,
          then: (resolve: (v: unknown) => unknown) => {
            if (pattern.includes("err@example.com")) {
              return Promise.resolve({ data: null, error: { message: "down" } }).then(resolve);
            }
            if (pattern.includes("nullpage@example.com")) {
              return Promise.resolve({ data: null, error: null }).then(resolve);
            }
            if (pattern.includes("nullkey@example.com")) {
              return Promise.resolve({
                data: [{ id: "c3", customer_e164: undefined, type: "customer" }],
                error: null
              }).then(resolve);
            }
            if (pattern.includes("same@example.com")) {
              return Promise.resolve({
                data: [{ id: "c1", customer_e164: "+16025552222", type: "customer" }],
                error: null
              }).then(resolve);
            }
            if (pattern.includes("shortcode@example.com")) {
              return Promise.resolve({
                data: [{ id: "c2", customer_e164: "73339", type: "customer" }],
                error: null
              }).then(resolve);
            }
            return Promise.resolve({ data: [], error: null }).then(resolve);
          }
        };
        return builder;
      }
    };
    const rows = [
      { full_name: "Ten", phone: "6025551234", email: "ten@example.com" },
      { full_name: "Err", phone: "+16025551111", email: "err@example.com" },
      { full_name: "Null", phone: "+16025554444", email: "nullpage@example.com" },
      { full_name: "NullKey", phone: "+16025555555", email: "nullkey@example.com" },
      { full_name: "Same", phone: "+16025552222", email: "same@example.com" },
      { full_name: "Code", phone: "+16025553333", email: "shortcode@example.com" }
    ];
    const summary = await importLeadBacklog("biz-1", rows, {}, lookupDb as never);
    expect(processWebhookFlowEvent).toHaveBeenCalledTimes(6);
    expect(summary).toMatchObject({ totalRows: 6, enqueued: 6, held: 0, heldMismatches: [] });
    expect(summary.rows.map((r) => r.status)).toEqual([
      "enqueued",
      "enqueued",
      "enqueued",
      "enqueued",
      "enqueued",
      "enqueued"
    ]);
  });
});
