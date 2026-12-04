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

vi.mock("@/lib/meta/tier-cap", () => ({
  getMetaPageCapState: vi.fn(),
  metaUnpauseAllowed: vi.fn()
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
import { getMetaPageCapState, metaUnpauseAllowed } from "@/lib/meta/tier-cap";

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
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "standard",
      cap: 1,
      connectedCount: 1,
      liveCount: 1,
      rows: [
        {
          id: CONN,
          status: "active",
          is_active: true,
          page_id: "page-9",
          created_at: "2026-12-01T00:00:00Z"
        }
      ]
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(true);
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

  it("refuses a reconnect of a paused extra on standard before saving the pending row", async () => {
    // A Standard business with one live Page reconnecting a paused extra
    // would bring it live past the cap. The callback refuses with the
    // dashboard error banner before savePendingMetaConnection, while the
    // row is still paused.
    vi.mocked(verifyMetaOAuthState).mockReturnValue({
      businessId: BIZ,
      connectionId: CONN
    } as never);
    vi.mocked(getMetaConnectionById).mockResolvedValue({
      id: CONN,
      business_id: BIZ,
      page_id: "page-2",
      pageToken: "page-tok"
    } as never);
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "standard",
      cap: 1,
      connectedCount: 3,
      liveCount: 1,
      rows: [
        {
          id: "live-row",
          status: "active",
          is_active: true,
          page_id: "page-1",
          created_at: "2026-12-01T00:00:00Z"
        },
        {
          id: CONN,
          status: "active",
          is_active: false,
          page_id: "page-2",
          created_at: "2026-12-02T00:00:00Z"
        }
      ]
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(false);
    const res = await get(`?code=code-1&state=state-1`);
    expect(res.status).toBe(307);
    expect(queryOf(res).get("error")).toMatch(/exceed this business's Facebook Page limit/);
    expect(savePendingMetaConnection).not.toHaveBeenCalled();
    expect(unsubscribePage).not.toHaveBeenCalled();
  });

  it("lets a reconnect of the already-live row through at the callback", async () => {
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
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "standard",
      cap: 1,
      connectedCount: 1,
      liveCount: 1,
      rows: [
        {
          id: CONN,
          status: "active",
          is_active: true,
          page_id: "page-9",
          created_at: "2026-12-01T00:00:00Z"
        }
      ]
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(true);
    const res = await get(`?code=code-1&state=state-1`);
    expect(res.status).toBe(307);
    expect(queryOf(res).get("meta")).toBe("connected");
    expect(savePendingMetaConnection).toHaveBeenCalled();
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

  it("refuses a bare callback when the first row is a paused extra and another Page is live", async () => {
    // Same Bugbot case (d07479c6) as the connect route: the bare callback
    // would reset the paused first row (clearing its Page grant and
    // unsubscribing it) and then activate would refuse the pick. Refuse
    // with the dashboard error banner before savePendingMetaConnection,
    // leaving the row untouched: still paused, still subscribed.
    vi.mocked(getMetaConnection).mockResolvedValue({
      id: "row-a",
      business_id: BIZ,
      page_id: "page-a",
      pageToken: "page-tok-a"
    } as never);
    const rows = [
      {
        id: "row-a",
        status: "active",
        is_active: false,
        page_id: "page-a",
        created_at: "2026-12-01T00:00:00Z"
      },
      {
        id: "row-b",
        status: "active",
        is_active: true,
        page_id: "page-b",
        created_at: "2026-12-02T00:00:00Z"
      }
    ];
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "standard",
      cap: 1,
      connectedCount: 2,
      liveCount: 1,
      rows
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(false);
    const res = await get(`?code=code-1&state=state-1`);
    expect(res.status).toBe(307);
    expect(queryOf(res).get("error")).toMatch(
      /exceed this business's Facebook Page limit/
    );
    expect(metaUnpauseAllowed).toHaveBeenCalledWith("standard", rows, "row-a");
    expect(savePendingMetaConnection).not.toHaveBeenCalled();
    expect(unsubscribePage).not.toHaveBeenCalled();
  });

  it("lets a bare callback reconnect the already-live first row with paused extras present", async () => {
    // The first row is live and the extras are paused: reconnecting the
    // live first row is a no-op unpause, so the callback still completes.
    vi.mocked(getMetaConnection).mockResolvedValue({
      id: "row-a",
      business_id: BIZ,
      page_id: "page-a",
      pageToken: "page-tok-a"
    } as never);
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "standard",
      cap: 1,
      connectedCount: 3,
      liveCount: 1,
      rows: [
        {
          id: "row-a",
          status: "active",
          is_active: true,
          page_id: "page-a",
          created_at: "2026-12-01T00:00:00Z"
        },
        {
          id: "row-b",
          status: "active",
          is_active: false,
          page_id: "page-b",
          created_at: "2026-12-02T00:00:00Z"
        },
        {
          id: "row-c",
          status: "active",
          is_active: false,
          page_id: "page-c",
          created_at: "2026-12-03T00:00:00Z"
        }
      ]
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(true);
    const res = await get(`?code=code-1&state=state-1`);
    expect(res.status).toBe(307);
    expect(queryOf(res).get("meta")).toBe("connected");
    expect(savePendingMetaConnection).toHaveBeenCalled();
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
