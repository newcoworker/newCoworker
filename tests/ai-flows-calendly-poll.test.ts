/**
 * Calendly candidate-event fetcher for the AiFlow calendar-trigger poller
 * (src/lib/ai-flows/calendly-poll.ts): normalization, invitee context
 * (timezone/local-time/Q&A), mode windows, dedupe, overflow + enrichment
 * caps, and the not-connected contract.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

// Default (non-injected) user-URI cache deps: empty cache, no-op persist,
// existing tests keep probing /users/me exactly like before the cache landed.
vi.mock("@/lib/db/calendly-connections", () => ({
  getCalendlyConnectionUserUriById: vi.fn().mockResolvedValue(null),
  setCalendlyConnectionUserUri: vi.fn().mockResolvedValue(undefined)
}));

import {
  CALENDLY_CANCELED_SCAN_BACK_DAYS,
  CALENDLY_CANCELED_SCAN_FORWARD_DAYS,
  CALENDLY_CREATED_SCAN_BACK_DAYS,
  CALENDLY_CREATED_SCAN_DAYS,
  CALENDLY_END_MAX_EVENT_MINUTES,
  CALENDLY_INVITEE_FETCH_CAP,
  CALENDLY_POLL_PAGE_COUNT,
  applyInviteeContext,
  calendlyEventUuid,
  fetchCalendlyCandidateEvents,
  formatInviteeLocalTime,
  formatInviteeZoneLabel,
  normalizeCalendlyEvent
} from "@/lib/ai-flows/calendly-poll";
import type { CalendarEventInput } from "@/lib/ai-flows/trigger-eval";
import { CalendlyApiError } from "@/lib/calendly/client";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONN = {
  provider: "calendly" as const,
  providerConfigKey: "calendly-direct",
  connectionId: "cx-1"
};
const NOW = Date.parse("2026-07-16T12:00:00Z");
const USER_RES = { data: { resource: { uri: "https://api.calendly.com/users/U1" } } };

function rawEvent(uuid: string, overrides: Record<string, unknown> = {}) {
  return {
    uri: `https://api.calendly.com/scheduled_events/${uuid}`,
    name: "KYP Ads Free Strategy",
    status: "active",
    start_time: "2026-07-16T14:00:00Z",
    end_time: "2026-07-16T14:30:00Z",
    created_at: "2026-07-15T00:00:00Z",
    updated_at: "2026-07-15T00:00:00Z",
    ...overrides
  };
}

describe("calendlyEventUuid / normalizeCalendlyEvent", () => {
  it("extracts the bare uuid and normalizes to the poller shape", () => {
    expect(calendlyEventUuid("https://api.calendly.com/scheduled_events/EV1")).toBe("EV1");
    expect(calendlyEventUuid("EV2")).toBe("EV2");

    const ev = normalizeCalendlyEvent(rawEvent("EV1", { location: { join_url: "https://zoom.us/j/1" } }));
    expect(ev).toMatchObject({
      id: "EV1",
      title: "KYP Ads Free Strategy",
      location: "https://zoom.us/j/1",
      startIso: "2026-07-16T14:00:00Z",
      endIso: "2026-07-16T14:30:00Z",
      createdIso: "2026-07-15T00:00:00Z",
      updatedIso: "2026-07-15T00:00:00Z",
      cancelled: false,
      calendar: "primary"
    });
  });

  it("marks canceled events and covers every location arm", () => {
    expect(normalizeCalendlyEvent(rawEvent("EV1", { status: "canceled" }))?.cancelled).toBe(true);
    expect(
      normalizeCalendlyEvent(rawEvent("EV1", { location: { location: "123 Main St" } }))?.location
    ).toBe("123 Main St");
    expect(
      normalizeCalendlyEvent(rawEvent("EV1", { location: { type: "phone_call" } }))?.location
    ).toBe("phone_call");
    expect(normalizeCalendlyEvent(rawEvent("EV1", { location: {} }))?.location).toBeUndefined();
    expect(normalizeCalendlyEvent(rawEvent("EV1", { name: 7 }))?.title).toBe("");
  });

  it("rejects events without a usable uri", () => {
    expect(normalizeCalendlyEvent({ ...rawEvent("EV1"), uri: undefined })).toBeNull();
    expect(normalizeCalendlyEvent({ ...rawEvent("EV1"), uri: "" })).toBeNull();
    expect(
      normalizeCalendlyEvent({ ...rawEvent("EV1"), uri: "https://api.calendly.com/scheduled_events/" })
    ).toBeNull();
  });
});

describe("formatInviteeLocalTime", () => {
  it("renders the invitee's wall-clock start", () => {
    const out = formatInviteeLocalTime("2026-07-16T18:00:00Z", "America/Toronto");
    expect(out).toContain("2:00 PM");
    expect(out).toContain("July 16, 2026");
  });

  it("returns null for missing/unparseable inputs and bad timezones", () => {
    expect(formatInviteeLocalTime(undefined, "America/Toronto")).toBeNull();
    expect(formatInviteeLocalTime("2026-07-16T18:00:00Z", undefined)).toBeNull();
    expect(formatInviteeLocalTime("not-a-date", "America/Toronto")).toBeNull();
    expect(formatInviteeLocalTime("2026-07-16T18:00:00Z", "Fake/Zone")).toBeNull();
  });

  it("still carries NO zone of its own, so flows keep extracting a bare time", () => {
    // Load-bearing: KYP's extractor asks for "formatted like '10:00 AM'".
    // Appending a zone here would silently change that for every tenant,
    // which is why the label rides on its own line instead.
    const out = formatInviteeLocalTime("2026-08-05T13:00:00Z", "Europe/London")!;
    expect(out).toContain("2:00 PM");
    expect(out).not.toMatch(/GMT|BST|UTC|EDT|EST/);
  });
});

describe("formatInviteeZoneLabel", () => {
  it("labels a North American zone the way the rest of the platform does", () => {
    // July, so Toronto is on daylight time.
    expect(formatInviteeZoneLabel("2026-07-16T18:00:00Z", "America/Toronto")).toBe("EDT");
  });

  it("labels a non-North-American zone correctly rather than guessing", () => {
    // The Reem case (2026-08-05, Europe/London). The old flow field had no
    // correct answer available for this invitee and fell back to 'Eastern'.
    const label = formatInviteeZoneLabel("2026-08-05T13:00:00Z", "Europe/London");
    expect(label).toBe("GMT+1");
    expect(label).not.toMatch(/eastern/i);
  });

  it("tracks daylight saving rather than pinning one label per zone", () => {
    expect(formatInviteeZoneLabel("2026-01-15T18:00:00Z", "America/Toronto")).toBe("EST");
    expect(formatInviteeZoneLabel("2026-01-15T18:00:00Z", "Europe/London")).toBe("GMT");
  });

  it("returns null for missing/unparseable inputs and bad timezones", () => {
    expect(formatInviteeZoneLabel(undefined, "America/Toronto")).toBeNull();
    expect(formatInviteeZoneLabel("2026-07-16T18:00:00Z", undefined)).toBeNull();
    expect(formatInviteeZoneLabel("not-a-date", "America/Toronto")).toBeNull();
    expect(formatInviteeZoneLabel("2026-07-16T18:00:00Z", "Fake/Zone")).toBeNull();
  });
});

describe("applyInviteeContext", () => {
  function baseEvent(overrides: Partial<CalendarEventInput> = {}): CalendarEventInput {
    return {
      id: "EV1",
      title: "Call",
      startIso: "2026-07-16T18:00:00Z",
      calendar: "primary",
      ...overrides
    };
  }

  it("folds name/email/phone/timezone/local-time/links/Q&A into the event", () => {
    const ev = baseEvent();
    applyInviteeContext(ev, [
      {
        name: "Uday Nandam",
        email: "uday@example.com",
        timezone: "America/Toronto",
        text_reminder_number: "+15551230000",
        reschedule_url: "https://calendly.com/reschedulings/abc",
        cancel_url: "https://calendly.com/cancellations/abc",
        questions_and_answers: [
          { question: "What can we help you with?", answer: "Meta ads" },
          { question: "no answer" },
          { answer: "no question" }
        ]
      }
    ]);
    expect(ev.attendees).toEqual(["Uday Nandam <uday@example.com>"]);
    expect(ev.description).toContain("invitee name: Uday Nandam");
    expect(ev.description).toContain("invitee email: uday@example.com");
    expect(ev.description).toContain("invitee phone: +15551230000");
    expect(ev.description).toContain("invitee timezone: America/Toronto");
    expect(ev.description).toContain("starts (invitee local time): ");
    expect(ev.description).toContain("2:00 PM");
    expect(ev.description).toContain("reschedule link: https://calendly.com/reschedulings/abc");
    expect(ev.description).toContain("cancel link: https://calendly.com/cancellations/abc");
    expect(ev.description).toContain('answer "What can we help you with?": Meta ads');
  });

  it("appends to an existing description and handles partial identities", () => {
    const ev = baseEvent({ description: "existing" });
    applyInviteeContext(ev, [
      { email: "solo@example.com" },
      { name: "Name Only" },
      // No identity at all: contributes nothing but must not crash.
      {}
    ]);
    expect(ev.description).toMatch(/^existing\n/);
    expect(ev.attendees).toEqual(["solo@example.com", "Name Only"]);
  });

  it("omits the local-time line when the timezone can't render the start", () => {
    const ev = baseEvent({ startIso: undefined });
    applyInviteeContext(ev, [{ name: "T", timezone: "America/Toronto" }]);
    expect(ev.description).toContain("invitee timezone: America/Toronto");
    expect(ev.description).not.toContain("starts (invitee local time)");
  });

  it("surfaces a host-marked no-show and omits the line otherwise", () => {
    // Gate line for no-show recovery flows (condition: contains
    // "invitee no-show: yes" on an event_end trigger).
    const marked = baseEvent();
    applyInviteeContext(marked, [
      { name: "Ghosty", no_show: { uri: "https://api.calendly.com/invitee_no_shows/N1" } }
    ]);
    expect(marked.description).toContain("invitee no-show: yes");

    const unmarked = baseEvent();
    applyInviteeContext(unmarked, [{ name: "Showed Up", no_show: null }, { name: "Also Fine" }]);
    expect(unmarked.description).not.toContain("no-show");
  });

  it("skips canceled invitees on active events but keeps them on canceled events", () => {
    const active = baseEvent();
    applyInviteeContext(active, [{ name: "Ghost", email: "g@x.co", status: "canceled" }]);
    expect(active.attendees).toBeUndefined();
    expect(active.description).toBeUndefined();

    const canceled = baseEvent({ cancelled: true });
    applyInviteeContext(canceled, [{ name: "Ghost", email: "g@x.co", status: "canceled" }]);
    expect(canceled.attendees).toEqual(["Ghost <g@x.co>"]);
  });

  it("no-ops cleanly on an empty invitee list", () => {
    const ev = baseEvent();
    applyInviteeContext(ev, []);
    expect(ev.attendees).toBeUndefined();
    expect(ev.description).toBeUndefined();
  });
});

describe("fetchCalendlyCandidateEvents", () => {
  type Req = { endpoint: string; params?: Record<string, string> };

  function requestStub(handlers: {
    user?: unknown;
    events?: (req: Req) => unknown;
    invitees?: (uuid: string) => unknown;
  }) {
    const calls: Req[] = [];
    const fn = vi.fn(async (_biz: string, _conn: unknown, config: Req) => {
      calls.push(config);
      if (config.endpoint === "/users/me") {
        return handlers.user === null ? null : ((handlers.user ?? USER_RES) as { data: unknown });
      }
      if (config.endpoint === "/scheduled_events") {
        const out = handlers.events?.(config);
        return out === null ? null : ({ data: out ?? { collection: [] } } as { data: unknown });
      }
      const m = /scheduled_events\/([^/]+)\/invitees/.exec(config.endpoint);
      if (m) {
        const out = handlers.invitees?.(m[1]); // handlers may throw (Error or not)
        return out === null ? null : ({ data: out ?? { collection: [] } } as { data: unknown });
      }
      throw new Error(`unexpected endpoint ${config.endpoint}`);
    });
    return { fn, calls };
  }

  const START_DUE = rawEvent("DUE1", {
    start_time: new Date(NOW + 60 * 60_000).toISOString(),
    end_time: new Date(NOW + 90 * 60_000).toISOString()
  });

  it("lists the start window, due-filters, and enriches due events with invitees", async () => {
    const { fn, calls } = requestStub({
      events: () => ({ collection: [START_DUE, rawEvent("FAR1", { start_time: new Date(NOW + 300 * 60_000).toISOString() })] }),
      invitees: () => ({ collection: [{ name: "Uday", email: "u@x.co", timezone: "America/Toronto" }] })
    });
    const res = await fetchCalendlyCandidateEvents(
      {
        businessId: BIZ,
        conn: CONN,
        nowMs: NOW,
        windows: {
          createdScan: false,
          startHorizonMinutes: 185,
          endBackMinutes: null,
          canceledScan: false
        },
        dueFilter: (ev) => ev.id === "DUE1"
      },
      { request: fn }
    );
    expect(res.overflowed).toBe(false);
    expect(res.events.map((e) => e.id)).toEqual(["DUE1"]);
    expect(res.events[0].attendees).toEqual(["Uday <u@x.co>"]);
    expect(res.events[0].description).toContain("invitee timezone: America/Toronto");

    const listing = calls.find((c) => c.endpoint === "/scheduled_events");
    expect(listing?.params).toMatchObject({
      user: "https://api.calendly.com/users/U1",
      status: "active",
      sort: "start_time:asc",
      count: String(CALENDLY_POLL_PAGE_COUNT),
      min_start_time: new Date(NOW).toISOString(),
      max_start_time: new Date(NOW + 185 * 60_000).toISOString()
    });
    // Only the DUE event got an invitees call.
    const inviteeCalls = calls.filter((c) => c.endpoint.includes("/invitees"));
    expect(inviteeCalls).toHaveLength(1);
    expect(inviteeCalls[0].endpoint).toContain("DUE1");
  });

  it("queries the created/end/canceled windows with their documented bounds and dedupes across windows", async () => {
    const seenParams: Array<Record<string, string> | undefined> = [];
    const { fn } = requestStub({
      events: (req) => {
        seenParams.push(req.params);
        return { collection: [START_DUE] };
      }
    });
    const res = await fetchCalendlyCandidateEvents(
      {
        businessId: BIZ,
        conn: CONN,
        nowMs: NOW,
        windows: {
          createdScan: true,
          startHorizonMinutes: 65,
          endBackMinutes: 45,
          canceledScan: true
        },
        dueFilter: () => true
      },
      { request: fn }
    );
    // Same event listed by all four windows → one candidate.
    expect(res.events.map((e) => e.id)).toEqual(["DUE1"]);

    const day = 24 * 60 * 60_000;
    expect(seenParams[0]).toMatchObject({
      status: "active",
      // Reaches BACK too: a just-made booking whose start already passed
      // must still enter the created-mode candidate set (Google parity).
      min_start_time: new Date(NOW - CALENDLY_CREATED_SCAN_BACK_DAYS * day).toISOString(),
      max_start_time: new Date(NOW + CALENDLY_CREATED_SCAN_DAYS * day).toISOString()
    });
    expect(seenParams[1]).toMatchObject({
      max_start_time: new Date(NOW + 65 * 60_000).toISOString()
    });
    expect(seenParams[2]).toMatchObject({
      min_start_time: new Date(
        NOW - (45 + CALENDLY_END_MAX_EVENT_MINUTES) * 60_000
      ).toISOString(),
      max_start_time: new Date(NOW).toISOString()
    });
    expect(seenParams[3]).toMatchObject({
      status: "canceled",
      min_start_time: new Date(NOW - CALENDLY_CANCELED_SCAN_BACK_DAYS * day).toISOString(),
      max_start_time: new Date(NOW + CALENDLY_CANCELED_SCAN_FORWARD_DAYS * day).toISOString()
    });
  });

  it("throws calendly_token_rejected when the transport refuses (user probe and listing)", async () => {
    const refuseUser = requestStub({ user: null });
    await expect(
      fetchCalendlyCandidateEvents(
        {
          businessId: BIZ,
          conn: CONN,
          nowMs: NOW,
          windows: { createdScan: true, startHorizonMinutes: null, endBackMinutes: null, canceledScan: false },
          dueFilter: () => true
        },
        { request: refuseUser.fn }
      )
    ).rejects.toThrow("calendly_token_rejected");

    const emptyUser = requestStub({ user: { data: { resource: {} } } });
    await expect(
      fetchCalendlyCandidateEvents(
        {
          businessId: BIZ,
          conn: CONN,
          nowMs: NOW,
          windows: { createdScan: true, startHorizonMinutes: null, endBackMinutes: null, canceledScan: false },
          dueFilter: () => true
        },
        { request: emptyUser.fn }
      )
    ).rejects.toThrow("calendly_user_uri_unavailable");

    const refuseListing = requestStub({ events: () => null });
    await expect(
      fetchCalendlyCandidateEvents(
        {
          businessId: BIZ,
          conn: CONN,
          nowMs: NOW,
          windows: { createdScan: true, startHorizonMinutes: null, endBackMinutes: null, canceledScan: false },
          dueFilter: () => true
        },
        { request: refuseListing.fn }
      )
    ).rejects.toThrow("calendly_token_rejected");

    // Non-Error window failures are wrapped into a real Error on rethrow.
    const throwString = requestStub({
      events: () => {
        throw "calendly string blast";
      }
    });
    await expect(
      fetchCalendlyCandidateEvents(
        {
          businessId: BIZ,
          conn: CONN,
          nowMs: NOW,
          windows: { createdScan: true, startHorizonMinutes: null, endBackMinutes: null, canceledScan: false },
          dueFilter: () => true
        },
        { request: throwString.fn }
      )
    ).rejects.toThrow("calendly string blast");
  });

  it("prefers an earlier 503 over a later 401 when nothing was collected", async () => {
    let lists = 0;
    const fn = vi.fn(async (_biz: string, _conn: unknown, config: { endpoint: string }) => {
      if (config.endpoint === "/users/me") return USER_RES;
      lists += 1;
      if (lists === 1) throw new CalendlyApiError("request_failed", "Calendly API failed (503)", 503);
      return null;
    });
    await expect(
      fetchCalendlyCandidateEvents(
        {
          businessId: BIZ,
          conn: CONN,
          nowMs: NOW,
          windows: {
            createdScan: true, // pragma: allowlist secret
            startHorizonMinutes: 60,
            endBackMinutes: null,
            canceledScan: false
          },
          dueFilter: () => false
        },
        { request: fn }
      )
    ).rejects.toMatchObject({ code: "request_failed", status: 503 });
  });

  it("keeps earlier windows' events when a later window listing fails (per-window isolation)", async () => {
    // Bugbot Medium: a canceled-window refusal must not throw away the due
    // start-window events already collected this tick.
    let call = 0;
    const { fn } = requestStub({
      events: () => {
        call += 1;
        if (call === 1) return { collection: [START_DUE] };
        return null; // second window refused
      },
      invitees: () => ({ collection: [] })
    });
    const res = await fetchCalendlyCandidateEvents(
      {
        businessId: BIZ,
        conn: CONN,
        nowMs: NOW,
        windows: {
          createdScan: false,
          startHorizonMinutes: 120,
          endBackMinutes: null,
          canceledScan: true
        },
        dueFilter: () => true
      },
      { request: fn }
    );
    expect(res.events.map((e) => e.id)).toEqual(["DUE1"]);
  });

  it("flags overflow on a full page and tolerates malformed rows / missing collections", async () => {
    const fullPage = Array.from({ length: CALENDLY_POLL_PAGE_COUNT }, (_, i) =>
      rawEvent(`EV${i}`)
    );
    const { fn } = requestStub({
      events: (req) =>
        req.params?.status === "active"
          ? { collection: [...fullPage, { uri: "" }, { name: "no uri" }] }
          : {}
    });
    const res = await fetchCalendlyCandidateEvents(
      {
        businessId: BIZ,
        conn: CONN,
        nowMs: NOW,
        windows: { createdScan: true, startHorizonMinutes: null, endBackMinutes: null, canceledScan: true },
        dueFilter: () => false
      },
      { request: fn }
    );
    expect(res.overflowed).toBe(true);
    expect(res.events).toEqual([]);
  });

  it("caps invitee enrichment (overflow-flagged) and DEFERS refused/thrown/capped events to the next tick", async () => {
    // Bugbot High: firing an un-enriched event burns the per-occurrence
    // dedupe key, permanently locking the flow out of invitee context, so
    // failed/skipped enrichment withholds the event this tick instead.
    const many = Array.from({ length: CALENDLY_INVITEE_FETCH_CAP + 2 }, (_, i) =>
      rawEvent(`EV${i}`)
    );
    let inviteeCalls = 0;
    const { fn } = requestStub({
      events: () => ({ collection: many }),
      invitees: (uuid) => {
        inviteeCalls += 1;
        if (uuid === "EV0") return null; // transport refusal, deferred
        if (uuid === "EV1") throw new Error("calendly 500"); // thrown Error, deferred
        if (uuid === "EV2") throw "calendly string blast"; // thrown non-Error, deferred
        if (uuid === "EV3") return {}; // no collection = zero invitees, a SUCCESS, fires
        return { collection: [{ name: "I", email: "i@x.co" }] };
      }
    });
    const res = await fetchCalendlyCandidateEvents(
      {
        businessId: BIZ,
        conn: CONN,
        nowMs: NOW,
        windows: { createdScan: true, startHorizonMinutes: null, endBackMinutes: null, canceledScan: false },
        dueFilter: () => true
      },
      { request: fn }
    );
    expect(res.overflowed).toBe(true);
    expect(inviteeCalls).toBe(CALENDLY_INVITEE_FETCH_CAP);
    // 25 attempts: EV0/EV1/EV2 deferred; EV3..EV24 returned (22 events);
    // EV25/EV26 beyond the cap are deferred too.
    expect(res.events).toHaveLength(CALENDLY_INVITEE_FETCH_CAP - 3);
    expect(res.events.map((e) => e.id)).not.toContain("EV0");
    expect(res.events.map((e) => e.id)).not.toContain("EV25");
    expect(res.events[0].id).toBe("EV3");
    expect(res.events[0].attendees).toBeUndefined(); // zero invitees, still fires
    expect(res.events[1].attendees).toEqual(["I <i@x.co>"]);
  });

  it("prioritizes the soonest-starting due events for the enrichment cap (no reminder starvation)", async () => {
    // Bugbot Medium: created-due events stay due for their whole lookback
    // and re-occupy cap slots every tick, an imminent event_start reminder
    // listed after them must still win a slot.
    const laterStart = new Date(NOW + 10 * 24 * 60 * 60_000).toISOString();
    const crowd = Array.from({ length: CALENDLY_INVITEE_FETCH_CAP + 1 }, (_, i) =>
      rawEvent(`CROWD${i}`, { start_time: laterStart })
    );
    const imminent = rawEvent("SOON1", {
      start_time: new Date(NOW + 30 * 60_000).toISOString()
    });
    const noStart = rawEvent("NOSTART", { start_time: undefined });
    const { fn } = requestStub({
      // The imminent event is listed LAST; the unparseable-start one sorts last.
      events: () => ({ collection: [...crowd, noStart, imminent] }),
      invitees: () => ({ collection: [{ name: "I", email: "i@x.co" }] })
    });
    const res = await fetchCalendlyCandidateEvents(
      {
        businessId: BIZ,
        conn: CONN,
        nowMs: NOW,
        windows: { createdScan: true, startHorizonMinutes: null, endBackMinutes: null, canceledScan: false },
        dueFilter: () => true
      },
      { request: fn }
    );
    expect(res.overflowed).toBe(true);
    expect(res.events[0].id).toBe("SOON1");
    expect(res.events.map((e) => e.id)).not.toContain("NOSTART");
  });
});

describe("user-URI cache", () => {
  type Req = { endpoint: string; params?: Record<string, string> };

  function requestSpy() {
    const calls: Req[] = [];
    const fn = vi.fn(async (_biz: string, _conn: unknown, config: Req) => {
      calls.push(config);
      if (config.endpoint === "/users/me") return USER_RES as { data: unknown };
      if (config.endpoint === "/scheduled_events") return { data: { collection: [] } };
      return { data: { collection: [] } };
    });
    return { fn, calls };
  }

  const WINDOWS = {
    createdScan: true,
    startHorizonMinutes: null,
    endBackMinutes: null,
    canceledScan: false
  };

  it("a cached URI skips the /users/me probe and never re-persists", async () => {
    const { fn, calls } = requestSpy();
    const getCachedUserUri = vi.fn().mockResolvedValue("https://api.calendly.com/users/CACHED");
    const persistUserUri = vi.fn();
    await fetchCalendlyCandidateEvents(
      { businessId: BIZ, conn: CONN, nowMs: NOW, windows: WINDOWS, dueFilter: () => false },
      { request: fn, getCachedUserUri, persistUserUri }
    );
    expect(calls.some((c) => c.endpoint === "/users/me")).toBe(false);
    expect(persistUserUri).not.toHaveBeenCalled();
    const listing = calls.find((c) => c.endpoint === "/scheduled_events");
    expect(listing?.params?.user).toBe("https://api.calendly.com/users/CACHED");
  });

  it("a cache miss probes /users/me and persists the resolved URI", async () => {
    const { fn, calls } = requestSpy();
    const getCachedUserUri = vi.fn().mockResolvedValue(null);
    const persistUserUri = vi.fn().mockResolvedValue(undefined);
    await fetchCalendlyCandidateEvents(
      { businessId: BIZ, conn: CONN, nowMs: NOW, windows: WINDOWS, dueFilter: () => false },
      { request: fn, getCachedUserUri, persistUserUri }
    );
    expect(calls.some((c) => c.endpoint === "/users/me")).toBe(true);
    // The cache is keyed by the CONNECTION row id (multi-account).
    expect(persistUserUri).toHaveBeenCalledWith(CONN.connectionId, "https://api.calendly.com/users/U1");
  });

  it("a cache read failure degrades to the probe; a persist failure is tolerated (Error and non-Error)", async () => {
    const { fn, calls } = requestSpy();
    const getCachedUserUri = vi.fn().mockRejectedValue(new Error("cache read down"));
    const persistUserUri = vi.fn().mockRejectedValue("cache write down");
    const res = await fetchCalendlyCandidateEvents(
      { businessId: BIZ, conn: CONN, nowMs: NOW, windows: WINDOWS, dueFilter: () => false },
      { request: fn, getCachedUserUri, persistUserUri }
    );
    expect(res.events).toEqual([]);
    expect(calls.some((c) => c.endpoint === "/users/me")).toBe(true);
    expect(persistUserUri).toHaveBeenCalled();

    // Flipped failure shapes: non-Error cache read, Error persist.
    const again = requestSpy();
    const res2 = await fetchCalendlyCandidateEvents(
      { businessId: BIZ, conn: CONN, nowMs: NOW, windows: WINDOWS, dueFilter: () => false },
      {
        request: again.fn,
        getCachedUserUri: vi.fn().mockRejectedValue("string cache failure"),
        persistUserUri: vi.fn().mockRejectedValue(new Error("write down"))
      }
    );
    expect(res2.events).toEqual([]);
    expect(again.calls.some((c) => c.endpoint === "/users/me")).toBe(true);
  });

  it("Nango-OAuth Calendly connections (no direct row) never touch the cache", async () => {
    const { fn, calls } = requestSpy();
    const getCachedUserUri = vi.fn();
    const persistUserUri = vi.fn();
    await fetchCalendlyCandidateEvents(
      {
        businessId: BIZ,
        conn: { provider: "calendly" as const, providerConfigKey: "calendly", connectionId: "cx-2" },
        nowMs: NOW,
        windows: WINDOWS,
        dueFilter: () => false
      },
      { request: fn, getCachedUserUri, persistUserUri }
    );
    expect(getCachedUserUri).not.toHaveBeenCalled();
    expect(persistUserUri).not.toHaveBeenCalled();
    expect(calls.some((c) => c.endpoint === "/users/me")).toBe(true);
  });
});
