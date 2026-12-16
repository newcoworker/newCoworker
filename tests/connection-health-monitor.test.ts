/**
 * Health monitor: backoff reads, one notice, and pause-log dedupe.
 * The store and the dispatcher are injected so this file does not need a
 * database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: vi.fn(async () => {
    throw new Error("dispatcher is not configured");
  })
}));

import { logger } from "@/lib/logger";
import {
  commitPausedReauthNotice,
  gatePausedReauthNotice,
  providerCallBlocked,
  recordProviderSignal,
  type HealthMonitorDeps
} from "@/lib/connections/health-monitor";
import type { IntegrationConnectionHealthRow } from "@/lib/db/integration-connection-health";

type SentNote = {
  kind: string;
  ctaPath: string;
  summary: string;
  smsBody: string;
  payload: { reconnect_url: string };
};

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONN = "22222222-2222-4222-8222-222222222222";
const T0 = Date.parse("2026-12-16T12:00:00.000Z");

function row(over: Partial<IntegrationConnectionHealthRow> = {}): IntegrationConnectionHealthRow {
  return {
    id: "row-1",
    business_id: BIZ,
    provider: "calendly",
    connection_id: CONN,
    status: "healthy",
    http_status: null,
    fail_count: 0,
    backoff_until: null,
    degraded_since: null,
    last_notice_at: null,
    last_outage_notice_at: null,
    detail: null,
    created_at: new Date(T0).toISOString(),
    updated_at: new Date(T0).toISOString(),
    ...over
  };
}

function deps(over: HealthMonitorDeps = {}): HealthMonitorDeps {
  return { now: () => T0, ...over };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("default dispatcher", () => {
  it("does not throw when the product notifier cannot run", async () => {
    const result = await recordProviderSignal(
      {
        provider: "zoom",
        businessId: BIZ,
        connectionId: CONN,
        status: "missing_scope"
      },
      deps({ get: async () => null, upsert: async () => undefined })
    );
    expect(result.notified).toBe(false);
  });
});

describe("default store", () => {
  it("fails open when no database is configured", async () => {
    expect(await providerCallBlocked("zoom", CONN)).toBe(false);
    const recorded = await recordProviderSignal({
      provider: "zoom",
      businessId: BIZ,
      connectionId: CONN,
      status: "healthy"
    });
    expect(recorded.status).toBe("healthy");
    const gate = await gatePausedReauthNotice({
      provider: "zoom",
      businessId: BIZ,
      connectionIds: [CONN]
    });
    expect(gate.emit).toBe(true); // pragma: allowlist secret
  });
});

describe("providerCallBlocked", () => {
  it("is open with no row, closed during backoff, and open when the read fails", async () => {
    const get = vi.fn<NonNullable<HealthMonitorDeps["get"]>>(async () => null);
    expect(await providerCallBlocked("zoom", CONN, deps({ get }))).toBe(false);

    get.mockResolvedValue(
      row({
        provider: "zoom",
        status: "degraded",
        backoff_until: new Date(T0 + 60_000).toISOString()
      })
    );
    expect(await providerCallBlocked("zoom", CONN, deps({ get }))).toBe(true); // pragma: allowlist secret

    get.mockResolvedValue(row({ backoff_until: new Date(T0 - 1000).toISOString() }));
    expect(await providerCallBlocked("calendly", CONN, deps({ get }))).toBe(false);

    get.mockRejectedValue(new Error("db down"));
    expect(await providerCallBlocked("google", CONN, deps({ get }))).toBe(false);
    expect(
      await providerCallBlocked("zoom", CONN, {
        get: async () => row({ backoff_until: null })
      })
    ).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "connection health backoff read failed",
      expect.objectContaining({ provider: "google", connectionId: CONN })
    );
  });
});

describe("recordProviderSignal", () => {
  it("does not rewrite a row that is already healthy, and skips the write when the read fails", async () => {
    const get = vi.fn(async () => row());
    const upsert = vi.fn(async () => undefined);
    const same = await recordProviderSignal(
      {
        provider: "calendly",
        businessId: BIZ,
        connectionId: CONN,
        status: "healthy"
      },
      deps({ get, upsert })
    );
    expect(same.quiet).toBe(false);
    expect(upsert).not.toHaveBeenCalled();

    get.mockRejectedValue(new Error("read down"));
    const failed = await recordProviderSignal(
      {
        provider: "calendly",
        businessId: BIZ,
        connectionId: CONN,
        status: "healthy"
      },
      deps({ get, upsert })
    );
    expect(failed.status).toBe("healthy");
    expect(upsert).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "connection health read failed",
      expect.objectContaining({ connectionId: CONN })
    );
  });

  it("keeps a missing permission when an unrelated call succeeds, and still clears an outage", async () => {
    const upsert = vi.fn(async () => undefined);
    const kept = await recordProviderSignal(
      {
        provider: "google",
        businessId: BIZ,
        connectionId: CONN,
        status: "healthy",
        notify: false,
        preserveMissingScope: true // pragma: allowlist secret
      },
      deps({
        get: async () =>
          row({
            provider: "google",
            status: "missing_scope",
            last_notice_at: new Date(T0).toISOString(),
            detail: "gmail.modify"
          }),
        upsert
      })
    );
    expect(kept.status).toBe("missing_scope");
    expect(upsert).not.toHaveBeenCalled();

    const cleared = await recordProviderSignal(
      {
        provider: "google",
        businessId: BIZ,
        connectionId: CONN,
        status: "healthy",
        notify: false,
        preserveMissingScope: true // pragma: allowlist secret
      },
      deps({
        get: async () =>
          row({
            provider: "google",
            status: "degraded",
            fail_count: 3,
            backoff_until: new Date(T0 + 60_000).toISOString(),
            degraded_since: new Date(T0 - 60_000).toISOString()
          }),
        upsert
      })
    );
    expect(cleared.status).toBe("healthy");
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ status: "healthy", fail_count: 0 }));

    upsert.mockClear();
    await recordProviderSignal(
      {
        provider: "google",
        businessId: BIZ,
        connectionId: CONN,
        status: "healthy",
        notify: false
      },
      deps({
        get: async () => row({ provider: "google", status: "missing_scope" }),
        upsert
      })
    );
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ status: "healthy" }));
  });

  it("backs off quietly on the first 503 and does not email", async () => {
    const upsert = vi.fn(async () => undefined);
    const dispatch = vi.fn(async (_note: SentNote) => ({
      results: [{ channel: "email", status: "sent" as const }]
    }));
    const result = await recordProviderSignal(
      {
        provider: "calendly",
        businessId: BIZ,
        connectionId: CONN,
        status: "degraded",
        httpStatus: 503
      },
      deps({ get: async () => null, upsert, dispatch: dispatch as never })
    );
    expect(result.quiet).toBe(true); // pragma: allowlist secret // pragma: allowlist secret
    expect(result.announce).toBe(true); // pragma: allowlist secret // pragma: allowlist secret
    expect(result.notified).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ status: "degraded", http_status: 503, fail_count: 1 })
    );
    expect(logger.info).toHaveBeenCalledWith(
      "connection health: provider outage, backing off quietly",
      expect.objectContaining({ connectionId: CONN })
    );
  });

  it("emails once when the outage has lasted six hours, and survives a failed send", async () => {
    const since = new Date(T0 - 6 * 60 * 60_000).toISOString();
    const upsert = vi.fn(async () => undefined);
    const dispatch = vi.fn(async (_note: SentNote) => ({
      results: [{ channel: "dashboard", status: "sent" as const }]
    }));
    const sent = await recordProviderSignal(
      {
        provider: "google",
        businessId: BIZ,
        connectionId: CONN,
        status: "degraded",
        accountLabel: "  "
      },
      deps({
        get: async () =>
          row({ provider: "google", status: "degraded", fail_count: 4, degraded_since: since }),
        upsert,
        dispatch: dispatch as never
      })
    );
    expect(sent.notified).toBe(true); // pragma: allowlist secret // pragma: allowlist secret
    expect(sent.announce).toBe(false);
    const note = dispatch.mock.calls[0][0];
    expect(note.kind).toBe("connection_provider_outage");
    expect(note.ctaPath).toBe("/dashboard/integrations/google");
    expect(note.summary).toContain("Google");
    expect(note.payload.reconnect_url).toContain("/api/integrations/google/connect");

    dispatch.mockResolvedValue({ results: [] });
    const empty = await recordProviderSignal(
      {
        provider: "google",
        businessId: BIZ,
        connectionId: CONN,
        status: "degraded"
      },
      deps({
        get: async () =>
          row({ provider: "google", status: "degraded", fail_count: 4, degraded_since: since }),
        upsert,
        dispatch: dispatch as never
      })
    );
    expect(empty.notified).toBe(false);

    dispatch.mockRejectedValue(new Error("smtp down"));
    const thrown = await recordProviderSignal(
      {
        provider: "zoom",
        businessId: BIZ,
        connectionId: CONN,
        status: "degraded"
      },
      deps({
        get: async () =>
          row({ provider: "zoom", status: "degraded", fail_count: 4, degraded_since: since }),
        upsert,
        dispatch: dispatch as never
      })
    );
    expect(thrown.notified).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "connection health notice failed",
      expect.objectContaining({ kind: "outage" })
    );
  });

  it("leaves the notice unstamped when the email does not send", async () => {
    const since = new Date(T0 - 6 * 60 * 60_000).toISOString();
    const upsert = vi.fn(async (_row: { last_outage_notice_at: string | null; last_notice_at: string | null; status: string }) => undefined);
    const dispatch = vi.fn(async (_note: SentNote) => ({
      results: [] as Array<{ channel: string; status: "sent" | "failed" | "skipped" | "queued" }>
    }));
    const missed = await recordProviderSignal(
      {
        provider: "google",
        businessId: BIZ,
        connectionId: CONN,
        status: "degraded"
      },
      deps({
        get: async () =>
          row({ provider: "google", status: "degraded", fail_count: 4, degraded_since: since }),
        upsert,
        dispatch: dispatch as never
      })
    );
    expect(missed.notified).toBe(false);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0]?.[0]?.last_outage_notice_at).toBeNull();

    dispatch.mockResolvedValue({ results: [{ channel: "email", status: "failed" }] });
    upsert.mockClear();
    const failed = await recordProviderSignal(
      {
        provider: "google",
        businessId: BIZ,
        connectionId: CONN,
        status: "degraded"
      },
      deps({
        get: async () =>
          row({ provider: "google", status: "degraded", fail_count: 4, degraded_since: since }),
        upsert,
        dispatch: dispatch as never
      })
    );
    expect(failed.notified).toBe(false);
    expect(upsert).toHaveBeenCalledTimes(1);

    dispatch.mockResolvedValue({ results: [{ channel: "email", status: "sent" }] });
    upsert.mockClear();
    const sent = await recordProviderSignal(
      {
        provider: "zoom",
        businessId: BIZ,
        connectionId: CONN,
        status: "missing_scope"
      },
      deps({ get: async () => null, upsert, dispatch: dispatch as never })
    );
    expect(sent.notified).toBe(upsert.mock.calls.length > 1);
    expect(upsert.mock.calls.at(-1)?.[0]?.last_notice_at).toBe(new Date(T0).toISOString());

    const raced = vi.fn<NonNullable<HealthMonitorDeps["get"]>>();
    raced
      .mockResolvedValueOnce(
        row({ provider: "google", status: "degraded", fail_count: 4, degraded_since: since })
      )
      .mockResolvedValueOnce(row({ provider: "google", status: "healthy" }));
    upsert.mockClear();
    await recordProviderSignal(
      {
        provider: "google",
        businessId: BIZ,
        connectionId: CONN,
        status: "degraded"
      },
      deps({ get: raced, upsert, dispatch: dispatch as never })
    );
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0]?.[0]?.status).toBe("degraded");
  });

  it("logs a notice stamp that cannot be saved, including a non-Error failure", async () => {
    const upsert = vi
      .fn(async () => undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce("stamp down");
    const dispatch = vi.fn(async (_note: SentNote) => ({
      results: [{ channel: "email", status: "sent" as const }]
    }));
    await recordProviderSignal(
      {
        provider: "zoom",
        businessId: BIZ,
        connectionId: CONN,
        status: "missing_scope"
      },
      deps({ get: async () => null, upsert, dispatch: dispatch as never })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "connection health notice stamp failed",
      expect.objectContaining({ connectionId: CONN, error: "stamp down" })
    );
  });

  it("keeps the previous notice time until a reminder email is sent", async () => {
    const prior = new Date(T0 - 25 * 60 * 60_000).toISOString();
    const upsert = vi.fn(async (_row: { last_notice_at: string | null; last_outage_notice_at: string | null }) => undefined);
    const dispatch = vi.fn(async (_note: SentNote) => ({
      results: [{ channel: "email", status: "sent" as const }]
    }));
    await recordProviderSignal(
      {
        provider: "zoom",
        businessId: BIZ,
        connectionId: CONN,
        status: "missing_scope"
      },
      deps({
        get: async () => row({ provider: "zoom", status: "missing_scope", last_notice_at: prior }),
        upsert,
        dispatch: dispatch as never
      })
    );
    expect(upsert.mock.calls[0]?.[0]?.last_notice_at).toBe(prior);
    expect(upsert.mock.calls.at(-1)?.[0]?.last_notice_at).toBe(new Date(T0).toISOString());

    upsert.mockClear();
    const since = new Date(T0 - 25 * 60 * 60_000).toISOString();
    await recordProviderSignal(
      {
        provider: "google",
        businessId: BIZ,
        connectionId: CONN,
        status: "degraded"
      },
      deps({
        get: async () =>
          row({
            provider: "google",
            status: "degraded",
            fail_count: 4,
            degraded_since: since,
            last_outage_notice_at: prior
          }),
        upsert,
        dispatch: dispatch as never
      })
    );
    expect(upsert.mock.calls[0]?.[0]?.last_outage_notice_at).toBe(prior);
  });

  it("logs a pause stamp that cannot be saved", async () => {
    await commitPausedReauthNotice(
      { provider: "zoom", businessId: BIZ, connectionIds: [CONN] },
      deps({
        get: async () => {
          throw "db down";
        }
      })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "connection health pause stamp failed",
      expect.objectContaining({ provider: "zoom", error: "db down" })
    );
    await commitPausedReauthNotice({
      provider: "zoom",
      businessId: BIZ,
      connectionIds: []
    });
  });

  it("sends one missing-permission note with the reconnect link, and stamps without sending when notify is off", async () => {
    const upsert = vi.fn(async () => undefined);
    const dispatch = vi.fn(async (_note: SentNote) => ({
      results: [{ channel: "email", status: "sent" as const }]
    }));
    const sent = await recordProviderSignal(
      {
        provider: "zoom",
        businessId: BIZ,
        connectionId: CONN,
        status: "missing_scope",
        detail: "meeting:read:list_past_participants",
        accountLabel: "Acme Zoom"
      },
      deps({ get: async () => null, upsert, dispatch: dispatch as never })
    );
    expect(sent.notified).toBe(true); // pragma: allowlist secret
    expect(sent.reconnectPath).toBe(`/api/integrations/zoom/connect?businessId=${BIZ}`);
    expect(sent.reconnectUrl).toContain(sent.reconnectPath);
    expect(dispatch.mock.calls[0][0].ctaPath).toBe(sent.reconnectPath);
    expect(dispatch.mock.calls[0][0].smsBody).toContain(sent.reconnectUrl);
    expect(dispatch.mock.calls[0][0].kind).toBe("connection_missing_scope");

    dispatch.mockClear();
    const quiet = await recordProviderSignal(
      {
        provider: "zoom",
        businessId: BIZ,
        connectionId: CONN,
        status: "needs_reauth",
        notify: false
      },
      deps({ get: async () => null, upsert, dispatch: dispatch as never })
    );
    expect(quiet.notified).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ status: "needs_reauth" }));
  });

  it("reports quiet false when the health row cannot be saved", async () => {
    const result = await recordProviderSignal(
      {
        provider: "calendly",
        businessId: BIZ,
        connectionId: CONN,
        status: "degraded",
        httpStatus: 503
      },
      deps({
        get: async () => null,
        upsert: async () => {
          throw new Error("write down");
        }
      })
    );
    expect(result.quiet).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "connection health write failed",
      expect.objectContaining({ connectionId: CONN })
    );
  });

  it("still records a degraded row when the previous read fails", async () => {
    const upsert = vi.fn(async () => undefined);
    const result = await recordProviderSignal(
      {
        provider: "calendly",
        businessId: BIZ,
        connectionId: CONN,
        status: "degraded",
        httpStatus: 502
      },
      deps({
        get: async () => {
          throw new Error("read down");
        },
        upsert
      })
    );
    expect(result.quiet).toBe(true); // pragma: allowlist secret
    expect(result.announce).toBe(true); // pragma: allowlist secret
    expect(upsert).toHaveBeenCalled();
  });
});

describe("gatePausedReauthNotice", () => {
  it("emits the first warning with the reconnect URL and suppresses the next one", async () => {
    const upsert = vi.fn(async () => undefined);
    const get = vi.fn<NonNullable<HealthMonitorDeps["get"]>>(async () => null);
    const first = await gatePausedReauthNotice(
      { provider: "calendly", businessId: BIZ, connectionIds: [CONN, "33333333-3333-4333-8333-333333333333"] },
      deps({ get, upsert })
    );
    expect(first.emit).toBe(true); // pragma: allowlist secret
    expect(first.reconnectPath).toBe(`/dashboard/integrations/calendly?reconnect=${CONN}`);
    expect(first.reconnectUrl).toContain(first.reconnectPath);
    expect(upsert).not.toHaveBeenCalled();
    await commitPausedReauthNotice(
      { provider: "calendly", businessId: BIZ, connectionIds: [CONN, "33333333-3333-4333-8333-333333333333"] },
      deps({ get, upsert })
    );
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ connection_id: CONN, status: "needs_reauth", last_notice_at: new Date(T0).toISOString() })
    );

    get.mockImplementation(async (_provider: string, id: string) =>
      row({
        connection_id: id,
        status: id === CONN ? "missing_scope" : "needs_reauth",
        last_notice_at: new Date(T0 - 60_000).toISOString(),
        detail: "kept"
      })
    );
    upsert.mockClear();
    const second = await gatePausedReauthNotice(
      { provider: "calendly", businessId: BIZ, connectionIds: [CONN] },
      deps({ get, upsert })
    );
    expect(second.emit).toBe(false);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("keeps missing_scope when stamping a notice, emits with no ids, and fails open", async () => {
    const upsert = vi.fn(async () => undefined);
    const stamped = await gatePausedReauthNotice(
      { provider: "zoom", businessId: BIZ, connectionIds: [CONN] },
      deps({
        get: async () =>
          row({
            provider: "zoom",
            status: "missing_scope",
            detail: "scope",
            http_status: 403,
            last_outage_notice_at: "2026-12-01T00:00:00.000Z"
          }),
        upsert
      })
    );
    expect(stamped.emit).toBe(true); // pragma: allowlist secret
    expect(upsert).not.toHaveBeenCalled();
    await commitPausedReauthNotice(
      { provider: "zoom", businessId: BIZ, connectionIds: [CONN] },
      deps({
        get: async () =>
          row({
            provider: "zoom",
            status: "missing_scope",
            detail: "scope",
            http_status: 403,
            last_outage_notice_at: "2026-12-01T00:00:00.000Z"
          }),
        upsert
      })
    );
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "missing_scope",
        detail: "scope",
        http_status: 403,
        last_outage_notice_at: "2026-12-01T00:00:00.000Z"
      })
    );

    const none = await gatePausedReauthNotice(
      { provider: "google", businessId: BIZ, connectionIds: [] },
      deps({ get: vi.fn(), upsert })
    );
    expect(none.emit).toBe(true); // pragma: allowlist secret
    expect(none.reconnectPath).toContain("/api/integrations/google/connect");

    const open = await gatePausedReauthNotice(
      { provider: "zoom", businessId: BIZ, connectionIds: [CONN] },
      deps({
        get: async () => {
          throw new Error("db down");
        }
      })
    );
    expect(open.emit).toBe(true); // pragma: allowlist secret
    expect(logger.warn).toHaveBeenCalledWith(
      "connection health pause gate failed",
      expect.objectContaining({ provider: "zoom" })
    );
  });
});
