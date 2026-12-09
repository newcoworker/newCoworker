/**
 * Permanent Calendly rejection: flip needs_reauth, email once then once more
 * after a day, stamp last_healthy_at, never flag a sibling healthy account.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));
vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: vi.fn()
}));
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/db/businesses", () => ({
  getBusinessTimezone: vi.fn(async () => "America/Phoenix")
}));
vi.mock("@/lib/db/calendly-connections", () => ({
  calendlyCalendarPauseState: vi.fn(),
  getCalendlyConnectionById: vi.fn()
}));
vi.mock("@/lib/voice-tools/connections", () => ({
  resolveCalendarConnection: vi.fn()
}));

import {
  calendlyDashboardPauseCopy,
  listCalendlyReauthBannerState,
  markCalendlyConnectionNeedsReauth,
  noteCalendlyTransientFailure,
  probeFlaggedCalendlyConnections,
  processCalendlyReauthReminders,
  stampCalendlyConnectionHealthy
} from "@/lib/calendly/reauth";
import { getCalendlyConnectionById } from "@/lib/db/calendly-connections";
import { CalendlyApiError } from "@/lib/calendly/client";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { recordSystemLog } from "@/lib/db/system-logs";
import { logger } from "@/lib/logger";
import { getBusinessTimezone } from "@/lib/db/businesses";
import { calendlyCalendarPauseState } from "@/lib/db/calendly-connections";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONN_A = "aaaaaaaa-1111-4111-8111-111111111111";
const CONN_B = "bbbbbbbb-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-09-17T02:11:00.000Z");
const CALENDLY_REAUTH_KIND = "calendly_needs_reauth";
const CALENDLY_REAUTH_MAX_EMAILS = 2;
const CALENDLY_REAUTH_REMINDER_MS = 24 * 60 * 60 * 1000;

type Chain = {
  select: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  eq: ReturnType<typeof vi.fn>;
  lt: ReturnType<typeof vi.fn>;
  or: ReturnType<typeof vi.fn>;
  order: ReturnType<typeof vi.fn>;
  limit: ReturnType<typeof vi.fn>;
  maybeSingle: ReturnType<typeof vi.fn>;
};

function chain(): Chain & PromiseLike<unknown> {
  const c = {
    select: vi.fn(() => c),
    update: vi.fn(() => c),
    eq: vi.fn(() => c),
    is: vi.fn(() => c),
    lt: vi.fn(() => c),
    or: vi.fn(() => c),
    order: vi.fn(() => c),
    limit: vi.fn(),
    maybeSingle: vi.fn(),
    then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve)
  };
  return c as never;
}

function makeDb(handler: (table: string) => Chain) {
  return { from: vi.fn((table: string) => handler(table)) } as never;
}

function row(over: Record<string, unknown> = {}) {
  return {
    id: CONN_A,
    business_id: BIZ,
    account_name: "James Lee",
    account_email: "james@kyp.test",
    last_healthy_at: "2026-09-16T12:01:00.000Z",
    reauth_email_count: 0,
    reauth_email_last_sent_at: null,
    needs_reauth: false,
    auth_reject_count: null,
    auth_reject_first_at: null,
    auth_reject_last_at: null,
    transient_failure_at: null,
    reauth_probe_at: null,
    ...over
  };
}

/** Two prior 401s, 16 minutes already elapsed: the next rejection flips. */
function readyRow(over: Record<string, unknown> = {}) {
  return row({
    auth_reject_count: 2,
    auth_reject_first_at: new Date(NOW - 16 * 60 * 1000).toISOString(),
    auth_reject_last_at: new Date(NOW - 8 * 60 * 1000).toISOString(),
    ...over
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(dispatchUrgentNotification).mockResolvedValue({
    results: [{ channel: "email", status: "sent", notificationId: "n1" }]
  } as never);
});

describe("markCalendlyConnectionNeedsReauth", () => {
  it("flips the row, emails once, and does not touch a second account", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: readyRow(), error: null });
    const write = chain();
    write.maybeSingle
      .mockResolvedValueOnce({ data: row({ needs_reauth: true }), error: null })
      .mockResolvedValueOnce({ data: { id: CONN_A }, error: null });
    const db = makeDb((table) => {
      expect(table).toBe("calendly_connections");
      return read.maybeSingle.mock.calls.length === 0 ? read : write;
    });
    // First from() is the read, subsequent are the update + email stamp.
    let calls = 0;
    const sequenced = {
      from: vi.fn(() => {
        calls += 1;
        return calls === 1 ? read : write;
      })
    } as never;

    const result = await markCalendlyConnectionNeedsReauth(CONN_A, {
      client: sequenced,
      now: () => NOW
    });
    expect(result).toEqual({ flipped: true, emailed: true });
    expect(write.update).toHaveBeenCalledWith(
      expect.objectContaining({ needs_reauth: true })
    );
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
    const dispatched = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(dispatched.kind).toBe(CALENDLY_REAUTH_KIND);
    expect(dispatched.ctaPath).toContain(CONN_A);
    expect(dispatched.summary).toContain("James Lee");
    expect(dispatched.emailTemplate?.("en").subject).toBe("Calendly needs a reconnect");
    expect(dispatched.emailTemplate?.("en").body).toContain("5:01 AM");
    expect(dispatched.emailTemplate?.("en").body.toLowerCase()).not.toContain("token rejected");
    expect(dispatched.emailTemplate?.("es").body).toContain("5:01");
    expect(getBusinessTimezone).toHaveBeenCalledWith(BIZ);
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "calendly_connection_needs_reauth",
        businessId: BIZ
      })
    );
    expect(write.update).toHaveBeenCalledWith(
      expect.objectContaining({ reauth_email_count: 1 })
    );
    expect(write.eq).not.toHaveBeenCalledWith("id", CONN_B);
  });

  it("is a no-op (no second email) when the row is already flagged", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({
      data: row({ needs_reauth: true, reauth_email_count: 1 }),
      error: null
    });
    const result = await markCalendlyConnectionNeedsReauth(CONN_A, {
      client: makeDb(() => read),
      now: () => NOW
    });
    expect(result).toEqual({ flipped: false, emailed: false });
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("returns flipped:false when the row is gone", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(
      await markCalendlyConnectionNeedsReauth(CONN_A, { client: makeDb(() => read) })
    ).toEqual({ flipped: false, emailed: false });
  });

  it("throws on a read error", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: null, error: { message: "boom" } });
    await expect(
      markCalendlyConnectionNeedsReauth(CONN_A, { client: makeDb(() => read) })
    ).rejects.toThrow("markCalendlyConnectionNeedsReauth: boom");
  });

  it("throws on a flip write error", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: readyRow(), error: null });
    const write = chain();
    write.maybeSingle.mockResolvedValue({ data: null, error: { message: "locked" } });
    let n = 0;
    const db = { from: vi.fn(() => ((n += 1) === 1 ? read : write)) } as never;
    await expect(markCalendlyConnectionNeedsReauth(CONN_A, { client: db })).rejects.toThrow(
      "markCalendlyConnectionNeedsReauth: locked"
    );
  });

  it("treats a lost flip race as already flagged", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: readyRow(), error: null });
    const write = chain();
    write.maybeSingle.mockResolvedValue({ data: null, error: null });
    let n = 0;
    const db = { from: vi.fn(() => ((n += 1) === 1 ? read : write)) } as never;
    expect(await markCalendlyConnectionNeedsReauth(CONN_A, { client: db })).toEqual({
      flipped: false,
      emailed: false
    });
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("does not increment the email count when dispatch throws", async () => {
    vi.mocked(dispatchUrgentNotification).mockRejectedValueOnce(new Error("resend down"));
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: readyRow(), error: null });
    const write = chain();
    write.maybeSingle.mockResolvedValue({ data: row({ needs_reauth: true }), error: null });
    let n = 0;
    const db = { from: vi.fn(() => ((n += 1) === 1 ? read : write)) } as never;
    const result = await markCalendlyConnectionNeedsReauth(CONN_A, { client: db, now: () => NOW });
    expect(result).toEqual({ flipped: true, emailed: false });
    expect(logger.warn).toHaveBeenCalled();
    expect(write.update.mock.calls.some((c) => "reauth_email_count" in (c[0] as object))).toBe(
      false
    );
  });

  it("skips the first email when the row already hit the cap (belt)", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: readyRow(), error: null });
    const write = chain();
    write.maybeSingle.mockResolvedValue({
      data: row({ needs_reauth: true, reauth_email_count: CALENDLY_REAUTH_MAX_EMAILS }),
      error: null
    });
    let n = 0;
    const db = { from: vi.fn(() => ((n += 1) === 1 ? read : write)) } as never;
    const result = await markCalendlyConnectionNeedsReauth(CONN_A, { client: db, now: () => NOW });
    expect(result).toEqual({ flipped: true, emailed: false });
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("throws when the email-count stamp matches zero rows", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: readyRow(), error: null });
    const write = chain();
    write.maybeSingle
      .mockResolvedValueOnce({ data: row({ needs_reauth: true }), error: null })
      .mockResolvedValueOnce({ data: null, error: null });
    let n = 0;
    const db = { from: vi.fn(() => ((n += 1) === 1 ? read : write)) } as never;
    await expect(
      markCalendlyConnectionNeedsReauth(CONN_A, { client: db, now: () => NOW })
    ).rejects.toThrow("stampCalendlyReauthEmail: no row updated");
  });

  it("throws when the email-count stamp errors", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: readyRow(), error: null });
    const write = chain();
    write.maybeSingle
      .mockResolvedValueOnce({ data: row({ needs_reauth: true }), error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "stamp fail" } });
    let n = 0;
    const db = { from: vi.fn(() => ((n += 1) === 1 ? read : write)) } as never;
    await expect(
      markCalendlyConnectionNeedsReauth(CONN_A, { client: db, now: () => NOW })
    ).rejects.toThrow("stampCalendlyReauthEmail: stamp fail");
  });

  it("resolves the service client when none is injected", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: null, error: null });
    defaultClientSpy.mockReturnValue(makeDb(() => read));
    expect(await markCalendlyConnectionNeedsReauth(CONN_A)).toEqual({
      flipped: false,
      emailed: false
    });
  });
});

describe("stampCalendlyConnectionHealthy", () => {
  it("stamps last_healthy_at only on a row that is not flagged", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: { id: CONN_A }, error: null });
    await stampCalendlyConnectionHealthy(CONN_A, { client: makeDb(() => c), now: () => NOW });
    expect(c.update).toHaveBeenCalledWith(
      expect.objectContaining({
        last_healthy_at: new Date(NOW).toISOString(),
        auth_reject_count: 0,
        auth_reject_first_at: null,
        auth_reject_last_at: null,
        transient_failure_at: null
      })
    );
    expect(c.eq).toHaveBeenCalledWith("id", CONN_A);
    expect(c.eq).toHaveBeenCalledWith("needs_reauth", false);
  });

  it("is a no-op when the row is flagged or gone", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    await stampCalendlyConnectionHealthy(CONN_A, { client: makeDb(() => c), now: () => NOW });
  });

  it("throws on a write error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: { message: "down" } });
    await expect(
      stampCalendlyConnectionHealthy(CONN_A, { client: makeDb(() => c) })
    ).rejects.toThrow("stampCalendlyConnectionHealthy: down");
  });

  it("resolves the service client when none is injected", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    defaultClientSpy.mockReturnValue(makeDb(() => c));
    await stampCalendlyConnectionHealthy(CONN_A);
  });
});

describe("processCalendlyReauthReminders", () => {
  it("sends the day-later reminder, then never a third", async () => {
    const list = chain();
    list.limit.mockResolvedValue({
      data: [
        row({
          needs_reauth: true,
          reauth_email_count: 1,
          reauth_email_last_sent_at: new Date(NOW - CALENDLY_REAUTH_REMINDER_MS - 1000).toISOString()
        })
      ],
      error: null
    });
    const stamp = chain();
    stamp.maybeSingle.mockResolvedValue({ data: { id: CONN_A }, error: null });
    let n = 0;
    const db = { from: vi.fn(() => ((n += 1) === 1 ? list : stamp)) } as never;
    const first = await processCalendlyReauthReminders({ client: db, now: () => NOW });
    expect(first).toEqual({ considered: 1, emailed: 1 });
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
    expect(stamp.update).toHaveBeenCalledWith(expect.objectContaining({ reauth_email_count: 2 }));
    expect(list.or).toHaveBeenCalledWith(
      expect.stringMatching(/reauth_email_last_sent_at\.lt\."20/)
    );

    // A later tick listing a count=2 row is filtered by the query (lt 2).
    list.limit.mockResolvedValue({ data: [], error: null });
    const later = await processCalendlyReauthReminders({
      client: { from: vi.fn(() => list) } as never,
      now: () => NOW + CALENDLY_REAUTH_REMINDER_MS
    });
    expect(later).toEqual({ considered: 0, emailed: 0 });
  });

  it("does not send the reminder before 24 hours", async () => {
    const list = chain();
    list.limit.mockResolvedValue({
      data: [
        row({
          needs_reauth: true,
          reauth_email_count: 1,
          reauth_email_last_sent_at: new Date(NOW - 23 * 60 * 60 * 1000).toISOString()
        })
      ],
      error: null
    });
    const result = await processCalendlyReauthReminders({
      client: { from: vi.fn(() => list) } as never,
      now: () => NOW
    });
    expect(result.emailed).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("retries the first email when the flip send never landed (count 0)", async () => {
    const list = chain();
    list.limit.mockResolvedValue({
      data: [row({ needs_reauth: true, reauth_email_count: 0, reauth_email_last_sent_at: null })],
      error: null
    });
    const stamp = chain();
    stamp.maybeSingle.mockResolvedValue({ data: { id: CONN_A }, error: null });
    let n = 0;
    const db = { from: vi.fn(() => ((n += 1) === 1 ? list : stamp)) } as never;
    const result = await processCalendlyReauthReminders({ client: db, now: () => NOW });
    expect(result.emailed).toBe(1);
    expect(stamp.update).toHaveBeenCalledWith(expect.objectContaining({ reauth_email_count: 1 }));
  });

  it("treats a garbage last_sent_at as due (null-count first email too)", async () => {
    const list = chain();
    list.limit.mockResolvedValue({
      data: [
        row({
          needs_reauth: true,
          reauth_email_count: 1,
          reauth_email_last_sent_at: "not-a-date"
        })
      ],
      error: null
    });
    const stamp = chain();
    stamp.maybeSingle.mockResolvedValue({ data: { id: CONN_A }, error: null });
    let n = 0;
    const db = { from: vi.fn(() => ((n += 1) === 1 ? list : stamp)) } as never;
    const result = await processCalendlyReauthReminders({ client: db, now: () => NOW });
    expect(result.emailed).toBe(1);
  });

  it("skips a listed row already at the cap and a send that fails", async () => {
    const list = chain();
    list.limit.mockResolvedValue({
      data: [
        row({ id: CONN_B, needs_reauth: true, reauth_email_count: 2 }),
        row({ needs_reauth: true, reauth_email_count: 0 })
      ],
      error: null
    });
    vi.mocked(dispatchUrgentNotification).mockResolvedValueOnce({ results: [] } as never);
    const result = await processCalendlyReauthReminders({
      client: { from: vi.fn(() => list) } as never,
      now: () => NOW
    });
    expect(result).toEqual({ considered: 2, emailed: 0 });
  });

  it("throws on a list error", async () => {
    const list = chain();
    list.limit.mockResolvedValue({ data: null, error: { message: "boom" } });
    await expect(
      processCalendlyReauthReminders({ client: { from: vi.fn(() => list) } as never })
    ).rejects.toThrow("processCalendlyReauthReminders: boom");
  });

  it("null-coalesces an empty list and uses the default client", async () => {
    const list = chain();
    list.limit.mockResolvedValue({ data: null, error: null });
    defaultClientSpy.mockReturnValue({ from: vi.fn(() => list) });
    expect(await processCalendlyReauthReminders({ now: () => NOW })).toEqual({
      considered: 0,
      emailed: 0
    });
  });
});

describe("listCalendlyReauthBannerState", () => {
  it("returns banner payloads for every flagged connection", async () => {
    const c = chain();
    c.limit.mockResolvedValue({
      data: [row({ needs_reauth: true })],
      error: null
    });
    const banners = await listCalendlyReauthBannerState(BIZ, makeDb(() => c));
    expect(banners).toHaveLength(1);
    expect(banners[0].accountLabel).toBe("James Lee");
    expect(banners[0].reconnectPath).toContain(CONN_A);
    expect(banners[0].lastHealthyAt).toBe("2026-09-16T12:01:00.000Z");
    expect(c.eq).toHaveBeenCalledWith("business_id", BIZ);
    expect(c.eq).toHaveBeenCalledWith("needs_reauth", true);
  });

  it("empty data is an empty list; errors throw; default client works", async () => {
    const empty = chain();
    empty.limit.mockResolvedValue({ data: null, error: null });
    expect(await listCalendlyReauthBannerState(BIZ, makeDb(() => empty))).toEqual([]);

    const boom = chain();
    boom.limit.mockResolvedValue({ data: null, error: { message: "nope" } });
    await expect(listCalendlyReauthBannerState(BIZ, makeDb(() => boom))).rejects.toThrow(
      "listCalendlyReauthBannerState: nope"
    );

    defaultClientSpy.mockReturnValue(makeDb(() => empty));
    expect(await listCalendlyReauthBannerState(BIZ)).toEqual([]);
  });
});

describe("reauth email timezone", () => {
  async function flipAndDispatch(over: {
    getTimezone?: (businessId: string) => Promise<string | null>;
  }) {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: readyRow(), error: null });
    const write = chain();
    write.maybeSingle
      .mockResolvedValueOnce({ data: row({ needs_reauth: true }), error: null })
      .mockResolvedValueOnce({ data: { id: CONN_A }, error: null });
    let n = 0;
    const db = { from: vi.fn(() => ((n += 1) === 1 ? read : write)) } as never;
    await markCalendlyConnectionNeedsReauth(CONN_A, {
      client: db,
      now: () => NOW,
      getTimezone: over.getTimezone
    });
    return vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
  }

  it("falls back to UTC when the business timezone is missing", async () => {
    const dispatched = await flipAndDispatch({ getTimezone: async () => null });
    expect(dispatched.emailTemplate?.("en").body).toContain("12:01 PM");
  });

  it("falls back to UTC when the timezone lookup throws or is blank", async () => {
    const thrown = await flipAndDispatch({
      getTimezone: async () => {
        throw new Error("timezone down");
      }
    });
    expect(thrown.emailTemplate?.("en").body).toContain("12:01 PM");

    vi.mocked(dispatchUrgentNotification).mockClear();
    const blank = await flipAndDispatch({ getTimezone: async () => "  " });
    expect(blank.emailTemplate?.("en").body).toContain("12:01 PM");
  });
});

describe("calendlyDashboardPauseCopy", () => {
  const paused = "Paused until Calendly is reconnected.";

  it("shows the pause only when Calendly is the resolved calendar (or none)", async () => {
    expect(
      await calendlyDashboardPauseCopy(BIZ, {
        pauseState: async () => ({ pausedCopy: paused, needingReauth: [] }),
        resolveCalendar: async () =>
          ({ provider: "calendly", providerConfigKey: "calendly-direct", connectionId: CONN_A })
      })
    ).toBe(paused);
    expect(
      await calendlyDashboardPauseCopy(BIZ, {
        pauseState: async () => ({ pausedCopy: paused, needingReauth: [] }),
        resolveCalendar: async () => null
      })
    ).toBe(paused);
    expect(
      await calendlyDashboardPauseCopy(BIZ, {
        pauseState: async () => ({ pausedCopy: paused, needingReauth: [] }),
        resolveCalendar: async () =>
          ({ provider: "google", providerConfigKey: "google-calendar", connectionId: "g1" })
      })
    ).toBeNull();
  });

  it("uses the default pause-state and calendar resolvers", async () => {
    vi.mocked(calendlyCalendarPauseState).mockResolvedValue({
      pausedCopy: paused,
      needingReauth: []
    } as never);
    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "v1"
    } as never);
    expect(await calendlyDashboardPauseCopy(BIZ)).toBeNull();
    expect(calendlyCalendarPauseState).toHaveBeenCalledWith(BIZ);
    expect(resolveCalendarConnection).toHaveBeenCalledWith(BIZ);
  });
});

/**
 * In-memory calendly_connections row. Enough of the query builder for the
 * streak and the recovery probe: select/eq/limit and update/eq/maybeSingle.
 */
function memoryConnections(initial: Record<string, unknown>) {
  const row: Record<string, unknown> = { ...initial };
  let failUpdate: { message: string } | null = null;
  let missUpdate = false;
  let afterRead: (() => void) | null = null;
  const db = {
    from(table: string) {
      if (table !== "calendly_connections") throw new Error(`unexpected table ${table}`);
      const filters: Array<(current: Record<string, unknown>) => boolean> = [];
      let patch: Record<string, unknown> | null = null;
      const matches = () => filters.every((fn) => fn(row));
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      chain.select = self;
      chain.order = self;
      chain.eq = (col: string, val: unknown) => {
        filters.push((current) => current[col] === val);
        return chain;
      };
      chain.is = (col: string, val: unknown) => {
        filters.push((current) => current[col] === val);
        return chain;
      };
      chain.update = (next: Record<string, unknown>) => {
        patch = next;
        return chain;
      };
      chain.limit = () => Promise.resolve({ data: matches() ? [{ ...row }] : [], error: null });
      chain.maybeSingle = () => {
        if (patch && failUpdate) {
          const error = failUpdate;
          failUpdate = null;
          return Promise.resolve({ data: null, error });
        }
        if (patch && missUpdate) {
          missUpdate = false;
          return Promise.resolve({ data: null, error: null });
        }
        if (patch) {
          if (!matches()) return Promise.resolve({ data: null, error: null });
          Object.assign(row, patch);
          return Promise.resolve({ data: { ...row }, error: null });
        }
        const data = matches() ? { ...row } : null;
        if (afterRead) {
          const fn = afterRead;
          afterRead = null;
          fn();
        }
        return Promise.resolve({ data, error: null });
      };
      return chain;
    }
  };
  return {
    db: db as never,
    row,
    failNextUpdate(message: string) {
      failUpdate = { message };
    },
    missNextUpdate() {
      missUpdate = true; // pragma: allowlist secret
    },
    afterNextRead(fn: () => void) {
      afterRead = fn;
    }
  };
}

describe("calendly auth-rejection streak", () => {
  const fresh = () =>
    row({
      auth_reject_count: null,
      auth_reject_first_at: null,
      auth_reject_last_at: null,
      transient_failure_at: null
    });

  it("does not flip on a 503 burst with interleaved 401s", async () => {
    const mem = memoryConnections(fresh());
    const t0 = NOW;
    const minute = 60_000;
    const note = (at: number) =>
      noteCalendlyTransientFailure(CONN_A, { client: mem.db, now: () => t0 + at });
    const reject = (at: number) =>
      markCalendlyConnectionNeedsReauth(CONN_A, { client: mem.db, now: () => t0 + at });

    // Outage shape from KYP, Dec 8: 503s with a 401 in the middle, then more
    // 503s. A 403 with an outage body never reaches this function (the client
    // throws it as transient). Spread the 401s past 15 minutes anyway.
    await note(0);
    expect((await reject(1 * minute)).flipped).toBe(false);
    await note(2 * minute);
    expect((await reject(10 * minute)).flipped).toBe(false);
    await note(11 * minute);
    expect((await reject(20 * minute)).flipped).toBe(false);
    await note(21 * minute);
    expect((await reject(30 * minute)).flipped).toBe(false);

    expect(mem.row.needs_reauth).toBe(false);
    expect(mem.row.auth_reject_count).toBe(1);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("flips on 3 rejections spread across 15 minutes when nothing transient landed", async () => {
    const mem = memoryConnections(fresh());
    const t0 = NOW;
    const step = 8 * 60_000;
    const first = await markCalendlyConnectionNeedsReauth(CONN_A, {
      client: mem.db,
      now: () => t0
    });
    const second = await markCalendlyConnectionNeedsReauth(CONN_A, {
      client: mem.db,
      now: () => t0 + step
    });
    expect(first.flipped).toBe(false);
    expect(second.flipped).toBe(false);
    expect(mem.row.needs_reauth).toBe(false);
    expect(mem.row.auth_reject_count).toBe(2);

    const third = await markCalendlyConnectionNeedsReauth(CONN_A, {
      client: mem.db,
      now: () => t0 + 15 * 60_000
    });
    expect(third).toEqual({ flipped: true, emailed: true }); // pragma: allowlist secret
    expect(mem.row.needs_reauth).toBe(true); // pragma: allowlist secret
    expect(mem.row.auth_reject_count).toBe(3);
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
  });

  it("does not flip when 3 rejections land inside 15 minutes", async () => {
    const mem = memoryConnections(fresh());
    const t0 = NOW;
    for (const at of [0, 5 * 60_000, 14 * 60_000]) {
      const result = await markCalendlyConnectionNeedsReauth(CONN_A, {
        client: mem.db,
        now: () => t0 + at
      });
      expect(result.flipped).toBe(false);
    }
    expect(mem.row.needs_reauth).toBe(false);
    expect(mem.row.auth_reject_count).toBe(3);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("does not write a stale streak over a concurrent outage reset", async () => {
    const mem = memoryConnections(
      row({
        auth_reject_count: 2,
        auth_reject_first_at: new Date(NOW - 20 * 60_000).toISOString(),
        auth_reject_last_at: new Date(NOW - 10 * 60_000).toISOString(),
        transient_failure_at: null
      })
    );
    mem.afterNextRead(() => {
      mem.row.auth_reject_count = 0;
      mem.row.auth_reject_first_at = null;
      mem.row.transient_failure_at = new Date(NOW).toISOString();
    });
    const result = await markCalendlyConnectionNeedsReauth(CONN_A, {
      client: mem.db,
      now: () => NOW
    });
    expect(result).toEqual({ flipped: false, emailed: false });
    expect(mem.row.needs_reauth).toBe(false);
    expect(mem.row.auth_reject_count).toBe(0);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("resets a streak when a transient failure is already inside the window", async () => {
    const mem = memoryConnections(
      row({
        auth_reject_count: 2,
        auth_reject_first_at: new Date(NOW - 20 * 60_000).toISOString(),
        auth_reject_last_at: new Date(NOW - 10 * 60_000).toISOString(),
        transient_failure_at: new Date(NOW - 60_000).toISOString()
      })
    );
    const result = await markCalendlyConnectionNeedsReauth(CONN_A, {
      client: mem.db,
      now: () => NOW
    });
    expect(result.flipped).toBe(false);
    expect(mem.row.auth_reject_count).toBe(1);
    expect(mem.row.auth_reject_first_at).toBe(new Date(NOW).toISOString());
    expect(mem.row.needs_reauth).toBe(false);
  });

  it("keeps a streak when the transient failure is older than the first rejection", async () => {
    const firstAt = new Date(NOW - 10 * 60_000).toISOString();
    const mem = memoryConnections(
      row({
        auth_reject_count: 2,
        auth_reject_first_at: firstAt,
        transient_failure_at: new Date(NOW - 30 * 60_000).toISOString()
      })
    );
    const result = await markCalendlyConnectionNeedsReauth(CONN_A, {
      client: mem.db,
      now: () => NOW
    });
    expect(result.flipped).toBe(false);
    expect(mem.row.auth_reject_count).toBe(3);
    expect(mem.row.auth_reject_first_at).toBe(firstAt);
  });

  it("treats a non-numeric count and an unparseable first stamp as a new streak", async () => {
    // NaN is not a value the integer column can hold, and it does not compare
    // equal to itself, so the compare-and-swap refuses the write.
    const nan = memoryConnections(row({ auth_reject_count: Number.NaN, auth_reject_first_at: "nope" }));
    expect(
      (await markCalendlyConnectionNeedsReauth(CONN_A, { client: nan.db, now: () => NOW })).flipped
    ).toBe(false);
    expect(nan.row.auth_reject_count).toBeNaN();

    const zero = memoryConnections(
      row({ auth_reject_count: 0, auth_reject_first_at: new Date(NOW - 60 * 60_000).toISOString() })
    );
    expect(
      (await markCalendlyConnectionNeedsReauth(CONN_A, { client: zero.db, now: () => NOW })).flipped
    ).toBe(false);
    expect(zero.row.auth_reject_first_at).toBe(new Date(NOW).toISOString());

    const unparsedFirst = memoryConnections(
      row({ auth_reject_count: 2, auth_reject_first_at: "not-a-date" })
    );
    expect(
      (
        await markCalendlyConnectionNeedsReauth(CONN_A, {
          client: unparsedFirst.db,
          now: () => NOW
        })
      ).flipped
    ).toBe(false);
    expect(unparsedFirst.row.auth_reject_count).toBe(3);
    expect(unparsedFirst.row.needs_reauth).toBe(false);

    const missingFirst = memoryConnections(row({ auth_reject_count: 2, auth_reject_first_at: null }));
    expect(
      (
        await markCalendlyConnectionNeedsReauth(CONN_A, {
          client: missingFirst.db,
          now: () => NOW
        })
      ).flipped
    ).toBe(false);
    expect(missingFirst.row.auth_reject_count).toBe(3);
    expect(missingFirst.row.auth_reject_first_at).toBe(new Date(NOW).toISOString());
  });

  it("noteCalendlyTransientFailure clears the streak and never flips", async () => {
    const mem = memoryConnections(
      row({
        auth_reject_count: 2,
        auth_reject_first_at: new Date(NOW - 20 * 60_000).toISOString()
      })
    );
    await noteCalendlyTransientFailure(CONN_A, { client: mem.db, now: () => NOW });
    expect(mem.row.needs_reauth).toBe(false);
    expect(mem.row.auth_reject_count).toBe(0);
    expect(mem.row.auth_reject_first_at).toBeNull();
    expect(mem.row.transient_failure_at).toBe(new Date(NOW).toISOString());

    mem.failNextUpdate("note down");
    await expect(
      noteCalendlyTransientFailure(CONN_A, { client: mem.db, now: () => NOW })
    ).rejects.toThrow("noteCalendlyTransientFailure: note down");

    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: { id: CONN_A }, error: null });
    defaultClientSpy.mockReturnValue(makeDb(() => c));
    await noteCalendlyTransientFailure(CONN_A);
    expect(defaultClientSpy).toHaveBeenCalled();
  });
});

describe("probeFlaggedCalendlyConnections", () => {
  function flagged(over: Record<string, unknown> = {}) {
    return row({
      needs_reauth: true, // pragma: allowlist secret
      reauth_email_count: 2,
      reauth_email_last_sent_at: "2026-09-16T00:00:00.000Z",
      reauth_probe_at: null,
      auth_reject_count: 3,
      ...over
    });
  }

  it("clears the flag on a 200, including one without resource.uri, and does not email", async () => {
    const mem = memoryConnections(flagged());
    const request = vi.fn(async () => ({ data: { resource: {} } }));
    const result = await probeFlaggedCalendlyConnections({
      client: mem.db,
      now: () => NOW,
      request,
      loadToken: async () => "pat-secret"
    });
    expect(result).toEqual({ considered: 1, probed: 1, recovered: 1 });
    expect(request).toHaveBeenCalledWith("pat-secret");
    expect(mem.row.needs_reauth).toBe(false);
    expect(mem.row.last_healthy_at).toBe(new Date(NOW).toISOString());
    expect(mem.row.reauth_email_count).toBe(0);
    expect(mem.row.reauth_email_last_sent_at).toBeNull();
    expect(mem.row.auth_reject_count).toBe(0);
    expect(mem.row.reauth_probe_at).toBeNull();
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    expect(recordSystemLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "calendly_connection_recovered",
        businessId: BIZ,
        level: "info"
      })
    );
  });

  it("keeps the flag on 401 and on a thrown 503, and waits out a recent probe", async () => {
    const rejected = memoryConnections(flagged());
    const deny = vi.fn(async () => null);
    const denied = await probeFlaggedCalendlyConnections({
      client: rejected.db,
      now: () => NOW,
      request: deny,
      loadToken: async () => "pat-secret"
    });
    expect(denied).toEqual({ considered: 1, probed: 1, recovered: 0 });
    expect(rejected.row.needs_reauth).toBe(true); // pragma: allowlist secret
    expect(rejected.row.reauth_probe_at).toBe(new Date(NOW).toISOString());
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();

    const again = await probeFlaggedCalendlyConnections({
      client: rejected.db,
      now: () => NOW + 5 * 60_000,
      request: deny,
      loadToken: async () => "pat-secret"
    });
    expect(again).toEqual({ considered: 1, probed: 0, recovered: 0 });
    expect(deny).toHaveBeenCalledTimes(1);

    const down = memoryConnections(flagged());
    const thrown = await probeFlaggedCalendlyConnections({
      client: down.db,
      now: () => NOW,
      request: async () => {
        throw new CalendlyApiError("request_failed", "Calendly API failed (503)", 503);
      },
      loadToken: async () => "pat-secret"
    });
    expect(thrown.recovered).toBe(0);
    expect(down.row.needs_reauth).toBe(true); // pragma: allowlist secret

    const stringy = memoryConnections(flagged());
    await probeFlaggedCalendlyConnections({
      client: stringy.db,
      now: () => NOW,
      request: async () => {
        throw "socket hangup";
      },
      loadToken: async () => "pat-secret"
    });
    expect(stringy.row.needs_reauth).toBe(true); // pragma: allowlist secret
    expect(logger.warn).toHaveBeenCalled();
  });

  it("probes a row whose last probe is older than 20 minutes", async () => {
    const mem = memoryConnections(
      flagged({ reauth_probe_at: new Date(NOW - 21 * 60_000).toISOString() })
    );
    const request = vi.fn(async () => null);
    const result = await probeFlaggedCalendlyConnections({
      client: mem.db,
      now: () => NOW,
      request,
      loadToken: async () => "pat-secret"
    });
    expect(result.probed).toBe(1);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("skips a row with no token and survives claim, clear, and log failures", async () => {
    const noToken = memoryConnections(flagged());
    const request = vi.fn(async () => ({ data: {} }));
    const skipped = await probeFlaggedCalendlyConnections({
      client: noToken.db,
      now: () => NOW,
      request,
      loadToken: async () => null
    });
    expect(skipped).toEqual({ considered: 1, probed: 0, recovered: 0 });
    expect(request).not.toHaveBeenCalled();
    expect(noToken.row.needs_reauth).toBe(true); // pragma: allowlist secret

    const claimFail = memoryConnections(flagged());
    claimFail.failNextUpdate("claim down");
    const claimed = await probeFlaggedCalendlyConnections({
      client: claimFail.db,
      now: () => NOW,
      request,
      loadToken: async () => "pat-secret"
    });
    expect(claimed.probed).toBe(0);
    expect(claimFail.row.needs_reauth).toBe(true); // pragma: allowlist secret

    const claimMiss = memoryConnections(flagged());
    claimMiss.missNextUpdate();
    const missed = await probeFlaggedCalendlyConnections({
      client: claimMiss.db,
      now: () => NOW,
      request,
      loadToken: async () => "pat-secret"
    });
    expect(missed.probed).toBe(0);

    const clearFail = memoryConnections(flagged());
    const clearRequest = vi.fn(async () => {
      clearFail.failNextUpdate("clear down");
      return { data: { resource: { uri: "https://api.calendly.com/users/U1" } } };
    });
    const cleared = await probeFlaggedCalendlyConnections({
      client: clearFail.db,
      now: () => NOW,
      request: clearRequest,
      loadToken: async () => "pat-secret"
    });
    expect(cleared).toEqual({ considered: 1, probed: 1, recovered: 0 });
    expect(clearFail.row.needs_reauth).toBe(true); // pragma: allowlist secret

    const clearMiss = memoryConnections(flagged());
    const missClear = vi.fn(async () => {
      clearMiss.missNextUpdate();
      return { data: {} };
    });
    const notCleared = await probeFlaggedCalendlyConnections({
      client: clearMiss.db,
      now: () => NOW,
      request: missClear,
      loadToken: async () => "pat-secret"
    });
    expect(notCleared.recovered).toBe(0);

    vi.mocked(recordSystemLog).mockRejectedValueOnce(new Error("log down"));
    const logged = memoryConnections(flagged());
    const recovered = await probeFlaggedCalendlyConnections({
      client: logged.db,
      now: () => NOW,
      request: async () => ({ data: {} }),
      loadToken: async () => "pat-secret"
    });
    expect(recovered.recovered).toBe(1);
    expect(logged.row.needs_reauth).toBe(false);

    vi.mocked(recordSystemLog).mockRejectedValueOnce("log string");
    const loggedString = memoryConnections(flagged());
    await probeFlaggedCalendlyConnections({
      client: loggedString.db,
      now: () => NOW,
      request: async () => ({ data: {} }),
      loadToken: async () => "pat-secret"
    });
    expect(loggedString.row.needs_reauth).toBe(false);
  });

  it("uses the direct client, not calendlyRequest, so a flagged row is actually called", async () => {
    const mem = memoryConnections(flagged());
    vi.mocked(getCalendlyConnectionById).mockResolvedValue({
      accessToken: "pat-secret",
      needs_reauth: true // pragma: allowlist secret
    } as never);
    const fetchMock = vi.fn(async () => ({
      ok: true, // pragma: allowlist secret
      status: 200,
      text: async () => JSON.stringify({ resource: { uri: "https://api.calendly.com/users/U1" } })
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await probeFlaggedCalendlyConnections({
        client: mem.db,
        now: () => NOW
      });
      expect(result.recovered).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("https://api.calendly.com/users/me");
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer pat-secret");
      expect(mem.row.needs_reauth).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("covers a missing row, a thrown token load, an empty list, and the default client", async () => {
    vi.mocked(getCalendlyConnectionById).mockResolvedValueOnce(null);
    const missing = memoryConnections(flagged());
    const missingResult = await probeFlaggedCalendlyConnections({
      client: missing.db,
      now: () => NOW
    });
    expect(missingResult.probed).toBe(0);

    vi.mocked(getCalendlyConnectionById).mockRejectedValueOnce(new Error("decrypt down"));
    const thrown = memoryConnections(flagged());
    await probeFlaggedCalendlyConnections({ client: thrown.db, now: () => NOW });
    expect(thrown.row.needs_reauth).toBe(true); // pragma: allowlist secret

    vi.mocked(getCalendlyConnectionById).mockRejectedValueOnce("decrypt string");
    const stringy = memoryConnections(flagged());
    await probeFlaggedCalendlyConnections({ client: stringy.db, now: () => NOW });
    expect(logger.warn).toHaveBeenCalled();

    const quiet = memoryConnections(row({ needs_reauth: false }));
    const none = await probeFlaggedCalendlyConnections({ client: quiet.db });
    expect(none).toEqual({ considered: 0, probed: 0, recovered: 0 });

    const list = chain();
    list.limit.mockResolvedValue({ data: null, error: null });
    defaultClientSpy.mockReturnValue(makeDb(() => list));
    expect(await probeFlaggedCalendlyConnections()).toEqual({
      considered: 0,
      probed: 0,
      recovered: 0
    });

    const boom = chain();
    boom.limit.mockResolvedValue({ data: null, error: { message: "probe down" } });
    await expect(
      probeFlaggedCalendlyConnections({ client: makeDb(() => boom), now: () => NOW })
    ).rejects.toThrow("probeFlaggedCalendlyConnections: probe down");
  });
});
