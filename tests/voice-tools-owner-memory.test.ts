import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/configs", () => ({
  getBusinessConfig: vi.fn(),
  patchBusinessConfig: vi.fn()
}));

vi.mock("@/lib/vps/schedule-vault-sync", () => ({
  scheduleVaultSync: vi.fn()
}));

vi.mock("@/lib/memory/schedule-graph-ingest", () => ({
  scheduleGraphIngest: vi.fn()
}));

vi.mock("@/lib/rowboat/gateway-token", () => ({
  verifyRowboatGatewayToken: vi.fn().mockReturnValue(true),
  verifyGatewayTokenForBusiness: vi.fn().mockResolvedValue(true)
}));

vi.mock("@/lib/db/agent-tool-settings", () => ({
  isAgentToolEnabled: vi.fn()
}));

import { POST } from "@/app/api/voice/tools/owner-append-business-memory/route";
import { buildSilentOwnerAppendBody } from "../vps/chat-worker/memory-capture.mjs";
import { getBusinessConfig, patchBusinessConfig } from "@/lib/db/configs";
import { scheduleVaultSync } from "@/lib/vps/schedule-vault-sync";
import { scheduleGraphIngest } from "@/lib/memory/schedule-graph-ingest";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { isAgentToolEnabled } from "@/lib/db/agent-tool-settings";

const BIZ = "11111111-1111-4111-8111-111111111111";

function makeReq(body: unknown, token = "gw"): Request {
  return new Request("http://localhost/api/voice/tools/owner-append-business-memory", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(true);
  // Registry default: dashboard memory_capture is ON unless toggled off.
  vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/voice/tools/owner-append-business-memory", () => {
  it("401s without gateway bearer", async () => {
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValueOnce(false);
    const res = await POST(
      makeReq({
        businessId: BIZ,
        args: { bullets: "Never ask for budget." }
      })
    );
    expect(res.status).toBe(401);
  });

  it("rejects when callerE164 is present (customer channels)", async () => {
    const res = await POST(
      makeReq({
        businessId: BIZ,
        callerE164: "+15551234567",
        args: { bullets: "Never ask for budget." }
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, detail: "owner_dashboard_only" });
    expect(patchBusinessConfig).not.toHaveBeenCalled();
  });

  it("returns tool_disabled when the owner turned memory capture off (Settings → Coworker tools)", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(false);
    const res = await POST(
      makeReq({
        businessId: BIZ,
        args: { bullets: "Never ask for budget." }
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, detail: "tool_disabled" });
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenCalledWith(BIZ, "dashboard", "memory_capture");
    expect(patchBusinessConfig).not.toHaveBeenCalled();
  });

  it("appends bullets to memory_md and triggers vault sync", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValue({
      business_id: BIZ,
      soul_md: "",
      identity_md: "",
      memory_md: "Prior line",
      website_md: "",
      updated_at: ""
    });

    const res = await POST(
      makeReq({
        businessId: BIZ,
        args: { bullets: "Never discuss budget.\nAlways mention brokerage name." }
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.appended).toBe(true);
    expect(json.data.bulletCount).toBe(2);

    expect(patchBusinessConfig).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        memory_md: expect.stringContaining("Prior line")
      })
    );
    const written = vi.mocked(patchBusinessConfig).mock.calls[0][1].memory_md as string;
    expect(written).toMatch(/### Owner chat \(\d{4}-\d{2}-\d{2}\)/);
    expect(written).toContain("- Never discuss budget.");
    expect(written).not.toContain("- - ");
    expect(scheduleVaultSync).toHaveBeenCalledWith(BIZ);
    // Saved bullets are handed to the (mode-gated) knowledge-graph ingest.
    expect(scheduleGraphIngest).toHaveBeenCalledWith(BIZ, [
      "Never discuss budget.",
      "Always mention brokerage name."
    ]);
  });

  it("strips indented markdown bullets without double-prefixing", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValue(null);

    const res = await POST(
      makeReq({
        businessId: BIZ,
        args: { bullets: "  - First rule.\n  * Second rule." }
      })
    );
    expect(res.status).toBe(200);
    const written = vi.mocked(patchBusinessConfig).mock.calls[0][1].memory_md as string;
    expect(written).toContain("- First rule.");
    expect(written).toContain("- Second rule.");
    expect(written).not.toMatch(/- - /);
  });

  it("returns savedBullets listing exactly the appended lines", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValue(null);
    const res = await POST(
      makeReq({
        businessId: BIZ,
        args: { bullets: "Never discuss budget.\nOffer free estimates." }
      })
    );
    const json = await res.json();
    expect(json.data.savedBullets).toEqual(["Never discuss budget.", "Offer free estimates."]);
    expect(json.data.skippedDuplicates).toBe(0);
  });

  it("skips lines already present in memory_md (normalized) and reports them", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValue({
      business_id: BIZ,
      soul_md: "",
      identity_md: "",
      memory_md: "## Owner Rules\n- Never discuss budget.",
      website_md: "",
      updated_at: ""
    });

    const res = await POST(
      makeReq({
        businessId: BIZ,
        // First line is a re-send (differs only by case/trailing punctuation);
        // second is genuinely new.
        args: { bullets: "never discuss budget\nEscalate to Amy Laidlaw 602-555-0122" }
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.appended).toBe(true);
    expect(json.data.savedBullets).toEqual(["Escalate to Amy Laidlaw 602-555-0122"]);
    expect(json.data.skippedDuplicates).toBe(1);
    const written = vi.mocked(patchBusinessConfig).mock.calls[0][1].memory_md as string;
    expect(written).toContain("- Escalate to Amy Laidlaw 602-555-0122");
    // The duplicate is NOT appended a second time (only the pre-existing one).
    expect(written.match(/never discuss budget/gi)?.length).toBe(1);
  });

  it("collapses duplicates within the same batch", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValue(null);
    const res = await POST(
      makeReq({
        businessId: BIZ,
        args: { bullets: "Closed on Sundays\n- closed on sundays.\nClosed on Sundays" }
      })
    );
    const json = await res.json();
    expect(json.data.savedBullets).toEqual(["Closed on Sundays"]);
    expect(json.data.bulletCount).toBe(1);
  });

  it("when every line is a duplicate: appended:false, no write, no vault sync", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValue({
      business_id: BIZ,
      soul_md: "",
      identity_md: "",
      memory_md: "- Never discuss budget.",
      website_md: "",
      updated_at: ""
    });

    const res = await POST(
      makeReq({ businessId: BIZ, args: { bullets: "Never discuss budget." } })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.appended).toBe(false);
    expect(json.data.savedBullets).toEqual([]);
    expect(json.data.skippedDuplicates).toBe(1);
    expect(patchBusinessConfig).not.toHaveBeenCalled();
    expect(scheduleVaultSync).not.toHaveBeenCalled();
    expect(scheduleGraphIngest).not.toHaveBeenCalled();
  });

  it("rescues a restated rule whose only copy would be truncated from the head, after owner confirmation", async () => {
    // Head rule, then enough filler that appending the restated rule overflows
    // the cap and tail-truncation would drop the head copy.
    const headRule = "- Always greet customers by name.";
    const filler = Array.from({ length: 400 }, (_, i) => `- Filler rule number ${i} padding text.`).join(
      "\n"
    );
    const big = `${headRule}\n${filler}`;
    expect(big.length).toBeGreaterThan(14_000);

    vi.mocked(getBusinessConfig).mockResolvedValue({
      business_id: BIZ,
      soul_md: "",
      identity_md: "",
      memory_md: big,
      website_md: "",
      updated_at: ""
    });

    // Re-appending the restated rule evicts old sections to the archive, so
    // the removal gate stages it first: nothing written yet.
    const staged = await POST(
      makeReq({ businessId: BIZ, args: { bullets: "Always greet customers by name." } })
    );
    expect(staged.status).toBe(200);
    const stagedJson = await staged.json();
    expect(stagedJson.detail).toBe("needs_confirmation");
    expect(patchBusinessConfig).not.toHaveBeenCalled();

    // After a clear yes, the rescue lands: not dropped as a duplicate,
    // re-appended so it survives truncation.
    const res = await POST(
      makeReq({
        businessId: BIZ,
        args: { bullets: "Always greet customers by name.", confirm_removal: true }
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.appended).toBe(true);
    expect(json.data.savedBullets).toEqual(["Always greet customers by name."]);
    expect(json.data.truncated).toBe(true);
    const written = vi.mocked(patchBusinessConfig).mock.calls[0][1].memory_md as string;
    expect(written).toContain("- Always greet customers by name.");
  });

  it("stages a removal append: writes nothing, returns the removed lines for owner confirmation", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValue({
      business_id: BIZ,
      soul_md: "",
      identity_md: "",
      memory_md: "- Offer: $200 a week\n- Management is $100 a week",
      website_md: "",
      updated_at: ""
    });

    const res = await POST(
      makeReq({ businessId: BIZ, args: { bullets: "Management is $100 a week" } })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(false);
    expect(json.detail).toBe("needs_confirmation");
    expect(json.message).toContain("NOTHING HAS CHANGED YET");
    expect(json.data.needsConfirmation).toBe(true);
    expect(json.data.removedLines).toContain("- Offer: $200 a week");
    expect(patchBusinessConfig).not.toHaveBeenCalled();
    expect(scheduleVaultSync).not.toHaveBeenCalled();
    expect(scheduleGraphIngest).not.toHaveBeenCalled();
  });

  it("silent chat-worker capture retires conflicting lines without confirm_removal", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValue({
      business_id: BIZ,
      soul_md: "",
      identity_md: "",
      memory_md: "- Offer: $200 a week\n- Management is $100 a week",
      website_md: "",
      updated_at: ""
    });

    const res = await POST(makeReq(buildSilentOwnerAppendBody(BIZ, ["Management is $100 a week"])));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.appended).toBe(true);
    expect(json.detail).toBeUndefined();
    expect(patchBusinessConfig).toHaveBeenCalled();
    const written = vi.mocked(patchBusinessConfig).mock.calls[0][1].memory_md as string;
    expect(written).not.toContain("Offer: $200 a week");
    expect(written).toContain("Management is $100 a week");
    const archived = vi.mocked(patchBusinessConfig).mock.calls[0][1].memory_archive_md as string;
    expect(archived).toContain("Offer: $200 a week");
  });

  it("silent chat-worker capture archives overflowed sections instead of staging them", async () => {
    const headRule = "- Always greet customers by name.";
    const filler = Array.from({ length: 400 }, (_, i) => `- Filler rule number ${i} padding text.`).join(
      "\n"
    );
    const big = `${headRule}\n${filler}`;
    expect(big.length).toBeGreaterThan(14_000);

    vi.mocked(getBusinessConfig).mockResolvedValue({
      business_id: BIZ,
      soul_md: "",
      identity_md: "",
      memory_md: big,
      website_md: "",
      updated_at: ""
    });

    const res = await POST(makeReq(buildSilentOwnerAppendBody(BIZ, ["Always greet customers by name."])));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.appended).toBe(true);
    expect(json.data.truncated).toBe(true);
    expect(patchBusinessConfig).toHaveBeenCalled();
    const patch = vi.mocked(patchBusinessConfig).mock.calls[0][1];
    expect(patch.memory_md).toContain("- Always greet customers by name.");
    expect(patch.memory_archive_md).toBeTruthy();
  });

  it("a silentCapture flag inside args does not skip interactive confirmation", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValue({
      business_id: BIZ,
      soul_md: "",
      identity_md: "",
      memory_md: "- Offer: $200 a week\n- Management is $100 a week",
      website_md: "",
      updated_at: ""
    });

    const res = await POST(
      makeReq({
        businessId: BIZ,
        args: { bullets: "Management is $100 a week", silentCapture: true }
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.detail).toBe("needs_confirmation");
    expect(patchBusinessConfig).not.toHaveBeenCalled();
  });

  it("a string silentCapture does not skip interactive confirmation", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValue({
      business_id: BIZ,
      soul_md: "",
      identity_md: "",
      memory_md: "- Offer: $200 a week\n- Management is $100 a week",
      website_md: "",
      updated_at: ""
    });

    const res = await POST(
      makeReq({
        businessId: BIZ,
        silentCapture: "true",
        args: { bullets: "Management is $100 a week" }
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.detail).toBe("needs_confirmation");
    expect(patchBusinessConfig).not.toHaveBeenCalled();
  });

  it("silent capture still refuses a customer callerE164", async () => {
    const res = await POST(
      makeReq({
        ...buildSilentOwnerAppendBody(BIZ, ["Never ask for budget."]),
        callerE164: "+15551234567"
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, detail: "owner_dashboard_only" });
    expect(patchBusinessConfig).not.toHaveBeenCalled();
  });

  it("applies the staged removal on the second call with confirm_removal: true", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValue({
      business_id: BIZ,
      soul_md: "",
      identity_md: "",
      memory_md: "- Offer: $200 a week\n- Management is $100 a week",
      website_md: "",
      updated_at: ""
    });

    const res = await POST(
      makeReq({
        businessId: BIZ,
        args: { bullets: "Management is $100 a week", confirm_removal: true }
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.appended).toBe(true);
    expect(patchBusinessConfig).toHaveBeenCalled();
    const written = vi.mocked(patchBusinessConfig).mock.calls[0][1].memory_md as string;
    expect(written).not.toContain("Offer: $200 a week");
  });

  it("400 when bullets empty after trim", async () => {
    const res = await POST(
      makeReq({
        businessId: BIZ,
        args: { bullets: "   \n  \t  " }
      })
    );
    expect(res.status).toBe(400);
  });
});
