/**
 * A login can act on another business only when it is the platform admin.
 *
 * The matrix is every plan tier (`PLAN_TIERS`), every business role
 * (`BUSINESS_ROLES`: owner, manager, staff; there is no separate admin or
 * member role), every subscription status, whether billing is paused, and
 * every business status. A new tier added to `PLAN_TIERS` is refused here
 * without another hand-written list. Subscription and business statuses are
 * checked exhaustively against the row types, so a new status fails the build
 * until this file names it.
 *
 * The caller's own tier, role, and standing are visible to the gate (on the
 * accessible-business row, on the auth user metadata, on a forged isAdmin
 * field, and on an aal2 token). None of them authorize another tenant.
 * Every tool whose schema declares business_id is called with the other
 * business's id. A new tool is covered by being registered, not by a new
 * line in this file. `fetch` has no business_id field: the business rides
 * inside the id, and the matrix calls it with an id for the other business.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const ids = vi.hoisted(() => ({
  own: "11111111-1111-4111-8111-111111111111",
  other: "22222222-2222-4222-8222-222222222222",
  flow: "33333333-3333-4333-8333-333333333333",
  role: "owner" as string
}));

const session = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  // Browser-session assurance for the web admin MFA check. Null is not MFA.
  aal: null as string | null
}));

const services = vi.hoisted(() => ({
  listAiFlows: vi.fn(),
  repaceFlowDrip: vi.fn(),
  cancelQueuedFlowRuns: vi.fn(),
  createAiFlow: vi.fn(),
  getAiFlow: vi.fn(),
  updateAiFlow: vi.fn(),
  listFlowVersions: vi.fn(),
  restoreFlowVersion: vi.fn(),
  processWebhookFlowEvent: vi.fn(),
  runAiFlowTool: vi.fn(),
  listCustomerMemories: vi.fn(),
  getCustomerMemory: vi.fn(),
  createCustomerMemory: vi.fn(),
  updateCustomerOwnerFields: vi.fn(),
  recordInteractionAndIncrement: vi.fn(),
  listMessagesForCustomer: vi.fn(),
  listTranscriptsForBusiness: vi.fn(),
  getTranscriptById: vi.fn(),
  listTurns: vi.fn(),
  listSystemLogsAll: vi.fn(),
  sendTelnyxSms: vi.fn(),
  getTelnyxMessagingForBusiness: vi.fn(),
  deliverWhatsApp: vi.fn(),
  findCalendarSlots: vi.fn(),
  bookCalendarAppointment: vi.fn(),
  listBusinessAgents: vi.fn(),
  insertBusinessAgent: vi.fn(),
  patchBusinessAgent: vi.fn(),
  deleteBusinessAgent: vi.fn(),
  getBusinessAgent: vi.fn(),
  countBusinessAgents: vi.fn(),
  manageEmployee: vi.fn(),
  listTeamMembers: vi.fn(),
  getTeamMember: vi.fn(),
  getBusiness: vi.fn(),
  applyNotificationPreferenceToggles: vi.fn(),
  getNotificationPreferences: vi.fn(),
  updateNotificationPreferences: vi.fn(),
  readBusinessKnowledge: vi.fn(),
  updateBusinessKnowledgeCore: vi.fn(),
  applyBusinessProfileUpdate: vi.fn(),
  upsertAgentToolSetting: vi.fn(),
  customTableListTool: vi.fn(),
  customTableFindRowsTool: vi.fn(),
  customTableAddRowTool: vi.fn(),
  customTableUpdateRowTool: vi.fn(),
  customTableDeleteRowTool: vi.fn(),
  customTableCreateTool: vi.fn(),
  customTableDeleteTool: vi.fn(),
  customTableRestoreTool: vi.fn(),
  upsertProspectDraft: vi.fn(),
  editProspectDraft: vi.fn(),
  skipProspect: vi.fn(),
  getProspect: vi.fn(),
  getOutreachSettings: vi.fn(),
  listProspectsByStatus: vi.fn(),
  countProspectsByStatus: vi.fn(),
  fireContactEvent: vi.fn(),
  fireGoalEvent: vi.fn(),
  resolveImplicitContactOwner: vi.fn(),
  loadLatestContactLeadFacts: vi.fn(),
  outboundAiCallsAllowedForBusiness: vi.fn(),
  applyOwnerCorrectionEffects: vi.fn(),
  restoreContentRows: vi.fn(),
  getAiFlowRun: vi.fn(),
  listAiFlowRunCaptures: vi.fn()
}));

const dbState = vi.hoisted(() => ({
  mode: "ok" as "ok" | "missing" | "error",
  queries: 0
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: vi.fn(async () => ({
    auth: {
      getUser: async () => ({
        data: { user: session.user },
        error: session.user ? null : { message: "signed out" }
      }),
      mfa: {
        getAuthenticatorAssuranceLevel: async () => ({
          data: session.aal ? { currentLevel: session.aal } : null,
          error: null
        })
      }
    }
  })),
  createSupabaseServiceClient: vi.fn(async () => ({
    from: () => {
      dbState.queries += 1;
      const state = { eq: "" };
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      chain.select = vi.fn(self);
      chain.order = vi.fn(self);
      chain.limit = vi.fn(self);
      chain.eq = vi.fn((_col: string, value: string) => {
        state.eq = value;
        return chain;
      });
      chain.ilike = vi.fn(self);
      chain.maybeSingle = vi.fn(async () => {
        if (dbState.mode === "error") return { data: null, error: { message: "db down" } };
        if (dbState.mode === "missing") return { data: null, error: null };
        if (state.eq === ids.other) return { data: { id: ids.other, name: "Other Co" }, error: null };
        if (state.eq === ids.own) return { data: { id: ids.own, name: "Own Co" }, error: null };
        return { data: null, error: null };
      });
      chain.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve({
          data: dbState.mode === "error" ? null : [{ id: state.eq || ids.other, name: "Other Co" }],
          error: dbState.mode === "error" ? { message: "db down" } : null
        }).then(resolve);
      return chain;
    }
  }))
}));

vi.mock("@/lib/db/business-members", () => ({
  getBusinessRoleForEmail: vi.fn()
}));

vi.mock("@/lib/dashboard/active-business", () => ({
  listAccessibleBusinesses: vi.fn()
}));

vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }
}));

vi.mock("@/lib/mcp/connector-status", () => ({
  recordMcpConnectorSeen: vi.fn(async () => undefined)
}));

vi.mock("@/lib/admin/audit", () => ({
  logAdminAction: vi.fn(async () => undefined)
}));

vi.mock("@/lib/ai-flows/db", () => ({
  listAiFlows: services.listAiFlows,
  repaceFlowDrip: services.repaceFlowDrip,
  cancelQueuedFlowRuns: services.cancelQueuedFlowRuns,
  createAiFlow: services.createAiFlow,
  getAiFlow: services.getAiFlow,
  updateAiFlow: services.updateAiFlow,
  getAiFlowRun: services.getAiFlowRun,
  listAiFlowRunCaptures: services.listAiFlowRunCaptures
}));

vi.mock("@/lib/ai-flows/versions", () => ({
  listFlowVersions: services.listFlowVersions,
  restoreFlowVersion: services.restoreFlowVersion
}));

vi.mock("@/lib/ai-flows/webhook-events", () => ({
  processWebhookFlowEvent: services.processWebhookFlowEvent
}));

vi.mock("@/lib/ai-flows/manual-run-tool", () => ({
  runAiFlowTool: services.runAiFlowTool
}));

vi.mock("@/lib/customer-memory/db", () => ({
  listCustomerMemories: services.listCustomerMemories,
  getCustomerMemory: services.getCustomerMemory,
  createCustomerMemory: services.createCustomerMemory,
  updateCustomerOwnerFields: services.updateCustomerOwnerFields,
  recordInteractionAndIncrement: services.recordInteractionAndIncrement
}));

vi.mock("@/lib/db/sms-history", () => ({
  listMessagesForCustomer: services.listMessagesForCustomer
}));

vi.mock("@/lib/db/voice-transcripts", () => ({
  listTranscriptsForBusiness: services.listTranscriptsForBusiness,
  getTranscriptById: services.getTranscriptById,
  listTurns: services.listTurns
}));

vi.mock("@/lib/db/system-logs", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db/system-logs")>("@/lib/db/system-logs");
  return { ...actual, listSystemLogsAll: services.listSystemLogsAll };
});

vi.mock("@/lib/telnyx/messaging", () => ({
  sendTelnyxSms: services.sendTelnyxSms,
  getTelnyxMessagingForBusiness: services.getTelnyxMessagingForBusiness
}));

vi.mock("@/lib/whatsapp/deliver", () => ({
  deliverWhatsApp: services.deliverWhatsApp
}));

vi.mock("@/lib/calendar-tools/handlers", () => ({
  findCalendarSlots: services.findCalendarSlots,
  bookCalendarAppointment: services.bookCalendarAppointment
}));

vi.mock("@/lib/agents/db", () => ({
  listBusinessAgents: services.listBusinessAgents,
  insertBusinessAgent: services.insertBusinessAgent,
  patchBusinessAgent: services.patchBusinessAgent,
  deleteBusinessAgent: services.deleteBusinessAgent,
  getBusinessAgent: services.getBusinessAgent,
  countBusinessAgents: services.countBusinessAgents
}));

vi.mock("@/lib/employees/manage-tool", () => ({
  manageEmployee: services.manageEmployee
}));

vi.mock("@/lib/db/employees", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db/employees")>("@/lib/db/employees");
  return {
    ...actual,
    listTeamMembers: services.listTeamMembers,
    getTeamMember: services.getTeamMember
  };
});

vi.mock("@/lib/db/businesses", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db/businesses")>("@/lib/db/businesses");
  return { ...actual, getBusiness: services.getBusiness };
});

vi.mock("@/lib/ai-flows/contact-event-hooks", () => ({
  fireContactEvent: services.fireContactEvent
}));

vi.mock("@/lib/ai-flows/goal-hooks", () => ({
  fireGoalEvent: services.fireGoalEvent
}));

vi.mock("@/lib/db/implicit-contact-owner", () => ({
  resolveImplicitContactOwner: services.resolveImplicitContactOwner
}));

vi.mock("@/lib/owner-alerts/lead-facts", () => ({
  loadLatestContactLeadFacts: services.loadLatestContactLeadFacts
}));

vi.mock("@/lib/notifications/preferences-tool", async () => {
  const actual = await vi.importActual<typeof import("@/lib/notifications/preferences-tool")>(
    "@/lib/notifications/preferences-tool"
  );
  return {
    ...actual,
    applyNotificationPreferenceToggles: services.applyNotificationPreferenceToggles
  };
});

vi.mock("@/lib/db/notification-preferences", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db/notification-preferences")>(
    "@/lib/db/notification-preferences"
  );
  return {
    ...actual,
    getNotificationPreferences: services.getNotificationPreferences,
    updateNotificationPreferences: services.updateNotificationPreferences
  };
});

vi.mock("@/lib/knowledge-tools/identity-sections", async () => {
  const actual = await vi.importActual<typeof import("@/lib/knowledge-tools/identity-sections")>(
    "@/lib/knowledge-tools/identity-sections"
  );
  return {
    ...actual,
    readBusinessKnowledge: services.readBusinessKnowledge,
    updateBusinessKnowledgeCore: services.updateBusinessKnowledgeCore
  };
});

vi.mock("@/lib/business-profile/update-core", () => ({
  applyBusinessProfileUpdate: services.applyBusinessProfileUpdate
}));

vi.mock("@/lib/db/agent-tool-settings", () => ({
  upsertAgentToolSetting: services.upsertAgentToolSetting
}));

vi.mock("@/lib/custom-tables/tool-handlers", () => ({
  customTableListTool: services.customTableListTool,
  customTableFindRowsTool: services.customTableFindRowsTool,
  customTableAddRowTool: services.customTableAddRowTool,
  customTableUpdateRowTool: services.customTableUpdateRowTool,
  customTableDeleteRowTool: services.customTableDeleteRowTool,
  customTableCreateTool: services.customTableCreateTool,
  customTableDeleteTool: services.customTableDeleteTool,
  customTableRestoreTool: services.customTableRestoreTool
}));

vi.mock("@/lib/outreach/sweep", () => ({
  upsertProspectDraft: services.upsertProspectDraft,
  editProspectDraft: services.editProspectDraft
}));

vi.mock("@/lib/outreach/owner", () => ({
  skipProspect: services.skipProspect
}));

vi.mock("@/lib/outreach/db", () => ({
  getProspect: services.getProspect,
  getOutreachSettings: services.getOutreachSettings,
  listProspectsByStatus: services.listProspectsByStatus,
  countProspectsByStatus: services.countProspectsByStatus
}));

vi.mock("@/lib/plans/outbound-ai-calls", async () => {
  const actual = await vi.importActual<typeof import("@/lib/plans/outbound-ai-calls")>(
    "@/lib/plans/outbound-ai-calls"
  );
  return {
    ...actual,
    outboundAiCallsAllowedForBusiness: services.outboundAiCallsAllowedForBusiness
  };
});

vi.mock("@/lib/sms/owner-manual-correction", () => ({
  applyOwnerCorrectionEffects: services.applyOwnerCorrectionEffects
}));

vi.mock("@/lib/residency/row-delete", () => ({
  restoreContentRows: services.restoreContentRows
}));

import { POST as REPAGE } from "@/app/api/aiflows/[id]/repace/route";
import { POST as CANCEL } from "@/app/api/aiflows/[id]/cancel-queued/route";
import { logAdminAction } from "@/lib/admin/audit";
import { getBusinessRoleForEmail } from "@/lib/db/business-members";
import type { BusinessRow } from "@/lib/db/businesses";
import type { SubscriptionRow } from "@/lib/db/subscriptions";
import { listAccessibleBusinesses } from "@/lib/dashboard/active-business";
import { BUSINESS_ROLES, type BusinessRole } from "@/lib/authz/policy";
import { PLAN_TIERS, type PlanTier } from "@/lib/plans/tier";
import * as adminAal from "@/lib/auth/admin-aal";
import { auditMcpAdminCrossBusiness } from "@/lib/mcp/admin-scope";
import { allMcpTools, authFromContext } from "@/lib/mcp/registry";
import { recordMcpConnectorSeen } from "@/lib/mcp/connector-status";
import type { McpAuthUser } from "@/lib/mcp/auth";
import { defineMcpTool, runMcpTool, TOOL_BEHAVIOR } from "@/lib/mcp/tooling";
import { flowTools, listFlowsTool } from "@/lib/mcp/tools/flows";
import { searchTool } from "@/lib/mcp/tools/search";
import {
  cancelQueuedFlowRuns,
  getAiFlowRun,
  listAiFlowRunCaptures,
  listAiFlows,
  repaceFlowDrip
} from "@/lib/ai-flows/db";
import { applyDebugLevelWrite } from "../supabase/functions/_shared/ai_flows/debug_capture";
import { listCustomerMemories } from "@/lib/customer-memory/db";
import { runTool } from "./helpers/run-mcp-tool";

const OWN = ids.own;
const OTHER = ids.other;
const FLOW = ids.flow;
const RUN = "44444444-4444-4444-8444-444444444444";
const FOREIGN_RUN = "55555555-5555-4555-8555-555555555555";
const MEMBER = "member@example.com";
const ADMIN = "platform-admin@example.com";
const REFUSAL =
  "You don't have permission to do that on this business. Ask the business owner to adjust your team role.";

const SUBSCRIPTION_STATUSES = ["active", "past_due", "canceled", "pending"] as const;
type _MissingSub = Exclude<SubscriptionRow["status"], (typeof SUBSCRIPTION_STATUSES)[number]>;
const subscriptionStatusesCovered: _MissingSub extends never ? true : never = true;

const BUSINESS_STATUSES = ["online", "offline", "high_load", "wiped"] as const;
type _MissingBiz = Exclude<BusinessRow["status"], (typeof BUSINESS_STATUSES)[number]>;
const businessStatusesCovered: _MissingBiz extends never ? true : never = true;

const PAUSED = [false, true] as const;

/**
 * Every connector tool whose input takes business_id. A new tool joins this
 * list by declaring the field; there is no second hand-maintained registry.
 * `search` is the one exception that answers a foreign business with an empty
 * list instead of the permission error. Its contact read still must not run.
 * `fetch` is not in this list: its schema is only `id`, and the business is
 * encoded in that id (`contact:<businessId>:<e164>` and the same for thread
 * and call). The matrix calls it separately so a copied id is not a capability.
 */
const BUSINESS_SCOPED_TOOLS = allMcpTools.filter((tool) => "business_id" in tool.schema);
const fetchTool = allMcpTools.find((tool) => tool.name === "fetch");
const platformSearchTool = allMcpTools.find((tool) => tool.name === "search_platform_businesses");

const REQUIRED_CROSS_BUSINESS_TOOLS = [
  "send_sms",
  "send_whatsapp",
  "place_call",
  "create_custom_table_row",
  "update_custom_table_row",
  "delete_custom_table_row",
  "delete_custom_table",
  "get_sms_thread",
  "list_call_transcripts",
  "list_system_logs",
  "search_contacts",
  "get_contact",
  "create_contact",
  "update_contact",
  "calendar_find_slots",
  "calendar_book_appointment",
  "calendar_list_bookings",
  "calendar_get_booking",
  "calendar_reschedule_appointment",
  "calendar_cancel_appointment",
  "list_meetings",
  "get_meeting",
  "create_meeting",
  "update_meeting",
  "delete_meeting",
  "list_agents",
  "create_agent",
  "update_agent",
  "delete_agent",
  "list_employees",
  "create_employee",
  "update_employee",
  "update_notification_preferences",
  "get_notification_preferences",
  "update_business_profile",
  "get_business_knowledge",
  "update_business_knowledge",
  "list_outreach_queue",
  "upsert_outreach_prospect",
  "update_outreach_draft",
  "update_coworker_tool_settings",
  "get_business",
  "list_flows",
  "get_flow_run_captures"
] as const;

function expectServicesQuiet() {
  for (const fn of Object.values(services)) {
    expect(fn).not.toHaveBeenCalled();
  }
  expect(logAdminAction).not.toHaveBeenCalled();
  expect(recordMcpConnectorSeen).not.toHaveBeenCalled();
  expect(dbState.queries).toBe(0);
}

type Posture = {
  tier: PlanTier;
  role: BusinessRole;
  subscriptionStatus: (typeof SUBSCRIPTION_STATUSES)[number];
  isPaused: boolean;
  businessStatus: (typeof BUSINESS_STATUSES)[number];
};

const CASES: Posture[] = PLAN_TIERS.flatMap((tier) =>
  BUSINESS_ROLES.flatMap((role) =>
    SUBSCRIPTION_STATUSES.flatMap((subscriptionStatus) =>
      PAUSED.flatMap((isPaused) =>
        BUSINESS_STATUSES.map((businessStatus) => ({
          tier,
          role,
          subscriptionStatus,
          isPaused,
          businessStatus
        }))
      )
    )
  )
);

function flowTool(name: string) {
  const tool = flowTools.find((item) => item.name === name);
  if (!tool) throw new Error(`missing flow tool ${name}`);
  return tool;
}

const repace = flowTool("repace_flow_drip");
const cancel = flowTool("cancel_queued_flow_runs");

function memberAuth(extra: Record<string, unknown> = {}): McpAuthUser {
  return {
    userId: "user-1",
    email: MEMBER,
    client: "claude",
    // Honeypots: a client-supplied admin flag, and an MFA-grade token, on a
    // seat that is not the platform admin. Neither one crosses businesses.
    isAdmin: true,
    aal: "aal2",
    ...extra
  } as McpAuthUser;
}

function signIn(posture: Posture) {
  session.user = {
    id: "user-1",
    email: MEMBER,
    phone: "",
    email_confirmed_at: "2026-01-01T00:00:00.000Z",
    user_metadata: {
      tier: posture.tier,
      role: posture.role,
      subscription_status: posture.subscriptionStatus,
      is_paused: posture.isPaused,
      business_status: posture.businessStatus
    },
    app_metadata: { is_admin: true, role: "service_role", tier: posture.tier }
  };
  vi.mocked(listAccessibleBusinesses).mockResolvedValue([
    {
      businessId: OWN,
      name: "Own Co",
      tier: posture.tier,
      role: posture.role,
      created_at: "2026-01-01T00:00:00.000Z",
      status: posture.businessStatus,
      is_paused: posture.isPaused,
      subscription_status: posture.subscriptionStatus
    } as never
  ]);
}

function post(path: string, businessId: string) {
  return new Request(`http://localhost/api/aiflows/${FLOW}/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-platform-admin": "true",
      "x-admin-email": ADMIN,
      "x-ncw-is-admin": "1"
    },
    body: JSON.stringify({ businessId, isAdmin: true, admin: true, includeInFlight: true })
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  ids.role = "owner";
  dbState.mode = "ok";
  dbState.queries = 0;
  session.user = null;
  session.aal = null;
  process.env.ADMIN_EMAIL = ADMIN;
  vi.mocked(getBusinessRoleForEmail).mockImplementation(async (businessId: string) => {
    if (businessId === OWN) return ids.role as BusinessRole;
    return null;
  });
  vi.mocked(recordMcpConnectorSeen).mockResolvedValue(undefined);
  vi.mocked(logAdminAction).mockResolvedValue(undefined);
  vi.mocked(listAiFlows).mockResolvedValue([]);
  vi.mocked(repaceFlowDrip).mockResolvedValue({ flowId: FLOW, updated: 1, skipped: 0 });
  vi.mocked(cancelQueuedFlowRuns).mockResolvedValue(1);
  vi.mocked(getAiFlowRun).mockResolvedValue(null);
  vi.mocked(listAiFlowRunCaptures).mockResolvedValue({
    run_id: RUN,
    business_id: OWN,
    expires_in_seconds: 600,
    captures: [],
      image_note: null,
      html_note: null,
      skipped_unrecognized: 0,
      skipped_note: null,
      truncated_note: null,
      images: []
    });
  vi.mocked(listCustomerMemories).mockResolvedValue([]);
});

describe("the posture matrix", () => {
  it("names every tier, role, subscription status, pause flag, and business status", () => {
    expect(subscriptionStatusesCovered).toBe(true);
    expect(businessStatusesCovered).toBe(true);
    expect(new Set(CASES.map((c) => c.tier))).toEqual(new Set(PLAN_TIERS));
    expect(new Set(CASES.map((c) => c.role))).toEqual(new Set(BUSINESS_ROLES));
    expect(new Set(CASES.map((c) => c.subscriptionStatus))).toEqual(new Set(SUBSCRIPTION_STATUSES));
    expect(new Set(CASES.map((c) => c.businessStatus))).toEqual(new Set(BUSINESS_STATUSES));
    expect(CASES).toHaveLength(
      PLAN_TIERS.length *
        BUSINESS_ROLES.length *
        SUBSCRIPTION_STATUSES.length *
        BUSINESS_STATUSES.length *
        PAUSED.length
    );
    const names = new Set(BUSINESS_SCOPED_TOOLS.map((tool) => tool.name));
    for (const name of REQUIRED_CROSS_BUSINESS_TOOLS) {
      expect(names.has(name), name).toBe(true);
    }
    expect(memberAuth().aal).toBe("aal2");
    expect(memberAuth().email).toBe(MEMBER);
    expect(fetchTool).toBeTruthy();
    expect(names.has("fetch")).toBe(false);
    expect(platformSearchTool).toBeTruthy();
    expect(names.has("search_platform_businesses")).toBe(false);
  });

  it.each(CASES)(
    "$tier $role $subscriptionStatus paused=$isPaused $businessStatus cannot reach another business",
    async (posture) => {
      ids.role = posture.role;
      signIn(posture);
      const auth = memberAuth();
      // list_recent_events checks the event name before the role gate.
      // Everything else ignores fields it does not read, and the role gate
      // runs before any service.
      const args = {
        business_id: OTHER,
        event: "sms.inbound",
        query: "Ada",
        flow_id: FLOW,
        include_in_flight: true
      };

      for (const tool of BUSINESS_SCOPED_TOOLS) {
        if (tool.name === "search") {
          await expect(runTool(tool, args, auth)).resolves.toEqual({ results: [] });
          continue;
        }
        await expect(runTool(tool, args, auth), tool.name).rejects.toThrow(REFUSAL);
      }

      // The business is the middle segment. A guessed id must die at the role
      // check, before the contact, thread, or call read.
      for (const kind of ["contact", "thread", "call"] as const) {
        const ref = kind === "call" ? "call-1" : "ref-1";
        await expect(
          runTool(fetchTool!, { id: `${kind}:${OTHER}:${ref}` }, auth),
          `fetch ${kind}`
        ).rejects.toThrow(REFUSAL);
      }

      expect((await REPAGE(post("repace", OTHER), { params: Promise.resolve({ id: FLOW }) })).status).toBe(
        403
      );
      expect(
        (await CANCEL(post("cancel-queued", OTHER), { params: Promise.resolve({ id: FLOW }) })).status
      ).toBe(403);

      expectServicesQuiet();
      expect(getBusinessRoleForEmail).toHaveBeenCalledWith(OTHER, MEMBER);
    }
  );
});

describe("their own business still works", () => {
  it.each(PLAN_TIERS)("an owner on %s can re-pace and list their own flows", async (tier) => {
    ids.role = "owner";
    signIn({
      tier,
      role: "owner",
      subscriptionStatus: "active",
      isPaused: false,
      businessStatus: "online"
    });
    const auth = memberAuth();
    await expect(runTool(repace, { business_id: OWN, flow_id: FLOW }, auth)).resolves.toMatchObject({
      updated: 1
    });
    expect(repaceFlowDrip).toHaveBeenCalledWith({ businessId: OWN, flowId: FLOW });
    await runTool(listFlowsTool, { business_id: OWN }, auth);
    expect(listAiFlows).toHaveBeenCalledWith(OWN);
    expect(logAdminAction).not.toHaveBeenCalled();
  });

  it("a paused, canceled, wiped owner can still re-pace their own flow through the route", async () => {
    ids.role = "owner";
    const posture: Posture = {
      tier: "starter",
      role: "owner",
      subscriptionStatus: "canceled",
      isPaused: true,
      businessStatus: "wiped"
    };
    signIn(posture);
    const res = await REPAGE(post("repace", OWN), { params: Promise.resolve({ id: FLOW }) });
    expect(res.status).toBe(200);
    expect(repaceFlowDrip).toHaveBeenCalledWith({ businessId: OWN, flowId: FLOW });
    // The forged app_metadata is_admin flag is not what allowed this.
    expect(getBusinessRoleForEmail).toHaveBeenCalledWith(OWN, MEMBER);
  });

  it("a manager can re-pace their own flow and a staff seat cannot", async () => {
    ids.role = "manager";
    signIn({
      tier: "standard",
      role: "manager",
      subscriptionStatus: "past_due",
      isPaused: false,
      businessStatus: "offline"
    });
    await runTool(repace, { business_id: OWN, flow_id: FLOW }, memberAuth());
    expect(repaceFlowDrip).toHaveBeenCalled();

    vi.mocked(repaceFlowDrip).mockClear();
    ids.role = "staff";
    await expect(runTool(repace, { business_id: OWN, flow_id: FLOW }, memberAuth())).rejects.toThrow(
      REFUSAL
    );
    expect(repaceFlowDrip).not.toHaveBeenCalled();
  });
});

describe("only the verified platform admin crosses businesses", () => {
  const admin: McpAuthUser = {
    userId: "admin-1",
    email: "Platform-Admin@example.com",
    client: "claude",
    aal: "aal2"
  };

  it("re-paces, cancels, lists, and searches the named business, and audits the call", async () => {
    const result = await runMcpTool(
      repace,
      {
        business_id: OTHER,
        flow_id: FLOW,
        phone: "+15555550123",
        definition: { steps: [] },
        include_in_flight: true,
        limit: 3,
        note: null,
        meta: { a: 1 },
        blob: "x".repeat(90)
      },
      admin
    );
    expect(repaceFlowDrip).toHaveBeenCalledWith({ businessId: OTHER, flowId: FLOW });
    expect(result.structuredContent).toEqual({ flow_id: FLOW, updated: 1, skipped: 0 });
    expect(result.content[0].text).toContain(`Acted on business "Other Co" (${OTHER}).`);
    expect(result.content[0].text).not.toContain("+15555550123");
    expect(recordMcpConnectorSeen).not.toHaveBeenCalled();
    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        adminEmail: "Platform-Admin@example.com",
        action: "mcp_cross_business",
        businessId: OTHER,
        detail: expect.objectContaining({
          actorUserId: "admin-1",
          tool: "repace_flow_drip",
          businessName: "Other Co",
          fleet: false,
          argsSummary: {
            business_id: OTHER,
            flow_id: FLOW,
            phone: "[redacted]",
            definition: "[redacted]",
            include_in_flight: true,
            limit: 3,
            note: null,
            meta: "[omitted]",
            blob: `${"x".repeat(77)}...`
          }
        })
      })
    );

    await runTool(cancel, { business_id: OTHER, flow_id: FLOW, include_in_flight: true }, admin);
    expect(cancelQueuedFlowRuns).toHaveBeenCalledWith({
      businessId: OTHER,
      flowId: FLOW,
      canceledBy: "admin-1",
      reason: "cancel_queued",
      includeInFlight: true
    });
    await runTool(listFlowsTool, { business_id: OTHER }, admin);
    expect(listAiFlows).toHaveBeenCalledWith(OTHER);

    vi.mocked(listCustomerMemories).mockResolvedValue([
      { customer_e164: "+19995550001", display_name: "Ada" } as never
    ]);
    const found = (await runTool(searchTool, { query: "Ada", business_id: OTHER }, admin)) as {
      results: unknown[];
    };
    expect(listCustomerMemories).toHaveBeenCalledWith(OTHER, { search: "Ada", limit: 5 });
    expect(found.results.length).toBeGreaterThan(0);
  });

  it("an admin email without MFA cannot reach another business and can still use its own", async () => {
    ids.role = "owner";
    const getBusiness = BUSINESS_SCOPED_TOOLS.find((tool) => tool.name === "get_business");
    expect(getBusiness).toBeTruthy();
    for (const aal of ["aal1", undefined] as const) {
      const weak = {
        userId: "admin-1",
        email: "Platform-Admin@example.com",
        client: "claude" as const,
        ...(aal ? { aal } : {})
      };
      vi.mocked(repaceFlowDrip).mockClear();
      vi.mocked(listAiFlows).mockClear();
      vi.mocked(logAdminAction).mockClear();
      dbState.queries = 0;
      await expect(runTool(repace, { business_id: OTHER, flow_id: FLOW }, weak)).rejects.toThrow(
        REFUSAL
      );
      await expect(runTool(listFlowsTool, { business_id: OTHER }, weak)).rejects.toThrow(REFUSAL);
      await expect(runTool(getBusiness!, { business_id: OTHER }, weak)).rejects.toThrow(REFUSAL);
      expect(listAiFlows).not.toHaveBeenCalled();
      expect(dbState.queries).toBe(0);
      await expect(runTool(repace, { business_id: OWN, flow_id: FLOW }, weak)).resolves.toMatchObject({
        updated: 1
      });
      expect(logAdminAction).not.toHaveBeenCalled();
    }
  });

  it("does not grant the admin email on a non-connector caller, or when the business is missing", async () => {
    await expect(
      runTool(repace, { business_id: OTHER, flow_id: FLOW }, {
        userId: "admin-1",
        email: ADMIN
      })
    ).rejects.toThrow(REFUSAL);
    expect(repaceFlowDrip).not.toHaveBeenCalled();

    dbState.mode = "missing";
    await expect(runTool(repace, { business_id: OTHER, flow_id: FLOW }, admin)).rejects.toThrow(
      /Business not found/
    );
    expect(repaceFlowDrip).not.toHaveBeenCalled();
    expect(logAdminAction).not.toHaveBeenCalled();

    dbState.mode = "error";
    await expect(runTool(repace, { business_id: OTHER, flow_id: FLOW }, admin)).rejects.toThrow(
      /mcp admin business lookup/
    );
    expect(repaceFlowDrip).not.toHaveBeenCalled();
  });

  it("lets the same admin use the repace route only through hasAdminMfa, and aal1 is refused", async () => {
    const mfa = vi.spyOn(adminAal, "hasAdminMfa");
    session.user = {
      id: "admin-1",
      email: ADMIN,
      user_metadata: { tier: "starter" },
      app_metadata: {}
    };
    session.aal = "aal2";
    const res = await REPAGE(post("repace", OTHER), { params: Promise.resolve({ id: FLOW }) });
    expect(res.status).toBe(200);
    expect(mfa).toHaveBeenCalledWith(ADMIN, "aal2");
    expect(mfa.mock.results.some((result) => result.value === true)).toBe(true);
    expect(repaceFlowDrip).toHaveBeenCalledWith({ businessId: OTHER, flowId: FLOW });
    expect(getBusinessRoleForEmail).not.toHaveBeenCalled();

    mfa.mockClear();
    vi.mocked(repaceFlowDrip).mockClear();
    session.aal = "aal1";
    const denied = await REPAGE(post("repace", OTHER), { params: Promise.resolve({ id: FLOW }) });
    expect(denied.status).toBe(403);
    expect(mfa).toHaveBeenCalledWith(ADMIN, "aal1");
    expect(mfa.mock.results.every((result) => result.value === false)).toBe(true);
    expect(repaceFlowDrip).not.toHaveBeenCalled();
    expect(getBusinessRoleForEmail).toHaveBeenCalledWith(OTHER, ADMIN);
  });

  it("lets the same admin cancel queued runs only through hasAdminMfa, and aal1 is refused", async () => {
    const mfa = vi.spyOn(adminAal, "hasAdminMfa");
    session.user = {
      id: "admin-1",
      email: ADMIN,
      user_metadata: { tier: "starter" },
      app_metadata: {}
    };
    session.aal = "aal2";
    const res = await CANCEL(post("cancel-queued", OTHER), { params: Promise.resolve({ id: FLOW }) });
    expect(res.status).toBe(200);
    expect(mfa).toHaveBeenCalledWith(ADMIN, "aal2");
    expect(mfa.mock.results.some((result) => result.value === true)).toBe(true);
    expect(cancelQueuedFlowRuns).toHaveBeenCalledWith({
      businessId: OTHER,
      flowId: FLOW,
      canceledBy: "admin-1",
      reason: "cancel_queued",
      includeInFlight: true
    });
    expect(getBusinessRoleForEmail).not.toHaveBeenCalled();

    mfa.mockClear();
    vi.mocked(cancelQueuedFlowRuns).mockClear();
    session.aal = "aal1";
    const denied = await CANCEL(post("cancel-queued", OTHER), { params: Promise.resolve({ id: FLOW }) });
    expect(denied.status).toBe(403);
    expect(mfa).toHaveBeenCalledWith(ADMIN, "aal1");
    expect(mfa.mock.results.every((result) => result.value === false)).toBe(true);
    expect(cancelQueuedFlowRuns).not.toHaveBeenCalled();
    expect(getBusinessRoleForEmail).toHaveBeenCalledWith(OTHER, ADMIN);
  });

  it("refuses search_platform_businesses without MFA and allows it at aal2", async () => {
    // tests/mcp-tools-read.test.ts refuses a forged isAdmin flag and an admin
    // email with no connector client. It never sends that email at aal1 or
    // with the assurance claim missing. This tool checks isMcpConnectorPlatformAdmin
    // itself, before any query, so the requireMcpBusinessRole cases do not cover it.
    expect(platformSearchTool).toBeTruthy();
    dbState.queries = 0;
    const found = (await runTool(platformSearchTool!, { query: "Other" }, admin)) as {
      businesses: Array<{ business_id: string; name: string | null }>;
      truncated: boolean;
    };
    expect(dbState.queries).toBeGreaterThan(0);
    expect(found.businesses).toEqual([{ business_id: OTHER, name: "Other Co" }]);
    expect(found.truncated).toBe(false);
    expect(logAdminAction).not.toHaveBeenCalled();

    for (const aal of ["aal1", undefined] as const) {
      const weak = {
        userId: "admin-1",
        email: "Platform-Admin@example.com",
        client: "claude" as const,
        ...(aal ? { aal } : {})
      };
      dbState.queries = 0;
      await expect(runTool(platformSearchTool!, { query: "Other" }, weak)).rejects.toThrow(
        /Only the platform admin/
      );
      expect(dbState.queries).toBe(0);
      expect(logAdminAction).not.toHaveBeenCalled();
    }
  });

  it("ignores admin fields stuffed into the verified token extra", async () => {
    const parsed = authFromContext({
      http: {
        authInfo: {
          extra: {
            userId: "user-1",
            email: MEMBER,
            client: "claude",
            isAdmin: true,
            admin: true,
            adminViewAsBusinessId: OTHER
          }
        }
      }
    });
    expect(parsed).toEqual({ userId: "user-1", email: MEMBER, client: "claude" });
    expect(parsed).not.toHaveProperty("adminViewAsBusinessId");
    await expect(runTool(listFlowsTool, { business_id: OTHER }, parsed!)).rejects.toThrow(REFUSAL);
    expect(listAiFlows).not.toHaveBeenCalled();
  });

  it("still returns the tool result when the audit write fails", async () => {
    vi.mocked(logAdminAction).mockRejectedValueOnce(new Error("log down"));
    await expect(runTool(repace, { business_id: OTHER, flow_id: FLOW }, admin)).resolves.toMatchObject({
      updated: 1
    });
    expect(repaceFlowDrip).toHaveBeenCalled();
  });

  it("names a fleet read, a blank name, a missing id, and a looked-up name", async () => {
    const noteTool = defineMcpTool({
      name: "get_business",
      title: "Get business profile",
      description: "Test double that records which business a cross-tenant call named.",
      annotations: TOOL_BEHAVIOR.readLocal,
      outputSchema: z.object({ ok: z.boolean() }),
      schema: {},
      handler: async (_args, auth) => {
        await auditMcpAdminCrossBusiness(auth, {
          businessId: OTHER,
          businessName: " \n\"x\" ",
          fleet: false
        });
        return { ok: true };
      }
    });
    const named = await runMcpTool(noteTool, { flow_id: FLOW }, admin);
    expect(named.content[0].text).toContain(`Acted on business "x" (${OTHER}).`);

    const fleetTool = defineMcpTool({
      ...noteTool,
      handler: async (_args, auth) => {
        await auditMcpAdminCrossBusiness(auth, {
          businessId: null,
          businessName: null,
          fleet: true
        });
        return { ok: true };
      }
    });
    const fleet = await runMcpTool(fleetTool, {}, admin);
    expect(fleet.content[0].text).toContain("Acted across every business (fleet-wide).");

    const blankTool = defineMcpTool({
      ...noteTool,
      handler: async (_args, auth) => {
        await auditMcpAdminCrossBusiness(auth, {
          businessId: OTHER,
          businessName: " \n ",
          fleet: false
        });
        return { ok: true };
      }
    });
    const blank = await runMcpTool(blankTool, {}, admin);
    expect(blank.content[0].text).toContain(`Acted on business "this business" (${OTHER}).`);

    const missingTool = defineMcpTool({
      ...noteTool,
      handler: async (_args, auth) => {
        await auditMcpAdminCrossBusiness(auth, {
          businessId: null,
          businessName: null,
          fleet: false
        });
        return { ok: true };
      }
    });
    const missing = await runMcpTool(missingTool, {}, admin);
    expect(missing.content[0].text).toContain("its id was not recorded");

    vi.mocked(logAdminAction).mockClear();
    await auditMcpAdminCrossBusiness(admin, {
      businessId: OTHER,
      businessName: null,
      resolveName: true
    });
    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ businessName: "Other Co", tool: "mcp" })
      })
    );

    vi.mocked(logAdminAction).mockClear();
    dbState.mode = "error";
    await auditMcpAdminCrossBusiness(admin, {
      businessId: OTHER,
      businessName: null,
      resolveName: true
    });
    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ businessName: null })
      })
    );

    vi.mocked(logAdminAction).mockClear();
    dbState.mode = "missing";
    await auditMcpAdminCrossBusiness(admin, {
      businessId: OTHER,
      businessName: null,
      resolveName: true
    });
    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ businessName: null })
      })
    );

    vi.mocked(logAdminAction).mockClear();
    await auditMcpAdminCrossBusiness(memberAuth(), {
      businessId: OTHER,
      businessName: "Other Co"
    });
    expect(logAdminAction).not.toHaveBeenCalled();
  });

  it("omitting business_id still resolves only a business the admin belongs to", async () => {
    vi.mocked(listAccessibleBusinesses).mockResolvedValue([
      { businessId: OWN, name: "Own Co", tier: "enterprise", role: "owner", created_at: "2026-01-01" }
    ]);
    const { resolveMcpBusinessId } = await import("@/lib/mcp/auth");
    await expect(resolveMcpBusinessId(admin)).resolves.toBe(OWN);
    await expect(resolveMcpBusinessId(admin, OTHER)).resolves.toBe(OTHER);
    vi.mocked(listAccessibleBusinesses).mockResolvedValue([]);
    await expect(resolveMcpBusinessId(admin)).rejects.toThrow(/no businesses/);
  });
});

describe("debug max on update_flow", () => {
  const NOW = Date.parse("2026-10-31T16:00:00.000Z");

  it("refuses debugLevel max for every tier, role, and posture, including a fake admin flag", () => {
    process.env.ADMIN_EMAIL = ADMIN;
    for (const posture of CASES) {
      const refused = applyDebugLevelWrite({
        email: MEMBER,
        aal: "aal2",
        adminEmail: ADMIN,
        isAdminFlag: true, // pragma: allowlist secret
        stored: null,
        incoming: { debugLevel: "max" },
        nowMs: NOW
      });
      expect(refused.ok, `${posture.tier} ${posture.role} ${posture.subscriptionStatus}`).toBe(false);
    }
    expect(
      applyDebugLevelWrite({
        email: ADMIN,
        aal: "aal1",
        adminEmail: ADMIN,
        isAdminFlag: true, // pragma: allowlist secret
        stored: null,
        incoming: { debugLevel: "max" },
        nowMs: NOW
      }).ok
    ).toBe(false);
    expect(
      applyDebugLevelWrite({
        email: ADMIN,
        aal: "aal2",
        adminEmail: ADMIN,
        isAdminFlag: false,
        stored: null,
        incoming: { debugLevel: "max" },
        nowMs: NOW
      }).ok
    ).toBe(true); // pragma: allowlist secret
  });
});

describe("get_flow_run_captures", () => {
  const captures = flowTool("get_flow_run_captures");
  const admin: McpAuthUser = {
    userId: "admin-1",
    email: "Platform-Admin@example.com",
    client: "claude",
    aal: "aal2"
  };

  function ownRun() {
    vi.mocked(getAiFlowRun).mockResolvedValue({
      id: RUN,
      business_id: OWN
    } as never);
    vi.mocked(listAiFlowRunCaptures).mockResolvedValue({
      run_id: RUN,
      business_id: OWN,
      expires_in_seconds: 600,
      captures: [],
      image_note: null,
      html_note: null,
      skipped_unrecognized: 0,
      skipped_note: null,
      truncated_note: null,
      images: []
    });
  }

  const ownAccess = PLAN_TIERS.flatMap((tier) =>
    BUSINESS_ROLES.map((role) => ({ tier, role }))
  );

  it.each(ownAccess)("$tier $role on their own business", async ({ tier, role }) => {
    ids.role = role;
    signIn({
      tier,
      role,
      subscriptionStatus: "active",
      isPaused: false,
      businessStatus: "online"
    });
    ownRun();
    if (role === "staff") {
      await expect(runTool(captures, { business_id: OWN, run_id: RUN }, memberAuth())).rejects.toThrow(
        REFUSAL
      );
      expect(getAiFlowRun).not.toHaveBeenCalled();
      expect(listAiFlowRunCaptures).not.toHaveBeenCalled();
      return;
    }
    await expect(
      runTool(captures, { business_id: OWN, run_id: RUN }, memberAuth())
    ).resolves.toMatchObject({ captures: [], run_id: RUN, business_id: OWN });
    expect(getAiFlowRun).toHaveBeenCalledWith(OWN, RUN);
    expect(listAiFlowRunCaptures).toHaveBeenCalledWith(OWN, RUN, {
      includeHtml: false,
      includeImage: false,
      includeDebugMax: false
    });
    expect(logAdminAction).not.toHaveBeenCalled();
  });

  it("refuses another business id, a run from another business, and a fake admin flag", async () => {
    ids.role = "owner";
    signIn({
      tier: "enterprise",
      role: "owner",
      subscriptionStatus: "active",
      isPaused: false,
      businessStatus: "online"
    });
    const flagged = memberAuth({ isAdmin: true, admin: true });
    await expect(
      runTool(captures, { business_id: OTHER, run_id: RUN }, flagged)
    ).rejects.toThrow(REFUSAL);
    expect(getAiFlowRun).not.toHaveBeenCalled();
    expect(listAiFlowRunCaptures).not.toHaveBeenCalled();
    expect(logAdminAction).not.toHaveBeenCalled();

    ownRun();
    vi.mocked(getAiFlowRun).mockResolvedValue(null);
    await expect(
      runTool(captures, { business_id: OWN, run_id: FOREIGN_RUN }, memberAuth())
    ).rejects.toThrow("Run not found.");
    expect(getAiFlowRun).toHaveBeenCalledWith(OWN, FOREIGN_RUN);
    expect(listAiFlowRunCaptures).not.toHaveBeenCalled();
  });

  it("refuses the admin email at aal1 and allows it at aal2", async () => {
    for (const aal of ["aal1", undefined] as const) {
      const weak = {
        userId: "admin-1",
        email: "Platform-Admin@example.com",
        client: "claude" as const,
        ...(aal ? { aal } : {})
      };
      vi.mocked(getAiFlowRun).mockClear();
      vi.mocked(listAiFlowRunCaptures).mockClear();
      vi.mocked(logAdminAction).mockClear();
      await expect(
        runTool(captures, { business_id: OTHER, run_id: RUN }, weak)
      ).rejects.toThrow(REFUSAL);
      expect(getAiFlowRun).not.toHaveBeenCalled();
      expect(listAiFlowRunCaptures).not.toHaveBeenCalled();
      expect(logAdminAction).not.toHaveBeenCalled();
    }

    vi.mocked(getAiFlowRun).mockResolvedValue({ id: RUN, business_id: OTHER } as never);
    vi.mocked(listAiFlowRunCaptures).mockResolvedValue({
      run_id: RUN,
      business_id: OTHER,
      expires_in_seconds: 600,
      captures: [],
      image_note: null,
      html_note: null,
      skipped_unrecognized: 0,
      skipped_note: null,
      truncated_note: null,
      images: []
    });
    const result = await runMcpTool(captures, { business_id: OTHER, run_id: RUN }, admin);
    expect(getAiFlowRun).toHaveBeenCalledWith(OTHER, RUN);
    expect(listAiFlowRunCaptures).toHaveBeenCalledWith(OTHER, RUN, {
      includeHtml: false,
      includeImage: false,
      includeDebugMax: true
    });
    expect(result.structuredContent).toMatchObject({ captures: [], run_id: RUN, business_id: OTHER });
    expect(result.content[0].text).toContain(`Acted on business "Other Co" (${OTHER}).`);
    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "mcp_cross_business",
        businessId: OTHER,
        detail: expect.objectContaining({ tool: "get_flow_run_captures" })
      })
    );

    const third = "66666666-6666-4666-8666-666666666666";
    vi.mocked(getAiFlowRun).mockClear();
    vi.mocked(listAiFlowRunCaptures).mockClear();
    vi.mocked(getAiFlowRun).mockResolvedValue({ id: RUN, business_id: third } as never);
    await expect(runTool(captures, { business_id: OTHER, run_id: RUN }, admin)).rejects.toThrow(
      "Run not found."
    );
    expect(getAiFlowRun).toHaveBeenCalledWith(OTHER, RUN);
    expect(listAiFlowRunCaptures).not.toHaveBeenCalled();
  });

  it("an admin email without mfa reads its own run and does not ask for debug max", async () => {
    ids.role = "owner";
    signIn({
      tier: "enterprise",
      role: "owner",
      subscriptionStatus: "active",
      isPaused: false,
      businessStatus: "online"
    });
    ownRun();
    for (const aal of ["aal1", undefined] as const) {
      const weak = {
        userId: "admin-1",
        email: "Platform-Admin@example.com",
        client: "claude" as const,
        ...(aal ? { aal } : {})
      };
      vi.mocked(getAiFlowRun).mockClear();
      vi.mocked(listAiFlowRunCaptures).mockClear();
      vi.mocked(logAdminAction).mockClear();
      await expect(
        runTool(captures, { business_id: OWN, run_id: RUN }, weak)
      ).resolves.toMatchObject({ captures: [] });
      expect(getAiFlowRun).toHaveBeenCalledWith(OWN, RUN);
      expect(listAiFlowRunCaptures).toHaveBeenCalledWith(OWN, RUN, {
        includeHtml: false,
        includeImage: false,
        includeDebugMax: false
      });
      expect(logAdminAction).not.toHaveBeenCalled();
    }

    vi.mocked(getAiFlowRun).mockClear();
    vi.mocked(listAiFlowRunCaptures).mockClear();
    await expect(
      runTool(captures, { business_id: OWN, run_id: RUN }, {
        userId: "admin-1",
        email: "Platform-Admin@example.com",
        aal: "aal2"
      })
    ).resolves.toMatchObject({ captures: [] });
    expect(listAiFlowRunCaptures).toHaveBeenCalledWith(
      OWN,
      RUN,
      expect.objectContaining({ includeDebugMax: false })
    );
  });
});
