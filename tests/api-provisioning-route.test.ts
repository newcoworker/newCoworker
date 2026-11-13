import { beforeEach, describe, expect, it, vi } from "vitest";

const { jobStatus } = vi.hoisted(() => ({
  jobStatus: new Map<string, string | null>()
}));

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

// Real runner, fake ledger. markRunning and markOutcome would otherwise
// write provisioning_jobs. The route's enqueue is the queued stamp.
vi.mock("@/lib/provisioning/jobs", async () => {
  const actual = await vi.importActual<typeof import("@/lib/provisioning/jobs")>(
    "@/lib/provisioning/jobs"
  );
  return {
    enqueueProvisioningJob: vi.fn(async (input: { businessId: string }) => {
      jobStatus.set(input.businessId, "queued");
    }),
    runProvisioningJob: vi.fn(
      async (
        job: Parameters<typeof actual.runProvisioningJob>[0],
        deps: Parameters<typeof actual.runProvisioningJob>[1],
        opts?: Parameters<typeof actual.runProvisioningJob>[2]
      ) =>
        actual.runProvisioningJob(
          job,
          {
            ...deps,
            markRunning: async (businessId: string) => {
              jobStatus.set(businessId, "running");
            },
            markOutcome: async (businessId: string, outcome: "succeeded" | "failed") => {
              jobStatus.set(businessId, outcome);
            }
          },
          opts
        )
    )
  };
});

import { POST } from "@/app/api/provisioning/route";
import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { getSubscription, listSubscriptionTiersForBusiness } from "@/lib/db/subscriptions";
import { orchestrateProvisioning } from "@/lib/provisioning/orchestrate";
import { enqueueProvisioningJob, runProvisioningJob } from "@/lib/provisioning/jobs";
import {
  computeStaleBridges,
  dropNeverHeartbeatWhileProvisioning
} from "../supabase/functions/_shared/voice_bridge_health";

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

const NOW_MS = Date.parse("2026-11-12T23:30:10.000Z");

function neverHeartbeat(businessId: string) {
  return computeStaleBridges(
    [
      {
        business_id: businessId,
        bridge_last_heartbeat_at: null,
        telnyx_connection_id: "conn-admin"
      }
    ],
    NOW_MS,
    300
  );
}

async function pageableFor(status: string | null | undefined) {
  const statuses = new Map<string, string | null>();
  if (status !== undefined) statuses.set(BIZ_ID, status);
  return dropNeverHeartbeatWhileProvisioning(neverHeartbeat(BIZ_ID), async () => statuses);
}

describe("api/provisioning route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    jobStatus.clear();
    vi.mocked(enqueueProvisioningJob).mockImplementation(async (input) => {
      jobStatus.set(input.businessId, "queued");
    });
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
    expect(enqueueProvisioningJob).toHaveBeenCalledWith({
      businessId: BIZ_ID,
      tier: "starter",
      vpsSize: "kvm1",
      billingPeriod: "monthly",
      purpose: "signup",
      suppressOwnerNotify: true
    });
    expect(runProvisioningJob).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: BIZ_ID,
        tier: "starter",
        vps_size: "kvm1",
        billing_period: "monthly",
        purpose: "signup",
        suppress_owner_notify: true
      }),
      expect.objectContaining({ orchestrate: expect.any(Function) })
    );
    const call = vi.mocked(orchestrateProvisioning).mock.calls[0][0];
    expect(call.notifyOpsNewSignup).toBeUndefined();
    expect(call.suppressOwnerNotify).toBeUndefined();
    expect(jobStatus.get(BIZ_ID)).toBe("succeeded");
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
    expect(enqueueProvisioningJob).not.toHaveBeenCalled();
  });

  it("400s on a body that is not a business id", async () => {
    const res = await POST(makeRequest({ businessId: "nope" }));
    expect(res.status).toBe(400);
    expect(orchestrateProvisioning).not.toHaveBeenCalled();
    expect(enqueueProvisioningJob).not.toHaveBeenCalled();
  });

  it("passes an admin owner email and phone override through the job runner", async () => {
    const res = await POST(
      makeRequest({ businessId: BIZ_ID, ownerEmail: "admin-owner@example.com", ownerPhone: "+16025550100" })
    );
    expect(res.status).toBe(200);
    expect(orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerEmail: "admin-owner@example.com",
        ownerPhone: "+16025550100",
        vpsSize: "kvm1"
      })
    );
  });

  it("does not start a provision when the job ledger cannot be written", async () => {
    vi.mocked(enqueueProvisioningJob).mockRejectedValueOnce(new Error("provisioning_jobs down"));
    const res = await POST(makeRequest());
    expect(res.status).toBe(500);
    expect(orchestrateProvisioning).not.toHaveBeenCalled();
    expect(runProvisioningJob).not.toHaveBeenCalled();
  });

  it("does not page a never-heartbeat while the admin job is queued or running, and pages after it finishes or is missing", async () => {
    const seen: Array<string | null | undefined> = [];
    vi.mocked(enqueueProvisioningJob).mockImplementation(async (input) => {
      jobStatus.set(input.businessId, "queued");
      seen.push(jobStatus.get(input.businessId));
      expect(await pageableFor("queued")).toEqual([]);
    });
    vi.mocked(orchestrateProvisioning).mockImplementation(async () => {
      seen.push(jobStatus.get(BIZ_ID));
      expect(await pageableFor("running")).toEqual([]);
      const heartbeat = new Date(NOW_MS - 600_000).toISOString();
      const stale = computeStaleBridges(
        [
          {
            business_id: BIZ_ID,
            bridge_last_heartbeat_at: heartbeat,
            telnyx_connection_id: "conn-admin"
          }
        ],
        NOW_MS,
        300
      );
      const stillPaged = await dropNeverHeartbeatWhileProvisioning(
        stale,
        async () => new Map([[BIZ_ID, "running"]])
      );
      expect(stillPaged).toHaveLength(1);
      return {
        vpsId: "42",
        tunnelUrl: "https://x.example.com",
        hostingerBillingSubscriptionId: null,
        deploySucceeded: true
      };
    });

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ vpsId: "42", tunnelUrl: "https://x.example.com" });
    expect(seen).toEqual(["queued", "running"]);
    expect(jobStatus.get(BIZ_ID)).toBe("succeeded");
    expect(await pageableFor("succeeded")).toHaveLength(1);

    vi.mocked(orchestrateProvisioning).mockRejectedValueOnce(new Error("deploy failed"));
    const failed = await POST(makeRequest());
    expect(failed.status).toBe(500);
    expect(jobStatus.get(BIZ_ID)).toBe("failed");
    expect(await pageableFor("failed")).toHaveLength(1);
    expect(await pageableFor(undefined)).toHaveLength(1);
  });
});
