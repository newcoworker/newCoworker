import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/mcp/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/auth")>();
  return {
    ...actual,
    resolveMcpBusinessId: vi.fn(async (_auth, explicit?: string) => explicit ?? "biz-1"),
    requireMcpBusinessRole: vi.fn(async () => "owner")
  };
});
vi.mock("@/lib/notifications/preferences-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/notifications/preferences-tool")>();
  return { ...actual, applyNotificationPreferenceToggles: vi.fn() };
});
vi.mock("@/lib/db/notification-preferences", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/notification-preferences")>();
  return {
    ...actual,
    getNotificationPreferences: vi.fn(),
    updateNotificationPreferences: vi.fn()
  };
});

import { McpToolError, requireMcpBusinessRole } from "@/lib/mcp/auth";
import {
  getNotificationPreferencesTool,
  updateNotificationPreferencesTool
} from "@/lib/mcp/tools/notifications";
import { applyNotificationPreferenceToggles } from "@/lib/notifications/preferences-tool";
import {
  defaultNotificationPreferencesRow,
  getNotificationPreferences,
  updateNotificationPreferences
} from "@/lib/db/notification-preferences";
import { runTool } from "./helpers/run-mcp-tool";

/**
 * Claude-connector notification tools: manage_settings-gated (manager+, the
 * same matrix as the settings page), boolean toggles only. The update tool
 * rides the shared whitelist core; the read tool answers the toggle map plus
 * whether alert recipients are configured, never the recipients themselves
 * (no need to hand PII to the model to answer "is it on?").
 */

const AUTH = { userId: "user-1", email: "owner@biz.com" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMcpBusinessRole).mockResolvedValue("owner" as never);
  vi.mocked(getNotificationPreferences).mockResolvedValue({
    ...defaultNotificationPreferencesRow("biz-1"),
    customer_reply_alerts: true,
    phone_number: "+15145550118",
    alert_email: null
  });
  vi.mocked(applyNotificationPreferenceToggles).mockResolvedValue({
    ok: true,
    data: {
      updated: { customer_reply_alerts: true },
      settings: { customer_reply_alerts: true } as never
    }
  });
});

describe("update_notification_preferences (MCP)", () => {
  it("requires manage_settings and applies toggles through the shared core", async () => {
    const result = (await runTool(updateNotificationPreferencesTool, 
      { customer_reply_alerts: true },
      AUTH
    )) as { updated: Record<string, boolean> };
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, "biz-1", "manage_settings");
    expect(applyNotificationPreferenceToggles).toHaveBeenCalledWith("biz-1", {
      customer_reply_alerts: true
    });
    expect(result.updated).toEqual({ customer_reply_alerts: true });
  });

  it("accepts email lists and still refuses the phone and unsubscribe", () => {
    const keys = Object.keys(updateNotificationPreferencesTool.schema);
    expect(keys).toContain("customer_reply_alerts");
    expect(keys).toContain("sms_urgent");
    expect(keys).toContain("alert_email");
    expect(keys).toContain("digest_email_daily");
    expect(keys).toContain("digest_email_weekly");
    expect(keys).not.toContain("phone_number");
    expect(keys).not.toContain("unsubscribed_at");
  });

  it("stores a single address string and an array, and returns lists", async () => {
    vi.mocked(updateNotificationPreferences).mockResolvedValue({
      ...defaultNotificationPreferencesRow("biz-1"),
      alert_email: ["amy@blshealing.net"],
      digest_email_weekly: ["amy@blshealing.net", "redacted01@example.com"]
    });
    vi.mocked(getNotificationPreferences).mockResolvedValue({
      ...defaultNotificationPreferencesRow("biz-1"),
      alert_email: ["amy@blshealing.net"],
      digest_email_weekly: ["amy@blshealing.net", "redacted01@example.com"]
    });
    const result = (await runTool(
      updateNotificationPreferencesTool,
      {
        business_id: "biz-1",
        alert_email: "Amy@BlsHealing.net",
        digest_email_weekly: ["amy@blshealing.net", "redacted01@example.com", "Redacted01@Example.com"]
      },
      AUTH
    )) as { alert_email: string[]; digest_email_weekly: string[] };
    expect(updateNotificationPreferences).toHaveBeenCalledWith("biz-1", {
      alert_email: ["amy@blshealing.net"],
      digest_email_weekly: ["amy@blshealing.net", "redacted01@example.com"]
    });
    expect(applyNotificationPreferenceToggles).not.toHaveBeenCalled();
    expect(result.alert_email).toEqual(["amy@blshealing.net"]);
    expect(result.digest_email_weekly).toEqual(["amy@blshealing.net", "redacted01@example.com"]);
  });

  it("answers default lists when the row cannot be reread", async () => {
    vi.mocked(updateNotificationPreferences).mockResolvedValue(
      defaultNotificationPreferencesRow("biz-1")
    );
    vi.mocked(getNotificationPreferences).mockResolvedValue(null);
    const result = (await runTool(
      updateNotificationPreferencesTool,
      { alert_email: "owner@biz.com" },
      AUTH
    )) as { alert_email: string[]; digest_email_daily: string[] };
    expect(result.alert_email).toEqual([]);
    expect(result.digest_email_daily).toEqual([]);
  });

  it("rejects a bad address and a list past the cap", async () => {
    await expect(
      runTool(updateNotificationPreferencesTool, { alert_email: "not-an-email" }, AUTH)
    ).rejects.toThrow(/valid email address/i);
    const tooMany = Array.from({ length: 11 }, (_, i) => `user${i}@biz.com`);
    await expect(
      runTool(updateNotificationPreferencesTool, { digest_email_daily: tooMany }, AUTH)
    ).rejects.toThrow(/could not save those email addresses/i);
    expect(updateNotificationPreferences).not.toHaveBeenCalled();
  });

  it("surfaces core refusals as tool errors", async () => {
    vi.mocked(applyNotificationPreferenceToggles).mockResolvedValue({
      ok: false,
      detail: "no_toggles",
      message: "Pass at least one toggle."
    });
    await expect(
      runTool(updateNotificationPreferencesTool, {}, AUTH)
    ).rejects.toThrow(/at least one toggle/i);

    vi.mocked(applyNotificationPreferenceToggles).mockResolvedValue({
      ok: false,
      detail: "update_failed"
    });
    await expect(
      runTool(updateNotificationPreferencesTool, { sms_urgent: true }, AUTH)
    ).rejects.toThrow(/update_failed/);
  });

  it("a refused role check propagates (staff must never mutate settings)", async () => {
    vi.mocked(requireMcpBusinessRole).mockRejectedValue(
      new McpToolError("Your role does not allow this.")
    );
    await expect(
      runTool(updateNotificationPreferencesTool, { customer_reply_alerts: true }, AUTH)
    ).rejects.toThrow(/role does not allow/);
    expect(applyNotificationPreferenceToggles).not.toHaveBeenCalled();
  });
});

describe("get_notification_preferences (MCP)", () => {
  it("answers the toggle map plus recipient presence, never the recipients", async () => {
    const result = (await runTool(getNotificationPreferencesTool, {}, AUTH)) as {
      settings: Record<string, boolean>;
      alert_phone_configured: boolean;
      alert_email_configured: boolean;
      unsubscribed: boolean;
    };
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, "biz-1", "manage_settings");
    expect(result.settings.customer_reply_alerts).toBe(true);
    expect(result.settings.sms_urgent).toBe(true);
    expect(result.alert_phone_configured).toBe(true);
    expect(result.alert_email_configured).toBe(false);
    expect(result.unsubscribed).toBe(false);
    expect(JSON.stringify(result)).not.toContain("+15145550118");
  });

  it("returns stored email lists, including a legacy single string", async () => {
    vi.mocked(getNotificationPreferences).mockResolvedValue({
      ...defaultNotificationPreferencesRow("biz-1"),
      alert_email: "legacy@biz.com" as never,
      digest_email_daily: ["daily@biz.com"],
      digest_email_weekly: null
    });
    const result = (await runTool(getNotificationPreferencesTool, {}, AUTH)) as {
      alert_email: string[];
      digest_email_daily: string[];
      digest_email_weekly: string[];
      alert_email_configured: boolean;
    };
    expect(result.alert_email_configured).toBe(true);
    expect(result.alert_email).toEqual(["legacy@biz.com"]);
    expect(result.digest_email_daily).toEqual(["daily@biz.com"]);
    expect(result.digest_email_weekly).toEqual([]);
  });

  it("a business with no prefs row answers the registry defaults", async () => {
    vi.mocked(getNotificationPreferences).mockResolvedValue(null);
    const result = (await runTool(getNotificationPreferencesTool, {}, AUTH)) as {
      settings: Record<string, boolean>;
    };
    expect(result.settings.customer_reply_alerts).toBe(false);
    expect(result.settings.sms_urgent).toBe(true);
  });
});
