import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/clinic-sheets/webhook", () => ({
  ingestClinicSheetPush: vi.fn()
}));

import { POST } from "@/app/api/webhooks/clinic-sheet-row/route";
import { ingestClinicSheetPush } from "@/lib/clinic-sheets/webhook";

function request(body: string, secret: string | null) {
  const headers = new Headers({ "content-type": "application/json" });
  if (secret !== null) headers.set("x-clinic-sheet-secret", secret);
  return new Request("http://localhost/api/webhooks/clinic-sheet-row", {
    method: "POST",
    headers,
    body
  });
}

describe("POST /api/webhooks/clinic-sheet-row", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("passes the header and parsed body to the ingest", async () => {
    vi.mocked(ingestClinicSheetPush).mockResolvedValue({ ok: true, data: { enqueued: true } });
    const res = await POST(request(JSON.stringify({ spreadsheetId: "sheet" }), "top-secret"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, data: { enqueued: true } });
    expect(ingestClinicSheetPush).toHaveBeenCalledWith({
      presentedSecret: "top-secret",
      body: { spreadsheetId: "sheet" }
    });
  });

  it("passes a skipped result through", async () => {
    vi.mocked(ingestClinicSheetPush).mockResolvedValue({
      ok: true,
      data: { skipped: true, reason: "already_seen" }
    });
    const res = await POST(request("{}", "top-secret"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.reason).toBe("already_seen");
  });

  it("maps a refused secret to 401", async () => {
    vi.mocked(ingestClinicSheetPush).mockResolvedValue({
      ok: false,
      code: "UNAUTHORIZED",
      message: "Invalid webhook secret"
    });
    const res = await POST(request("{}", null));
    const body = await res.json();
    expect(res.status).toBe(401);
    expect(body).toEqual({
      ok: false,
      error: { code: "UNAUTHORIZED", message: "Invalid webhook secret" }
    });
    expect(ingestClinicSheetPush).toHaveBeenCalledWith({
      presentedSecret: null,
      body: {}
    });
  });

  it("hands invalid JSON to ingest as null", async () => {
    vi.mocked(ingestClinicSheetPush).mockResolvedValue({
      ok: false,
      code: "VALIDATION_ERROR",
      message: "Expected object, received null"
    });
    const res = await POST(request("{", "top-secret"));
    expect(res.status).toBe(400);
    expect(ingestClinicSheetPush).toHaveBeenCalledWith({
      presentedSecret: "top-secret",
      body: null
    });
  });

  it("maps an ingest throw to the standard 500", async () => {
    vi.mocked(ingestClinicSheetPush).mockRejectedValue(new Error("boom"));
    const res = await POST(request("{}", "top-secret"));
    const body = await res.json();
    expect(res.status).toBe(500);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
  });
});
