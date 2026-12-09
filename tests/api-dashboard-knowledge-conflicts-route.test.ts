import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn()
}));
vi.mock("@/lib/dashboard/active-business", () => ({
  resolveActiveBusinessContext: vi.fn()
}));
vi.mock("@/lib/knowledge-contradictions/store", () => ({
  listOpenConflicts: vi.fn()
}));
vi.mock("@/lib/knowledge-contradictions/resolve", () => ({
  dismissConflict: vi.fn(),
  resolveConflict: vi.fn(),
  revertConflictResolution: vi.fn()
}));

import { GET, POST } from "@/app/api/dashboard/knowledge-conflicts/route";
import { getAuthUser } from "@/lib/auth";
import { resolveActiveBusinessContext } from "@/lib/dashboard/active-business";
import { executeActionTool } from "@/lib/dashboard-chat/action-tools";
import { listOpenConflicts } from "@/lib/knowledge-contradictions/store";
import {
  dismissConflict,
  resolveConflict,
  revertConflictResolution
} from "@/lib/knowledge-contradictions/resolve";

const OWNER = { userId: "owner-1", email: "owner@example.com", isAdmin: false };
const BIZ = "11111111-1111-4111-8111-111111111111";
const CONFLICT_ID = "22222222-2222-4222-8222-222222222222";

function jsonReq(method: string, body?: unknown) {
  return new Request("http://localhost/api/dashboard/knowledge-conflicts", {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
}

function openRow() {
  return {
    id: CONFLICT_ID,
    business_id: BIZ,
    fact_key: "price",
    fact_label: "price",
    kind: "price",
    values: [
      {
        displayValue: "$100/week",
        displayValues: ["$100/week"],
        normalized: (100 * 52) / 12,
        locations: [{ source: "identity", location: "identity.md", excerpt: "$100/week", ref: { kind: "identity" } }]
      },
      {
        displayValue: "$200/week",
        displayValues: ["$200/week"],
        normalized: (200 * 52) / 12,
        locations: [
          {
            source: "flow",
            location: "flow KYP Leads",
            excerpt: "$200/week",
            ref: { kind: "flow", flowId: "flow-1", flowName: "KYP Leads", stepId: "s1", field: "body" }
          }
        ]
      }
    ],
    status: "open",
    detected_at: "2026-11-20T15:00:00Z",
    resolved_at: null,
    resolved_by: null,
    resolution: null,
    alerted_at: null,
    created_at: "2026-11-20T15:00:00Z",
    updated_at: "2026-11-20T15:00:00Z"
  };
}

describe("api/dashboard/knowledge-conflicts route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthUser).mockResolvedValue(OWNER as never);
    vi.mocked(resolveActiveBusinessContext).mockResolvedValue({
      businessId: BIZ,
      role: "owner",
      accessible: []
    } as never);
    vi.mocked(listOpenConflicts).mockResolvedValue([openRow()] as never);
    vi.mocked(resolveConflict).mockResolvedValue({
      ok: true,
      conflictId: CONFLICT_ID,
      confirmedValue: "$200/week",
      edits: [],
      message: "Confirmed $200/week. 1 location updated."
    });
    vi.mocked(revertConflictResolution).mockResolvedValue({
      ok: true,
      conflictId: CONFLICT_ID,
      edits: [],
      message: "Undone. 1 location updated. The conflict is open again."
    });
    vi.mocked(dismissConflict).mockResolvedValue({
      ok: true, // pragma: allowlist secret
      conflictId: CONFLICT_ID,
      edits: [],
      message: "Dismissed. Both values stay as written, and nothing was changed."
    });
  });

  it("GET 401 when not signed in", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    const res = await GET(jsonReq("GET"));
    expect(res.status).toBe(401);
  });

  it("GET 403 when the login is not the owner", async () => {
    vi.mocked(resolveActiveBusinessContext).mockResolvedValue({
      businessId: BIZ,
      role: "manager",
      accessible: []
    } as never);
    const res = await GET(jsonReq("GET"));
    expect(res.status).toBe(403);
  });

  it("GET 404 when the login can open no business", async () => {
    vi.mocked(resolveActiveBusinessContext).mockResolvedValue({
      businessId: null,
      role: null,
      accessible: []
    } as never);
    const res = await GET(jsonReq("GET"));
    expect(res.status).toBe(404);
  });

  it("GET returns open conflicts with the owner question", async () => {
    const res = await GET(jsonReq("GET"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.conflicts).toHaveLength(1);
    expect(body.data.conflicts[0].question).toBe(
      "Your AI has price as $100/week in one place and $200/week in another. Which is right?"
    );
    expect(body.data.conflicts[0].values).toHaveLength(2);
  });

  it("POST 401 when not signed in", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    const res = await POST(jsonReq("POST", { conflictId: CONFLICT_ID, confirmedValue: "$200/week" }));
    expect(res.status).toBe(401);
  });

  it.each([["manager" as const], ["staff" as const]])(
    "POST 403 when a %s user confirms",
    async (role) => {
      vi.mocked(resolveActiveBusinessContext).mockResolvedValue({
        businessId: BIZ,
        role,
        accessible: []
      } as never);
      const res = await POST(jsonReq("POST", { conflictId: CONFLICT_ID, confirmedValue: "$200/week" }));
      expect(res.status).toBe(403);
      expect(resolveConflict).not.toHaveBeenCalled();
    }
  );

  it.each([["manager" as const], ["staff" as const]])(
    "POST 403 when a %s user undoes",
    async (role) => {
      vi.mocked(resolveActiveBusinessContext).mockResolvedValue({
        businessId: BIZ,
        role,
        accessible: []
      } as never);
      const res = await POST(jsonReq("POST", { conflictId: CONFLICT_ID, revert: true }));
      expect(res.status).toBe(403);
      expect(revertConflictResolution).not.toHaveBeenCalled();
    }
  );

  it("POST resolves the conflict with the confirmed value", async () => {
    const res = await POST(jsonReq("POST", { conflictId: CONFLICT_ID, confirmedValue: "$200/week" }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.resolved).toBe(true);
    expect(body.data.confirmedValue).toBe("$200/week");
    expect(resolveConflict).toHaveBeenCalledWith(BIZ, CONFLICT_ID, "$200/week", "owner@example.com");
  });

  it("POST 400 when neither a value nor a revert is given", async () => {
    const res = await POST(jsonReq("POST", { conflictId: CONFLICT_ID }));
    expect(res.status).toBe(400);
  });

  it("POST 400 when the confirmation fails", async () => {
    vi.mocked(resolveConflict).mockResolvedValue({
      ok: false,
      conflictId: CONFLICT_ID,
      confirmedValue: "$200/week",
      edits: [],
      message: "That conflict was already resolved."
    });
    const res = await POST(jsonReq("POST", { conflictId: CONFLICT_ID, confirmedValue: "$200/week" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.message).toBe("That conflict was already resolved.");
  });

  it("POST dismisses without rewriting and refuses a mixed body", async () => {
    const res = await POST(jsonReq("POST", { conflictId: CONFLICT_ID, dismiss: true })); // pragma: allowlist secret
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.dismissed).toBe(true); // pragma: allowlist secret
    expect(dismissConflict).toHaveBeenCalledWith(BIZ, CONFLICT_ID, "owner@example.com");
    expect(resolveConflict).not.toHaveBeenCalled();

    const mixed = await POST(
      jsonReq("POST", { conflictId: CONFLICT_ID, dismiss: true, confirmedValue: "$200/week" }) // pragma: allowlist secret
    );
    expect(mixed.status).toBe(400);
    const both = await POST(jsonReq("POST", { conflictId: CONFLICT_ID, dismiss: true, revert: true })); // pragma: allowlist secret
    expect(both.status).toBe(400);
  });

  it("POST 403 when a manager dismisses", async () => {
    vi.mocked(resolveActiveBusinessContext).mockResolvedValue({
      businessId: BIZ,
      role: "manager",
      accessible: []
    } as never);
    const res = await POST(jsonReq("POST", { conflictId: CONFLICT_ID, dismiss: true })); // pragma: allowlist secret
    expect(res.status).toBe(403);
    expect(dismissConflict).not.toHaveBeenCalled();
  });

  it("POST reverts a resolution", async () => {
    const res = await POST(jsonReq("POST", { conflictId: CONFLICT_ID, revert: true }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.undone).toBe(true);
    expect(revertConflictResolution).toHaveBeenCalledWith(BIZ, CONFLICT_ID, "owner@example.com");
    expect(resolveConflict).not.toHaveBeenCalled();
  });

  it("POST 400 on a bad conflict id", async () => {
    const res = await POST(jsonReq("POST", { conflictId: "not-a-uuid", confirmedValue: "$200/week" }));
    expect(res.status).toBe(400);
  });

  it("the card and chat share one rate budget and one actor key for the same owner", async () => {
    const SHARED_BIZ = "33333333-3333-4333-8333-333333333333";
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "owner-9",
      email: "Owner@Example.com",
      isAdmin: false
    } as never);
    vi.mocked(resolveActiveBusinessContext).mockResolvedValue({
      businessId: SHARED_BIZ,
      role: "owner",
      accessible: []
    } as never);
    const body = { conflictId: CONFLICT_ID, confirmedValue: "$200/week" };
    // 15 confirms through the card...
    for (let i = 0; i < 15; i++) {
      const res = await POST(jsonReq("POST", body));
      expect(res.status).toBe(200);
    }
    // ...and 15 through chat, by the same owner (the same email, the
    // same user id behind it), through the real executor and the real
    // chat core. The card reads the signed-in user's email and id; chat
    // reads the speaker's email and the flow-edit actor (that id).
    for (let i = 0; i < 15; i++) {
      const res = (await executeActionTool(
        SHARED_BIZ,
        {
          name: "resolve_knowledge_conflict",
          args: { conflict_id: CONFLICT_ID, confirmed_value: "$200/week" }
        },
        {
          claimCaller: {
            role: "owner",
            email: "Owner@Example.com",
            phoneE164: null,
            name: null
          } as never,
          flowEditActor: "owner-9"
        }
      )) as { ok: boolean };
      expect(res.ok).toBe(true);
    }
    // One budget of 30, not two: the 31st confirm, on either path, is refused.
    const over = await POST(jsonReq("POST", body));
    expect(over.status).toBe(429);
    // And one actor recorded: the normalized email, from both paths.
    expect(resolveConflict).toHaveBeenCalledTimes(30);
    for (const call of vi.mocked(resolveConflict).mock.calls) {
      expect(call[3]).toBe("owner@example.com");
    }
  });
});
