/**
 * The precheck drives the real calendar search. A timeout is not a mocked
 * search result: the provider attempt hangs, the deadline fires, and the
 * check comes back unread or booked from the events that did arrive.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn(async () => undefined) }));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/calendar-tools/busy-source-store", () => ({ listEventReadConnections: vi.fn() }));
vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  getWorkspaceOAuthConnectionByNangoIds: vi.fn()
}));
vi.mock("@/lib/google/client", () => ({ getGoogleAccessToken: vi.fn() }));
vi.mock("@/lib/microsoft/client", () => ({ getMicrosoftAccessToken: vi.fn() }));
vi.mock("@/lib/calendar-tools/event-snapshot", () => ({
  loadListSnapshot: async (input: { fetch: () => Promise<unknown> }) => input.fetch(),
  loadEventPageSnapshot: async (input: {
    timeMin: string;
    timeMax: string;
    fetch: (window: { start: string; end: string }) => Promise<unknown>;
  }) => input.fetch({ start: input.timeMin, end: input.timeMax }),
  loadCaldavSnapshot: async () => ({ hits: [], failed: false, overflowed: false })
}));

import { bookingPrecheckForRun } from "@/lib/ai-flows/booking-precheck";
import {
  bookingPrecheckReadFromFetch,
  decideBookingPrecheckHold
} from "../supabase/functions/_shared/ai_flows/booking_precheck_hold";
import { listEventReadConnections } from "@/lib/calendar-tools/busy-source-store";
import { getWorkspaceOAuthConnectionByNangoIds } from "@/lib/db/workspace-oauth-connections";
import { getGoogleAccessToken } from "@/lib/google/client";

const BIZ = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";

function db() {
  const run = {
    id: RUN,
    flow_id: "flow-1",
    context: {
      vars: { lead_email: "lead@example.com", lead_name: "Lead Person" },
      trigger: { from: "contact_created" }
    }
  };
  const flow = {
    definition: { version: 1, steps: [{ id: "s1", type: "send_sms", body: "hi" }] },
    enabled: true
  };
  return {
    from(table: string) {
      const chain: Record<string, (...args: unknown[]) => unknown> = {};
      for (const method of ["select", "eq", "in", "or", "order", "not", "limit"]) {
        chain[method] = () => chain;
      }
      chain.maybeSingle = () =>
        Promise.resolve({
          data: table === "ai_flow_runs" ? run : table === "ai_flows" ? flow : null,
          error: null
        });
      return chain;
    }
  } as never;
}

function connectionRow() {
  return {
    id: "row-1",
    business_id: BIZ,
    provider_config_key: "google",
    connection_id: "conn-1",
    metadata: {},
    transport: "direct",
    is_active: true
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listEventReadConnections).mockResolvedValue({
    booking: null,
    connections: [
      {
        ref: "workspace:conn-1",
        provider: "google",
        connectionId: "conn-1",
        providerConfigKey: "google",
        label: "Google",
        needsReauth: false
      }
    ],
    policy: { readExclusions: [], writeExtras: [], legacyIncludes: [] }
  });
  vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue(connectionRow() as never);
});

describe("booking precheck live calendar timeout", () => {
  it("holds when the token refresh does not finish inside the deadline", async () => {
    let releaseToken: (token: string) => void = () => undefined;
    const token = new Promise<string>((resolve) => {
      releaseToken = resolve;
    });
    vi.mocked(getGoogleAccessToken).mockImplementation(() => token);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const started = Date.now();
    const result = await bookingPrecheckForRun(
      BIZ,
      RUN,
      {
        resolveConnection: async () => null,
        providerCallTimeoutMs: 40,
        fireGoals: vi.fn()
      },
      db()
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.calendarUnread).toBe(true);
    expect(result.booked).toBe(false);
    releaseToken("tok");
    await token;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    const read = bookingPrecheckReadFromFetch({
      configured: true,
      error: null,
      httpStatus: 200,
      booked: result.booked,
      calendarUnread: result.calendarUnread,
      bodyUnreadable: false
    });
    expect(
      decideBookingPrecheckHold(read, {
        nowMs: Date.now(),
        unreadSinceIso: null,
        failedAttempts: 0
      }).action
    ).toBe("hold");
    releaseToken("tok");
    await token;
  });

  it("holds when the calendar list does not answer", async () => {
    vi.mocked(getGoogleAccessToken).mockResolvedValue("tok");
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      })
    );
    const result = await bookingPrecheckForRun(
      BIZ,
      RUN,
      {
        resolveConnection: async () => null,
        providerCallTimeoutMs: 40,
        fireGoals: vi.fn()
      },
      db()
    );
    expect(result.booked).toBe(false);
    expect(result.calendarUnread).toBe(true);
  });

  it("stays booked when one calendar has the lead and another times out", async () => {
    vi.mocked(getGoogleAccessToken).mockResolvedValue("tok");
    const start = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init: RequestInit) => {
        if (url.includes("calendarList")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                items: [
                  { id: "booked-cal", summary: "Booked", accessRole: "owner" },
                  { id: "slow-cal", summary: "Slow", accessRole: "owner" }
                ]
              }),
              { status: 200 }
            )
          );
        }
        if (url.includes("slow-cal")) {
          return new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: "ev-1",
                  status: "confirmed",
                  summary: "Intro",
                  attendees: [{ email: "lead@example.com", displayName: "Lead Person" }],
                  start: { dateTime: start },
                  end: { dateTime: start }
                }
              ]
            }),
            { status: 200 }
          )
        );
      })
    );
    const result = await bookingPrecheckForRun(
      BIZ,
      RUN,
      {
        resolveConnection: async () => null,
        providerCallTimeoutMs: 40,
        fireGoals: vi.fn(async () => ({ goalsFired: 0, jumpedRuns: 0 }))
      },
      db()
    );
    expect(result.booked).toBe(true);
    expect(result.calendarUnread).toBe(false);
    expect(result.reason).toBe("booked");
  });
});
