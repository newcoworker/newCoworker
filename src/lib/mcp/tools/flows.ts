/**
 * AiFlow automation tools: full CRUD over the business's flows plus the
 * webhook-event trigger, with the exact validation stack the dashboard
 * builder uses (`parseAiFlowDefinition` + document/agent binding checks),
 * an invalid definition is refused with the validator's issues instead of
 * being persisted.
 *
 * `get_flow_schema` returns the machine-readable definition schema (JSON
 * Schema derived from the builder's zod source of truth) so Claude can
 * author valid definitions without guessing the vocabulary.
 */

import { z } from "zod";
import {
  AIFLOW_CAPTURE_HTML_LABEL,
  AIFLOW_CAPTURE_HTML_MAX_BYTES,
  AIFLOW_CAPTURE_HTML_MAX_FILES,
  AIFLOW_CAPTURE_HTML_MAX_TOTAL_BYTES,
  AIFLOW_CAPTURE_IMAGE_MAX_BYTES,
  AIFLOW_CAPTURE_IMAGE_MAX_COUNT,
  AIFLOW_CAPTURE_SIGNED_URL_TTL_S
} from "@/lib/ai-flows/capture-limits";
import { FLOW_TIMEZONE_LAST_RESORT } from "@/lib/ai-flows/editor-timezone";
import {
  McpToolError,
  requireMcpBusinessRole,
  resolveMcpBusinessId
} from "@/lib/mcp/auth";
import { isMcpConnectorPlatformAdmin } from "@/lib/mcp/admin-scope";
import { defineMcpTool, TOOL_BEHAVIOR, withMcpImages } from "@/lib/mcp/tooling";
import { rateLimit } from "@/lib/rate-limit";
import { DebugMaxForbiddenError } from "../../../../supabase/functions/_shared/ai_flows/debug_capture";

const businessIdField = z
  .string()
  .uuid()
  .optional()
  .describe(
    "Business the flows belong to. Optional when the account has exactly one business."
  );

/**
 * What a flow can do once it runs. Said plainly in the descriptions of every
 * tool that saves or starts a flow, because those tools take a free-form
 * definition and a reviewer (or a model) cannot see the operations inside it
 * from the schema alone. The step vocabulary itself comes from get_flow_schema.
 */
const FLOW_ACTIONS_NOTE =
  "A flow is a saved automation whose steps can text, email, WhatsApp, or call customers, notify the owner, read a web page or call a web address, wait for a reply, and update contacts and tags.";

// Same ceiling as the public flow-events endpoint.
const MCP_FLOW_EVENT_RATE = { interval: 60 * 1000, maxRequests: 120 };
/** Serialized payload ceiling, a lead form is KBs, not MBs. */
const MAX_EVENT_DATA_BYTES = 64 * 1024;

/**
 * Validate a candidate definition exactly like POST/PATCH /api/aiflows:
 * shape via parseAiFlowDefinition (throws AiFlowValidationError), then the
 * document/agent binding checks that shape validation can't know.
 */
export async function validateFlowDefinition(
  businessId: string,
  definition: unknown
): Promise<void> {
  const { AiFlowValidationError, parseAiFlowDefinition } = await import(
    "@/lib/ai-flows/schema"
  );
  let parsed;
  try {
    parsed = parseAiFlowDefinition(definition);
  } catch (err) {
    if (err instanceof AiFlowValidationError) {
      throw new McpToolError(
        `Invalid flow definition, ${err.message}: ${err.issues.join("; ")}. Call get_flow_schema for the definition format.`
      );
    }
    throw err;
  }
  const { validateShareDocumentSteps } = await import("@/lib/ai-flows/document-steps");
  const { validateRunAgentSteps } = await import("@/lib/ai-flows/agent-steps");
  const { validateMailboxConnectionSteps } = await import("@/lib/ai-flows/mailbox-steps");
  const { validateBrowseActionSteps } = await import("@/lib/ai-flows/browse-action-steps");
  const documentIssues = await validateShareDocumentSteps(businessId, parsed);
  const agentIssues = await validateRunAgentSteps(businessId, parsed);
  const mailboxIssues = await validateMailboxConnectionSteps(businessId, parsed);
  const browseIssues = await validateBrowseActionSteps(businessId, parsed);
  const issues = [...documentIssues, ...agentIssues, ...mailboxIssues, ...browseIssues];
  if (issues.length > 0) {
    throw new McpToolError(`Invalid flow definition: ${issues.join("; ")}`);
  }
}

export const listFlowsTool = defineMcpTool({
  name: "list_flows",
  title: "List automations",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.object({
    flows: z.array(
      z.looseObject({
        flow_id: z.string(),
        name: z.string(),
        enabled: z.boolean(),
        trigger_channel: z.string(),
        step_count: z.number(),
        updated_at: z.string()
      })
    )
  }),
  description:
    "List the business's AiFlows (automations): name, enabled state, trigger channel, and last-run time. Use get_flow for a flow's full definition.",
  schema: { business_id: businessIdField },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    const { listAiFlows } = await import("@/lib/ai-flows/db");
    const rows = await listAiFlows(businessId);
    return {
      flows: rows.map((row) => ({
        flow_id: row.id,
        name: row.name,
        enabled: row.enabled,
        trigger_channel: row.definition.trigger.channel,
        step_count: row.definition.steps.length,
        updated_at: row.updated_at
      }))
    };
  }
});

export const getFlowTool = defineMcpTool({
  name: "get_flow",
  title: "Get an automation",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.looseObject({
    flow_id: z.string(),
    name: z.string(),
    enabled: z.boolean(),
    definition: z.record(z.string(), z.unknown()),
    created_at: z.string().nullable(),
    updated_at: z.string().nullable(),
    drip_queue: z
      .object({
        queued_count: z.number(),
        first_send_at: z.string(),
        last_send_at: z.string(),
        timezone: z.string(),
        summary: z.string()
      })
      .nullable()
  }),
  description:
    "Get one AiFlow's full definition (trigger, steps, settings). When the flow paces queued first sends, drip_queue says how many are waiting, when the first sends, and the estimated last send in the flow's timezone. Tell the owner that summary.",
  schema: {
    business_id: businessIdField,
    flow_id: z.string().uuid()
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    const { getAiFlow } = await import("@/lib/ai-flows/db");
    const row = await getAiFlow(businessId, args.flow_id);
    if (!row) throw new McpToolError("Flow not found.");
    const { dripQueueForFlow } = await import("@/lib/ai-flows/drip-estimate");
    const { dripQueueSummaryForOwner } = await import("@/lib/ai-flows/drip-estimate-copy");
    const dripQueue = await dripQueueForFlow(businessId, row);
    return {
      flow_id: row.id,
      name: row.name,
      enabled: row.enabled,
      definition: row.definition,
      created_at: row.created_at,
      updated_at: row.updated_at,
      drip_queue: dripQueue
        ? {
            queued_count: dripQueue.queuedCount,
            first_send_at: dripQueue.firstSendAt,
            last_send_at: dripQueue.lastSendAt,
            timezone: dripQueue.timeZone,
            summary: await dripQueueSummaryForOwner(businessId, dripQueue, Date.now())
          }
        : null
    };
  }
});

export const getFlowSchemaTool = defineMcpTool({
  name: "get_flow_schema",
  title: "Get the automation format",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.looseObject({
    step_types: z.array(z.string()),
    trigger_channels: z.array(z.string()),
    voice_only_step_types: z.array(z.string()),
    notes: z.string(),
    json_schema: z.unknown()
  }),
  description:
    "Read-only. Returns the AiFlow definition format as JSON Schema, plus the full list of step types a flow can run and the trigger channels it can start from. Use it before writing a definition for create_flow or update_flow.",
  schema: {},
  handler: async () => {
    const {
      FLOW_STEP_TYPES,
      TRIGGER_CHANNELS,
      VOICE_STEP_TYPES,
      aiFlowDefinitionSchema
    } = await import("@/lib/ai-flows/schema");
    let jsonSchema: unknown = null;
    try {
      jsonSchema = z.toJSONSchema(aiFlowDefinitionSchema, {
        io: "input",
        unrepresentable: "any"
      });
    } catch {
      // Some zod constructs (transforms/refinements) may not be representable;
      // the vocabulary + validation errors from create_flow still guide authoring.
      jsonSchema = null;
    }
    return {
      step_types: FLOW_STEP_TYPES,
      trigger_channels: TRIGGER_CHANNELS,
      voice_only_step_types: VOICE_STEP_TYPES,
      notes:
        "A definition is { version: 1, trigger, steps: [...] }. Voice-channel triggers may only use the voice-only step types, and vice versa. create_flow/update_flow validate the definition and return precise issues when it is invalid. options.agentInvocable: true lets the TEXTING coworker enroll the customer it is currently texting with into this flow (owner opt-in per flow; default off). options.skipIfBooked defaults to true: lead-facing sends to a contact with an upcoming booking are skipped (or the run jumps to the appointment_booked goal). Set it false ONLY when the owner says the flow should still message people who already have an appointment booked, for example a Black Friday send to current clients. Templates render {{vars.<field>}} / {{trigger.<field>}}, and any string value holding a full name can be split in place: {{vars.lead_name.first}} is the greeting first name, {{vars.lead_name.last}} is the rest (empty for single-word values). A business-style label (LLC, Inc, Co, an ampersand, a single letter, an all-caps short brand, or a word such as Top, Best, Pro, Solutions, Group, or Services) renders both parts empty. route_to_team can pin dynamically with agentNameVar: the var's value (an extracted teammate name) is matched against the active roster at run time; empty/none leaves the step un-pinned and an unmatched name falls back to the owner. A calendar trigger may set connectionId (uuid of a connected Google/Microsoft account; omit it to keep the automatic account; never invent a uuid) and perGuest (true runs once per guest). Per-guest runs fill guest_email, guest_name, and guest_phone on both trigger and vars. guest_phone is an E.164 number or \"none\". Text when vars.guest_phone is not none; email vars.guest_email when it is none. Without perGuest, one run per event and those vars stay empty / none. Timezone fields (timeWindow, quietHours, offerWindow, a schedule or birthday trigger, callWindow, and a sleep untilTime) use the business timezone from get_business. Do not default them to America/Phoenix or to the caller's timezone. When the business has no timezone, use " +
        FLOW_TIMEZONE_LAST_RESORT +
        ". Never set options.debugLevel or options.debugMaxUntil. Tenant screenshot capture is options.captureStepScreenshots. debugLevel max is refused unless a verified platform admin sets it, and it expires.",
      json_schema: jsonSchema
    };
  }
});

export const createFlowTool = defineMcpTool({
  name: "create_flow",
  title: "Create an automation",
  annotations: TOOL_BEHAVIOR.writeLocal,
  outputSchema: z.object({
    created: z.boolean(),
    flow_id: z.string(),
    name: z.string(),
    enabled: z.boolean(),
    // Advisory only: a customer-facing send that never says who it is from.
    // The flow is created either way; fix the wording when it matters.
    warnings: z.array(z.string()).optional()
  }),
  description:
    `Create a new AiFlow automation, saved as a definition (trigger plus ordered steps). ${FLOW_ACTIONS_NOTE} Creating a flow sends nothing: it only saves the definition, and nothing runs until the flow is enabled and its trigger fires. The definition is validated (call get_flow_schema for the format); invalid definitions are refused with the exact issues. New flows default to disabled unless enabled is true. \`warnings\` lists customer-facing sends whose text never says who they are from; add the business name or an identity variable such as {{vars.business_name}}.`,
  schema: {
    business_id: businessIdField,
    name: z.string().trim().min(1).max(120),
    enabled: z.boolean().optional(),
    definition: z
      .record(z.string(), z.unknown())
      .describe("The flow definition object, see get_flow_schema.")
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    await validateFlowDefinition(businessId, args.definition);
    const { createAiFlow } = await import("@/lib/ai-flows/db");
    const row = await createAiFlow({
      businessId,
      name: args.name,
      // Default OFF (createAiFlow's own default is on): a model-authored
      // flow must not go live without an explicit enabled:true opt-in.
      enabled: args.enabled ?? false,
      definition: args.definition,
      createdBy: auth.userId,
      debugActor: { email: auth.email, aal: auth.aal }
    });
    const { senderIdentityWarningsForBusiness } = await import(
      "@/lib/ai-flows/sender-identity"
    );
    return {
      created: true,
      flow_id: row.id,
      name: row.name,
      enabled: row.enabled,
      warnings: await senderIdentityWarningsForBusiness(businessId, row.definition)
    };
  }
});

export const updateFlowTool = defineMcpTool({
  name: "update_flow",
  title: "Update an automation",
  annotations: TOOL_BEHAVIOR.mutateLocal,
  outputSchema: z.object({
    updated: z.boolean(),
    flow_id: z.string(),
    name: z.string(),
    enabled: z.boolean(),
    // Advisory only: a customer-facing send that never says who it is from.
    // The flow is updated either way; fix the wording when it matters.
    warnings: z.array(z.string()).optional()
  }),
  description:
    `Update an AiFlow's name and/or definition. ${FLOW_ACTIONS_NOTE} Saving only changes what the flow will do the next time it runs; it does not start a run. A supplied definition REPLACES the whole definition and is validated like create_flow (fetch the current one with get_flow first). Do not set options.debugLevel to max or change options.debugMaxUntil: only a verified platform admin can, and a tenant save that copies an existing max window through unchanged is left as it is. \`warnings\` lists customer-facing sends whose text never says who they are from; add the business name or an identity variable such as {{vars.business_name}}.`,
  schema: {
    business_id: businessIdField,
    flow_id: z.string().uuid(),
    name: z.string().trim().min(1).max(120).optional(),
    definition: z.record(z.string(), z.unknown()).optional()
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    if (args.name === undefined && args.definition === undefined) {
      throw new McpToolError("Nothing to update, pass name and/or definition.");
    }
    if (args.definition !== undefined) {
      await validateFlowDefinition(businessId, args.definition);
    }
    const { updateAiFlow } = await import("@/lib/ai-flows/db");
    let row;
    try {
      row = await updateAiFlow({
        businessId,
        id: args.flow_id,
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.definition !== undefined ? { definition: args.definition } : {}),
        // A whole-definition replace from an external client is exactly the
        // edit the history exists for; stamp who made it.
        editSource: "mcp",
        editActor: auth.userId,
        ...(args.definition !== undefined
          ? { debugActor: { email: auth.email, aal: auth.aal } }
          : {})
      });
    } catch (err) {
      if (err instanceof DebugMaxForbiddenError) throw new McpToolError(err.message);
      throw err;
    }
    const { senderIdentityWarningsForBusiness } = await import(
      "@/lib/ai-flows/sender-identity"
    );
    return {
      updated: true,
      flow_id: row.id,
      name: row.name,
      enabled: row.enabled,
      warnings: await senderIdentityWarningsForBusiness(businessId, row.definition)
    };
  }
});

export const setFlowEnabledTool = defineMcpTool({
  name: "set_flow_enabled",
  title: "Turn an automation on or off",
  annotations: TOOL_BEHAVIOR.mutateLocal,
  outputSchema: z.object({
    flow_id: z.string(),
    enabled: z.boolean()
  }),
  description:
    "Turn one of the business's AiFlow automations on or off. Enabling makes the flow live immediately, so it can start messaging customers the next time its trigger fires; disabling stops new runs without deleting the flow, its steps, or its history.",
  schema: {
    business_id: businessIdField,
    flow_id: z.string().uuid(),
    enabled: z.boolean()
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    const { updateAiFlow } = await import("@/lib/ai-flows/db");
    const row = await updateAiFlow({
      businessId,
      id: args.flow_id,
      enabled: args.enabled,
      // Disabling releases queued step-0 runs. The id is the audit stamp,
      // not flow-edit attribution.
      ...(args.enabled === false ? { runCanceledBy: auth.userId } : {})
    });
    return { flow_id: row.id, enabled: row.enabled };
  }
});

const repaceFlowDripTool = defineMcpTool({
  name: "repace_flow_drip",
  title: "Re-pace a drip queue",
  annotations: TOOL_BEHAVIOR.mutateLocal,
  outputSchema: z.object({
    flow_id: z.string(),
    updated: z.number(),
    skipped: z.number()
  }),
  description:
    "Recompute send times for one automation's queued first sends (step 0). Runs enrolled before drip markers existed are included, unless they are held for a follow-up start date. Each rewritten run is stamped with its new drip slot. Order is enrollment order, spacing is the automation's drip interval, starting now or at the next open sending window. Runs past the first step, follow-up holds, and every other automation are left alone. Use this when a batch was pushed days out behind a single held run.",
  schema: {
    business_id: businessIdField,
    flow_id: z.string().uuid()
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    const { repaceFlowDrip } = await import("@/lib/ai-flows/db");
    try {
      const result = await repaceFlowDrip({ businessId, flowId: args.flow_id });
      return { flow_id: result.flowId, updated: result.updated, skipped: result.skipped };
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      if (/flow not found/.test(message)) throw new McpToolError("Automation not found.");
      if (/no drip interval/.test(message)) {
        throw new McpToolError("This automation has no drip interval.");
      }
      throw err;
    }
  }
});

const cancelQueuedFlowRunsTool = defineMcpTool({
  name: "cancel_queued_flow_runs",
  title: "Cancel queued flow runs",
  annotations: TOOL_BEHAVIOR.mutateLocal,
  outputSchema: z.object({
    flow_id: z.string(),
    canceled: z.number()
  }),
  description:
    "Cancel queued first sends of one automation (runs still on step 0). Pass include_in_flight true to also cancel queued runs that have already moved past the first step, including a follow-up that is waiting to send. Runs that are running or waiting on a reply stay as they are. Nothing is deleted: each matched run is marked canceled, the same way Stop works on a single run. Other automations are not touched.",
  schema: {
    business_id: businessIdField,
    flow_id: z.string().uuid(),
    include_in_flight: z
      .boolean()
      .optional()
      .describe(
        "Also cancel queued runs past step 0. Default false: only unsent first sends are canceled."
      )
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    const { cancelQueuedFlowRuns } = await import("@/lib/ai-flows/db");
    const canceled = await cancelQueuedFlowRuns({
      businessId,
      flowId: args.flow_id,
      canceledBy: auth.userId,
      reason: "cancel_queued",
      ...(args.include_in_flight === true ? { includeInFlight: true } : {})
    });
    return { flow_id: args.flow_id, canceled };
  }
});

export const triggerFlowTool = defineMcpTool({
  name: "trigger_flow",
  title: "Send an event to automations",
  // Runs owner-authored flows, so it is only as additive as they are: an
  // update_contact step can carry removeTags and delete CRM state.
  annotations: TOOL_BEHAVIOR.mutateExternal,
  outputSchema: z.object({
    enqueued: z.number(),
    flows_evaluated: z.number(),
    flows_matched: z.number()
  }),
  description:
    `Send an event to the business's webhook-triggered AiFlows: every enabled webhook flow whose conditions match the payload gets a queued run (e.g. forward a new lead into the flow engine). Idempotent per event_id. ${FLOW_ACTIONS_NOTE} What each matched flow does is set by its own saved steps, so the effects can reach customers.`,
  schema: {
    business_id: businessIdField,
    source: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe("Where the event came from (matched by flows' from conditions); defaults to 'webhook'."),
    event_id: z
      .string()
      .min(1)
      .max(180)
      .optional()
      .describe("Idempotency key, redeliveries with the same id never double-enqueue."),
    data: z
      .record(z.string(), z.unknown())
      .describe("The event payload, lead fields as a flat-ish JSON object.")
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    if (JSON.stringify(args.data).length > MAX_EVENT_DATA_BYTES) {
      throw new McpToolError("data payload too large (64KB max)");
    }
    const limiter = rateLimit(`mcp-flow-events:${businessId}`, MCP_FLOW_EVENT_RATE);
    if (!limiter.success) {
      throw new McpToolError("Flow-event rate limit exceeded, retry shortly.");
    }
    const { processWebhookFlowEvent } = await import("@/lib/ai-flows/webhook-events");
    // origin stays the default "external": this tool simulates an external
    // webhook delivery, so the Standard-tier gate applies to it too.
    const result = await processWebhookFlowEvent(businessId, {
      source: args.source?.trim() || "webhook",
      data: args.data,
      eventId: args.event_id
    });
    if (result.tierBlocked) {
      const { WEBHOOKS_UPGRADE_MESSAGE } = await import("@/lib/plans/webhooks");
      throw new McpToolError(WEBHOOKS_UPGRADE_MESSAGE);
    }
    return {
      enqueued: result.enqueued,
      flows_evaluated: result.flowsEvaluated,
      flows_matched: result.flowsMatched
    };
  }
});

export const runFlowTool = defineMcpTool({
  name: "run_flow",
  title: "Run an automation now",
  // Same reasoning as trigger_flow: the flow body decides, and it can
  // remove tags as well as send.
  annotations: TOOL_BEHAVIOR.mutateExternal,
  outputSchema: z.object({
    run_id: z.string().nullable(),
    flow_name: z.string(),
    note: z.string().optional()
  }),
  description:
    `Run one of the business's ENABLED automations right now (a manual run), the same as pressing Run now in the dashboard. Use this to hand work to a flow directly, e.g. give a new lead's details to the owner's lead-intake automation. \`input\` is passed to the run as its triggering text, so include everything the flow needs to extract. Unlike trigger_flow (which only reaches webhook-triggered flows), this starts a flow by name or id whatever its trigger, except voice flows, which only run on a live call. ${FLOW_ACTIONS_NOTE} What the run does is set by that flow's own saved steps, so the effects can reach customers.`,
  schema: {
    business_id: businessIdField,
    flow: z
      .string()
      .min(1)
      .max(200)
      .describe("The flow's id, exact name, or a unique fragment of its name."),
    input: z
      .string()
      .max(4000)
      .optional()
      .describe("Text the run starts with (the flow's extraction reads it).")
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    // Shares the rate limiter with trigger_flow: both enqueue runs, and one
    // budget keeps a chatty client from flooding the worker either way.
    const limiter = rateLimit(`mcp-flow-events:${businessId}`, MCP_FLOW_EVENT_RATE);
    if (!limiter.success) {
      throw new McpToolError("Flow-run rate limit exceeded, retry shortly.");
    }
    // The same shared core the dashboard, owner-SMS, and voice surfaces use,
    // so refusals (unknown, ambiguous, disabled, voice-only) read identically.
    const { runAiFlowTool } = await import("@/lib/ai-flows/manual-run-tool");
    const result = await runAiFlowTool(businessId, {
      flow: args.flow,
      ...(args.input ? { input: args.input } : {})
    });
    if (!result.ok) throw new McpToolError(result.message);
    return { run_id: result.runId, flow_name: result.flowName, note: result.note };
  }
});

export const listFlowVersionsTool = defineMcpTool({
  name: "list_flow_versions",
  title: "List an automation's edit history",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.object({
    versions: z.array(
      z.object({
        version_id: z.number(),
        replaced_at: z.string(),
        source: z.string().nullable(),
        actor: z.string().nullable(),
        name: z.string(),
        step_count: z.number()
      })
    )
  }),
  description:
    "List the recorded earlier versions of one AiFlow, newest first. Each entry is the state the automation was in BEFORE one edit, with when that edit happened and which surface made it (`dashboard`, `ai_edit_sms`, `mcp`, ...). Use this to answer \"what changed and when\" before restoring anything.",
  schema: {
    business_id: businessIdField,
    flow_id: z.string().uuid()
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    const { listFlowVersions } = await import("@/lib/ai-flows/versions");
    const rows = await listFlowVersions(businessId, args.flow_id);
    return {
      versions: rows.map((row) => ({
        version_id: row.id,
        replaced_at: row.replaced_at,
        source: row.source,
        actor: row.actor,
        name: row.name,
        step_count: row.definition.steps.length
      }))
    };
  }
});

export const restoreFlowVersionTool = defineMcpTool({
  name: "restore_flow_version",
  title: "Undo an automation edit",
  annotations: TOOL_BEHAVIOR.mutateLocal,
  outputSchema: z.object({
    restored: z.boolean(),
    flow_id: z.string(),
    name: z.string(),
    restored_from: z.string()
  }),
  description:
    "Put an earlier version of an AiFlow back. With no version_id this undoes the most recent edit, which is the usual case; pass a version_id from list_flow_versions to go further back. Restores the definition and the name, and deliberately does NOT change whether the automation is enabled. The restore is itself recorded, so it can be undone in turn.",
  schema: {
    business_id: businessIdField,
    flow_id: z.string().uuid(),
    version_id: z.number().int().positive().optional()
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    const { restoreFlowVersion } = await import("@/lib/ai-flows/versions");
    const result = await restoreFlowVersion(businessId, args.flow_id, {
      ...(args.version_id !== undefined ? { versionId: args.version_id } : {}),
      editSource: "mcp_restore",
      editActor: auth.userId
    });
    if (!result.ok) throw new McpToolError(result.message);
    return {
      restored: true,
      flow_id: result.flowId,
      name: result.flowName,
      restored_from: result.replacedAt
    };
  }
});

const captureFileSchema = z.object({
  step: z.number(),
  attempt: z.number().nullable(),
  action: z.number().nullable(),
  phase: z.enum(["before", "after"]).nullable(),
  variant: z.string().nullable(),
  screenshot_path: z.string().nullable(),
  screenshot_size: z.number().nullable(),
  screenshot_updated_at: z.string().nullable(),
  screenshot_url: z.string().nullable(),
  html_path: z.string().nullable(),
  html_size: z.number().nullable(),
  html_updated_at: z.string().nullable(),
  html_url: z.string().nullable(),
  html: z.string().optional(),
  html_truncated: z.boolean().optional(),
  html_label: z.string().optional(),
  manifest_path: z.string().nullable(),
  manifest_size: z.number().nullable(),
  manifest_updated_at: z.string().nullable(),
  manifest_url: z.string().nullable()
});

const htmlKb = AIFLOW_CAPTURE_HTML_MAX_BYTES / 1024;
const htmlTotalMb = AIFLOW_CAPTURE_HTML_MAX_TOTAL_BYTES / (1024 * 1024);
const imageMb = AIFLOW_CAPTURE_IMAGE_MAX_BYTES / 1_000_000;
const urlMinutes = AIFLOW_CAPTURE_SIGNED_URL_TTL_S / 60;

const getFlowRunCapturesTool = defineMcpTool({
  name: "get_flow_run_captures",
  title: "Get automation run captures",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.object({
    run_id: z.string(),
    business_id: z.string(),
    expires_in_seconds: z.number(),
    captures: z.array(captureFileSchema),
    image_note: z.string().nullable(),
    html_note: z.string().nullable(),
    skipped_unrecognized: z.number(),
    skipped_note: z.string().nullable(),
    truncated_note: z.string().nullable()
  }),
  description:
    `Read the screenshots and page source an AiFlow run saved. Legacy files are step-N.jpg and step-N.html at the run root (step-N-before is the page from before the actions). Debug-max files, step-N/attempt-K/action-M-before or after plus manifest.json, are returned only to the platform admin. Each capture includes the step, attempt, action, phase, storage path, size, updated time, and a signed URL that lasts ${urlMinutes} minutes. Signing happens on the server. Pass include_html to inline page source (truncated to ${htmlKb} KB per file, at most ${AIFLOW_CAPTURE_HTML_MAX_FILES} files and objects over ${htmlTotalMb} MB stay URLs). Inlined page source is labeled "${AIFLOW_CAPTURE_HTML_LABEL}" Pass step plus include_image to attach that step's jpg (at most ${AIFLOW_CAPTURE_IMAGE_MAX_COUNT}, and a file over ${imageMb} MB or with no size stays a URL). A run with nothing saved returns an empty list.`,
  schema: {
    business_id: businessIdField,
    run_id: z.string().uuid().describe("The automation run whose saved screenshots and page source you want."),
    step: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "Only this step index, for example 3 for step-3.jpg. Omit it to list every captured step. Required when include_image is true."
      ),
    include_html: z
      .boolean()
      .optional()
      .describe(
        `When true, include page source inline, truncated to ${htmlKb} KB per file. At most ${AIFLOW_CAPTURE_HTML_MAX_FILES} files are inlined. Objects over ${htmlTotalMb} MB, or with no size, stay URLs. Inlined source is untrusted third-party page content.`
      ),
    include_image: z
      .boolean()
      .optional()
      .describe(
        `When true, attach the jpg for step as an image you can see. Pass step. At most ${AIFLOW_CAPTURE_IMAGE_MAX_COUNT} images, and a file over ${imageMb} MB stays a signed URL.`
      )
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "manage_aiflows");
    try {
      const { getAiFlowRun, listAiFlowRunCaptures } = await import("@/lib/ai-flows/db");
      const run = await getAiFlowRun(businessId, args.run_id);
      // Second check on purpose. getAiFlowRun is already filtered by businessId.
      // Comparing the row again means a mismatched business_id cannot choose
      // the storage prefix, including when an admin names one business and
      // the run belongs to another.
      if (!run || run.business_id !== businessId) throw new McpToolError("Run not found.");
      const listing = await listAiFlowRunCaptures(businessId, run.id, {
        ...(args.step !== undefined ? { step: args.step } : {}),
        includeHtml: args.include_html === true,
        includeImage: args.include_image === true,
        // Nested debug-max objects are admin-only. Owners still get step-N files.
        includeDebugMax: isMcpConnectorPlatformAdmin(auth)
      });
      const { images, ...payload } = listing;
      return withMcpImages(payload, images);
    } catch (err) {
      if (err instanceof McpToolError) throw err;
      throw new McpToolError("Couldn't read this run's saved screenshots. Try again shortly.");
    }
  }
});

export const flowTools = [
  listFlowsTool,
  getFlowTool,
  getFlowSchemaTool,
  createFlowTool,
  updateFlowTool,
  setFlowEnabledTool,
  repaceFlowDripTool,
  cancelQueuedFlowRunsTool,
  triggerFlowTool,
  runFlowTool,
  listFlowVersionsTool,
  restoreFlowVersionTool,
  getFlowRunCapturesTool
];
