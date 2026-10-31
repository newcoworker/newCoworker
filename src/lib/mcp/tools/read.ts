/**
 * Read-only MCP tools: business info, contacts, message threads, recent
 * events, call transcripts, and the Task Center's leads-in-motion view.
 *
 * Every tool is tenant-scoped and role-gated through the central
 * permission matrix, reads use the same action each surface's dashboard
 * route requires (`view_dashboard` for dashboards, `operate_messages` for
 * contact/thread content), so a Claude connector can never see more than
 * the same login sees in the dashboard.
 */

import { z } from "zod";
import {
  McpToolError,
  requireMcpBusinessRole,
  resolveMcpBusinessId,
  toAuthUser,
  type McpAuthUser
} from "@/lib/mcp/auth";
import { isMcpConnectorPlatformAdmin } from "@/lib/mcp/admin-scope";
import { defineMcpTool, TOOL_BEHAVIOR } from "@/lib/mcp/tooling";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { normalizeContactNumber } from "@/lib/telnyx/format";
import {
  WEBHOOK_EVENT_SOURCES,
  WEBHOOK_EVENT_TYPES,
  buildWebhookPayload,
  isWebhookEventType,
  type WebhookSourceRow
} from "../../../../supabase/functions/_shared/webhook_events";

const businessIdField = z
  .string()
  .uuid()
  .optional()
  .describe(
    "Business to operate on. Optional when the account has exactly one business; otherwise call list_businesses first. The platform admin passes any business id from search_platform_businesses. Omitting this never selects a business this account does not belong to."
  );

/** Coerce owner-typed phone input to E.164 / short code, or refuse. */
export function normalizePhoneArg(raw: string): string {
  const result = normalizeContactNumber(raw);
  if (!result.ok) throw new McpToolError(`Invalid phone number: ${result.reason}`);
  return result.value;
}

export const listBusinessesTool = defineMcpTool({
  name: "list_businesses",
  title: "List businesses",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.object({
    businesses: z.array(
      z.looseObject({
        business_id: z.string(),
        name: z.string().nullable(),
        tier: z.string().nullable(),
        role: z.string()
      })
    )
  }),
  description:
    "List every New Coworker business this account can access, with the caller's role on each (owner, manager, or staff). Call this first when other tools report the account has multiple businesses. This list is membership only. The platform admin finds any other business with search_platform_businesses, then passes that business_id.", // pragma: allowlist secret
  schema: {},
  handler: async (_args, auth: McpAuthUser) => {
    const { listAccessibleBusinesses } = await import("@/lib/dashboard/active-business");
    const accessible = await listAccessibleBusinesses(toAuthUser(auth));
    return {
      businesses: accessible.map((b) => ({
        business_id: b.businessId,
        name: b.name,
        tier: b.tier,
        role: b.role
      }))
    };
  }
});

const PLATFORM_BUSINESS_LIMIT_DEFAULT = 20;
const PLATFORM_BUSINESS_LIMIT_MAX = 25;
const BUSINESS_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function platformBusinessLimit(limit: number | undefined): number {
  return Math.min(
    PLATFORM_BUSINESS_LIMIT_MAX,
    Math.max(1, Math.trunc(limit ?? PLATFORM_BUSINESS_LIMIT_DEFAULT))
  );
}

/** LIKE-escape `\`, `%`, and `_` so a name fragment matches literally. */
function escapeIlike(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

async function queryPlatformBusinesses(
  query: string,
  limit: number
): Promise<Array<{ id: string; name: string | null }>> {
  const { createSupabaseServiceClient } = await import("@/lib/supabase/server");
  const db = await createSupabaseServiceClient();
  const base = () =>
    db.from("businesses").select("id, name").order("name", { ascending: true }).limit(limit);
  const result = BUSINESS_UUID.test(query)
    ? await base().eq("id", query)
    : await base().ilike("name", `%${escapeIlike(query)}%`);
  if (result.error) {
    const { logger } = await import("@/lib/logger");
    logger.warn("mcp platform business search failed", { error: result.error.message });
    throw new McpToolError("Could not search businesses. Try again shortly.");
  }
  return (result.data ?? []) as Array<{ id: string; name: string | null }>;
}

export const searchPlatformBusinessesTool = defineMcpTool({
  name: "search_platform_businesses",
  title: "Find any business",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.object({
    businesses: z.array(
      z.object({
        business_id: z.string(),
        name: z.string().nullable()
      })
    ),
    truncated: z.boolean()
  }),
  description:
    "Find businesses on the platform by name or id. Platform admin only (the ADMIN_EMAIL login on this connector). Returns business_id and name. Pass business_id to other tools (list_flows, repace_flow_drip, and the rest) to act on that business. Omitting business_id on those tools still uses only a business this account belongs to. Refused for every other login.",
  schema: {
    query: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .describe("A business name fragment, or a full business id."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(PLATFORM_BUSINESS_LIMIT_MAX)
      .optional()
      .describe(
        `How many to return. Default ${PLATFORM_BUSINESS_LIMIT_DEFAULT}, max ${PLATFORM_BUSINESS_LIMIT_MAX}.`
      )
  },
  handler: async (args, auth) => {
    if (!isMcpConnectorPlatformAdmin(auth)) {
      throw new McpToolError(
        "Only the platform admin can search every business. Call list_businesses for the businesses on this account."
      );
    }
    const cap = platformBusinessLimit(args.limit);
    const rows = await queryPlatformBusinesses(args.query, cap + 1);
    return {
      businesses: rows.slice(0, cap).map((row) => ({
        business_id: row.id,
        name: row.name
      })),
      truncated: rows.length > cap
    };
  }
});

export const getBusinessTool = defineMcpTool({
  name: "get_business",
  title: "Get business profile",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.looseObject({
    business_id: z.string(),
    name: z.string().nullable(),
    tier: z.string().nullable(),
    status: z.string().nullable(),
    timezone: z.string().nullable(),
    created_at: z.string().nullable()
  }),
  description:
    "Get one business's profile: name, plan tier, status, and timezone.",
  schema: { business_id: businessIdField },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "view_dashboard");
    const db = await createSupabaseServiceClient();
    const { data, error } = await db
      .from("businesses")
      .select("id, name, tier, status, timezone, created_at")
      .eq("id", businessId)
      .maybeSingle();
    if (error || !data) throw new McpToolError("Business not found.");
    return {
      business_id: data.id,
      name: data.name,
      tier: data.tier,
      status: data.status,
      timezone: data.timezone ?? null,
      created_at: data.created_at
    };
  }
});

export const searchContactsTool = defineMcpTool({
  name: "search_contacts",
  title: "Search contacts",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.object({
    contacts: z.array(
      z.looseObject({
        phone: z.string(),
        name: z.string().nullable(),
        type: z.string().nullable(),
        tags: z.array(z.string()).nullable(),
        last_channel: z.string().nullable(),
        last_interaction_at: z.string().nullable(),
        total_interactions: z.number().nullable()
      })
    )
  }),
  description:
    "Search the business's contacts (CRM) by name or phone substring. Returns basic profile info per contact; use get_contact for the full profile including notes and AI memory.",
  schema: {
    business_id: businessIdField,
    search: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe("Name or phone substring; omit to list the most recent contacts."),
    limit: z.number().int().min(1).max(200).optional()
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "operate_messages");
    const { listCustomerMemories } = await import("@/lib/customer-memory/db");
    const rows = await listCustomerMemories(businessId, {
      search: args.search,
      limit: args.limit ?? 50
    });
    return {
      contacts: rows.map((row) => ({
        phone: row.customer_e164,
        name: row.display_name,
        type: row.type,
        tags: row.tags,
        last_channel: row.last_channel,
        last_interaction_at: row.last_interaction_at,
        total_interactions: row.total_interaction_count
      }))
    };
  }
});

export const getContactTool = defineMcpTool({
  name: "get_contact",
  title: "Get contact profile",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.looseObject({
    phone: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    type: z.string().nullable(),
    tags: z.array(z.string()).nullable(),
    owner_employee_id: z.string().nullable(),
    /**
     * Read-only. `owner_employee_id` stays the RAW stored claim, because
     * `update_contact` writes back whatever it is handed and its own tags
     * field tells the model to fetch current values here first: resolving
     * the implicit owner into that field would let a routine tag edit
     * persist a stamp nobody made. These two carry the resolved answer
     * instead, and no write path accepts them.
     */
    implicit_owner_employee_id: z.string().nullable(),
    implicit_owner_name: z.string().nullable(),
    birthday: z.string().nullable(),
    pinned_notes: z.string().nullable(),
    ai_summary: z.string().nullable(),
    last_channel: z.string().nullable(),
    last_interaction_at: z.string().nullable(),
    total_interactions: z.number().nullable(),
    latest_lead: z
      .object({
        name: z.string(),
        leadType: z.string(),
        address: z.string(),
        phone: z.string()
      })
      .nullable()
  }),
  description:
    "Get one contact's full profile: name, email, tags, owner, birthday, pinned notes, and the AI's rolling relationship summary. `owner_employee_id` is who CLAIMED the contact; when it is null and `implicit_owner_employee_id` is set, the business is a one-person team and that member holds the contact by default. Never copy an implicit owner into update_contact: it is the roster's answer, not a stored claim. `latest_lead` is the newest flow run for this phone in the last 14 days, including buyer or seller and the property address. Use it when the owner asks which, or what the address is. Never invent either.",
  schema: {
    business_id: businessIdField,
    phone: z.string().describe("The contact's phone number (any common format).")
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "operate_messages");
    const phone = normalizePhoneArg(args.phone);
    const { getCustomerMemory } = await import("@/lib/customer-memory/db");
    const row = await getCustomerMemory(businessId, phone);
    if (!row) throw new McpToolError(`No contact found for ${phone}.`);
    // An unclaimed contact on a one-person team belongs to that one person,
    // so the model is told who holds it rather than "nobody". Reported in
    // its OWN fields, never folded into `owner_employee_id`: that field is
    // echoed straight back into `update_contact`, which would turn a
    // read-time answer into a stored stamp and take the row out of reach of
    // the claim path's compare-and-swap on a null owner. Guarded, so a
    // contact someone actually claimed costs no extra read at all.
    let implicitOwner: { id: string; name: string } | null = null;
    if (!row.owner_employee_id) {
      const { resolveImplicitContactOwner } = await import(
        "@/lib/db/implicit-contact-owner"
      );
      implicitOwner = await resolveImplicitContactOwner(businessId);
    }
    const { loadLatestContactLeadFacts } = await import("@/lib/owner-alerts/lead-facts");
    const latestLead = await loadLatestContactLeadFacts(businessId, phone);
    return {
      phone: row.customer_e164,
      name: row.display_name,
      email: row.email,
      type: row.type,
      tags: row.tags,
      owner_employee_id: row.owner_employee_id,
      implicit_owner_employee_id: implicitOwner?.id ?? null,
      implicit_owner_name: implicitOwner?.name ?? null,
      birthday: row.birthday,
      pinned_notes: row.pinned_md,
      ai_summary: row.summary_md,
      last_channel: row.last_channel,
      last_interaction_at: row.last_interaction_at,
      total_interactions: row.total_interaction_count,
      latest_lead: latestLead
    };
  }
});

export const getSmsThreadTool = defineMcpTool({
  name: "get_sms_thread",
  title: "Read text conversation",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.object({
    phone: z.string(),
    messages: z.array(
      z.looseObject({
        direction: z.string(),
        text: z.string().nullable(),
        at: z.string().nullable(),
        source: z.string().optional(),
        channel: z.string().optional()
      })
    )
  }),
  description:
    "Read the SMS/RCS conversation with one contact, oldest to newest, inbound texts, the AI coworker's replies, and workflow/manual sends.",
  schema: {
    business_id: businessIdField,
    phone: z.string().describe("The contact's phone number (any common format)."),
    limit: z.number().int().min(1).max(200).optional()
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "operate_messages");
    const phone = normalizePhoneArg(args.phone);
    const { listMessagesForCustomer } = await import("@/lib/db/sms-history");
    const messages = await listMessagesForCustomer(businessId, phone, {
      limit: args.limit ?? 50
    });
    return {
      phone,
      messages: messages.map((m) => ({
        direction: m.direction,
        text: m.content,
        at: m.timestamp,
        ...(m.source ? { source: m.source } : {}),
        ...(m.channel ? { channel: m.channel } : {})
      }))
    };
  }
});

export const listRecentEventsTool = defineMcpTool({
  name: "list_recent_events",
  title: "List recent activity",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.object({
    events: z.array(z.record(z.string(), z.unknown()))
  }),
  description:
    `Recent activity events for the business, newest first. Event types: ${WEBHOOK_EVENT_TYPES.join(", ")}. Payloads match the business's outbound webhook format.`,
  schema: {
    business_id: businessIdField,
    event: z
      .string()
      .describe(`One of: ${WEBHOOK_EVENT_TYPES.join(", ")}`),
    limit: z.number().int().min(1).max(25).optional()
  },
  handler: async (args, auth) => {
    const event = args.event;
    if (!isWebhookEventType(event)) {
      throw new McpToolError(`event must be one of: ${WEBHOOK_EVENT_TYPES.join(", ")}`);
    }
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "view_dashboard");
    const source = WEBHOOK_EVENT_SOURCES[event];
    const db = await createSupabaseServiceClient();
    let query = db
      .from(source.table)
      .select(source.select)
      .eq("business_id", businessId)
      .order(source.cursorColumn, { ascending: false })
      .limit(args.limit ?? 10);
    if (source.filter) {
      const [column, operator, value] = source.filter;
      query = query.filter(column, operator, value);
    }
    if (source.readyOr) {
      // Same readiness gate as the webhook dispatcher (e.g. call summaries).
      query = query.or(source.readyOr(Date.now()));
    }
    const { data, error } = await query;
    if (error) throw new McpToolError(`Could not load events: ${error.message}`);
    const rows = (data ?? []) as unknown as WebhookSourceRow[];
    return { events: rows.map((row) => buildWebhookPayload(event, row)) };
  }
});

export const listCallTranscriptsTool = defineMcpTool({
  name: "list_call_transcripts",
  title: "List recent calls",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.object({
    calls: z.array(
      z.looseObject({
        id: z.string(),
        fetch_id: z.string(),
        caller: z.string().nullable(),
        direction: z.string().nullable(),
        kind: z.string().nullable(),
        status: z.string().nullable(),
        started_at: z.string().nullable(),
        ended_at: z.string().nullable(),
        summary: z.string().nullable(),
        sentiment: z.string().nullable()
      })
    )
  }),
  description:
    "List the business's recent phone calls (AI-handled and human-forwarded), newest first, with status, AI summary, and sentiment when available. Pass a row's fetch_id to the fetch tool to read that call's full transcript.",
  schema: {
    business_id: businessIdField,
    limit: z.number().int().min(1).max(100).optional()
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "view_dashboard");
    const { listTranscriptsForBusiness } = await import("@/lib/db/voice-transcripts");
    const rows = await listTranscriptsForBusiness(businessId, {
      limit: args.limit ?? 25
    });
    const { formatMcpResourceId } = await import("@/lib/mcp/resource-id");
    return {
      calls: rows.map((row) => ({
        id: row.id,
        // The id `fetch` accepts. Without it this tool emits a bare UUID and
        // fetch refuses every call id a model can actually get hold of, which
        // makes fetch's whole call branch unreachable.
        fetch_id: formatMcpResourceId({ kind: "call", businessId, ref: row.id }),
        caller: row.caller_e164,
        direction: row.direction,
        kind: row.call_kind,
        status: row.status,
        started_at: row.started_at,
        ended_at: row.ended_at,
        summary: row.summary,
        sentiment: row.sentiment
      }))
    };
  }
});

export const listTasksTool = defineMcpTool({
  name: "list_tasks",
  title: "List leads in motion",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.object({
    active_runs: z.array(
      z.looseObject({
        run_id: z.string(),
        flow: z.string(),
        status: z.string(),
        lead_phone: z.string().nullable(),
        updated_at: z.string()
      })
    ),
    tagged_contacts: z.array(
      z.looseObject({
        phone: z.string(),
        name: z.string().nullable(),
        tags: z.array(z.string()),
        updated_at: z.string()
      })
    )
  }),
  description:
    "The business's leads in motion: contacts with active AiFlow workflow runs (with each run's flow and status) plus lead-state tagged contacts, the same data behind the dashboard Task Center.",
  schema: {
    business_id: businessIdField,
    limit: z.number().int().min(1).max(100).optional()
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "view_dashboard");
    const limit = args.limit ?? 30;
    const db = await createSupabaseServiceClient();

    const { ACTIVE_RUN_STATUSES, taskLeadPhone } = await import("@/lib/ai-flows/tasks");
    const { data: runData, error: runErr } = await db
      .from("ai_flow_runs")
      .select("id, flow_id, status, context, updated_at")
      .eq("business_id", businessId)
      .in("status", [...ACTIVE_RUN_STATUSES])
      .order("updated_at", { ascending: false })
      .limit(limit);
    if (runErr) throw new McpToolError(`Could not load workflow runs: ${runErr.message}`);
    const runs = (runData ?? []) as Array<{
      id: string;
      flow_id: string;
      status: string;
      context: Record<string, unknown> | null;
      updated_at: string;
    }>;

    const flowNames = new Map<string, string>();
    const flowIds = [...new Set(runs.map((r) => r.flow_id))];
    if (flowIds.length > 0) {
      const { data: flowData, error: flowErr } = await db
        .from("ai_flows")
        .select("id, name")
        .in("id", flowIds);
      if (flowErr) throw new McpToolError(`Could not load flows: ${flowErr.message}`);
      for (const f of (flowData ?? []) as Array<{ id: string; name: string }>) {
        flowNames.set(f.id, f.name);
      }
    }

    const { data: tagged, error: tagErr } = await db
      .from("contacts")
      .select("customer_e164, display_name, tags, updated_at")
      .eq("business_id", businessId)
      .neq("tags", "{}")
      .order("updated_at", { ascending: false })
      .limit(limit);
    if (tagErr) throw new McpToolError(`Could not load tagged contacts: ${tagErr.message}`);

    return {
      active_runs: runs.map((run) => ({
        run_id: run.id,
        flow: flowNames.get(run.flow_id) ?? "AiFlow",
        status: run.status,
        lead_phone: taskLeadPhone(run.context ?? {}),
        updated_at: run.updated_at
      })),
      tagged_contacts: ((tagged ?? []) as Array<{
        customer_e164: string;
        display_name: string | null;
        tags: string[] | null;
        updated_at: string;
      }>).map((c) => ({
        phone: c.customer_e164,
        name: c.display_name,
        tags: c.tags ?? [],
        updated_at: c.updated_at
      }))
    };
  }
});

export const readTools = [
  listBusinessesTool,
  searchPlatformBusinessesTool,
  getBusinessTool,
  searchContactsTool,
  getContactTool,
  getSmsThreadTool,
  listRecentEventsTool,
  listCallTranscriptsTool,
  listTasksTool
];
