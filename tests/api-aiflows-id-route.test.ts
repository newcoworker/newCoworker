import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));

vi.mock("@/lib/ai-flows/db", () => ({
  deleteAiFlow: vi.fn(),
  getAiFlow: vi.fn(),
  updateAiFlow: vi.fn(),
  createAiFlow: vi.fn(),
  listAiFlows: vi.fn()
}));

vi.mock("@/lib/ai-flows/document-steps", () => ({ validateShareDocumentSteps: vi.fn() }));
vi.mock("@/lib/ai-flows/agent-steps", () => ({ validateRunAgentSteps: vi.fn() }));
vi.mock("@/lib/ai-flows/mailbox-steps", () => ({
  validateMailboxConnectionSteps: vi.fn()
}));
vi.mock("@/lib/ai-flows/browse-action-steps", () => ({
  validateBrowseActionSteps: vi.fn()
}));

vi.mock("@/lib/db/businesses", () => ({
  getBusiness: vi.fn(async () => ({ name: "Acme Dental", owner_name: "Brian Lane" }))
}));

vi.mock("@/lib/mcp/browser-session", () => ({
  readBrowserSessionAal: vi.fn(async () => null),
  signedInMcpUser: vi.fn(async () => null)
}));

import { PATCH } from "@/app/api/aiflows/[id]/route";
import { POST } from "@/app/api/aiflows/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { createAiFlow, updateAiFlow } from "@/lib/ai-flows/db";
import { validateShareDocumentSteps } from "@/lib/ai-flows/document-steps";
import { validateRunAgentSteps } from "@/lib/ai-flows/agent-steps";
import { validateMailboxConnectionSteps } from "@/lib/ai-flows/mailbox-steps";
import { validateBrowseActionSteps } from "@/lib/ai-flows/browse-action-steps";

const OWNER = { userId: "u-1", email: "owner@example.com", isAdmin: false };
const BIZ = "11111111-1111-4111-8111-111111111111";
const FLOW = "22222222-2222-4222-8222-222222222222";

const ANONYMOUS_DEF = {
  version: 1,
  trigger: { channel: "sms", conditions: [{ type: "has_url" }] },
  steps: [
    {
      id: "s0",
      type: "extract_text",
      fields: [{ name: "lead_phone", description: "The lead's phone number" }]
    },
    { id: "s1", type: "send_sms", to: "{{vars.lead_phone}}", body: "Hi, see you tomorrow." }
  ]
};

const IDENTIFIED_DEF = {
  version: 1,
  trigger: { channel: "sms", conditions: [{ type: "has_url" }] },
  steps: [
    {
      id: "s0",
      type: "extract_text",
      fields: [{ name: "lead_phone", description: "The lead's phone number" }]
    },
    {
      id: "s1",
      type: "send_sms",
      to: "{{vars.lead_phone}}",
      body: "Hi from Acme Dental, see you tomorrow."
    }
  ]
};

function patchReq(body: unknown) {
  return new Request(`http://localhost/api/aiflows/${FLOW}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

function postReq(body: unknown) {
  return new Request("http://localhost/api/aiflows", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

function ctx(id = FLOW) {
  return { params: Promise.resolve({ id }) };
}

describe("PATCH /api/aiflows/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(validateShareDocumentSteps).mockResolvedValue([]);
    vi.mocked(validateRunAgentSteps).mockResolvedValue([]);
    vi.mocked(validateMailboxConnectionSteps).mockResolvedValue([]);
    vi.mocked(validateBrowseActionSteps).mockResolvedValue([]);
  });

  it("401 when not signed in", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    const res = await PATCH(patchReq({ businessId: BIZ, name: "x" }), ctx());
    expect(res.status).toBe(401);
  });

  it("stamps the dashboard source and the signed-in user id as the actor", async () => {
    vi.mocked(updateAiFlow).mockResolvedValue({ id: FLOW, definition: IDENTIFIED_DEF } as never);
    const res = await PATCH(
      patchReq({ businessId: BIZ, name: "Renamed", definition: IDENTIFIED_DEF }),
      ctx()
    );
    expect(res.status).toBe(200);
    expect(updateAiFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        id: FLOW,
        editSource: "dashboard",
        editActor: "u-1"
      })
    );
  });

  it("returns sender warnings with the saved row and still saves", async () => {
    vi.mocked(updateAiFlow).mockResolvedValue({ id: FLOW, definition: ANONYMOUS_DEF } as never);
    const res = await PATCH(
      patchReq({ businessId: BIZ, definition: ANONYMOUS_DEF }),
      ctx()
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.warnings).toHaveLength(1);
    expect(body.data.warnings[0]).toContain("Step s1 (send_sms)");
  });

  it("returns no warnings when the saved definition identifies the sender", async () => {
    vi.mocked(updateAiFlow).mockResolvedValue({ id: FLOW, definition: IDENTIFIED_DEF } as never);
    const res = await PATCH(
      patchReq({ businessId: BIZ, definition: IDENTIFIED_DEF }),
      ctx()
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.warnings).toEqual([]);
  });
});

describe("POST /api/aiflows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(requireBusinessRole).mockResolvedValue(OWNER as never);
    vi.mocked(validateShareDocumentSteps).mockResolvedValue([]);
    vi.mocked(validateRunAgentSteps).mockResolvedValue([]);
    vi.mocked(validateMailboxConnectionSteps).mockResolvedValue([]);
    vi.mocked(validateBrowseActionSteps).mockResolvedValue([]);
  });

  it("creates with the caller as author and returns sender warnings", async () => {
    vi.mocked(createAiFlow).mockResolvedValue({ id: FLOW, definition: ANONYMOUS_DEF } as never);
    const res = await POST(
      postReq({ businessId: BIZ, name: "New flow", definition: ANONYMOUS_DEF })
    );
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(createAiFlow).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, createdBy: "u-1" })
    );
    expect(body.data.warnings).toHaveLength(1);
    expect(body.data.warnings[0]).toContain("Step s1 (send_sms)");
  });
});
