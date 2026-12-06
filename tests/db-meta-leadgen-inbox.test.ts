/**
 * meta_leadgen_inbox persistence: insert-once on leadgen_id, claim, due
 * scan, and stale-claim reclaim.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));

import {
  claimMetaLeadgenInboxRow,
  getMetaLeadgenInboxRowByLeadgenId,
  insertMetaLeadgenReceipt,
  listDueMetaLeadgenInbox,
  reclaimStaleMetaLeadgenClaims,
  updateMetaLeadgenInboxRow
} from "@/lib/db/meta-leadgen-inbox";

type Result = { data: unknown; error: { code?: string; message: string } | null };

function makeDb(results: Result[]) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let i = 0;
  const from = () => {
    const result = results[i++] ?? { data: null, error: null };
    const self: unknown = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === "then") {
            return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              Promise.resolve(result).then(resolve, reject);
          }
          return (...args: unknown[]) => {
            calls.push({ method: String(prop), args });
            return self;
          };
        }
      }
    );
    return self;
  };
  return { db: { from } as never, calls };
}

const ROW = {
  id: "row-1",
  leadgen_id: "lg-1",
  page_id: "p1",
  form_id: null,
  business_id: null,
  received_at: "2026-10-07T12:00:00.000Z",
  status: "pending",
  attempts: 0,
  last_error: null,
  next_attempt_at: "2026-10-07T12:00:00.000Z",
  claimed_at: null,
  processed_at: null
};

beforeEach(() => {
  defaultClientSpy.mockReset();
});

describe("insertMetaLeadgenReceipt", () => {
  it("inserts a pending receipt", async () => {
    const { db, calls } = makeDb([{ data: ROW, error: null }]);
    const result = await insertMetaLeadgenReceipt(
      { leadgenId: "lg-1", pageId: "p1", formId: null },
      db
    );
    expect(result).toEqual({ ok: true, row: ROW, inserted: true });
    const insert = calls.find((c) => c.method === "insert");
    expect(insert?.args[0]).toMatchObject({
      leadgen_id: "lg-1",
      page_id: "p1",
      form_id: null,
      status: "pending",
      attempts: 0
    });
  });

  it("treats a missing insert payload as not stored", async () => {
    const { db } = makeDb([{ data: null, error: null }]);
    expect(
      await insertMetaLeadgenReceipt({ leadgenId: "lg-1", pageId: "p1", formId: "f" }, db)
    ).toEqual({ ok: false, error: "insert returned no row" });
  });

  it("returns the existing row when leadgen_id is already stored", async () => {
    const { db, calls } = makeDb([
      { data: null, error: { code: "23505", message: "duplicate key" } },
      { data: { ...ROW, status: "processed" }, error: null }
    ]);
    const result = await insertMetaLeadgenReceipt(
      { leadgenId: "lg-1", pageId: "p1", formId: "f" },
      db
    );
    expect(result).toEqual({
      ok: true,
      row: { ...ROW, status: "processed" },
      inserted: false
    });
    expect(calls.some((c) => c.method === "eq" && c.args[0] === "leadgen_id")).toBe(true);
  });

  it("reports a duplicate that cannot be re-read", async () => {
    const missing = makeDb([
      { data: null, error: { code: "23505", message: "duplicate key" } },
      { data: null, error: null }
    ]);
    expect(
      await insertMetaLeadgenReceipt({ leadgenId: "lg-1", pageId: "p1", formId: null }, missing.db)
    ).toEqual({ ok: false, error: "duplicate leadgen_id had no row" });

    const broken = makeDb([
      { data: null, error: { code: "23505", message: "duplicate key" } },
      { data: null, error: { message: "read down" } }
    ]);
    expect(
      await insertMetaLeadgenReceipt({ leadgenId: "lg-1", pageId: "p1", formId: null }, broken.db)
    ).toEqual({ ok: false, error: "read down" });
  });

  it("returns ok false on any other database error", async () => {
    const { db } = makeDb([{ data: null, error: { message: "connection reset" } }]);
    expect(
      await insertMetaLeadgenReceipt({ leadgenId: "lg-1", pageId: "p1", formId: null }, db)
    ).toEqual({ ok: false, error: "connection reset" });
  });

  it("falls back to the service client", async () => {
    const { db } = makeDb([{ data: ROW, error: null }]);
    defaultClientSpy.mockResolvedValue(db);
    const result = await insertMetaLeadgenReceipt({
      leadgenId: "lg-1",
      pageId: "p1",
      formId: null
    });
    expect(result.ok).toBe(true);
    expect(defaultClientSpy).toHaveBeenCalledTimes(1);
  });
});

describe("claim, update, list, and reclaim", () => {
  it("claims a pending or awaiting_reauth row", async () => {
    const claimed = { ...ROW, status: "processing" };
    const { db, calls } = makeDb([{ data: claimed, error: null }]);
    expect(await claimMetaLeadgenInboxRow("row-1", db)).toEqual(claimed);
    expect(calls.find((c) => c.method === "eq")?.args).toEqual(["id", "row-1"]);
    expect(calls.find((c) => c.method === "in")?.args).toEqual([
      "status",
      ["pending", "awaiting_reauth"]
    ]);
  });

  it("returns null when the claim matches nothing and throws on error", async () => {
    const empty = makeDb([{ data: null, error: null }]);
    expect(await claimMetaLeadgenInboxRow("row-1", empty.db)).toBeNull();

    const broken = makeDb([{ data: null, error: { message: "claim down" } }]);
    await expect(claimMetaLeadgenInboxRow("row-1", broken.db)).rejects.toThrow(/claim down/);
  });

  it("updates a row and throws on error", async () => {
    const ok = makeDb([{ data: null, error: null }]);
    await updateMetaLeadgenInboxRow("row-1", { status: "processed" }, ok.db);
    expect(ok.calls.find((c) => c.method === "update")?.args[0]).toEqual({
      status: "processed"
    });

    const broken = makeDb([{ data: null, error: { message: "write down" } }]);
    await expect(
      updateMetaLeadgenInboxRow("row-1", { status: "failed" }, broken.db)
    ).rejects.toThrow(/write down/);
  });

  it("lists due rows and treats a null payload as empty", async () => {
    const listed = makeDb([{ data: [ROW], error: null }]);
    expect(await listDueMetaLeadgenInbox(2, listed.db)).toEqual([ROW]);
    expect(listed.calls.find((c) => c.method === "limit")?.args).toEqual([2]);
    expect(listed.calls.find((c) => c.method === "in")?.args[0]).toBe("status");

    const empty = makeDb([{ data: null, error: null }]);
    expect(await listDueMetaLeadgenInbox(2, empty.db)).toEqual([]);

    const broken = makeDb([{ data: null, error: { message: "list down" } }]);
    await expect(listDueMetaLeadgenInbox(2, broken.db)).rejects.toThrow(/list down/);
  });

  it("reclaims stale processing rows and throws on error", async () => {
    const ok = makeDb([{ data: null, error: null }]);
    await reclaimStaleMetaLeadgenClaims("2026-10-07T11:50:00.000Z", ok.db);
    expect(ok.calls.find((c) => c.method === "update")?.args[0]).toEqual({
      status: "pending",
      claimed_at: null
    });
    expect(ok.calls.find((c) => c.method === "lt")?.args).toEqual([
      "claimed_at",
      "2026-10-07T11:50:00.000Z"
    ]);

    const broken = makeDb([{ data: null, error: { message: "reclaim down" } }]);
    await expect(
      reclaimStaleMetaLeadgenClaims("2026-10-07T11:50:00.000Z", broken.db)
    ).rejects.toThrow(/reclaim down/);
  });

  it("reads one receipt by leadgen id, null when missing, throws on error", async () => {
    const found = makeDb([{ data: ROW, error: null }]);
    expect(await getMetaLeadgenInboxRowByLeadgenId("lg-1", found.db)).toEqual(ROW);
    expect(found.calls.find((c) => c.method === "eq")?.args).toEqual([
      "leadgen_id",
      "lg-1"
    ]);

    const missing = makeDb([{ data: null, error: null }]);
    expect(await getMetaLeadgenInboxRowByLeadgenId("lg-9", missing.db)).toBeNull();

    const broken = makeDb([{ data: null, error: { message: "read down" } }]);
    await expect(getMetaLeadgenInboxRowByLeadgenId("lg-1", broken.db)).rejects.toThrow(
      /read down/
    );
  });
});
