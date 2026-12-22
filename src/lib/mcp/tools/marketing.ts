/**
 * Marketing tools: Smart Lists (saved contact segments) and email campaign
 * drafts.
 *
 * A segment is a named, saved set of contact filters (the Smart Lists on
 * the Contacts page); membership is evaluated live, so creating or editing
 * one messages nobody. The nightly action a segment can carry (tag every
 * match) stays on the Contacts page: it is the one part of a segment that
 * sets automation in motion, so it is not settable here.
 *
 * Campaigns are DRAFTS ONLY. create_email_campaign_draft has no send,
 * schedule, or sendAt input and never writes status or send_at, so the row
 * lands as the same unsent draft the Marketing page creates. The owner
 * reviews and sends or schedules it under Marketing. That human read is
 * the point, the same posture as the outreach queue tools: a model that
 * can both write a bulk email and send it removes the one check between
 * it and every customer inbox.
 *
 * Role bars mirror the dashboard routes: listing segments is
 * view_dashboard (staff work the lists), segment writes and both campaign
 * tools are manage_settings. Campaign creation also keeps the Standard
 * plan gate the dashboard route enforces, with the same upgrade message.
 */

import { z } from "zod";
import { insertEmailCampaign, listEmailCampaigns, type EmailCampaignRow } from "@/lib/campaigns/db";
import {
  MARKETING_AUTOMATION_UPGRADE_MESSAGE,
  marketingAutomationAllowedForBusiness
} from "@/lib/plans/marketing-automation";
import { rateLimit } from "@/lib/rate-limit";
import {
  MAX_SEGMENT_NAME_LENGTH,
  MAX_SEGMENTS_PER_BUSINESS,
  describeSegmentFilters,
  segmentFiltersSchema,
  type ContactSegment
} from "@/lib/segments/core";
import {
  SegmentError,
  createContactSegment,
  listContactSegments,
  updateContactSegment
} from "@/lib/segments/db";
import { McpToolError, requireMcpBusinessRole, resolveMcpBusinessId, type McpAuthUser } from "@/lib/mcp/auth";
import { defineMcpTool, TOOL_BEHAVIOR } from "@/lib/mcp/tooling";
import type { BusinessAction } from "@/lib/authz/policy";

const businessIdField = z
  .string()
  .uuid()
  .optional()
  .describe(
    "Business these Smart Lists and campaigns belong to. Optional when the account has exactly one business; otherwise call list_businesses first."
  );

const segmentNameField = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SEGMENT_NAME_LENGTH)
  .describe(`Smart List name, 1 to ${MAX_SEGMENT_NAME_LENGTH} characters, for example VIP customers.`);

const segmentFiltersField = segmentFiltersSchema.describe(
  "Saved contact filters, AND-ed together. tagsAny: contact carries any of these tags. type: customer, tester, company, other, owner, or employee. ownerEmployeeId: a roster member id, or none for unowned. lastChannel: channel of the last interaction. lastInteractionWithinDays / lastInteractionOlderThanDays / createdWithinDays: day windows, 1 to 365. neverContacted: true means no interactions at all. An empty object matches every contact."
);

const segmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  filters: segmentFiltersSchema,
  summary: z.string(),
  position: z.number(),
  actionTag: z.string().nullable(),
  actionEnabled: z.boolean(),
  lastAppliedAt: z.string().nullable()
});

const campaignSchema = z.object({
  id: z.string(),
  subject: z.string(),
  audienceTag: z.string(),
  excludeTag: z.string(),
  includeClosed: z.boolean(),
  status: z.enum(["draft", "scheduled", "sending", "sent", "cancelled"]),
  sendAt: z.string().nullable(),
  recipientsTotal: z.number(),
  recipientsSent: z.number(),
  recipientsFailed: z.number(),
  recipientsSkipped: z.number(),
  createdAt: z.string(),
  updatedAt: z.string()
});

/** Most recent campaigns returned by the list tool; total says the rest. */
const CAMPAIGN_LIST_LIMIT = 50;

const WRITE_RATE = { interval: 60 * 1000, maxRequests: 20 };

async function scoped(
  auth: McpAuthUser,
  businessId: string | undefined,
  action: BusinessAction
): Promise<string> {
  const id = await resolveMcpBusinessId(auth, businessId);
  await requireMcpBusinessRole(auth, id, action);
  return id;
}

function checkWriteRate(businessId: string): void {
  const limiter = rateLimit(`mcp-marketing-write:${businessId}`, WRITE_RATE);
  if (!limiter.success) {
    throw new McpToolError("Too many marketing edits in a row, slow down and try again shortly.");
  }
}

function toSegment(segment: ContactSegment) {
  return {
    id: segment.id,
    name: segment.name,
    filters: segment.filters,
    summary: describeSegmentFilters(segment.filters),
    position: segment.position,
    actionTag: segment.actionTag,
    actionEnabled: segment.actionEnabled,
    lastAppliedAt: segment.lastAppliedAt
  };
}

function toCampaign(row: EmailCampaignRow) {
  return {
    id: row.id,
    subject: row.subject,
    audienceTag: row.audience_tag,
    excludeTag: row.exclude_tag,
    includeClosed: row.include_closed,
    status: row.status,
    sendAt: row.send_at,
    recipientsTotal: row.recipients_total,
    recipientsSent: row.recipients_sent,
    recipientsFailed: row.recipients_failed,
    recipientsSkipped: row.recipients_skipped,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/** SegmentError messages are owner-facing already; anything else propagates. */
async function segmentWrite<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (err instanceof SegmentError) throw new McpToolError(err.message);
    throw err;
  }
}

const listSegmentsTool = defineMcpTool({
  name: "list_segments",
  title: "List Smart Lists",
  annotations: TOOL_BEHAVIOR.readLocal,
  description:
    "List this business's Smart Lists: saved contact segments (a name plus contact filters) from the Contacts page, in board order. Each list is a live view over contacts, membership follows the filters, and listing changes nothing. Use this before creating or updating a list so you edit the right one.",
  schema: { business_id: businessIdField },
  outputSchema: z.object({ segments: z.array(segmentSchema) }),
  handler: async (args, auth) => {
    const businessId = await scoped(auth, args.business_id, "view_dashboard");
    const segments = await listContactSegments(businessId);
    return { segments: segments.map(toSegment) };
  }
});

const createSegmentTool = defineMcpTool({
  name: "create_segment",
  title: "Create a Smart List",
  // A saved view only: no contact is tagged, messaged, or changed, and the
  // nightly action that could tag matches is not settable here.
  annotations: TOOL_BEHAVIOR.writeLocal,
  description:
    `Create a Smart List (a saved contact segment) with a name and contact filters, the same lists shown on the Contacts page. It is a live view: contacts join and leave as their facts change, and creating one messages nobody. A business can have at most ${MAX_SEGMENTS_PER_BUSINESS} Smart Lists and names must be unique. The nightly tag action a list can carry is set on the Contacts page, not here. There is no delete tool; remove a list on the Contacts page.`,
  schema: {
    business_id: businessIdField,
    name: segmentNameField,
    filters: segmentFiltersField.optional()
  },
  outputSchema: z.object({ segment: segmentSchema }),
  handler: async (args, auth) => {
    const businessId = await scoped(auth, args.business_id, "manage_settings");
    checkWriteRate(businessId);
    const segment = await segmentWrite(() =>
      createContactSegment(businessId, args.name, args.filters ?? {})
    );
    return { segment: toSegment(segment) };
  }
});

const updateSegmentTool = defineMcpTool({
  name: "update_segment",
  title: "Update a Smart List",
  annotations: TOOL_BEHAVIOR.mutateLocal,
  description:
    "Rename a Smart List (saved contact segment) and/or replace its contact filters. Pass the segment id from list_segments and only the fields that should change; filters replace the saved set as a whole, they do not merge. Membership follows the new filters right away. The nightly tag action stays on the Contacts page and is not changed here.",
  schema: {
    business_id: businessIdField,
    id: z.string().uuid().describe("Smart List id from list_segments."),
    name: segmentNameField.optional(),
    filters: segmentFiltersField.optional()
  },
  outputSchema: z.object({ segment: segmentSchema }),
  handler: async (args, auth) => {
    const businessId = await scoped(auth, args.business_id, "manage_settings");
    if (args.name === undefined && args.filters === undefined) {
      throw new McpToolError("Nothing to update; set name and/or filters.");
    }
    checkWriteRate(businessId);
    const segment = await segmentWrite(() =>
      updateContactSegment(businessId, args.id, {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.filters !== undefined ? { filters: args.filters } : {})
      })
    );
    return { segment: toSegment(segment) };
  }
});

const listEmailCampaignsTool = defineMcpTool({
  name: "list_email_campaigns",
  title: "List email campaigns",
  annotations: TOOL_BEHAVIOR.readLocal,
  description:
    `List this business's email campaigns from Marketing, newest first (at most ${CAMPAIGN_LIST_LIMIT}, with total for the full count): subject, audience tag, status (draft, scheduled, sending, sent, cancelled), send time, and recipient counts. Campaign bodies are not included; read or edit them under Marketing. Listing sends nothing.`,
  schema: { business_id: businessIdField },
  outputSchema: z.object({
    campaigns: z.array(campaignSchema),
    total: z.number()
  }),
  handler: async (args, auth) => {
    const businessId = await scoped(auth, args.business_id, "manage_settings");
    const campaigns = await listEmailCampaigns(businessId);
    return {
      campaigns: campaigns.slice(0, CAMPAIGN_LIST_LIMIT).map(toCampaign),
      total: campaigns.length
    };
  }
});

const createEmailCampaignDraftTool = defineMcpTool({
  name: "create_email_campaign_draft",
  title: "Create an email campaign draft",
  // Draft only: nothing is sent or scheduled by this call, and no input
  // can make it send. The owner sends from Marketing after reviewing.
  annotations: TOOL_BEHAVIOR.writeLocal,
  description:
    "Create an UNSENT email campaign draft under Marketing: subject, markdown body, and an audience (a contact tag, or everyone with an email when audienceTag is omitted). This never sends and never schedules; there is no send time input. The owner reviews the draft under Marketing and sends or schedules it there. Email campaigns are a Standard plan perk; on a plan without it this returns an upgrade message and creates nothing.",
  schema: {
    business_id: businessIdField,
    subject: z.string().trim().min(1).max(300).describe("Email subject line."),
    bodyMd: z
      .string()
      .trim()
      .min(1)
      .max(8000)
      .describe("Email body in markdown, as it should read to the customer."),
    audienceTag: z
      .string()
      .trim()
      .max(40)
      .optional()
      .describe("Only contacts carrying this tag get the email. Omit for everyone with an email address."),
    excludeTag: z
      .string()
      .trim()
      .max(40)
      .optional()
      .describe("Contacts carrying this tag are left out, applied after audienceTag."),
    includeClosed: z
      .boolean()
      .optional()
      .describe("When true, contacts at or past the won stage are included. Default false leaves them out.")
  },
  outputSchema: z.object({
    campaign: campaignSchema,
    note: z.string()
  }),
  handler: async (args, auth) => {
    const businessId = await scoped(auth, args.business_id, "manage_settings");
    checkWriteRate(businessId);
    if (!(await marketingAutomationAllowedForBusiness(businessId))) {
      throw new McpToolError(MARKETING_AUTOMATION_UPGRADE_MESSAGE);
    }
    // No status and no send_at: the row lands as an unsent draft, exactly
    // like a draft saved on the Marketing page. Nothing here can schedule.
    const campaign = await insertEmailCampaign({
      business_id: businessId,
      subject: args.subject,
      body_md: args.bodyMd,
      audience_tag: args.audienceTag ?? "",
      exclude_tag: args.excludeTag ?? "",
      include_closed: args.includeClosed ?? false
    });
    return {
      campaign: toCampaign(campaign),
      note: "Draft saved under Marketing. Nothing was sent or scheduled; the owner reviews it there and sends or schedules it."
    };
  }
});

export const marketingTools = [
  listSegmentsTool,
  createSegmentTool,
  updateSegmentTool,
  listEmailCampaignsTool,
  createEmailCampaignDraftTool
];
