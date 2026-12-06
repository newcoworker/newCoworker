/**
 * GET /api/integrations/meta/connect: the add-another-Page gate.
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
  buildMetaLoginUrl: vi.fn(
    ({ state }: { state: string }) =>
      `https://www.facebook.com/dialog/oauth?state=${state}`
  ),
  createMetaOAuthState: vi.fn((businessId: string, opts?: Record<string, unknown>) =>
    Buffer.from(
      JSON.stringify({ businessId, issuedAt: 123, ...(opts ?? {}) })
    ).toString("base64url")
  ),
  metaCallbackUrl: vi.fn((origin: string) => `${origin}/api/integrations/meta/callback`)
}));

vi.mock("@/lib/db/meta-connections", () => ({
  getMetaConnectionById: vi.fn()
}));

vi.mock("@/lib/meta/tier-cap", () => ({
  MAX_META_CONNECTIONS_ENTERPRISE: 10,
  getMetaPageCapState: vi.fn(),
  metaUnpauseAllowed: vi.fn()
}));

import { GET } from "@/app/api/integrations/meta/connect/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { getMetaConnectionById } from "@/lib/db/meta-connections";
import { buildMetaLoginUrl, createMetaOAuthState } from "@/lib/meta/client";
import { getMetaPageCapState, metaUnpauseAllowed } from "@/lib/meta/tier-cap";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONN = "aaaaaaaa-1111-4111-8111-111111111111";
const OTHER_BIZ = "22222222-2222-4222-8222-222222222222";
const OWNER = { userId: "u1", email: "owner@example.com", isAdmin: false };

function get(query: string) {
  return GET(
    new NextRequest(`http://localhost/api/integrations/meta/connect${query}`)
  );
}

/** A document navigation: a link click sends text/html. */
function getNav(query: string) {
  return GET(
    new NextRequest(`http://localhost/api/integrations/meta/connect${query}`, {
      headers: { accept: "text/html,application/xhtml+xml" }
    })
  );
}

/** A fetch from the card: it asks for JSON and handles both outcomes. */
function getJson(query: string) {
  return GET(
    new NextRequest(`http://localhost/api/integrations/meta/connect${query}`, {
      headers: { accept: "application/json" }
    })
  );
}

/** Decode the mocked OAuth state out of the redirect location. */
function stateFrom(res: Response): Record<string, unknown> {
  const location = res.headers.get("location") ?? "";
  const encoded = new URL(location).searchParams.get("state") ?? "";
  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
}

describe("GET /api/integrations/meta/connect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "enterprise",
      cap: 10,
      connectedCount: 0,
      liveCount: 0,
      rows: []
    } as never);
    vi.mocked(getMetaConnectionById).mockResolvedValue({
      id: CONN,
      business_id: BIZ
    } as never);
  });

  it("redirects to Facebook with a bare state for a plain businessId", async () => {
    // No first row exists yet (a first-time connect), so the cap check
    // has nothing to refuse and the login still starts.
    const res = await get(`?businessId=${BIZ}`);
    expect(res.status).toBe(307);
    expect(buildMetaLoginUrl).toHaveBeenCalled();
    expect(createMetaOAuthState).toHaveBeenCalledWith(BIZ);
    expect(stateFrom(res)).toEqual({ businessId: BIZ, issuedAt: 123 });
    expect(getMetaPageCapState).toHaveBeenCalledWith(BIZ);
    expect(getMetaConnectionById).not.toHaveBeenCalled();
  });

  it("refuses mode=add on a non-enterprise tier and never redirects", async () => {
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "standard",
      cap: 1,
      connectedCount: 1,
      liveCount: 1,
      rows: []
    } as never);
    const res = await get(`?businessId=${BIZ}&mode=add`);
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toMatch(/Enterprise plan/);
    expect(buildMetaLoginUrl).not.toHaveBeenCalled();
  });

  it("refuses mode=add on enterprise at the 10-Page cap and never redirects", async () => {
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "enterprise",
      cap: 10,
      connectedCount: 10,
      liveCount: 10,
      rows: []
    } as never);
    const res = await get(`?businessId=${BIZ}&mode=add`);
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toMatch(/already has 10 connected Facebook Pages/);
    expect(buildMetaLoginUrl).not.toHaveBeenCalled();
  });

  it("redirects with a state carrying mode add when enterprise is under cap", async () => {
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "enterprise",
      cap: 10,
      connectedCount: 3,
      liveCount: 3,
      rows: []
    } as never);
    const res = await get(`?businessId=${BIZ}&mode=add`);
    expect(res.status).toBe(307);
    expect(getMetaPageCapState).toHaveBeenCalledWith(BIZ);
    expect(createMetaOAuthState).toHaveBeenCalledWith(BIZ, { mode: "add" });
    expect(stateFrom(res).mode).toBe("add");
    expect(buildMetaLoginUrl).toHaveBeenCalled();
  });

  it("rejects a mode that is not add", async () => {
    const res = await get(`?businessId=${BIZ}&mode=bogus`);
    expect(res.status).toBe(400);
    expect(getMetaPageCapState).not.toHaveBeenCalled();
    expect(buildMetaLoginUrl).not.toHaveBeenCalled();
  });

  it("rejects a malformed connectionId", async () => {
    const res = await get(`?businessId=${BIZ}&connectionId=not-a-uuid`);
    expect(res.status).toBe(400);
    expect(getMetaConnectionById).not.toHaveBeenCalled();
    expect(buildMetaLoginUrl).not.toHaveBeenCalled();
  });

  it("404s a connectionId that matches no row", async () => {
    vi.mocked(getMetaConnectionById).mockResolvedValue(null as never);
    const res = await get(`?businessId=${BIZ}&connectionId=${CONN}`);
    expect(res.status).toBe(404);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toMatch(/No Meta connection/);
    expect(buildMetaLoginUrl).not.toHaveBeenCalled();
  });

  it("404s a connectionId from another business and signs nothing", async () => {
    vi.mocked(getMetaConnectionById).mockResolvedValue({
      id: CONN,
      business_id: OTHER_BIZ
    } as never);
    const res = await get(`?businessId=${BIZ}&connectionId=${CONN}`);
    expect(res.status).toBe(404);
    expect(createMetaOAuthState).not.toHaveBeenCalled();
    expect(buildMetaLoginUrl).not.toHaveBeenCalled();
  });

  it("redirects with a state carrying the connectionId for a reconnect", async () => {
    vi.mocked(metaUnpauseAllowed).mockReturnValue(true);
    const res = await get(`?businessId=${BIZ}&connectionId=${CONN}`);
    expect(res.status).toBe(307);
    expect(getMetaConnectionById).toHaveBeenCalledWith(CONN);
    expect(getMetaPageCapState).toHaveBeenCalledWith(BIZ);
    expect(createMetaOAuthState).toHaveBeenCalledWith(BIZ, { connectionId: CONN });
    expect(stateFrom(res).connectionId).toBe(CONN);
  });

  it("refuses a reconnect of a paused extra on standard when one Page is already live", async () => {
    // A Standard business downgraded from Enterprise has one live Page
    // plus paused extras. Reconnecting a paused extra would bring it
    // live past the cap, the same as an unpause, so it is refused before
    // any redirect to Facebook.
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
        },
        {
          id: "other-paused",
          status: "active",
          is_active: false,
          page_id: "page-3",
          created_at: "2026-12-03T00:00:00Z"
        }
      ]
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(false);
    const res = await get(`?businessId=${BIZ}&connectionId=${CONN}`);
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toMatch(/exceed this business's Facebook Page limit/);
    expect(buildMetaLoginUrl).not.toHaveBeenCalled();
  });

  it("redirects a document navigation for a refused reconnect back to the integrations page with the refusal", async () => {
    // The Reconnect link is a document navigation: a JSON error would
    // leave the integrations page, so the refusal rides back as ?error=.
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
    const res = await getNav(`?businessId=${BIZ}&connectionId=${CONN}`);
    expect(res.status).toBe(307);
    const url = new URL(res.headers.get("location") ?? "");
    expect(url.pathname).toBe("/dashboard/integrations/meta");
    expect(url.searchParams.get("error")).toMatch(
      /exceed this business's Facebook Page limit/
    );
    expect(buildMetaLoginUrl).not.toHaveBeenCalled();
  });

  it("redirects a document navigation for a refused mode=add back to the integrations page with the refusal", async () => {
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "standard",
      cap: 1,
      connectedCount: 1,
      liveCount: 1,
      rows: []
    } as never);
    const res = await getNav(`?businessId=${BIZ}&mode=add`);
    expect(res.status).toBe(307);
    const url = new URL(res.headers.get("location") ?? "");
    expect(url.pathname).toBe("/dashboard/integrations/meta");
    expect(url.searchParams.get("error")).toMatch(/Enterprise plan/);
    expect(buildMetaLoginUrl).not.toHaveBeenCalled();
  });

  it("answers a JSON client with the login URL instead of a redirect", async () => {
    // The card fetches the connect URL and navigates itself, so it needs
    // the Facebook URL in JSON; a redirect would be followed blindly.
    vi.mocked(metaUnpauseAllowed).mockReturnValue(true);
    const res = await getJson(`?businessId=${BIZ}&connectionId=${CONN}`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { loginUrl: string } };
    expect(json.data.loginUrl).toContain("facebook.com/dialog/oauth");
    expect(createMetaOAuthState).toHaveBeenCalledWith(BIZ, { connectionId: CONN });
  });

  it("redirects a reconnect of the already-live row", async () => {
    vi.mocked(metaUnpauseAllowed).mockReturnValue(true);
    const res = await get(`?businessId=${BIZ}&connectionId=${CONN}`);
    expect(res.status).toBe(307);
    expect(createMetaOAuthState).toHaveBeenCalledWith(BIZ, { connectionId: CONN });
  });

  it("redirects a reconnect of the only remaining Page when nothing else is live", async () => {
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "standard",
      cap: 1,
      connectedCount: 1,
      liveCount: 0,
      rows: [
        {
          id: CONN,
          status: "active",
          is_active: false,
          page_id: "page-2",
          created_at: "2026-12-02T00:00:00Z"
        }
      ]
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(true);
    const res = await get(`?businessId=${BIZ}&connectionId=${CONN}`);
    expect(res.status).toBe(307);
    expect(buildMetaLoginUrl).toHaveBeenCalled();
  });

  it("refuses a bare connect when the first row is a paused extra and another Page is live", async () => {
    // Hand-written Bugbot case (d07479c6): Enterprise connects Page A then
    // Page B; the owner pauses A (the oldest row) and keeps B live; after
    // a downgrade to Standard, B stays live and A stays paused. A bare
    // connect would reset A, clearing its Page grant and unsubscribing it,
    // and then activate would refuse the pick, leaving A pending with no
    // grant and no subscription. Refuse before any redirect instead.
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
    const res = await get(`?businessId=${BIZ}`);
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toMatch(/exceed this business's Facebook Page limit/);
    expect(metaUnpauseAllowed).toHaveBeenCalledWith("standard", rows, "row-a");
    expect(buildMetaLoginUrl).not.toHaveBeenCalled();
  });

  it("redirects a bare connect of the already-live first row with paused extras present", async () => {
    // The first row is live and the extras are paused: reconnecting the
    // live first row is a no-op unpause, so the login still starts.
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
    const res = await get(`?businessId=${BIZ}`);
    expect(res.status).toBe(307);
    expect(createMetaOAuthState).toHaveBeenCalledWith(BIZ);
    expect(stateFrom(res)).toEqual({ businessId: BIZ, issuedAt: 123 });
    expect(buildMetaLoginUrl).toHaveBeenCalled();
  });

  it("requires authentication and a valid businessId", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null as never);
    const res = await get(`?businessId=${BIZ}`);
    expect(res.status).toBe(401);

    const bad = await get(`?businessId=not-a-uuid`);
    expect(bad.status).toBe(400);
  });

  it("lets an admin skip the role check", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ ...OWNER, isAdmin: true } as never);
    const res = await get(`?businessId=${BIZ}`);
    expect(res.status).toBe(307);
    expect(requireBusinessRole).not.toHaveBeenCalled();
  });
});
