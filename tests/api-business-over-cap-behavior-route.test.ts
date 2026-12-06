import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn(), requireBusinessRole: vi.fn() }));
vi.mock("@/lib/db/businesses", () => ({ setOverCapBehavior: vi.fn() }));

import { POST } from "@/app/api/business/over-cap-behavior/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { setOverCapBehavior } from "@/lib/db/businesses";

const BIZ = "11111111-1111-4111-8111-111111111111";

function post(body: unknown): Request {
  return new Request("http://localhost/api/business/over-cap-behavior", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthUser).mockResolvedValue({ email: "owner@x.co", isAdmin: false } as never);
  vi.mocked(requireBusinessRole).mockResolvedValue(undefined as never);
  vi.mocked(setOverCapBehavior).mockResolvedValue(undefined);
});

describe("POST /api/business/over-cap-behavior", () => {
  it("requires authentication", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null as never);
    const res = await POST(post({ businessId: BIZ, behavior: "pause" }));
    expect(res.status).toBe(401);
    expect(setOverCapBehavior).not.toHaveBeenCalled();
  });

  it("rejects a bad body", async () => {
    const res = await POST(post({ businessId: "nope", behavior: "pause" }));
    expect(res.status).toBe(400);
    const badBehavior = await POST(post({ businessId: BIZ, behavior: "mystery" }));
    expect(badBehavior.status).toBe(400);
  });

  it("stores pause and requires the manage_settings role", async () => {
    const res = await POST(post({ businessId: BIZ, behavior: "pause" }));
    expect(res.status).toBe(200);
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_settings");
    expect(setOverCapBehavior).toHaveBeenCalledWith(BIZ, "pause");
    const body = await res.json();
    expect(body.data.overCapBehavior).toBe("pause");
  });

  it("stores local and skips the role check for an admin", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ email: "admin@x.co", isAdmin: true } as never);
    const res = await POST(post({ businessId: BIZ, behavior: "local" }));
    expect(res.status).toBe(200);
    expect(requireBusinessRole).not.toHaveBeenCalled();
    expect(setOverCapBehavior).toHaveBeenCalledWith(BIZ, "local");
  });
});
