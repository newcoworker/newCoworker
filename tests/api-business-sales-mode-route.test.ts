import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn(), requireBusinessRole: vi.fn() }));
vi.mock("@/lib/db/configs", () => ({ patchBusinessConfig: vi.fn() }));
vi.mock("@/lib/sales-mode/load", () => ({ loadSalesModeState: vi.fn() }));

import { POST } from "@/app/api/business/sales-mode/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { patchBusinessConfig } from "@/lib/db/configs";
import { loadSalesModeState } from "@/lib/sales-mode/load";
import { renderSalesPlaybook, SALES_PLAYBOOK_MAX_CHARS } from "@/lib/sales-mode/playbook";
import type { SalesModeFacts } from "@/lib/sales-mode/types";

const BIZ = "11111111-1111-4111-8111-111111111111";

const facts: SalesModeFacts = {
  businessId: BIZ,
  businessName: "Acme",
  businessType: null,
  websiteUrl: null,
  isHq: false,
  voiceBooks: false,
  smsBooks: false,
  bookingUrl: null,
  warmTransfer: false
};

function post(body: unknown): Request {
  return new Request("http://localhost/api/business/sales-mode", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthUser).mockResolvedValue({ email: "owner@x.co", isAdmin: false } as never);
  vi.mocked(requireBusinessRole).mockResolvedValue(undefined as never);
  vi.mocked(loadSalesModeState).mockResolvedValue({
    enabled: false,
    storedPlaybook: null,
    facts,
    playbook: renderSalesPlaybook(facts),
    customized: false
  });
  vi.mocked(patchBusinessConfig).mockResolvedValue(undefined);
});

describe("POST /api/business/sales-mode", () => {
  it("requires authentication", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null as never);
    const res = await POST(post({ businessId: BIZ, enabled: true, playbook: "x" }));
    expect(res.status).toBe(401);
    expect(patchBusinessConfig).not.toHaveBeenCalled();
  });

  it("rejects a bad body", async () => {
    const res = await POST(post({ businessId: "nope", enabled: true, playbook: "" }));
    expect(res.status).toBe(400);
  });

  it("stores null when the owner saves the suggested playbook", async () => {
    const suggested = renderSalesPlaybook(facts);
    const res = await POST(post({ businessId: BIZ, enabled: false, playbook: suggested }));
    expect(res.status).toBe(200);
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_settings");
    expect(patchBusinessConfig).toHaveBeenCalledWith(BIZ, {
      sales_mode_enabled: false,
      sales_playbook: null
    });
    const body = await res.json();
    expect(body.data.customized).toBe(false);
    expect(body.data.playbook).toBe(suggested);
  });

  it("keeps a real edit and skips the role check for an admin", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ email: "admin@x.co", isAdmin: true } as never);
    const res = await POST(post({ businessId: BIZ, enabled: true, playbook: "  Custom.  " }));
    expect(res.status).toBe(200);
    expect(requireBusinessRole).not.toHaveBeenCalled();
    expect(patchBusinessConfig).toHaveBeenCalledWith(BIZ, {
      sales_mode_enabled: true,
      sales_playbook: "Custom."
    });
    await expect(res.json()).resolves.toMatchObject({
      data: { enabled: true, playbook: "Custom.", customized: true }
    });
  });

  it("saves a 24180 character playbook and a playbook at the storage cap", async () => {
    for (const length of [24_180, SALES_PLAYBOOK_MAX_CHARS]) {
      const playbook = "P".repeat(length);
      const res = await POST(post({ businessId: BIZ, enabled: true, playbook }));
      expect(res.status).toBe(200);
      expect(patchBusinessConfig).toHaveBeenCalledWith(BIZ, {
        sales_mode_enabled: true,
        sales_playbook: playbook
      });
      await expect(res.json()).resolves.toMatchObject({
        data: { enabled: true, playbook, customized: true }
      });
    }
  });

  it("rejects a playbook over the storage cap", async () => {
    const res = await POST(
      post({ businessId: BIZ, enabled: true, playbook: "P".repeat(SALES_PLAYBOOK_MAX_CHARS + 1) })
    );
    expect(res.status).toBe(400);
    expect(patchBusinessConfig).not.toHaveBeenCalled();
  });
});
