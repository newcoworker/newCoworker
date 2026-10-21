/**
 * The booking page's write account versus the account busy times are read from.
 *
 * HQ shape: busy times come from the owner's Google account, and the stored
 * shared calendar lives on a different account. The owner gets a copy
 * unless they turn it off. Choosing another account writes that account's
 * primary and must not create a second shared calendar.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/db/businesses", () => ({ getBusiness: vi.fn() }));
vi.mock("@/lib/calendar-tools/shared-calendar", () => ({
  getSharedCalendar: vi.fn(),
  SHARED_CALENDAR_NAME: "shared"
}));
vi.mock("@/lib/calendar-tools/busy-source-store", () => ({
  listCapableCalendarAccounts: vi.fn(),
  ensureCalendarAccess: vi.fn()
}));

import { logger } from "@/lib/logger";
import { getBusiness } from "@/lib/db/businesses";
import { getSharedCalendar } from "@/lib/calendar-tools/shared-calendar";
import {
  ensureCalendarAccess,
  listCapableCalendarAccounts
} from "@/lib/calendar-tools/busy-source-store";
import {
  describeBookingWrite,
  loadBookingWritePlan,
  ownerCopyConnection
} from "@/lib/calendar-tools/booking-write-target";

const BIZ = "11111111-1111-4111-8111-111111111111";
const OWNER_ID = "ef65c942-1111-4111-8111-111111111111";
const TEAM_ID = "8362f0db-2222-4222-8222-222222222222";
const OWNER_REF = `workspace:${OWNER_ID}`;
const TEAM_REF = `workspace:${TEAM_ID}`;
const STORED_ID = "8362f0db@group.calendar.google.com";

function account(over: Record<string, unknown>) {
  return {
    ref: OWNER_REF,
    provider: "google" as const,
    label: "Google: owner@example.com",
    email: "owner@example.com",
    alwaysIncluded: false,
    selected: true,
    needsReauth: false,
    connectionId: "owner-conn",
    providerConfigKey: "google",
    ...over
  };
}

const owner = account({});
const team = account({
  ref: TEAM_REF,
  label: "Google: booking-team@example.com",
  email: "booking-team@example.com",
  alwaysIncluded: true,
  connectionId: "team-conn",
  providerConfigKey: "google-calendar"
});

function prime(over: {
  accounts?: unknown[];
  booking?: unknown;
  policy?: Record<string, unknown>;
  shared?: unknown;
  business?: unknown;
} = {}) {
  vi.mocked(listCapableCalendarAccounts).mockResolvedValue({
    booking: (over.booking === undefined ? { provider: "google", connectionId: "team-conn", providerConfigKey: "google-calendar" } : over.booking) as never,
    accounts: (over.accounts ?? [owner, team]) as never
  });
  vi.mocked(ensureCalendarAccess).mockResolvedValue({
    readExclusions: [],
    writeExtras: [],
    legacyIncludes: [],
    writeAccountRef: null,
    ownerWriteSuppressed: false,
    ...over.policy
  } as never);
  vi.mocked(getSharedCalendar).mockResolvedValue(
    (over.shared === undefined
      ? {
          calendarId: STORED_ID,
          conn: {
            provider: "google",
            connectionId: "team-conn",
            providerConfigKey: "google-calendar"
          }
        }
      : over.shared) as never
  );
  vi.mocked(getBusiness).mockResolvedValue(
    (over.business === undefined ? { owner_email: "owner@example.com" } : over.business) as never
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  prime();
});

describe("describeBookingWrite", () => {
  it("copies onto the owner's busy-read account when the shared calendar is elsewhere", async () => {
    const view = await describeBookingWrite(BIZ);
    expect(view.mismatch).toBe(true);
    expect(view.ownerCopy).toBe(true);
    expect(view.ownerCopyRef).toBe(OWNER_REF);
    expect(view.canonical).toBeNull();
    expect(view.skipSharedCreate).toBe(false);
    expect(view.inviteEmail).toBeNull();
    expect(view.writeCalendarId).toBe(STORED_ID);
    expect(view.writeCalendarName).toBe("shared");
    expect(view.writeAccountEmail).toBe("booking-team@example.com");
    expect(view.writeAccountRef).toBe(TEAM_REF);
    expect(view.busyReadEmail).toBe("owner@example.com");
    expect(view.chosenWriteAccountRef).toBeNull();
    expect(view.writeAccountChoices.map((choice) => choice.ref)).toEqual([OWNER_REF, TEAM_REF]);
    expect(await ownerCopyConnection(BIZ)).toMatchObject({
      ref: OWNER_REF,
      connectionId: "owner-conn",
      provider: "google"
    });
    const plan = await loadBookingWritePlan(BIZ);
    expect(plan).toEqual({ canonical: null, inviteEmail: null, skipSharedCreate: false });
  });

  it("does not copy when the owner turned it off", async () => {
    prime({ policy: { ownerWriteSuppressed: true } });
    const view = await describeBookingWrite(BIZ);
    expect(view.mismatch).toBe(true);
    expect(view.ownerCopy).toBe(false);
    expect(view.ownerWriteSuppressed).toBe(true);
    expect(await ownerCopyConnection(BIZ)).toBeNull();
  });

  it("writes the chosen account's primary when that account does not own the stored calendar", async () => {
    prime({ policy: { writeAccountRef: OWNER_REF } });
    const view = await describeBookingWrite(BIZ);
    expect(view.canonical).toMatchObject({
      connectionId: "owner-conn",
      calendarId: "primary",
      usesStoredCalendar: false,
      accountEmail: "owner@example.com"
    });
    expect(view.skipSharedCreate).toBe(true);
    expect(view.writeCalendarId).toBeNull();
    expect(view.writeCalendarName).toBeNull();
    expect(view.writeAccountEmail).toBe("owner@example.com");
    expect(view.chosenWriteAccountRef).toBe(OWNER_REF);
    expect(view.mismatch).toBe(false);
    expect(await loadBookingWritePlan(BIZ)).toMatchObject({ skipSharedCreate: true });
  });

  it("reuses the stored calendar when the chosen account owns it", async () => {
    prime({ policy: { writeAccountRef: TEAM_REF } });
    const view = await describeBookingWrite(BIZ);
    expect(view.canonical).toMatchObject({
      calendarId: STORED_ID,
      usesStoredCalendar: true,
      connectionId: "team-conn"
    });
    expect(view.skipSharedCreate).toBe(false);
    expect(view.writeCalendarName).toBe("shared");
  });

  it("ignores a choice that needs reauth and invites the owner instead of copying", async () => {
    const reauthOwner = account({ needsReauth: true, email: null });
    prime({
      accounts: [reauthOwner, team],
      policy: { writeAccountRef: OWNER_REF },
      business: { owner_email: "  " }
    });
    const view = await describeBookingWrite(BIZ);
    expect(view.chosenWriteAccountRef).toBeNull();
    expect(view.writeAccountRef).toBe(TEAM_REF);
    expect(view.ownerCopy).toBe(false);
    expect(view.inviteEmail).toBeNull();
    expect(view.writeAccountChoices.map((choice) => choice.ref)).toEqual([TEAM_REF]);
  });

  it("invites the owner email when the busy-read account cannot be written", async () => {
    prime({
      accounts: [account({ needsReauth: true }), team],
      business: { owner_email: "Owner@example.com" }
    });
    const view = await describeBookingWrite(BIZ);
    expect(view.inviteEmail).toBe("Owner@example.com");
    expect(view.ownerCopy).toBe(false);
    expect(view.mismatch).toBe(true);
  });

  it("falls back to the booking account when there is no shared calendar and no owner email", async () => {
    prime({ shared: null, business: null, booking: { provider: "google", connectionId: "owner-conn", providerConfigKey: "google" } });
    const view = await describeBookingWrite(BIZ);
    expect(view.writeAccountRef).toBe(OWNER_REF);
    expect(view.writeCalendarId).toBeNull();
    expect(view.mismatch).toBe(false);
    expect(view.canonical).toBeNull();
  });

  it("keeps a stored calendar id when that connection is not in the capable list", async () => {
    prime({
      accounts: [],
      booking: null,
      shared: {
        calendarId: STORED_ID,
        conn: { provider: "google", connectionId: "missing", providerConfigKey: "google" }
      },
      business: null,
      policy: { writeAccountRef: "workspace:does-not-exist" }
    });
    const view = await describeBookingWrite(BIZ);
    expect(view.writeCalendarId).toBe(STORED_ID);
    expect(view.writeAccountEmail).toBeNull();
    expect(view.writeAccountRef).toBeNull();
    expect(view.mismatch).toBe(false);
    expect(view.canonical).toBeNull();
  });

  it("keeps the stored shared calendar when the chosen account is a different provider", async () => {
    const outlookRef = "workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const outlook = account({
      ref: outlookRef,
      provider: "microsoft",
      label: "Outlook",
      email: "outlook@example.com",
      connectionId: "outlook-conn",
      providerConfigKey: "outlook-calendar",
      alwaysIncluded: false
    });
    prime({
      accounts: [owner, team, outlook],
      policy: { writeAccountRef: outlookRef }
    });
    const view = await describeBookingWrite(BIZ);
    expect(view.canonical).toBeNull();
    expect(view.skipSharedCreate).toBe(false);
    expect(view.writeCalendarId).toBe(STORED_ID);
    expect(view.writeAccountRef).toBe(TEAM_REF);
    expect(view.chosenWriteAccountRef).toBeNull();
    expect(view.writeAccountChoices.map((choice) => choice.ref)).toEqual([OWNER_REF, TEAM_REF]);
  });

  it("honors a write choice when no booking connection is resolved", async () => {
    prime({
      booking: null,
      policy: { writeAccountRef: OWNER_REF }
    });
    const view = await describeBookingWrite(BIZ);
    expect(view.canonical).toMatchObject({
      connectionId: "owner-conn",
      calendarId: "primary",
      usesStoredCalendar: false
    });
    expect(view.skipSharedCreate).toBe(true);
    expect(view.chosenWriteAccountRef).toBe(OWNER_REF);
    expect(view.writeAccountChoices.map((choice) => choice.ref)).toEqual([OWNER_REF, TEAM_REF]);
  });

  it("tolerates a policy saved before these columns existed", async () => {
    vi.mocked(ensureCalendarAccess).mockResolvedValue({
      readExclusions: [],
      writeExtras: [],
      legacyIncludes: []
    } as never);
    const view = await describeBookingWrite(BIZ);
    expect(view.ownerWriteSuppressed).toBe(false);
    expect(view.chosenWriteAccountRef).toBeNull();
    expect(view.ownerCopy).toBe(true);
  });
});

describe("ownerCopyConnection", () => {
  it("returns null when the account disappeared or now needs reauth", async () => {
    vi.mocked(listCapableCalendarAccounts)
      .mockResolvedValueOnce({
        booking: { provider: "google", connectionId: "team-conn", providerConfigKey: "google-calendar" },
        accounts: [owner, team]
      } as never)
      .mockResolvedValueOnce({
        booking: { provider: "google", connectionId: "team-conn", providerConfigKey: "google-calendar" },
        accounts: [team]
      } as never);
    expect(await ownerCopyConnection(BIZ)).toBeNull();

    vi.mocked(listCapableCalendarAccounts)
      .mockResolvedValueOnce({
        booking: { provider: "google", connectionId: "team-conn", providerConfigKey: "google-calendar" },
        accounts: [owner, team]
      } as never)
      .mockResolvedValueOnce({
        booking: { provider: "google", connectionId: "team-conn", providerConfigKey: "google-calendar" },
        accounts: [account({ needsReauth: true }), team]
      } as never);
    expect(await ownerCopyConnection(BIZ)).toBeNull();
  });

  it("returns null when the lookup throws", async () => {
    vi.mocked(getBusiness).mockRejectedValueOnce(new Error("db down"));
    expect(await ownerCopyConnection(BIZ)).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking write target: owner copy lookup failed",
      expect.objectContaining({ error: "db down" })
    );
    vi.mocked(getBusiness).mockRejectedValueOnce("db string");
    expect(await ownerCopyConnection(BIZ)).toBeNull();
    vi.mocked(getBusiness).mockRejectedValueOnce("db string");
    await expect(loadBookingWritePlan(BIZ)).rejects.toBe("db string");
  });
});
