import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/integrations/secrets", () => ({
  encryptIntegrationSecret: vi.fn((value: string | null | undefined) => (value ? `enc(${value})` : null)),
  decryptIntegrationSecret: vi.fn((value: string | null | undefined) => {
    if (!value) return null;
    const match = /^enc\((.*)\)$/.exec(value);
    return match ? match[1] : value;
  })
}));
vi.mock("@/lib/setmore/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/setmore/client")>("@/lib/setmore/client");
  return {
    SetmoreApiError: actual.SetmoreApiError,
    clearSetmoreTokenCache: vi.fn(),
    exchangeSetmoreRefreshToken: vi.fn(async () => ({ accessToken: "access", expiresIn: 600 }))
  };
});

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { encryptIntegrationSecret } from "@/lib/integrations/secrets";
import { clearSetmoreTokenCache, exchangeSetmoreRefreshToken, SetmoreApiError } from "@/lib/setmore/client";
import {
  deleteSetmoreConnection,
  getActiveSetmoreConnection,
  getActiveSetmoreConnectionId,
  getPublicSetmoreConnection,
  getSetmoreConnection,
  upsertSetmoreConnection
} from "@/lib/db/setmore-connections";

const BIZ = "11111111-1111-4111-8111-111111111111";

const STORED = {
  id: "sm-1",
  business_id: BIZ,
  refresh_token_encrypted: "enc(refresh-1)",
  default_service_key: "svc",
  default_staff_key: "st",
  account_label: "Scar",
  is_active: true,
  created_at: "2026-10-21T00:00:00.000Z",
  updated_at: "2026-10-21T00:00:00.000Z"
};

function chain() {
  const c = {
    select: vi.fn(),
    insert: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    eq: vi.fn(),
    single: vi.fn(),
    maybeSingle: vi.fn()
  };
  for (const key of ["select", "insert", "upsert", "update", "delete", "eq"] as const) {
    c[key].mockImplementation(() => c);
  }
  return c;
}

function useChains(...chains: ReturnType<typeof chain>[]) {
  let index = 0;
  vi.mocked(createSupabaseServiceClient).mockResolvedValue({
    from: vi.fn(() => chains[Math.min(index++, chains.length - 1)])
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(exchangeSetmoreRefreshToken).mockResolvedValue({ accessToken: "access", expiresIn: 600 });
});

describe("Setmore connection rows", () => {

  it("reads, decrypts, and hides the token", async () => {
    const read = chain();
    read.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    useChains(read);
    const row = await getSetmoreConnection(BIZ);
    expect(row?.refreshToken).toBe("refresh-1");
    expect(row).not.toHaveProperty("refresh_token_encrypted");

    const missing = chain();
    missing.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(missing);
    await expect(getSetmoreConnection(BIZ)).resolves.toBeNull();

    const broken = chain();
    broken.maybeSingle.mockResolvedValue({ data: null, error: { message: "boom" } });
    useChains(broken);
    await expect(getSetmoreConnection(BIZ)).rejects.toThrow(/getSetmoreConnection: boom/);

    const blank = chain();
    blank.maybeSingle.mockResolvedValue({
      data: { ...STORED, refresh_token_encrypted: "enc()" },
      error: null
    });
    useChains(blank);
    await expect(getSetmoreConnection(BIZ)).rejects.toThrow(/no stored refresh token/);
  });

  it("returns the active id and skips an inactive row", async () => {
    const id = chain();
    id.maybeSingle.mockResolvedValue({ data: { id: "sm-1" }, error: null });
    useChains(id);
    await expect(getActiveSetmoreConnectionId(BIZ)).resolves.toBe("sm-1");

    const none = chain();
    none.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(none);
    await expect(getActiveSetmoreConnectionId(BIZ)).resolves.toBeNull();

    const failed = chain();
    failed.maybeSingle.mockResolvedValue({ data: null, error: { message: "nope" } });
    useChains(failed);
    await expect(getActiveSetmoreConnectionId(BIZ)).rejects.toThrow(/getActiveSetmoreConnectionId/);

    const active = chain();
    active.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    useChains(active);
    await expect(getActiveSetmoreConnection(BIZ)).resolves.toMatchObject({ id: "sm-1", is_active: true });

    const inactive = chain();
    inactive.maybeSingle.mockResolvedValue({ data: { ...STORED, is_active: false }, error: null });
    useChains(inactive);
    await expect(getActiveSetmoreConnection(BIZ)).resolves.toBeNull();

    const absent = chain();
    absent.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(absent);
    await expect(getActiveSetmoreConnection(BIZ)).resolves.toBeNull();
  });

  it("returns the public row or null", async () => {
    const found = chain();
    found.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    useChains(found);
    const foundRow = await getPublicSetmoreConnection(BIZ);
    expect(foundRow).toMatchObject({ has_refresh_token: true });
    expect(foundRow).not.toHaveProperty("refresh_token_encrypted");

    const blank = chain();
    blank.maybeSingle.mockResolvedValue({ data: { ...STORED, refresh_token_encrypted: "" }, error: null });
    useChains(blank);
    await expect(getPublicSetmoreConnection(BIZ)).resolves.toMatchObject({ has_refresh_token: false });

    const missing = chain();
    missing.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(missing);
    await expect(getPublicSetmoreConnection(BIZ)).resolves.toBeNull();

    const failed = chain();
    failed.maybeSingle.mockResolvedValue({ data: null, error: { message: "down" } });
    useChains(failed);
    await expect(getPublicSetmoreConnection(BIZ)).rejects.toThrow(/getPublicSetmoreConnection/);
  });

  it("inserts a token and updates keys without replacing a saved token", async () => {
    const existing = chain();
    existing.maybeSingle.mockResolvedValue({ data: null, error: null });
    const saved = chain();
    saved.single.mockResolvedValue({ data: STORED, error: null });
    useChains(existing, saved);
    const created = await upsertSetmoreConnection(BIZ, {
      refreshToken: "  refresh-1  ",
      defaultServiceKey: " svc ",
      defaultStaffKey: "",
      accountLabel: "Scar"
    });
    expect(created.has_refresh_token).toBe(true);
    expect(exchangeSetmoreRefreshToken).toHaveBeenCalledWith("refresh-1");
    expect(encryptIntegrationSecret).toHaveBeenCalledWith("refresh-1");
    expect(saved.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        refresh_token_encrypted: "enc(refresh-1)",
        default_service_key: "svc",
        default_staff_key: null,
        account_label: "Scar",
        is_active: true
      }),
      { onConflict: "business_id" }
    );
    expect(clearSetmoreTokenCache).not.toHaveBeenCalled();

    const keep = chain();
    keep.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    const updated = chain();
    updated.single.mockResolvedValue({ data: { ...STORED, default_service_key: "next" }, error: null });
    useChains(keep, updated);
    await upsertSetmoreConnection(BIZ, { defaultServiceKey: "next" });
    expect(exchangeSetmoreRefreshToken).toHaveBeenCalledTimes(1);
    expect(updated.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        refresh_token_encrypted: "enc(refresh-1)",
        default_service_key: "next",
        default_staff_key: "st",
        account_label: "Scar"
      }),
      { onConflict: "business_id" }
    );

    const replace = chain();
    replace.maybeSingle.mockResolvedValue({ data: STORED, error: null });
    const replaced = chain();
    replaced.single.mockResolvedValue({ data: STORED, error: null });
    useChains(replace, replaced);
    await upsertSetmoreConnection(BIZ, { refreshToken: "new-token", defaultStaffKey: "other" });
    expect(exchangeSetmoreRefreshToken).toHaveBeenCalledWith("new-token");
    expect(clearSetmoreTokenCache).toHaveBeenCalledWith("sm-1");
  });

  it("rejects a refresh token Setmore will not exchange and does not write it", async () => {
    const existing = chain();
    existing.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(existing);
    vi.mocked(exchangeSetmoreRefreshToken).mockRejectedValueOnce(new SetmoreApiError("auth_failed", "no"));
    await expect(upsertSetmoreConnection(BIZ, { refreshToken: "bad" })).rejects.toMatchObject({
      code: "refresh_token_rejected"
    });
    expect(existing.upsert).not.toHaveBeenCalled();
    expect(encryptIntegrationSecret).not.toHaveBeenCalled();

    const down = chain();
    down.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(down);
    vi.mocked(exchangeSetmoreRefreshToken).mockRejectedValueOnce(
      new SetmoreApiError("upstream_timeout", "slow")
    );
    await expect(upsertSetmoreConnection(BIZ, { refreshToken: "bad" })).rejects.toMatchObject({
      code: "refresh_token_unverified"
    });
    expect(down.upsert).not.toHaveBeenCalled();

    const boom = chain();
    boom.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(boom);
    vi.mocked(exchangeSetmoreRefreshToken).mockRejectedValueOnce(new Error("socket"));
    await expect(upsertSetmoreConnection(BIZ, { refreshToken: "bad" })).rejects.toThrow(/socket/);
    expect(boom.upsert).not.toHaveBeenCalled();
  });

  it("rejects a missing, oversized, or unencryptable token and bad keys", async () => {
    const none = chain();
    none.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(none);
    await expect(upsertSetmoreConnection(BIZ, {})).rejects.toMatchObject({ code: "refresh_token_required" });

    const big = chain();
    big.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(big);
    await expect(upsertSetmoreConnection(BIZ, { refreshToken: "x".repeat(4001) })).rejects.toMatchObject({
      code: "refresh_token_invalid"
    });
    expect(exchangeSetmoreRefreshToken).not.toHaveBeenCalled();

    vi.mocked(encryptIntegrationSecret).mockReturnValueOnce(null);
    const emptyEnc = chain();
    emptyEnc.maybeSingle.mockResolvedValue({ data: null, error: null });
    useChains(emptyEnc);
    await expect(upsertSetmoreConnection(BIZ, { refreshToken: "ok" })).rejects.toMatchObject({
      code: "refresh_token_invalid"
    });

    await expect(upsertSetmoreConnection(BIZ, { refreshToken: "ok", defaultServiceKey: "k".repeat(201) })).rejects.toMatchObject({
      code: "service_key_invalid"
    });
    await expect(upsertSetmoreConnection(BIZ, { refreshToken: "ok", defaultStaffKey: "k".repeat(201) })).rejects.toMatchObject({
      code: "staff_key_invalid"
    });
    await expect(upsertSetmoreConnection(BIZ, { refreshToken: "ok", accountLabel: "k".repeat(201) })).rejects.toMatchObject({
      code: "account_label_invalid"
    });

    const failedRead = chain();
    failedRead.maybeSingle.mockResolvedValue({ data: null, error: { message: "read" } });
    useChains(failedRead);
    await expect(upsertSetmoreConnection(BIZ, { refreshToken: "ok" })).rejects.toThrow(/read/);

    const existing = chain();
    existing.maybeSingle.mockResolvedValue({ data: null, error: null });
    const failedWrite = chain();
    failedWrite.single.mockResolvedValue({ data: null, error: { message: "write" } });
    useChains(existing, failedWrite);
    await expect(upsertSetmoreConnection(BIZ, { refreshToken: "ok" })).rejects.toThrow(/write/);

    const existing2 = chain();
    existing2.maybeSingle.mockResolvedValue({ data: null, error: null });
    const emptyWrite = chain();
    emptyWrite.single.mockResolvedValue({ data: null, error: null });
    useChains(existing2, emptyWrite);
    await expect(upsertSetmoreConnection(BIZ, { refreshToken: "ok" })).rejects.toThrow(/no row/);
  });

  it("deletes the row and clears the cached access token", async () => {
    const found = chain();
    found.maybeSingle.mockResolvedValue({ data: { id: "sm-1" }, error: null });
    const removed = chain();
    removed.eq.mockResolvedValue({ error: null });
    useChains(found, removed);
    await deleteSetmoreConnection(BIZ);
    expect(clearSetmoreTokenCache).toHaveBeenCalledWith("sm-1");

    const missing = chain();
    missing.maybeSingle.mockResolvedValue({ data: null, error: null });
    const removed2 = chain();
    removed2.eq.mockResolvedValue({ error: null });
    useChains(missing, removed2);
    await deleteSetmoreConnection(BIZ);

    const badRead = chain();
    badRead.maybeSingle.mockResolvedValue({ data: null, error: { message: "read" } });
    useChains(badRead);
    await expect(deleteSetmoreConnection(BIZ)).rejects.toThrow(/read/);

    const found2 = chain();
    found2.maybeSingle.mockResolvedValue({ data: { id: "sm-1" }, error: null });
    const badDelete = chain();
    badDelete.eq.mockResolvedValue({ error: { message: "del" } });
    useChains(found2, badDelete);
    await expect(deleteSetmoreConnection(BIZ)).rejects.toThrow(/del/);
  });
});
