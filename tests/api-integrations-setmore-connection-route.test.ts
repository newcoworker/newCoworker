/**
 * Setmore Pro connection route.
 *
 * Pro is on for a business when a refresh token is saved. The save exchanges
 * that token first. A rejection comes back as a validation error and the
 * row is not written.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn(), requireBusinessRole: vi.fn() }));
vi.mock("@/lib/db/setmore-connections", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db/setmore-connections")>(
    "@/lib/db/setmore-connections"
  );
  return {
    SetmoreConnectionError: actual.SetmoreConnectionError,
    deleteSetmoreConnection: vi.fn(),
    getPublicSetmoreConnection: vi.fn(),
    upsertSetmoreConnection: vi.fn()
  };
});

import { DELETE, GET, PUT } from "@/app/api/integrations/setmore/connection/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import {
  SetmoreConnectionError,
  deleteSetmoreConnection,
  getPublicSetmoreConnection,
  upsertSetmoreConnection
} from "@/lib/db/setmore-connections";

const BIZ = "22222222-2222-4222-8222-222222222222";

const PUBLIC_ROW = {
  id: "sm-1",
  business_id: BIZ,
  default_service_key: null,
  default_staff_key: null,
  account_label: null,
  is_active: true,
  has_refresh_token: true,
  created_at: "",
  updated_at: ""
};

async function json(res: Response) {
  return (await res.json()) as { data?: Record<string, unknown>; error?: { message?: string } };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthUser).mockResolvedValue({ email: "o@x.co", isAdmin: false } as never);
  vi.mocked(requireBusinessRole).mockResolvedValue(undefined as never);
  vi.mocked(getPublicSetmoreConnection).mockResolvedValue(PUBLIC_ROW as never);
  vi.mocked(upsertSetmoreConnection).mockResolvedValue(PUBLIC_ROW as never);
  vi.mocked(deleteSetmoreConnection).mockResolvedValue(undefined);
});

describe("GET /api/integrations/setmore/connection", () => {
  it("requires a businessId and a signed-in user", async () => {
    const missing = await GET(new Request("https://x/api/integrations/setmore/connection"));
    expect((await json(missing)).error?.message).toMatch(/businessId/);

    vi.mocked(getAuthUser).mockResolvedValue(null as never);
    const anon = await GET(new Request(`https://x/api/integrations/setmore/connection?businessId=${BIZ}`));
    expect((await json(anon)).error?.message).toMatch(/Authentication/);
  });

  it("reports Pro on only when an active refresh token is saved", async () => {
    const on = await json(
      await GET(new Request(`https://x/api/integrations/setmore/connection?businessId=${BIZ}`))
    );
    expect(on.data).toMatchObject({ enabled: true, connection: { has_refresh_token: true } });
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_settings");

    vi.mocked(getAuthUser).mockResolvedValue({ email: "a@x.co", isAdmin: true } as never);
    vi.mocked(getPublicSetmoreConnection).mockResolvedValue(null);
    const off = await json(
      await GET(new Request(`https://x/api/integrations/setmore/connection?businessId=${BIZ}`))
    );
    expect(off.data).toEqual({ enabled: false, connection: null });
    expect(requireBusinessRole).toHaveBeenCalledTimes(1);
  });
});

describe("PUT /api/integrations/setmore/connection", () => {
  function put(body: unknown) {
    return PUT(
      new Request("https://x/api/integrations/setmore/connection", {
        method: "PUT",
        body: JSON.stringify(body)
      })
    );
  }

  it("saves a connection after the token exchange succeeds", async () => {
    const res = await json(await put({ businessId: BIZ, refreshToken: "refresh-1" }));
    expect(res.data).toMatchObject({ enabled: true, connection: { has_refresh_token: true } });
    expect(upsertSetmoreConnection).toHaveBeenCalledWith(BIZ, {
      refreshToken: "refresh-1",
      defaultServiceKey: undefined,
      defaultStaffKey: undefined
    });
  });

  it("rejects a token Setmore will not exchange, and one it could not check", async () => {
    vi.mocked(upsertSetmoreConnection).mockRejectedValueOnce(
      new SetmoreConnectionError("refresh_token_rejected")
    );
    const rejected = await json(await put({ businessId: BIZ, refreshToken: "nope" }));
    expect(rejected.error?.message).toBe(
      "Setmore did not accept that refresh token. Check the token Setmore emailed you and try again."
    );

    vi.mocked(upsertSetmoreConnection).mockRejectedValueOnce(
      new SetmoreConnectionError("refresh_token_unverified")
    );
    const unverified = await json(await put({ businessId: BIZ, refreshToken: "later" }));
    expect(unverified.error?.message).toBe(
      "Setmore could not be reached to check that refresh token. Nothing was saved. Try again."
    );

    vi.mocked(upsertSetmoreConnection).mockRejectedValueOnce(
      new SetmoreConnectionError("refresh_token_required")
    );
    const missing = await json(await put({ businessId: BIZ }));
    expect(missing.error?.message).toMatch(/refresh token is required/);

    vi.mocked(upsertSetmoreConnection).mockRejectedValueOnce(
      new SetmoreConnectionError("service_key_invalid")
    );
    const keys = await json(await put({ businessId: BIZ, refreshToken: "ok", defaultServiceKey: "x" }));
    expect(keys.error?.message).toMatch(/service and staff keys/);
  });
});

describe("DELETE /api/integrations/setmore/connection", () => {
  it("removes the row and reports Pro off", async () => {
    const res = await json(
      await DELETE(
        new Request("https://x/api/integrations/setmore/connection", {
          method: "DELETE",
          body: JSON.stringify({ businessId: BIZ })
        })
      )
    );
    expect(res.data).toEqual({ enabled: false, connection: null });
    expect(deleteSetmoreConnection).toHaveBeenCalledWith(BIZ);
  });
});
