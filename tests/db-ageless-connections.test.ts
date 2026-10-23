/**
 * Per-business Ageless connection rows. The API key is encrypted. The
 * webhook token is minted here and is not an Ageless credential. Poll
 * status values stay in lockstep with the migration CHECK.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/integrations/secrets", () => ({
  encryptIntegrationSecret: vi.fn((value: string | null | undefined) => (value ? `enc(${value})` : null)),
  decryptIntegrationSecret: vi.fn((value: string | null | undefined) => {
    if (value === "bad") throw new Error("decrypt");
    if (!value) return null;
    const match = /^enc\((.*)\)$/.exec(value);
    return match ? match[1] : value;
  })
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { encryptIntegrationSecret } from "@/lib/integrations/secrets";
import {
  AGELESS_POLL_PAGE,
  AGELESS_POLL_STATUSES,
  AgelessConnectionError,
  deleteAgelessConnection,
  getAgelessConnection,
  getDashboardAgelessConnection,
  getPublicAgelessConnection,
  listAgelessConnectionsForPoll,
  stampAgelessPoll,
  stampAgelessWebhook,
  upsertAgelessConnection,
  type AgelessPollStatus
} from "@/lib/db/ageless-connections";

const BIZ = "11111111-1111-4111-8111-111111111111";
const AT = "2026-10-23T12:00:00.000Z";

const STORED = {
  id: "ag-1",
  business_id: BIZ,
  api_key_encrypted: "enc(secret)",
  api_base_url: "https://api.example.com/v1",
  webhook_token: "token-token-token-token-token",
  is_active: true,
  last_webhook_at: null,
  last_poll_at: null,
  last_poll_status: null,
  created_at: AT,
  updated_at: AT
};

type DbResult = { data?: unknown; error: { message: string } | null };

type Chain = {
  select: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  eq: ReturnType<typeof vi.fn>;
  order: ReturnType<typeof vi.fn>;
  maybeSingle: ReturnType<typeof vi.fn>;
  single: ReturnType<typeof vi.fn>;
  range: ReturnType<typeof vi.fn>;
  result: DbResult;
  then: (
    onFulfilled: (value: DbResult) => unknown,
    onRejected?: (reason: unknown) => unknown
  ) => Promise<unknown>;
};

function chain(): Chain {
  const c = { result: { data: null, error: null } as DbResult } as Chain;
  const self = () => c;
  c.select = vi.fn(self);
  c.upsert = vi.fn(self);
  c.update = vi.fn(self);
  c.delete = vi.fn(self);
  c.eq = vi.fn(self);
  c.order = vi.fn(self);
  c.maybeSingle = vi.fn();
  c.single = vi.fn();
  c.range = vi.fn();
  c.then = (onFulfilled, onRejected) => Promise.resolve(c.result).then(onFulfilled, onRejected);
  return c;
}

function useChains(...chains: Chain[]) {
  let index = 0;
  vi.mocked(createSupabaseServiceClient).mockResolvedValue({
    from: vi.fn(() => chains[Math.min(index++, chains.length - 1)])
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ageless connection reads", () => {
  it("decrypts the key and hides it from the public and dashboard shapes", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    useChains(read);
    const row = await getAgelessConnection(BIZ);
    expect(row?.apiKey).toBe("secret");
    expect(row).not.toHaveProperty("api_key_encrypted");

    const blankCipher = chain();
    blankCipher.maybeSingle.mockResolvedValue({ data: { ...STORED, api_key_encrypted: "enc()" }, error: null });
    useChains(blankCipher);
    await expect(getAgelessConnection(BIZ)).resolves.toMatchObject({ apiKey: null });

    const empty = chain();
    empty.maybeSingle.mockResolvedValue({ data: { ...STORED, api_key_encrypted: "" }, error: null });
    useChains(empty);
    await expect(getAgelessConnection(BIZ)).resolves.toMatchObject({ apiKey: null });

    const missing = chain();
    missing.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(missing);
    await expect(getAgelessConnection(BIZ)).resolves.toBeNull();

    const broken = chain();
    broken.maybeSingle.mockResolvedValue({ data: null, error: { message: "boom" } });
    useChains(broken);
    await expect(getAgelessConnection(BIZ)).rejects.toThrow("getAgelessConnection: boom");

    const bad = chain();
    bad.maybeSingle.mockResolvedValue({ data: { ...STORED, api_key_encrypted: "bad" }, error: null });
    useChains(bad);
    await expect(getAgelessConnection(BIZ)).rejects.toThrow("decrypt");
  });

  it("returns the public row without the token", async () => {
    const found = chain();
    found.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    useChains(found);
    const row = await getPublicAgelessConnection(BIZ);
    expect(row).toMatchObject({ has_api_key: true, business_id: BIZ });
    expect(row).not.toHaveProperty("webhook_token");
    expect(row).not.toHaveProperty("api_key_encrypted");

    const blank = chain();
    blank.maybeSingle.mockResolvedValue({ data: { ...STORED, api_key_encrypted: "" }, error: null });
    useChains(blank);
    await expect(getPublicAgelessConnection(BIZ)).resolves.toMatchObject({ has_api_key: false });

    const missing = chain();
    missing.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(missing);
    await expect(getPublicAgelessConnection(BIZ)).resolves.toBeNull();

    const failed = chain();
    failed.maybeSingle.mockResolvedValue({ data: null, error: { message: "down" } });
    useChains(failed);
    await expect(getPublicAgelessConnection(BIZ)).rejects.toThrow("getPublicAgelessConnection: down");
  });

  it("returns the dashboard row with the webhook token and not the key", async () => {
    const found = chain();
    found.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    useChains(found);
    const row = await getDashboardAgelessConnection(BIZ);
    expect(row).toMatchObject({ webhook_token: STORED.webhook_token, has_api_key: true });
    expect(row).not.toHaveProperty("apiKey");
    expect(row).not.toHaveProperty("api_key_encrypted");

    const missing = chain();
    missing.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(missing);
    await expect(getDashboardAgelessConnection(BIZ)).resolves.toBeNull();

    const failed = chain();
    failed.maybeSingle.mockResolvedValue({ data: null, error: { message: "down" } });
    useChains(failed);
    await expect(getDashboardAgelessConnection(BIZ)).rejects.toThrow("getDashboardAgelessConnection: down");
  });
});

describe("listAgelessConnectionsForPoll", () => {
  it("pages past the row cap and counts rows that will not decrypt", async () => {
    const page = Array.from({ length: AGELESS_POLL_PAGE }, (_, i) => ({
      ...STORED,
      id: `ag-${i}`,
      business_id: `biz-${i}`,
      api_key_encrypted: i === 3 ? "bad" : "enc(secret)"
    }));
    const list = chain();
    list.range
      .mockResolvedValueOnce({ data: page, error: null })
      .mockResolvedValueOnce({ data: [{ ...STORED, id: "ag-last", business_id: "biz-last" }], error: null });
    useChains(list);
    const result = await listAgelessConnectionsForPoll();
    expect(result.undecryptable).toBe(1);
    expect(result.connections).toHaveLength(AGELESS_POLL_PAGE);
    expect(result.connections[0]).not.toHaveProperty("api_key_encrypted");
    expect(result.connections.at(-1)?.business_id).toBe("biz-last");
    expect(list.range).toHaveBeenNthCalledWith(1, 0, AGELESS_POLL_PAGE - 1);
    expect(list.range).toHaveBeenNthCalledWith(2, AGELESS_POLL_PAGE, AGELESS_POLL_PAGE * 2 - 1);
    expect(list.eq).toHaveBeenCalledWith("is_active", true);
    expect(list.order).toHaveBeenCalledWith("business_id");
  });

  it("returns nothing when the table is empty or the read fails", async () => {
    const empty = chain();
    empty.range.mockResolvedValue({ data: null, error: null });
    useChains(empty);
    await expect(listAgelessConnectionsForPoll()).resolves.toEqual({ connections: [], undecryptable: 0 });

    const failed = chain();
    failed.range.mockResolvedValue({ data: null, error: { message: "boom" } });
    useChains(failed);
    await expect(listAgelessConnectionsForPoll()).rejects.toThrow("listAgelessConnectionsForPoll: boom");
  });
});

describe("upsertAgelessConnection", () => {
  it("mints a webhook token and can connect with no API key", async () => {
    const existing = chain();
    existing.maybeSingle.mockResolvedValue({ data: null, error: null });
    const saved = chain();
    saved.single.mockResolvedValue({ data: STORED, error: null });
    useChains(existing, saved);
    const created = await upsertAgelessConnection(BIZ, {});
    expect(created.webhook_token).toBe(STORED.webhook_token);
    expect(created.has_api_key).toBe(true);
    expect(created).not.toHaveProperty("api_key_encrypted");
    const payload = saved.upsert.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.api_key_encrypted).toBe("");
    expect(payload.api_base_url).toBeNull();
    expect(payload.is_active).toBe(true);
    expect(payload.webhook_token).toMatch(/^[A-Za-z0-9_-]{24,200}$/);
    expect(saved.upsert).toHaveBeenCalledWith(expect.any(Object), { onConflict: "business_id" });
    expect(encryptIntegrationSecret).not.toHaveBeenCalled();
  });

  it("keeps a stored key when the paste is empty, and replaces it when a new one is sent", async () => {
    const keep = chain();
    keep.maybeSingle.mockResolvedValue({ data: { ...STORED, is_active: false }, error: null });
    const kept = chain();
    kept.single.mockResolvedValue({ data: STORED, error: null });
    useChains(keep, kept);
    await upsertAgelessConnection(BIZ, { apiKey: "   ", apiBaseUrl: undefined });
    expect(kept.upsert.mock.calls[0][0]).toMatchObject({
      api_key_encrypted: "enc(secret)",
      api_base_url: STORED.api_base_url,
      webhook_token: STORED.webhook_token,
      is_active: false
    });

    const clear = chain();
    clear.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    const cleared = chain();
    cleared.single.mockResolvedValue({ data: { ...STORED, api_base_url: null }, error: null });
    useChains(clear, cleared);
    await upsertAgelessConnection(BIZ, { apiKey: null, apiBaseUrl: "  " });
    expect(cleared.upsert.mock.calls[0][0]).toMatchObject({
      api_key_encrypted: "enc(secret)",
      api_base_url: null
    });

    const clearNull = chain();
    clearNull.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    const clearedNull = chain();
    clearedNull.single.mockResolvedValue({ data: { ...STORED, api_base_url: null }, error: null });
    useChains(clearNull, clearedNull);
    await upsertAgelessConnection(BIZ, { apiBaseUrl: null });
    expect(clearedNull.upsert.mock.calls[0][0]).toMatchObject({ api_base_url: null });

    const replace = chain();
    replace.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    const replaced = chain();
    replaced.single.mockResolvedValue({ data: STORED, error: null });
    useChains(replace, replaced);
    await upsertAgelessConnection(BIZ, {
      apiKey: "  next-key  ",
      apiBaseUrl: " https://api.example.com/v2/ ",
      isActive: true
    });
    expect(encryptIntegrationSecret).toHaveBeenCalledWith("next-key");
    expect(replaced.upsert.mock.calls[0][0]).toMatchObject({
      api_key_encrypted: "enc(next-key)",
      api_base_url: "https://api.example.com/v2",
      is_active: true,
      webhook_token: STORED.webhook_token
    });
  });

  it("rejects a huge key, a private base URL, a bad base URL, and a failed write", async () => {
    const huge = chain();
    huge.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    useChains(huge);
    await expect(upsertAgelessConnection(BIZ, { apiKey: "k".repeat(4097) })).rejects.toMatchObject({
      code: "api_key_invalid"
    });

    const exact = chain();
    exact.maybeSingle.mockResolvedValue({ data: null, error: null });
    const exactSaved = chain();
    exactSaved.single.mockResolvedValue({ data: STORED, error: null });
    useChains(exact, exactSaved);
    await upsertAgelessConnection(BIZ, { apiKey: "k".repeat(4096), isActive: false });
    expect(exactSaved.upsert.mock.calls[0][0]).toMatchObject({
      api_key_encrypted: `enc(${"k".repeat(4096)})`,
      is_active: false
    });

    const priv = chain();
    priv.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    useChains(priv);
    await expect(upsertAgelessConnection(BIZ, { apiBaseUrl: "https://10.0.0.5" })).rejects.toBeInstanceOf(
      AgelessConnectionError
    );

    const bad = chain();
    bad.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    useChains(bad);
    await expect(upsertAgelessConnection(BIZ, { apiBaseUrl: "http://api.example.com" })).rejects.toMatchObject({
      code: "base_url_invalid"
    });

    const readFail = chain();
    readFail.maybeSingle.mockResolvedValue({ data: null, error: { message: "read" } });
    useChains(readFail);
    await expect(upsertAgelessConnection(BIZ, {})).rejects.toThrow("upsertAgelessConnection: read");

    const writeFail = chain();
    writeFail.maybeSingle.mockResolvedValue({ data: null, error: null });
    const write = chain();
    write.single.mockResolvedValue({ data: null, error: { message: "dup" } });
    useChains(writeFail, write);
    await expect(upsertAgelessConnection(BIZ, {})).rejects.toThrow("upsertAgelessConnection: dup");

    const emptyWrite = chain();
    emptyWrite.maybeSingle.mockResolvedValue({ data: null, error: null });
    const emptySaved = chain();
    emptySaved.single.mockResolvedValue({ data: null, error: null });
    useChains(emptyWrite, emptySaved);
    await expect(upsertAgelessConnection(BIZ, {})).rejects.toThrow("upsertAgelessConnection: no row");
  });
});

describe("ageless connection stamps and delete", () => {
  it("deletes the row", async () => {
    const ok = chain();
    useChains(ok);
    await deleteAgelessConnection(BIZ);
    expect(ok.delete).toHaveBeenCalled();
    expect(ok.eq).toHaveBeenCalledWith("business_id", BIZ);

    const failed = chain();
    failed.result = { error: { message: "no" } };
    useChains(failed);
    await expect(deleteAgelessConnection(BIZ)).rejects.toThrow("deleteAgelessConnection: no");
  });

  it("stamps the webhook and the poll, and refuses an unknown poll status", async () => {
    const hook = chain();
    useChains(hook);
    await stampAgelessWebhook(BIZ, AT);
    expect(hook.update).toHaveBeenCalledWith({ last_webhook_at: AT, updated_at: AT });

    const hookFail = chain();
    hookFail.result = { error: { message: "w" } };
    useChains(hookFail);
    await expect(stampAgelessWebhook(BIZ, AT)).rejects.toThrow("stampAgelessWebhook: w");

    const poll = chain();
    useChains(poll);
    await stampAgelessPoll(BIZ, "ok", AT);
    expect(poll.update).toHaveBeenCalledWith({ last_poll_at: AT, last_poll_status: "ok", updated_at: AT });

    const pollFail = chain();
    pollFail.result = { error: { message: "p" } };
    useChains(pollFail);
    await expect(stampAgelessPoll(BIZ, "http_error", AT)).rejects.toThrow("stampAgelessPoll: p");

    await expect(stampAgelessPoll(BIZ, "nope" as AgelessPollStatus, AT)).rejects.toMatchObject({
      code: "poll_status_invalid",
      name: "AgelessConnectionError"
    });
  });

  it("keeps every poll status in the migration CHECK", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const sql = readFileSync(
      join(root, "supabase/migrations/20261023213132_ageless_connections.sql"),
      "utf8"
    );
    expect(sql.length).toBeGreaterThan(0);
    for (const status of AGELESS_POLL_STATUSES) expect(sql).toContain(`'${status}'`);
    expect(sql).toContain(
      "grant select, insert, update, delete on table public.ageless_connections to service_role;"
    );
    expect(sql).toContain("enable row level security");
    expect(sql).not.toMatch(/to anon/);
    expect(sql).not.toMatch(/to authenticated/);
  });
});
