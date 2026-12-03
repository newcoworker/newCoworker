import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import {
  SCHEDULED_SMS_MAX_DAYS_AHEAD,
  SMS_TOOLS_UPGRADE_MESSAGE,
  scheduledSmsDeadPerkBannerVisible,
  smsToolsAllowedForBusiness,
  smsToolsAllowedForTier
} from "@/lib/plans/sms-tools";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

function makeDb(result: { data: unknown; error: { message: string } | null }) {
  return {
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue(result)
        })
      })
    })
  } as unknown as Awaited<ReturnType<typeof createSupabaseServiceClient>>;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("sms-tools tier gate", () => {
  it("allows standard and enterprise only", () => {
    expect(smsToolsAllowedForTier("standard")).toBe(true);
    expect(smsToolsAllowedForTier("enterprise")).toBe(true);
    expect(smsToolsAllowedForTier("starter")).toBe(false);
    expect(smsToolsAllowedForTier(null)).toBe(false);
    expect(smsToolsAllowedForTier(undefined)).toBe(false);
  });

  it("exposes a schedule horizon and an upgrade message", () => {
    expect(SCHEDULED_SMS_MAX_DAYS_AHEAD).toBeGreaterThan(0);
    expect(SMS_TOOLS_UPGRADE_MESSAGE).toContain("Standard");
  });

  it("resolves the tier for a business via the provided client", async () => {
    const db = makeDb({ data: { tier: "standard" }, error: null });
    expect(await smsToolsAllowedForBusiness("biz-1", db)).toBe(true);

    const starter = makeDb({ data: { tier: "starter" }, error: null });
    expect(await smsToolsAllowedForBusiness("biz-1", starter)).toBe(false);

    const missing = makeDb({ data: null, error: null });
    expect(await smsToolsAllowedForBusiness("biz-1", missing)).toBe(false);
  });

  it("creates a service client when none is provided", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      makeDb({ data: { tier: "enterprise" }, error: null })
    );
    expect(await smsToolsAllowedForBusiness("biz-1")).toBe(true);
    expect(createSupabaseServiceClient).toHaveBeenCalledTimes(1);
  });

  it("throws on lookup errors", async () => {
    const db = makeDb({ data: null, error: { message: "db down" } });
    await expect(smsToolsAllowedForBusiness("biz-1", db)).rejects.toThrow(
      "smsToolsAllowedForBusiness: db down"
    );
  });
});

describe("scheduled SMS dead-perk banner", () => {
  it("never shows while the tools are enabled", () => {
    expect(scheduledSmsDeadPerkBannerVisible(true, ["mcp"])).toBe(false);
    expect(scheduledSmsDeadPerkBannerVisible(true, [undefined])).toBe(false);
    expect(scheduledSmsDeadPerkBannerVisible(true, [])).toBe(false);
  });

  it("stays hidden when every upcoming row is a held MCP text", () => {
    // TQX4: a Starter tenant whose only upcoming row is a held MCP text
    // still dispatches it (scheduledSmsTierAllowed), so the banner must not
    // claim it won't send.
    expect(scheduledSmsDeadPerkBannerVisible(false, ["mcp"])).toBe(false);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["mcp", "mcp"])).toBe(false);
  });

  it("shows when at least one upcoming row would actually fail the tier gate", () => {
    expect(scheduledSmsDeadPerkBannerVisible(false, [undefined])).toBe(true);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["owner"])).toBe(true);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["sms_coworker"])).toBe(true);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["warm_call_followup"])).toBe(true);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["mcp", "owner"])).toBe(true);
  });

  it("stays hidden when nothing is upcoming", () => {
    expect(scheduledSmsDeadPerkBannerVisible(false, [])).toBe(false);
  });

  it("the Messages page gates the banner on the helper, and the panel renders the prop", () => {
    // The helper lives in the server-side sms-tools module (it imports the
    // server Supabase client), so the server page computes the flag and the
    // client panel only renders it. The panel must not re-derive the banner
    // from the raw upcoming count.
    const page = readFileSync(
      join(__dirname, "..", "src/app/dashboard/messages/page.tsx"),
      "utf8"
    );
    expect(page).toContain("scheduledSmsDeadPerkBannerVisible");
    const panel = readFileSync(
      join(__dirname, "..", "src/components/dashboard/SmsToolsPanel.tsx"),
      "utf8"
    );
    expect(panel).toContain("showDeadPerkBanner");
    expect(panel).not.toContain("!toolsEnabled && upcoming.length > 0");
  });
});
