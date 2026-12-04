/**
 * PATCH /api/integrations/meta, the two intents this route accepts:
 * soft-disable/re-enable, and setting the owner-entered Conversions API
 * dataset id (Meta's platform flow has the ADVERTISER create the dataset in
 * Events Manager, so it is an input, never something we discover).
 *
 * Route files sit outside the coverage gate (`src/lib/**`), so these are
 * hand-written rather than implied by the threshold.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));

vi.mock("@/lib/db/meta-connections", () => ({
  activateMetaConnection: vi.fn(),
  deleteMetaConnection: vi.fn(),
  deleteMetaConnectionById: vi.fn(),
  getMetaConnection: vi.fn(),
  getMetaConnectionById: vi.fn(),
  getMetaPageClaim: vi.fn(),
  getPublicMetaConnection: vi.fn(),
  getPublicMetaConnectionById: vi.fn(),
  listPublicMetaConnections: vi.fn(),
  setMetaConnectionActive: vi.fn(),
  setMetaConnectionActiveById: vi.fn(),
  setMetaConnectionDataset: vi.fn(),
  setMetaConnectionDatasetById: vi.fn(),
  setMetaConnectionDmAutoReply: vi.fn(),
  setMetaConnectionDmAutoReplyById: vi.fn(),
  setMetaConnectionLabel: vi.fn(),
  setMetaConnectionLabelById: vi.fn()
}));

vi.mock("@/lib/meta/client", () => ({
  getLinkedInstagramAccount: vi.fn(),
  listManagedPages: vi.fn(),
  subscribePageToLeadgen: vi.fn(),
  unsubscribePage: vi.fn()
}));

vi.mock("@/lib/meta/tier-cap", () => ({
  MAX_META_CONNECTIONS_ENTERPRISE: 10,
  getMetaPageCapState: vi.fn(),
  metaUnpauseAllowed: vi.fn()
}));

import { DELETE, GET, PATCH, POST } from "@/app/api/integrations/meta/route";
import {
  activateMetaConnection,
  deleteMetaConnection,
  deleteMetaConnectionById,
  getMetaConnection,
  getMetaConnectionById,
  getMetaPageClaim,
  getPublicMetaConnection,
  getPublicMetaConnectionById,
  listPublicMetaConnections,
  setMetaConnectionActive,
  setMetaConnectionActiveById,
  setMetaConnectionDataset,
  setMetaConnectionDatasetById,
  setMetaConnectionDmAutoReply,
  setMetaConnectionDmAutoReplyById,
  setMetaConnectionLabel,
  setMetaConnectionLabelById
} from "@/lib/db/meta-connections";
import { listManagedPages, subscribePageToLeadgen, unsubscribePage } from "@/lib/meta/client";
import { getMetaPageCapState, metaUnpauseAllowed } from "@/lib/meta/tier-cap";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";

const BIZ = "11111111-1111-4111-8111-111111111111";
const OWNER = { userId: "u1", email: "owner@example.com", isAdmin: false };
const CONNECTED = {
  business_id: BIZ,
  status: "active" as const,
  page_id: "page-9",
  dataset_id: null,
  capi_enabled: true,
  is_active: true
};

function patch(body: Record<string, unknown>) {
  return PATCH(
    new Request("http://localhost/api/integrations/meta", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    })
  );
}

describe("PATCH /api/integrations/meta", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(getPublicMetaConnection).mockResolvedValue(CONNECTED as never);
    vi.mocked(setMetaConnectionActive).mockResolvedValue(CONNECTED as never);
    vi.mocked(setMetaConnectionDataset).mockResolvedValue({
      ...CONNECTED,
      dataset_id: "1234567890123456"
    } as never);
    vi.mocked(setMetaConnectionDmAutoReply).mockResolvedValue({
      ...CONNECTED,
      dm_auto_reply_enabled: false
    } as never);
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "starter",
      cap: 1,
      connectedCount: 0,
      liveCount: 0,
      rows: []
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(true);
  });

  it("saves a numeric dataset id and returns the updated row", async () => {
    const res = await patch({ businessId: BIZ, datasetId: "1234567890123456" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { dataset_id: string } };
    expect(json.data.dataset_id).toBe("1234567890123456");
    expect(setMetaConnectionDataset).toHaveBeenCalledWith(BIZ, "1234567890123456");
    expect(setMetaConnectionActive).not.toHaveBeenCalled();
  });

  it("treats an empty string as clearing the dataset (feedback loop off)", async () => {
    vi.mocked(setMetaConnectionDataset).mockResolvedValue({
      ...CONNECTED,
      dataset_id: null
    } as never);
    const res = await patch({ businessId: BIZ, datasetId: "" });
    expect(res.status).toBe(200);
    expect(setMetaConnectionDataset).toHaveBeenCalledWith(BIZ, null);
  });

  it("rejects a non-numeric dataset id instead of storing a value every upload would 400 on", async () => {
    const res = await patch({ businessId: BIZ, datasetId: "ds_abc" });
    expect(res.status).toBe(400);
    expect(setMetaConnectionDataset).not.toHaveBeenCalled();
  });

  it("refuses both intents at once, and neither", async () => {
    expect((await patch({ businessId: BIZ, isActive: false, datasetId: "1" })).status).toBe(400);
    expect((await patch({ businessId: BIZ, isActive: false, dmAutoReply: false })).status).toBe(400);
    expect((await patch({ businessId: BIZ, datasetId: "1", dmAutoReply: true })).status).toBe(400);
    expect((await patch({ businessId: BIZ })).status).toBe(400);
    expect(setMetaConnectionDataset).not.toHaveBeenCalled();
    expect(setMetaConnectionActive).not.toHaveBeenCalled();
    expect(setMetaConnectionDmAutoReply).not.toHaveBeenCalled();
  });

  it("explains that a dataset needs a connected Page when no ACTIVE row matched", async () => {
    vi.mocked(setMetaConnectionDataset).mockResolvedValue(null as never);
    const res = await patch({ businessId: BIZ, datasetId: "1234567890123456" });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toMatch(/Pick the Page/i);
  });

  it("still soft-disables through the isActive intent", async () => {
    const res = await patch({ businessId: BIZ, isActive: false });
    expect(res.status).toBe(200);
    expect(setMetaConnectionActive).toHaveBeenCalledWith(BIZ, false);
    expect(setMetaConnectionDataset).not.toHaveBeenCalled();
  });

  it("404s when the business has no Meta connection at all", async () => {
    vi.mocked(getPublicMetaConnection).mockResolvedValue(null as never);
    const res = await patch({ businessId: BIZ, datasetId: "1234567890123456" });
    expect(res.status).toBe(404);
    expect(setMetaConnectionDataset).not.toHaveBeenCalled();
  });

  it("requires authentication", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null as never);
    const res = await patch({ businessId: BIZ, datasetId: "1234567890123456" });
    expect(res.status).toBe(401);
  });

  it("turns DM auto-reply off and on without touching the other intents", async () => {
    const off = await patch({ businessId: BIZ, dmAutoReply: false });
    expect(off.status).toBe(200);
    const offJson = (await off.json()) as { data: { dm_auto_reply_enabled: boolean } };
    expect(offJson.data.dm_auto_reply_enabled).toBe(false);
    expect(setMetaConnectionDmAutoReply).toHaveBeenCalledWith(BIZ, false);
    expect(setMetaConnectionActive).not.toHaveBeenCalled();
    expect(setMetaConnectionDataset).not.toHaveBeenCalled();

    vi.mocked(setMetaConnectionDmAutoReply).mockResolvedValue({
      ...CONNECTED,
      dm_auto_reply_enabled: true
    } as never);
    const on = await patch({ businessId: BIZ, dmAutoReply: true });
    expect(on.status).toBe(200);
    expect(setMetaConnectionDmAutoReply).toHaveBeenCalledWith(BIZ, true);
  });

  it("404s a DM auto-reply change when the business has no Meta connection", async () => {
    vi.mocked(getPublicMetaConnection).mockResolvedValue(null as never);
    const res = await patch({ businessId: BIZ, dmAutoReply: false });
    expect(res.status).toBe(404);
    expect(setMetaConnectionDmAutoReply).not.toHaveBeenCalled();
  });

  it("refuses a teammate who cannot manage settings", async () => {
    vi.mocked(requireBusinessRole).mockRejectedValue(
      Object.assign(new Error("Forbidden"), { status: 403 })
    );
    const res = await patch({ businessId: BIZ, dmAutoReply: false });
    expect(res.status).toBe(403);
    expect(setMetaConnectionDmAutoReply).not.toHaveBeenCalled();
  });

  it("lets an admin using view-as change the switch, same as the rest of the card", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ ...OWNER, isAdmin: true } as never);
    const res = await patch({ businessId: BIZ, dmAutoReply: false });
    expect(res.status).toBe(200);
    expect(requireBusinessRole).not.toHaveBeenCalled();
    expect(setMetaConnectionDmAutoReply).toHaveBeenCalledWith(BIZ, false);
  });

  it("refuses an unpause that would exceed the Page cap", async () => {
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "starter",
      cap: 1,
      connectedCount: 1,
      liveCount: 1,
      rows: [{ id: "other", status: "active", is_active: true, page_id: "page-1" }]
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(false);
    const res = await patch({ businessId: BIZ, isActive: true });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toMatch(/would exceed.*Facebook Page limit/);
    expect(setMetaConnectionActive).not.toHaveBeenCalled();
  });

  it("allows unpausing the same already-live row (no-op re-unpause)", async () => {
    const res = await patch({ businessId: BIZ, isActive: true });
    expect(res.status).toBe(200);
    expect(getMetaPageCapState).toHaveBeenCalledWith(BIZ);
    expect(metaUnpauseAllowed).toHaveBeenCalled();
    expect(setMetaConnectionActive).toHaveBeenCalledWith(BIZ, true);
  });

  it("never cap-checks a pause", async () => {
    const res = await patch({ businessId: BIZ, isActive: false });
    expect(res.status).toBe(200);
    expect(getMetaPageCapState).not.toHaveBeenCalled();
    expect(metaUnpauseAllowed).not.toHaveBeenCalled();
    expect(setMetaConnectionActive).toHaveBeenCalledWith(BIZ, false);
  });

  it("never cap-checks the datasetId or dmAutoReply intents", async () => {
    const ds = await patch({ businessId: BIZ, datasetId: "1234567890123456" });
    expect(ds.status).toBe(200);
    const dm = await patch({ businessId: BIZ, dmAutoReply: true });
    expect(dm.status).toBe(200);
    expect(getMetaPageCapState).not.toHaveBeenCalled();
    expect(metaUnpauseAllowed).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/integrations/meta with connectionId", () => {
  const CONN = "aaaaaaaa-1111-4111-8111-111111111111";
  const OTHER_BIZ = "22222222-2222-4222-8222-222222222222";
  const NAMED = { ...CONNECTED, id: CONN, business_id: BIZ };
  const FOREIGN = { ...CONNECTED, id: CONN, business_id: OTHER_BIZ };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(getPublicMetaConnectionById).mockResolvedValue(NAMED as never);
    vi.mocked(setMetaConnectionDatasetById).mockResolvedValue({
      ...NAMED,
      dataset_id: "1234567890123456"
    } as never);
    vi.mocked(setMetaConnectionActiveById).mockResolvedValue({
      ...NAMED,
      is_active: false
    } as never);
    vi.mocked(setMetaConnectionDmAutoReplyById).mockResolvedValue({
      ...NAMED,
      dm_auto_reply_enabled: false
    } as never);
  });

  it("updates only the named row for a dataset change", async () => {
    const res = await patch({
      businessId: BIZ,
      datasetId: "1234567890123456",
      connectionId: CONN
    });
    expect(res.status).toBe(200);
    expect(getPublicMetaConnectionById).toHaveBeenCalledWith(CONN);
    expect(setMetaConnectionDatasetById).toHaveBeenCalledWith(
      CONN,
      "1234567890123456"
    );
    expect(setMetaConnectionDataset).not.toHaveBeenCalled();
    expect(getPublicMetaConnection).not.toHaveBeenCalled();
  });

  it("updates only the named row for the isActive and dmAutoReply intents", async () => {
    const off = await patch({ businessId: BIZ, isActive: false, connectionId: CONN });
    expect(off.status).toBe(200);
    expect(setMetaConnectionActiveById).toHaveBeenCalledWith(CONN, false);
    expect(setMetaConnectionActive).not.toHaveBeenCalled();

    const dm = await patch({ businessId: BIZ, dmAutoReply: false, connectionId: CONN });
    expect(dm.status).toBe(200);
    expect(setMetaConnectionDmAutoReplyById).toHaveBeenCalledWith(CONN, false);
    expect(setMetaConnectionDmAutoReply).not.toHaveBeenCalled();
  });

  it("404s a connectionId from another business and changes nothing", async () => {
    vi.mocked(getPublicMetaConnectionById).mockResolvedValue(FOREIGN as never);
    const res = await patch({
      businessId: BIZ,
      datasetId: "1234567890123456",
      connectionId: CONN
    });
    expect(res.status).toBe(404);
    expect(setMetaConnectionDatasetById).not.toHaveBeenCalled();
    expect(setMetaConnectionDataset).not.toHaveBeenCalled();
    expect(setMetaConnectionActiveById).not.toHaveBeenCalled();
    expect(setMetaConnectionDmAutoReplyById).not.toHaveBeenCalled();
  });

  it("404s a connectionId that matches no row", async () => {
    vi.mocked(getPublicMetaConnectionById).mockResolvedValue(null as never);
    const res = await patch({ businessId: BIZ, isActive: false, connectionId: CONN });
    expect(res.status).toBe(404);
    expect(setMetaConnectionActiveById).not.toHaveBeenCalled();
  });

  it("400s a malformed connectionId", async () => {
    const res = await patch({ businessId: BIZ, isActive: false, connectionId: "not-a-uuid" });
    expect(res.status).toBe(400);
    expect(getPublicMetaConnectionById).not.toHaveBeenCalled();
    expect(setMetaConnectionActiveById).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/integrations/meta label intent", () => {
  const CONN = "aaaaaaaa-1111-4111-8111-111111111111";
  const OTHER_BIZ = "22222222-2222-4222-8222-222222222222";
  const NAMED = { ...CONNECTED, id: CONN, business_id: BIZ };
  const FOREIGN = { ...CONNECTED, id: CONN, business_id: OTHER_BIZ };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(getPublicMetaConnection).mockResolvedValue(CONNECTED as never);
    vi.mocked(getPublicMetaConnectionById).mockResolvedValue(NAMED as never);
    vi.mocked(setMetaConnectionLabel).mockResolvedValue({
      ...CONNECTED,
      label: "Main"
    } as never);
    vi.mocked(setMetaConnectionLabelById).mockResolvedValue({
      ...NAMED,
      label: "Main"
    } as never);
  });

  it("saves a label on the named row only", async () => {
    const res = await patch({ businessId: BIZ, label: "Main", connectionId: CONN });
    expect(res.status).toBe(200);
    expect(getPublicMetaConnectionById).toHaveBeenCalledWith(CONN);
    expect(setMetaConnectionLabelById).toHaveBeenCalledWith(CONN, "Main");
    expect(setMetaConnectionLabel).not.toHaveBeenCalled();
  });

  it("passes a blank label through so the setter stores null", async () => {
    const res = await patch({ businessId: BIZ, label: "   ", connectionId: CONN });
    expect(res.status).toBe(200);
    expect(setMetaConnectionLabelById).toHaveBeenCalledWith(CONN, "   ");
  });

  it("uses the business-keyed setter without a connectionId", async () => {
    const res = await patch({ businessId: BIZ, label: "Main" });
    expect(res.status).toBe(200);
    expect(setMetaConnectionLabel).toHaveBeenCalledWith(BIZ, "Main");
    expect(setMetaConnectionLabelById).not.toHaveBeenCalled();
  });

  it("refuses a label combined with another intent", async () => {
    const res = await patch({
      businessId: BIZ,
      label: "Main",
      isActive: true,
      connectionId: CONN
    });
    expect(res.status).toBe(400);
    expect(setMetaConnectionLabelById).not.toHaveBeenCalled();
    expect(setMetaConnectionLabel).not.toHaveBeenCalled();
  });

  it("404s a connectionId from another business and changes nothing", async () => {
    vi.mocked(getPublicMetaConnectionById).mockResolvedValue(FOREIGN as never);
    const res = await patch({ businessId: BIZ, label: "Main", connectionId: CONN });
    expect(res.status).toBe(404);
    expect(setMetaConnectionLabelById).not.toHaveBeenCalled();
    expect(setMetaConnectionLabel).not.toHaveBeenCalled();
  });

  it("rejects an over-long label instead of storing it", async () => {
    const res = await patch({
      businessId: BIZ,
      label: "x".repeat(65),
      connectionId: CONN
    });
    expect(res.status).toBe(400);
    expect(setMetaConnectionLabelById).not.toHaveBeenCalled();
  });
});

describe("POST /api/integrations/meta (page pick)", () => {
  const OTHER_BIZ = "22222222-2222-4222-8222-222222222222";
  const PAGE = { id: "page-9", name: "New Coworker", accessToken: "page-tok" };

  function post(body: Record<string, unknown>) {
    return POST(
      new Request("http://localhost/api/integrations/meta", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      })
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(getMetaConnection).mockResolvedValue({
      id: "mc-1",
      business_id: BIZ,
      status: "pending",
      page_id: null,
      dataset_id: null,
      userToken: "user-tok"
    } as never);
    vi.mocked(listManagedPages).mockResolvedValue([PAGE] as never);
    vi.mocked(getMetaPageClaim).mockResolvedValue(null as never);
    vi.mocked(activateMetaConnection).mockResolvedValue({
      business_id: BIZ,
      status: "active",
      page_id: PAGE.id
    } as never);
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "starter",
      cap: 1,
      connectedCount: 0,
      liveCount: 0,
      rows: []
    } as never);
  });

  it("refuses a pending pick at the Page cap before any subscribe call", async () => {
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "starter",
      cap: 1,
      connectedCount: 1,
      liveCount: 1,
      rows: [{ id: "other", status: "active", is_active: true, page_id: "page-1" }]
    } as never);
    const res = await post({ businessId: BIZ, pageId: PAGE.id });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toMatch(/already at its Facebook Page limit \(1 Page\)/);
    expect(json.error.message).toMatch(/Disconnect a Page first/);
    expect(subscribePageToLeadgen).not.toHaveBeenCalled();
    expect(activateMetaConnection).not.toHaveBeenCalled();
  });

  it("plurals the cap message for an enterprise business at 10 Pages", async () => {
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "enterprise",
      cap: 10,
      connectedCount: 10,
      liveCount: 10,
      rows: []
    } as never);
    const res = await post({ businessId: BIZ, pageId: PAGE.id });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toMatch(/already at its Facebook Page limit \(10 Pages\)/);
  });

  it("lets a pending pick through under the cap", async () => {
    const res = await post({ businessId: BIZ, pageId: PAGE.id });
    expect(res.status).toBe(200);
    expect(getMetaPageCapState).toHaveBeenCalledWith(BIZ);
    expect(subscribePageToLeadgen).toHaveBeenCalledWith(PAGE.id, PAGE.accessToken);
    expect(activateMetaConnection).toHaveBeenCalled();
  });

  it("cap-checks a re-pick on an already-connected row and allows it when the live cap fits", async () => {
    // Re-picking on a row that already holds a Page is a reconnect, not a
    // new slot, so it is checked with the unpause allowance: the row is
    // pending after the callback reset and nothing else is live, so it
    // still fits under the cap.
    vi.mocked(getMetaConnection).mockResolvedValue({
      id: "mc-1",
      business_id: BIZ,
      status: "pending",
      page_id: "page-9",
      dataset_id: null,
      userToken: "user-tok"
    } as never);
    vi.mocked(getMetaPageClaim).mockResolvedValue({
      id: "mc-1",
      business_id: BIZ
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(true);
    const res = await post({ businessId: BIZ, pageId: PAGE.id });
    expect(res.status).toBe(200);
    expect(getMetaPageCapState).toHaveBeenCalledWith(BIZ);
    expect(metaUnpauseAllowed).toHaveBeenCalledWith("starter", [], "mc-1");
    expect(subscribePageToLeadgen).toHaveBeenCalledWith(PAGE.id, PAGE.accessToken);
  });

  it("refuses activating a paused extra on standard when one Page is already live", async () => {
    // The row is pending after the callback reset, but it already holds
    // a Page, so activating it would bring a paused extra live past the
    // Standard cap. Refused before listManagedPages/subscribe, the same
    // as an unpause.
    vi.mocked(getMetaConnection).mockResolvedValue({
      id: "mc-1",
      business_id: BIZ,
      status: "pending",
      page_id: "page-2",
      dataset_id: null,
      userToken: "user-tok"
    } as never);
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "standard",
      cap: 1,
      connectedCount: 3,
      liveCount: 1,
      rows: [
        {
          id: "other",
          status: "active",
          is_active: true,
          page_id: "page-1",
          created_at: "2026-12-01T00:00:00Z"
        },
        {
          id: "mc-1",
          status: "pending",
          is_active: false,
          page_id: "page-2",
          created_at: "2026-12-02T00:00:00Z"
        }
      ]
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(false);
    const res = await post({ businessId: BIZ, pageId: PAGE.id });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toMatch(/exceed this business's Facebook Page limit/);
    expect(subscribePageToLeadgen).not.toHaveBeenCalled();
    expect(activateMetaConnection).not.toHaveBeenCalled();
  });

  it("lets the row that was live re-pick its Page after a reconnect", async () => {
    // The row is pending after the callback reset and holds its Page, but
    // nothing else is live, so re-picking it still fits under the cap.
    vi.mocked(getMetaConnection).mockResolvedValue({
      id: "mc-1",
      business_id: BIZ,
      status: "pending",
      page_id: "page-9",
      dataset_id: null,
      userToken: "user-tok"
    } as never);
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "standard",
      cap: 1,
      connectedCount: 1,
      liveCount: 0,
      rows: [
        {
          id: "mc-1",
          status: "pending",
          is_active: false,
          page_id: "page-9",
          created_at: "2026-12-01T00:00:00Z"
        }
      ]
    } as never);
    vi.mocked(metaUnpauseAllowed).mockReturnValue(true);
    const res = await post({ businessId: BIZ, pageId: PAGE.id });
    expect(res.status).toBe(200);
    expect(subscribePageToLeadgen).toHaveBeenCalledWith(PAGE.id, PAGE.accessToken);
    expect(activateMetaConnection).toHaveBeenCalled();
  });

  it("lets the live first row re-pick its Page with paused extras present", async () => {
    // After a bare reconnect of the live first row on Standard, the row is
    // pending and holds its Page while paused extras sit behind it.
    // Re-picking it is a no-op unpause, so activate still succeeds.
    vi.mocked(getMetaConnection).mockResolvedValue({
      id: "mc-1",
      business_id: BIZ,
      status: "pending",
      page_id: "page-9",
      dataset_id: null,
      userToken: "user-tok"
    } as never);
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "standard",
      cap: 1,
      connectedCount: 3,
      liveCount: 0,
      rows: [
        {
          id: "mc-1",
          status: "pending",
          is_active: false,
          page_id: "page-9",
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
    const res = await post({ businessId: BIZ, pageId: PAGE.id });
    expect(res.status).toBe(200);
    expect(subscribePageToLeadgen).toHaveBeenCalledWith(PAGE.id, PAGE.accessToken);
    expect(activateMetaConnection).toHaveBeenCalled();
  });

  it("refuses without naming the business that holds the Page", async () => {
    // uq_meta_connections_page is GLOBAL: the holder can be an unrelated
    // customer who merely shares a Facebook Page admin with this caller.
    // Naming them would disclose another tenant's business name, and that
    // they use the product. We never reveal one business to another, so the
    // message stays nameless even when the caller owns both (Bugbot
    // ddcefed0 + Brian, Aug 2026).
    vi.mocked(getMetaPageClaim).mockResolvedValue({
      id: "other-conn",
      business_id: OTHER_BIZ
    } as never);

    const res = await post({ businessId: BIZ, pageId: PAGE.id });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toContain("another business");
    expect(json.error.message).toContain("disconnect it there first");
    // No identifier of the holder in any form.
    expect(json.error.message).not.toContain(OTHER_BIZ);
    expect(json.error.message).not.toMatch(/sandbox|acme|dental/i);
    // Refused BEFORE the Meta-side subscribe, so a rejected pick leaves no
    // dangling subscription to clean up.
    expect(subscribePageToLeadgen).not.toHaveBeenCalled();
    expect(activateMetaConnection).not.toHaveBeenCalled();
  });

  it("does not look the holder up at all, so there is nothing to leak", async () => {
    // Cheapest guarantee against regression: the route has no reference to
    // the holding business beyond its id, which it never renders.
    vi.mocked(getMetaPageClaim).mockResolvedValue({
      id: "other-conn",
      business_id: OTHER_BIZ
    } as never);
    const res = await post({ businessId: BIZ, pageId: PAGE.id });
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).not.toContain(OTHER_BIZ);
  });

  it("lets a business re-pick the Page it already holds (reconnect)", async () => {
    // Reconnecting to grant new scopes re-picks the same Page; the claim is
    // this business's own row, so it must proceed.
    vi.mocked(getMetaPageClaim).mockResolvedValue({
      id: "mc-1",
      business_id: BIZ
    } as never);

    const res = await post({ businessId: BIZ, pageId: PAGE.id });
    expect(res.status).toBe(200);
    expect(subscribePageToLeadgen).toHaveBeenCalledWith(PAGE.id, PAGE.accessToken);
    expect(activateMetaConnection).toHaveBeenCalled();
  });

  it("proceeds when no business holds the Page yet", async () => {
    const res = await post({ businessId: BIZ, pageId: PAGE.id });
    expect(res.status).toBe(200);
    expect(activateMetaConnection).toHaveBeenCalled();
  });
});

describe("GET /api/integrations/meta", () => {
  const CONN = "aaaaaaaa-1111-4111-8111-111111111111";
  const OTHER_BIZ = "22222222-2222-4222-8222-222222222222";
  const NAMED = { ...CONNECTED, id: CONN, business_id: BIZ };
  const FOREIGN = { ...CONNECTED, id: CONN, business_id: OTHER_BIZ };

  function get(query: string) {
    return GET(new Request(`http://localhost/api/integrations/meta${query}`));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(getPublicMetaConnection).mockResolvedValue(CONNECTED as never);
    vi.mocked(getPublicMetaConnectionById).mockResolvedValue(NAMED as never);
    vi.mocked(listPublicMetaConnections).mockResolvedValue([NAMED] as never);
    vi.mocked(getMetaConnection).mockResolvedValue(null as never);
    vi.mocked(getMetaConnectionById).mockResolvedValue(null as never);
  });

  it("returns a connections array next to the connection field", async () => {
    const second = { ...NAMED, id: "bbbbbbbb-2222-4222-8222-222222222222" };
    vi.mocked(listPublicMetaConnections).mockResolvedValue([NAMED, second] as never);
    const res = await get(`?businessId=${BIZ}`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: { connection: unknown; connections: Array<{ id: string }> };
    };
    expect(json.data.connection).toMatchObject({ business_id: BIZ });
    expect(json.data.connections.map((c) => c.id)).toEqual([CONN, second.id]);
    expect(listPublicMetaConnections).toHaveBeenCalledWith(BIZ);
    expect(getPublicMetaConnectionById).not.toHaveBeenCalled();
  });

  it("scopes GET to the named connection when connectionId is given", async () => {
    const res = await get(`?businessId=${BIZ}&connectionId=${CONN}`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { connection: { id: string } } };
    expect(json.data.connection.id).toBe(CONN);
    expect(getPublicMetaConnectionById).toHaveBeenCalledWith(CONN);
    expect(getPublicMetaConnection).not.toHaveBeenCalled();
  });

  it("404s a GET connectionId from another business", async () => {
    vi.mocked(getPublicMetaConnectionById).mockResolvedValue(FOREIGN as never);
    const res = await get(`?businessId=${BIZ}&connectionId=${CONN}`);
    expect(res.status).toBe(404);
    expect(listPublicMetaConnections).not.toHaveBeenCalled();
  });

  it("400s a malformed connectionId in the query", async () => {
    const res = await get(`?businessId=${BIZ}&connectionId=not-a-uuid`);
    expect(res.status).toBe(400);
    expect(getPublicMetaConnectionById).not.toHaveBeenCalled();
  });

  it("never lists managed Pages on a GET without connectionId, even with a pending first row", async () => {
    // The mount refresh has no connectionId, so it must never wait on
    // Facebook: each pending row loads its own Page options with its id.
    vi.mocked(getPublicMetaConnection).mockResolvedValue({
      ...CONNECTED,
      status: "pending"
    } as never);
    vi.mocked(getMetaConnection).mockResolvedValue({ userToken: "user-tok" } as never);
    vi.mocked(listManagedPages).mockResolvedValue([
      { id: "page-9", name: "Page Nine" }
    ] as never);
    const res = await get(`?businessId=${BIZ}`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: { connection: { status: string }; connections: unknown[]; pages: unknown[] };
    };
    expect(json.data.connection.status).toBe("pending");
    expect(json.data.connections).toHaveLength(1);
    expect(json.data.pages).toEqual([]);
    expect(listManagedPages).not.toHaveBeenCalled();
  });

  it("still lists managed Pages for a pending row when connectionId is given", async () => {
    vi.mocked(getPublicMetaConnectionById).mockResolvedValue({
      ...NAMED,
      status: "pending"
    } as never);
    vi.mocked(getMetaConnectionById).mockResolvedValue({
      ...NAMED,
      status: "pending",
      userToken: "user-tok"
    } as never);
    vi.mocked(listManagedPages).mockResolvedValue([
      { id: "page-9", name: "Page Nine" }
    ] as never);
    const res = await get(`?businessId=${BIZ}&connectionId=${CONN}`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { pages: Array<{ id: string }> } };
    expect(json.data.pages).toEqual([{ id: "page-9", name: "Page Nine" }]);
    expect(listManagedPages).toHaveBeenCalledWith("user-tok");
  });
});

describe("DELETE /api/integrations/meta with connectionId", () => {
  const CONN = "aaaaaaaa-1111-4111-8111-111111111111";
  const OTHER_BIZ = "22222222-2222-4222-8222-222222222222";
  const NAMED = {
    business_id: BIZ,
    id: CONN,
    status: "active" as const,
    page_id: "page-9",
    pageToken: "page-tok"
  };
  const FOREIGN = { ...NAMED, business_id: OTHER_BIZ };

  function del(body: Record<string, unknown>) {
    return DELETE(
      new Request("http://localhost/api/integrations/meta", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      })
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(getMetaConnectionById).mockResolvedValue(NAMED as never);
    vi.mocked(deleteMetaConnectionById).mockResolvedValue(true as never);
  });

  it("removes only the named row and only unsubscribes that row's Page", async () => {
    const res = await del({ businessId: BIZ, connectionId: CONN });
    expect(res.status).toBe(200);
    expect(getMetaConnectionById).toHaveBeenCalledWith(CONN);
    expect(unsubscribePage).toHaveBeenCalledWith("page-9", "page-tok");
    expect(deleteMetaConnectionById).toHaveBeenCalledWith(CONN);
    expect(deleteMetaConnection).not.toHaveBeenCalled();
    expect(getMetaConnection).not.toHaveBeenCalled();
  });

  it("404s a connectionId from another business and changes nothing", async () => {
    vi.mocked(getMetaConnectionById).mockResolvedValue(FOREIGN as never);
    const res = await del({ businessId: BIZ, connectionId: CONN });
    expect(res.status).toBe(404);
    expect(unsubscribePage).not.toHaveBeenCalled();
    expect(deleteMetaConnectionById).not.toHaveBeenCalled();
    expect(deleteMetaConnection).not.toHaveBeenCalled();
  });

  it("404s a connectionId that matches no row", async () => {
    vi.mocked(getMetaConnectionById).mockResolvedValue(null as never);
    const res = await del({ businessId: BIZ, connectionId: CONN });
    expect(res.status).toBe(404);
    expect(deleteMetaConnectionById).not.toHaveBeenCalled();
  });
});

describe("POST /api/integrations/meta with connectionId", () => {
  const CONN = "aaaaaaaa-1111-4111-8111-111111111111";
  const OTHER_BIZ = "22222222-2222-4222-8222-222222222222";
  const PAGE = { id: "page-9", name: "New Coworker", accessToken: "page-tok" };

  function post(body: Record<string, unknown>) {
    return POST(
      new Request("http://localhost/api/integrations/meta", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      })
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(getMetaConnectionById).mockResolvedValue({
      id: CONN,
      business_id: BIZ,
      status: "pending",
      page_id: null,
      dataset_id: null,
      userToken: "user-tok"
    } as never);
    vi.mocked(listManagedPages).mockResolvedValue([PAGE] as never);
    vi.mocked(getMetaPageClaim).mockResolvedValue(null as never);
    vi.mocked(activateMetaConnection).mockResolvedValue({
      business_id: BIZ,
      status: "active",
      page_id: PAGE.id
    } as never);
    vi.mocked(getMetaPageCapState).mockResolvedValue({
      tier: "starter",
      cap: 1,
      connectedCount: 0,
      liveCount: 0,
      rows: []
    } as never);
  });

  it("activates the named row and passes its id through", async () => {
    const res = await post({ businessId: BIZ, pageId: PAGE.id, connectionId: CONN });
    expect(res.status).toBe(200);
    expect(getMetaConnectionById).toHaveBeenCalledWith(CONN);
    expect(getMetaConnection).not.toHaveBeenCalled();
    expect(activateMetaConnection).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, connectionId: CONN })
    );
  });

  it("404s a connectionId from another business and activates nothing", async () => {
    vi.mocked(getMetaConnectionById).mockResolvedValue({
      business_id: OTHER_BIZ,
      status: "pending",
      userToken: "user-tok"
    } as never);
    const res = await post({ businessId: BIZ, pageId: PAGE.id, connectionId: CONN });
    expect(res.status).toBe(404);
    expect(subscribePageToLeadgen).not.toHaveBeenCalled();
    expect(activateMetaConnection).not.toHaveBeenCalled();
  });

  it("refuses when the Page is already held by another connection of the same business", async () => {
    // A second connection in this business can otherwise select a Page
    // another of its rows already holds; activation then hits
    // uq_meta_connections_page and fails (Bugbot Y520). Re-picking the
    // SAME Page on the SAME connection must still succeed (see below).
    const OTHER_CONN = "bbbbbbbb-2222-4222-8222-222222222222";
    vi.mocked(getMetaPageClaim).mockResolvedValue({
      id: OTHER_CONN,
      business_id: BIZ
    } as never);
    const res = await post({ businessId: BIZ, pageId: PAGE.id, connectionId: CONN });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toContain("another of this business's connections");
    expect(json.error.message).toContain("Disconnect it there first");
    // Refused BEFORE the Meta-side subscribe, so a rejected pick leaves no
    // dangling subscription to clean up.
    expect(subscribePageToLeadgen).not.toHaveBeenCalled();
    expect(activateMetaConnection).not.toHaveBeenCalled();
  });

  it("lets the named row re-pick the Page it already holds (reconnect)", async () => {
    vi.mocked(getMetaPageClaim).mockResolvedValue({
      id: CONN,
      business_id: BIZ
    } as never);
    const res = await post({ businessId: BIZ, pageId: PAGE.id, connectionId: CONN });
    expect(res.status).toBe(200);
    expect(subscribePageToLeadgen).toHaveBeenCalledWith(PAGE.id, PAGE.accessToken);
    expect(activateMetaConnection).toHaveBeenCalled();
  });

  it("does not unsubscribe on activation failure when another of this business's rows still claims the Page", async () => {
    // The failure path used to unsubscribe whenever the claim's business
    // matched, which cut off the row that still owns the Page (Bugbot
    // Y520). The subscription belongs to that other row, so it stays.
    const OTHER_CONN = "bbbbbbbb-2222-4222-8222-222222222222";
    vi.mocked(activateMetaConnection).mockRejectedValue(new Error("activation boom"));
    vi.mocked(getMetaPageClaim)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({ id: OTHER_CONN, business_id: BIZ } as never);
    const res = await post({ businessId: BIZ, pageId: PAGE.id, connectionId: CONN });
    expect(res.status).toBe(500);
    expect(subscribePageToLeadgen).toHaveBeenCalledWith(PAGE.id, PAGE.accessToken);
    expect(unsubscribePage).not.toHaveBeenCalled();
  });

  it("does not unsubscribe on activation failure when another business's row still claims the Page", async () => {
    const OTHER_CONN = "bbbbbbbb-2222-4222-8222-222222222222";
    vi.mocked(activateMetaConnection).mockRejectedValue(new Error("activation boom"));
    vi.mocked(getMetaPageClaim)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({ id: OTHER_CONN, business_id: OTHER_BIZ } as never);
    const res = await post({ businessId: BIZ, pageId: PAGE.id, connectionId: CONN });
    expect(res.status).toBe(500);
    expect(unsubscribePage).not.toHaveBeenCalled();
  });

  it("unsubscribes on activation failure when no row claims the Page", async () => {
    // A failed new pick must not leave a dangling subscription delivering
    // events no row routes.
    vi.mocked(activateMetaConnection).mockRejectedValue(new Error("activation boom"));
    const res = await post({ businessId: BIZ, pageId: PAGE.id, connectionId: CONN });
    expect(res.status).toBe(500);
    expect(unsubscribePage).toHaveBeenCalledWith(PAGE.id, PAGE.accessToken);
  });

  it("unsubscribes on activation failure when the only remaining claim is the row being activated", async () => {
    vi.mocked(activateMetaConnection).mockRejectedValue(new Error("activation boom"));
    vi.mocked(getMetaPageClaim)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({ id: CONN, business_id: BIZ } as never);
    const res = await post({ businessId: BIZ, pageId: PAGE.id, connectionId: CONN });
    expect(res.status).toBe(500);
    expect(unsubscribePage).toHaveBeenCalledWith(PAGE.id, PAGE.accessToken);
  });
});
