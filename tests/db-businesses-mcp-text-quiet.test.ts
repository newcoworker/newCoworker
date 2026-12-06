import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { isMcpTextQuietEnabled, updateMcpTextQuietEnabled } from "@/lib/db/businesses";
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

describe("isMcpTextQuietEnabled", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads only the one column it needs, for the right business", async () => {
    const m = readDb({ data: { mcp_sms_quiet_hours_enabled: true }, error: null });
    await expect(isMcpTextQuietEnabled(BIZ, m.db)).resolves.toBe(true);
    expect(m.from).toHaveBeenCalledWith("businesses");
    expect(m.select).toHaveBeenCalledWith("mcp_sms_quiet_hours_enabled");
    expect(m.eq).toHaveBeenCalledWith("id", BIZ);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("is false when the owner left the toggle off", async () => {
    const m = readDb({ data: { mcp_sms_quiet_hours_enabled: false }, error: null });
    await expect(isMcpTextQuietEnabled(BIZ, m.db)).resolves.toBe(false);
  });

  it("fails CLOSED on a read error, a missing row, and a null column", async () => {
    const errored = readDb({ data: null, error: { message: "boom" } });
    await expect(isMcpTextQuietEnabled(BIZ, errored.db)).resolves.toBe(false);

    const missing = readDb({ data: null, error: null });
    await expect(isMcpTextQuietEnabled(BIZ, missing.db)).resolves.toBe(false);

    const nulled = readDb({ data: { mcp_sms_quiet_hours_enabled: null }, error: null });
    await expect(isMcpTextQuietEnabled(BIZ, nulled.db)).resolves.toBe(false);
  });

  it("falls back to the service client when no client is passed", async () => {
    const m = readDb({ data: { mcp_sms_quiet_hours_enabled: true }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(m.db);
    await expect(isMcpTextQuietEnabled(BIZ)).resolves.toBe(true);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });
});

describe("updateMcpTextQuietEnabled", () => {
  beforeEach(() => vi.clearAllMocks());

  it("writes the flag for the right business", async () => {
    const m = writeDb();
    await updateMcpTextQuietEnabled(BIZ, true, m.db);
    expect(m.from).toHaveBeenCalledWith("businesses");
    expect(m.update).toHaveBeenCalledWith({ mcp_sms_quiet_hours_enabled: true });
    expect(m.eq).toHaveBeenCalledWith("id", BIZ);
  });

  it("writes false too", async () => {
    const m = writeDb();
    await updateMcpTextQuietEnabled(BIZ, false, m.db);
    expect(m.update).toHaveBeenCalledWith({ mcp_sms_quiet_hours_enabled: false });
  });

  it("throws on a write error, so the toggle can roll back", async () => {
    const m = writeDb({ message: "denied" });
    await expect(updateMcpTextQuietEnabled(BIZ, false, m.db)).rejects.toThrow(
      "updateMcpTextQuietEnabled: denied"
    );
  });

  it("falls back to the service client when no client is passed", async () => {
    const m = writeDb();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(m.db);
    await updateMcpTextQuietEnabled(BIZ, true);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });
});
