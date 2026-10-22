import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { isFacebookPublishEnabled, updateFacebookPublishEnabled } from "@/lib/db/businesses";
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

describe("isFacebookPublishEnabled", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads only the one column it needs, for the right business", async () => {
    const m = readDb({ data: { facebook_publish_enabled: true }, error: null });
    await expect(isFacebookPublishEnabled(BIZ, m.db)).resolves.toBe(true);
    expect(m.from).toHaveBeenCalledWith("businesses");
    expect(m.select).toHaveBeenCalledWith("facebook_publish_enabled");
    expect(m.eq).toHaveBeenCalledWith("id", BIZ);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("is false when the owner turned Post to Facebook off", async () => {
    const m = readDb({ data: { facebook_publish_enabled: false }, error: null });
    await expect(isFacebookPublishEnabled(BIZ, m.db)).resolves.toBe(false);
  });

  it("fails CLOSED on a read error, a missing row, and a null column", async () => {
    const errored = readDb({ data: null, error: { message: "boom" } });
    await expect(isFacebookPublishEnabled(BIZ, errored.db)).resolves.toBe(false);

    const missing = readDb({ data: null, error: null });
    await expect(isFacebookPublishEnabled(BIZ, missing.db)).resolves.toBe(false);

    const nulled = readDb({ data: { facebook_publish_enabled: null }, error: null });
    await expect(isFacebookPublishEnabled(BIZ, nulled.db)).resolves.toBe(false);
  });

  it("falls back to the service client when no client is passed", async () => {
    const m = readDb({ data: { facebook_publish_enabled: true }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(m.db);
    await expect(isFacebookPublishEnabled(BIZ)).resolves.toBe(true);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });
});

describe("updateFacebookPublishEnabled", () => {
  beforeEach(() => vi.clearAllMocks());

  it("writes the flag for the right business", async () => {
    const m = writeDb();
    await updateFacebookPublishEnabled(BIZ, true, m.db);
    expect(m.from).toHaveBeenCalledWith("businesses");
    expect(m.update).toHaveBeenCalledWith({ facebook_publish_enabled: true });
    expect(m.eq).toHaveBeenCalledWith("id", BIZ);
  });

  it("writes false too", async () => {
    const m = writeDb();
    await updateFacebookPublishEnabled(BIZ, false, m.db);
    expect(m.update).toHaveBeenCalledWith({ facebook_publish_enabled: false });
  });

  it("throws on a write error, so the toggle can roll back", async () => {
    const m = writeDb({ message: "denied" });
    await expect(updateFacebookPublishEnabled(BIZ, false, m.db)).rejects.toThrow(
      "updateFacebookPublishEnabled: denied"
    );
  });

  it("falls back to the service client when no client is passed", async () => {
    const m = writeDb();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(m.db);
    await updateFacebookPublishEnabled(BIZ, true);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });
});
