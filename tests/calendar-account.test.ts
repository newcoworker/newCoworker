import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  getWorkspaceOAuthConnection: vi.fn(),
  listWorkspaceOAuthConnections: vi.fn()
}));

import {
  emailFromConnectionMetadata,
  isSelectableCalendarAccount,
  listBusinessAccountEmails,
  ownAccountEmails,
  resolvePinnedCalendarAccount
} from "@/lib/ai-flows/calendar-account";
import {
  getWorkspaceOAuthConnection,
  listWorkspaceOAuthConnections
} from "@/lib/db/workspace-oauth-connections";

const ROW_ID = "22222222-2222-4222-8222-222222222222";

function row(over: Record<string, unknown> = {}) {
  return {
    id: ROW_ID,
    business_id: "biz-1",
    provider_config_key: "google-calendar",
    connection_id: "provider-conn",
    metadata: { provider_account_email: "brett@t3body.com" },
    transport: "direct",
    is_active: true,
    needs_reauth: false,
    oauth_scope: "openid https://www.googleapis.com/auth/calendar.events",
    ...over
  };
}

describe("emailFromConnectionMetadata / ownAccountEmails", () => {
  it("prefers the provider account address and ignores the dashboard login", () => {
    expect(
      emailFromConnectionMetadata({
        provider_account_email: " Brett@T3Body.com ",
        email: "other@example.com",
        end_user_email: "owner@example.com"
      })
    ).toBe("brett@t3body.com");
  });

  it("falls back to the older email field", () => {
    expect(emailFromConnectionMetadata({ email: "Ads@Example.com" })).toBe("ads@example.com");
  });

  it("returns null when the metadata has no address", () => {
    expect(emailFromConnectionMetadata(null)).toBeNull();
    expect(emailFromConnectionMetadata({})).toBeNull();
    expect(emailFromConnectionMetadata({ provider_account_email: "not-an-email" })).toBeNull();
    expect(emailFromConnectionMetadata({ provider_account_email: 12, email: "ok@example.com" })).toBe(
      "ok@example.com"
    );
    expect(emailFromConnectionMetadata({ email: "   " })).toBeNull();
  });

  it("dedupes account addresses", () => {
    expect(
      ownAccountEmails([
        { metadata: { provider_account_email: "a@example.com" } },
        { metadata: { email: "A@example.com" } },
        { metadata: null },
        { metadata: { email: "b@example.com" } }
      ])
    ).toEqual(["a@example.com", "b@example.com"]);
  });
});

describe("isSelectableCalendarAccount", () => {
  it("accepts an active calendar grant and rejects mail-only, inactive, and dead Nango rows", () => {
    expect(isSelectableCalendarAccount(row())).toBe(true);
    expect(
      isSelectableCalendarAccount(
        row({
          provider_config_key: "gmail",
          oauth_scope: null
        })
      )
    ).toBe(false);
    expect(isSelectableCalendarAccount(row({ is_active: false }))).toBe(false);
    expect(isSelectableCalendarAccount(row({ transport: "nango" }))).toBe(false);
    expect(
      isSelectableCalendarAccount(
        row({
          provider_config_key: "google",
          oauth_scope: "openid https://www.googleapis.com/auth/gmail.modify"
        })
      )
    ).toBe(false);
    expect(
      isSelectableCalendarAccount(
        row({ provider_config_key: "google-calendar", oauth_scope: null })
      )
    ).toBe(true);
  });
});

describe("resolvePinnedCalendarAccount", () => {
  beforeEach(() => {
    vi.mocked(getWorkspaceOAuthConnection).mockReset();
  });

  it("returns the provider connection for a live calendar row", async () => {
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(row() as never);
    await expect(resolvePinnedCalendarAccount("biz-1", ROW_ID)).resolves.toEqual({
      provider: "google",
      providerConfigKey: "google-calendar",
      connectionId: "provider-conn"
    });
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(
      row({
        provider_config_key: "outlook-calendar",
        connection_id: "ms-1",
        oauth_scope: "Calendars.Read"
      }) as never
    );
    await expect(resolvePinnedCalendarAccount("biz-1", ROW_ID)).resolves.toEqual({
      provider: "microsoft",
      providerConfigKey: "outlook-calendar",
      connectionId: "ms-1"
    });
  });

  it("returns null when the row is missing, needs reconnect, or cannot serve calendar", async () => {
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(null);
    await expect(resolvePinnedCalendarAccount("biz-1", ROW_ID)).resolves.toBeNull();
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(row({ needs_reauth: true }) as never);
    await expect(resolvePinnedCalendarAccount("biz-1", ROW_ID)).resolves.toBeNull();
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(row({ is_active: false }) as never);
    await expect(resolvePinnedCalendarAccount("biz-1", ROW_ID)).resolves.toBeNull();
  });
});

describe("listBusinessAccountEmails", () => {
  it("reads every connection row and returns the distinct addresses", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      row({ metadata: { provider_account_email: "brett@t3body.com" } }),
      row({ metadata: { email: "bafitnessmarketing@gmail.com" } })
    ] as never);
    await expect(listBusinessAccountEmails("biz-1")).resolves.toEqual([
      "brett@t3body.com",
      "bafitnessmarketing@gmail.com"
    ]);
    expect(listWorkspaceOAuthConnections).toHaveBeenCalledWith("biz-1", undefined);
  });
});
