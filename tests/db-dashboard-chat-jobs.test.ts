import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));

import {
  insertChatJob,
  completeChatJob,
  releaseHeldChatJob,
  failHeldChatJob,
  getChatJobById,
  getInFlightChatJobForThread,
  checkInFlightChatJobEditGate,
  IN_FLIGHT_CHAT_JOB_MAX_AGE_MS,
  serializeChatJobStatus,
  type DashboardChatJobRow,
  type DashboardChatJobStatus
} from "@/lib/db/dashboard-chat-jobs";

type Chain = {
  select: ReturnType<typeof vi.fn>;
  insert: ReturnType<typeof vi.fn>;
  eq: ReturnType<typeof vi.fn>;
  neq: ReturnType<typeof vi.fn>;
  in: ReturnType<typeof vi.fn>;
  gte: ReturnType<typeof vi.fn>;
  order: ReturnType<typeof vi.fn>;
  limit: ReturnType<typeof vi.fn>;
  single: ReturnType<typeof vi.fn>;
  maybeSingle: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};

function chain(): Chain {
  const c: Chain = {
    select: vi.fn(() => c),
    insert: vi.fn(() => c),
    update: vi.fn(() => c),
    eq: vi.fn(() => c),
    neq: vi.fn(() => c),
    in: vi.fn(() => c),
    gte: vi.fn(() => c),
    order: vi.fn(() => c),
    limit: vi.fn(() => c),
    single: vi.fn(),
    maybeSingle: vi.fn()
  };
  return c;
}

function makeDb(c: Chain) {
  return { from: vi.fn(() => c) };
}

const BIZ = "11111111-1111-4111-8111-111111111111";
const THREAD = "33333333-3333-4333-8333-333333333333";
const JOB_ID = "55555555-5555-4555-8555-555555555555";
const USER_MSG_ID = 42;

const FAKE_INPUT = [
  { role: "system" as const, content: "OWNER MODE..." },
  { role: "user" as const, content: "[Dashboard] hi" }
];

const FAKE_STATELESS = [
  ...FAKE_INPUT.slice(0, 1),
  { role: "system" as const, content: "Recent conversation context: ..." },
  FAKE_INPUT[1]
];

const FAKE_STATE = { agentId: "rep-1", lastTool: "search" };

const ROW_FIXTURE: DashboardChatJobRow = {
  id: JOB_ID,
  business_id: BIZ,
  thread_id: THREAD,
  user_message_id: USER_MSG_ID,
  status: "queued",
  attempts: 0,
  claimed_by: null,
  claimed_at: null,
  assistant_message_id: null,
  input_messages: FAKE_INPUT,
  stateless_input_messages: FAKE_STATELESS,
  can_manage_aiflows: null,
  rowboat_conversation_id: "rb-conv",
  rowboat_state: FAKE_STATE,
  turn_lease_token: null,
  error_code: null,
  error_detail: null,
  result_drafts: null,
  created_at: "2026-05-08T16:00:00Z",
  started_at: null,
  completed_at: null
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("insertChatJob", () => {
  it("forwards every required column to the insert payload", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: ROW_FIXTURE, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));

    const row = await insertChatJob({
      businessId: BIZ,
      threadId: THREAD,
      userMessageId: USER_MSG_ID,
      inputMessages: FAKE_INPUT,
      statelessInputMessages: FAKE_STATELESS,
      rowboatConversationId: "rb-conv",
      rowboatState: FAKE_STATE
    });

    expect(row).toEqual(ROW_FIXTURE);
    expect(c.insert).toHaveBeenCalledWith({
      business_id: BIZ,
      thread_id: THREAD,
      user_message_id: USER_MSG_ID,
      input_messages: FAKE_INPUT,
      stateless_input_messages: FAKE_STATELESS,
      rowboat_conversation_id: "rb-conv",
      rowboat_state: FAKE_STATE
    });
    expect(c.insert.mock.calls[0][0]).not.toHaveProperty("turn_lease_token");
  });

  it("passes statelessInputMessages = null through to the row (fresh-thread case has no fallback)", async () => {
    const c = chain();
    c.single.mockResolvedValue({
      data: { ...ROW_FIXTURE, stateless_input_messages: null },
      error: null
    });
    defaultClientSpy.mockReturnValue(makeDb(c));

    await insertChatJob({
      businessId: BIZ,
      threadId: THREAD,
      userMessageId: USER_MSG_ID,
      inputMessages: FAKE_INPUT,
      statelessInputMessages: null,
      rowboatConversationId: null,
      rowboatState: null
    });

    const insertedPayload = c.insert.mock.calls[0][0];
    expect(insertedPayload.stateless_input_messages).toBeNull();
    expect(insertedPayload.rowboat_conversation_id).toBeNull();
    expect(insertedPayload.rowboat_state).toBeNull();
    expect(insertedPayload).not.toHaveProperty("turn_lease_token");
  });

  it("stores a turn lease token when the caller is holding the thread", async () => {
    const c = chain();
    c.single.mockResolvedValue({
      data: { ...ROW_FIXTURE, turn_lease_token: "66666666-6666-4666-8666-666666666666" },
      error: null
    });
    defaultClientSpy.mockReturnValue(makeDb(c));

    await insertChatJob({
      businessId: BIZ,
      threadId: THREAD,
      userMessageId: USER_MSG_ID,
      inputMessages: FAKE_INPUT,
      statelessInputMessages: null,
      rowboatConversationId: null,
      rowboatState: null,
      turnLeaseToken: "66666666-6666-4666-8666-666666666666"
    });

    expect(c.insert.mock.calls[0][0].turn_lease_token).toBe(
      "66666666-6666-4666-8666-666666666666"
    );
  });

  it("throws when supabase returns an error, caller can rely on a thrown Error to surface as a 500", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: null, error: { message: "boom" } });
    defaultClientSpy.mockReturnValue(makeDb(c));

    await expect(
      insertChatJob({
        businessId: BIZ,
        threadId: THREAD,
        userMessageId: USER_MSG_ID,
        inputMessages: FAKE_INPUT,
        statelessInputMessages: null,
        rowboatConversationId: null,
        rowboatState: null
      })
    ).rejects.toThrow(/insertChatJob.*boom/);
  });

  it("holds a platform inline turn as processing so the worker claim (queued only) skips it", async () => {
    const c = chain();
    c.single.mockResolvedValue({
      data: { ...ROW_FIXTURE, status: "processing", claimed_by: "vercel-inline" },
      error: null
    });
    defaultClientSpy.mockReturnValue(makeDb(c));

    await insertChatJob({
      businessId: BIZ,
      threadId: THREAD,
      userMessageId: USER_MSG_ID,
      inputMessages: FAKE_INPUT,
      statelessInputMessages: null,
      rowboatConversationId: null,
      rowboatState: null,
      holdForPlatform: true
    });

    const inserted = c.insert.mock.calls[0][0];
    expect(inserted.status).toBe("processing");
    expect(inserted.claimed_by).toBe("vercel-inline");
    expect(inserted.attempts).toBe(1);
    expect(inserted.claimed_at).toBe(inserted.started_at);
    expect(inserted.claimed_at).toEqual(expect.any(String));
    expect(inserted).not.toHaveProperty("turn_lease_token");
  });

  it("stores a turn lease token only when the caller holds one", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: ROW_FIXTURE, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));
    const token = "66666666-6666-4666-8666-666666666666";

    await insertChatJob({
      businessId: BIZ,
      threadId: THREAD,
      userMessageId: USER_MSG_ID,
      inputMessages: FAKE_INPUT,
      statelessInputMessages: null,
      rowboatConversationId: null,
      rowboatState: null,
      holdForPlatform: true,
      turnLeaseToken: token
    });

    expect(c.insert.mock.calls[0][0].turn_lease_token).toBe(token);
  });

  it("stores the fail-closed manage_aiflows snapshot when the caller computed it", async () => {
    const c = chain();
    c.single.mockResolvedValue({
      data: { ...ROW_FIXTURE, can_manage_aiflows: true },
      error: null
    });
    defaultClientSpy.mockReturnValue(makeDb(c));

    await insertChatJob({
      businessId: BIZ,
      threadId: THREAD,
      userMessageId: USER_MSG_ID,
      inputMessages: FAKE_INPUT,
      statelessInputMessages: null,
      rowboatConversationId: null,
      rowboatState: null,
      canManageAiflows: true
    });

    expect(c.insert.mock.calls[0][0].can_manage_aiflows).toBe(true);
  });

  it("stores a false snapshot for a staff-initiated turn, and omits the column when the caller passes nothing", async () => {
    const c = chain();
    c.single.mockResolvedValue({
      data: { ...ROW_FIXTURE, can_manage_aiflows: false },
      error: null
    });
    defaultClientSpy.mockReturnValue(makeDb(c));

    await insertChatJob({
      businessId: BIZ,
      threadId: THREAD,
      userMessageId: USER_MSG_ID,
      inputMessages: FAKE_INPUT,
      statelessInputMessages: null,
      rowboatConversationId: null,
      rowboatState: null,
      canManageAiflows: false
    });
    expect(c.insert.mock.calls[0][0].can_manage_aiflows).toBe(false);

    vi.mocked(c.single).mockClear();
    c.single.mockResolvedValue({ data: ROW_FIXTURE, error: null });
    await insertChatJob({
      businessId: BIZ,
      threadId: THREAD,
      userMessageId: USER_MSG_ID,
      inputMessages: FAKE_INPUT,
      statelessInputMessages: null,
      rowboatConversationId: null,
      rowboatState: null
    });
    // Omitted, so a database without the column yet still accepts the row
    // (same pattern as turn_lease_token); the row reads NULL and the gate
    // treats that as not permitted.
    expect(c.insert.mock.calls[1][0]).not.toHaveProperty("can_manage_aiflows");
  });
});

describe("held platform jobs", () => {
  function heldDb() {
    const c = chain();
    defaultClientSpy.mockReturnValue(makeDb(c));
    return c;
  }

  it("completes a held job with the assistant id and drafts", async () => {
    const c = heldDb();
    c.maybeSingle.mockResolvedValue({ data: { id: JOB_ID }, error: null });
    const drafts = [{ kind: "agent", name: "Helper" }];
    const ok = await completeChatJob(JOB_ID, { assistantMessageId: 7, drafts });
    expect(ok).toBe(true);
    expect(c.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "done",
        assistant_message_id: 7,
        result_drafts: drafts,
        error_code: null,
        error_detail: null
      })
    );
    expect(c.eq).toHaveBeenCalledWith("id", JOB_ID);
    expect(c.eq).toHaveBeenCalledWith("status", "processing");
    expect(c.eq).toHaveBeenCalledWith("claimed_by", "vercel-inline");
  });

  it("returns false when the held row is no longer ours", async () => {
    const c = heldDb();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    const ok = await completeChatJob(JOB_ID, { assistantMessageId: 7, drafts: null });
    expect(ok).toBe(false);
  });

  it("throws when the update errors", async () => {
    const c = heldDb();
    c.maybeSingle.mockResolvedValue({ data: null, error: { message: "boom" } });
    await expect(
      completeChatJob(JOB_ID, { assistantMessageId: 7, drafts: null })
    ).rejects.toThrow(/completeChatJob: boom/);
  });

  it("uses an injected client instead of the service client", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: { id: JOB_ID }, error: null });
    const ok = await completeChatJob(
      JOB_ID,
      { assistantMessageId: 7, drafts: null },
      makeDb(c) as never
    );
    expect(ok).toBe(true);
    expect(defaultClientSpy).not.toHaveBeenCalled();
  });

  it("releases a held job back to queued for the worker", async () => {
    const c = heldDb();
    c.maybeSingle.mockResolvedValue({ data: { id: JOB_ID }, error: null });
    const ok = await releaseHeldChatJob(JOB_ID);
    expect(ok).toBe(true);
    expect(c.update).toHaveBeenCalledWith({
      status: "queued",
      claimed_by: null,
      claimed_at: null
    });
  });

  it("marks a held job error and clips the detail", async () => {
    const c = heldDb();
    c.maybeSingle.mockResolvedValue({ data: { id: JOB_ID }, error: null });
    const ok = await failHeldChatJob(JOB_ID, "inline_background_failed", "x".repeat(600));
    expect(ok).toBe(true);
    const patch = c.update.mock.calls[0][0];
    expect(patch.status).toBe("error");
    expect(patch.error_code).toBe("inline_background_failed");
    expect(patch.error_detail).toHaveLength(500);
  });
});

describe("getChatJobById", () => {
  it("returns null when the row doesn't exist (idempotent on stale id)", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));

    const row = await getChatJobById(JOB_ID);
    expect(row).toBeNull();
  });

  it("returns the row when present", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: ROW_FIXTURE, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));

    const row = await getChatJobById(JOB_ID);
    expect(row).toEqual(ROW_FIXTURE);
  });

  it("throws on supabase error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: { message: "rls denied" } });
    defaultClientSpy.mockReturnValue(makeDb(c));

    await expect(getChatJobById(JOB_ID)).rejects.toThrow(/getChatJobById.*rls denied/);
  });
});

describe("getInFlightChatJobForThread", () => {
  it("returns the newest still-running job for the thread (default service client)", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: ROW_FIXTURE, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));

    const row = await getInFlightChatJobForThread(THREAD);

    expect(row).toEqual(ROW_FIXTURE);
    // Only queued/processing rows for THIS thread, freshest first, capped at 1.
    expect(c.eq).toHaveBeenCalledWith("thread_id", THREAD);
    expect(c.in).toHaveBeenCalledWith("status", ["queued", "processing"]);
    expect(c.order).toHaveBeenCalledWith("created_at", { ascending: false });
    expect(c.limit).toHaveBeenCalledWith(1);
    // The freshness floor is "now minus the max-age window".
    const gteArg = c.gte.mock.calls[0];
    expect(gteArg[0]).toBe("created_at");
    const floorMs = Date.parse(gteArg[1] as string);
    expect(Date.now() - floorMs).toBeGreaterThanOrEqual(IN_FLIGHT_CHAT_JOB_MAX_AGE_MS - 5000);
    expect(Date.now() - floorMs).toBeLessThanOrEqual(IN_FLIGHT_CHAT_JOB_MAX_AGE_MS + 5000);
  });

  it("uses the explicit client when one is passed (no default service client created)", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });

    const row = await getInFlightChatJobForThread(THREAD, makeDb(c) as never);

    expect(row).toBeNull();
    expect(defaultClientSpy).not.toHaveBeenCalled();
  });

  it("throws on supabase error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: { message: "rls denied" } });
    defaultClientSpy.mockReturnValue(makeDb(c));

    await expect(getInFlightChatJobForThread(THREAD)).rejects.toThrow(
      /getInFlightChatJobForThread.*rls denied/
    );
  });
});

describe("checkInFlightChatJobEditGate", () => {
  function gateDb(rows: Array<{ can_manage_aiflows: boolean | null }>) {
    const c = chain();
    c.limit.mockResolvedValue({ data: rows, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));
    return c;
  }

  it("allows with reason allowed when exactly one fresh worker-claimed job carries a true bit", async () => {
    const c = gateDb([{ can_manage_aiflows: true }]);
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: true,
      reason: "allowed"
    });
    expect(c.eq).toHaveBeenCalledWith("business_id", BIZ);
    expect(c.eq).toHaveBeenCalledWith("status", "processing");
    expect(c.neq).toHaveBeenCalledWith("claimed_by", "vercel-inline");
    expect(c.limit).toHaveBeenCalledWith(2);
    // The freshness floor is "now minus the max-age window".
    const gteArg = c.gte.mock.calls[0];
    expect(gteArg[0]).toBe("claimed_at");
    const floorMs = Date.parse(gteArg[1] as string);
    expect(Date.now() - floorMs).toBeGreaterThanOrEqual(IN_FLIGHT_CHAT_JOB_MAX_AGE_MS - 5000);
    expect(Date.now() - floorMs).toBeLessThanOrEqual(IN_FLIGHT_CHAT_JOB_MAX_AGE_MS + 5000);
  });

  it("reports role when the bit is false (staff-initiated turn), even with the toggle on", async () => {
    gateDb([{ can_manage_aiflows: false }]);
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: false,
      reason: "role"
    });
  });

  it("reports null_bit when the bit is NULL (pre-migration row, or an insert that omitted it)", async () => {
    gateDb([{ can_manage_aiflows: null }]);
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: false,
      reason: "null_bit"
    });
  });

  it("reports no_job when no processing job exists at all (a tool call with no turn behind it)", async () => {
    gateDb([]);
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: false,
      reason: "no_job"
    });
  });

  it("reports multiple_jobs when two worker jobs are in flight (the caller cannot be attributed to one)", async () => {
    gateDb([{ can_manage_aiflows: true }, { can_manage_aiflows: true }]);
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: false,
      reason: "multiple_jobs"
    });
  });

  it("reports stale_claim when a processing job exists but no fresh claim does (the worker is gone)", async () => {
    const c = chain();
    c.limit
      .mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: [{ id: JOB_ID }], error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: false,
      reason: "stale_claim"
    });
  });

  it("reports read_error when the first lookup fails (a DB blip must not open the gate)", async () => {
    const c = chain();
    c.limit.mockResolvedValue({ data: null, error: { message: "boom" } });
    defaultClientSpy.mockReturnValue(makeDb(c));
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: false,
      reason: "read_error"
    });
  });

  it("reports read_error when the stale-claim lookup fails", async () => {
    const c = chain();
    c.limit
      .mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "boom" } });
    defaultClientSpy.mockReturnValue(makeDb(c));
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: false,
      reason: "read_error"
    });
  });

  it("reports no_job when the query returns no rows object (data null, no error)", async () => {
    const c = chain();
    c.limit.mockResolvedValue({ data: null, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: false,
      reason: "no_job"
    });
  });

  it("reports no_job when the stale-claim lookup returns no rows object (data null, no error)", async () => {
    const c = chain();
    c.limit
      .mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: null, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: false,
      reason: "no_job"
    });
  });

  it("reports read_error when the stale-claim lookup throws a non-Error value", async () => {
    const c = chain();
    c.limit
      .mockResolvedValueOnce({ data: [], error: null })
      .mockRejectedValueOnce("boom");
    defaultClientSpy.mockReturnValue(makeDb(c));
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: false,
      reason: "read_error"
    });
  });

  it("reports read_error when the read throws a non-Error value (a DB blip must not open the gate)", async () => {
    const c = chain();
    c.limit.mockRejectedValue("boom");
    defaultClientSpy.mockReturnValue(makeDb(c));
    await expect(checkInFlightChatJobEditGate(BIZ)).resolves.toEqual({
      allowed: false,
      reason: "read_error"
    });
  });

  it("uses the explicit client when one is passed (no default service client created)", async () => {
    const c = chain();
    c.limit.mockResolvedValue({ data: [{ can_manage_aiflows: true }], error: null });
    await expect(checkInFlightChatJobEditGate(BIZ, makeDb(c) as never)).resolves.toEqual({
      allowed: true,
      reason: "allowed"
    });
    expect(defaultClientSpy).not.toHaveBeenCalled();
  });
});

describe("checkInFlightChatJobEditGate with a jobId", () => {
  const JOB_A = "66666666-6666-4666-8666-666666666666";
  const JOB_B = "77777777-7777-4777-8777-777777777777";
  const WORKER = "worker-1";
  const NOW = new Date().toISOString();
  const STALE = "2020-01-01T00:00:00.000Z";

  type ScopedRow = {
    can_manage_aiflows: boolean | null;
    status: DashboardChatJobStatus;
    claimed_by: string | null;
    claimed_at: string | null;
  };

  function scopedRow(overrides: Partial<ScopedRow> = {}): ScopedRow {
    return {
      can_manage_aiflows: true,
      status: "processing",
      claimed_by: WORKER,
      claimed_at: NOW,
      ...overrides
    };
  }

  // The business-level rows the fallback lookup would see: two fresh
  // worker jobs, so any fall-through answers multiple_jobs and any
  // scoped verdict proves the gate resolved against the named job.
  const TWO_BUSINESS_JOBS = [{ can_manage_aiflows: true }, { can_manage_aiflows: false }];

  function scopedDb(
    row: ScopedRow | null,
    businessRows: Array<{ can_manage_aiflows: boolean | null }> = TWO_BUSINESS_JOBS
  ) {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: row, error: null });
    c.limit.mockResolvedValue({ data: businessRows, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));
    return c;
  }

  it("resolves an owner turn against its own job when two worker chats overlap (allowed, not multiple_jobs)", async () => {
    const c = scopedDb(scopedRow({ can_manage_aiflows: true }));
    await expect(
      checkInFlightChatJobEditGate(BIZ, undefined, { jobId: JOB_A })
    ).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(c.eq).toHaveBeenCalledWith("id", JOB_A);
    expect(c.eq).toHaveBeenCalledWith("business_id", BIZ);
    // The business-level lookup never ran: no multiple_jobs ambiguity.
    expect(c.limit).not.toHaveBeenCalled();
  });

  it("resolves a staff turn against its own job when two worker chats overlap (role, not multiple_jobs)", async () => {
    const c = scopedDb(scopedRow({ can_manage_aiflows: false }));
    await expect(
      checkInFlightChatJobEditGate(BIZ, undefined, { jobId: JOB_B })
    ).resolves.toEqual({ allowed: false, reason: "role" });
    expect(c.eq).toHaveBeenCalledWith("id", JOB_B);
    expect(c.limit).not.toHaveBeenCalled();
  });

  it("reports null_bit when the named job carries a NULL bit, even with another fresh job in flight", async () => {
    const c = scopedDb(scopedRow({ can_manage_aiflows: null }));
    await expect(
      checkInFlightChatJobEditGate(BIZ, undefined, { jobId: JOB_A })
    ).resolves.toEqual({ allowed: false, reason: "null_bit" });
    expect(c.limit).not.toHaveBeenCalled();
  });

  it("falls back to the business-level lookup when the job id names no row (behaves exactly as today)", async () => {
    const c = scopedDb(null, [{ can_manage_aiflows: true }]);
    await expect(
      checkInFlightChatJobEditGate(BIZ, undefined, { jobId: JOB_A })
    ).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(c.limit).toHaveBeenCalledWith(2);
  });

  it("falls back when the named job is not processing (a done job is not the in-flight turn)", async () => {
    const c = scopedDb(scopedRow({ status: "done" }), [{ can_manage_aiflows: true }]);
    await expect(
      checkInFlightChatJobEditGate(BIZ, undefined, { jobId: JOB_A })
    ).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(c.limit).toHaveBeenCalledWith(2);
  });

  it("falls back when the named job is held by the platform inline path (it never produces a webhook call)", async () => {
    const c = scopedDb(scopedRow({ claimed_by: "vercel-inline" }), [
      { can_manage_aiflows: true }
    ]);
    await expect(
      checkInFlightChatJobEditGate(BIZ, undefined, { jobId: JOB_A })
    ).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(c.limit).toHaveBeenCalledWith(2);
  });

  it("falls back when the named job's claim is stale (its worker is gone)", async () => {
    const c = scopedDb(scopedRow({ claimed_at: STALE }), [{ can_manage_aiflows: true }]);
    await expect(
      checkInFlightChatJobEditGate(BIZ, undefined, { jobId: JOB_A })
    ).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(c.limit).toHaveBeenCalledWith(2);
  });

  it("reports read_error when the scoped lookup fails, without falling back to the ambiguous business lookup", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: { message: "boom" } });
    defaultClientSpy.mockReturnValue(makeDb(c));
    await expect(
      checkInFlightChatJobEditGate(BIZ, undefined, { jobId: JOB_A })
    ).resolves.toEqual({ allowed: false, reason: "read_error" });
    expect(c.limit).not.toHaveBeenCalled();
  });

  it("reports read_error when the scoped lookup throws", async () => {
    const c = chain();
    c.maybeSingle.mockRejectedValue("boom");
    defaultClientSpy.mockReturnValue(makeDb(c));
    await expect(
      checkInFlightChatJobEditGate(BIZ, undefined, { jobId: JOB_A })
    ).resolves.toEqual({ allowed: false, reason: "read_error" });
  });

  it("uses the explicit client when one is passed (no default service client created)", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: scopedRow(), error: null });
    await expect(
      checkInFlightChatJobEditGate(BIZ, makeDb(c) as never, { jobId: JOB_A })
    ).resolves.toEqual({ allowed: true, reason: "allowed" });
    expect(defaultClientSpy).not.toHaveBeenCalled();
  });
});

describe("serializeChatJobStatus", () => {
  it("drops worker-internal fields the browser MUST NOT see", async () => {
    const out = serializeChatJobStatus(ROW_FIXTURE);
    // input_messages and stateless_input_messages contain system
    // preambles (OWNER_PREAMBLE, customer memories) the user shouldn't
    // see in raw form. claimed_by/claimed_at and attempts are
    // worker-internal accounting. rowboat_conversation_id is opaque.
    expect(out).not.toHaveProperty("input_messages");
    expect(out).not.toHaveProperty("stateless_input_messages");
    expect(out).not.toHaveProperty("claimed_by");
    expect(out).not.toHaveProperty("claimed_at");
    expect(out).not.toHaveProperty("attempts");
    expect(out).not.toHaveProperty("rowboat_conversation_id");
    expect(out).not.toHaveProperty("rowboat_state");
    expect(out).not.toHaveProperty("turn_lease_token");
    expect(out).not.toHaveProperty("can_manage_aiflows");
    expect(out).not.toHaveProperty("business_id");
  });

  it("exposes exactly the fields the client renders against", async () => {
    const out = serializeChatJobStatus(ROW_FIXTURE);
    expect(out).toEqual({
      id: JOB_ID,
      threadId: THREAD,
      userMessageId: USER_MSG_ID,
      status: "queued",
      assistantMessageId: null,
      errorCode: null,
      errorDetail: null,
      createdAt: ROW_FIXTURE.created_at,
      startedAt: null,
      completedAt: null,
      drafts: null
    });
  });

  it("exposes creation drafts when a detached inline turn stored them", () => {
    const drafts = [{ kind: "aiflow", definition: { version: 1 }, warnings: [] }];
    const out = serializeChatJobStatus({ ...ROW_FIXTURE, result_drafts: drafts });
    expect(out.drafts).toEqual(drafts);
    expect(out).not.toHaveProperty("result_drafts");
  });

  it("surfaces error_code + error_detail when the worker reports a failure", async () => {
    const out = serializeChatJobStatus({
      ...ROW_FIXTURE,
      status: "error",
      error_code: "rowboat_http_500",
      error_detail: "upstream sad"
    });
    expect(out.status).toBe("error");
    expect(out.errorCode).toBe("rowboat_http_500");
    expect(out.errorDetail).toBe("upstream sad");
  });
});
