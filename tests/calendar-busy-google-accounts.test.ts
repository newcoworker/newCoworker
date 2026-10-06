/**
 * A second Google account whose primary calendar blocks open times.
 *
 * The booking connection stays the writer. These tests pin the refusal to
 * retarget it, the separate busy-source cap, and a probe failure that is
 * "unreadable" rather than "share this calendar".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  listWorkspaceOAuthConnections: vi.fn(),
  insertDirectWorkspaceConnection: vi.fn(),
  flipWorkspaceConnectionToDirect: vi.fn(),
  deleteWorkspaceOAuthConnection: vi.fn(),
  getWorkspaceOAuthConnection: vi.fn(),
  getWorkspaceConnectionSecrets: vi.fn()
}));
vi.mock("@/lib/google/oauth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/google/oauth")>()),
  revokeGoogleToken: vi.fn()
}));
vi.mock("@/lib/nango/account-identity", () => ({
  fetchWorkspaceAccountIdentity: vi.fn()
}));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/ai-flows/mailbox-steps", () => ({
  flowsReferencingWorkspaceConnection: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import {
  deleteWorkspaceOAuthConnection,
  flipWorkspaceConnectionToDirect,
  getWorkspaceConnectionSecrets,
  getWorkspaceOAuthConnection,
  insertDirectWorkspaceConnection,
  listWorkspaceOAuthConnections,
  type WorkspaceOAuthConnectionRow
} from "@/lib/db/workspace-oauth-connections";
import { revokeGoogleToken } from "@/lib/google/oauth";
import { fetchWorkspaceAccountIdentity } from "@/lib/nango/account-identity";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { flowsReferencingWorkspaceConnection } from "@/lib/ai-flows/mailbox-steps";
import { logger } from "@/lib/logger";
import {
  BUSY_GOOGLE_ACCOUNT_MAX,
  GOOGLE_BUSY_PROVIDER_KEY,
  isGoogleBusySourceKey
} from "@/lib/google/busy-source";
import {
  completeGoogleBusySourceConnect,
  disconnectGoogleBusySource,
  listGoogleBusySources,
  probeGoogleBusySource
} from "@/lib/calendar-tools/busy-google-accounts";

const BIZ = "11111111-1111-4111-8111-111111111111";

function row(over: Partial<WorkspaceOAuthConnectionRow> = {}): WorkspaceOAuthConnectionRow {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    business_id: BIZ,
    provider_config_key: "google",
    connection_id: "booking-conn",
    metadata: { provider_account_email: "owner@example.com" },
    transport: "direct",
    is_active: true,
    oauth_scope: "openid",
    needs_reauth: false,
    last_healthy_at: null,
    reauth_email_count: 0,
    reauth_email_last_sent_at: null,
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-01T00:00:00.000Z",
    ...over
  };
}

const TOKENS = {
  accessToken: "at",
  refreshToken: "rt-new",
  expiresAt: new Date("2026-10-01T00:00:00.000Z"),
  scope: "openid https://www.googleapis.com/auth/calendar.events"
};

function connect(over: {
  email?: string;
  accountId?: string | null;
  displayName?: string | null;
} = {}) {
  return completeGoogleBusySourceConnect({
    businessId: BIZ,
    email: over.email ?? "personal@example.com",
    accountId: over.accountId === undefined ? "sub-personal" : over.accountId,
    displayName: over.displayName === undefined ? "Personal" : over.displayName,
    tokens: TOKENS
  });
}

function busyRow(index: number, at?: string): WorkspaceOAuthConnectionRow {
  return row({
    id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, "0")}`,
    provider_config_key: "google-busy",
    connection_id: `direct:busy-${index}`,
    metadata: { provider_account_email: `person${index}@example.com` },
    created_at: at ?? `2026-08-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([]);
  vi.mocked(insertDirectWorkspaceConnection).mockResolvedValue({ id: "new-row" } as never);
  vi.mocked(flipWorkspaceConnectionToDirect).mockResolvedValue(undefined as never);
  vi.mocked(deleteWorkspaceOAuthConnection).mockResolvedValue(row() as never);
  vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(null);
  vi.mocked(getWorkspaceConnectionSecrets).mockResolvedValue(null);
  vi.mocked(revokeGoogleToken).mockResolvedValue(true);
  vi.mocked(fetchWorkspaceAccountIdentity).mockResolvedValue(null as never);
  vi.mocked(flowsReferencingWorkspaceConnection).mockResolvedValue([]);
  vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
    data: { calendars: { primary: { busy: [] } } }
  } as never);
});

describe("isGoogleBusySourceKey", () => {
  it("matches only the busy-source key, ignoring case and padding", () => {
    expect(isGoogleBusySourceKey(GOOGLE_BUSY_PROVIDER_KEY)).toBe(true);
    expect(isGoogleBusySourceKey("  Google-Busy ")).toBe(true);
    expect(isGoogleBusySourceKey("google")).toBe(false);
    expect(isGoogleBusySourceKey("")).toBe(false);
    expect(isGoogleBusySourceKey(null)).toBe(false);
    expect(isGoogleBusySourceKey(undefined)).toBe(false);
  });
});

describe("completeGoogleBusySourceConnect", () => {
  it("stores a new busy-source row and leaves the booking connection alone", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([row()]);
    const code = await connect();
    expect(code).toBe("connected");
    expect(flipWorkspaceConnectionToDirect).not.toHaveBeenCalled();
    expect(revokeGoogleToken).not.toHaveBeenCalled();
    const inserted = vi.mocked(insertDirectWorkspaceConnection).mock.calls[0][0];
    expect(inserted.businessId).toBe(BIZ);
    expect(inserted.providerConfigKey).toBe("google-busy");
    expect(inserted.connectionId.startsWith("direct:")).toBe(true);
    expect(inserted.tokens).toBe(TOKENS);
    expect(inserted.metadata).toEqual({
      connection_role: "busy_source",
      connected_via: "google_busy_oauth",
      provider_account_email: "personal@example.com",
      provider_account_display_name: "Personal",
      provider_account_id: "sub-personal"
    });
  });

  it("omits a missing display name and account id, and trims the email", async () => {
    const code = await connect({
      email: "  personal@example.com  ",
      accountId: null,
      displayName: null
    });
    expect(code).toBe("connected");
    expect(vi.mocked(insertDirectWorkspaceConnection).mock.calls[0][0].metadata).toEqual({
      connection_role: "busy_source",
      connected_via: "google_busy_oauth",
      provider_account_email: "personal@example.com"
    });
  });

  it("hands the new grant back when the email is blank", async () => {
    const code = await connect({ email: "   " });
    expect(code).toBe("failed");
    expect(revokeGoogleToken).toHaveBeenCalledWith("rt-new");
    expect(listWorkspaceOAuthConnections).not.toHaveBeenCalled();
    expect(insertDirectWorkspaceConnection).not.toHaveBeenCalled();
  });

  it("refuses the booking account by email and revokes only the new refresh token", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([row()]);
    const code = await connect({ email: "Owner@example.com", accountId: "sub-other" });
    expect(code).toBe("already_booking");
    expect(revokeGoogleToken).toHaveBeenCalledWith("rt-new");
    expect(insertDirectWorkspaceConnection).not.toHaveBeenCalled();
    expect(flipWorkspaceConnectionToDirect).not.toHaveBeenCalled();
  });

  it("refuses the booking account by account id even when the email differs", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      row({
        metadata: {
          provider_account_email: "renamed@example.com",
          provider_account_id: "sub-booking"
        }
      })
    ]);
    const code = await connect({ email: "personal@example.com", accountId: "sub-booking" });
    expect(code).toBe("already_booking");
    expect(fetchWorkspaceAccountIdentity).not.toHaveBeenCalled();
    expect(insertDirectWorkspaceConnection).not.toHaveBeenCalled();
  });

  it("adopts an unlabeled booking row only when a probe says it is the same account", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([row({ metadata: {} })]);
    vi.mocked(fetchWorkspaceAccountIdentity).mockResolvedValue({
      email: "Personal@example.com",
      accountId: null,
      displayName: null
    });
    const code = await connect();
    expect(code).toBe("already_booking");
    expect(revokeGoogleToken).toHaveBeenCalledWith("rt-new");
    expect(insertDirectWorkspaceConnection).not.toHaveBeenCalled();
  });

  it("does not adopt the booking row when the probe names someone else, fails, or returns nothing", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([row({ metadata: {} })]);

    vi.mocked(fetchWorkspaceAccountIdentity).mockResolvedValueOnce({
      email: "someone-else@example.com",
      accountId: "sub-other",
      displayName: null
    });
    expect(await connect()).toBe("connected");
    expect(revokeGoogleToken).not.toHaveBeenCalled();

    vi.mocked(insertDirectWorkspaceConnection).mockClear();
    vi.mocked(fetchWorkspaceAccountIdentity).mockResolvedValueOnce(null as never);
    expect(await connect()).toBe("connected");

    vi.mocked(insertDirectWorkspaceConnection).mockClear();
    vi.mocked(fetchWorkspaceAccountIdentity).mockRejectedValueOnce(new Error("dead grant"));
    expect(await connect()).toBe("connected");
    expect(logger.warn).toHaveBeenCalledWith(
      "busy-source connect: identity probe failed",
      expect.objectContaining({ error: "dead grant" })
    );

    vi.mocked(insertDirectWorkspaceConnection).mockClear();
    vi.mocked(fetchWorkspaceAccountIdentity).mockRejectedValueOnce("dead grant");
    expect(await connect()).toBe("connected");
    expect(logger.warn).toHaveBeenCalledWith(
      "busy-source connect: identity probe failed",
      expect.objectContaining({ error: "dead grant" })
    );
    expect(flipWorkspaceConnectionToDirect).not.toHaveBeenCalled();
  });

  it("inserts when two unlabeled booking rows make a probe ambiguous", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      row({ id: "g1", metadata: {} }),
      row({ id: "g2", metadata: {}, created_at: "2026-07-02T00:00:00.000Z" })
    ]);
    expect(await connect()).toBe("connected");
    expect(fetchWorkspaceAccountIdentity).not.toHaveBeenCalled();
    expect(insertDirectWorkspaceConnection).toHaveBeenCalled();
  });

  it("reconnects an existing busy-source row in place and keeps its metadata", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      row(),
      row({
        id: "busy-row",
        provider_config_key: "google-busy",
        metadata: {
          provider_account_email: "personal@example.com",
          note: "keep"
        }
      })
    ]);
    const code = await connect();
    expect(code).toBe("connected");
    expect(insertDirectWorkspaceConnection).not.toHaveBeenCalled();
    expect(revokeGoogleToken).not.toHaveBeenCalled();
    const flipped = vi.mocked(flipWorkspaceConnectionToDirect).mock.calls[0][0];
    expect(flipped.id).toBe("busy-row");
    expect(flipped.connectionId.startsWith("direct:")).toBe(true);
    expect(flipped.tokens).toBe(TOKENS);
    expect(flipped.metadata).toEqual({
      note: "keep",
      connection_role: "busy_source",
      connected_via: "google_busy_oauth",
      provider_account_email: "personal@example.com",
      provider_account_display_name: "Personal",
      provider_account_id: "sub-personal"
    });
  });

  it("adopts an unlabeled busy-source row when the probe's account id matches", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      row({
        id: "busy-unlabeled",
        provider_config_key: "google-busy",
        metadata: {}
      })
    ]);
    vi.mocked(fetchWorkspaceAccountIdentity).mockResolvedValue({
      email: "renamed@example.com",
      accountId: "sub-personal",
      displayName: null
    });
    expect(await connect({ displayName: null, accountId: "sub-personal" })).toBe("connected");
    expect(flipWorkspaceConnectionToDirect).toHaveBeenCalledWith(
      expect.objectContaining({ id: "busy-unlabeled" })
    );
    expect(insertDirectWorkspaceConnection).not.toHaveBeenCalled();
  });

  it("inserts a second busy-source row when the probe names a different account", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      row(),
      row({
        id: "busy-unlabeled",
        provider_config_key: "google-busy",
        metadata: {}
      })
    ]);
    vi.mocked(fetchWorkspaceAccountIdentity).mockResolvedValue({
      email: "other@example.com",
      accountId: "sub-other",
      displayName: null
    });
    expect(await connect()).toBe("connected");
    expect(insertDirectWorkspaceConnection).toHaveBeenCalled();
    expect(flipWorkspaceConnectionToDirect).not.toHaveBeenCalled();
  });

  it("refuses an eleventh busy-source account before insert", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue(
      Array.from({ length: BUSY_GOOGLE_ACCOUNT_MAX }, (_, index) => busyRow(index))
    );
    const code = await connect({ email: "eleventh@example.com", accountId: "sub-11" });
    expect(code).toBe("limit");
    expect(revokeGoogleToken).toHaveBeenCalledWith("rt-new");
    expect(insertDirectWorkspaceConnection).not.toHaveBeenCalled();
  });

  it("consolidates onto an older busy-source row when two callbacks race", async () => {
    vi.mocked(insertDirectWorkspaceConnection).mockResolvedValue({ id: "new-row" } as never);
    vi.mocked(listWorkspaceOAuthConnections)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        row({
          id: "older-busy",
          provider_config_key: "google-busy",
          metadata: { provider_account_email: "personal@example.com", note: "keep" },
          created_at: "2026-06-01T00:00:00.000Z"
        }),
        row({
          id: "new-row",
          provider_config_key: "google-busy",
          metadata: { provider_account_email: "personal@example.com" },
          created_at: "2026-08-01T00:00:00.000Z"
        })
      ]);
    const code = await connect();
    expect(code).toBe("connected");
    expect(deleteWorkspaceOAuthConnection).toHaveBeenCalledWith(BIZ, "new-row");
    expect(flipWorkspaceConnectionToDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "older-busy",
        metadata: expect.objectContaining({ note: "keep", connection_role: "busy_source" })
      })
    );
    expect(revokeGoogleToken).not.toHaveBeenCalled();
  });

  it("drops the loser of a cap race and revokes that new grant", async () => {
    const older = Array.from({ length: 9 }, (_, index) => busyRow(index));
    const tied = busyRow(20, "2026-09-01T00:00:00.000Z");
    tied.id = "bbbbbbbb-bbbb-4bbb-8bbb-000000000001";
    tied.metadata = { provider_account_email: "tied@example.com" };
    const ours = busyRow(21, "2026-09-01T00:00:00.000Z");
    ours.id = "bbbbbbbb-bbbb-4bbb-8bbb-000000000002";
    ours.metadata = { provider_account_email: "personal@example.com" };
    vi.mocked(insertDirectWorkspaceConnection).mockResolvedValue({ id: ours.id } as never);
    vi.mocked(listWorkspaceOAuthConnections)
      .mockResolvedValueOnce(older)
      .mockResolvedValueOnce([...older, tied, ours]);
    const code = await connect();
    expect(code).toBe("limit");
    expect(deleteWorkspaceOAuthConnection).toHaveBeenCalledWith(BIZ, ours.id);
    expect(revokeGoogleToken).toHaveBeenCalledWith("rt-new");
    expect(flipWorkspaceConnectionToDirect).not.toHaveBeenCalled();
  });
});

describe("listGoogleBusySources", () => {
  it("returns only busy-source rows, with a usable email or null", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      row(),
      row({
        id: "padded",
        provider_config_key: " Google-Busy ",
        connection_id: "direct:padded",
        metadata: { provider_account_email: "  personal@example.com  " },
        needs_reauth: true,
        is_active: false
      }),
      row({
        id: "blank",
        provider_config_key: "google-busy",
        connection_id: "direct:blank",
        metadata: { provider_account_email: "   " }
      }),
      row({
        id: "number",
        provider_config_key: "google-busy",
        connection_id: "direct:number",
        metadata: { provider_account_email: 12 as never }
      })
    ]);
    const listed = await listGoogleBusySources(BIZ);
    expect(listed.map((account) => account.id)).toEqual(["padded", "blank", "number"]);
    expect(listed[0]).toMatchObject({
      email: "personal@example.com",
      needsReauth: true,
      isActive: false,
      connectionId: "direct:padded"
    });
    expect(listed[1].email).toBeNull();
    expect(listed[1].needsReauth).toBe(false);
    expect(listed[1].isActive).toBe(true);
    expect(listed[2].email).toBeNull();
  });
});

describe("probeGoogleBusySource", () => {
  const source = {
    id: "busy-row",
    connectionId: "direct:busy",
    providerConfigKey: "google-busy",
    needsReauth: false,
    isActive: true
  };

  it("does not call Google when the row already needs a reconnect", async () => {
    expect(await probeGoogleBusySource(BIZ, { ...source, isActive: false })).toBe("needs_reauth");
    expect(
      await probeGoogleBusySource(BIZ, { ...source, isActive: true, needsReauth: true })
    ).toBe("needs_reauth");
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("reads primary and reports ok when Google returns it", async () => {
    const status = await probeGoogleBusySource(BIZ, source);
    expect(status).toBe("ok");
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    expect(call[1]).toEqual({
      connectionId: "direct:busy",
      providerConfigKey: "google-busy"
    });
    expect(call[2]).toMatchObject({
      endpoint: "/calendar/v3/freeBusy",
      method: "POST",
      data: { items: [{ id: "primary" }] }
    });
  });

  it("reports unreadable when the grant, the body, or the primary calendar fails", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce(null);
    expect(await probeGoogleBusySource(BIZ, source)).toBe("unreadable");

    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: null } as never);
    expect(await probeGoogleBusySource(BIZ, source)).toBe("unreadable");

    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({ data: {} } as never);
    expect(await probeGoogleBusySource(BIZ, source)).toBe("unreadable");

    vi.mocked(workspaceProxyForBusiness).mockResolvedValueOnce({
      data: { calendars: { primary: { errors: [{ reason: "notFound" }], busy: [] } } }
    } as never);
    expect(await probeGoogleBusySource(BIZ, source)).toBe("unreadable");

    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce(new Error("google down"));
    expect(await probeGoogleBusySource(BIZ, source)).toBe("unreadable");
    expect(logger.warn).toHaveBeenCalledWith(
      "busy-source probe failed",
      expect.objectContaining({ error: "google down" })
    );

    vi.mocked(workspaceProxyForBusiness).mockRejectedValueOnce("google down");
    expect(await probeGoogleBusySource(BIZ, source)).toBe("unreadable");
    expect(logger.warn).toHaveBeenCalledWith(
      "busy-source probe failed",
      expect.objectContaining({ error: "google down" })
    );
  });
});

describe("disconnectGoogleBusySource", () => {
  it("refuses a missing row and a booking-connection row", async () => {
    expect(await disconnectGoogleBusySource(BIZ, "missing")).toEqual({
      ok: false,
      detail: "not_found"
    });
    expect(flowsReferencingWorkspaceConnection).not.toHaveBeenCalled();

    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(row());
    expect(await disconnectGoogleBusySource(BIZ, row().id)).toEqual({
      ok: false,
      detail: "not_busy_source"
    });
    expect(deleteWorkspaceOAuthConnection).not.toHaveBeenCalled();
    expect(flowsReferencingWorkspaceConnection).not.toHaveBeenCalled();
  });

  it("refuses a row an automation still sends from", async () => {
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(
      row({ id: "busy-row", provider_config_key: "google-busy" })
    );
    vi.mocked(flowsReferencingWorkspaceConnection).mockResolvedValue([
      { id: "flow-1", name: "Follow up", enabled: true }
    ]);
    const result = await disconnectGoogleBusySource(BIZ, "busy-row");
    expect(result).toEqual({
      ok: false,
      detail: "in_use",
      flows: [{ id: "flow-1", name: "Follow up", enabled: true }]
    });
    expect(deleteWorkspaceOAuthConnection).not.toHaveBeenCalled();
  });

  it("deletes a direct row and revokes its refresh token", async () => {
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(
      row({ id: "busy-row", provider_config_key: " Google-Busy ", transport: "direct" })
    );
    vi.mocked(getWorkspaceConnectionSecrets).mockResolvedValue({
      refreshToken: "rt-busy"
    } as never);
    const result = await disconnectGoogleBusySource(BIZ, "busy-row");
    expect(result).toEqual({ ok: true });
    expect(getWorkspaceConnectionSecrets).toHaveBeenCalledWith("busy-row");
    expect(deleteWorkspaceOAuthConnection).toHaveBeenCalledWith(BIZ, "busy-row");
    expect(revokeGoogleToken).toHaveBeenCalledWith("rt-busy");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("still deletes when revoke fails, and skips revoke when there is no token", async () => {
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(
      row({ id: "busy-row", provider_config_key: "google-busy", transport: "direct" })
    );
    vi.mocked(getWorkspaceConnectionSecrets).mockResolvedValue({
      refreshToken: "rt-busy"
    } as never);
    vi.mocked(revokeGoogleToken).mockResolvedValue(false);
    expect(await disconnectGoogleBusySource(BIZ, "busy-row")).toEqual({ ok: true });
    expect(logger.warn).toHaveBeenCalledWith(
      "busy-source revoke failed",
      expect.objectContaining({ connectionRowId: "busy-row" })
    );

    vi.mocked(revokeGoogleToken).mockClear();
    vi.mocked(getWorkspaceConnectionSecrets).mockResolvedValue(null);
    expect(await disconnectGoogleBusySource(BIZ, "busy-row")).toEqual({ ok: true });
    expect(revokeGoogleToken).not.toHaveBeenCalled();
  });

  it("does not read direct secrets for a nango row, and does not revoke when delete loses", async () => {
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(
      row({ id: "busy-row", provider_config_key: "google-busy", transport: "nango" })
    );
    expect(await disconnectGoogleBusySource(BIZ, "busy-row")).toEqual({ ok: true });
    expect(getWorkspaceConnectionSecrets).not.toHaveBeenCalled();
    expect(revokeGoogleToken).not.toHaveBeenCalled();

    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(
      row({ id: "busy-row", provider_config_key: "google-busy", transport: "direct" })
    );
    vi.mocked(getWorkspaceConnectionSecrets).mockResolvedValue({
      refreshToken: "rt-busy"
    } as never);
    vi.mocked(deleteWorkspaceOAuthConnection).mockResolvedValue(null);
    expect(await disconnectGoogleBusySource(BIZ, "busy-row")).toEqual({
      ok: false,
      detail: "not_found"
    });
    expect(revokeGoogleToken).not.toHaveBeenCalled();
  });
});
