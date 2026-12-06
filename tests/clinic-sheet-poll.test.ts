import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/clinic-sheets/read", () => ({
  clinicSheetsKeyFromEnv: vi.fn(),
  readClinicSheetTab: vi.fn(),
  clinicSheetsAccessToken: vi.fn()
}));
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

import { pollClinicSheets } from "@/lib/clinic-sheets/poll";
import {
  clinicSheetsAccessToken,
  clinicSheetsKeyFromEnv,
  readClinicSheetTab
} from "@/lib/clinic-sheets/read";
import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import { recordFailure, recordSystemLog } from "@/lib/db/system-logs";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import type { ClinicSheetTarget } from "@/lib/clinic-sheets/config";

const TARGET: ClinicSheetTarget = {
  spreadsheetId: "sheet-1",
  sheetGid: 7,
  clinicName: "Eros Vitality",
  require10Day: false,
  locationId: "loc-eros",
  timezone: "America/New_York"
};

/** Brand-new Weight Loss Champion target, seeded by the WLC migration. */
const WLC_TARGET: ClinicSheetTarget = {
  spreadsheetId: "1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE",
  sheetGid: 38901107,
  clinicName: "Weight Loss Champion",
  require10Day: false,
  locationId: "loc-wlc",
  timezone: "America/Denver"
};

const GRID = [
  ["First Name", "Last Name", "Phone"],
  ["Ada", "Lovelace", "4805550100"]
];

type DbState = {
  baseline: boolean;
  ready: boolean;
  baselineInsertError: { code: string } | null;
  baselineReadError: { code: string } | null;
  readyUpdateError: { code: string } | null;
  updateMatchesNone: boolean;
  phoneUpsertError: { code: string } | null;
  phoneInsertError: { code: string } | null;
  phoneLookupError: { code: string } | null;
  lookupIgnoresSeen: boolean;
  seen: Set<string>;
  deletedBaseline: boolean;
  gateMode:
    | "ok"
    | "skip"
    | "error"
    | "throw"
    | "throw-string"
    | "empty"
    | "array"
    | "bad-claimed"
    | "no-token"
    | "empty-token"
    | "numeric-token";
  gateToken: string;
  gateTabTitles: unknown;
  gateSkipReason: string;
  gateWrites: Array<Record<string, unknown>>;
  backoffWriteError: boolean;
  tabWriteError: boolean;
  releaseResult: true | false | "error" | "throw" | "throw-string";
  releaseCalls: string[];
  targetRows: Array<Record<string, unknown>>;
  targetsError: { message: string } | null;
};

function makeDb(state: DbState) {
  const filters = () => ({
    eq() {
      return filters();
    },
    maybeSingle() {
      if (state.baselineReadError) return { data: null, error: state.baselineReadError };
      if (!state.baseline) return { data: null, error: null };
      return { data: { ready: state.ready }, error: null };
    }
  });
  return {
    from(table: string) {
      if (table === "clinic_sheet_targets") {
        return {
          select() {
            return {
              eq() {
                return {
                  order() {
                    return Promise.resolve({ data: state.targetRows, error: state.targetsError });
                  }
                };
              }
            };
          }
        };
      }
      if (table === "clinic_sheet_poll_gate") {
        return {
          update(patch: Record<string, unknown>) {
            state.gateWrites.push(patch);
            return {
              eq() {
                const fail =
                  ("not_before" in patch && state.backoffWriteError) ||
                  ("tab_titles" in patch && state.tabWriteError);
                return { error: fail ? { message: "gate write failed" } : null };
              }
            };
          }
        };
      }
      if (table === "clinic_sheet_baselines") {
        return {
          insert() {
            if (state.baselineInsertError) return { error: state.baselineInsertError };
            if (state.baseline) return { error: { code: "23505" } };
            state.baseline = true;
            state.ready = false;
            return { error: null };
          },
          select() {
            return filters();
          },
          update() {
            return {
              eq() {
                return {
                  eq() {
                    return {
                      select() {
                        if (state.readyUpdateError) return { error: state.readyUpdateError, data: null };
                        if (state.updateMatchesNone) return { error: null, data: [] };
                        state.ready = true;
                        return { error: null, data: [{ spreadsheet_id: "sheet-1" }] };
                      }
                    };
                  }
                };
              }
            };
          },
          delete() {
            const chain = {
              eq() {
                return chain;
              },
              then(resolve: (value: { error: null }) => void) {
                if (!state.ready) {
                  state.baseline = false;
                  state.ready = false;
                  state.deletedBaseline = true;
                }
                resolve({ error: null });
              }
            };
            return chain;
          }
        };
      }
      return {
        upsert() {
          return { error: state.phoneUpsertError };
        },
        select() {
          return {
            eq() {
              return {
                eq(_column: string, phone: string) {
                  return {
                    maybeSingle() {
                      if (state.phoneLookupError) {
                        return { data: null, error: state.phoneLookupError };
                      }
                      if (state.lookupIgnoresSeen) return { data: null, error: null };
                      return {
                        data: state.seen.has(phone) ? { phone_e164: phone } : null,
                        error: null
                      };
                    }
                  };
                }
              };
            }
          };
        },
        insert(row: { phone_e164: string }) {
          if (state.phoneInsertError) return { error: state.phoneInsertError };
          if (state.seen.has(row.phone_e164)) return { error: { code: "23505" } };
          state.seen.add(row.phone_e164);
          return { error: null };
        }
      };
    },
    rpc(fn: string, args?: { p_token?: string }) {
      if (fn === "release_clinic_sheet_poll") {
        state.releaseCalls.push(String(args?.p_token ?? ""));
        if (state.releaseResult === "throw") throw new Error("release exploded");
        if (state.releaseResult === "throw-string") throw "release exploded";
        if (state.releaseResult === "error") return { data: null, error: { message: "release down" } };
        if (state.releaseResult === false) return { data: false, error: null };
        return { data: true, error: null };
      }
      if (fn !== "claim_clinic_sheet_poll") {
        return { data: null, error: { message: `unexpected rpc ${fn}` } };
      }
      if (state.gateMode === "throw") throw new Error("claim exploded");
      if (state.gateMode === "throw-string") throw "claim exploded";
      if (state.gateMode === "error") return { data: null, error: { message: "claim down" } };
      if (state.gateMode === "empty") return { data: null, error: null };
      if (state.gateMode === "array") return { data: [], error: null };
      if (state.gateMode === "bad-claimed") return { data: { claimed: "yes" }, error: null };
      if (state.gateMode === "no-token") return { data: { claimed: true }, error: null };
      if (state.gateMode === "empty-token") return { data: { claimed: true, token: "" }, error: null };
      if (state.gateMode === "numeric-token") return { data: { claimed: true, token: 4 }, error: null };
      if (state.gateMode === "skip") {
        return {
          data: { claimed: false, skip_reason: state.gateSkipReason, tab_titles: state.gateTabTitles },
          error: null
        };
      }
      return {
        data: { claimed: true, token: state.gateToken, tab_titles: state.gateTabTitles },
        error: null
      };
    }
  };
}

function state(partial: Partial<DbState> = {}): DbState {
  return {
    baseline: false,
    ready: false,
    baselineInsertError: null,
    baselineReadError: null,
    readyUpdateError: null,
    updateMatchesNone: false,
    phoneUpsertError: null,
    phoneInsertError: null,
    phoneLookupError: null,
    lookupIgnoresSeen: false,
    seen: new Set(),
    deletedBaseline: false,
    gateMode: "ok",
    gateToken: "lease-1",
    gateTabTitles: {},
    gateSkipReason: "overlap",
    gateWrites: [],
    backoffWriteError: false,
    tabWriteError: false,
    releaseResult: true,
    releaseCalls: [],
    targetRows: [
      {
        spreadsheet_id: "sheet-1",
        sheet_gid: 7,
        clinic_name: "Eros Vitality",
        require_10_day: false,
        location_id: "loc-eros",
        business_locations: { timezone: "America/New_York" }
      }
    ],
    targetsError: null,
    ...partial
  };
}

describe("pollClinicSheets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(clinicSheetsKeyFromEnv).mockImplementation((raw) =>
      raw ? { client_email: "c@x", private_key: "k", project_id: "p" } : null
    );
    vi.mocked(clinicSheetsAccessToken).mockResolvedValue({ ok: true, token: "shared-token" });
    vi.mocked(recordSystemLog).mockResolvedValue(undefined);
    vi.mocked(recordFailure).mockResolvedValue("warn");
    vi.mocked(processWebhookFlowEvent).mockResolvedValue({
      enqueued: 1,
      flowsEvaluated: 1,
      flowsMatched: 1
    });
  });

  it("logs and skips when the robot key is missing", async () => {
    const result = await pollClinicSheets({ keyJson: null, log: recordSystemLog });
    expect(result.configured).toBe(false);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_not_configured", level: "error" })
    );
    expect(readClinicSheetTab).not.toHaveBeenCalled();
  });

  it("reads the key from the environment when none is passed", async () => {
    process.env.CLINIC_SHEETS_SA_KEY_JSON = "present";
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: false,
      status: 500,
      detail: "down",
      stage: "values"
    });
    const dbState = state({ baseline: true });
    await pollClinicSheets({
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog
    });
    expect(clinicSheetsKeyFromEnv).toHaveBeenCalledWith("present");
    delete process.env.CLINIC_SHEETS_SA_KEY_JSON;
  });

  it("logs a removed share and does not baseline", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: false,
      status: 403,
      detail: "permission",
      stage: "metadata"
    });
    const dbState = state();
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog
    });
    expect(result.failed).toBe(1);
    expect(dbState.baseline).toBe(false);
    expect(recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_read_failed",
        message: expect.stringContaining("removed from the share"),
        payload: expect.objectContaining({
          status: 403,
          stage: "metadata",
          detail: "permission",
          clinic_name: "Eros Vitality"
        })
      }),
      undefined,
      expect.anything()
    );
    expect(recordSystemLog).not.toHaveBeenCalled();
  });

  it("logs a Google 500 with the stage and the response body", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: false,
      status: 500,
      detail: "Internal error encountered.",
      stage: "values"
    });
    const db = makeDb(state());
    await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: db as never,
      log: recordSystemLog
    });
    expect(recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_read_failed",
        message:
          "Clinic sheet read failed. Google Sheets returned HTTP 500 on the values request after retries.",
        payload: expect.objectContaining({
          status: 500,
          stage: "values",
          detail: "Internal error encountered.",
          spreadsheet_id: "sheet-1",
          sheet_gid: 7
        })
      }),
      undefined,
      db
    );
  });

  it("logs a rate limit and a non-HTTP read failure without calling them a 500", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: false,
      status: 429,
      detail: "quota",
      stage: "values"
    });
    await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state()) as never,
      log: recordSystemLog
    });
    expect(recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Clinic sheet read failed. Google Sheets rate limited the robot."
      }),
      undefined,
      expect.anything()
    );

    vi.mocked(recordFailure).mockClear();
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: false,
      status: 0,
      detail: "socket hang up",
      stage: "token"
    });
    await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state()) as never,
      log: recordSystemLog
    });
    expect(recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Clinic sheet read failed",
        payload: expect.objectContaining({ status: 0, stage: "token", detail: "socket hang up" })
      }),
      undefined,
      expect.anything()
    );

    vi.mocked(recordFailure).mockClear();
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: false,
      status: 401,
      detail: "google token exchange: HTTP 401",
      stage: "token"
    });
    await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state()) as never,
      log: recordSystemLog
    });
    expect(recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Clinic sheet read failed. The robot could not sign in to Google."
      }),
      undefined,
      expect.anything()
    );
  });

  it("logs a renamed name or phone column and does not baseline", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "New Patients", values: [["Given", "Family", "Tel"]] }
    });
    const dbState = state();
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog
    });
    expect(result.failed).toBe(1);
    expect(dbState.baseline).toBe(false);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_columns_unmatched" })
    );
  });

  it("logs when the baseline row cannot be written", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state({ baselineInsertError: { code: "XX000" } })) as never,
      log: recordSystemLog
    });
    expect(result.failed).toBe(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_baseline_failed" })
    );
  });

  it("baselines existing patients and does not hand them to the flow", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state()) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.baselined).toBe(1);
    expect(result.enqueued).toBe(0);
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_baselined" })
    );
  });

  it("drops the baseline claim when the seen-phone write fails", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const dbState = state({ phoneUpsertError: { code: "XX000" } });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog
    });
    expect(result.baselined).toBe(0);
    expect(result.failed).toBe(1);
    expect(dbState.deletedBaseline).toBe(true);
  });

  it("baselines an empty sheet", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: {
        title: "Tab",
        values: [["First Name", "Last Name", "Phone"]]
      }
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state()) as never,
      log: recordSystemLog
    });
    expect(result.baselined).toBe(1);
    expect(result.enqueued).toBe(0);
  });

  it("baselines a brand-new Weight Loss Champion tab and calls nobody", async () => {
    // The first poll of a new target marks every patient already on the
    // tab as seen, so connecting the sheet never calls the backlog: only
    // rows added after that first poll reach the flow.
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "New Patients", values: GRID }
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [WLC_TARGET],
      db: makeDb(state()) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.baselined).toBe(1);
    expect(result.enqueued).toBe(0);
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_baselined",
        payload: expect.objectContaining({
          spreadsheet_id: "1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE",
          sheet_gid: 38901107,
          clinic_name: "Weight Loss Champion",
          patients: 1
        })
      })
    );
  });

  it("hands a Weight Loss Champion row added after the baseline to the flow on the Denver clock", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "New Patients", values: GRID }
    });
    const dbState = state({ baseline: true, ready: true });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [WLC_TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.enqueued).toBe(1);
    expect(processWebhookFlowEvent).toHaveBeenCalledWith(
      "d2d421a8-47ef-4a1d-b8af-7e86a02a95f1",
      expect.objectContaining({
        source: "clinic_google_sheet",
        eventId: "clinic-sheet:1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE:+14805550100",
        data: expect.objectContaining({
          clinic_name: "Weight Loss Champion",
          clinic_location_id: "loc-wlc",
          clinic_timezone: "America/Denver",
          sheet_spreadsheet_id: "1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE",
          sheet_gid: 38901107,
          sheet_tab: "New Patients"
        })
      }),
      expect.anything(),
      { origin: "internal" }
    );
  });

  it("hands a phone that appears after the baseline to the clinic flow once", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const dbState = state({ baseline: true, ready: true });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.enqueued).toBe(1);
    expect(processWebhookFlowEvent).toHaveBeenCalledWith(
      "d2d421a8-47ef-4a1d-b8af-7e86a02a95f1",
      expect.objectContaining({
        source: "clinic_google_sheet",
        eventId: "clinic-sheet:sheet-1:+14805550100",
        data: expect.objectContaining({
          lead_name: "Ada Lovelace",
          lead_email: "",
          clinic_name: "Eros Vitality",
          clinic_location_id: "loc-eros",
          clinic_timezone: "America/New_York",
          sheet_spreadsheet_id: "sheet-1",
          sheet_gid: 7,
          sheet_row: 2,
          sheet_tab: "Tab"
        })
      }),
      expect.anything(),
      { origin: "internal" }
    );

    vi.mocked(processWebhookFlowEvent).mockClear();
    const again = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(again.enqueued).toBe(0);
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("loads targets from the table when none are injected", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const dbState = state({
      baseline: true,
      ready: true,
      targetRows: [
        {
          spreadsheet_id: "sheet-1",
          sheet_gid: 7,
          clinic_name: "Eros Vitality",
          require_10_day: false,
          location_id: "loc-eros",
          business_locations: { timezone: "America/New_York" }
        },
        {
          spreadsheet_id: "sheet-2",
          sheet_gid: 9,
          clinic_name: "Dane Functional Health",
          require_10_day: true,
          location_id: "loc-dane",
          business_locations: { timezone: "America/Los_Angeles" }
        }
      ]
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.sheets).toBe(2);
    expect(result.enqueued).toBe(1);
    expect(processWebhookFlowEvent).toHaveBeenCalledWith(
      "d2d421a8-47ef-4a1d-b8af-7e86a02a95f1",
      expect.objectContaining({
        data: expect.objectContaining({
          clinic_name: "Eros Vitality",
          clinic_location_id: "loc-eros",
          clinic_timezone: "America/New_York"
        })
      }),
      expect.anything(),
      { origin: "internal" }
    );
  });

  it("fails the tick when the targets table cannot be read", async () => {
    const dbState = state({ targetsError: { message: "targets down" } });
    const result = await pollClinicSheets({
      keyJson: "key",
      db: makeDb(dbState) as never,
      log: recordSystemLog
    });
    expect(result.failed).toBe(1);
    expect(result.enqueued).toBe(0);
    expect(result.sheets).toBe(0);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_targets_failed", level: "error" })
    );
    expect(readClinicSheetTab).not.toHaveBeenCalled();
  });

  it("does not mark a phone seen when the handoff throws", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const dbState = state({ baseline: true, ready: true });
    vi.mocked(processWebhookFlowEvent).mockRejectedValue(new Error("flow down"));
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.enqueued).toBe(0);
    expect(result.failed).toBe(1);
    expect(dbState.seen.size).toBe(0);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_handoff_failed" })
    );
  });

  it("does not call patients while a baseline is still unfinished", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const dbState = state({ baseline: true, ready: false });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.baselined).toBe(1);
    expect(result.enqueued).toBe(0);
    expect(dbState.ready).toBe(true);
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("logs when the handoff succeeded but the phone row could not be stored", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state({ baseline: true, ready: true, phoneInsertError: { code: "XX000" } })) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.enqueued).toBe(0);
    expect(result.failed).toBe(1);
    expect(processWebhookFlowEvent).toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_seen_failed" })
    );
  });

  it("does not mark a phone seen when the tier gate refuses the handoff", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    vi.mocked(processWebhookFlowEvent).mockResolvedValue({
      enqueued: 0,
      flowsEvaluated: 0,
      flowsMatched: 0,
      tierBlocked: true
    });
    const dbState = state({ baseline: true, ready: true });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.enqueued).toBe(0);
    expect(dbState.seen.size).toBe(0);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_handoff_failed" })
    );
  });

  it("fails when an existing baseline row cannot be read", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state({ baseline: true, baselineReadError: { code: "XX000" } })) as never,
      log: recordSystemLog
    });
    expect(result.failed).toBe(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_baseline_failed" })
    );
  });

  it("drops a new baseline when marking it ready fails", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const dbState = state({ readyUpdateError: { code: "XX000" } });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog
    });
    expect(result.baselined).toBe(0);
    expect(dbState.deletedBaseline).toBe(true);
  });

  it("logs when it cannot tell whether a phone was already sent", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(
        state({ baseline: true, ready: true, phoneLookupError: { code: "XX000" } })
      ) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.failed).toBe(1);
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("leaves an unfinished baseline in place when finishing it fails", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const dbState = state({ baseline: true, ready: false, phoneUpsertError: { code: "XX000" } });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog
    });
    expect(result.baselined).toBe(0);
    expect(result.failed).toBe(1);
    expect(dbState.deletedBaseline).toBe(false);
    expect(dbState.baseline).toBe(true);
  });

  it("does not mark a phone seen when no flow matched", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    vi.mocked(processWebhookFlowEvent).mockResolvedValue({
      enqueued: 0,
      flowsEvaluated: 1,
      flowsMatched: 0
    });
    const dbState = state({ baseline: true, ready: true });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.enqueued).toBe(0);
    expect(dbState.seen.size).toBe(0);
  });

  it("records a duplicate handoff without counting another call", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    vi.mocked(processWebhookFlowEvent).mockResolvedValue({
      enqueued: 0,
      flowsEvaluated: 1,
      flowsMatched: 1
    });
    const dbState = state({ baseline: true, ready: true });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.enqueued).toBe(0);
    expect(dbState.seen.has("+14805550100")).toBe(true);
  });

  it("treats a phone insert conflict as already seen", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const dbState = state({
      baseline: true,
      ready: true,
      lookupIgnoresSeen: true,
      seen: new Set(["+14805550100"])
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.enqueued).toBe(1);
    expect(result.failed).toBe(0);
  });

  it("does not report a baseline when the ready update matches no row", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const dbState = state({ updateMatchesNone: true });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog
    });
    expect(result.baselined).toBe(0);
    expect(result.failed).toBe(1);
    expect(dbState.deletedBaseline).toBe(true);
  });

  it("uses the default database and records a missing sheet as a read failure", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: false,
      status: 404,
      detail: "sheet gid not found",
      stage: "gid"
    });
    const db = makeDb(state());
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const result = await pollClinicSheets({ keyJson: "key", targets: [TARGET] });
    expect(result.failed).toBe(1);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    expect(recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_read_failed",
        message: expect.stringContaining("removed from the share"),
        payload: expect.objectContaining({ status: 404, stage: "gid" })
      }),
      undefined,
      db
    );
  });

  it("warns when the grid was clipped and still hands the rows it read to the flow", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: true,
      grid: { title: "Tab", values: GRID }
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state({ baseline: true, ready: true })) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.failed).toBe(0);
    expect(result.enqueued).toBe(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_read_truncated",
        level: "warn",
        payload: expect.objectContaining({ tab_title: "Tab", clinic_name: "Eros Vitality" })
      })
    );
  });

  const OTHER: ClinicSheetTarget = {
    spreadsheetId: "sheet-2",
    sheetGid: 9,
    clinicName: "Dane Functional Health",
    require10Day: true,
    locationId: "loc-dane",
    timezone: "America/Los_Angeles"
  };

  it("skips an overlapping tick without reading or logging", async () => {
    const dbState = state({ gateMode: "skip", gateSkipReason: "overlap" });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET, OTHER],
      db: makeDb(dbState) as never,
      log: recordSystemLog
    });
    expect(result.skipped).toBe("overlap");
    expect(result.failed).toBe(0);
    expect(result.enqueued).toBe(0);
    expect(readClinicSheetTab).not.toHaveBeenCalled();
    expect(clinicSheetsAccessToken).not.toHaveBeenCalled();
    expect(recordSystemLog).not.toHaveBeenCalled();
    expect(recordFailure).not.toHaveBeenCalled();
    expect(dbState.releaseCalls).toEqual([]);
  });

  it("skips a backoff window, including an unexpected skip reason, without reading", async () => {
    const backoff = state({ gateMode: "skip", gateSkipReason: "backoff" });
    const paused = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(backoff) as never,
      log: recordSystemLog
    });
    expect(paused.skipped).toBe("backoff");
    expect(readClinicSheetTab).not.toHaveBeenCalled();

    vi.mocked(readClinicSheetTab).mockClear();
    const other = state({ gateMode: "skip", gateSkipReason: "mystery" });
    const skipped = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(other) as never,
      log: recordSystemLog
    });
    expect(skipped.skipped).toBe("overlap");
    expect(readClinicSheetTab).not.toHaveBeenCalled();
  });

  it("logs a claim failure and does not read", async () => {
    const modes = ["error", "empty", "array", "bad-claimed", "no-token", "empty-token", "numeric-token"] as const;
    for (const gateMode of modes) {
      vi.mocked(recordSystemLog).mockClear();
      vi.mocked(readClinicSheetTab).mockClear();
      const result = await pollClinicSheets({
        keyJson: "key",
        targets: [TARGET],
        db: makeDb(state({ gateMode })) as never,
        log: recordSystemLog
      });
      expect(result.failed).toBe(1);
      expect(result.skipped).toBeNull();
      expect(readClinicSheetTab).not.toHaveBeenCalled();
      expect(recordSystemLog).toHaveBeenCalledWith(
        expect.objectContaining({ event: "clinic_sheet_poll_claim_failed", level: "error" })
      );
    }

    const thrown = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state({ gateMode: "throw" })) as never,
      log: recordSystemLog
    });
    expect(thrown.failed).toBe(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_poll_claim_failed",
        payload: expect.objectContaining({ detail: "claim exploded" })
      })
    );

    const thrownString = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state({ gateMode: "throw-string" })) as never,
      log: recordSystemLog
    });
    expect(thrownString.failed).toBe(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ detail: "claim exploded" })
      })
    );
  });

  it("mints one access token and passes it to every sheet, reusing the cache across polls", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const dbState = state({ baseline: true, ready: true });
    await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET, OTHER],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(clinicSheetsAccessToken).toHaveBeenCalledTimes(1);
    const cache = vi.mocked(clinicSheetsAccessToken).mock.calls[0][0].cache;
    expect(readClinicSheetTab).toHaveBeenCalledTimes(2);
    expect(readClinicSheetTab).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ token: "shared-token", spreadsheetId: "sheet-1" })
    );
    expect(readClinicSheetTab).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ token: "shared-token", spreadsheetId: "sheet-2" })
    );
    expect(dbState.releaseCalls).toEqual(["lease-1"]);

    vi.mocked(clinicSheetsAccessToken).mockClear();
    await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state({ baseline: true, ready: true, seen: dbState.seen })) as never,
      log: recordSystemLog
    });
    expect(vi.mocked(clinicSheetsAccessToken).mock.calls[0][0].cache).toBe(cache);
  });

  it("reads a remembered tab title and does not rewrite it when it is unchanged", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Remembered", values: GRID }
    });
    const dbState = state({
      baseline: true,
      ready: true,
      gateTabTitles: { "sheet-1:7": "Remembered", ignore: 4, blank: "  " }
    });
    await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(readClinicSheetTab).toHaveBeenCalledWith(
      expect.objectContaining({ knownTitle: "Remembered" })
    );
    expect(dbState.gateWrites.some((patch) => "tab_titles" in patch)).toBe(false);
  });

  it("ignores a tab cache that is not a map of titles", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: false,
      status: 403,
      detail: "permission",
      stage: "metadata"
    });
    for (const gateTabTitles of [null, [], "nope", 1, { "sheet-1:7": "" }]) {
      vi.mocked(readClinicSheetTab).mockClear();
      await pollClinicSheets({
        keyJson: "key",
        targets: [TARGET],
        db: makeDb(state({ gateTabTitles })) as never,
        log: recordSystemLog
      });
      expect(vi.mocked(readClinicSheetTab).mock.calls[0][0].knownTitle).toBeUndefined();
    }
  });

  it("remembers a new tab title and writes an info heartbeat with row counts", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Fresh", values: GRID }
    });
    const dbState = state({ baseline: true, ready: true });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.skipped).toBeNull();
    expect(result.enqueued).toBe(1);
    expect(dbState.gateWrites).toContainEqual({ tab_titles: { "sheet-1:7": "Fresh" } });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_poll_ok",
        level: "info",
        message: "Clinic sheet poll read 1 sheets and enqueued 1",
        payload: expect.objectContaining({
          enqueued: 1,
          failed: 0,
          clinics: [{ clinic_name: "Eros Vitality", rows: 1, tab: "Fresh" }]
        })
      })
    );
  });

  it("warns when the tab title cannot be stored and still heartbeats", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Fresh", values: GRID }
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(state({ baseline: true, ready: true, tabWriteError: true })) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.enqueued).toBe(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_tab_cache_failed", level: "warn" })
    );
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_poll_ok", level: "info" })
    );
  });

  it("stores a 429 not-before at least 60 seconds out and does not read the remaining sheets", async () => {
    const nowMs = 1_700_000_000_000;
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: false,
      status: 429,
      detail: "quota",
      stage: "values"
    });
    const dbState = state();
    const before = Date.now();
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET, OTHER],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      nowMs,
      backoffJitterMs: () => 1234
    });
    const after = Date.now();
    expect(result.failed).toBe(1);
    expect(result.skipped).toBeNull();
    expect(readClinicSheetTab).toHaveBeenCalledTimes(1);
    expect(dbState.gateWrites).toContainEqual({
      not_before: new Date(nowMs + 60_000 + 1234).toISOString()
    });
    expect(dbState.releaseCalls).toEqual(["lease-1"]);
    expect(recordSystemLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "clinic_sheet_poll_ok" })
    );

    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const again = state();
    await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(again) as never,
      log: recordSystemLog
    });
    const written = again.gateWrites.find((patch) => "not_before" in patch);
    const notBefore = Date.parse(String(written?.not_before));
    expect(notBefore).toBeGreaterThanOrEqual(before + 60_000);
    expect(notBefore).toBeLessThanOrEqual(after + 60_000 + 15_000);
    randomSpy.mockRestore();
  });

  it("does not pause the poll for a 500, and heartbeats when another sheet was read", async () => {
    vi.mocked(readClinicSheetTab)
      .mockResolvedValueOnce({
        ok: true,
        truncated: false,
        grid: { title: "Tab", values: GRID }
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        detail: "down",
        stage: "values"
      });
    const dbState = state({ baseline: true, ready: true });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET, OTHER],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.failed).toBe(1);
    expect(result.enqueued).toBe(1);
    expect(dbState.gateWrites.some((patch) => "not_before" in patch)).toBe(false);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_poll_ok",
        payload: expect.objectContaining({
          failed: 1,
          clinics: [{ clinic_name: "Eros Vitality", rows: 1, tab: "Tab" }]
        })
      })
    );
  });

  it("pauses when the shared token is rate limited and still releases the lease", async () => {
    vi.mocked(clinicSheetsAccessToken).mockResolvedValue({
      ok: false,
      status: 429,
      detail: "quota",
      stage: "token"
    });
    const dbState = state();
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET, OTHER],
      db: makeDb(dbState) as never,
      log: recordSystemLog,
      nowMs: 1_700_000_000_000,
      backoffJitterMs: () => 0
    });
    expect(result.failed).toBe(1);
    expect(readClinicSheetTab).not.toHaveBeenCalled();
    expect(dbState.gateWrites).toContainEqual({
      not_before: new Date(1_700_000_000_000 + 60_000).toISOString()
    });
    expect(dbState.releaseCalls).toEqual(["lease-1"]);
    expect(recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Clinic sheet read failed. Google Sheets rate limited the robot.",
        payload: expect.objectContaining({ stage: "token", status: 429 })
      }),
      undefined,
      expect.anything()
    );
  });

  it("does not pause when the token exchange fails for another reason", async () => {
    vi.mocked(clinicSheetsAccessToken).mockResolvedValue({
      ok: false,
      status: 500,
      detail: "token down",
      stage: "token"
    });
    const dbState = state();
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(dbState) as never,
      log: recordSystemLog
    });
    expect(result.failed).toBe(1);
    expect(readClinicSheetTab).not.toHaveBeenCalled();
    expect(dbState.gateWrites).toEqual([]);
    expect(recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          "Clinic sheet read failed. Google Sheets returned HTTP 500 on the token request after retries."
      }),
      undefined,
      expect.anything()
    );
  });

  it("logs when the rate-limit pause cannot be stored", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: false,
      status: 429,
      detail: "quota",
      stage: "values"
    });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET, OTHER],
      db: makeDb(state({ backoffWriteError: true })) as never,
      log: recordSystemLog,
      backoffJitterMs: () => 0,
      nowMs: 1_700_000_000_000
    });
    expect(result.failed).toBe(1);
    expect(readClinicSheetTab).toHaveBeenCalledTimes(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_backoff_failed",
        level: "error",
        payload: expect.objectContaining({ detail: "gate write failed" })
      })
    );
  });

  it("releases the lease when a read throws", async () => {
    vi.mocked(readClinicSheetTab).mockRejectedValue(new Error("boom"));
    const dbState = state();
    await expect(
      pollClinicSheets({
        keyJson: "key",
        targets: [TARGET],
        db: makeDb(dbState) as never,
        log: recordSystemLog
      })
    ).rejects.toThrow("boom");
    expect(dbState.releaseCalls).toEqual(["lease-1"]);
  });

  it("warns when the lease release fails and still returns the poll result", async () => {
    vi.mocked(readClinicSheetTab).mockResolvedValue({
      ok: true,
      truncated: false,
      grid: { title: "Tab", values: GRID }
    });
    const errored = state({ baseline: true, ready: true, releaseResult: "error" });
    const result = await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(errored) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(result.enqueued).toBe(1);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_poll_release_failed",
        level: "warn",
        payload: expect.objectContaining({ detail: "release down" })
      })
    );

    vi.mocked(recordSystemLog).mockClear();
    const mismatched = state({ baseline: true, ready: true, releaseResult: false });
    await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(mismatched) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "clinic_sheet_poll_release_failed",
        payload: expect.objectContaining({ detail: "token did not match" })
      })
    );

    vi.mocked(recordSystemLog).mockClear();
    const thrown = state({ baseline: true, ready: true, releaseResult: "throw" });
    await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(thrown) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ detail: "release exploded" })
      })
    );

    vi.mocked(recordSystemLog).mockClear();
    const thrownString = state({ baseline: true, ready: true, releaseResult: "throw-string" });
    await pollClinicSheets({
      keyJson: "key",
      targets: [TARGET],
      db: makeDb(thrownString) as never,
      log: recordSystemLog,
      enqueue: processWebhookFlowEvent
    });
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ detail: "release exploded" })
      })
    );
  });
});
