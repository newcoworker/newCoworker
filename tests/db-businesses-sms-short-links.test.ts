import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import {
  getSmsShorteningSettings,
  updateSmsShorteningSettings
} from "@/lib/db/businesses";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const BIZ = "11111111-1111-4111-8111-111111111111";

/** Read chain: from().select().eq().maybeSingle() */
function readDb(result: { data: unknown; error: unknown }) {
  const maybeSingle = vi.fn().mockResolvedValue(result);
  const eq = vi.fn(() => ({ maybeSingle }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select }));
  return { db: { from } as never, from, select, eq, maybeSingle };
}

/** Write chain: from().update().eq() */
function writeDb(error: unknown = null) {
  const eq = vi.fn().mockResolvedValue({ error });
  const update = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ update }));
  return { db: { from } as never, from, update, eq };
}

describe("getSmsShorteningSettings", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads both columns for the right business and normalizes the list", async () => {
    const m = readDb({
      data: {
        sms_shortening_enabled: false,
        sms_never_shorten_domains: ["WWW.Example.COM", "example.com", "bad"]
      },
      error: null
    });
    await expect(getSmsShorteningSettings(BIZ, m.db)).resolves.toEqual({
      shorteningEnabled: false,
      neverShortenDomains: ["example.com"]
    });
    expect(m.from).toHaveBeenCalledWith("businesses");
    expect(m.select).toHaveBeenCalledWith("sms_shortening_enabled, sms_never_shorten_domains");
    expect(m.eq).toHaveBeenCalledWith("id", BIZ);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("fails open to the defaults on a read error, a missing row, and null columns", async () => {
    const errored = readDb({ data: null, error: { message: "boom" } });
    await expect(getSmsShorteningSettings(BIZ, errored.db)).resolves.toEqual({
      shorteningEnabled: true,
      neverShortenDomains: []
    });

    const missing = readDb({ data: null, error: null });
    await expect(getSmsShorteningSettings(BIZ, missing.db)).resolves.toEqual({
      shorteningEnabled: true,
      neverShortenDomains: []
    });

    const nulled = readDb({ data: { sms_shortening_enabled: null, sms_never_shorten_domains: null }, error: null });
    await expect(getSmsShorteningSettings(BIZ, nulled.db)).resolves.toEqual({
      shorteningEnabled: true,
      neverShortenDomains: []
    });
  });

  it("keeps shortening on for a non-array domain list", async () => {
    const m = readDb({
      data: { sms_shortening_enabled: true, sms_never_shorten_domains: "example.com" },
      error: null
    });
    await expect(getSmsShorteningSettings(BIZ, m.db)).resolves.toEqual({
      shorteningEnabled: true,
      neverShortenDomains: []
    });
  });

  it("fails open to the defaults on a thrown read", async () => {
    const maybeSingle = vi.fn().mockRejectedValue(new Error("db down"));
    const eq = vi.fn(() => ({ maybeSingle }));
    const select = vi.fn(() => ({ eq }));
    const from = vi.fn(() => ({ select }));
    await expect(getSmsShorteningSettings(BIZ, { from } as never)).resolves.toEqual({
      shorteningEnabled: true,
      neverShortenDomains: []
    });
  });

  it("fails open to the defaults when the service client itself throws", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no client"));
    await expect(getSmsShorteningSettings(BIZ)).resolves.toEqual({
      shorteningEnabled: true,
      neverShortenDomains: []
    });
  });

  it("falls back to the service client when no client is passed", async () => {
    const m = readDb({
      data: { sms_shortening_enabled: true, sms_never_shorten_domains: [] },
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(m.db);
    await expect(getSmsShorteningSettings(BIZ)).resolves.toEqual({
      shorteningEnabled: true,
      neverShortenDomains: []
    });
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });
});

describe("updateSmsShorteningSettings", () => {
  beforeEach(() => vi.clearAllMocks());

  it("writes both columns for the right business, domains normalized", async () => {
    const m = writeDb();
    await updateSmsShorteningSettings(
      BIZ,
      { shorteningEnabled: false, neverShortenDomains: ["WWW.Example.COM", "bad", "book.example.com"] },
      m.db
    );
    expect(m.from).toHaveBeenCalledWith("businesses");
    expect(m.update).toHaveBeenCalledWith({
      sms_shortening_enabled: false,
      sms_never_shorten_domains: ["example.com", "book.example.com"]
    });
    expect(m.eq).toHaveBeenCalledWith("id", BIZ);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("throws on a write error", async () => {
    const m = writeDb({ message: "denied" });
    await expect(
      updateSmsShorteningSettings(BIZ, { shorteningEnabled: true, neverShortenDomains: [] }, m.db)
    ).rejects.toThrow("updateSmsShorteningSettings: denied");
  });

  it("falls back to the service client when no client is passed", async () => {
    const m = writeDb();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(m.db);
    await updateSmsShorteningSettings(BIZ, { shorteningEnabled: true, neverShortenDomains: [] });
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });
});
