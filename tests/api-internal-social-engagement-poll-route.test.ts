import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({ assertCronAuth: vi.fn() }));
vi.mock("@/lib/social/engagement-runtime", () => ({
  pollBusinessSocialEngagement: vi.fn()
}));

import { POST } from "@/app/api/internal/social-engagement-poll/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { pollBusinessSocialEngagement } from "@/lib/social/engagement-runtime";

const BIZ = "11111111-1111-4111-8111-111111111111";

function post(body: unknown) {
  return new Request("http://localhost/api/internal/social-engagement-poll", {
    method: "POST",
    body: JSON.stringify(body)
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("internal social engagement poll", () => {
  it("refuses a bad cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(post({ businessId: BIZ }));
    expect(res.status).toBe(403);
    expect(pollBusinessSocialEngagement).not.toHaveBeenCalled();
  });

  it("polls the business and returns the summary", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true); // pragma: allowlist secret
    vi.mocked(pollBusinessSocialEngagement).mockResolvedValue({
      seen: 2,
      queued: 1,
      posted: 0,
      duplicates: 1,
      errors: 0
    });
    const res = await POST(post({ businessId: BIZ }));
    expect(res.status).toBe(200);
    expect(pollBusinessSocialEngagement).toHaveBeenCalledWith(BIZ);
    const body = await res.json();
    expect(body.data.queued).toBe(1);
  });

  it("rejects a body without a business id", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(true); // pragma: allowlist secret
    const res = await POST(post({}));
    expect(res.status).toBe(400);
    expect(pollBusinessSocialEngagement).not.toHaveBeenCalled();
  });
});
