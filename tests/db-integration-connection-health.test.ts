/**
 * integration_connection_health store: map rows, and surface query errors
 * with the table name in the message.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  getIntegrationConnectionHealth,
  listIntegrationConnectionHealth,
  upsertIntegrationConnectionHealth
} from "@/lib/db/integration-connection-health";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONN = "22222222-2222-4222-8222-222222222222";

function chain(result: unknown) {
  const c: Record<string, unknown> = {};
  for (const method of ["select", "eq", "upsert"]) {
    c[method] = vi.fn(() => c);
  }
  c.maybeSingle = vi.fn(async () => result);
  c.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return c;
}

beforeEach(() => {
  vi.clearAllMocks();
});

const STORED = {
  id: "h1",
  business_id: BIZ,
  provider: "zoom",
  connection_id: CONN,
  status: "degraded",
  http_status: 503,
  fail_count: 2,
  backoff_until: "2026-12-16T13:00:00.000Z",
  degraded_since: "2026-12-16T12:00:00.000Z",
  last_notice_at: null,
  last_outage_notice_at: "",
  detail: "503",
  created_at: "2026-12-16T12:00:00.000Z",
  updated_at: "2026-12-16T12:05:00.000Z"
};

describe("integration connection health store", () => {
  it("reads one row and drops a row whose provider is not one of the three", async () => {
    const c = chain({ data: STORED, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from: () => c } as never);
    const row = await getIntegrationConnectionHealth("zoom", CONN);
    expect(row?.status).toBe("degraded");
    expect(row?.fail_count).toBe(2);
    expect(row?.last_outage_notice_at).toBeNull();
    expect(c.eq).toHaveBeenCalledWith("provider", "zoom");
    expect(c.eq).toHaveBeenCalledWith("connection_id", CONN);

    const missing = chain({ data: null, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from: () => missing } as never);
    expect(await getIntegrationConnectionHealth("zoom", CONN)).toBeNull();

    const weird = chain({
      data: { ...STORED, provider: "slack", status: "nope", fail_count: -1, http_status: "x" },
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from: () => weird } as never);
    expect(await getIntegrationConnectionHealth("zoom", CONN)).toBeNull();

    const healthyDefault = chain({
      data: { ...STORED, status: "bogus", fail_count: 1.9, http_status: 429, created_at: 1 },
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from: () => healthyDefault } as never);
    const coerced = await getIntegrationConnectionHealth("zoom", CONN);
    expect(coerced?.status).toBe("healthy");
    expect(coerced?.fail_count).toBe(1);
    expect(coerced?.created_at).toBe("");
  });

  it("throws with the table name when the read fails", async () => {
    const c = chain({ data: null, error: { message: "permission denied" } });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from: () => c } as never);
    await expect(getIntegrationConnectionHealth("zoom", CONN)).rejects.toThrow(
      "getIntegrationConnectionHealth: permission denied"
    );
  });

  it("lists rows for a business and skips an unreadable provider", async () => {
    const c = chain({
      data: [
        STORED,
        { ...STORED, id: "h2", provider: "nope" },
        { ...STORED, id: 3 },
        { ...STORED, id: "h3", status: "needs_reauth", fail_count: 0, http_status: null },
        { ...STORED, id: "h4", status: "missing_scope", fail_count: "nope", updated_at: null },
        { ...STORED, id: "h5", business_id: 4 },
        { ...STORED, id: "h6", connection_id: 9 }
      ],
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from: () => c } as never);
    const rows = await listIntegrationConnectionHealth(BIZ);
    expect(rows.map((r) => r.status)).toEqual(["degraded", "needs_reauth", "missing_scope"]);
    expect(rows[1].fail_count).toBe(0);
    expect(rows[1].http_status).toBeNull();
    expect(rows[2].fail_count).toBe(0);
    expect(rows[2].updated_at).toBe("");

    const empty = chain({ data: null, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from: () => empty } as never);
    expect(await listIntegrationConnectionHealth(BIZ)).toEqual([]);
  });

  it("throws when the list fails", async () => {
    const c = chain({ data: null, error: { message: "boom" } });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from: () => c } as never);
    await expect(listIntegrationConnectionHealth(BIZ)).rejects.toThrow(
      "listIntegrationConnectionHealth: boom"
    );
  });

  it("upserts on provider and connection id", async () => {
    const c = chain({ error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from: () => c } as never);
    await upsertIntegrationConnectionHealth({
      business_id: BIZ,
      provider: "google",
      connection_id: CONN,
      status: "missing_scope",
      http_status: null,
      fail_count: 0,
      backoff_until: null,
      degraded_since: null,
      last_notice_at: null,
      last_outage_notice_at: null,
      detail: null
    });
    expect(c.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "google", connection_id: CONN, status: "missing_scope" }),
      { onConflict: "provider,connection_id" }
    );

    const failed = chain({ error: { message: "check violation" } });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({ from: () => failed } as never);
    await expect(
      upsertIntegrationConnectionHealth({
        business_id: BIZ,
        provider: "google",
        connection_id: CONN,
        status: "healthy",
        http_status: null,
        fail_count: 0,
        backoff_until: null,
        degraded_since: null,
        last_notice_at: null,
        last_outage_notice_at: null,
        detail: null
      })
    ).rejects.toThrow("upsertIntegrationConnectionHealth: check violation");
  });

  it("uses an injected client instead of the service factory", async () => {
    const c = chain({ data: STORED, error: null });
    const client = { from: () => c } as never;
    await getIntegrationConnectionHealth("zoom", CONN, client);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });
});
