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
  scheduledSmsRowFailsTierGate,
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

  it("shows only when every upcoming row would actually fail the tier gate", () => {
    // WNjV: the list-wide claim ("these ... won't send") is only accurate
    // when every upcoming row fails. A mixed queue (a held MCP text plus a
    // leftover owner row) must not show it; the MCP row still dispatches.
    expect(scheduledSmsDeadPerkBannerVisible(false, [undefined])).toBe(true);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["owner"])).toBe(true);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["sms_coworker"])).toBe(true);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["warm_call_followup"])).toBe(true);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["owner", "sms_coworker"])).toBe(true);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["owner", "warm_call_followup"])).toBe(true);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["mcp", "owner"])).toBe(false);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["mcp", "sms_coworker"])).toBe(false);
    expect(scheduledSmsDeadPerkBannerVisible(false, ["mcp", undefined])).toBe(false);
  });

  it("marks only the rows that would actually fail the tier gate", () => {
    // WNjV hand case: Starter tenant, quiet-hours toggle ON, 6:10 AM
    // Eastern, send_sms "Good morning!" to +15550001111 (created_by=mcp,
    // will dispatch), plus a leftover owner-queued row from when they were
    // on Standard. The MCP row must never be marked won't-send; the owner
    // row must be.
    expect(scheduledSmsRowFailsTierGate(true, "mcp")).toBe(false);
    expect(scheduledSmsRowFailsTierGate(true, "owner")).toBe(false);
    expect(scheduledSmsRowFailsTierGate(true, undefined)).toBe(false);
    expect(scheduledSmsRowFailsTierGate(false, "mcp")).toBe(false);
    expect(scheduledSmsRowFailsTierGate(false, "owner")).toBe(true);
    expect(scheduledSmsRowFailsTierGate(false, "sms_coworker")).toBe(true);
    expect(scheduledSmsRowFailsTierGate(false, "warm_call_followup")).toBe(true);
    expect(scheduledSmsRowFailsTierGate(false, undefined)).toBe(true);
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
    expect(page).toContain("scheduledSmsRowFailsTierGate");
    const panel = readFileSync(
      join(__dirname, "..", "src/components/dashboard/SmsToolsPanel.tsx"),
      "utf8"
    );
    expect(panel).toContain("showDeadPerkBanner");
    expect(panel).not.toContain("!toolsEnabled && upcoming.length > 0");
    // WNjV: the warning moves onto only the rows that fail the tier gate.
    // The page computes a per-row willNotSend flag and the panel renders
    // the warning on those rows alone, so a held MCP text in a mixed queue
    // is never claimed won't-send.
    expect(page).toContain("willNotSend");
    expect(panel).toContain("willNotSend");
    expect(panel).toContain("Won't send on your current plan.");
  });
});
