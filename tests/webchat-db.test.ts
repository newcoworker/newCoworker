import { beforeEach, describe, expect, it, vi } from "vitest";

type StubResult = {
  data?: unknown;
  error?: { message: string } | null;
  count?: number | null;
};

/**
 * Chainable + thenable PostgREST builder stub (same pattern as
 * tests/agent-tool-settings.test.ts): every chain method returns the
 * builder; awaiting it (or .single()/.maybeSingle()) resolves the
 * configured result.
 */
function makeBuilder(result: StubResult) {
  const b: Record<string, unknown> = {};
  for (const m of ["select", "eq", "in", "gt", "gte", "lt", "order", "limit", "range", "insert", "update", "delete"]) {
    b[m] = vi.fn(() => b);
  }
  b.single = vi.fn(async () => result);
  b.maybeSingle = vi.fn(async () => result);
  b.then = (resolve: (v: StubResult) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return b;
}

const supabaseStub = { from: vi.fn(), rpc: vi.fn() };

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => supabaseStub)
}));

import {
  appendWebchatMessage,
  claimWebchatJobForPlatform,
  completeWebchatJobFromPlatform,
  completeWebchatJobSilentlyFromPlatform,
  countWebchatUserMessagesSince,
  createWebchatSession,
  deleteWebchatMessage,
  failWebchatJobFromPlatform,
  getOrCreateWidgetSettings,
  getWebchatJobById,
  getWebchatJobForUserMessage,
  getWebchatMessageByClientId,
  getWebchatSessionById,
  getWebchatSessionByTokenHash,
  getWidgetSettingsByKeyHash,
  getWidgetSettingsForBusiness,
  insertWebchatJob,
  isWebchatUniqueViolation,
  listWebchatMessages,
  listWebchatMessagesSince,
  listWebchatSessionPage,
  reclaimStaleWebchatJobForPlatform,
  regenerateWidgetKey,
  serializeWebchatMessages,
  touchWebchatSession,
  updateWebchatSessionBrand,
  updateWebchatSessionContact,
  updateWebchatSessionMeta,
  updateWidgetSettings,
  webchatReplyEngine,
  WEBCHAT_ENGINE_HISTORY_MARKER,
  WEBCHAT_PLATFORM_RECLAIM_AFTER_MS,
  WEBCHAT_PLATFORM_WORKER_ID,
  type WebchatMessageRow
} from "@/lib/webchat/db";

const BIZ = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const JOB = "33333333-3333-4333-8333-333333333333";

// The injected-client variant reuses the same stub so queued
// mockReturnValueOnce builders serve both call styles.
const injected = supabaseStub as never;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("serializeWebchatMessages", () => {
  it("projects the API envelope", () => {
    const rows: WebchatMessageRow[] = [
      {
        id: 7,
        session_id: SESSION,
        business_id: BIZ,
        role: "assistant",
        content: "hi",
        created_at: "2026-07-10T00:00:00Z"
      }
    ];
    expect(serializeWebchatMessages(rows)).toEqual([
      { id: 7, role: "assistant", content: "hi", createdAt: "2026-07-10T00:00:00Z" }
    ]);
  });
});

describe("chat_widget_settings accessors", () => {
  it("getWidgetSettingsForBusiness returns the row / null / throws on error", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: { business_id: BIZ }, error: null }));
    expect(await getWidgetSettingsForBusiness(BIZ)).toEqual({ business_id: BIZ });

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    expect(await getWidgetSettingsForBusiness(BIZ, injected)).toBeNull();

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(getWidgetSettingsForBusiness(BIZ)).rejects.toThrow(
      "getWidgetSettingsForBusiness: x"
    );
  });

  it("getWidgetSettingsByKeyHash returns the row / null / throws on error", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: { business_id: BIZ }, error: null }));
    expect(await getWidgetSettingsByKeyHash("h")).toEqual({ business_id: BIZ });

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    expect(await getWidgetSettingsByKeyHash("h", injected)).toBeNull();

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(getWidgetSettingsByKeyHash("h")).rejects.toThrow("getWidgetSettingsByKeyHash: x");
  });

  it("getOrCreateWidgetSettings returns an existing row without inserting", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: { business_id: BIZ }, error: null }));
    expect(await getOrCreateWidgetSettings(BIZ)).toEqual({ business_id: BIZ });
    expect(supabaseStub.from).toHaveBeenCalledTimes(1);
  });

  it("getOrCreateWidgetSettings mints a disabled row with a fresh key on first touch", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    const insertBuilder = makeBuilder({ data: { business_id: BIZ, enabled: false }, error: null });
    supabaseStub.from.mockReturnValueOnce(insertBuilder);
    expect(await getOrCreateWidgetSettings(BIZ, injected)).toEqual({
      business_id: BIZ,
      enabled: false
    });
    const inserted = (insertBuilder.insert as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(inserted.enabled).toBe(false);
    expect(inserted.public_key).toMatch(/^ncw_pub_[0-9a-f]{64}$/);
    expect(inserted.public_key_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("getOrCreateWidgetSettings re-reads the winner on an insert race, else surfaces the error", async () => {
    // Race: miss → insert fails → winner re-read.
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "dup" } }));
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: { business_id: BIZ }, error: null }));
    expect(await getOrCreateWidgetSettings(BIZ)).toEqual({ business_id: BIZ });

    // No winner: the original insert error surfaces.
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "dup" } }));
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    await expect(getOrCreateWidgetSettings(BIZ)).rejects.toThrow("getOrCreateWidgetSettings: dup");
  });

  it("updateWidgetSettings patches + stamps updated_at, throws on error", async () => {
    const builder = makeBuilder({ data: { business_id: BIZ, enabled: true }, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    expect(await updateWidgetSettings(BIZ, { enabled: true })).toEqual({
      business_id: BIZ,
      enabled: true
    });
    const patch = (builder.update as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(patch.enabled).toBe(true);
    expect(typeof patch.updated_at).toBe("string");

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(updateWidgetSettings(BIZ, { enabled: false }, injected)).rejects.toThrow(
      "updateWidgetSettings: x"
    );
  });

  it("regenerateWidgetKey rotates to a fresh key pair, throws on error", async () => {
    const builder = makeBuilder({ data: { business_id: BIZ }, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    await regenerateWidgetKey(BIZ);
    const patch = (builder.update as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(patch.public_key).toMatch(/^ncw_pub_[0-9a-f]{64}$/);
    expect(patch.public_key_sha256).toMatch(/^[0-9a-f]{64}$/);

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(regenerateWidgetKey(BIZ, injected)).rejects.toThrow("regenerateWidgetKey: x");
  });
});

describe("webchat_sessions accessors", () => {
  it("createWebchatSession trims contact fields and coerces empties to null", async () => {
    const builder = makeBuilder({ data: { id: SESSION }, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    expect(await createWebchatSession(BIZ, "hash", { name: "  Ada ", email: "", phone: undefined }))
      .toEqual({ id: SESSION });
    const inserted = (builder.insert as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(inserted).toMatchObject({
      business_id: BIZ,
      session_token_sha256: "hash",
      visitor_name: "Ada",
      visitor_email: null,
      visitor_phone: null,
      visitor_meta: null
    });

    // Passive metadata rides the insert when provided.
    const withMeta = makeBuilder({ data: { id: SESSION }, error: null });
    supabaseStub.from.mockReturnValueOnce(withMeta);
    await createWebchatSession(BIZ, "hash", {}, { geo: { country: "US" } }, injected);
    expect((withMeta.insert as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({
      visitor_meta: { geo: { country: "US" } }
    });

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(createWebchatSession(BIZ, "hash", {}, null, injected)).rejects.toThrow(
      "createWebchatSession: x"
    );
  });

  it("getWebchatSessionByTokenHash returns row / null / throws", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: { id: SESSION }, error: null }));
    expect(await getWebchatSessionByTokenHash("h")).toEqual({ id: SESSION });

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    expect(await getWebchatSessionByTokenHash("h", injected)).toBeNull();

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(getWebchatSessionByTokenHash("h")).rejects.toThrow(
      "getWebchatSessionByTokenHash: x"
    );
  });

  it("updateWebchatSessionMeta overwrites visitor_meta / throws on error", async () => {
    const builder = makeBuilder({ data: null, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    await updateWebchatSessionMeta(SESSION, { pages: ["/a"] });
    expect(builder.update).toHaveBeenCalledWith({ visitor_meta: { pages: ["/a"] } });
    expect(builder.eq).toHaveBeenCalledWith("id", SESSION);

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(updateWebchatSessionMeta(SESSION, {}, injected)).rejects.toThrow(
      "updateWebchatSessionMeta: x"
    );
  });

  it("updateWebchatSessionContact merges only non-empty values and no-ops on an empty patch", async () => {
    const builder = makeBuilder({ data: null, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    await updateWebchatSessionContact(SESSION, { name: " Ada ", email: "a@b.com", phone: "  " });
    const patch = (builder.update as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(patch).toEqual({ visitor_name: "Ada", visitor_email: "a@b.com" });

    // Empty patch: no DB call at all.
    supabaseStub.from.mockClear();
    await updateWebchatSessionContact(SESSION, { name: "", phone: null }, injected);
    expect(supabaseStub.from).not.toHaveBeenCalled();

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(updateWebchatSessionContact(SESSION, { phone: "+1555" })).rejects.toThrow(
      "updateWebchatSessionContact: x"
    );
  });

  it("updateWebchatSessionBrand writes the brand and throws with context on error", async () => {
    const builder = makeBuilder({ data: null, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    await updateWebchatSessionBrand(SESSION, "fillrate");
    expect((builder.update as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual({
      brand: "fillrate"
    });

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(updateWebchatSessionBrand(SESSION, null)).rejects.toThrow(
      "updateWebchatSessionBrand: x"
    );
  });

  it("getWebchatSessionById returns row / null / throws", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: { id: SESSION }, error: null }));
    expect(await getWebchatSessionById(SESSION)).toEqual({ id: SESSION });

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    expect(await getWebchatSessionById(SESSION, injected)).toBeNull();

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(getWebchatSessionById(SESSION)).rejects.toThrow("getWebchatSessionById: x");
  });

  it("touchWebchatSession bumps last_seen_at, throws on error", async () => {
    const builder = makeBuilder({ data: null, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    await touchWebchatSession(SESSION);
    expect(builder.update).toHaveBeenCalled();

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(touchWebchatSession(SESSION, injected)).rejects.toThrow("touchWebchatSession: x");
  });

  it("listWebchatSessionPage attaches embed counts defensively", async () => {
    const rows = [
      { id: "s1", last_seen_at: "2026-08-01T00:00:00Z", webchat_messages: [{ count: 4 }] },
      { id: "s2", last_seen_at: "2026-08-01T00:00:00Z", webchat_messages: null },
      { id: "s3", last_seen_at: "2026-08-01T00:00:00Z", webchat_messages: [{ count: "garbage" }] },
      { id: "s4", last_seen_at: "2026-08-01T00:00:00Z", webchat_messages: [] }
    ];
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: rows, error: null }));
    const out = await listWebchatSessionPage(BIZ);
    expect(out.rows.map((s) => s.message_count)).toEqual([4, 0, 0, 0]);
    expect(out.rows[0]).not.toHaveProperty("webchat_messages");

    const limited = makeBuilder({ data: null, error: null });
    supabaseStub.from.mockReturnValueOnce(limited);
    expect(await listWebchatSessionPage(BIZ, { limit: 5 }, injected)).toEqual({
      rows: [],
      nextCursor: null
    });
    expect(limited.limit).toHaveBeenCalledWith(6);

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(listWebchatSessionPage(BIZ)).rejects.toThrow("listWebchatSessionPage: x");
  });

});

describe("webchat_messages accessors", () => {
  it("appendWebchatMessage inserts the row (with the idempotency key when given), throws on error", async () => {
    const builder = makeBuilder({ data: { id: 1 }, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    expect(await appendWebchatMessage(SESSION, BIZ, "user", "hi")).toEqual({ id: 1 });
    expect(builder.insert).toHaveBeenCalledWith({
      session_id: SESSION,
      business_id: BIZ,
      role: "user",
      content: "hi",
      client_message_id: null
    });

    const keyed = makeBuilder({ data: { id: 2 }, error: null });
    supabaseStub.from.mockReturnValueOnce(keyed);
    await appendWebchatMessage(SESSION, BIZ, "user", "hi", { clientMessageId: "cid-1" });
    expect((keyed.insert as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({
      client_message_id: "cid-1"
    });

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(appendWebchatMessage(SESSION, BIZ, "user", "hi", {}, injected)).rejects.toThrow(
      "appendWebchatMessage: x"
    );
  });

  it("isWebchatUniqueViolation matches 23505 / duplicate-key shapes only", () => {
    expect(isWebchatUniqueViolation(new Error("appendWebchatMessage: 23505"))).toBe(true);
    expect(isWebchatUniqueViolation(new Error("duplicate key value violates"))).toBe(true);
    expect(isWebchatUniqueViolation("Duplicate Key somewhere")).toBe(true);
    expect(isWebchatUniqueViolation(new Error("connection reset"))).toBe(false);
  });

  it("getWebchatMessageByClientId returns row / null / throws", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: { id: 3 }, error: null }));
    expect(await getWebchatMessageByClientId(SESSION, "cid")).toEqual({ id: 3 });

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    expect(await getWebchatMessageByClientId(SESSION, "cid", injected)).toBeNull();

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(getWebchatMessageByClientId(SESSION, "cid")).rejects.toThrow(
      "getWebchatMessageByClientId: x"
    );
  });

  it("deleteWebchatMessage deletes by id, throws on error", async () => {
    const builder = makeBuilder({ data: null, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    await deleteWebchatMessage(9);
    expect(builder.delete).toHaveBeenCalled();
    expect(builder.eq).toHaveBeenCalledWith("id", 9);

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(deleteWebchatMessage(9, injected)).rejects.toThrow("deleteWebchatMessage: x");
  });

  it("listWebchatMessages returns rows / [] / throws", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: [{ id: 1 }], error: null }));
    expect(await listWebchatMessages(SESSION)).toEqual([{ id: 1 }]);

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    expect(await listWebchatMessages(SESSION, injected)).toEqual([]);

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(listWebchatMessages(SESSION)).rejects.toThrow("listWebchatMessages: x");
  });

  it("listWebchatMessagesSince cursors by id, throws on error", async () => {
    const builder = makeBuilder({ data: [{ id: 9 }], error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    expect(await listWebchatMessagesSince(SESSION, 8)).toEqual([{ id: 9 }]);
    expect(builder.gt).toHaveBeenCalledWith("id", 8);

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    expect(await listWebchatMessagesSince(SESSION, 0, injected)).toEqual([]);

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(listWebchatMessagesSince(SESSION, 0)).rejects.toThrow(
      "listWebchatMessagesSince: x"
    );
  });

  it("countWebchatUserMessagesSince returns the count / 0 / throws", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ count: 12, error: null }));
    expect(await countWebchatUserMessagesSince(BIZ, "2026-01-01")).toBe(12);

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ count: null, error: null }));
    expect(await countWebchatUserMessagesSince(BIZ, "2026-01-01", injected)).toBe(0);

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ count: null, error: { message: "x" } }));
    await expect(countWebchatUserMessagesSince(BIZ, "2026-01-01")).rejects.toThrow(
      "countWebchatUserMessagesSince: x"
    );
  });
});

describe("webchat_jobs accessors", () => {
  const jobInput = {
    businessId: BIZ,
    sessionId: SESSION,
    userMessageId: 5,
    inputMessages: [{ role: "user" as const, content: "hi" }],
    statelessInputMessages: null,
    rowboatConversationId: null
  };

  it("insertWebchatJob maps camelCase → columns, throws on error", async () => {
    const builder = makeBuilder({ data: { id: JOB }, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    expect(await insertWebchatJob(jobInput)).toEqual({ id: JOB });
    expect(builder.insert).toHaveBeenCalledWith({
      business_id: BIZ,
      session_id: SESSION,
      user_message_id: 5,
      input_messages: jobInput.inputMessages,
      stateless_input_messages: null,
      rowboat_conversation_id: null
    });

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(insertWebchatJob(jobInput, injected)).rejects.toThrow("insertWebchatJob: x");
  });

  it("getWebchatJobForUserMessage returns the newest job / null / throws", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: { id: JOB }, error: null }));
    expect(await getWebchatJobForUserMessage(5)).toEqual({ id: JOB });

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    expect(await getWebchatJobForUserMessage(5, injected)).toBeNull();

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(getWebchatJobForUserMessage(5)).rejects.toThrow("getWebchatJobForUserMessage: x");
  });

  it("getWebchatJobById returns row / null / throws", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: { id: JOB }, error: null }));
    expect(await getWebchatJobById(JOB)).toEqual({ id: JOB });

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    expect(await getWebchatJobById(JOB, injected)).toBeNull();

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(getWebchatJobById(JOB)).rejects.toThrow("getWebchatJobById: x");
  });

  it("getWebchatJobById selects the pre-built turn inputs for the Gemini engine", async () => {
    const builder = makeBuilder({ data: { id: JOB }, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    await getWebchatJobById(JOB);
    const selected = (builder.select as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(selected).toContain("input_messages");
    expect(selected).toContain("stateless_input_messages");
  });
});

describe("webchatReplyEngine", () => {
  it("reads 'gemini' only when stored exactly, defaulting everything else to 'vps'", () => {
    expect(webchatReplyEngine({ reply_engine: "gemini" })).toBe("gemini");
    expect(webchatReplyEngine({ reply_engine: "vps" })).toBe("vps");
    expect(webchatReplyEngine({})).toBe("vps");
    expect(webchatReplyEngine({ reply_engine: undefined })).toBe("vps");
  });
});

describe("platform-engine job lifecycle", () => {
  const jobRow = { id: JOB, session_id: SESSION, business_id: BIZ };

  it("claimWebchatJobForPlatform claims a queued job with the conditional update", async () => {
    const builder = makeBuilder({ data: { id: JOB, status: "processing" }, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    expect(await claimWebchatJobForPlatform(JOB)).toEqual({ id: JOB, status: "processing" });
    const patch = (builder.update as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(patch).toMatchObject({
      status: "processing",
      claimed_by: WEBCHAT_PLATFORM_WORKER_ID
    });
    expect(typeof patch.claimed_at).toBe("string");
    // The queued-only filter IS the race lock against a live worker.
    expect(builder.eq).toHaveBeenCalledWith("id", JOB);
    expect(builder.eq).toHaveBeenCalledWith("status", "queued");
  });

  it("claimWebchatJobForPlatform returns null on a lost race, throws on error", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    expect(await claimWebchatJobForPlatform(JOB, injected)).toBeNull();

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(claimWebchatJobForPlatform(JOB)).rejects.toThrow(
      "claimWebchatJobForPlatform: x"
    );
  });

  it("completeWebchatJobFromPlatform commits atomically through the RPC (with the history marker)", async () => {
    supabaseStub.rpc.mockResolvedValueOnce({ data: 42, error: null });
    expect(await completeWebchatJobFromPlatform(jobRow, "Reply text")).toBe(42);
    expect(supabaseStub.rpc).toHaveBeenCalledWith("webchat_job_complete_platform", {
      p_job_id: JOB,
      p_content: "Reply text",
      p_history_marker: WEBCHAT_ENGINE_HISTORY_MARKER,
      p_cost_micros: null,
      p_model: null,
      p_prompt_tokens: null,
      p_output_tokens: null,
      p_tool_rounds: null,
      p_refused_over_cap: null
    });

    // bigint may arrive as a string through PostgREST.
    supabaseStub.rpc.mockResolvedValueOnce({ data: "43", error: null });
    expect(await completeWebchatJobFromPlatform(jobRow, "Reply", null, injected)).toBe(43);
  });

  it("completeWebchatJobFromPlatform persists the turn stats (cost clamped to a non-negative integer)", async () => {
    supabaseStub.rpc.mockResolvedValueOnce({ data: 44, error: null });
    expect(
      await completeWebchatJobFromPlatform(jobRow, "Reply", {
        costMicros: 17.4,
        model: "gemini-2.5-flash-lite",
        promptTokens: 100,
        outputTokens: 20,
        toolRounds: 1,
        refusedOverCap: false
      })
    ).toBe(44);
    expect(supabaseStub.rpc).toHaveBeenCalledWith("webchat_job_complete_platform", {
      p_job_id: JOB,
      p_content: "Reply",
      p_history_marker: WEBCHAT_ENGINE_HISTORY_MARKER,
      p_cost_micros: 17,
      p_model: "gemini-2.5-flash-lite",
      p_prompt_tokens: 100,
      p_output_tokens: 20,
      p_tool_rounds: 1,
      p_refused_over_cap: false
    });

    // A negative estimate can never write a negative ledger row.
    supabaseStub.rpc.mockResolvedValueOnce({ data: 45, error: null });
    await completeWebchatJobFromPlatform(jobRow, "Reply", {
      costMicros: -3,
      model: "m",
      promptTokens: null,
      outputTokens: null,
      toolRounds: 0,
      refusedOverCap: true
    });
    expect(vi.mocked(supabaseStub.rpc).mock.calls.at(-1)?.[1]).toMatchObject({
      p_cost_micros: 0,
      p_prompt_tokens: null,
      p_refused_over_cap: true
    });
  });

  it("reclaimStaleWebchatJobForPlatform steals only a stale PLATFORM claim", async () => {
    const now = new Date("2026-07-14T17:00:00Z");
    const builder = makeBuilder({ data: { id: JOB, status: "processing" }, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    expect(await reclaimStaleWebchatJobForPlatform(JOB, injected, now)).toEqual({
      id: JOB,
      status: "processing"
    });
    // Guards: processing rows only, the platform's own claimed_by only,
    // and only claims older than the reclaim window.
    expect(builder.eq).toHaveBeenCalledWith("status", "processing");
    expect(builder.eq).toHaveBeenCalledWith("claimed_by", WEBCHAT_PLATFORM_WORKER_ID);
    expect(builder.lt).toHaveBeenCalledWith(
      "claimed_at",
      new Date(now.getTime() - WEBCHAT_PLATFORM_RECLAIM_AFTER_MS).toISOString()
    );
  });

  it("reclaimStaleWebchatJobForPlatform returns null when healthy/raced, throws on error", async () => {
    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: null }));
    expect(await reclaimStaleWebchatJobForPlatform(JOB)).toBeNull();

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(reclaimStaleWebchatJobForPlatform(JOB)).rejects.toThrow(
      "reclaimStaleWebchatJobForPlatform: x"
    );
  });

  it("completeWebchatJobFromPlatform surfaces RPC errors and malformed ids", async () => {
    supabaseStub.rpc.mockResolvedValueOnce({ data: null, error: { message: "x" } });
    await expect(completeWebchatJobFromPlatform(jobRow, "Reply")).rejects.toThrow(
      "completeWebchatJobFromPlatform: x"
    );

    supabaseStub.rpc.mockResolvedValueOnce({ data: "not-a-number", error: null });
    await expect(completeWebchatJobFromPlatform(jobRow, "Reply")).rejects.toThrow(
      "non-numeric message id"
    );
  });

  it("failWebchatJobFromPlatform bounds the taxonomy and guards to THIS claim generation", async () => {
    const builder = makeBuilder({ data: null, error: null });
    supabaseStub.from.mockReturnValueOnce(builder);
    await failWebchatJobFromPlatform(JOB, "c".repeat(200), "d".repeat(600), "2026-07-14T17:00:00Z");
    const patch = (builder.update as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(patch.status).toBe("error");
    expect((patch.error_code as string).length).toBe(100);
    expect((patch.error_detail as string).length).toBe(500);
    // Never stamps 'error' over a committed reply or a fresh reclaim.
    expect(builder.eq).toHaveBeenCalledWith("status", "processing");
    expect(builder.eq).toHaveBeenCalledWith("claimed_by", WEBCHAT_PLATFORM_WORKER_ID);
    expect(builder.eq).toHaveBeenCalledWith("claimed_at", "2026-07-14T17:00:00Z");

    supabaseStub.from.mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(
      failWebchatJobFromPlatform(JOB, "code", "detail", "2026-07-14T17:00:00Z", injected)
    ).rejects.toThrow("failWebchatJobFromPlatform: x");
  });

  it("completeWebchatJobSilentlyFromPlatform flips the job done with no message row, guarding to THIS claim generation", async () => {
    const sessionBuilder = makeBuilder({ data: null, error: null });
    const jobBuilder = makeBuilder({ data: null, error: null });
    supabaseStub.from
      .mockReturnValueOnce(sessionBuilder)
      .mockReturnValueOnce(jobBuilder);
    await completeWebchatJobSilentlyFromPlatform(
      { id: JOB, session_id: SESSION },
      "2026-07-14T17:00:00Z",
      injected
    );
    // No webchat_messages write anywhere: the session bump and the job
    // flip are the only writes.
    expect(supabaseStub.from).toHaveBeenNthCalledWith(1, "webchat_sessions");
    expect(supabaseStub.from).toHaveBeenNthCalledWith(2, "webchat_jobs");
    expect(sessionBuilder.eq).toHaveBeenCalledWith("id", SESSION);
    const patch = (jobBuilder.update as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(patch.status).toBe("done");
    expect(patch.completed_at).toBeTruthy();
    // Never flips a committed reply or a fresh reclaim.
    expect(jobBuilder.eq).toHaveBeenCalledWith("id", JOB);
    expect(jobBuilder.eq).toHaveBeenCalledWith("status", "processing");
    expect(jobBuilder.eq).toHaveBeenCalledWith("claimed_by", WEBCHAT_PLATFORM_WORKER_ID);
    expect(jobBuilder.eq).toHaveBeenCalledWith("claimed_at", "2026-07-14T17:00:00Z");
  });

  it("completeWebchatJobSilentlyFromPlatform tolerates a failed session bump but throws on a failed job flip", async () => {
    const sessionBuilder = makeBuilder({ data: null, error: { message: "bump failed" } });
    const jobBuilder = makeBuilder({ data: null, error: null });
    supabaseStub.from
      .mockReturnValueOnce(sessionBuilder)
      .mockReturnValueOnce(jobBuilder);
    await expect(
      completeWebchatJobSilentlyFromPlatform(
        { id: JOB, session_id: SESSION },
        "2026-07-14T17:00:00Z"
      )
    ).resolves.toBeUndefined();

    supabaseStub.from
      .mockReturnValueOnce(makeBuilder({ data: null, error: null }))
      .mockReturnValueOnce(makeBuilder({ data: null, error: { message: "x" } }));
    await expect(
      completeWebchatJobSilentlyFromPlatform(
        { id: JOB, session_id: SESSION },
        "2026-07-14T17:00:00Z",
        injected
      )
    ).rejects.toThrow("completeWebchatJobSilentlyFromPlatform: x");
  });
});
