import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUSINESS_ROLES } from "@/lib/authz/policy";
import { PLAN_TIERS } from "@/lib/plans/tier";

const session = vi.hoisted(() => ({
  aal: null as string | null,
  role: "owner" as string,
  user: null as {
    userId: string;
    email: string;
    isAdmin: boolean;
    tier?: string;
  } | null
}));

const db = vi.hoisted(() => {
  const builder: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const method of ["select", "insert", "update", "eq", "is"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.maybeSingle = vi.fn(async () => ({
    data: {
      id: "33333333-3333-4333-8333-333333333333",
      business_id: "11111111-1111-4111-8111-111111111111",
      name: "Flow",
      enabled: true, // pragma: allowlist secret
      definition: {
        version: 1,
        trigger: { channel: "manual" },
        steps: [{ id: "s1", type: "notify_owner", message: "Hello" }]
      }
    },
    error: null
  }));
  builder.single = vi.fn(async () => ({
    data: {
      id: "33333333-3333-4333-8333-333333333333",
      name: "Flow",
      enabled: false
    },
    error: null
  }));
  return { builder, client: { from: vi.fn(() => builder) } };
});

vi.mock("@/lib/mcp/browser-session", () => ({
  readBrowserSessionAal: async () => session.aal
}));
vi.mock("@/lib/db/business-members", () => ({
  getBusinessRoleForEmail: async () => session.role
}));
vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    getAuthUser: async () => session.user,
    requireBusinessRole: async () => {
      const { can } = await import("@/lib/authz/policy");
      if (!session.user) {
        throw Object.assign(new Error("Authentication required"), { status: 401 });
      }
      if (!can(session.role as "owner", "manage_aiflows")) {
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      }
      return session.user;
    }
  };
});
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: async () => db.client,
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: null }, error: null }) }
  })
}));
vi.mock("@/lib/ai-flows/document-steps", () => ({
  validateShareDocumentSteps: vi.fn(async () => [])
}));
vi.mock("@/lib/ai-flows/agent-steps", () => ({
  validateRunAgentSteps: vi.fn(async () => [])
}));
vi.mock("@/lib/ai-flows/mailbox-steps", () => ({
  validateMailboxConnectionSteps: vi.fn(async () => [])
}));
vi.mock("@/lib/ai-flows/browse-action-steps", () => ({
  validateBrowseActionSteps: vi.fn(async () => [])
}));
vi.mock("@/lib/mcp/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/auth")>();
  return {
    ...actual,
    resolveMcpBusinessId: vi.fn(async () => "11111111-1111-4111-8111-111111111111")
  };
});

import { POST } from "@/app/api/aiflows/route";
import { PATCH } from "@/app/api/aiflows/[id]/route";
import { createFlowTool, updateFlowTool } from "@/lib/mcp/tools/flows";
import { runTool } from "./helpers/run-mcp-tool";

const ADMIN = "platform-admin@example.com";
const BIZ = "11111111-1111-4111-8111-111111111111";
const FLOW = "33333333-3333-4333-8333-333333333333";
const DEF = {
  version: 1,
  trigger: { channel: "manual" },
  steps: [{ id: "s1", type: "notify_owner", message: "Hello" }]
};
const MAX_DEF = {
  ...DEF,
  options: { debugLevel: "max", captureStepScreenshots: true } // pragma: allowlist secret
};

function flowWrites() {
  return db.builder.update.mock.calls.filter(
    (call) => call[0] && typeof call[0] === "object" && "definition" in (call[0] as object)
  );
}

function seat(tier: string, role: string, email = "member@example.com") {
  session.role = role;
  session.aal = "aal2";
  session.user = { userId: "user-1", email, isAdmin: false, tier };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ADMIN_EMAIL = ADMIN;
  session.aal = null;
  session.role = "owner";
  session.user = null;
  for (const method of ["select", "insert", "update", "eq", "is"]) {
    db.builder[method].mockImplementation(() => db.builder);
  }
});

describe("dashboard debug max gate", () => {
  it("refuses an update for every tier and role, a fake admin flag, and admin aal1", async () => {
    for (const tier of PLAN_TIERS) {
      for (const role of BUSINESS_ROLES) {
        seat(tier, role);
        db.builder.update.mockClear();
        const res = await PATCH(
          new Request(`http://localhost/api/aiflows/${FLOW}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ businessId: BIZ, definition: MAX_DEF })
          }),
          { params: Promise.resolve({ id: FLOW }) }
        );
        expect(res.status, `${tier} ${role}`).toBe(403);
        expect(db.builder.update, `${tier} ${role}`).not.toHaveBeenCalled();
      }
    }

    seat("enterprise", "owner", "member@example.com");
    session.user = { ...session.user!, isAdmin: true }; // pragma: allowlist secret
    session.aal = "aal2";
    const fake = await PATCH(
      new Request(`http://localhost/api/aiflows/${FLOW}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId: BIZ, definition: MAX_DEF })
      }),
      { params: Promise.resolve({ id: FLOW }) }
    );
    expect(fake.status).toBe(403);
    expect(db.builder.update).not.toHaveBeenCalled();

    session.user = { userId: "admin", email: ADMIN, isAdmin: true, tier: "enterprise" }; // pragma: allowlist secret
    session.aal = "aal1";
    session.role = "owner";
    const weak = await PATCH(
      new Request(`http://localhost/api/aiflows/${FLOW}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId: BIZ, definition: MAX_DEF })
      }),
      { params: Promise.resolve({ id: FLOW }) }
    );
    expect(weak.status).toBe(403);
    expect(db.builder.update).not.toHaveBeenCalled();
  });

  it("lets admin aal2 set max, and a create from a tenant drops max instead of failing", async () => {
    session.user = { userId: "admin", email: ADMIN, isAdmin: true, tier: "enterprise" }; // pragma: allowlist secret
    session.aal = "aal2";
    session.role = "owner";
    const patched = await PATCH(
      new Request(`http://localhost/api/aiflows/${FLOW}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId: BIZ, definition: MAX_DEF })
      }),
      { params: Promise.resolve({ id: FLOW }) }
    );
    expect(patched.status).toBe(200);
    const updated = db.builder.update.mock.calls.at(-1)?.[0].definition.options;
    expect(updated.debugLevel).toBe("max");
    expect(typeof updated.debugMaxUntil).toBe("string");

    db.builder.insert.mockClear();
    const copied = await POST(
      new Request("http://localhost/api/aiflows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId: BIZ, name: "Copy", copy: true, definition: MAX_DEF }) // pragma: allowlist secret
      })
    );
    expect(copied.status).toBe(201);
    const copyOptions = db.builder.insert.mock.calls.at(-1)?.[0].definition.options;
    expect(copyOptions.debugLevel).toBeUndefined();
    expect(copyOptions.debugMaxUntil).toBeUndefined();
    expect(copyOptions.captureStepScreenshots).toBe(true); // pragma: allowlist secret

    db.builder.insert.mockClear();
    const createdByAdmin = await POST(
      new Request("http://localhost/api/aiflows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId: BIZ, name: "Admin", definition: MAX_DEF })
      })
    );
    expect(createdByAdmin.status).toBe(201);
    expect(db.builder.insert.mock.calls.at(-1)?.[0].definition.options.debugLevel).toBe("max");

    for (const tier of PLAN_TIERS) {
      for (const role of ["owner", "manager"] as const) {
        seat(tier, role);
        db.builder.insert.mockClear();
        const res = await POST(
          new Request("http://localhost/api/aiflows", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ businessId: BIZ, name: "Copy", definition: MAX_DEF })
          })
        );
        expect(res.status, `${tier} ${role}`).toBe(201);
        const options = db.builder.insert.mock.calls.at(-1)?.[0].definition.options;
        expect(options.debugLevel, `${tier} ${role}`).toBeUndefined();
        expect(options.captureStepScreenshots, `${tier} ${role}`).toBe(true); // pragma: allowlist secret
      }
    }
  });
});

describe("connector debug max gate", () => {
  const auth = (email: string, aal: "aal1" | "aal2" | undefined, extra: Record<string, unknown> = {}) =>
    ({
      userId: "user-1",
      email,
      aal,
      client: "claude" as const,
      ...extra
    });

  it("refuses update_flow for every tier and role, a fake admin flag, and admin aal1", async () => {
    for (const tier of PLAN_TIERS) {
      for (const role of BUSINESS_ROLES) {
        session.role = role;
        db.builder.update.mockClear();
        await expect(
          runTool(
            updateFlowTool,
            { business_id: BIZ, flow_id: FLOW, definition: MAX_DEF },
            auth("member@example.com", "aal2", { isAdmin: true, tier }) // pragma: allowlist secret
          ),
          `${tier} ${role}`
        ).rejects.toThrow(role === "staff" ? /permission/ : /verified platform admin/);
        expect(flowWrites(), `${tier} ${role}`).toEqual([]);
      }
    }
    session.role = "owner";
    db.builder.update.mockClear();
    await expect(
      runTool(
        updateFlowTool,
        { business_id: BIZ, flow_id: FLOW, definition: MAX_DEF },
        auth(ADMIN, "aal1", { isAdmin: true, tier: "enterprise" }) // pragma: allowlist secret
      )
    ).rejects.toThrow(/verified platform admin/);
    expect(flowWrites()).toEqual([]);
  });

  it("lets admin aal2 update, and create_flow from a tenant drops max", async () => {
    session.role = "owner";
    const updated = await runTool(
      updateFlowTool,
      { business_id: BIZ, flow_id: FLOW, definition: MAX_DEF },
      auth(ADMIN, "aal2", { tier: "enterprise" })
    );
    expect(updated).toMatchObject({ updated: true }); // pragma: allowlist secret
    expect(flowWrites().at(-1)?.[0].definition.options.debugLevel).toBe("max");

    for (const tier of PLAN_TIERS) {
      for (const role of ["owner", "manager"] as const) {
        session.role = role;
        db.builder.insert.mockClear();
        const created = await runTool(
          createFlowTool,
          { business_id: BIZ, name: "Copy", definition: MAX_DEF },
          auth("member@example.com", "aal2", { isAdmin: true, tier }) // pragma: allowlist secret
        );
        expect(created, `${tier} ${role}`).toMatchObject({ created: true }); // pragma: allowlist secret
        const options = db.builder.insert.mock.calls.at(-1)?.[0].definition.options;
        expect(options.debugLevel, `${tier} ${role}`).toBeUndefined();
        expect(options.captureStepScreenshots, `${tier} ${role}`).toBe(true); // pragma: allowlist secret
      }
    }
  });
});
