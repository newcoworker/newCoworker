import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/businesses", () => ({
  getBusiness: vi.fn()
}));
vi.mock("@/lib/i18n/owner-locale", () => ({
  resolveOwnerUiLocaleForEmail: vi.fn()
}));

import { getBusiness } from "@/lib/db/businesses";
import { resolveOwnerUiLocaleForEmail } from "@/lib/i18n/owner-locale";
import { dripQueueSummaryForOwner } from "@/lib/ai-flows/drip-estimate-copy";
import type { DripQueueView } from "@/lib/ai-flows/drip-queue-phrase";

const NOW = Date.parse("2026-10-31T14:00:00.000Z");

function view(over: Partial<DripQueueView> = {}): DripQueueView {
  return {
    flowId: "flow-1",
    flowName: "Weightloss Champion Text Follow-up",
    queuedCount: 100,
    firstSendAt: "2026-10-31T15:00:00.000Z",
    lastSendAt: "2026-10-31T16:39:00.000Z",
    timeZone: "America/Toronto",
    estimatedAt: new Date(NOW).toISOString(),
    ...over
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("dripQueueSummaryForOwner", () => {
  beforeEach(() => {
    vi.mocked(getBusiness).mockResolvedValue(null);
  });
  it("matches the English queue sentence, including a single send and a later day", async () => {
    expect(await dripQueueSummaryForOwner("biz", view(), NOW)).toBe(
      "100 queued. First send today 11:00 AM ET, last about 12:39 PM ET."
    );
    expect(
      await dripQueueSummaryForOwner(
        "biz",
        view({ queuedCount: 1, lastSendAt: view().firstSendAt }),
        NOW
      )
    ).toBe("1 queued. Sends today 11:00 AM ET.");
    expect(
      await dripQueueSummaryForOwner(
        "biz",
        view({ queuedCount: 40, lastSendAt: "2026-11-02T16:09:00.000Z" }),
        NOW
      )
    ).toBe("40 queued. First send today 11:00 AM ET, last about Mon, Nov 2 11:09 AM ET.");
  });

  it("uses the owner's saved locale", async () => {
    vi.mocked(getBusiness).mockResolvedValue({ owner_email: "Owner@Example.com" } as never);
    vi.mocked(resolveOwnerUiLocaleForEmail).mockResolvedValue("es");
    expect(await dripQueueSummaryForOwner("biz", view(), NOW)).toBe(
      "100 en cola. Primer envío hoy 11:00 a.m. ET, el último alrededor de 12:39 p.m. ET."
    );
    expect(resolveOwnerUiLocaleForEmail).toHaveBeenCalledWith("Owner@Example.com");
  });

  it("stays in English when the business has no usable owner email", async () => {
    vi.mocked(getBusiness).mockResolvedValue(null);
    expect(await dripQueueSummaryForOwner("biz", view(), NOW)).toContain("100 queued");
    vi.mocked(getBusiness).mockResolvedValue({ owner_email: null } as never);
    expect(await dripQueueSummaryForOwner("biz", view(), NOW)).toContain("100 queued");
    vi.mocked(getBusiness).mockResolvedValue({ owner_email: "   " } as never);
    expect(await dripQueueSummaryForOwner("biz", view(), NOW)).toContain("100 queued");
    expect(resolveOwnerUiLocaleForEmail).not.toHaveBeenCalled();
  });

  it("still returns an English sentence when the lookup throws", async () => {
    vi.mocked(getBusiness).mockRejectedValue(new Error("down"));
    expect(await dripQueueSummaryForOwner("biz", view(), NOW)).toContain("100 queued");
  });
});
