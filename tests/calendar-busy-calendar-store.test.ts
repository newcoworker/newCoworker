/**
 * Persistence for extra busy-calendar ids on the Google connection row.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  getWorkspaceOAuthConnectionByNangoIds: vi.fn(),
  upsertWorkspaceOAuthConnection: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
}));

import {
  getWorkspaceOAuthConnectionByNangoIds,
  upsertWorkspaceOAuthConnection
} from "@/lib/db/workspace-oauth-connections";
import { logger } from "@/lib/logger";
import {
  readGoogleBusyCalendarConfig,
  saveExtraBusyCalendarIds
} from "@/lib/calendar-tools/busy-calendar-store";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONN = { connectionId: "conn-1", providerConfigKey: "google" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("readGoogleBusyCalendarConfig", () => {
  it("reads extra ids and the connected account email", async () => {
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      metadata: {
        provider_account_email: "  owner@example.com  ",
        busy_calendar_ids: ["personal@example.com", "not an id", "personal@example.com"],
        shared_calendar_id: "shared-cal"
      }
    } as never);
    await expect(readGoogleBusyCalendarConfig(BIZ, CONN)).resolves.toEqual({
      extraIds: ["personal@example.com"],
      accountEmail: "owner@example.com"
    });
  });

  it("returns empty when the row is missing or the email is blank", async () => {
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue(null);
    await expect(readGoogleBusyCalendarConfig(BIZ, CONN)).resolves.toEqual({
      extraIds: [],
      accountEmail: null
    });

    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      metadata: { provider_account_email: "   ", busy_calendar_ids: "nope" }
    } as never);
    await expect(readGoogleBusyCalendarConfig(BIZ, CONN)).resolves.toEqual({
      extraIds: [],
      accountEmail: null
    });

    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      metadata: { provider_account_email: 12 }
    } as never);
    await expect(readGoogleBusyCalendarConfig(BIZ, CONN)).resolves.toEqual({
      extraIds: [],
      accountEmail: null
    });
  });

  it("treats null metadata as empty", async () => {
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      metadata: null
    } as never);
    await expect(readGoogleBusyCalendarConfig(BIZ, CONN)).resolves.toEqual({
      extraIds: [],
      accountEmail: null
    });
  });

  it("logs and returns empty when the read throws", async () => {
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockRejectedValue(new Error("db down"));
    await expect(readGoogleBusyCalendarConfig(BIZ, CONN)).resolves.toEqual({
      extraIds: [],
      accountEmail: null
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "busy-calendars: read failed",
      expect.objectContaining({ businessId: BIZ, error: "db down" })
    );

    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockRejectedValue("string failure");
    await expect(readGoogleBusyCalendarConfig(BIZ, CONN)).resolves.toEqual({
      extraIds: [],
      accountEmail: null
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "busy-calendars: read failed",
      expect.objectContaining({ error: "string failure" })
    );
  });
});

describe("saveExtraBusyCalendarIds", () => {
  it("merges the list onto existing metadata", async () => {
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      metadata: {
        shared_calendar_id: "shared-cal",
        shared_calendar_acl: ["a@x.com"],
        provider_account_email: "owner@example.com"
      }
    } as never);
    vi.mocked(upsertWorkspaceOAuthConnection).mockResolvedValue({} as never);

    await expect(
      saveExtraBusyCalendarIds(BIZ, CONN, ["personal@example.com"])
    ).resolves.toEqual({ ok: true });

    expect(upsertWorkspaceOAuthConnection).toHaveBeenCalledWith({
      businessId: BIZ,
      providerConfigKey: "google",
      connectionId: "conn-1",
      metadata: {
        shared_calendar_id: "shared-cal",
        shared_calendar_acl: ["a@x.com"],
        provider_account_email: "owner@example.com",
        busy_calendar_ids: ["personal@example.com"]
      }
    });
  });

  it("returns calendar_not_connected when the row is gone", async () => {
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue(null);
    await expect(saveExtraBusyCalendarIds(BIZ, CONN, [])).resolves.toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
    expect(upsertWorkspaceOAuthConnection).not.toHaveBeenCalled();
  });

  it("replaces null metadata with the list", async () => {
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      metadata: null
    } as never);
    vi.mocked(upsertWorkspaceOAuthConnection).mockResolvedValue({} as never);
    await expect(saveExtraBusyCalendarIds(BIZ, CONN, [])).resolves.toEqual({ ok: true });
    expect(upsertWorkspaceOAuthConnection).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { busy_calendar_ids: [] } })
    );
  });
});
