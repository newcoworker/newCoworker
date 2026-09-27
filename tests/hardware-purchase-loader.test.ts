import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/subscriptions", () => ({
  listSubscriptionTiersForBusiness: vi.fn()
}));

vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import { listSubscriptionTiersForBusiness } from "@/lib/db/subscriptions";
import { logger } from "@/lib/logger";
import {
  hostingerIdIsLiveBox,
  resolvePurchaseSizeForBusiness
} from "@/lib/vps/hardware-purchase";

const BIZ = "11111111-1111-4111-8111-111111111111";

describe("hostingerIdIsLiveBox", () => {
  it("accepts a numeric VM id and rejects pending, empty, and null", () => {
    expect(hostingerIdIsLiveBox("2013952")).toBe(true);
    expect(hostingerIdIsLiveBox("pending")).toBe(false);
    expect(hostingerIdIsLiveBox("")).toBe(false);
    expect(hostingerIdIsLiveBox(null)).toBe(false);
    expect(hostingerIdIsLiveBox(undefined)).toBe(false);
  });
});

describe("resolvePurchaseSizeForBusiness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses subscription history to step a leftover pin down", async () => {
    vi.mocked(listSubscriptionTiersForBusiness).mockResolvedValue(["starter", "standard"]);
    await expect(
      resolvePurchaseSizeForBusiness({
        businessId: BIZ,
        tier: "starter",
        deployedPin: "kvm2",
        override: null,
        hasLiveBox: true
      })
    ).resolves.toBe("kvm1");
  });

  it("lets an explicit override win when the deployed pin is missing", async () => {
    vi.mocked(listSubscriptionTiersForBusiness).mockResolvedValue([]);
    await expect(
      resolvePurchaseSizeForBusiness({
        businessId: BIZ,
        tier: "starter",
        override: "kvm8",
        hasLiveBox: false
      })
    ).resolves.toBe("kvm8");
  });

  it("keeps an unexplained pin when history cannot be read", async () => {
    vi.mocked(listSubscriptionTiersForBusiness).mockRejectedValue(new Error("db down"));
    await expect(
      resolvePurchaseSizeForBusiness({
        businessId: BIZ,
        tier: "enterprise",
        deployedPin: "kvm1",
        hasLiveBox: true
      })
    ).resolves.toBe("kvm1");
    expect(logger.warn).toHaveBeenCalledWith(
      "hardware purchase: subscription tier history unreadable",
      expect.objectContaining({ businessId: BIZ, error: "db down" })
    );
  });

  it("stringifies a non-Error history failure", async () => {
    vi.mocked(listSubscriptionTiersForBusiness).mockRejectedValue("boom");
    await expect(
      resolvePurchaseSizeForBusiness({
        businessId: BIZ,
        tier: "starter",
        deployedPin: "kvm4",
        hasLiveBox: false
      })
    ).resolves.toBe("kvm4");
    expect(logger.warn).toHaveBeenCalledWith(
      "hardware purchase: subscription tier history unreadable",
      expect.objectContaining({ error: "boom" })
    );
  });
});
