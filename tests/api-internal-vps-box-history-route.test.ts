import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import { POST } from "@/app/api/internal/vps-box-history/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";

type DbError = {
  message: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
};

type QueryResult = { data: unknown; error: DbError | null };

function queryChain(result: QueryResult) {
  const api: Record<string, unknown> = {};
  const self = () => api;
  for (const method of ["select", "eq", "not", "order"]) {
    api[method] = vi.fn(self);
  }
  api.limit = vi.fn(async () => result);
  // withSweepRun inserts the run's start row and reads its id back, then
  // UPDATES that row at the finish (and deletes it on 401/403), so the
  // insert must be chainable and the update/delete legs must exist.
  api.insert = vi.fn(() => ({
    select: () => ({
      single: async () => ({ data: { id: 7 }, error: null })
    })
  }));
  api.update = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }));
  api.delete = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }));
  return api;
}

function makeRequest(): Request {
  return new Request("http://localhost/api/internal/vps-box-history", {
    method: "POST",
    headers: { Authorization: "Bearer cron-secret" }
  });
}

describe("api/internal/vps-box-history route", () => {
  const businesses = queryChain({ data: [], error: null });
  const events = queryChain({ data: [], error: null });
  const runs = queryChain({ data: null, error: null });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    process.env.HOSTINGER_API_TOKEN = "hostinger-test-token";
    businesses.limit = vi.fn(async () => ({ data: [], error: null }));
    events.limit = vi.fn(async () => ({ data: [], error: null }));
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({
      from: (table: string) => {
        if (table === "businesses") return businesses;
        if (table === "vps_box_events") return events;
        if (table === "cron_sweep_runs") return runs;
        throw new Error(`unexpected table ${table}`);
      }
    } as never);
  });

  it("403s without a valid cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(makeRequest());
    expect(res.status).toBe(403);
    // The wrapper inserts the run's start row before the handler runs and
    // deletes it best-effort when the handler answers 401/403, so a probe
    // touches the ledger transiently but leaves no sweep row behind.
    expect(runs.insert).toHaveBeenCalledTimes(1);
    expect(runs.delete).toHaveBeenCalledTimes(1);
  });

  it("skips the sweep when the Hostinger token is missing", async () => {
    delete process.env.HOSTINGER_API_TOKEN;
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toEqual({ considered: 0, snapshotted: 0, errors: [], skipped: "no_token" });
    expect(businesses.limit).not.toHaveBeenCalled();
    expect(events.limit).not.toHaveBeenCalled();
  });

  it("reads the newest hostinger_actions rows by kind and observed_at", async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toEqual({ considered: 0, snapshotted: 0, errors: [] });
    expect(events.eq).toHaveBeenCalledWith("kind", "hostinger_actions");
    expect(events.order).toHaveBeenCalledWith("observed_at", { ascending: false });
    expect(events.limit).toHaveBeenCalledWith(500);
  });

  it("logs a statement timeout and returns that cause without the raw database text", async () => {
    const secret = "super-secret-db-detail";
    events.limit = vi.fn(async () => ({
      data: null,
      error: {
        code: "57014",
        message: "canceling statement due to statement timeout",
        details: secret,
        hint: null
      }
    }));

    const res = await POST(makeRequest());
    const json = await res.json();
    expect(res.status).toBe(500);
    expect(json.ok).toBe(false);
    expect(json.error.code).toBe("DB_ERROR");
    expect(json.error.message).toMatch(/statement timeout/i);
    expect(JSON.stringify(json)).not.toContain(secret);
    expect(JSON.stringify(json)).not.toContain("canceling statement");
    expect(logger.error).toHaveBeenCalledWith(
      "vps-box-history database query failed",
      expect.objectContaining({
        scope: "vps_box_events",
        code: "57014",
        errorMessage: "canceling statement due to statement timeout",
        details: secret
      })
    );
    expect(logger.error).not.toHaveBeenCalledWith(
      "Unhandled route error",
      expect.anything()
    );
  });

  it("treats a timeout message with no error code as a statement timeout", async () => {
    events.limit = vi.fn(async () => ({
      data: null,
      error: { message: "canceling statement due to statement timeout" }
    }));

    const res = await POST(makeRequest());
    const json = await res.json();
    expect(res.status).toBe(500);
    expect(json.error.message).toMatch(/statement timeout/i);
    expect(JSON.stringify(json)).not.toContain("canceling statement");
    expect(logger.error).toHaveBeenCalledWith(
      "vps-box-history database query failed",
      expect.objectContaining({
        scope: "vps_box_events",
        code: null,
        errorMessage: "canceling statement due to statement timeout",
        details: null,
        hint: null
      })
    );
  });

  it("names a query failure even when the driver omits the message", async () => {
    events.limit = vi.fn(async () => ({
      data: null,
      error: { code: "XX000", message: "   " }
    }));

    const res = await POST(makeRequest());
    const json = await res.json();
    expect(json.error).toEqual({ code: "DB_ERROR", message: "Database query failed" });
    expect(logger.error).toHaveBeenCalledWith(
      "vps-box-history database query failed",
      expect.objectContaining({
        code: "XX000",
        errorMessage: "unknown database error"
      })
    );
  });

  it("returns a clear database failure for other query errors without leaking the message", async () => {
    const raw = 'relation "vps_box_events" does not exist password=hunter2';
    businesses.limit = vi.fn(async () => ({
      data: null,
      error: { code: "42P01", message: raw, details: null, hint: "check the schema" }
    }));

    const res = await POST(makeRequest());
    const json = await res.json();
    expect(res.status).toBe(500);
    expect(json.error.code).toBe("DB_ERROR");
    expect(json.error.message).toMatch(/database query failed/i);
    expect(JSON.stringify(json)).not.toContain("hunter2");
    expect(JSON.stringify(json)).not.toContain("vps_box_events");
    expect(logger.error).toHaveBeenCalledWith(
      "vps-box-history database query failed",
      expect.objectContaining({
        scope: "businesses",
        code: "42P01",
        errorMessage: raw
      })
    );
  });

  it("keeps an unexpected failure on the generic route error", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("Missing Supabase service role env vars"));
    const res = await POST(makeRequest());
    const json = await res.json();
    expect(res.status).toBe(500);
    expect(json.error).toEqual({
      code: "INTERNAL_SERVER_ERROR",
      message: "An unexpected error occurred"
    });
  });
});

describe("vps_box_events kind index", () => {
  it("indexes kind and observed_at desc so the history sweep does not seq-scan", () => {
    const dir = join(process.cwd(), "supabase", "migrations");
    const pattern =
      /create index if not exists vps_box_events_kind_observed\s+on public\.vps_box_events \(kind, observed_at desc\)/i;
    const hit = readdirSync(dir)
      .filter((name) => name.endsWith(".sql"))
      .find((name) => pattern.test(readFileSync(join(dir, name), "utf8")));
    expect(hit).toBeTruthy();
  });
});
