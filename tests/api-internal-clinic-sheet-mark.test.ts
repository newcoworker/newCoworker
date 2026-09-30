import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({ assertCronAuth: vi.fn() }));
vi.mock("@/lib/clinic-sheets/read", () => ({ clinicSheetsKeyFromEnv: vi.fn() }));
vi.mock("@/lib/clinic-sheets/marks", () => ({ markClinicSheetCell: vi.fn() }));

import { POST } from "@/app/api/internal/clinic-sheet-mark/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { clinicSheetsKeyFromEnv } from "@/lib/clinic-sheets/read";
import { markClinicSheetCell } from "@/lib/clinic-sheets/marks";

const KEY = {
  client_email: "clinic-sheets@new-coworker.iam.gserviceaccount.com",
  private_key: "pem",
  project_id: "new-coworker"
};

function req(body: unknown) {
  return new Request("http://localhost/api/internal/clinic-sheet-mark", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
}

describe("api/internal/clinic-sheet-mark", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(clinicSheetsKeyFromEnv).mockReturnValue(KEY);
  });

  it("403 without the cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(req({}));
    expect(res.status).toBe(403);
    expect(markClinicSheetCell).not.toHaveBeenCalled();
  });

  it("400 when the body is not a mark", async () => {
    const res = await POST(req("not-json"));
    expect(res.status).toBe(400);
    const row = await POST(req({ spreadsheetId: "s", sheetGid: 1, sheetRow: 1, mark: "called" }));
    expect(row.status).toBe(400);
    const gid = await POST(req({ spreadsheetId: "s", sheetGid: "nope", sheetRow: "4", mark: "called" }));
    expect(gid.status).toBe(400);
  });

  it("reports not configured when the robot key is missing", async () => {
    vi.mocked(clinicSheetsKeyFromEnv).mockReturnValue(null);
    const res = await POST(req({ spreadsheetId: "s", sheetGid: "7", sheetRow: 4, mark: "called" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ wrote: false, reason: "not_configured" });
    expect(markClinicSheetCell).not.toHaveBeenCalled();
  });

  it("writes and returns a skip reason", async () => {
    vi.mocked(markClinicSheetCell).mockResolvedValue({ ok: true, wrote: false, reason: "already_marked" });
    const res = await POST(req({ spreadsheetId: " sheet ", sheetGid: 7, sheetRow: "4", mark: "texted" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ wrote: false, reason: "already_marked" });
    expect(markClinicSheetCell).toHaveBeenCalledWith(expect.objectContaining({
      spreadsheetId: "sheet",
      sheetGid: 7,
      sheetRow: 4,
      mark: "texted"
    }));
  });

  it("502 when the sheet refuses the write", async () => {
    vi.mocked(markClinicSheetCell).mockResolvedValue({ ok: false, reason: "HTTP 403 denied" });
    const res = await POST(req({ spreadsheetId: "s", sheetGid: 7, sheetRow: 4, mark: "welcome_email" }));
    expect(res.status).toBe(502);
  });

  it("500 when the marker throws", async () => {
    vi.mocked(markClinicSheetCell).mockRejectedValue(new Error("boom"));
    const res = await POST(req({ spreadsheetId: "s", sheetGid: 7, sheetRow: 4, mark: "called" }));
    expect(res.status).toBe(500);
  });
});
