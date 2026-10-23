/**
 * Internal Ageless poll. Cron bearer only. Not on a timer while the
 * list endpoint is unpublished.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({ assertCronAuth: vi.fn() }));
vi.mock("@/lib/ageless/poll", () => ({ runAgelessPoll: vi.fn() }));

import { POST } from "@/app/api/internal/ageless-poll/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { runAgelessPoll } from "@/lib/ageless/poll";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(assertCronAuth).mockReturnValue(true);
  vi.mocked(runAgelessPoll).mockResolvedValue({ outcomes: [], undecryptable: 0 });
});

describe("POST /api/internal/ageless-poll", () => {
  it("refuses a missing cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(new Request("https://x/api/internal/ageless-poll", { method: "POST" }));
    expect(res.status).toBe(403);
    expect(runAgelessPoll).not.toHaveBeenCalled();
  });

  it("returns the fleet outcome", async () => {
    vi.mocked(runAgelessPoll).mockResolvedValue({
      outcomes: [{ businessId: "b", status: "api_unpublished", filed: 0, skipped: 0, errors: 0, message: "nope" }],
      undecryptable: 1
    });
    const res = await POST(new Request("https://x/api/internal/ageless-poll", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, data: { undecryptable: 1 } });
  });

  it("returns 500 when the poll throws", async () => {
    vi.mocked(runAgelessPoll).mockRejectedValue(new Error("poll"));
    const res = await POST(new Request("https://x/api/internal/ageless-poll", { method: "POST" }));
    expect(res.status).toBe(500);
  });
});
