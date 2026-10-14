import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({ assertCronAuth: vi.fn() }));
vi.mock("@/lib/rowboat/gateway-token", () => ({
  verifyGatewayTokenForBusiness: vi.fn()
}));
vi.mock("@/lib/email/coworker-send", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/email/coworker-send")>();
  return {
    ...actual,
    listCoworkerMailSenders: vi.fn()
  };
});

import { POST } from "@/app/api/internal/mail-senders/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { listCoworkerMailSenders } from "@/lib/email/coworker-send";

const BIZ = "11111111-1111-4111-8111-111111111111";

function req(body: unknown) {
  return new Request("http://localhost/api/internal/mail-senders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

describe("api/internal/mail-senders route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(false);
  });

  it("403 when neither the cron bearer nor a tenant-bound gateway token authorizes", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(req({ businessId: BIZ }));
    expect(res.status).toBe(403);
    expect(listCoworkerMailSenders).not.toHaveBeenCalled();
  });

  it("accepts a per-tenant gateway bearer bound to the businessId", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(true);
    vi.mocked(listCoworkerMailSenders).mockResolvedValue([
      {
        email: "redacted05@example.com",
        provider: "google",
        providerConfigKey: "google-mail",
        connectionId: "cx-1"
      }
    ]);
    const res = await POST(req({ businessId: BIZ }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.addresses).toEqual(["redacted05@example.com"]);
    expect(body.data.line).toContain("redacted05@example.com");
    expect(verifyGatewayTokenForBusiness).toHaveBeenCalledWith(expect.anything(), BIZ);
  });

  it("400 on a non-uuid businessId", async () => {
    expect((await POST(req({ businessId: "not-a-uuid" }))).status).toBe(400);
    expect(listCoworkerMailSenders).not.toHaveBeenCalled();
  });

  it("returns a null line when nothing is connected", async () => {
    vi.mocked(listCoworkerMailSenders).mockResolvedValue([]);
    const res = await POST(req({ businessId: BIZ }));
    expect(await res.json()).toEqual({ ok: true, data: { addresses: [], line: null } });
  });
});
