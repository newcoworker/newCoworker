import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/ai-flows/webhook-events", () => ({
  processWebhookFlowEvent: vi.fn()
}));
vi.mock("@/lib/db/system-logs", () => ({
  recordSystemLog: vi.fn(),
  recordFailure: vi.fn()
}));

import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import {
  CLINIC_SHEETS_BUSINESS_ID,
  CLINIC_SHEETS_SOURCE,
  type ClinicSheetTarget
} from "@/lib/clinic-sheets/config";
import { ingestClinicSheetPush } from "@/lib/clinic-sheets/webhook";
import { recordSystemLog } from "@/lib/db/system-logs";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const SECRET = "clinic-sheet-test-secret";
// The seeded targets, mirrored here so the bodies stay readable. The
// migration test pins the same rows in the seed SQL.
const nj: ClinicSheetTarget = {
  spreadsheetId: "1Tkrjlaw9ja-q8d9POQjft1gqVDMsjj-b6IQqnqLJnSI",
  sheetGid: 660314714,
  clinicName: "New Jersey Weight Loss Company",
  require10Day: false,
  locationId: "loc-nj",
  timezone: "America/New_York"
};
const dane: ClinicSheetTarget = {
  spreadsheetId: "1vq2cHQnbVWmS1vyuTi6SJRBctBbyFEO1BzXLZm1QyAA",
  sheetGid: 38901107,
  clinicName: "Dane Functional Health",
  require10Day: true,
  locationId: "loc-dane",
  timezone: "America/Los_Angeles"
};

type Store = {
  baseline: { ready: boolean } | null;
  baselineError: { code: string } | null;
  seen: Set<string>;
  lookupError: { code: string } | null;
  insertError: { code: string } | null;
  forceDuplicate: boolean;
  inserted: Array<{ spreadsheet_id: string; phone_e164: string }>;
  targetRows: Array<Record<string, unknown>>;
  targetsError: { message: string } | null;
};

function targetRow(target: ClinicSheetTarget) {
  return {
    spreadsheet_id: target.spreadsheetId,
    sheet_gid: target.sheetGid,
    clinic_name: target.clinicName,
    require_10_day: target.require10Day,
    location_id: target.locationId,
    business_locations: { timezone: target.timezone }
  };
}

function store(partial: Partial<Store> = {}): Store {
  return {
    baseline: { ready: true },
    baselineError: null,
    seen: new Set(),
    lookupError: null,
    insertError: null,
    forceDuplicate: false,
    inserted: [],
    targetRows: [targetRow(nj), targetRow(dane)],
    targetsError: null,
    ...partial
  };
}

function makeDb(state: Store) {
  return {
    from(table: string) {
      if (table === "clinic_sheet_targets") {
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          order() {
            return Promise.resolve({ data: state.targetRows, error: state.targetsError });
          }
        };
      }
      if (table === "clinic_sheet_baselines") {
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          maybeSingle() {
            if (state.baselineError) return { data: null, error: state.baselineError };
            return { data: state.baseline, error: null };
          }
        };
      }
      if (table === "clinic_sheet_seen_phones") {
        return {
          select() {
            return this;
          },
          eq(_column: string, phone: string) {
            return {
              eq(_column2: string, phone2: string) {
                return {
                  maybeSingle() {
                    if (state.lookupError) return { data: null, error: state.lookupError };
                    const key = phone2 || phone;
                    return {
                      data: state.seen.has(key) ? { phone_e164: key } : null,
                      error: null
                    };
                  }
                };
              },
              maybeSingle() {
                if (state.lookupError) return { data: null, error: state.lookupError };
                return {
                  data: state.seen.has(phone) ? { phone_e164: phone } : null,
                  error: null
                };
              }
            };
          },
          insert(row: { spreadsheet_id: string; phone_e164: string }) {
            state.inserted.push(row);
            if (state.insertError) return { error: state.insertError };
            if (state.forceDuplicate || state.seen.has(row.phone_e164)) {
              return { error: { code: "23505" } };
            }
            state.seen.add(row.phone_e164);
            return { error: null };
          }
        };
      }
      throw new Error(`unexpected table ${table}`);
    }
  };
}

function njBody(overrides: Record<string, unknown> = {}) {
  return {
    spreadsheetId: nj.spreadsheetId,
    sheetGid: nj.sheetGid,
    sheetRow: 14,
    sheetTitle: "  Patients  ",
    headers: ["First Name", "Last Name", "Phone", "Email", "Note"],
    values: ["Ada", "Lovelace", 4805550100, "ada@example.com", null],
    ...overrides
  };
}

function push(
  body: unknown,
  presented: string | null = SECRET,
  deps?: { db?: unknown; enqueue?: unknown; log?: unknown }
) {
  const input = { presentedSecret: presented, body };
  // Targets are injected by default; the table-load path has its own
  // tests below that call ingestClinicSheetPush directly.
  const withTargets = { targets: [nj, dane], ...(deps ?? {}) };
  return ingestClinicSheetPush(input, withTargets as never);
}

describe("ingestClinicSheetPush", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CLINIC_SHEET_WEBHOOK_SECRET = SECRET;
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("unexpected default client"));
    vi.mocked(recordSystemLog).mockResolvedValue(undefined);
    vi.mocked(processWebhookFlowEvent).mockResolvedValue({
      enqueued: 1,
      flowsEvaluated: 1,
      flowsMatched: 1
    });
  });

  afterEach(() => {
    delete process.env.CLINIC_SHEET_WEBHOOK_SECRET;
  });

  it("refuses every request when the secret is unset, without comparing", async () => {
    delete process.env.CLINIC_SHEET_WEBHOOK_SECRET;
    const result = await push(njBody(), SECRET);
    expect(result).toEqual({ ok: false, code: "UNAUTHORIZED", message: "Invalid webhook secret" });
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("refuses every request when the secret is empty", async () => {
    process.env.CLINIC_SHEET_WEBHOOK_SECRET = "";
    const result = await push(njBody(), "");
    expect(result).toEqual({ ok: false, code: "UNAUTHORIZED", message: "Invalid webhook secret" });
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("rejects a wrong secret and ignores a secret stuffed in the body", async () => {
    const result = await push({ ...njBody(), secret: SECRET }, "nope");
    expect(result).toEqual({ ok: false, code: "UNAUTHORIZED", message: "Invalid webhook secret" });
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("rejects a missing header even when the body is otherwise valid", async () => {
    const result = await push(njBody(), null);
    expect(result).toEqual({ ok: false, code: "UNAUTHORIZED", message: "Invalid webhook secret" });
  });

  it("rejects a body that is not the row contract after the secret matches", async () => {
    const missing = await push(null);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("VALIDATION_ERROR");

    const wrongGid = await push(njBody({ sheetGid: 1.5 }));
    expect(wrongGid.ok).toBe(false);
    if (!wrongGid.ok) {
      expect(wrongGid.code).toBe("VALIDATION_ERROR");
      expect(wrongGid.message.length).toBeGreaterThan(0);
    }
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("rejects an unknown spreadsheet and logs the id", async () => {
    const result = await push(njBody({ spreadsheetId: "not-a-clinic-sheet" }));
    expect(result).toEqual({ ok: false, code: "NOT_FOUND", message: "Unknown spreadsheet" });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        event: "clinic_sheet_webhook_unknown_sheet",
        payload: expect.objectContaining({ spreadsheet_id: "not-a-clinic-sheet" })
      })
    );
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("rejects another tab on a known spreadsheet and logs both ids", async () => {
    const log = vi.fn().mockResolvedValue(undefined);
    const result = await push(
      njBody({ spreadsheetId: dane.spreadsheetId, sheetGid: nj.sheetGid }),
      SECRET,
      { log }
    );
    expect(result).toEqual({ ok: false, code: "NOT_FOUND", message: "Unknown spreadsheet tab" });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        event: "clinic_sheet_webhook_unknown_sheet",
        payload: expect.objectContaining({
          spreadsheet_id: dane.spreadsheetId,
          sheet_gid: nj.sheetGid
        })
      })
    );
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("acks a renamed name or phone column without enqueueing", async () => {
    const state = store();
    const result = await push(njBody({ headers: ["Foo", "Bar"], values: ["a", "b"] }), SECRET, {
      db: makeDb(state)
    });
    expect(result).toEqual({ ok: true, data: { skipped: true, reason: "columns_unmatched" } });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        event: "clinic_sheet_webhook_columns_unmatched",
        payload: expect.objectContaining({ clinic_name: nj.clinicName, sheet_row: 14 })
      })
    );
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("acks an incomplete row and uses an injected logger", async () => {
    const log = vi.fn().mockResolvedValue(undefined);
    const result = await push(
      njBody({ values: ["", "Lovelace", 4805550100, "", null] }),
      SECRET,
      { log }
    );
    expect(result).toEqual({ ok: true, data: { skipped: true, reason: "not_a_patient" } });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "info",
        event: "clinic_sheet_webhook_skipped",
        payload: expect.objectContaining({ reason: "not_a_patient" })
      })
    );
    expect(recordSystemLog).not.toHaveBeenCalled();
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("does not enqueue a Dane row unless column G is exactly 10-Day", async () => {
    const result = await push({
      spreadsheetId: dane.spreadsheetId,
      sheetGid: dane.sheetGid,
      sheetRow: 3,
      headers: ["First", "Last", "Phone", "Email", "Ignored", "Also", "Program"],
      values: ["Grace", "Hopper", "4805550199", "grace@example.com", "", "", "Consult"]
    });
    expect(result).toEqual({ ok: true, data: { skipped: true, reason: "not_a_patient" } });
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("returns 500 when the baseline read fails", async () => {
    const state = store({ baselineError: { code: "XX000" } });
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({
      ok: false,
      code: "INTERNAL_SERVER_ERROR",
      message: "Could not check the clinic sheet baseline"
    });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_webhook_baseline_failed", level: "error" }),
      expect.anything()
    );
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("does not call anyone while the tab has no baseline row", async () => {
    const state = store({ baseline: null });
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({ ok: true, data: { skipped: true, reason: "baseline_pending" } });
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
    expect(state.inserted).toEqual([]);
  });

  it("does not call anyone while the baseline is still unfinished", async () => {
    const state = store({ baseline: { ready: false } });
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({ ok: true, data: { skipped: true, reason: "baseline_pending" } });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_webhook_skipped",
        payload: expect.objectContaining({ reason: "baseline_pending" })
      }),
      expect.anything()
    );
  });

  it("returns 500 when the seen-phone lookup fails", async () => {
    const state = store({ lookupError: { code: "XX000" } });
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({
      ok: false,
      code: "INTERNAL_SERVER_ERROR",
      message: "Could not check seen phones"
    });
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("skips a phone the poll or an earlier push already sent", async () => {
    const state = store({ seen: new Set(["+14805550100"]) });
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({ ok: true, data: { skipped: true, reason: "already_seen" } });
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
    expect(state.inserted).toEqual([]);
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("enqueues a new patient on the real sheet row and records the phone", async () => {
    const state = store();
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({ ok: true, data: { enqueued: true } });
    expect(processWebhookFlowEvent).toHaveBeenCalledWith(
      CLINIC_SHEETS_BUSINESS_ID,
      {
        source: CLINIC_SHEETS_SOURCE,
        eventId: `clinic-sheet:${nj.spreadsheetId}:+14805550100`,
        data: {
          lead_name: "Ada Lovelace",
          lead_phone: "+14805550100",
          lead_email: "ada@example.com",
          clinic_name: nj.clinicName,
          clinic_location_id: nj.locationId,
          clinic_timezone: nj.timezone,
          first_name: "Ada",
          last_name: "Lovelace",
          sheet_spreadsheet_id: nj.spreadsheetId,
          sheet_gid: nj.sheetGid,
          sheet_row: 14,
          ingress: "webhook_push",
          sheet_tab: "Patients"
        }
      },
      expect.anything(),
      { origin: "internal" }
    );
    expect(state.inserted).toEqual([
      { spreadsheet_id: nj.spreadsheetId, phone_e164: "+14805550100" }
    ]);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_webhook_enqueued",
        message: "Clinic sheet webhook enqueued Ada Lovelace"
      }),
      expect.anything()
    );
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("enqueues a Dane 10-Day row through the default database client", async () => {
    const state = store();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(makeDb(state) as never);
    const enqueue = vi.fn().mockResolvedValue({
      enqueued: 1,
      flowsEvaluated: 1,
      flowsMatched: 1
    });
    const result = await push(
      {
        spreadsheetId: dane.spreadsheetId,
        sheetGid: dane.sheetGid,
        sheetRow: 9,
        headers: ["First", "Last", "Phone", "Email", "Ignored", "Also", "Program"],
        values: ["Grace", "Hopper", "4805550199", "", "", "", "10-Day"]
      },
      SECRET,
      { enqueue }
    );
    expect(result).toEqual({ ok: true, data: { enqueued: true } });
    expect(createSupabaseServiceClient).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith(
      CLINIC_SHEETS_BUSINESS_ID,
      expect.objectContaining({
        eventId: `clinic-sheet:${dane.spreadsheetId}:+14805550199`,
        data: expect.objectContaining({
          clinic_name: dane.clinicName,
          lead_email: "",
          sheet_row: 9,
          sheet_gid: dane.sheetGid
        })
      }),
      expect.anything(),
      { origin: "internal" }
    );
    const data = enqueue.mock.calls[0][1].data as Record<string, unknown>;
    expect(data.sheet_tab).toBeUndefined();
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("omits a blank tab title", async () => {
    const state = store();
    const result = await push(njBody({ sheetTitle: "   " }), SECRET, { db: makeDb(state) });
    expect(result).toEqual({ ok: true, data: { enqueued: true } });
    const data = vi.mocked(processWebhookFlowEvent).mock.calls[0][1].data as Record<string, unknown>;
    expect(data.sheet_tab).toBeUndefined();
  });

  it("returns 500 when the handoff throws and does not record the phone", async () => {
    vi.mocked(processWebhookFlowEvent).mockRejectedValue(new Error("db down"));
    const state = store();
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({
      ok: false,
      code: "INTERNAL_SERVER_ERROR",
      message: "Flow handoff failed"
    });
    expect(state.inserted).toEqual([]);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_webhook_handoff_failed" }),
      expect.anything()
    );
  });

  it("returns 500 when the business cannot run the flow", async () => {
    vi.mocked(processWebhookFlowEvent).mockResolvedValue({
      enqueued: 0,
      flowsEvaluated: 0,
      flowsMatched: 0,
      tierBlocked: true
    });
    const state = store();
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({
      ok: false,
      code: "INTERNAL_SERVER_ERROR",
      message: "Flow handoff failed"
    });
    expect(state.inserted).toEqual([]);
  });

  it("returns 500 when no flow matches the row", async () => {
    vi.mocked(processWebhookFlowEvent).mockResolvedValue({
      enqueued: 0,
      flowsEvaluated: 1,
      flowsMatched: 0
    });
    const state = store();
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({
      ok: false,
      code: "INTERNAL_SERVER_ERROR",
      message: "Flow handoff failed"
    });
    expect(state.inserted).toEqual([]);
  });

  it("records the phone when the flow was already enqueued", async () => {
    vi.mocked(processWebhookFlowEvent).mockResolvedValue({
      enqueued: 0,
      flowsEvaluated: 1,
      flowsMatched: 1
    });
    const state = store();
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({ ok: true, data: { skipped: true, reason: "already_enqueued" } });
    expect(state.inserted).toEqual([
      { spreadsheet_id: nj.spreadsheetId, phone_e164: "+14805550100" }
    ]);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_webhook_skipped",
        payload: expect.objectContaining({ reason: "already_enqueued" })
      }),
      expect.anything()
    );
  });

  it("returns 500 when the phone ledger write fails after handoff", async () => {
    const state = store({ insertError: { code: "XX000" } });
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({
      ok: false,
      code: "INTERNAL_SERVER_ERROR",
      message: "Could not record the phone"
    });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_webhook_seen_failed",
        message: "Clinic sheet webhook handed off a patient but could not record the phone"
      }),
      expect.anything()
    );
  });

  it("treats a unique-constraint race on the phone ledger as success", async () => {
    const state = store({ forceDuplicate: true });
    const result = await push(njBody(), SECRET, { db: makeDb(state) });
    expect(result).toEqual({ ok: true, data: { enqueued: true } });
    expect(state.inserted).toHaveLength(1);
  });

  it("loads targets from the table when none are injected", async () => {
    const state = store();
    const result = await ingestClinicSheetPush(
      { presentedSecret: SECRET, body: njBody() },
      { db: makeDb(state) as never }
    );
    expect(result).toEqual({ ok: true, data: { enqueued: true } });
    const data = vi.mocked(processWebhookFlowEvent).mock.calls[0][1]
      .data as Record<string, unknown>;
    expect(data.clinic_location_id).toBe("loc-nj");
    expect(data.clinic_timezone).toBe("America/New_York");
  });

  it("loads targets through the default database client", async () => {
    const state = store();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(makeDb(state) as never);
    const result = await ingestClinicSheetPush(
      { presentedSecret: SECRET, body: njBody() },
      {}
    );
    expect(result).toEqual({ ok: true, data: { enqueued: true } });
    expect(createSupabaseServiceClient).toHaveBeenCalledOnce();
    const data = vi.mocked(processWebhookFlowEvent).mock.calls[0][1]
      .data as Record<string, unknown>;
    expect(data.clinic_location_id).toBe("loc-nj");
    expect(data.clinic_timezone).toBe("America/New_York");
  });

  it("returns 500 when the targets table cannot be read", async () => {
    const state = store({ targetsError: { message: "targets down" } });
    const result = await ingestClinicSheetPush(
      { presentedSecret: SECRET, body: njBody() },
      { db: makeDb(state) as never }
    );
    expect(result).toEqual({
      ok: false,
      code: "INTERNAL_SERVER_ERROR",
      message: "Could not read the clinic sheet targets"
    });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_targets_failed", level: "error" }),
      expect.anything()
    );
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });
});
