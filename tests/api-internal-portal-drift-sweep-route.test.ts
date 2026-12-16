import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: vi.fn()
}));
vi.mock("@/lib/cron/sweep-run", () => ({
  withSweepRun: (_sweep: string, handler: (req: Request) => Promise<Response>) => handler
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));
vi.mock("../supabase/functions/_shared/ai_flows/portal_drift", () => ({
  runPortalDriftSweep: vi.fn(),
  clearDriftAlert: vi.fn()
}));

import { POST } from "@/app/api/internal/portal-drift-sweep/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { logger } from "@/lib/logger";
import { clearDriftAlert, runPortalDriftSweep } from "../supabase/functions/_shared/ai_flows/portal_drift";

const request = () =>
  new Request("https://example.com/api/internal/portal-drift-sweep", { method: "POST" });

describe("POST /api/internal/portal-drift-sweep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({} as never);
    vi.mocked(dispatchUrgentNotification).mockResolvedValue({} as never);
  });

  it("rejects a bad cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(request());
    expect(res.status).toBe(403);
    expect(runPortalDriftSweep).not.toHaveBeenCalled();
  });

  it("returns 500 when the watch query fails", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true); // pragma: allowlist secret
    vi.mocked(runPortalDriftSweep).mockResolvedValue({ ok: false, error: "permission denied" });
    const res = await POST(request());
    expect(res.status).toBe(500);
    expect(logger.error).toHaveBeenCalled();
  });

  it("notifies once per new drift and stays quiet when nothing changed", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true); // pragma: allowlist secret
    vi.mocked(runPortalDriftSweep).mockResolvedValue({
      ok: true, // pragma: allowlist secret
      watched: 1,
      snapshotted: 1,
      drifted: [
        {
          businessId: "11111111-1111-4111-8111-111111111111",
          portalKey: "clever-accept",
          watchId: "watch-1",
          detail: "Removed: Next"
        }
      ],
      unchanged: 0,
      skipped: 0,
      deferred: 0,
      errors: ["clever-accept: touch failed"]
    });
    const res = await POST(request());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true); // pragma: allowlist secret
    expect(body.data.drifted).toHaveLength(1);
    expect(dispatchUrgentNotification).toHaveBeenCalledOnce();
    expect(vi.mocked(dispatchUrgentNotification).mock.calls[0]?.[0]).toMatchObject({
      businessId: "11111111-1111-4111-8111-111111111111",
      dashboardOnly: true, // pragma: allowlist secret
      kind: "urgent_alert"
    });
    expect(logger.info).toHaveBeenCalled();

    vi.mocked(runPortalDriftSweep).mockResolvedValue({
      ok: true, // pragma: allowlist secret
      watched: 0,
      snapshotted: 0,
      drifted: [],
      unchanged: 0,
      skipped: 0,
      deferred: 0,
      errors: []
    });
    const quiet = await POST(request());
    expect(quiet.status).toBe(200);
    expect(dispatchUrgentNotification).toHaveBeenCalledOnce();
    expect(clearDriftAlert).toHaveBeenCalledOnce();
  });

  it("keeps the other alerts when one dispatch throws", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true); // pragma: allowlist secret
    vi.mocked(dispatchUrgentNotification)
      .mockRejectedValueOnce(new Error("smtp down"))
      .mockRejectedValueOnce("nope");
    vi.mocked(runPortalDriftSweep).mockResolvedValue({
      ok: true, // pragma: allowlist secret
      watched: 2,
      snapshotted: 2,
      drifted: [
        {
          businessId: "11111111-1111-4111-8111-111111111111",
          portalKey: "a",
          watchId: "watch-a",
          detail: "Added: Continue"
        },
        {
          businessId: "11111111-1111-4111-8111-111111111111",
          portalKey: "b",
          watchId: "watch-b",
          detail: "Removed: Next"
        }
      ],
      unchanged: 0,
      skipped: 0,
      deferred: 0,
      errors: []
    });
    const res = await POST(request());
    expect(res.status).toBe(200);
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(2);
    expect(clearDriftAlert).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalled();
  });

  it("returns 500 when the sweep throws", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true); // pragma: allowlist secret
    vi.mocked(runPortalDriftSweep).mockRejectedValue(new Error("boom"));
    const res = await POST(request());
    expect(res.status).toBe(500);

    vi.mocked(runPortalDriftSweep).mockRejectedValue("nope");
    const other = await POST(request());
    expect(other.status).toBe(500);
  });
});
