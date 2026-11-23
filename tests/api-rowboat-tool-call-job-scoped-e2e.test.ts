import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

// End-to-end style coverage for the job-scoped flow-edit gate: the REAL
// route plus the REAL gate, with only the JWT verifier, the toggle read,
// the edit core, and the Supabase client stubbed. The existing route test
// file (tests/api-rowboat-tool-call-route.test.ts) mocks the gate itself,
// so it can only assert the id is passed through; here the gate reads
// fake dashboard_chat_jobs rows, which is what proves two overlapping
// worker chats no longer collapse into multiple_jobs once the worker
// sends its job id.
//
// Mock surface copied from that file, minus its dashboard-chat-jobs stub
// (the gate runs for real here) and minus its supabase/server stub (the
// gate reads through createSupabaseServiceClient here).
const { verifyMock, resolveBusinessMock, serviceClientMock } = vi.hoisted(() => ({
  verifyMock: vi.fn(),
  resolveBusinessMock: vi.fn(async (projectId: string) => projectId),
  serviceClientMock: vi.fn()
}));
vi.mock("@/lib/rowboat/webhook-jwt", () => ({
  verifyRowboatWebhookJwt: verifyMock,
  resolveRowboatWebhookClaims: vi.fn(async (token: string) => verifyMock(token))
}));

vi.mock("@/lib/db/vps-gateway-tokens", () => ({
  resolveBusinessIdForRowboatProject: resolveBusinessMock
}));

vi.mock("@/lib/db/agent-tool-settings", () => ({
  isAgentToolEnabled: vi.fn()
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: serviceClientMock
}));

vi.mock("@/lib/customer-tools/handlers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/customer-tools/handlers")>();
  return {
    E164_RE: actual.E164_RE,
    lookupCustomerByPhone: vi.fn(),
    setCustomerDisplayName: vi.fn(),
    appendCustomerPinnedNote: vi.fn()
  };
});

vi.mock("@/lib/telnyx/messaging", () => ({
  getTelnyxMessagingForBusiness: vi.fn(),
  sendTelnyxSms: vi.fn()
}));

vi.mock("@/lib/sms/opt-outs", () => ({
  checkSmsOptOut: vi.fn()
}));

vi.mock("@/lib/email/owner-mailbox", () => ({
  sendFromOwnerMailbox: vi.fn(),
  sendFromMailboxConnection: vi.fn()
}));

vi.mock("@/lib/voice-tools/connections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/voice-tools/connections")>();
  return {
    ...actual,
    listMailCapableConnections: vi.fn(async () => [])
  };
});

vi.mock("@/lib/db/email-log", () => ({
  recordOutboundAssistantEmail: vi.fn()
}));

vi.mock("@/lib/knowledge-tools/handlers", () => ({
  lookupBusinessKnowledge: vi.fn()
}));

vi.mock("@/lib/calendar-tools/handlers", () => ({
  findCalendarSlots: vi.fn(),
  bookCalendarAppointment: vi.fn()
}));

vi.mock("@/lib/calendar-tools/waitlist-join", () => ({
  joinCalendarWaitlist: vi.fn()
}));

vi.mock("@/lib/db/logs", () => ({
  insertCoworkerLog: vi.fn()
}));

vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: vi.fn()
}));

vi.mock("@/lib/ai-flows/manual-run-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-flows/manual-run-tool")>();
  return {
    runAiflowToolArgsSchema: actual.runAiflowToolArgsSchema,
    listAiFlowsTool: vi.fn(),
    runAiFlowTool: vi.fn()
  };
});

vi.mock("@/lib/ai-flows/agent-start-flow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-flows/agent-start-flow")>();
  return {
    startAiflowForContactArgsSchema: actual.startAiflowForContactArgsSchema,
    startAiFlowForContactTool: vi.fn()
  };
});

vi.mock("@/lib/ai-flows/edit-flow-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-flows/edit-flow-tool")>();
  return {
    editAiflowToolArgsSchema: actual.editAiflowToolArgsSchema,
    editAiFlowTool: vi.fn()
  };
});

vi.mock("@/lib/ai-flows/undo-flow-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-flows/undo-flow-tool")>();
  return {
    undoAiflowToolArgsSchema: actual.undoAiflowToolArgsSchema,
    undoAiFlowEditTool: vi.fn()
  };
});

vi.mock("@/lib/sms/schedule-text", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sms/schedule-text")>();
  return {
    scheduleTextArgsSchema: actual.scheduleTextArgsSchema,
    scheduleTextTool: vi.fn()
  };
});

vi.mock("@/lib/notifications/preferences-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/notifications/preferences-tool")>();
  return { ...actual, applyNotificationPreferenceToggles: vi.fn() };
});

import { POST } from "@/app/api/rowboat/tool-call/route";
import { verifyRowboatWebhookJwt } from "@/lib/rowboat/webhook-jwt";
import { isAgentToolEnabled } from "@/lib/db/agent-tool-settings";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { editAiFlowTool } from "@/lib/ai-flows/edit-flow-tool";

const BIZ = "11111111-1111-4111-8111-111111111111";
const JOB_A = "55555555-5555-4555-8555-555555555555";
const JOB_B = "66666666-6666-4666-8666-666666666666";

function makeContent(name: string, args: unknown): string {
  return JSON.stringify({
    toolCall: {
      id: "call-1",
      type: "function",
      function: { name, arguments: JSON.stringify(args) }
    }
  });
}

function claimsFor(content: string, overrides: Partial<Record<string, string>> = {}) {
  return {
    requestId: "req-1",
    projectId: BIZ,
    bodyHash: crypto.createHash("sha256").update(content, "utf8").digest("hex"),
    ...overrides
  };
}

function makeRequest(content: string, jobId?: string): Request {
  return new Request("http://localhost/api/rowboat/tool-call", {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature-jwt": "jwt" },
    body: JSON.stringify(
      jobId ? { requestId: "req-1", content, jobId } : { requestId: "req-1", content }
    )
  });
}

function editContent(): string {
  return makeContent("dashboard_edit_aiflow", {
    flow: "Clever Update Leads",
    instructions: "Change the update note wording"
  });
}

type ChainCall = { method: string; args: unknown[] };

// Fake dashboard_chat_jobs table with two fresh processing jobs for one
// business: JOB_A started by an owner (may manage flows), JOB_B by a
// staff teammate (may not). The scoped lookup (maybeSingle) answers for
// the named job; the business-level lookup (limit) answers two rows, so
// any fall-through to it reports multiple_jobs. Every chain is recorded,
// so the test can prove which lookup ran.
function makeFakeDb(scopedCanManage: boolean) {
  const chains: ChainCall[][] = [];
  const scopedRow = {
    can_manage_aiflows: scopedCanManage,
    status: "processing",
    claimed_by: "worker-1",
    claimed_at: new Date().toISOString()
  };
  const businessRows = [{ can_manage_aiflows: true }, { can_manage_aiflows: false }];
  const from = (table: string) => {
    if (table !== "dashboard_chat_jobs") throw new Error(`unexpected table ${table}`);
    const calls: ChainCall[] = [];
    chains.push(calls);
    const chain: Record<string, (...args: unknown[]) => unknown> = {};
    const step =
      (method: string) =>
      (...args: unknown[]) => {
        calls.push({ method, args });
        return chain;
      };
    chain.select = step("select");
    chain.eq = step("eq");
    chain.neq = step("neq");
    chain.gte = step("gte");
    chain.order = step("order");
    chain.limit = async (...args: unknown[]) => {
      calls.push({ method: "limit", args });
      return { data: businessRows, error: null };
    };
    chain.maybeSingle = async (...args: unknown[]) => {
      calls.push({ method: "maybeSingle", args });
      return { data: scopedRow, error: null };
    };
    return chain;
  };
  return { db: { from }, chains };
}

describe("POST /api/rowboat/tool-call job-scoped gate end to end", () => {
  let chains: ChainCall[][] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(editAiFlowTool).mockResolvedValue({ ok: true } as never);
    chains = [];
  });

  function installDb(scopedCanManage: boolean) {
    const fake = makeFakeDb(scopedCanManage);
    chains = fake.chains;
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(fake.db as never);
  }

  it("allows the edit when the worker sends job A id and the signed claim carries it", async () => {
    installDb(true);
    const content = editContent();
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content, { jobId: JOB_A }));
    const res = await POST(makeRequest(content, JOB_A));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(editAiFlowTool)).toHaveBeenCalled();
    // The gate resolved against job A only: the scoped lookup ran for
    // that id, and the business-level lookup (which would see two fresh
    // jobs and answer multiple_jobs) never ran.
    expect(chains.flat()).toContainEqual({ method: "eq", args: ["id", JOB_A] });
    expect(chains.flat()).toContainEqual({ method: "eq", args: ["business_id", BIZ] });
    expect(chains.flat().some((c) => c.method === "limit")).toBe(false);
  });

  it("refuses with the unconfirmed-permission copy when the same two jobs overlap and no jobId is sent", async () => {
    installDb(true);
    const content = editContent();
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, detail: "tool_disabled" });
    expect(String(body.message)).toContain("couldn't confirm permission");
    expect(vi.mocked(editAiFlowTool)).not.toHaveBeenCalled();
    // Without an id the gate fell back to the business lookup, which saw
    // two fresh jobs and refused as multiple_jobs.
    expect(chains.flat().some((c) => c.method === "limit")).toBe(true);
  });

  it("refuses with the role copy when the named job is the staff teammate job B", async () => {
    installDb(false);
    const content = editContent();
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content, { jobId: JOB_B }));
    const res = await POST(makeRequest(content, JOB_B));
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, detail: "tool_disabled" });
    expect(String(body.message)).toContain("needs a manager or owner role");
    expect(vi.mocked(editAiFlowTool)).not.toHaveBeenCalled();
    expect(chains.flat()).toContainEqual({ method: "eq", args: ["id", JOB_B] });
    expect(chains.flat().some((c) => c.method === "limit")).toBe(false);
  });
});
