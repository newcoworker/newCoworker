import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn(),
  findAuthUserEmailById: vi.fn()
}));

vi.mock("@/lib/ai-flows/db", () => ({
  getAiFlow: vi.fn()
}));

vi.mock("@/lib/ai-flows/versions", () => ({
  listFlowVersions: vi.fn(),
  restoreFlowVersion: vi.fn()
}));

vi.mock("@/lib/db/business-members", () => ({
  listBusinessMembers: vi.fn()
}));

import { GET } from "@/app/api/aiflows/[id]/versions/route";
import { findAuthUserEmailById, getAuthUser } from "@/lib/auth";
import { getAiFlow } from "@/lib/ai-flows/db";
import { listFlowVersions } from "@/lib/ai-flows/versions";
import { listBusinessMembers } from "@/lib/db/business-members";
import type { AiFlowDefinition } from "@/lib/ai-flows/schema";
import type { AiFlowVersionRow } from "@/lib/ai-flows/versions";

const BIZ = "11111111-1111-4111-8111-111111111111";
const FLOW = "22222222-2222-4222-8222-222222222222";
const MEMBER_ID = "aaaaaaaa-1111-4111-8111-111111111111";
const OWNER_ID = "bbbbbbbb-2222-4222-8222-222222222222";
const UNKNOWN_ID = "cccccccc-3333-4333-8333-333333333333";

function def(message: string): AiFlowDefinition {
  return {
    version: 1,
    trigger: { channel: "sms", conditions: [{ type: "has_url" }] },
    steps: [{ id: "s1", type: "notify_owner", message }]
  } as unknown as AiFlowDefinition;
}

function version(over: Partial<AiFlowVersionRow> = {}): AiFlowVersionRow {
  return {
    id: 1,
    flow_id: FLOW,
    business_id: BIZ,
    definition: def("original"),
    name: "Lead follow-up",
    enabled: true,
    source: "dashboard",
    actor: MEMBER_ID,
    replaced_at: "2026-08-18T04:00:00Z",
    ...over
  } as AiFlowVersionRow;
}

function getRequest(): Request {
  return new Request(`http://localhost/api/aiflows/${FLOW}/versions?businessId=${BIZ}`);
}

describe("GET /api/aiflows/[id]/versions actor display", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: OWNER_ID,
      email: "owner@example.com",
      isAdmin: true
    });
    vi.mocked(getAiFlow).mockResolvedValue({
      name: "Lead follow-up",
      definition: def("reworded")
    } as never);
  });

  it("resolves a stamped user id to the member email before display", async () => {
    vi.mocked(listFlowVersions).mockResolvedValue([version({ id: 9 })]);
    vi.mocked(listBusinessMembers).mockResolvedValue([
      {
        id: "member-1",
        business_id: BIZ,
        email: "teammate@example.com",
        user_id: MEMBER_ID,
        role: "manager",
        status: "active",
        invited_by: "owner@example.com",
        employee_id: null,
        created_at: "2026-08-01T00:00:00Z",
        accepted_at: "2026-08-01T00:00:00Z",
        revoked_at: null
      }
    ] as never);
    const res = await GET(getRequest(), { params: Promise.resolve({ id: FLOW }) });
    const body = (await res.json()) as {
      ok: boolean;
      data: { entries: Array<{ actor: string | null }> };
    };
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.entries).toHaveLength(1);
    expect(body.data.entries[0].actor).toBe("teammate@example.com");
  });

  it("falls back to a team member for an unresolvable id, and leaves phones and labels alone", async () => {
    vi.mocked(listFlowVersions).mockResolvedValue([
      version({ id: 9, actor: UNKNOWN_ID }),
      version({ id: 8, actor: "+15551234567", source: "dashboard" }),
      version({ id: 7, actor: "white_glove", source: "white_glove" }),
      version({ id: 6, actor: null, source: null })
    ]);
    vi.mocked(listBusinessMembers).mockResolvedValue([]);
    vi.mocked(findAuthUserEmailById).mockResolvedValue(null);
    const res = await GET(getRequest(), { params: Promise.resolve({ id: FLOW }) });
    const body = (await res.json()) as {
      ok: boolean;
      data: { entries: Array<{ actor: string | null }> };
    };
    expect(res.status).toBe(200);
    expect(body.data.entries.map((e) => e.actor)).toEqual([
      "a team member",
      "+15551234567",
      "white_glove",
      null
    ]);
  });
});
