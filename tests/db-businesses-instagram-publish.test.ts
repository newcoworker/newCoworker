import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { isInstagramPublishEnabled, updateInstagramPublishEnabled } from "@/lib/db/businesses";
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

describe("isInstagramPublishEnabled", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads only the one column it needs, for the right business", async () => {
    const m = readDb({ data: { instagram_publish_enabled: true }, error: null });
    await expect(isInstagramPublishEnabled(BIZ, m.db)).resolves.toBe(true);
    expect(m.from).toHaveBeenCalledWith("businesses");
    expect(m.select).toHaveBeenCalledWith("instagram_publish_enabled");
    expect(m.eq).toHaveBeenCalledWith("id", BIZ);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("is false when the owner turned Post to Instagram off", async () => {
    const m = readDb({ data: { instagram_publish_enabled: false }, error: null });
    await expect(isInstagramPublishEnabled(BIZ, m.db)).resolves.toBe(false);
  });

  it("fails CLOSED on a read error, a missing row, and a null column", async () => {
    const errored = readDb({ data: null, error: { message: "boom" } });
    await expect(isInstagramPublishEnabled(BIZ, errored.db)).resolves.toBe(false);

    const missing = readDb({ data: null, error: null });
    await expect(isInstagramPublishEnabled(BIZ, missing.db)).resolves.toBe(false);

    const nulled = readDb({ data: { instagram_publish_enabled: null }, error: null });
    await expect(isInstagramPublishEnabled(BIZ, nulled.db)).resolves.toBe(false);
  });

  it("falls back to the service client when no client is passed", async () => {
    const m = readDb({ data: { instagram_publish_enabled: true }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(m.db);
    await expect(isInstagramPublishEnabled(BIZ)).resolves.toBe(true);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });
});

describe("updateInstagramPublishEnabled", () => {
  beforeEach(() => vi.clearAllMocks());

  it("writes the flag for the right business", async () => {
    const m = writeDb();
    await updateInstagramPublishEnabled(BIZ, true, m.db);
    expect(m.from).toHaveBeenCalledWith("businesses");
    expect(m.update).toHaveBeenCalledWith({ instagram_publish_enabled: true });
    expect(m.eq).toHaveBeenCalledWith("id", BIZ);
  });

  it("writes false too", async () => {
    const m = writeDb();
    await updateInstagramPublishEnabled(BIZ, false, m.db);
    expect(m.update).toHaveBeenCalledWith({ instagram_publish_enabled: false });
  });

  it("throws on a write error, so the toggle can roll back", async () => {
    const m = writeDb({ message: "denied" });
    await expect(updateInstagramPublishEnabled(BIZ, false, m.db)).rejects.toThrow(
      "updateInstagramPublishEnabled: denied"
    );
  });

  it("falls back to the service client when no client is passed", async () => {
    const m = writeDb();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(m.db);
    await updateInstagramPublishEnabled(BIZ, true);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });
});
