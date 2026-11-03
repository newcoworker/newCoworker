import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ requireBusinessRole: vi.fn() }));
vi.mock("@/lib/db/businesses", () => ({ updateSmsShorteningSettings: vi.fn() }));

import { PUT } from "@/app/api/dashboard/sms-short-links/route";
import { requireBusinessRole } from "@/lib/auth";
import { updateSmsShorteningSettings } from "@/lib/db/businesses";

const BIZ = "11111111-1111-4111-8111-111111111111";

function put(body: unknown) {
  return new Request("http://localhost/api/dashboard/sms-short-links", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

describe("api/dashboard/sms-short-links route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireBusinessRole).mockResolvedValue({} as never);
  });

  it("writes the switch and the domain list for the business in the body", async () => {
    const res = await PUT(
      put({ businessId: BIZ, enabled: false, neverShortenDomains: ["example.com"] })
    );
    expect(res.status).toBe(200);
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_settings");
    expect(updateSmsShorteningSettings).toHaveBeenCalledWith(BIZ, {
      shorteningEnabled: false,
      neverShortenDomains: ["example.com"]
    });
  });

  it("turns shortening back on with an empty list", async () => {
    await PUT(put({ businessId: BIZ, enabled: true, neverShortenDomains: [] }));
    expect(updateSmsShorteningSettings).toHaveBeenCalledWith(BIZ, {
      shorteningEnabled: true,
      neverShortenDomains: []
    });
  });

  it("refuses a non-uuid business, a non-boolean flag, a missing list, and an over-long list without writing", async () => {
    expect(
      (await PUT(put({ businessId: "nope", enabled: true, neverShortenDomains: [] }))).status
    ).toBe(400);
    expect(
      (await PUT(put({ businessId: BIZ, enabled: "yes", neverShortenDomains: [] }))).status
    ).toBe(400);
    expect((await PUT(put({ businessId: BIZ, enabled: true }))).status).toBe(400);
    expect(
      (
        await PUT(
          put({
            businessId: BIZ,
            enabled: true,
            neverShortenDomains: Array.from({ length: 51 }, (_, i) => `d${i}.com`)
          })
        )
      ).status
    ).toBe(400);
    expect(updateSmsShorteningSettings).not.toHaveBeenCalled();
  });

  it("does not write when the caller lacks manage_settings", async () => {
    vi.mocked(requireBusinessRole).mockRejectedValue(new Error("forbidden"));
    const res = await PUT(put({ businessId: BIZ, enabled: true, neverShortenDomains: [] }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(updateSmsShorteningSettings).not.toHaveBeenCalled();
  });
});
