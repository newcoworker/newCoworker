/**
 * Owner Ageless connection route. A row can exist with no API key,
 * because the webhook URL is ours. The key never comes back to the client.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn(), requireBusinessRole: vi.fn() }));
vi.mock("@/lib/db/ageless-connections", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db/ageless-connections")>(
    "@/lib/db/ageless-connections"
  );
  return {
    AgelessConnectionError: actual.AgelessConnectionError,
    deleteAgelessConnection: vi.fn(),
    getDashboardAgelessConnection: vi.fn(),
    upsertAgelessConnection: vi.fn()
  };
});

import { DELETE, GET, PUT } from "@/app/api/integrations/ageless/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { AGELESS_PORTAL_GAPS } from "@/lib/ageless/catalog";
import {
  AgelessConnectionError,
  deleteAgelessConnection,
  getDashboardAgelessConnection,
  upsertAgelessConnection
} from "@/lib/db/ageless-connections";

const BIZ = "22222222-2222-4222-8222-222222222222";

const ROW = {
  id: "ag-1",
  business_id: BIZ,
  api_base_url: null,
  webhook_token: "token-token-token-token",
  is_active: true,
  has_api_key: false,
  last_webhook_at: null,
  last_poll_at: null,
  last_poll_status: null,
  created_at: "",
  updated_at: ""
};

async function json(res: Response) {
  return (await res.json()) as { ok?: boolean; data?: Record<string, unknown>; error?: { message?: string; code?: string } };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthUser).mockResolvedValue({ email: "o@x.co", isAdmin: false } as never);
  vi.mocked(requireBusinessRole).mockResolvedValue(undefined as never);
  vi.mocked(getDashboardAgelessConnection).mockResolvedValue(ROW as never);
  vi.mocked(upsertAgelessConnection).mockResolvedValue(ROW as never);
  vi.mocked(deleteAgelessConnection).mockResolvedValue(undefined);
});

describe("GET /api/integrations/ageless", () => {
  it("requires a business id and a signed-in owner", async () => {
    const missing = await GET(new Request("https://x/api/integrations/ageless"));
    expect(missing.status).toBe(400);
    expect((await json(missing)).error?.message).toMatch(/businessId/);

    const bad = await GET(new Request("https://x/api/integrations/ageless?businessId=nope"));
    expect(bad.status).toBe(400);

    vi.mocked(getAuthUser).mockResolvedValue(null as never);
    const anon = await GET(new Request(`https://x/api/integrations/ageless?businessId=${BIZ}`));
    expect(anon.status).toBe(401);

    vi.mocked(getAuthUser).mockResolvedValue({ email: "", isAdmin: false } as never);
    const blank = await GET(new Request(`https://x/api/integrations/ageless?businessId=${BIZ}`));
    expect(blank.status).toBe(401);
    expect(getDashboardAgelessConnection).not.toHaveBeenCalled();
  });

  it("returns the dashboard row, the portal gaps, and skips the role check for an admin", async () => {
    const owner = await json(await GET(new Request(`https://x/api/integrations/ageless?businessId=${BIZ}`)));
    expect(owner.data).toMatchObject({
      connection: { webhook_token: ROW.webhook_token, has_api_key: false },
      pollingPublished: false,
      portalGaps: AGELESS_PORTAL_GAPS
    });
    expect(owner.data?.connection).not.toHaveProperty("apiKey");
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_settings");

    vi.mocked(getAuthUser).mockResolvedValue({ email: "a@x.co", isAdmin: true } as never);
    vi.mocked(getDashboardAgelessConnection).mockResolvedValue(null);
    const admin = await json(await GET(new Request(`https://x/api/integrations/ageless?businessId=${BIZ}`)));
    expect(admin.data).toMatchObject({ connection: null, pollingPublished: false });
    expect(requireBusinessRole).toHaveBeenCalledTimes(1);
  });

  it("turns a read failure into a 500", async () => {
    vi.mocked(getDashboardAgelessConnection).mockRejectedValue(new Error("db"));
    const res = await GET(new Request(`https://x/api/integrations/ageless?businessId=${BIZ}`));
    expect(res.status).toBe(500);
  });
});

describe("PUT /api/integrations/ageless", () => {
  function put(body: unknown) {
    return PUT(
      new Request("https://x/api/integrations/ageless", {
        method: "PUT",
        body: typeof body === "string" ? body : JSON.stringify(body)
      })
    );
  }

  it("saves the pasted key and base URL for this business only", async () => {
    const res = await json(
      await put({ businessId: BIZ, apiKey: "secret", apiBaseUrl: "https://api.example.com", isActive: false })
    );
    expect(res.data).toMatchObject({ pollingPublished: false, connection: { business_id: BIZ } });
    expect(upsertAgelessConnection).toHaveBeenCalledWith(BIZ, {
      apiKey: "secret",
      apiBaseUrl: "https://api.example.com",
      isActive: false
    });

    await put({ businessId: BIZ, apiKey: null, apiBaseUrl: null, isActive: true });
    expect(upsertAgelessConnection).toHaveBeenLastCalledWith(BIZ, {
      apiKey: null,
      apiBaseUrl: null,
      isActive: true
    });
  });

  it("rejects a bad body, a refused URL, and an unsigned user", async () => {
    const junk = await put("not-json");
    expect(junk.status).toBe(400);

    const tooLong = await put({ businessId: BIZ, apiKey: "k".repeat(4097) });
    expect(tooLong.status).toBe(400);
    expect(upsertAgelessConnection).not.toHaveBeenCalled();

    vi.mocked(upsertAgelessConnection).mockRejectedValueOnce(new AgelessConnectionError("base_url_private"));
    const refused = await json(await put({ businessId: BIZ, apiBaseUrl: "https://10.0.0.5" }));
    expect(refused.error).toMatchObject({ code: "VALIDATION_ERROR", message: "base_url_private" });

    vi.mocked(upsertAgelessConnection).mockRejectedValueOnce(new Error("db"));
    expect((await put({ businessId: BIZ })).status).toBe(500);

    vi.mocked(getAuthUser).mockResolvedValue(null as never);
    const anon = await put({ businessId: BIZ });
    expect(anon.status).toBe(401);
  });
});

describe("DELETE /api/integrations/ageless", () => {
  function del(body: unknown) {
    return DELETE(
      new Request("https://x/api/integrations/ageless", {
        method: "DELETE",
        body: typeof body === "string" ? body : JSON.stringify(body)
      })
    );
  }

  it("removes the row", async () => {
    const res = await json(await del({ businessId: BIZ }));
    expect(res.data).toEqual({ deleted: true });
    expect(deleteAgelessConnection).toHaveBeenCalledWith(BIZ);
  });

  it("rejects a bad body, an unsigned user, and a delete failure", async () => {
    expect((await del("not-json")).status).toBe(400);
    vi.mocked(getAuthUser).mockResolvedValue(null as never);
    expect((await del({ businessId: BIZ })).status).toBe(401);
    vi.mocked(getAuthUser).mockResolvedValue({ email: "o@x.co", isAdmin: false } as never);
    vi.mocked(deleteAgelessConnection).mockRejectedValue(new Error("db"));
    expect((await del({ businessId: BIZ })).status).toBe(500);
  });
});
