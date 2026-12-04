/**
 * GET /api/integrations/meta/callback: the add-another-Page and reconnect
 * branches of the OAuth callback.
 *
 * Route files sit outside the coverage gate (`src/lib/**`), so these are
 * hand-written rather than implied by the threshold.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));

vi.mock("@/lib/meta/client", () => ({
  exchangeCodeForToken: vi.fn(),
  exchangeForLongLivedToken: vi.fn(),
  getUserProfile: vi.fn(),
  metaCallbackUrl: vi.fn((origin: string) => `${origin}/api/integrations/meta/callback`),
  unsubscribePage: vi.fn(),
  verifyMetaOAuthState: vi.fn()
}));

vi.mock("@/lib/db/meta-connections", () => ({
  getMetaConnection: vi.fn(),
  getMetaConnectionById: vi.fn(),
  getMetaPageClaim: vi.fn(),
  savePendingMetaConnection: vi.fn(),
  insertPendingMetaConnection: vi.fn(),
  MetaConnectionValidationError: class MetaConnectionValidationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "MetaConnectionValidationError";
    }
  }
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { GET } from "@/app/api/integrations/meta/callback/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import {
  exchangeCodeForToken,
  exchangeForLongLivedToken,
  getUserProfile,
  unsubscribePage,
  verifyMetaOAuthState
} from "@/lib/meta/client";
import {
  MetaConnectionValidationError,
  getMetaConnection,
  getMetaConnectionById,
  getMetaPageClaim,
  insertPendingMetaConnection,
  savePendingMetaConnection
} from "@/lib/db/meta-connections";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONN = "aaaaaaaa-1111-4111-8111-111111111111";
const OWNER = { userId: "u1", email: "owner@example.com", isAdmin: false };

function get(query: string) {
  return GET(
    new NextRequest(`http://localhost/api/integrations/meta/callback${query}`)
  );
}

function queryOf(res: Response): URLSearchParams {
  return new URL(res.headers.get("location") ?? "http://localhost/").searchParams;
}

describe("GET /api/integrations/meta/callback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(verifyMetaOAuthState).mockReturnValue({ businessId: BIZ } as never);
    vi.mocked(exchangeCodeForToken).mockResolvedValue("short-token");
    vi.mocked(exchangeForLongLivedToken).mockResolvedValue("long-token");
    vi.mocked(getUserProfile).mockResolvedValue({ id: "fb-user-1", name: "Brian Lane" });
    vi.mocked(getMetaConnection).mockResolvedValue(null as never);
    vi.mocked(getMetaConnectionById).mockResolvedValue(null as never);
    vi.mocked(getMetaPageClaim).mockResolvedValue(null as never);
    vi.mocked(savePendingMetaConnection).mockResolvedValue({ id: "mc-1" } as never);
    vi.mocked(insertPendingMetaConnection).mockResolvedValue({ id: "mc-2" } as never);
  });

  it("inserts a fresh pending row for mode=add and never resets the first row", async () => {
    vi.mocked(verifyMetaOAuthState).mockReturnValue({
      businessId: BIZ,
      mode: "add"
    } as never);
    const res = await get(`?code=code-1&state=state-1`);
    expect(res.status).toBe(307);
    expect(queryOf(res).get("meta")).toBe("connected");
    expect(insertPendingMetaConnection).toHaveBeenCalledWith({
      businessId: BIZ,
      userToken: "long-token",
      accountName: "Brian Lane",
      metaUserId: "fb-user-1"
    });
    expect(savePendingMetaConnection).not.toHaveBeenCalled();
    expect(getMetaConnection).not.toHaveBeenCalled();
    expect(getMetaConnectionById).not.toHaveBeenCalled();
    expect(unsubscribePage).not.toHaveBeenCalled();
  });

  it("surfaces the unfinished-add error in the dashboard redirect", async () => {
    vi.mocked(verifyMetaOAuthState).mockReturnValue({
      businessId: BIZ,
      mode: "add"
    } as never);
    vi.mocked(insertPendingMetaConnection).mockRejectedValue(
      new MetaConnectionValidationError(
        "Another Facebook add is still unfinished for this business. Finish picking its Page first, then add another."
      )
    );
    const res = await get(`?code=code-1&state=state-1`);
    expect(res.status).toBe(307);
    expect(queryOf(res).get("error")).toBe(
      "Another Facebook add is still unfinished for this business. Finish picking its Page first, then add another."
    );
    expect(savePendingMetaConnection).not.toHaveBeenCalled();
  });

  it("keeps the generic banner for a non-validation add failure", async () => {
    vi.mocked(verifyMetaOAuthState).mockReturnValue({
      businessId: BIZ,
      mode: "add"
    } as never);
    vi.mocked(insertPendingMetaConnection).mockRejectedValue(new Error("db down"));
    const res = await get(`?code=code-1&state=state-1`);
    expect(res.status).toBe(307);
    expect(queryOf(res).get("error")).toMatch(/Could not complete/);
  });

  it("resets only the named row for a connectionId reconnect", async () => {
    vi.mocked(verifyMetaOAuthState).mockReturnValue({
      businessId: BIZ,
      connectionId: CONN
    } as never);
    vi.mocked(getMetaConnectionById).mockResolvedValue({
      id: CONN,
      business_id: BIZ,
      page_id: "page-9",
      pageToken: "page-tok"
    } as never);
    const res = await get(`?code=code-1&state=state-1`);
    expect(res.status).toBe(307);
    expect(queryOf(res).get("meta")).toBe("connected");
    expect(getMetaConnectionById).toHaveBeenCalledWith(CONN);
    expect(getMetaConnection).not.toHaveBeenCalled();
    expect(savePendingMetaConnection).toHaveBeenCalledWith({
      businessId: BIZ,
      userToken: "long-token",
      accountName: "Brian Lane",
      metaUserId: "fb-user-1",
      connectionId: CONN
    });
    expect(insertPendingMetaConnection).not.toHaveBeenCalled();
    // The pre-reset capture used THAT row, so its Page is unsubscribed
    // while no other row claims it.
    expect(getMetaPageClaim).toHaveBeenCalledWith("page-9");
    expect(unsubscribePage).toHaveBeenCalledWith("page-9", "page-tok");
  });

  it("does not unsubscribe the named row's Page when another row claims it", async () => {
    vi.mocked(verifyMetaOAuthState).mockReturnValue({
      businessId: BIZ,
      connectionId: CONN
    } as never);
    vi.mocked(getMetaConnectionById).mockResolvedValue({
      id: CONN,
      business_id: BIZ,
      page_id: "page-9",
      pageToken: "page-tok"
    } as never);
    vi.mocked(getMetaPageClaim).mockResolvedValue({
      id: "other-conn",
      business_id: BIZ
    } as never);
    const res = await get(`?code=code-1&state=state-1`);
    expect(res.status).toBe(307);
    expect(savePendingMetaConnection).toHaveBeenCalled();
    expect(unsubscribePage).not.toHaveBeenCalled();
  });

  it("keeps the bare path on the first row", async () => {
    vi.mocked(getMetaConnection).mockResolvedValue({
      id: "mc-1",
      business_id: BIZ,
      page_id: "page-9",
      pageToken: "page-tok"
    } as never);
    const res = await get(`?code=code-1&state=state-1`);
    expect(res.status).toBe(307);
    expect(queryOf(res).get("meta")).toBe("connected");
    expect(getMetaConnection).toHaveBeenCalledWith(BIZ);
    expect(savePendingMetaConnection).toHaveBeenCalledWith({
      businessId: BIZ,
      userToken: "long-token",
      accountName: "Brian Lane",
      metaUserId: "fb-user-1"
    });
    expect(insertPendingMetaConnection).not.toHaveBeenCalled();
    expect(unsubscribePage).toHaveBeenCalledWith("page-9", "page-tok");
  });

  it("redirects a cancelled dialog and a missing code/state to the dashboard", async () => {
    const cancelled = await get(`?error=access_denied&error_description=nope`);
    expect(cancelled.status).toBe(307);
    expect(queryOf(cancelled).get("error")).toBe("nope");

    const missing = await get(`?code=code-1`);
    expect(missing.status).toBe(307);
    expect(queryOf(missing).get("error")).toMatch(/Missing Facebook login response/);
  });

  it("redirects an expired state and an unauthenticated session", async () => {
    vi.mocked(verifyMetaOAuthState).mockReturnValue(null as never);
    const expired = await get(`?code=code-1&state=state-1`);
    expect(expired.status).toBe(307);
    expect(queryOf(expired).get("error")).toMatch(/expired/);

    vi.mocked(verifyMetaOAuthState).mockReturnValue({ businessId: BIZ } as never);
    vi.mocked(getAuthUser).mockResolvedValue(null as never);
    const anon = await get(`?code=code-1&state=state-1`);
    expect(anon.status).toBe(307);
    expect(queryOf(anon).get("error")).toMatch(/Sign in/);
  });
});
