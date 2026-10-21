/**
 * Tests for the dedicated shared "NewCoworker" calendar module
 * (src/lib/calendar-tools/shared-calendar.ts): lazy creation via the Nango
 * proxy, metadata persistence on the connection row, employee ACL grants,
 * and the best-effort time-off mirror events.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  listWorkspaceOAuthConnections: vi.fn(),
  upsertWorkspaceOAuthConnection: vi.fn()
}));
vi.mock("@/lib/voice-tools/connections", () => ({
  resolveSharedCalendarHost: vi.fn(),
  providerFromKey: (key: string) =>
    key.startsWith("google") || key === "gmail" ? "google" : "microsoft"
}));
vi.mock("@/lib/db/employees", () => ({ listTeamMembers: vi.fn() }));

import {
  bookingNeedsSharedCalendarMirror,
  mirrorBookingToSharedCalendar,
  moveSharedCalendarMirror,
  removeSharedCalendarMirror,
  ensureSharedCalendar,
  getSharedCalendar,
  mirrorTimeOffEvent,
  nextDayIsoDate,
  removeTimeOffEvent,
  shareSharedCalendarWithEmployees,
  sharedCalendarStatus,
  SHARED_CALENDAR_NAME
} from "@/lib/calendar-tools/shared-calendar";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import {
  listWorkspaceOAuthConnections,
  upsertWorkspaceOAuthConnection
} from "@/lib/db/workspace-oauth-connections";
import { resolveSharedCalendarHost } from "@/lib/voice-tools/connections";
import { listTeamMembers } from "@/lib/db/employees";

const BIZ = "11111111-1111-4111-8111-111111111111";

const GOOGLE_CONN = {
  provider: "google",
  connectionId: "conn-1",
  providerConfigKey: "google-calendar"
} as never;
const MS_CONN = {
  provider: "microsoft",
  connectionId: "conn-2",
  providerConfigKey: "outlook-calendar"
} as never;
function connRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "row-1",
    business_id: BIZ,
    provider_config_key: "google-calendar",
    connection_id: "conn-1",
    metadata: {},
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides
  } as never;
}

function member(overrides: Record<string, unknown> = {}) {
  return {
    id: "m-1",
    business_id: BIZ,
    name: "Sam",
    phone_e164: "+15550000001",
    email: "sam@example.com",
    active: true,
    last_offered_at: null,
    weekly_schedule: null,
    preferred_windows: null,
    created_at: "2026-01-01T00:00:00Z",
    ...overrides
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveSharedCalendarHost).mockResolvedValue(GOOGLE_CONN);
  vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([connRow()]);
  vi.mocked(upsertWorkspaceOAuthConnection).mockResolvedValue(connRow());
  vi.mocked(listTeamMembers).mockResolvedValue([]);
});

describe("nextDayIsoDate", () => {
  it("advances one day, including across month and year boundaries", () => {
    expect(nextDayIsoDate("2026-06-12")).toBe("2026-06-13");
    expect(nextDayIsoDate("2026-06-30")).toBe("2026-07-01");
    expect(nextDayIsoDate("2026-12-31")).toBe("2027-01-01");
    expect(nextDayIsoDate("2028-02-28")).toBe("2028-02-29"); // leap year
  });
});

describe("getSharedCalendar", () => {
  it("returns null when no calendar connection exists", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(null as never);
    expect(await getSharedCalendar(BIZ)).toBeNull();
  });

  it("returns null for a Calendly connection (no shared-calendar concept)", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(null as never);
    expect(await getSharedCalendar(BIZ)).toBeNull();
    expect(listWorkspaceOAuthConnections).not.toHaveBeenCalled();
  });

  it("returns null when the connection row has no shared calendar yet", async () => {
    expect(await getSharedCalendar(BIZ)).toBeNull();
  });

  it("returns null when no row matches the resolved connection", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ connection_id: "other-conn" })
    ]);
    expect(await getSharedCalendar(BIZ)).toBeNull();
  });

  it("returns the stored calendar id with its connection", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-9" } })
    ]);
    expect(await getSharedCalendar(BIZ)).toEqual({ calendarId: "cal-9", conn: GOOGLE_CONN });
  });

  it("ignores a non-string or empty shared_calendar_id", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "" } })
    ]);
    expect(await getSharedCalendar(BIZ)).toBeNull();
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: 42 } })
    ]);
    expect(await getSharedCalendar(BIZ)).toBeNull();
  });

  it("tolerates a row with null metadata", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([connRow({ metadata: null })]);
    expect(await getSharedCalendar(BIZ)).toBeNull();
  });

  it("swallows lookup errors (Error and non-Error)", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockRejectedValue(new Error("db down"));
    expect(await getSharedCalendar(BIZ)).toBeNull();
    vi.mocked(listWorkspaceOAuthConnections).mockRejectedValue("string failure");
    expect(await getSharedCalendar(BIZ)).toBeNull();
  });
});

describe("ensureSharedCalendar", () => {
  it("returns null when no calendar connection exists", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(null as never);
    expect(await ensureSharedCalendar(BIZ)).toBeNull();
    expect(vi.mocked(workspaceProxyForBusiness)).not.toHaveBeenCalled();
  });

  it("returns null for a Calendly connection without creating anything", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(null as never);
    expect(await ensureSharedCalendar(BIZ)).toBeNull();
    expect(vi.mocked(workspaceProxyForBusiness)).not.toHaveBeenCalled();
  });

  it("returns the existing calendar without creating a new one", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-9" } })
    ]);
    expect(await ensureSharedCalendar(BIZ)).toEqual({ calendarId: "cal-9", conn: GOOGLE_CONN });
    expect(vi.mocked(workspaceProxyForBusiness)).not.toHaveBeenCalled();
  });

  it("creates a Google calendar and persists its id, preserving other metadata", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { other_key: "keep" } })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "new-cal" } } as never);
    expect(await ensureSharedCalendar(BIZ)).toEqual({ calendarId: "new-cal", conn: GOOGLE_CONN });
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-1", providerConfigKey: "google-calendar" },
      expect.objectContaining({
        endpoint: "/calendar/v3/calendars",
        method: "POST",
        data: { summary: "NewCoworker" }
      })
    );
    expect(vi.mocked(upsertWorkspaceOAuthConnection)).toHaveBeenCalledWith({
      businessId: BIZ,
      providerConfigKey: "google-calendar",
      connectionId: "conn-1",
      metadata: { other_key: "keep", shared_calendar_id: "new-cal" }
    });
  });

  it("creates a Microsoft calendar via the Graph endpoint", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(MS_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ provider_config_key: "outlook-calendar", connection_id: "conn-2" })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "ms-cal" } } as never);
    expect(await ensureSharedCalendar(BIZ)).toEqual({ calendarId: "ms-cal", conn: MS_CONN });
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-2", providerConfigKey: "outlook-calendar" },
      expect.objectContaining({
        endpoint: "/v1.0/me/calendars",
        method: "POST",
        data: { name: "NewCoworker" }
      })
    );
  });

  it("returns null when creation yields no id (Google and Microsoft)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    expect(await ensureSharedCalendar(BIZ)).toBeNull();

    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never);
    expect(await ensureSharedCalendar(BIZ)).toBeNull();

    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(MS_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ provider_config_key: "outlook-calendar", connection_id: "conn-2" })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never);
    expect(await ensureSharedCalendar(BIZ)).toBeNull();
    expect(vi.mocked(upsertWorkspaceOAuthConnection)).not.toHaveBeenCalled();
  });

  it("returns null when the create call throws (Error and non-Error)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(new Error("nango 502"));
    expect(await ensureSharedCalendar(BIZ)).toBeNull();
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue("string failure");
    expect(await ensureSharedCalendar(BIZ)).toBeNull();
  });

  it("race loser: prefers the id a concurrent caller stored and deletes its own duplicate", async () => {
    // First meta read: no calendar yet; recheck after create: another caller
    // already persisted "cal-winner".
    vi.mocked(listWorkspaceOAuthConnections)
      .mockResolvedValueOnce([connRow()])
      .mockResolvedValueOnce([connRow({ metadata: { shared_calendar_id: "cal-winner" } })]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "cal-dup" } } as never);

    expect(await ensureSharedCalendar(BIZ)).toEqual({ calendarId: "cal-winner", conn: GOOGLE_CONN });
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-1", providerConfigKey: "google-calendar" },
      { endpoint: "/calendar/v3/calendars/cal-dup", method: "DELETE" }
    );
    expect(vi.mocked(upsertWorkspaceOAuthConnection)).not.toHaveBeenCalled();
  });

  it("race loser: deletes the Microsoft duplicate via the Graph endpoint", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(MS_CONN);
    vi.mocked(listWorkspaceOAuthConnections)
      .mockResolvedValueOnce([
        connRow({ provider_config_key: "outlook-calendar", connection_id: "conn-2" })
      ])
      .mockResolvedValueOnce([
        connRow({
          provider_config_key: "outlook-calendar",
          connection_id: "conn-2",
          metadata: { shared_calendar_id: "ms-winner" }
        })
      ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "ms-dup" } } as never);

    expect(await ensureSharedCalendar(BIZ)).toEqual({ calendarId: "ms-winner", conn: MS_CONN });
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-2", providerConfigKey: "outlook-calendar" },
      { endpoint: "/v1.0/me/calendars/ms-dup", method: "DELETE" }
    );
  });

  it("race loser: still returns the winner when the duplicate cleanup delete fails", async () => {
    vi.mocked(listWorkspaceOAuthConnections)
      .mockResolvedValueOnce([connRow()])
      .mockResolvedValueOnce([connRow({ metadata: { shared_calendar_id: "cal-winner" } })]);
    vi.mocked(workspaceProxyForBusiness)
      .mockResolvedValueOnce({ data: { id: "cal-dup" } } as never)
      .mockRejectedValueOnce(new Error("delete 403"));

    expect(await ensureSharedCalendar(BIZ)).toEqual({ calendarId: "cal-winner", conn: GOOGLE_CONN });
  });

  it("race loser: tolerates a non-Error cleanup rejection", async () => {
    vi.mocked(listWorkspaceOAuthConnections)
      .mockResolvedValueOnce([connRow()])
      .mockResolvedValueOnce([connRow({ metadata: { shared_calendar_id: "cal-winner" } })]);
    vi.mocked(workspaceProxyForBusiness)
      .mockResolvedValueOnce({ data: { id: "cal-dup" } } as never)
      .mockRejectedValueOnce("string failure");

    expect(await ensureSharedCalendar(BIZ)).toEqual({ calendarId: "cal-winner", conn: GOOGLE_CONN });
  });

  it("reuses a shared calendar stored on a different account", async () => {
    const team = connRow({
      id: "row-team",
      connection_id: "conn-team",
      provider_config_key: "google",
      metadata: { shared_calendar_id: "8362f0db@group.calendar.google.com" }
    });
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([connRow(), team]);
    const expected = {
      calendarId: "8362f0db@group.calendar.google.com",
      conn: {
        provider: "google",
        connectionId: "conn-team",
        providerConfigKey: "google"
      }
    };
    expect(await getSharedCalendar(BIZ)).toEqual(expected);
    expect(await ensureSharedCalendar(BIZ)).toEqual(expected);
    expect(vi.mocked(workspaceProxyForBusiness)).not.toHaveBeenCalled();
  });

  it("reads the calendar new bookings are written to when both providers store one", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow(),
      connRow({
        id: "row-ms",
        connection_id: "conn-ms",
        provider_config_key: "outlook-calendar",
        metadata: { shared_calendar_id: "outlook-cal" }
      }),
      connRow({
        id: "row-team",
        connection_id: "conn-team",
        provider_config_key: "google",
        metadata: { shared_calendar_id: "team-cal" }
      })
    ]);
    const expected = {
      calendarId: "team-cal",
      conn: { provider: "google", connectionId: "conn-team", providerConfigKey: "google" }
    };
    expect(await getSharedCalendar(BIZ)).toEqual(expected);
    expect(await ensureSharedCalendar(BIZ)).toEqual(expected);
    expect(await sharedCalendarStatus(BIZ)).toEqual({ calendarId: "team-cal", sharedWith: [] });
    expect(vi.mocked(workspaceProxyForBusiness)).not.toHaveBeenCalled();
  });

  it("does not create a second calendar when a stored id cannot be written", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow(),
      connRow({
        id: "row-ms",
        connection_id: "conn-ms",
        provider_config_key: "outlook-calendar",
        metadata: { shared_calendar_id: "outlook-cal" }
      }),
      connRow({
        id: "row-stale",
        connection_id: "conn-stale",
        provider_config_key: "google",
        needs_reauth: true,
        metadata: { shared_calendar_id: "stale-cal" }
      })
    ]);
    expect(await getSharedCalendar(BIZ)).toEqual({
      calendarId: "outlook-cal",
      conn: {
        provider: "microsoft",
        connectionId: "conn-ms",
        providerConfigKey: "outlook-calendar"
      }
    });
    expect(await sharedCalendarStatus(BIZ)).toEqual({
      calendarId: "outlook-cal",
      sharedWith: []
    });
    expect(await ensureSharedCalendar(BIZ)).toBeNull();
    expect(vi.mocked(workspaceProxyForBusiness)).not.toHaveBeenCalled();

    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow(),
      connRow({
        id: "row-stale",
        connection_id: "conn-stale",
        provider_config_key: "google",
        needs_reauth: true,
        metadata: { shared_calendar_id: "stale-cal" }
      })
    ]);
    expect(await getSharedCalendar(BIZ)).toEqual({
      calendarId: "stale-cal",
      conn: { provider: "google", connectionId: "conn-stale", providerConfigKey: "google" }
    });
    expect(await ensureSharedCalendar(BIZ)).toBeNull();
  });

  it("deletes a calendar it just created when the only stored id cannot be written", async () => {
    vi.mocked(listWorkspaceOAuthConnections)
      .mockResolvedValueOnce([connRow()])
      .mockResolvedValueOnce([
        connRow(),
        connRow({
          connection_id: "conn-stale",
          provider_config_key: "google",
          needs_reauth: true,
          metadata: { shared_calendar_id: "stale-cal" }
        })
      ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "cal-dup" } } as never);
    expect(await ensureSharedCalendar(BIZ)).toBeNull();
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-1", providerConfigKey: "google-calendar" },
      { endpoint: "/calendar/v3/calendars/cal-dup", method: "DELETE" }
    );
    expect(vi.mocked(upsertWorkspaceOAuthConnection)).not.toHaveBeenCalled();
  });

  it("does not reuse a dead broker row's calendar id", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow(),
      connRow({
        id: "row-dead",
        connection_id: "conn-dead",
        provider_config_key: "google",
        transport: "nango",
        metadata: { shared_calendar_id: "dead-cal" }
      })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "fresh-cal" } } as never);
    expect(await ensureSharedCalendar(BIZ)).toEqual({ calendarId: "fresh-cal", conn: GOOGLE_CONN });
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-1", providerConfigKey: "google-calendar" },
      expect.objectContaining({ method: "POST", data: { summary: SHARED_CALENDAR_NAME } })
    );
  });

  it("race loser: prefers a calendar another account stored and deletes its own duplicate", async () => {
    vi.mocked(listWorkspaceOAuthConnections)
      .mockResolvedValueOnce([connRow(), connRow({ connection_id: "conn-team", provider_config_key: "google" })])
      .mockResolvedValueOnce([
        connRow(),
        connRow({
          connection_id: "conn-team",
          provider_config_key: "google",
          metadata: { shared_calendar_id: "cal-winner" }
        })
      ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "cal-dup" } } as never);
    expect(await ensureSharedCalendar(BIZ)).toEqual({
      calendarId: "cal-winner",
      conn: { provider: "google", connectionId: "conn-team", providerConfigKey: "google" }
    });
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-1", providerConfigKey: "google-calendar" },
      { endpoint: "/calendar/v3/calendars/cal-dup", method: "DELETE" }
    );
    expect(vi.mocked(upsertWorkspaceOAuthConnection)).not.toHaveBeenCalled();
  });

  it("writes normally when the recheck shows our own id (idempotent double-write)", async () => {
    vi.mocked(listWorkspaceOAuthConnections)
      .mockResolvedValueOnce([connRow()])
      .mockResolvedValueOnce([connRow({ metadata: { shared_calendar_id: "new-cal" } })]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "new-cal" } } as never);

    expect(await ensureSharedCalendar(BIZ)).toEqual({ calendarId: "new-cal", conn: GOOGLE_CONN });
    expect(vi.mocked(upsertWorkspaceOAuthConnection)).toHaveBeenCalled();
  });
});

describe("sharedCalendarStatus", () => {
  it("reports not-connected as null with an empty share list", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(null as never);
    expect(await sharedCalendarStatus(BIZ)).toEqual({ calendarId: null, sharedWith: [] });
  });

  it("reports a Calendly connection as having no shared calendar", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(null as never);
    expect(await sharedCalendarStatus(BIZ)).toEqual({ calendarId: null, sharedWith: [] });
  });

  it("reports the stored calendar id and ACL, dropping non-string entries", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({
        metadata: { shared_calendar_id: "cal-9", shared_calendar_acl: ["a@x.com", 42, "b@x.com"] }
      })
    ]);
    expect(await sharedCalendarStatus(BIZ)).toEqual({
      calendarId: "cal-9",
      sharedWith: ["a@x.com", "b@x.com"]
    });
  });

  it("treats a non-array ACL as empty", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-9", shared_calendar_acl: "nope" } })
    ]);
    expect(await sharedCalendarStatus(BIZ)).toEqual({ calendarId: "cal-9", sharedWith: [] });
  });

  it("reports no calendar when the host has not stored one", async () => {
    expect(await sharedCalendarStatus(BIZ)).toEqual({ calendarId: null, sharedWith: [] });
  });

  it("keeps the stored id when a later read has no metadata or no row", async () => {
    vi.mocked(listWorkspaceOAuthConnections)
      .mockResolvedValueOnce([
        connRow({ metadata: { shared_calendar_id: "cal-9", shared_calendar_acl: ["a@x.com"] } })
      ])
      .mockResolvedValueOnce([connRow({ metadata: null })]);
    expect(await sharedCalendarStatus(BIZ)).toEqual({ calendarId: "cal-9", sharedWith: [] });

    vi.mocked(listWorkspaceOAuthConnections)
      .mockResolvedValueOnce([connRow({ metadata: { shared_calendar_id: "cal-9" } })])
      .mockResolvedValueOnce([]);
    expect(await sharedCalendarStatus(BIZ)).toEqual({ calendarId: "cal-9", sharedWith: [] });
  });

  it("degrades to empty status on errors (Error and non-Error)", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockRejectedValue(new Error("db down"));
    expect(await sharedCalendarStatus(BIZ)).toEqual({ calendarId: null, sharedWith: [] });
    vi.mocked(listWorkspaceOAuthConnections).mockRejectedValue("string failure");
    expect(await sharedCalendarStatus(BIZ)).toEqual({ calendarId: null, sharedWith: [] });
  });
});

describe("shareSharedCalendarWithEmployees", () => {
  const withSharedCalendar = (acl: unknown[] = []) => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-9", shared_calendar_acl: acl } })
    ]);
  };

  it("fails with calendar_not_connected when the calendar can't be ensured", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(null as never);
    expect(await shareSharedCalendarWithEmployees(BIZ)).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
  });

  it("grants Google read access to new employee emails and persists the ACL", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({
        metadata: {
          shared_calendar_id: "cal-9",
          shared_calendar_acl: ["old@x.com"],
          provider_account_email: "owner@example.com"
        }
      })
    ]);
    vi.mocked(listTeamMembers).mockResolvedValue([
      member({ id: "m-1", email: "Sam@Example.com " }), // trims + lowercases
      member({ id: "m-2", email: "sam@example.com" }), // duplicate → one grant
      member({ id: "m-3", email: "OLD@x.com" }), // already granted → skipped
      member({ id: "m-4", email: null }), // no email → skipped
      member({ id: "m-5", email: "  " }) // blank → skipped
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    const result = await shareSharedCalendarWithEmployees(BIZ);
    expect(result).toEqual({
      ok: true,
      calendarId: "cal-9",
      sharedWith: ["old@x.com", "sam@example.com"],
      added: 1,
      failed: 0
    });
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-1", providerConfigKey: "google-calendar" },
      expect.objectContaining({
        endpoint: "/calendar/v3/calendars/cal-9/acl",
        data: { role: "reader", scope: { type: "user", value: "sam@example.com" } }
      })
    );
    expect(vi.mocked(upsertWorkspaceOAuthConnection)).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          shared_calendar_id: "cal-9",
          shared_calendar_acl: ["old@x.com", "sam@example.com"],
          provider_account_email: "owner@example.com"
        })
      })
    );
  });

  it("grants Microsoft read access via calendarPermissions", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(MS_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({
        provider_config_key: "outlook-calendar",
        connection_id: "conn-2",
        metadata: { shared_calendar_id: "ms-cal" }
      })
    ]);
    vi.mocked(listTeamMembers).mockResolvedValue([member({ email: "sam@example.com" })]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    const result = await shareSharedCalendarWithEmployees(BIZ);
    expect(result).toMatchObject({ ok: true, added: 1, failed: 0 });
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-2", providerConfigKey: "outlook-calendar" },
      expect.objectContaining({
        endpoint: "/v1.0/me/calendars/ms-cal/calendarPermissions",
        data: { emailAddress: { address: "sam@example.com" }, role: "read" }
      })
    );
  });

  it("counts per-email failures without aborting the rest (null, Error, non-Error)", async () => {
    withSharedCalendar();
    vi.mocked(listTeamMembers).mockResolvedValue([
      member({ id: "m-1", email: "a@x.com" }),
      member({ id: "m-2", email: "b@x.com" }),
      member({ id: "m-3", email: "c@x.com" }),
      member({ id: "m-4", email: "d@x.com" })
    ]);
    vi.mocked(workspaceProxyForBusiness)
      .mockResolvedValueOnce(null as never) // a: proxy returned null
      .mockRejectedValueOnce(new Error("403")) // b: Error
      .mockRejectedValueOnce("string failure" as never) // c: non-Error
      .mockResolvedValueOnce({ data: {} } as never); // d: success
    const result = await shareSharedCalendarWithEmployees(BIZ);
    expect(result).toEqual({
      ok: true,
      calendarId: "cal-9",
      sharedWith: ["d@x.com"],
      added: 1,
      failed: 3
    });
  });

  it("skips the metadata write when nothing new was granted", async () => {
    withSharedCalendar(["sam@example.com"]);
    vi.mocked(listTeamMembers).mockResolvedValue([member({ email: "sam@example.com" })]);
    const result = await shareSharedCalendarWithEmployees(BIZ);
    expect(result).toEqual({
      ok: true,
      calendarId: "cal-9",
      sharedWith: ["sam@example.com"],
      added: 0,
      failed: 0
    });
    expect(vi.mocked(upsertWorkspaceOAuthConnection)).not.toHaveBeenCalled();
    expect(vi.mocked(workspaceProxyForBusiness)).not.toHaveBeenCalled();
  });

  it("maps unexpected errors to share_failed (Error and non-Error)", async () => {
    withSharedCalendar();
    vi.mocked(listTeamMembers).mockRejectedValue(new Error("db down"));
    expect(await shareSharedCalendarWithEmployees(BIZ)).toEqual({
      ok: false,
      detail: "share_failed"
    });
    vi.mocked(listTeamMembers).mockRejectedValue("string failure");
    expect(await shareSharedCalendarWithEmployees(BIZ)).toEqual({
      ok: false,
      detail: "share_failed"
    });
  });
});

describe("mirrorTimeOffEvent", () => {
  const withSharedCalendar = () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-9" } })
    ]);
  };

  it("skips when there is no shared calendar yet (never creates one)", async () => {
    expect(await mirrorTimeOffEvent(BIZ, "Sam", "2026-06-12", "2026-06-12")).toBeNull();
    expect(vi.mocked(workspaceProxyForBusiness)).not.toHaveBeenCalled();
  });

  it("creates an all-day Google event, exclusive end date, marked BUSY", async () => {
    withSharedCalendar();
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "ev-1" } } as never);
    const id = await mirrorTimeOffEvent(BIZ, "Sam", "2026-06-12", "2026-06-13");
    expect(id).toBe("ev-1");
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-1", providerConfigKey: "google-calendar" },
      expect.objectContaining({
        endpoint: "/calendar/v3/calendars/cal-9/events",
        data: expect.objectContaining({
          summary: "Sam: out of office",
          start: { date: "2026-06-12" },
          end: { date: "2026-06-14" },
          // Opaque is what makes time off BLOCK availability (freeBusy only
          // reports opaque spans). It shipped transparent until Aug 19 2026,
          // which is why the founder's marked-off days kept being offered.
          transparency: "opaque"
        })
      })
    );
  });

  it("returns null when the Google response carries no id or is null", async () => {
    withSharedCalendar();
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    expect(await mirrorTimeOffEvent(BIZ, "Sam", "2026-06-12", "2026-06-12")).toBeNull();
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never);
    expect(await mirrorTimeOffEvent(BIZ, "Sam", "2026-06-12", "2026-06-12")).toBeNull();
  });

  it("creates an all-day Microsoft event shown as OOF", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(MS_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({
        provider_config_key: "outlook-calendar",
        connection_id: "conn-2",
        metadata: { shared_calendar_id: "ms-cal" }
      })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "ms-ev" } } as never);
    const id = await mirrorTimeOffEvent(BIZ, "Sam", "2026-06-12", "2026-06-12");
    expect(id).toBe("ms-ev");
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-2", providerConfigKey: "outlook-calendar" },
      expect.objectContaining({
        endpoint: "/v1.0/me/calendars/ms-cal/events",
        data: expect.objectContaining({
          subject: "Sam: out of office",
          isAllDay: true,
          // oof, not free: getSchedule and the calendarView fallback both
          // treat it as blocking, which is the whole point of time off.
          showAs: "oof",
          start: { dateTime: "2026-06-12T00:00:00", timeZone: "UTC" },
          end: { dateTime: "2026-06-13T00:00:00", timeZone: "UTC" }
        })
      })
    );
  });

  it("returns null when the Microsoft proxy responds null", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(MS_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({
        provider_config_key: "outlook-calendar",
        connection_id: "conn-2",
        metadata: { shared_calendar_id: "ms-cal" }
      })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never);
    expect(await mirrorTimeOffEvent(BIZ, "Sam", "2026-06-12", "2026-06-12")).toBeNull();
  });

  it("swallows push failures (Error and non-Error)", async () => {
    withSharedCalendar();
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(new Error("nango 502"));
    expect(await mirrorTimeOffEvent(BIZ, "Sam", "2026-06-12", "2026-06-12")).toBeNull();
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue("string failure");
    expect(await mirrorTimeOffEvent(BIZ, "Sam", "2026-06-12", "2026-06-12")).toBeNull();
  });
});

describe("removeTimeOffEvent", () => {
  it("does nothing when there is no shared calendar", async () => {
    await removeTimeOffEvent(BIZ, "ev-1");
    expect(vi.mocked(workspaceProxyForBusiness)).not.toHaveBeenCalled();
  });

  it("deletes the Google mirror event", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-9" } })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: "" } as never);
    await removeTimeOffEvent(BIZ, "ev-1");
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-1", providerConfigKey: "google-calendar" },
      { endpoint: "/calendar/v3/calendars/cal-9/events/ev-1", method: "DELETE" }
    );
  });

  it("deletes the Microsoft mirror event", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(MS_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({
        provider_config_key: "outlook-calendar",
        connection_id: "conn-2",
        metadata: { shared_calendar_id: "ms-cal" }
      })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: "" } as never);
    await removeTimeOffEvent(BIZ, "ms-ev");
    expect(vi.mocked(workspaceProxyForBusiness)).toHaveBeenCalledWith(
      BIZ,
      { connectionId: "conn-2", providerConfigKey: "outlook-calendar" },
      { endpoint: "/v1.0/me/calendars/ms-cal/events/ms-ev", method: "DELETE" }
    );
  });

  it("swallows delete failures (Error and non-Error)", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-9" } })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(new Error("nango 502"));
    await expect(removeTimeOffEvent(BIZ, "ev-1")).resolves.toBeUndefined();
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue("string failure");
    await expect(removeTimeOffEvent(BIZ, "ev-1")).resolves.toBeUndefined();
  });
});

describe("booking mirror", () => {
  const BOOKING = {
    summary: "Consult",
    startIso: "2026-08-05T17:00:00.000Z",
    endIso: "2026-08-05T17:30:00.000Z",
    attendeeName: "Sam Rivera",
    attendeePhone: "+15551234567",
    attendeeEmail: "sam@example.org",
    notes: "prefers mornings"
  };

  it("mirrors ONLY for providers that are not the calendar host", () => {
    // Google and Microsoft are absent on purpose: when they host the shared
    // calendar, bookOnProvider already wrote the event onto it, so mirroring
    // would give every one of those tenants duplicate events.
    for (const p of ["vagaro", "acuity", "cal", "setmore", "calendly", "caldav"]) {
      expect(bookingNeedsSharedCalendarMirror(p)).toBe(true);
    }
    for (const p of ["google", "microsoft", "", "platform"]) {
      expect(bookingNeedsSharedCalendarMirror(p)).toBe(false);
    }
  });

  it("writes nothing at all for a host-provider booking", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(GOOGLE_CONN);
    await expect(mirrorBookingToSharedCalendar(BIZ, "google", BOOKING)).resolves.toBeNull();
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("creates a Google mirror carrying the attendee details", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(GOOGLE_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-1" } })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "mirror-1" } } as never);
    await expect(mirrorBookingToSharedCalendar(BIZ, "vagaro", BOOKING)).resolves.toBe("mirror-1");
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls.at(-1)?.[2] as {
      endpoint: string;
      data: { description: string };
    };
    expect(call.endpoint).toContain("/calendar/v3/calendars/cal-1/events");
    expect(call.data.description).toContain("Phone: +15551234567");
    expect(call.data.description).toContain("Booked on vagaro");
  });

  it("creates a Microsoft mirror through the Graph shape", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(MS_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({
        provider_config_key: "outlook-calendar",
        connection_id: "conn-2",
        metadata: { shared_calendar_id: "cal-2" }
      })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "mirror-2" } } as never);
    await expect(mirrorBookingToSharedCalendar(BIZ, "acuity", BOOKING)).resolves.toBe("mirror-2");
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls.at(-1)?.[2] as {
      endpoint: string;
      data: { subject: string };
    };
    expect(call.endpoint).toContain("/v1.0/me/calendars/cal-2/events");
    expect(call.data.subject).toBe("Consult");
  });

  it("never creates the calendar as a side effect of a booking", async () => {
    // Same rule as the time-off mirror: a booking must not bring a calendar
    // into being.
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(GOOGLE_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([connRow({ metadata: {} })]);
    await expect(mirrorBookingToSharedCalendar(BIZ, "vagaro", BOOKING)).resolves.toBeNull();
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("returns null rather than failing the booking when the proxy errors", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(GOOGLE_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-1" } })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(new Error("nango down"));
    await expect(mirrorBookingToSharedCalendar(BIZ, "vagaro", BOOKING)).resolves.toBeNull();
  });

  it("mirrors a bare booking with no notes or attendee details", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(GOOGLE_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-1" } })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "m" } } as never);
    await mirrorBookingToSharedCalendar(BIZ, "caldav", {
      summary: "Visit",
      startIso: BOOKING.startIso,
      endIso: BOOKING.endIso
    });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls.at(-1)?.[2] as {
      data: { description: string };
    };
    // Only the provenance line survives when nothing else is known.
    expect(call.data.description).toBe("Booked on caldav");
  });

  it("returns null when a Microsoft create response carries no id", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(MS_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({
        provider_config_key: "outlook-calendar",
        connection_id: "conn-2",
        metadata: { shared_calendar_id: "cal-2" }
      })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never);
    await expect(mirrorBookingToSharedCalendar(BIZ, "acuity", BOOKING)).resolves.toBeNull();
  });

  it("returns null when the create response carries no id", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(GOOGLE_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-1" } })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never);
    await expect(mirrorBookingToSharedCalendar(BIZ, "vagaro", BOOKING)).resolves.toBeNull();
  });

  it("moves a mirror on both providers", async () => {
    for (const [conn, path] of [
      [GOOGLE_CONN, "/calendar/v3/calendars/cal-1/events/mirror-1"],
      [MS_CONN, "/v1.0/me/calendars/cal-1/events/mirror-1"]
    ] as const) {
      vi.clearAllMocks();
      vi.mocked(resolveSharedCalendarHost).mockResolvedValue(conn);
      vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
        connRow({
          provider_config_key: (conn as { providerConfigKey: string }).providerConfigKey,
          connection_id: (conn as { connectionId: string }).connectionId,
          metadata: { shared_calendar_id: "cal-1" }
        })
      ]);
      vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
      await moveSharedCalendarMirror(BIZ, "mirror-1", BOOKING.startIso, BOOKING.endIso);
      const call = vi.mocked(workspaceProxyForBusiness).mock.calls.at(-1)?.[2] as {
        endpoint: string;
        method: string;
      };
      expect(call.endpoint).toContain(path);
      expect(call.method).toBe("PATCH");
    }
  });

  it("swallows a failed move rather than failing the reschedule", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(GOOGLE_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-1" } })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(new Error("down"));
    await expect(
      moveSharedCalendarMirror(BIZ, "mirror-1", BOOKING.startIso, BOOKING.endIso)
    ).resolves.toBeUndefined();
  });

  it("survives a non-Error throw from the proxy", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(GOOGLE_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-1" } })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue("string throw");
    await expect(mirrorBookingToSharedCalendar(BIZ, "vagaro", BOOKING)).resolves.toBeNull();
    await expect(
      moveSharedCalendarMirror(BIZ, "m", BOOKING.startIso, BOOKING.endIso)
    ).resolves.toBeUndefined();
  });

  it("does nothing when there is no shared calendar to move a mirror on", async () => {
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(null as never);
    await moveSharedCalendarMirror(BIZ, "mirror-1", BOOKING.startIso, BOOKING.endIso);
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("removes a mirror when the appointment is canceled", async () => {
    // The half that makes mirroring safe: a mirror surviving its
    // cancellation shows the team an appointment that is not happening.
    vi.mocked(resolveSharedCalendarHost).mockResolvedValue(GOOGLE_CONN);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      connRow({ metadata: { shared_calendar_id: "cal-1" } })
    ]);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    await removeSharedCalendarMirror(BIZ, "mirror-1");
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls.at(-1)?.[2] as { method: string };
    expect(call.method).toBe("DELETE");
  });
});
