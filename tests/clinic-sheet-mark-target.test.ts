import { describe, expect, it, vi } from "vitest";
import {
  clinicSheetMarkTarget,
  postClinicSheetMark
} from "../supabase/functions/_shared/ai_flows/clinic_sheet_mark";

const TRIGGER = {
  from: "clinic_google_sheet",
  sheet_spreadsheet_id: " sheet-1 ",
  sheet_gid: "7",
  sheet_row: 4
};

describe("clinicSheetMarkTarget", () => {
  it("marks the welcome email, the call, and a patient text", () => {
    expect(clinicSheetMarkTarget(TRIGGER, { type: "send_email" })).toEqual({
      spreadsheetId: "sheet-1",
      sheetGid: 7,
      sheetRow: 4,
      mark: "welcome_email"
    });
    expect(clinicSheetMarkTarget(TRIGGER, { type: "place_ai_call" })?.mark).toBe("called");
    expect(clinicSheetMarkTarget(TRIGGER, { type: "send_sms", to: "{{vars.lead_phone}}" })?.mark).toBe("texted");
  });

  it("ignores other flows, the owner text, a test run, and a row that is not a patient", () => {
    expect(clinicSheetMarkTarget({ from: "facebook_lead_ads" }, { type: "send_email" })).toBeNull();
    expect(clinicSheetMarkTarget(TRIGGER, { type: "send_sms" })).toBeNull();
    expect(clinicSheetMarkTarget(TRIGGER, { type: "send_sms", to: "+15555550100" })).toBeNull();
    expect(clinicSheetMarkTarget(TRIGGER, { type: "sleep" })).toBeNull();
    expect(clinicSheetMarkTarget({ ...TRIGGER, test_mode: true }, { type: "send_email" })).toBeNull();
    expect(clinicSheetMarkTarget({ ...TRIGGER, test_mode: "true" }, { type: "place_ai_call" })).toBeNull();
    expect(clinicSheetMarkTarget({ ...TRIGGER, sheet_row: "1" }, { type: "send_email" })).toBeNull();
    expect(clinicSheetMarkTarget({ ...TRIGGER, sheet_gid: "nope" }, { type: "send_email" })).toBeNull();
    expect(clinicSheetMarkTarget({ ...TRIGGER, sheet_spreadsheet_id: "  " }, { type: "send_email" })).toBeNull();
    expect(clinicSheetMarkTarget({ ...TRIGGER, sheet_row: -3 }, { type: "send_email" })).toBeNull();
  });
});

describe("postClinicSheetMark", () => {
  it("does nothing without a platform url or secret", async () => {
    const fetchImpl = vi.fn();
    await postClinicSheetMark({
      baseUrl: " ",
      secret: "s",
      body: { spreadsheetId: "s", sheetGid: 1, sheetRow: 2, mark: "called" },
      fetchImpl
    });
    await postClinicSheetMark({
      baseUrl: "https://app.example",
      secret: "",
      body: { spreadsheetId: "s", sheetGid: 1, sheetRow: 2, mark: "called" },
      fetchImpl
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 })) as typeof fetch;
    try {
      await postClinicSheetMark({
        baseUrl: "https://app.example",
        secret: "secret",
        body: { spreadsheetId: "s", sheetGid: 1, sheetRow: 2, mark: "called" }
      });
      expect(globalThis.fetch).toHaveBeenCalled();
    } finally {
      globalThis.fetch = original;
    }
  });

  it("posts the mark and logs a refusal or a network failure", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const ok = vi.fn(async () => new Response("{}", { status: 200 }));
    await postClinicSheetMark({
      baseUrl: "https://app.example/",
      secret: "secret",
      body: { spreadsheetId: "s", sheetGid: 1, sheetRow: 2, mark: "called" },
      fetchImpl: ok
    });
    expect(ok).toHaveBeenCalledWith(
      "https://app.example/api/internal/clinic-sheet-mark",
      expect.objectContaining({ method: "POST" })
    );

    const denied = vi.fn(async () => new Response("no", { status: 502 }));
    await postClinicSheetMark({
      baseUrl: "https://app.example",
      secret: "secret",
      body: { spreadsheetId: "s", sheetGid: 1, sheetRow: 2, mark: "called" },
      fetchImpl: denied
    });
    expect(error).toHaveBeenCalledWith("clinic sheet mark answered", 502);

    const down = vi.fn(async () => {
      throw new Error("offline");
    });
    await postClinicSheetMark({
      baseUrl: "https://app.example",
      secret: "secret",
      body: { spreadsheetId: "s", sheetGid: 1, sheetRow: 2, mark: "called" },
      fetchImpl: down
    });
    expect(error).toHaveBeenCalledWith("clinic sheet mark unreachable", expect.any(Error));
    error.mockRestore();
  });
});
