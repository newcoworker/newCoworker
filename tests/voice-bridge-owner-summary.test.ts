/**
 * Unit tests for the exactly-one owner summary per finished call
 * (vps/voice-bridge/src/owner-summary.ts, NCPO #2290 rework item 2).
 *
 * The bug: the close handler's finalize block re-runs when Telnyx fires a
 * second close event for one callControlId, and sendIntakeLeadSms had no
 * memory of the first run, so the owner got the same summary twice. The
 * fix is a per-call idempotency key (callControlId + recipient) claimed
 * in-process and recorded durably in system_logs; a non-cap send failure
 * falls back to email/push/dashboard via the notifications function and
 * writes a system_logs row.
 *
 * The wiring in sendIntakeLeadSms (vps/voice-bridge/src/index.ts) is
 * pinned by tests/voice-bridge-owner-summary-pins.test.ts: index.ts starts
 * a server on import, so the runtime is not importable here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __clearClaimedOwnerSummaryKeys,
  claimOwnerSummary,
  fallbackOwnerSummary,
  ownerSummaryAlreadyHandled,
  ownerSummaryIdempotencyKey,
  recordOwnerSummarySent,
  releaseOwnerSummary
} from "../vps/voice-bridge/src/owner-summary";

type Row = Record<string, unknown>;

function payloadValue(row: Row, column: string): unknown {
  const arrow = column.indexOf("->>");
  if (arrow === -1) return row[column];
  const field = column.slice(0, arrow);
  const key = column.slice(arrow + 3);
  const payload = row[field];
  return payload && typeof payload === "object"
    ? (payload as Record<string, unknown>)[key]
    : undefined;
}

/** Minimal in-memory fake of the OwnerSummaryDb slice. */
function fakeDb(initial: { system_logs?: Row[]; notifications?: Row[] } = {}) {
  const tables: Record<string, Row[]> = {
    system_logs: [...(initial.system_logs ?? [])],
    notifications: [...(initial.notifications ?? [])]
  };
  const inserts: { table: string; row: Row }[] = [];
  const db = {
    tables,
    inserts,
    from(table: string) {
      const rows = tables[table] ?? (tables[table] = []);
      const filters: ((row: Row) => boolean)[] = [];
      const query = {
        eq(column: string, value: unknown) {
          filters.push((row) => payloadValue(row, column) === value);
          return query;
        },
        in(column: string, values: unknown[]) {
          filters.push((row) => values.includes(payloadValue(row, column)));
          return query;
        },
        filter(column: string, op: string, value: unknown) {
          if (op === "eq") filters.push((row) => payloadValue(row, column) === value);
          return query;
        },
        limit(n: number) {
          return Promise.resolve({
            data: rows.filter((row) => filters.every((f) => f(row))).slice(0, n),
            error: null
          });
        }
      };
      return {
        select(_columns: string) {
          return query;
        },
        insert(values: Row) {
          const row = { ...values };
          rows.push(row);
          inserts.push({ table, row });
          return Promise.resolve({ error: null });
        }
      };
    }
  };
  return db;
}

const BIZ = "biz-owner-summary";
const CALL = "v3:abc-123";
const OWNER = "+16125550199";
const OTHER = "+12187702372";

describe("ownerSummaryIdempotencyKey", () => {
  it("is stable per call+recipient and distinct per recipient and call", () => {
    const key = ownerSummaryIdempotencyKey(CALL, OWNER);
    expect(ownerSummaryIdempotencyKey(CALL, OWNER)).toBe(key);
    expect(ownerSummaryIdempotencyKey(CALL, OTHER)).not.toBe(key);
    expect(ownerSummaryIdempotencyKey("v3:other-call", OWNER)).not.toBe(key);
  });

  it("normalizes the recipient so formatting cannot mint a second key", () => {
    expect(ownerSummaryIdempotencyKey(CALL, "(612) 555-0199")).toBe(
      ownerSummaryIdempotencyKey(CALL, "+16125550199")
    );
  });
});

describe("claimOwnerSummary (in-process)", () => {
  beforeEach(() => {
    __clearClaimedOwnerSummaryKeys();
  });

  it("first claim wins, second claim for the same key loses", () => {
    const key = ownerSummaryIdempotencyKey(CALL, OWNER);
    expect(claimOwnerSummary(key)).toBe(true);
    expect(claimOwnerSummary(key)).toBe(false);
    // A different recipient is a different summary, not a duplicate.
    expect(claimOwnerSummary(ownerSummaryIdempotencyKey(CALL, OTHER))).toBe(true);
  });

  it("release lets a later close event for the same call retry (D5)", () => {
    // The durable check already treats a FAILED row whose fallback post
    // itself failed as not handled, so the in-process claim must not
    // block the retry either: the owner got nothing, and the retry would
    // otherwise stop at the duplicate-close skip in this process.
    const key = ownerSummaryIdempotencyKey(CALL, OWNER);
    expect(claimOwnerSummary(key)).toBe(true);
    expect(claimOwnerSummary(key)).toBe(false);
    releaseOwnerSummary(key);
    expect(claimOwnerSummary(key)).toBe(true);
    // Releasing a key that was never claimed is a no-op, not an error.
    releaseOwnerSummary(ownerSummaryIdempotencyKey(CALL, OTHER));
    expect(claimOwnerSummary(ownerSummaryIdempotencyKey(CALL, OTHER))).toBe(true);
  });
});

describe("ownerSummaryAlreadyHandled (durable system_logs check)", () => {
  it("false when nothing is recorded", async () => {
    const db = fakeDb();
    await expect(
      ownerSummaryAlreadyHandled(db as never, BIZ, ownerSummaryIdempotencyKey(CALL, OWNER))
    ).resolves.toBe(false);
  });

  it("true when a SENT row carries the key", async () => {
    const key = ownerSummaryIdempotencyKey(CALL, OWNER);
    const db = fakeDb({
      system_logs: [
        {
          business_id: BIZ,
          event: "voice_owner_summary_sent",
          payload: { idempotency_key: key }
        }
      ]
    });
    await expect(ownerSummaryAlreadyHandled(db as never, BIZ, key)).resolves.toBe(true);
  });

  it("true when a FAILED row's fallback reached the owner", async () => {
    const key = ownerSummaryIdempotencyKey(CALL, OWNER);
    const db = fakeDb({
      system_logs: [
        {
          business_id: BIZ,
          event: "voice_owner_summary_failed",
          payload: { idempotency_key: key, fallback: "sent" }
        }
      ]
    });
    await expect(ownerSummaryAlreadyHandled(db as never, BIZ, key)).resolves.toBe(true);
  });

  it("false when the only FAILED row's fallback post itself failed", async () => {
    // The owner got nothing, so a later close event may retry the send.
    const key = ownerSummaryIdempotencyKey(CALL, OWNER);
    const db = fakeDb({
      system_logs: [
        {
          business_id: BIZ,
          event: "voice_owner_summary_failed",
          payload: { idempotency_key: key, fallback: "post_failed" }
        }
      ]
    });
    await expect(ownerSummaryAlreadyHandled(db as never, BIZ, key)).resolves.toBe(false);
  });

  it("ignores rows for other businesses and other keys", async () => {
    const key = ownerSummaryIdempotencyKey(CALL, OWNER);
    const db = fakeDb({
      system_logs: [
        {
          business_id: "other-biz",
          event: "voice_owner_summary_sent",
          payload: { idempotency_key: key }
        },
        {
          business_id: BIZ,
          event: "voice_owner_summary_sent",
          payload: { idempotency_key: "voice_owner_summary:other-call:+16125550199" }
        }
      ]
    });
    await expect(ownerSummaryAlreadyHandled(db as never, BIZ, key)).resolves.toBe(false);
  });
});

describe("recordOwnerSummarySent", () => {
  it("writes the SENT system_logs row carrying the key", async () => {
    const db = fakeDb();
    const key = ownerSummaryIdempotencyKey(CALL, OWNER);
    await recordOwnerSummarySent(db as never, {
      businessId: BIZ,
      key,
      callControlId: CALL,
      notifyE164: OWNER
    });
    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0]).toMatchObject({
      table: "system_logs",
      row: {
        business_id: BIZ,
        source: "voice-bridge",
        event: "voice_owner_summary_sent",
        payload: { idempotency_key: key, call_control_id: CALL, notify_e164: OWNER }
      }
    });
    // And the durable check now sees it.
    await expect(ownerSummaryAlreadyHandled(db as never, BIZ, key)).resolves.toBe(true);
  });
});

describe("fallbackOwnerSummary", () => {
  const TEXT = "New clinic lead: Gail Schuler called in. She wants the intro call.";
  const NOTIFY_URL = "https://project.supabase.co/functions/v1/notifications";

  it("posts the owner_notify_fallback record and writes the FAILED log row", async () => {
    const db = fakeDb();
    const fetchFn = vi.fn(
      async (_url: string, _init?: { body?: unknown }) => ({ ok: true, status: 200 }) as Response
    );
    const result = await fallbackOwnerSummary(db as never, {
      businessId: BIZ,
      callControlId: CALL,
      notifyE164: OWNER,
      text: TEXT,
      detail: "Telnyx 500: boom",
      notifyUrl: NOTIFY_URL,
      bearer: "service-key",
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(result).toBe("sent");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const init = fetchFn.mock.calls[0][1];
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      record?: { task_type?: string; status?: string; log_payload?: Record<string, unknown> };
    };
    expect(body.record?.task_type).toBe("owner_notify_fallback");
    expect(body.record?.status).toBe("urgent_alert");
    expect(body.record?.log_payload).toMatchObject({
      message: TEXT,
      reason: "sms_rejected",
      phone: OWNER,
      detail: "Telnyx 500: boom",
      run_id: CALL,
      step_index: 0
    });
    // The system_logs FAILED row is the durable record the pre-send check reads.
    const failed = db.inserts.find((i) => i.table === "system_logs");
    expect(failed?.row.event).toBe("voice_owner_summary_failed");
    expect(failed?.row.level).toBe("warn");
    expect((failed?.row.payload as Row).fallback).toBe("sent");
    expect((failed?.row.payload as Row).idempotency_key).toBe(
      ownerSummaryIdempotencyKey(CALL, OWNER)
    );
    await expect(
      ownerSummaryAlreadyHandled(db as never, BIZ, ownerSummaryIdempotencyKey(CALL, OWNER))
    ).resolves.toBe(true);
  });

  it("does not re-post when a DELIVERED notifications row already covers the call", async () => {
    const db = fakeDb({
      notifications: [
        {
          business_id: BIZ,
          status: "sent",
          payload: { taskType: "owner_notify_fallback", runId: CALL, stepIndex: "0" }
        }
      ]
    });
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    const result = await fallbackOwnerSummary(db as never, {
      businessId: BIZ,
      callControlId: CALL,
      notifyE164: OWNER,
      text: TEXT,
      notifyUrl: NOTIFY_URL,
      bearer: "service-key",
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(result).toBe("already_sent");
    expect(fetchFn).not.toHaveBeenCalled();
    const failed = db.inserts.find((i) => i.table === "system_logs");
    expect((failed?.row.payload as Row).fallback).toBe("already_sent");
  });

  it("reports post_failed and leaves the key retryable when the notify post fails", async () => {
    const db = fakeDb();
    const fetchFn = vi.fn(async () => ({ ok: false, status: 500 }) as Response);
    const result = await fallbackOwnerSummary(db as never, {
      businessId: BIZ,
      callControlId: CALL,
      notifyE164: OWNER,
      text: TEXT,
      detail: "Telnyx 500: boom",
      notifyUrl: NOTIFY_URL,
      bearer: "service-key",
      fetchFn: fetchFn as unknown as typeof fetch
    });
    expect(result).toBe("post_failed");
    const failed = db.inserts.find((i) => i.table === "system_logs");
    expect((failed?.row.payload as Row).fallback).toBe("post_failed");
    // The owner got nothing, so a later close event may retry.
    await expect(
      ownerSummaryAlreadyHandled(db as never, BIZ, ownerSummaryIdempotencyKey(CALL, OWNER))
    ).resolves.toBe(false);
  });
});
