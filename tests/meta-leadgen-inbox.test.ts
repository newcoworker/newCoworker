/**
 * Meta leadgen inbox: record before Graph, retry transient failures,
 * hold leads across reconnect, and log the ones that will not recover.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const rateLimitMock = vi.fn((..._args: unknown[]) => ({ success: true }));
vi.mock("@/lib/rate-limit", () => ({
  rateLimit: (...args: unknown[]) => rateLimitMock(...args)
}));

const insertMock = vi.fn();
const claimMock = vi.fn();
const updateMock = vi.fn();
const listDueMock = vi.fn();
const reclaimMock = vi.fn();
vi.mock("@/lib/db/meta-leadgen-inbox", () => ({
  insertMetaLeadgenReceipt: (...args: unknown[]) => insertMock(...args),
  claimMetaLeadgenInboxRow: (...args: unknown[]) => claimMock(...args),
  updateMetaLeadgenInboxRow: (...args: unknown[]) => updateMock(...args),
  listDueMetaLeadgenInbox: (...args: unknown[]) => listDueMock(...args),
  reclaimStaleMetaLeadgenClaims: (...args: unknown[]) => reclaimMock(...args)
}));

const getConnectionMock = vi.fn();
vi.mock("@/lib/db/meta-connections", () => ({
  getMetaConnectionByPageId: (...args: unknown[]) => getConnectionMock(...args)
}));

const recordSystemLogMock = vi.fn();
vi.mock("@/lib/db/system-logs", () => ({
  recordSystemLog: (...args: unknown[]) => recordSystemLogMock(...args)
}));

const flowMock = vi.fn();
vi.mock("@/lib/ai-flows/webhook-events", () => ({
  processWebhookFlowEvent: (...args: unknown[]) => flowMock(...args)
}));

const fetchLeadMock = vi.fn();
vi.mock("@/lib/meta/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/meta/client")>();
  return {
    ...actual,
    fetchLead: (...args: unknown[]) => fetchLeadMock(...args)
  };
});

const reportMock = vi.fn();
const clearMock = vi.fn();
vi.mock("@/lib/meta/token-health", () => ({
  reportMetaCallFailure: (...args: unknown[]) => reportMock(...args),
  clearMetaTokenInvalid: (...args: unknown[]) => clearMock(...args)
}));

import { MetaApiError } from "@/lib/meta/client";
import type { MetaLeadgenInboxRow } from "@/lib/db/meta-leadgen-inbox";
import { drainMetaLeadgenInbox, ingestMetaLeadgenEvent } from "@/lib/meta/leadgen-inbox";

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-10-07T12:00:00.000Z";
const EVENT = { pageId: "p1", leadgenId: "lg-1", formId: "form-1" };

const READY = {
  id: "mc-1",
  business_id: BIZ,
  pageToken: "page-tok",
  page_id: "p1",
  page_name: "Truly Insurance",
  label: "Main Page",
  status: "active" as const,
  is_active: true,
  needs_reauth: false
};

const LEAD = {
  id: "lg-1",
  createdTime: "2026-07-14T00:00:00+0000",
  formId: "form-1",
  adId: "ad-1",
  platform: "ig",
  fields: { full_name: "Jane Doe", email: "j@x.com" }
};

function pendingRow(over: Partial<MetaLeadgenInboxRow> = {}): MetaLeadgenInboxRow {
  return {
    id: "row-1",
    leadgen_id: "lg-1",
    page_id: "p1",
    form_id: "form-1",
    business_id: null,
    received_at: NOW,
    status: "pending",
    attempts: 0,
    last_error: null,
    next_attempt_at: NOW,
    claimed_at: null,
    processed_at: null,
    ...over
  };
}

function stage(row: MetaLeadgenInboxRow, inserted = true) {
  insertMock.mockResolvedValue({ ok: true, row, inserted });
  claimMock.mockResolvedValue({ ...row, status: "processing" });
}

function lastUpdate(): Record<string, unknown> {
  const call = updateMock.mock.calls.at(-1) as [string, Record<string, unknown>];
  return call[1];
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  rateLimitMock.mockReset().mockReturnValue({ success: true });
  insertMock.mockReset();
  claimMock.mockReset();
  updateMock.mockReset().mockResolvedValue(undefined);
  listDueMock.mockReset().mockResolvedValue([]);
  reclaimMock.mockReset().mockResolvedValue(undefined);
  getConnectionMock.mockReset().mockResolvedValue(READY);
  recordSystemLogMock.mockReset().mockResolvedValue(undefined);
  flowMock.mockReset().mockResolvedValue({ enqueued: 1, flowsMatched: 1 });
  fetchLeadMock.mockReset().mockResolvedValue(LEAD);
  reportMock.mockReset().mockResolvedValue(false);
  clearMock.mockReset().mockResolvedValue(undefined);
  stage(pendingRow());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ingestMetaLeadgenEvent", () => {
  it("stores the lead before the Graph fetch, then starts the flow", async () => {
    const order: string[] = [];
    insertMock.mockImplementation(async () => {
      order.push("insert");
      return { ok: true, row: pendingRow(), inserted: true };
    });
    fetchLeadMock.mockImplementation(async () => {
      order.push("fetch");
      return LEAD;
    });

    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("processed");
    expect(order).toEqual(["insert", "fetch"]);
    expect(insertMock).toHaveBeenCalledWith({
      leadgenId: "lg-1",
      pageId: "p1",
      formId: "form-1"
    });
    expect(fetchLeadMock).toHaveBeenCalledWith("lg-1", "page-tok");
    expect(flowMock).toHaveBeenCalledWith(BIZ, {
      source: "facebook_lead_ads",
      eventId: "lg-1",
      data: {
        full_name: "Jane Doe",
        email: "j@x.com",
        leadgen_id: "lg-1",
        form_id: "form-1",
        ad_id: "ad-1",
        created_time: "2026-07-14T00:00:00+0000",
        platform: "ig",
        page_id: "p1",
        page_name: "Truly Insurance",
        connection_label: "Main Page"
      }
    });
    expect(lastUpdate()).toMatchObject({
      status: "processed",
      business_id: BIZ,
      form_id: "form-1",
      last_error: null
    });
    expect(clearMock).toHaveBeenCalledWith(BIZ, "mc-1");
    expect(recordSystemLogMock).not.toHaveBeenCalled();
  });

  it("falls back to the Page id for page_name when the connection has no name, and omits the label", async () => {
    getConnectionMock.mockResolvedValue({ ...READY, page_name: null, label: null });
    await ingestMetaLeadgenEvent(EVENT);
    const data = flowMock.mock.calls[0][1].data as Record<string, unknown>;
    expect(data.page_id).toBe("p1");
    // The Page id is the fallback name, so a flow can still filter by it.
    expect(data.page_name).toBe("p1");
    expect(data).not.toHaveProperty("connection_label");
  });

  it("omits null lead metadata and backfills a missing form id from Graph", async () => {
    stage(pendingRow({ form_id: null }));
    fetchLeadMock.mockResolvedValue({
      ...LEAD,
      formId: "form-from-graph",
      adId: null,
      createdTime: null,
      platform: null
    });
    flowMock.mockResolvedValue({ enqueued: 0, flowsMatched: 0 });

    await ingestMetaLeadgenEvent(EVENT);
    const data = flowMock.mock.calls[0][1].data as Record<string, unknown>;
    expect(data).not.toHaveProperty("ad_id");
    expect(data).not.toHaveProperty("created_time");
    expect(data).not.toHaveProperty("platform");
    expect(data.form_id).toBe("form-from-graph");
    expect(lastUpdate().form_id).toBe("form-from-graph");
  });

  it("stores a null form id when neither side had one", async () => {
    stage(pendingRow({ form_id: null }));
    fetchLeadMock.mockResolvedValue({
      ...LEAD,
      formId: null,
      adId: null,
      createdTime: null,
      platform: null,
      fields: {}
    });
    await ingestMetaLeadgenEvent({ ...EVENT, formId: null });
    expect(flowMock.mock.calls[0][1].data).not.toHaveProperty("form_id");
    expect(lastUpdate().form_id).toBeNull();
  });

  it("still reports processed when the success write does not land", async () => {
    updateMock.mockRejectedValue(new Error("mark down"));
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("processed");
    expect(flowMock).toHaveBeenCalledTimes(1);
    expect(recordSystemLogMock).not.toHaveBeenCalled();
  });

  it("does not fetch a lead that is already processed, failed, or in flight", async () => {
    stage(pendingRow({ status: "processed" }), false);
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("processed");

    stage(pendingRow({ status: "failed" }), false);
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("failed");

    stage(pendingRow({ status: "processing" }), false);
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");

    expect(fetchLeadMock).not.toHaveBeenCalled();
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
  });

  it("leaves a rate-limited inline attempt on the row for the drain", async () => {
    rateLimitMock.mockReturnValue({ success: false });
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");
    expect(claimMock).not.toHaveBeenCalled();
    expect(fetchLeadMock).not.toHaveBeenCalled();
    expect(rateLimitMock).toHaveBeenCalledWith("meta-leadgen:p1", {
      interval: 60_000,
      maxRequests: 240
    });
  });

  it("answers unrecorded when the receipt cannot be stored", async () => {
    insertMock.mockRejectedValue(new Error("insert down"));
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("unrecorded");

    insertMock.mockResolvedValue({ ok: false, error: "connection reset" });
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("unrecorded");
    expect(fetchLeadMock).not.toHaveBeenCalled();
  });

  it("defers when the claim loses or the claim write fails", async () => {
    claimMock.mockResolvedValue(null);
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");

    claimMock.mockRejectedValue(new Error("claim down"));
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");
    expect(fetchLeadMock).not.toHaveBeenCalled();
  });

  it("retries a connection lookup failure without burning an attempt", async () => {
    getConnectionMock.mockRejectedValue(new Error("db down"));
    updateMock.mockRejectedValueOnce("update string");
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");
    expect(fetchLeadMock).not.toHaveBeenCalled();
    expect(reportMock).not.toHaveBeenCalled();

    updateMock.mockResolvedValue(undefined);
    getConnectionMock.mockRejectedValue(new Error("db down"));
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");
    expect(lastUpdate()).toMatchObject({
      status: "pending",
      last_error: "db down",
      next_attempt_at: "2026-10-07T12:01:00.000Z"
    });
    expect(lastUpdate()).not.toHaveProperty("attempts");
  });

  it("holds a lead while the connection needs reconnect, has no token, or is not active", async () => {
    getConnectionMock.mockResolvedValue({ ...READY, needs_reauth: true, is_active: false });
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");
    expect(lastUpdate()).toMatchObject({
      status: "awaiting_reauth",
      last_error: "Meta connection needs reconnect",
      business_id: BIZ,
      next_attempt_at: "2026-10-07T12:01:00.000Z"
    });
    expect(fetchLeadMock).not.toHaveBeenCalled();

    getConnectionMock.mockResolvedValue({ ...READY, pageToken: null });
    await ingestMetaLeadgenEvent(EVENT);
    expect(lastUpdate().last_error).toBe("Meta connection has no page token");

    getConnectionMock.mockResolvedValue({ ...READY, status: "pending" });
    await ingestMetaLeadgenEvent(EVENT);
    expect(lastUpdate()).toMatchObject({
      status: "awaiting_reauth",
      last_error: "Meta connection is not active"
    });
  });

  it("holds a paused connection without calling it a reconnect", async () => {
    getConnectionMock.mockResolvedValue({ ...READY, is_active: false });
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");
    expect(lastUpdate()).toMatchObject({
      status: "pending",
      last_error: "Meta connection is paused",
      next_attempt_at: "2026-10-07T12:05:00.000Z",
      business_id: BIZ
    });
    expect(fetchLeadMock).not.toHaveBeenCalled();
  });

  it("fails a hold that outlasted the window", async () => {
    const old = "2026-09-06T12:00:00.000Z";
    stage(pendingRow({ received_at: old }));
    getConnectionMock.mockResolvedValue({ ...READY, needs_reauth: true });
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("failed");
    expect(recordSystemLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        source: "meta",
        level: "error",
        event: "meta_leadgen_failed",
        payload: expect.objectContaining({ leadgen_id: "lg-1", page_id: "p1", form_id: "form-1" })
      })
    );
    expect(recordSystemLogMock.mock.calls[0][0].message).toContain("reconnect");

    recordSystemLogMock.mockClear();
    getConnectionMock.mockResolvedValue({ ...READY, is_active: false });
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("failed");
    expect(recordSystemLogMock.mock.calls[0][0].message).toContain("paused");
  });

  it("retries an unknown page, then logs it once the attempts are used up", async () => {
    getConnectionMock.mockResolvedValue(null);
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");
    expect(lastUpdate()).toMatchObject({
      status: "pending",
      attempts: 1,
      last_error: "no Meta connection for this page",
      next_attempt_at: "2026-10-07T12:01:00.000Z"
    });
    expect(recordSystemLogMock).not.toHaveBeenCalled();

    stage(pendingRow({ attempts: 23 }));
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("failed");
    expect(lastUpdate()).toMatchObject({ status: "failed", attempts: 24 });
    expect(recordSystemLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: null, level: "error", event: "meta_leadgen_failed" })
    );
  });

  it("retries transient Graph failures with backoff, and caps the wait at an hour", async () => {
    const cases: Array<{ err: unknown; label: string }> = [
      { err: new Error("graph 500"), label: "plain error" },
      { err: "string failure", label: "string" },
      { err: new MetaApiError("upstream_timeout", "timed out"), label: "timeout" },
      { err: new MetaApiError("upstream_unreachable", "unreachable"), label: "unreachable" },
      { err: new MetaApiError("request_failed", "rate", 429), label: "429" },
      { err: new MetaApiError("request_failed", "server", 500), label: "500" },
      { err: new MetaApiError("request_failed", "slow down", 400, 4), label: "code 4" },
      { err: new MetaApiError("request_failed", "not ready", 400, 100), label: "code 100" },
      { err: new MetaApiError("request_failed", "no status"), label: "no status" },
      { err: new MetaApiError("request_failed", "weird ok", 200), label: "status 200" }
    ];
    for (const { err } of cases) {
      updateMock.mockClear();
      fetchLeadMock.mockRejectedValueOnce(err);
      expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");
      expect(lastUpdate()).toMatchObject({ status: "pending", attempts: 1 });
    }
    expect(clearMock).not.toHaveBeenCalled();
    expect(reportMock).toHaveBeenCalled();

    const long = "x".repeat(3000);
    fetchLeadMock.mockRejectedValueOnce(new Error(long));
    await ingestMetaLeadgenEvent(EVENT);
    expect(String(lastUpdate().last_error)).toHaveLength(2000);

    stage(pendingRow({ attempts: 7 }));
    fetchLeadMock.mockRejectedValueOnce(new Error("again"));
    await ingestMetaLeadgenEvent(EVENT);
    expect(lastUpdate()).toMatchObject({
      attempts: 8,
      next_attempt_at: "2026-10-07T13:00:00.000Z"
    });
  });

  it("parks a dead token without burning the attempt budget", async () => {
    const err = new MetaApiError("request_failed", "session expired", 400, 190);
    fetchLeadMock.mockRejectedValue(err);
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");
    expect(lastUpdate()).toMatchObject({
      status: "awaiting_reauth",
      business_id: BIZ
    });
    expect(lastUpdate()).not.toHaveProperty("attempts");
    expect(reportMock).toHaveBeenCalledWith(BIZ, err, {
      surface: "lead_fetch",
      connectionId: "mc-1"
    });
    expect(clearMock).not.toHaveBeenCalled();
    expect(recordSystemLogMock).not.toHaveBeenCalled();
  });

  it("logs a permanent Graph refusal on the first try", async () => {
    fetchLeadMock.mockRejectedValue(new MetaApiError("request_failed", "denied", 400, 10));
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("failed");
    expect(lastUpdate()).toMatchObject({ status: "failed", attempts: 1, last_error: "denied" });
    expect(recordSystemLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", businessId: BIZ, event: "meta_leadgen_failed" })
    );
  });

  it("logs a transient failure once the attempt budget is used up", async () => {
    stage(pendingRow({ attempts: 23, business_id: BIZ }));
    fetchLeadMock.mockRejectedValue(new Error("still down"));
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("failed");
    expect(lastUpdate()).toMatchObject({ status: "failed", attempts: 24 });
    expect(recordSystemLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", businessId: BIZ })
    );
  });

  it("does not log a terminal failure the row update could not store", async () => {
    fetchLeadMock.mockRejectedValue(new MetaApiError("request_failed", "denied", 400, 10));
    updateMock.mockRejectedValue(new Error("update down"));
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("deferred");
    expect(recordSystemLogMock).not.toHaveBeenCalled();
  });

  it("fails a starter-plan lead without paging it as an outage", async () => {
    flowMock.mockResolvedValue({ enqueued: 0, flowsMatched: 0, tierBlocked: true });
    expect(await ingestMetaLeadgenEvent(EVENT)).toBe("failed");
    expect(clearMock).toHaveBeenCalledWith(BIZ, "mc-1");
    expect(lastUpdate()).toMatchObject({ status: "failed", attempts: 0 });
    expect(recordSystemLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        event: "meta_leadgen_failed",
        message: expect.stringContaining("Standard plan")
      })
    );
  });
});

describe("drainMetaLeadgenInbox", () => {
  it("reclaims stale claims and works the due rows", async () => {
    const ok = pendingRow({ id: "r-ok", leadgen_id: "lg-ok", page_id: "p-ok" });
    const reauth = pendingRow({ id: "r-re", leadgen_id: "lg-re", page_id: "p-re" });
    const gone = pendingRow({
      id: "r-gone",
      leadgen_id: "lg-gone",
      page_id: "p-gone",
      attempts: 23
    });
    const graph = pendingRow({ id: "r-graph", leadgen_id: "lg-graph", page_id: "p-graph" });
    const lost = pendingRow({ id: "r-lost", leadgen_id: "lg-lost", page_id: "p-lost" });
    listDueMock.mockResolvedValue([ok, reauth, gone, graph, lost]);
    claimMock.mockImplementation(async (id: string) => {
      const row = [ok, reauth, gone, graph].find((item) => item.id === id);
      return row ? { ...row, status: "processing" } : null;
    });
    getConnectionMock.mockImplementation(async (pageId: string) => {
      if (pageId === "p-ok" || pageId === "p-graph") return READY;
      if (pageId === "p-re") return { ...READY, needs_reauth: true };
      return null;
    });
    fetchLeadMock.mockImplementation(async (id: string) => {
      if (id === "lg-graph") throw new Error("graph 500");
      return { ...LEAD, id, formId: null, adId: null, createdTime: null, platform: null };
    });

    const summary = await drainMetaLeadgenInbox();
    expect(reclaimMock).toHaveBeenCalledWith(
      new Date(Date.parse(NOW) - 10 * 60 * 1000).toISOString()
    );
    expect(listDueMock).toHaveBeenCalledWith(2);
    expect(summary).toMatchObject({
      claimed: 4,
      processed: 1,
      held: 1,
      failed: 1,
      deferred: 1
    });
    expect(summary.errors).toEqual([
      "leadgen lg-gone on page p-gone was not processed: no Meta connection for this page"
    ]);
  });

  it("returns an empty summary when nothing is due", async () => {
    const summary = await drainMetaLeadgenInbox();
    expect(summary).toEqual({
      claimed: 0,
      processed: 0,
      deferred: 0,
      failed: 0,
      held: 0,
      errors: []
    });
    expect(claimMock).not.toHaveBeenCalled();
  });

  it("keeps going when reclaim fails, and surfaces a batch read failure", async () => {
    reclaimMock.mockRejectedValueOnce(new Error("reclaim down"));
    await drainMetaLeadgenInbox();
    expect(listDueMock).toHaveBeenCalledTimes(1);

    listDueMock.mockRejectedValueOnce("list down");
    const summary = await drainMetaLeadgenInbox();
    expect(summary.errors).toEqual(["list down"]);
    expect(summary.claimed).toBe(0);
  });
});
