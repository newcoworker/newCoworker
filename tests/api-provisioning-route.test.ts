import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  requireAdmin: vi.fn()
}));

vi.mock("@/lib/db/businesses", () => ({
  getBusiness: vi.fn()
}));

vi.mock("@/lib/db/subscriptions", () => ({
  getSubscription: vi.fn(),
  listSubscriptionTiersForBusiness: vi.fn()
}));

vi.mock("@/lib/provisioning/orchestrate", () => ({
  orchestrateProvisioning: vi.fn()
}));

import { POST } from "@/app/api/provisioning/route";
import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { getSubscription, listSubscriptionTiersForBusiness } from "@/lib/db/subscriptions";
import { orchestrateProvisioning } from "@/lib/provisioning/orchestrate";

const BIZ_ID = "11111111-1111-4111-8111-111111111111";

function makeRequest(body: unknown = { businessId: BIZ_ID }): Request {
  return new Request("http://localhost/api/provisioning", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

const BIZ = {
  id: BIZ_ID,
  name: "KIN Integrated Child Health",
  owner_email: "o@o.com",
  tier: "starter",
  status: "offline",
  hostinger_vps_id: null,
  vps_size: "kvm2",
  vps_size_override: null,
  created_at: "2026-01-01T00:00:00Z"
};

describe("api/provisioning route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireAdmin).mockResolvedValue({
      userId: "admin-1",
      email: "admin@example.com",
      isAdmin: true
    } as never);
    vi.mocked(getBusiness).mockResolvedValue(BIZ as never);
    vi.mocked(getSubscription).mockResolvedValue({ billing_period: "monthly" } as never);
    vi.mocked(listSubscriptionTiersForBusiness).mockResolvedValue(["starter", "standard"]);
    vi.mocked(orchestrateProvisioning).mockResolvedValue({
      vpsId: "42",
      tunnelUrl: "https://x.example.com",
      hostingerBillingSubscriptionId: null,
      deploySucceeded: true
    });
  });

  it("re-provisions a downgraded Starter at kvm1, not the leftover kvm2 pin", async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ_ID,
        tier: "starter",
        vpsSize: "kvm1",
        billingPeriod: "monthly",
        ownerEmail: "o@o.com"
      })
    );
  });

  it("keeps a live legacy Starter pin when no other plan explains it", async () => {
    vi.mocked(getBusiness).mockResolvedValue({
      ...BIZ,
      hostinger_vps_id: "2013952"
    } as never);
    vi.mocked(listSubscriptionTiersForBusiness).mockResolvedValue(["starter"]);

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ vpsSize: "kvm2" })
    );
  });

  it("buys the tier default on a first provision with no pin and no box", async () => {
    vi.mocked(getBusiness).mockResolvedValue({
      ...BIZ,
      vps_size: null,
      hostinger_vps_id: null
    } as never);
    vi.mocked(listSubscriptionTiersForBusiness).mockResolvedValue([]);

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ vpsSize: "kvm1" })
    );
  });

  it("404s when the business does not exist", async () => {
    vi.mocked(getBusiness).mockResolvedValue(null);
    const res = await POST(makeRequest());
    expect(res.status).toBe(404);
    expect(orchestrateProvisioning).not.toHaveBeenCalled();
  });

  it("400s on a body that is not a business id", async () => {
    const res = await POST(makeRequest({ businessId: "nope" }));
    expect(res.status).toBe(400);
    expect(orchestrateProvisioning).not.toHaveBeenCalled();
  });
});
