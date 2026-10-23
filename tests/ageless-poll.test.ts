/**
 * Ageless poll. Inactive rows are skipped. A list failure is stamped as
 * its reason. One bad lead does not stop the rest, and one bad business
 * does not stop the fleet.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/ageless-connections", () => ({
  listAgelessConnectionsForPoll: vi.fn(),
  stampAgelessPoll: vi.fn()
}));
vi.mock("@/lib/ageless/client", () => ({ listAgelessContacts: vi.fn() }));
vi.mock("@/lib/ageless/ingest", () => ({ ingestAgelessLead: vi.fn() }));

import { listAgelessConnectionsForPoll, stampAgelessPoll } from "@/lib/db/ageless-connections";
import type { AgelessConnectionRow } from "@/lib/db/ageless-connections";
import { listAgelessContacts } from "@/lib/ageless/client";
import { ingestAgelessLead } from "@/lib/ageless/ingest";
import { pollOneAgelessConnection, runAgelessPoll } from "@/lib/ageless/poll";
import { AGELESS_FIRST_POLL_LOOKBACK_MS } from "@/lib/ageless/catalog";
import type { AgelessLead } from "@/lib/ageless/parse";

const LEAD: AgelessLead = {
  kind: "new_contact",
  externalId: "c1",
  name: "Ada",
  phoneE164: "+13054885455",
  email: null,
  assessmentId: null,
  concerns: null,
  goal: null,
  treatments: null,
  score: null,
  imageUrl: null,
  createdAt: null
};

function conn(over: Partial<AgelessConnectionRow> = {}): AgelessConnectionRow {
  return {
    id: "row-1",
    business_id: "11111111-1111-4111-8111-111111111111",
    api_base_url: null,
    webhook_token: "token-token-token-token",
    is_active: true,
    last_webhook_at: null,
    last_poll_at: null,
    last_poll_status: null,
    created_at: "2026-10-23T00:00:00.000Z",
    updated_at: "2026-10-23T00:00:00.000Z",
    apiKey: "secret",
    ...over
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(stampAgelessPoll).mockResolvedValue(undefined);
  vi.mocked(listAgelessContacts).mockResolvedValue({
    ok: false,
    reason: "api_unpublished",
    message: "unpublished"
  });
  vi.mocked(ingestAgelessLead).mockResolvedValue({
    ok: true,
    contactId: "c",
    contactKey: "+13054885455",
    created: true,
    flowEnqueued: 1,
    tierBlocked: false,
    flowError: null
  });
});

describe("pollOneAgelessConnection", () => {
  it("skips a paused connection without listing", async () => {
    const list = vi.fn();
    const outcome = await pollOneAgelessConnection(conn({ is_active: false }), { list });
    expect(outcome).toEqual({
      businessId: conn().business_id,
      status: "skipped",
      filed: 0,
      skipped: 0,
      errors: 0,
      message: "Connection is paused"
    });
    expect(list).not.toHaveBeenCalled();
  });

  it("stamps a list failure and uses the saved cursor or a 24 hour lookback", async () => {
    const now = new Date("2026-10-23T12:00:00.000Z");
    const list = vi.fn(async () => ({
      ok: false as const,
      reason: "missing_base_url" as const,
      message: "No Ageless API base URL is saved"
    }));
    const failed = await pollOneAgelessConnection(conn({ last_poll_at: "2026-10-01T00:00:00.000Z" }), {
      list,
      now: () => now
    });
    expect(failed.status).toBe("missing_base_url");
    expect(failed.message).toBe("No Ageless API base URL is saved");
    const calls = list.mock.calls as unknown as Array<[{ since: string | null; catalog?: unknown }]>;
    expect(calls[0]?.[0]?.since).toBe("2026-10-01T00:00:00.000Z");
    expect(calls[0]?.[0]).not.toHaveProperty("catalog");

    const catalog = {
      listContactsPath: "/contacts",
      apiKeyHeader: "Authorization",
      apiKeyPrefix: "",
      sinceQueryParam: "since"
    };
    await pollOneAgelessConnection(conn(), {
      list,
      now: () => now,
      catalog
    });
    expect(calls[1]?.[0]?.since).toBe(
      new Date(now.getTime() - AGELESS_FIRST_POLL_LOOKBACK_MS).toISOString()
    );
    expect(calls[1]?.[0]?.catalog).toEqual(catalog);
  });

  it("counts filed, skipped, and thrown leads", async () => {
    const list = vi.fn(async () => ({ ok: true as const, leads: [LEAD, LEAD, LEAD], skipped: 4 }));
    const ingest = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, contactId: "c", contactKey: "+1", created: true, flowEnqueued: 0, tierBlocked: false, flowError: null })
      .mockResolvedValueOnce({ ok: false, reason: "missing_phone_and_email" })
      .mockRejectedValueOnce(new Error("row"));
    const outcome = await pollOneAgelessConnection(conn(), { list, ingest });
    expect(outcome).toMatchObject({ status: "ok", filed: 1, skipped: 5, errors: 1, message: null });
  });

  it("uses the module list and ingest when no deps are passed", async () => {
    const before = Date.now();
    const outcome = await pollOneAgelessConnection(conn());
    expect(outcome.status).toBe("api_unpublished");
    const since = new Date(vi.mocked(listAgelessContacts).mock.calls[0][0].since ?? "").getTime();
    const delta = before - since;
    expect(delta).toBeGreaterThanOrEqual(AGELESS_FIRST_POLL_LOOKBACK_MS - 1000);
    expect(delta).toBeLessThan(AGELESS_FIRST_POLL_LOOKBACK_MS + 5000);
    expect(ingestAgelessLead).not.toHaveBeenCalled();
  });
});

describe("runAgelessPoll", () => {
  it("stamps each business and keeps going when one poll throws", async () => {
    const paused = conn({ business_id: "b-paused", apiKey: "paused", is_active: false });
    const ok = conn({ business_id: "b-ok", apiKey: "ok" });
    const boom = conn({ business_id: "b-boom", apiKey: "boom" });
    const str = conn({ business_id: "b-str", apiKey: "str" });
    vi.mocked(listAgelessConnectionsForPoll).mockResolvedValue({
      connections: [paused, ok, boom, str],
      undecryptable: 2
    });
    vi.mocked(listAgelessContacts).mockImplementation(async (input) => {
      if (input.apiKey === "paused") throw new Error("should not list a paused row");
      if (input.apiKey === "boom") throw new Error("down");
      if (input.apiKey === "str") throw "nope";
      return { ok: true, leads: [LEAD], skipped: 0 };
    });
    const result = await runAgelessPoll();
    expect(result.undecryptable).toBe(2);
    expect(result.outcomes.map((row) => [row.businessId, row.status, row.message])).toEqual([
      ["b-paused", "skipped", "Connection is paused"],
      ["b-ok", "ok", null],
      ["b-boom", "http_error", "down"],
      ["b-str", "http_error", "nope"]
    ]);
    expect(result.outcomes[1]).toMatchObject({ filed: 1, errors: 0 });
    expect(result.outcomes[2]).toMatchObject({ errors: 1, filed: 0 });
    expect(stampAgelessPoll).toHaveBeenCalledTimes(2);
    expect(stampAgelessPoll).toHaveBeenCalledWith("b-paused", "skipped", expect.any(String));
    expect(stampAgelessPoll).toHaveBeenCalledWith("b-ok", "ok", expect.any(String));
    expect(ingestAgelessLead).toHaveBeenCalledWith("b-ok", LEAD);
  });

  it("returns an empty fleet with the undecryptable count", async () => {
    vi.mocked(listAgelessConnectionsForPoll).mockResolvedValue({ connections: [], undecryptable: 3 });
    await expect(runAgelessPoll()).resolves.toEqual({ outcomes: [], undecryptable: 3 });
    expect(stampAgelessPoll).not.toHaveBeenCalled();
  });
});
