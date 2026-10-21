/**
 * Persistence and listing for the Bookings connected-account checks.
 *
 * The booking account is always read and is not stored. A stored ref to an
 * account the owner turned off is not "missing". A stored ref to an account
 * that is gone, or was never a calendar, is stale: availability stays
 * incomplete until the owner clears it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  listWorkspaceOAuthConnections: vi.fn()
}));
vi.mock("@/lib/db/caldav-connections", () => ({ getPublicCaldavConnection: vi.fn() }));
vi.mock("@/lib/voice-tools/connections", () => ({
  CALDAV_DIRECT_KEY: "caldav-direct",
  resolveCalendarConnection: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { listWorkspaceOAuthConnections } from "@/lib/db/workspace-oauth-connections";
import { getPublicCaldavConnection } from "@/lib/db/caldav-connections";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import {
  listBusySourceAccounts,
  listEventReadConnections,
  listSelectedBusyConnections,
  listCapableCalendarAccounts,
  listWriteExtraConnections,
  saveCalendarAccess
} from "@/lib/calendar-tools/busy-source-store";

const BIZ = "11111111-1111-4111-8111-111111111111";
const BOOK = "22222222-2222-4222-8222-222222222222";
const EXTRA = "33333333-3333-4333-8333-333333333333";
const CAL = "44444444-4444-4444-8444-444444444444";
const GMAIL = "55555555-5555-4555-8555-555555555555";
const INACTIVE = "66666666-6666-4666-8666-666666666666";
const OUTLOOK = "88888888-8888-4888-8888-888888888888";
const UNKNOWN = "99999999-9999-4999-8999-999999999999";

const GOOGLE_BOOKING = {
  provider: "google",
  connectionId: "nango-book",
  providerConfigKey: "google"
};

function ws(over: Record<string, unknown>) {
  return {
    business_id: BIZ,
    metadata: {},
    transport: "direct",
    is_active: true,
    needs_reauth: false,
    last_healthy_at: null,
    reauth_email_count: 0,
    reauth_email_last_sent_at: null,
    oauth_scope: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over
  };
}

function stubPage(result: { data: unknown; error: { message: string } | null }) {
  const chain = {
    select: vi.fn(),
    update: vi.fn(),
    eq: vi.fn(),
    maybeSingle: vi.fn(async () => result)
  };
  chain.select.mockReturnValue(chain);
  chain.update.mockReturnValue(chain);
  chain.eq.mockReturnValue(chain);
  const from = vi.fn(() => chain);
  vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from } as never);
  return { chain, from };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getPublicCaldavConnection).mockResolvedValue(null);
  vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([]);
  vi.mocked(resolveCalendarConnection).mockResolvedValue(GOOGLE_BOOKING as never);
});

describe("listBusySourceAccounts", () => {
  const bookRow = ws({
    id: BOOK,
    provider_config_key: "google",
    connection_id: "nango-book",
    metadata: { provider_account_email: "book@example.com" }
  });
  const extraRow = ws({
    id: EXTRA,
    provider_config_key: "google",
    connection_id: "nango-extra",
    metadata: { provider_account_email: "extra@example.com" },
    needs_reauth: true,
    oauth_scope: "https://www.googleapis.com/auth/calendar.events"
  });
  const outlookRow = ws({
    id: OUTLOOK,
    provider_config_key: " Outlook ",
    connection_id: "nango-outlook",
    metadata: null
  });
  const gmailRow = ws({
    id: GMAIL,
    provider_config_key: "gmail",
    connection_id: "nango-gmail",
    oauth_scope: "https://www.googleapis.com/auth/gmail.modify"
  });
  const inactiveRow = ws({
    id: INACTIVE,
    provider_config_key: "google",
    connection_id: "nango-off",
    is_active: false
  });
  const inactiveMail = ws({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    provider_config_key: "gmail",
    connection_id: "nango-off-mail",
    is_active: false
  });

  it("lists calendar accounts, marks the booking account, and skips mail-only rows", async () => {
    stubPage({ data: { busy_source_refs: [`workspace:${EXTRA}`] }, error: null });
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      bookRow,
      extraRow,
      outlookRow,
      gmailRow,
      inactiveRow,
      inactiveMail
    ] as never);
    vi.mocked(getPublicCaldavConnection).mockResolvedValue({
      id: CAL,
      is_active: true,
      username: "brian@icloud.com",
      calendar_name: "Home",
      needs_reauth: false
    } as never);

    const listed = await listBusySourceAccounts(BIZ);
    expect(listed.booking).toEqual(GOOGLE_BOOKING);
    expect(listed.accounts.map((account) => account.ref)).toEqual([
      `workspace:${BOOK}`,
      `workspace:${EXTRA}`,
      `workspace:${OUTLOOK}`,
      `caldav:${CAL}`
    ]);
    const booking = listed.accounts[0];
    expect(booking).toMatchObject({
      alwaysIncluded: true,
      selected: true,
      email: "book@example.com",
      label: "Google: book@example.com",
      needsReauth: false
    });
    expect(listed.accounts[1]).toMatchObject({
      alwaysIncluded: false,
      selected: true,
      needsReauth: true,
      label: "Google: extra@example.com"
    });
    expect(listed.accounts[2]).toMatchObject({
      provider: "microsoft",
      email: null,
      label: "Microsoft 365",
      selected: false
    });
    expect(listed.accounts[3]).toMatchObject({
      provider: "caldav",
      email: "brian@icloud.com",
      label: "CalDAV: Home",
      alwaysIncluded: false
    });
  });

  it("does not treat a different key on the same nango id as the booking account", async () => {
    stubPage({ data: { busy_source_refs: [] }, error: null });
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "google",
      connectionId: "nango-book",
      providerConfigKey: "google-calendar"
    } as never);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([bookRow] as never);
    const listed = await listBusySourceAccounts(BIZ);
    expect(listed.accounts[0].alwaysIncluded).toBe(false);
  });

  it("marks the CalDAV row as the booking account when that book is CalDAV", async () => {
    stubPage({ data: { busy_source_refs: [] }, error: null });
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "caldav",
      connectionId: CAL,
      providerConfigKey: "caldav-direct"
    } as never);
    vi.mocked(getPublicCaldavConnection).mockResolvedValue({
      id: CAL,
      is_active: true,
      username: "   ",
      calendar_name: "  ",
      needs_reauth: false
    } as never);
    const listed = await listBusySourceAccounts(BIZ);
    expect(listed.accounts).toEqual([
      expect.objectContaining({
        ref: `caldav:${CAL}`,
        label: "CalDAV",
        email: null,
        alwaysIncluded: true,
        selected: true
      })
    ]);
  });

  it("uses the calendar name when the CalDAV username is blank", async () => {
    stubPage({ data: null, error: null });
    vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
    vi.mocked(getPublicCaldavConnection).mockResolvedValue({
      id: CAL,
      is_active: true,
      username: null,
      calendar_name: "  Home  ",
      needs_reauth: true
    } as never);
    const listed = await listBusySourceAccounts(BIZ);
    expect(listed.accounts[0]).toMatchObject({
      label: "CalDAV: Home",
      email: null,
      alwaysIncluded: false,
      needsReauth: true
    });
  });

  it("reads every calendar when the owner never saved a subset", async () => {
    stubPage({ data: {}, error: null });
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      ws({
        id: EXTRA,
        provider_config_key: "google",
        connection_id: "nango-extra",
        metadata: { provider_account_email: "extra@example.com" }
      })
    ] as never);
    const listed = await listBusySourceAccounts(BIZ);
    expect(listed.accounts[0]).toMatchObject({
      ref: `workspace:${EXTRA}`,
      selected: true
    });
  });

  it("propagates a failure to read the saved refs", async () => {
    stubPage({ data: null, error: { message: "db down" } });
    await expect(listBusySourceAccounts(BIZ)).rejects.toThrow("readCalendarAccess");
  });
});

describe("listSelectedBusyConnections", () => {
  it("skips a needs-reauth extra so a dead account cannot fail slot finding", async () => {
    stubPage({ data: { busy_source_refs: [] }, error: null });
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      ws({
        id: EXTRA,
        provider_config_key: "google",
        connection_id: "nango-extra",
        needs_reauth: true,
        metadata: { email: "extra@example.com" },
        oauth_scope: "https://www.googleapis.com/auth/calendar.events"
      })
    ] as never);
    await expect(listSelectedBusyConnections(BIZ, GOOGLE_BOOKING)).resolves.toEqual({
      connections: [],
      stale: false
    });
  });

  it("reads every extra calendar when the owner never saved a subset", async () => {
    stubPage({ data: { busy_source_refs: [] }, error: null });
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      ws({
        id: EXTRA,
        provider_config_key: "google",
        connection_id: "nango-extra",
        metadata: { email: "extra@example.com" }
      })
    ] as never);
    await expect(listSelectedBusyConnections(BIZ, GOOGLE_BOOKING)).resolves.toEqual({
      connections: [
        {
          ref: `workspace:${EXTRA}`,
          provider: "google",
          connectionId: "nango-extra",
          providerConfigKey: "google"
        }
      ],
      stale: false
    });
  });

  it("returns extras only, and treats a missing account as stale", async () => {
    stubPage({
      data: {
        busy_source_refs: [
          `workspace:${BOOK}`,
          `workspace:${EXTRA}`,
          `workspace:${INACTIVE}`,
          `workspace:${GMAIL}`,
          `workspace:${UNKNOWN}`,
          `caldav:${CAL}`
        ]
      },
      error: null
    });
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      ws({
        id: BOOK,
        provider_config_key: "google",
        connection_id: "nango-book",
        metadata: { provider_account_email: "book@example.com" }
      }),
      ws({
        id: EXTRA,
        provider_config_key: "google",
        connection_id: "nango-extra",
        metadata: { email: "extra@example.com" }
      }),
      ws({
        id: INACTIVE,
        provider_config_key: "google-calendar",
        connection_id: "nango-off",
        is_active: false
      }),
      ws({
        id: GMAIL,
        provider_config_key: "gmail",
        connection_id: "nango-gmail"
      })
    ] as never);
    vi.mocked(getPublicCaldavConnection).mockResolvedValue({
      id: CAL,
      is_active: false,
      username: "brian@icloud.com",
      calendar_name: null,
      needs_reauth: false
    } as never);

    const selected = await listSelectedBusyConnections(BIZ, GOOGLE_BOOKING);
    expect(selected.stale).toBe(true);
    expect(selected.connections).toEqual([
      {
        ref: `workspace:${EXTRA}`,
        provider: "google",
        connectionId: "nango-extra",
        providerConfigKey: "google"
      }
    ]);
  });

  it("treats an ACTIVE nango calendar row as unreadable, so a stored ref stays stale", async () => {
    const nangoId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    stubPage({ data: { busy_source_refs: [`workspace:${nangoId}`] }, error: null });
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      ws({
        id: nangoId,
        provider_config_key: "outlook",
        connection_id: "nango-dead",
        transport: "nango",
        is_active: true,
        metadata: { provider_account_email: "redacted17@example.com" }
      })
    ] as never);
    const listed = await listBusySourceAccounts(BIZ);
    expect(listed.accounts).toEqual([]);
    await expect(listSelectedBusyConnections(BIZ, GOOGLE_BOOKING)).resolves.toEqual({
      connections: [],
      stale: true
    });
  });

  it("does not call a turned-off CalDAV row stale, and does not return it", async () => {
    stubPage({ data: { busy_source_refs: [`caldav:${CAL}`] }, error: null });
    vi.mocked(getPublicCaldavConnection).mockResolvedValue({
      id: CAL,
      is_active: false,
      username: "brian@icloud.com",
      calendar_name: "Home",
      needs_reauth: false
    } as never);
    await expect(listSelectedBusyConnections(BIZ, GOOGLE_BOOKING)).resolves.toEqual({
      connections: [],
      stale: false
    });
  });

  it("propagates a failure to read the saved refs", async () => {
    stubPage({ data: null, error: { message: "db down" } });
    await expect(listSelectedBusyConnections(BIZ, GOOGLE_BOOKING)).rejects.toThrow(
      "readCalendarAccess"
    );
  });
});

describe("calendar access migration and write extras", () => {
  it("uses a migrated exclusion list without rewriting it", async () => {
    const { chain } = stubPage({
      data: {
        calendar_access_migrated: true,
        calendar_read_exclusions: [`workspace:${EXTRA}`, "not-a-ref"],
        calendar_write_extras: [`workspace:${OUTLOOK}`],
        busy_source_refs: [`workspace:${UNKNOWN}`]
      },
      error: null
    });
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      ws({
        id: BOOK,
        provider_config_key: "google",
        connection_id: "nango-book",
        metadata: { provider_account_email: "book@example.com" }
      }),
      ws({
        id: EXTRA,
        provider_config_key: "google",
        connection_id: "nango-extra",
        metadata: { email: "extra@example.com" },
        needs_reauth: true
      }),
      ws({
        id: OUTLOOK,
        provider_config_key: "outlook",
        connection_id: "nango-outlook",
        metadata: { provider_account_email: "sam@example.com" }
      })
    ] as never);

    const reads = await listEventReadConnections(BIZ);
    expect(chain.update).not.toHaveBeenCalled();
    expect(reads.connections.map((row) => row.ref)).toEqual([
      `workspace:${BOOK}`,
      `workspace:${OUTLOOK}`
    ]);
    expect(reads.connections[1]).toMatchObject({ label: expect.stringContaining("Microsoft") });

    const extras = await listWriteExtraConnections(BIZ);
    expect(extras).toEqual([
      {
        ref: `workspace:${OUTLOOK}`,
        provider: "microsoft",
        connectionId: "nango-outlook",
        providerConfigKey: "outlook"
      }
    ]);
  });

  it("returns no write extras until the owner checks one, and skips a reauth row", async () => {
    stubPage({
      data: {
        calendar_access_migrated: true,
        calendar_read_exclusions: [],
        calendar_write_extras: [`workspace:${EXTRA}`],
        busy_source_refs: []
      },
      error: null
    });
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      ws({
        id: BOOK,
        provider_config_key: "google",
        connection_id: "nango-book"
      }),
      ws({
        id: EXTRA,
        provider_config_key: "google",
        connection_id: "nango-extra",
        needs_reauth: true
      })
    ] as never);
    await expect(listWriteExtraConnections(BIZ)).resolves.toEqual([]);

    stubPage({
      data: {
        calendar_access_migrated: true,
        calendar_write_extras: [],
        busy_source_refs: []
      },
      error: null
    });
    await expect(listWriteExtraConnections(BIZ)).resolves.toEqual([]);
  });

  it("saves the owner choice and clears the legacy include list", async () => {
    const { chain } = stubPage({ data: { id: "page-1" }, error: null });
    await expect(
      saveCalendarAccess(BIZ, {
        readExclusions: [`workspace:${EXTRA}`],
        writeExtras: [`workspace:${OUTLOOK}`]
      })
    ).resolves.toEqual({ ok: true });
    expect(chain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        calendar_read_exclusions: [`workspace:${EXTRA}`],
        calendar_write_extras: [`workspace:${OUTLOOK}`],
        calendar_access_migrated: true,
        busy_source_refs: []
      })
    );
    expect(chain.update.mock.calls[0][0]).not.toHaveProperty("calendar_write_account_ref");
    expect(chain.update.mock.calls[0][0]).not.toHaveProperty("calendar_owner_write_suppressed");

    const explicit = stubPage({ data: { id: "page-1" }, error: null });
    await saveCalendarAccess(BIZ, {
      readExclusions: [],
      writeExtras: [],
      writeAccountRef: `workspace:${BOOK}`,
      ownerWriteSuppressed: true
    });
    expect(explicit.chain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        calendar_write_account_ref: `workspace:${BOOK}`,
        calendar_owner_write_suppressed: true
      })
    );

    stubPage({ data: null, error: null });
    await expect(saveCalendarAccess(BIZ, { readExclusions: [], writeExtras: [] })).resolves.toEqual({
      ok: false,
      detail: "no_booking_page"
    });

    stubPage({ data: null, error: { message: "check violation" } });
    await expect(saveCalendarAccess(BIZ, { readExclusions: [], writeExtras: [] })).rejects.toThrow(
      "saveCalendarAccess: check violation"
    );
  });

  it("reads the write account and lists capable calendars with their connection ids", async () => {
    stubPage({
      data: {
        calendar_access_migrated: true,
        calendar_read_exclusions: [],
        calendar_write_extras: [],
        calendar_write_account_ref: `  workspace:${BOOK}  `,
        calendar_owner_write_suppressed: true
      },
      error: null
    });
    vi.mocked(resolveCalendarConnection).mockResolvedValue(GOOGLE_BOOKING as never);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      ws({
        id: BOOK,
        provider_config_key: "google",
        connection_id: "nango-book",
        metadata: { provider_account_email: "book@example.com" }
      })
    ] as never);
    const reads = await listEventReadConnections(BIZ);
    expect(reads.policy.writeAccountRef).toBe(`workspace:${BOOK}`);
    expect(reads.policy.ownerWriteSuppressed).toBe(true);

    stubPage({
      data: {
        calendar_access_migrated: true,
        calendar_write_account_ref: "   ",
        calendar_owner_write_suppressed: false
      },
      error: null
    });
    const blank = await listEventReadConnections(BIZ);
    expect(blank.policy.writeAccountRef).toBeNull();
    expect(blank.policy.ownerWriteSuppressed).toBe(false);

    stubPage({
      data: { calendar_access_migrated: true, calendar_write_account_ref: 12 },
      error: null
    });
    const odd = await listEventReadConnections(BIZ);
    expect(odd.policy.writeAccountRef).toBeNull();

    const capable = await listCapableCalendarAccounts(BIZ);
    expect(capable.booking).toEqual(GOOGLE_BOOKING);
    expect(capable.accounts.map((account) => account.connectionId)).toEqual(["nango-book"]);
  });
});
