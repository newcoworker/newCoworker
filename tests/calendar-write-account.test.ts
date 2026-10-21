/**
 * The booking write account and the owner's busy-read account.
 *
 * A shared calendar on one Google account must be reused.
 * When busy times are read from a different account, that account gets a
 * copy of the booking unless the owner turned the copy off. The copy is
 * not added to the busy-read list.
 */
import { describe, expect, it } from "vitest";
import {
  alreadyWrittenLink,
  pickReadableSharedCalendar,
  canonicalFromChoice,
  effectiveWriteTargets,
  mergeWrittenCalendars,
  pickBusyReadAccount,
  pickStoredSharedCalendar,
  planOwnerVisibility,
  resolveWriteAccount,
  sameCalendarAccount,
  sharedCalendarIdFromMetadata,
  writtenCalendarRecord
} from "@/lib/calendar-tools/write-account";

const OWNER = "22222222-2222-4222-8222-222222222222";
const TEAM = "33333333-3333-4333-8333-333333333333";
const OWNER_REF = `workspace:${OWNER}`;
const TEAM_REF = `workspace:${TEAM}`;

const owner = {
  ref: OWNER_REF,
  connectionId: "owner-conn",
  providerConfigKey: "google",
  provider: "google" as const,
  email: "owner@example.com",
  needsReauth: false
};
const team = {
  ref: TEAM_REF,
  connectionId: "team-conn",
  providerConfigKey: "google-calendar",
  provider: "google" as const,
  email: "booking-team@example.com",
  needsReauth: false
};

function row(over: Record<string, unknown> = {}) {
  return {
    id: TEAM,
    connection_id: "team-conn",
    provider_config_key: "google-calendar",
    metadata: { shared_calendar_id: "8362f0db@group.calendar.google.com" },
    is_active: true,
    transport: "direct",
    ...over
  };
}

describe("sameCalendarAccount", () => {
  it("matches connection id and provider key, and rejects a missing side", () => {
    expect(sameCalendarAccount(owner, { ...owner })).toBe(true);
    expect(sameCalendarAccount(owner, team)).toBe(false);
    expect(sameCalendarAccount(null, owner)).toBe(false);
    expect(sameCalendarAccount(owner, undefined)).toBe(false);
    expect(
      sameCalendarAccount(owner, { ...owner, providerConfigKey: "google-calendar" })
    ).toBe(false);
  });
});

describe("sharedCalendarIdFromMetadata", () => {
  it("keeps a non-empty string and drops everything else", () => {
    expect(sharedCalendarIdFromMetadata({ shared_calendar_id: " cal-1 " })).toBe("cal-1");
    expect(sharedCalendarIdFromMetadata({ shared_calendar_id: "" })).toBeNull();
    expect(sharedCalendarIdFromMetadata({ shared_calendar_id: "   " })).toBeNull();
    expect(sharedCalendarIdFromMetadata({ shared_calendar_id: 4 })).toBeNull();
    expect(sharedCalendarIdFromMetadata(null)).toBeNull();
    expect(sharedCalendarIdFromMetadata(undefined)).toBeNull();
  });
});

describe("pickReadableSharedCalendar", () => {
  it("keeps a stored id busy checks must still see", () => {
    expect(pickReadableSharedCalendar([], null)).toBeNull();
    expect(
      pickReadableSharedCalendar(
        [row({ transport: "nango", metadata: { shared_calendar_id: "dead" } })],
        null
      )
    ).toBeNull();
    expect(
      pickReadableSharedCalendar([row({ metadata: { shared_calendar_id: "  " } })], team)
    ).toBeNull();
    expect(
      pickReadableSharedCalendar(
        [row({ needs_reauth: true, metadata: { shared_calendar_id: "stale" }, connection_id: "owner-conn", provider_config_key: "google" })],
        { connectionId: "owner-conn", providerConfigKey: "google" }
      )?.calendarId
    ).toBe("stale");
    expect(
      pickReadableSharedCalendar(
        [
          row({ needs_reauth: true, metadata: { shared_calendar_id: "stale" }, connection_id: "stale" }),
          row({
            provider_config_key: "outlook-calendar",
            connection_id: "ms-conn",
            metadata: { shared_calendar_id: "outlook-cal" }
          })
        ],
        { connectionId: "owner-conn", providerConfigKey: "google" }
      )?.calendarId
    ).toBe("outlook-cal");
    expect(
      pickReadableSharedCalendar(
        [row({ is_active: false, needs_reauth: true, metadata: { shared_calendar_id: "only" }, connection_id: "only" })],
        null
      )?.calendarId
    ).toBe("only");
  });

  it("reads the same calendar a new booking is written to when both providers store one", () => {
    const preferred = { connectionId: "owner-conn", providerConfigKey: "google" };
    const both = [
      row({
        provider_config_key: "outlook-calendar",
        connection_id: "ms-conn",
        metadata: { shared_calendar_id: "outlook-cal" }
      }),
      row({
        connection_id: "team-conn",
        provider_config_key: "google-calendar",
        metadata: { shared_calendar_id: "team-cal" }
      })
    ];
    expect(pickReadableSharedCalendar(both, preferred)?.calendarId).toBe("team-cal");
    expect(pickStoredSharedCalendar(both, preferred)?.calendarId).toBe("team-cal");

    const preferredLive = [
      row({
        provider_config_key: "outlook-calendar",
        connection_id: "ms-conn",
        metadata: { shared_calendar_id: "outlook-cal" }
      }),
      row({
        connection_id: "other-google",
        provider_config_key: "google",
        metadata: { shared_calendar_id: "other-cal" }
      }),
      row({
        connection_id: "owner-conn",
        provider_config_key: "google",
        metadata: { shared_calendar_id: "owner-cal" }
      })
    ];
    expect(pickReadableSharedCalendar(preferredLive, preferred)?.calendarId).toBe("owner-cal");

    const stalePreferred = [
      row({
        connection_id: "owner-conn",
        provider_config_key: "google",
        needs_reauth: true,
        metadata: { shared_calendar_id: "old" }
      }),
      row({
        connection_id: "team-conn",
        provider_config_key: "google-calendar",
        metadata: { shared_calendar_id: "live" }
      })
    ];
    expect(pickReadableSharedCalendar(stalePreferred, preferred)?.calendarId).toBe("live");
    expect(pickStoredSharedCalendar(stalePreferred, preferred)?.calendarId).toBe("live");
  });
});

describe("pickStoredSharedCalendar", () => {
  it("reuses a stored id on another account instead of the preferred host", () => {
    const picked = pickStoredSharedCalendar(
      [
        row({
          id: OWNER,
          connection_id: "owner-conn",
          provider_config_key: "google",
          metadata: {}
        }),
        row()
      ],
      { connectionId: "owner-conn", providerConfigKey: "google" }
    );
    expect(picked).toMatchObject({
      calendarId: "8362f0db@group.calendar.google.com",
      connection_id: "team-conn"
    });
  });

  it("prefers the resolved host when that host already stores an id", () => {
    const picked = pickStoredSharedCalendar(
      [
        row({ metadata: { shared_calendar_id: "owner-cal" }, connection_id: "owner-conn", provider_config_key: "google", id: OWNER }),
        row()
      ],
      { connectionId: "owner-conn", providerConfigKey: "google" }
    );
    expect(picked?.calendarId).toBe("owner-cal");
  });

  it("skips a dead broker row, an empty id, and a row that cannot be written", () => {
    expect(
      pickStoredSharedCalendar(
        [row({ transport: "nango", metadata: { shared_calendar_id: "dead" } })],
        null
      )
    ).toBeNull();
    expect(
      pickStoredSharedCalendar([row({ metadata: { shared_calendar_id: "" } })], team)
    ).toBeNull();
    expect(
      pickStoredSharedCalendar(
        [row({ is_active: false, metadata: { shared_calendar_id: "old-cal" } })],
        null
      )
    ).toBeNull();
    expect(
      pickStoredSharedCalendar(
        [row({ needs_reauth: true, metadata: { shared_calendar_id: "stale" } })],
        team
      )
    ).toBeNull();
    expect(pickStoredSharedCalendar([row()], null)?.calendarId).toBe(
      "8362f0db@group.calendar.google.com"
    );
  });

  it("does not reuse a stored id from the other provider", () => {
    const picked = pickStoredSharedCalendar(
      [
        row({
          provider_config_key: "outlook-calendar",
          connection_id: "ms-conn",
          metadata: { shared_calendar_id: "outlook-cal" }
        })
      ],
      { connectionId: "owner-conn", providerConfigKey: "google" }
    );
    expect(picked).toBeNull();
  });

  it("prefers a live row over an inactive one when the preferred host has no id", () => {
    const picked = pickStoredSharedCalendar(
      [
        row({ is_active: false, metadata: { shared_calendar_id: "old" }, connection_id: "old" }),
        row({ metadata: { shared_calendar_id: "live" }, connection_id: "live" })
      ],
      { connectionId: "missing", providerConfigKey: "google" }
    );
    expect(picked?.calendarId).toBe("live");
  });
});

describe("pickBusyReadAccount and resolveWriteAccount", () => {
  it("picks the owner's email over the booking connection", () => {
    expect(pickBusyReadAccount([team, owner], "Owner@example.com", team)?.ref).toBe(OWNER_REF);
    expect(pickBusyReadAccount([team], "nobody@example.com", team)?.ref).toBe(TEAM_REF);
    expect(pickBusyReadAccount([{ ...team, email: null }], "nobody@example.com", team)?.ref).toBe(
      TEAM_REF
    );
    expect(pickBusyReadAccount([team], "  ", null)).toBeNull();
    expect(pickBusyReadAccount([team], null, { connectionId: "nope", providerConfigKey: "google" })).toBeNull();
  });

  it("resolves the write account from a choice, then the stored calendar, then the booking connection", () => {
    expect(resolveWriteAccount([owner, team], OWNER_REF, team, team)?.ref).toBe(OWNER_REF);
    expect(resolveWriteAccount([owner, team], "workspace:missing", team, owner)?.ref).toBe(TEAM_REF);
    expect(resolveWriteAccount([owner], null, null, owner)?.ref).toBe(OWNER_REF);
    expect(resolveWriteAccount([owner], null, null, null)).toBeNull();
    expect(
      resolveWriteAccount([owner], null, { connectionId: "gone", providerConfigKey: "google" }, null)
    ).toBeNull();
    expect(
      resolveWriteAccount([owner], null, null, { connectionId: "gone", providerConfigKey: "google" })
    ).toBeNull();
  });
});

describe("planOwnerVisibility", () => {
  it("copies onto the busy-read account when it is not the write account", () => {
    expect(
      planOwnerVisibility({
        write: team,
        busy: owner,
        suppressed: false,
        ownerEmail: owner.email
      })
    ).toEqual({ mismatch: true, copyRef: OWNER_REF, inviteEmail: null });
  });

  it("does not copy when the accounts match, the owner opted out, or either side is missing", () => {
    expect(
      planOwnerVisibility({ write: owner, busy: owner, suppressed: false, ownerEmail: owner.email })
    ).toEqual({ mismatch: false, copyRef: null, inviteEmail: null });
    expect(
      planOwnerVisibility({ write: team, busy: owner, suppressed: true, ownerEmail: owner.email })
    ).toEqual({ mismatch: true, copyRef: null, inviteEmail: null });
    expect(
      planOwnerVisibility({ write: null, busy: owner, suppressed: false, ownerEmail: owner.email })
    ).toEqual({ mismatch: false, copyRef: null, inviteEmail: null });
    expect(
      planOwnerVisibility({ write: team, busy: null, suppressed: false, ownerEmail: owner.email })
    ).toEqual({ mismatch: false, copyRef: null, inviteEmail: null });
  });

  it("invites the owner when the busy-read account cannot be written", () => {
    expect(
      planOwnerVisibility({
        write: team,
        busy: { ...owner, needsReauth: true, email: null },
        suppressed: false,
        ownerEmail: "owner@example.com"
      })
    ).toEqual({ mismatch: true, copyRef: null, inviteEmail: "owner@example.com" });
    expect(
      planOwnerVisibility({
        write: team,
        busy: { ...owner, needsReauth: true, email: "  " },
        suppressed: false,
        ownerEmail: "  "
      })
    ).toEqual({ mismatch: true, copyRef: null, inviteEmail: null });
    expect(
      planOwnerVisibility({
        write: team,
        busy: { ...owner, needsReauth: true },
        suppressed: false,
        ownerEmail: null
      }).inviteEmail
    ).toBe(owner.email);
    expect(
      planOwnerVisibility({
        write: team,
        busy: { ...owner, needsReauth: true, email: null },
        suppressed: false,
        ownerEmail: null
      })
    ).toEqual({ mismatch: true, copyRef: null, inviteEmail: null });
  });
});

describe("effectiveWriteTargets", () => {
  it("adds the owner copy once and leaves the canonical account off the list", () => {
    expect(
      effectiveWriteTargets({
        explicitRefs: [TEAM_REF, OWNER_REF, OWNER_REF],
        copyRef: OWNER_REF,
        canonicalRef: TEAM_REF
      })
    ).toEqual([OWNER_REF]);
  });

  it("skips a null copy and a canonical explicit extra", () => {
    expect(
      effectiveWriteTargets({
        explicitRefs: [TEAM_REF],
        copyRef: null,
        canonicalRef: TEAM_REF
      })
    ).toEqual([]);
  });
});

describe("canonicalFromChoice", () => {
  it("reuses the stored calendar when the chosen account owns it", () => {
    expect(
      canonicalFromChoice({
        chosenRef: TEAM_REF,
        accounts: [owner, team],
        stored: { ...team, calendarId: "8362f0db@group.calendar.google.com" }
      })
    ).toMatchObject({
      calendarId: "8362f0db@group.calendar.google.com",
      accountRef: TEAM_REF,
      usesStoredCalendar: true
    });
  });

  it("writes the chosen account's main calendar and does not invent a shared calendar", () => {
    expect(
      canonicalFromChoice({
        chosenRef: OWNER_REF,
        accounts: [owner, team],
        stored: { ...team, calendarId: "8362f0db@group.calendar.google.com" }
      })
    ).toMatchObject({
      calendarId: "primary",
      connectionId: "owner-conn",
      usesStoredCalendar: false
    });
  });

  it("returns null for no choice, an unknown account, or an account that needs reauth", () => {
    expect(canonicalFromChoice({ chosenRef: null, accounts: [owner], stored: null })).toBeNull();
    expect(
      canonicalFromChoice({ chosenRef: "workspace:missing", accounts: [owner], stored: null })
    ).toBeNull();
    expect(
      canonicalFromChoice({
        chosenRef: OWNER_REF,
        accounts: [{ ...owner, needsReauth: true }],
        stored: null
      })
    ).toBeNull();
    expect(
      canonicalFromChoice({ chosenRef: OWNER_REF, accounts: [owner], stored: null })
    ).toMatchObject({ calendarId: "primary", usesStoredCalendar: false });
  });
});

describe("alreadyWrittenLink", () => {
  it("returns the booking connection and ignores everything else", () => {
    expect(alreadyWrittenLink([])).toBeNull();
    expect(alreadyWrittenLink([null, "nope", 1])).toBeNull();
    expect(
      alreadyWrittenLink([{ role: "owner", connectionId: "c", providerConfigKey: "google" }])
    ).toBeNull();
    expect(
      alreadyWrittenLink([{ role: "booking", connectionId: "  ", providerConfigKey: "google" }])
    ).toBeNull();
    expect(alreadyWrittenLink([{ role: "booking", connectionId: "c", providerConfigKey: "  " }])).toBeNull();
    expect(alreadyWrittenLink([{ role: "booking", connectionId: 1, providerConfigKey: "google" }])).toBeNull();
    expect(alreadyWrittenLink([{ role: "booking", connectionId: "c", providerConfigKey: 2 }])).toBeNull();
    expect(alreadyWrittenLink([{ role: "booking" }])).toBeNull();
    expect(
      alreadyWrittenLink([
        { role: "extra", connectionId: "skip", providerConfigKey: "google" },
        { role: "booking", connectionId: " c ", providerConfigKey: " google " },
        { role: "booking", connectionId: "later", providerConfigKey: "google" }
      ])
    ).toEqual({ connectionId: "c", providerConfigKey: "google" });
  });
});

describe("written calendar records", () => {
  it("keeps a complete record and drops blanks", () => {
    expect(
      writtenCalendarRecord({
        role: "booking",
        provider: " google ",
        calendarId: " cal ",
        eventId: " ev ",
        accountRef: " workspace:abc ",
        accountEmail: " a@b.co ",
        connectionId: " c ",
        providerConfigKey: " google "
      })
    ).toEqual({
      role: "booking",
      provider: "google",
      calendarId: "cal",
      eventId: "ev",
      accountRef: "workspace:abc",
      accountEmail: "a@b.co",
      connectionId: "c",
      providerConfigKey: "google"
    });
    expect(writtenCalendarRecord(null)).toBeNull();
    expect(writtenCalendarRecord(undefined)).toBeNull();
    expect(writtenCalendarRecord({ provider: "google", calendarId: "c", eventId: "e" })).toBeNull();
    expect(
      writtenCalendarRecord({
        role: "booking",
        provider: 1 as unknown as string,
        calendarId: 2 as unknown as string,
        eventId: 3 as unknown as string
      })
    ).toBeNull();
    expect(
      writtenCalendarRecord({ role: "extra", provider: "google", calendarId: "", eventId: "e" })
    ).toBeNull();
    expect(writtenCalendarRecord({ role: "booking", provider: "google", calendarId: "c", eventId: "" })).toBeNull();
    expect(writtenCalendarRecord({ role: "nope" as "booking", provider: "g", calendarId: "c", eventId: "e" })).toBeNull();
    expect(
      writtenCalendarRecord({
        role: "mirror",
        provider: "google",
        calendarId: "c",
        eventId: "e",
        accountRef: 1 as unknown as string,
        accountEmail: 2 as unknown as string,
        connectionId: 3 as unknown as string,
        providerConfigKey: 4 as unknown as string
      })
    ).toMatchObject({
      accountRef: null,
      accountEmail: null,
      connectionId: null,
      providerConfigKey: null
    });
    expect(
      writtenCalendarRecord({
        role: "owner",
        provider: "google",
        calendarId: "primary",
        eventId: "e",
        accountRef: "  ",
        accountEmail: "",
        connectionId: " ",
        providerConfigKey: ""
      })
    ).toMatchObject({ accountRef: null, accountEmail: null, connectionId: null, providerConfigKey: null });
  });

  it("merges, dedupes, and caps the stored list", () => {
    const records = mergeWrittenCalendars([
      { role: "booking", provider: "google", calendarId: "cal", eventId: "e1" },
      { role: "booking", provider: "google", calendarId: "cal", eventId: "e1" },
      null,
      { role: "owner", provider: "google", calendarId: "primary", eventId: "e2" },
      { role: "extra", provider: "", calendarId: "x", eventId: "e3" }
    ]);
    expect(records.map((row) => row.role)).toEqual(["booking", "owner"]);
    const many = Array.from({ length: 25 }, (_, i) => ({
      role: "extra" as const,
      provider: "google",
      calendarId: `c-${i}`,
      eventId: `e-${i}`
    }));
    expect(mergeWrittenCalendars(many)).toHaveLength(20);
  });
});
