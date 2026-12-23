/**
 * Contact write tools: create/update contacts, including the lead-state
 * surface (tags + owning roster member) that drives the Task Center and
 * pipeline boards.
 *
 * Mirrors the dashboard customers routes: creates fire `contact_created`
 * triggers, tag edits diff against the stored row and fire `tag_changed`
 * (+ goal fast-forward) events, and a new owner assignment fires
 * `owner_assigned`, so automations react identically whether the edit
 * came from the dashboard or from Claude.
 */

import { z } from "zod";
import {
  McpToolError,
  requireMcpBusinessRole,
  resolveMcpBusinessId
} from "@/lib/mcp/auth";
import { defineMcpTool, TOOL_BEHAVIOR } from "@/lib/mcp/tooling";
import { normalizePhoneArg } from "@/lib/mcp/tools/read";
import { CONTACT_TYPES, normalizeContactTags } from "@/lib/customer-memory/types";
import { parseBirthdayInput } from "../../../../supabase/functions/_shared/birthday_input";

const businessIdField = z
  .string()
  .uuid()
  .optional()
  .describe("Business the contact belongs to. Optional when the account has exactly one business.");

export const createContactTool = defineMcpTool({
  name: "create_contact",
  title: "Add a contact",
  // Not writeLocal: the handler fires contact_created, which enqueues
  // matching AiFlows, and those can text or email the person.
  annotations: TOOL_BEHAVIOR.writeExternal,
  outputSchema: z.object({
    created: z.boolean(),
    phone: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    type: z.string().nullable(),
    birthday: z.string().nullable()
  }),
  description:
    "Add a new contact to the business's CRM. Fires the business's contact_created automations, same as adding from the dashboard.",
  schema: {
    business_id: businessIdField,
    phone: z.string().describe("The contact's phone number (any common format)."),
    name: z.string().trim().min(1).max(120).optional(),
    email: z.string().trim().email().max(254).optional(),
    notes: z.string().trim().max(4000).optional().describe("Pinned notes on the profile."),
    type: z.enum(CONTACT_TYPES).optional().describe("Contact classification; defaults to customer."),
    birthday: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe(
        "Birth date YYYY-MM-DD for birthday automations. A placeholder year is allowed when only the month/day are known."
      )
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "operate_messages");
    const phone = normalizePhoneArg(args.phone);
    // Same real-date, non-future bar the CSV import applies; a placeholder
    // year in the past stays allowed, matching update_contact.
    if (args.birthday !== undefined) {
      const parsedBirthday = parseBirthdayInput(args.birthday);
      if (!parsedBirthday.ok) {
        throw new McpToolError(
          parsedBirthday.reason === "future"
            ? `Birthday ${args.birthday} is in the future.`
            : `Birthday ${args.birthday} is not a real calendar date.`
        );
      }
    }

    const { createCustomerMemory, CustomerExistsError } = await import(
      "@/lib/customer-memory/db"
    );
    let row;
    try {
      row = await createCustomerMemory(businessId, {
        customerE164: phone,
        displayName: args.name ?? null,
        email: args.email ?? null,
        pinnedMd: args.notes ?? null,
        ...(args.type ? { type: args.type } : {}),
        ...(args.birthday ? { birthday: args.birthday } : {})
      });
    } catch (err) {
      if (err instanceof CustomerExistsError) {
        throw new McpToolError(`A contact already exists for ${phone}, use update_contact.`);
      }
      throw err;
    }

    // contact_created triggers: best-effort inside fireContactEvent (it never
    // throws); a trigger failure never fails the add. Same as the dashboard.
    const { fireContactEvent } = await import("@/lib/ai-flows/contact-event-hooks");
    await fireContactEvent(businessId, {
      kind: "contact_created",
      contact: {
        e164: row.customer_e164,
        ...(row.display_name ? { name: row.display_name } : {}),
        ...(row.email ? { email: row.email } : {})
      },
      dedupeKey: `ce:created:${row.customer_e164}:${Date.now()}`
    });

    return {
      created: true,
      phone: row.customer_e164,
      name: row.display_name,
      email: row.email,
      type: row.type,
      birthday: row.birthday
    };
  }
});

export const updateContactTool = defineMcpTool({
  name: "update_contact",
  title: "Update a contact",
  // Destructive because `tags` REPLACES the set, and open-world because a
  // tag or owner change fires automations that can message the contact.
  annotations: TOOL_BEHAVIOR.mutateExternal,
  outputSchema: z.object({
    updated: z.boolean(),
    phone: z.string(),
    contact_name: z.string().nullable(),
    changes: z.array(
      z.object({
        field: z.string(),
        from: z.string(),
        to: z.string()
      })
    )
  }),
  description:
    "Update an existing contact: name, email, pinned notes, classification, lead-state tags (pipeline stages are tags), or birthday. Tag changes fire the same automations as dashboard edits. Do not use owner_employee_id to claim a lead: that writes the owner directly and skips the claim (no compare-and-swap, no claimed_by stamp, no offer stop). Leave ownership alone unless this session has no claim_lead tool.",
  schema: {
    business_id: businessIdField,
    phone: z.string().describe("The contact's phone number (any common format)."),
    name: z.string().trim().min(1).max(120).optional(),
    email: z.string().trim().email().max(254).optional(),
    notes: z.string().trim().max(4000).optional().describe("Replaces the pinned notes."),
    type: z.enum(CONTACT_TYPES).optional(),
    tags: z
      .array(z.string().trim().min(1).max(40))
      .max(25)
      .optional()
      .describe("REPLACES the full tag set (fetch current tags with get_contact first)."),
    owner_employee_id: z
      .string()
      .uuid()
      .nullable()
      .optional()
      .describe(
        "Roster member who owns this lead; null releases to unowned. Do not set this to claim a lead. claim_lead is the claim path. This field skips the compare-and-swap, the claimed_by stamp, and the offer stop."
      ),
    birthday: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional()
      .describe("YYYY-MM-DD; null clears.")
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "operate_messages");
    const phone = normalizePhoneArg(args.phone);

    const { getCustomerMemory, updateCustomerOwnerFields } = await import(
      "@/lib/customer-memory/db"
    );
    const existing = await getCustomerMemory(businessId, phone);
    if (!existing) {
      throw new McpToolError(`No contact found for ${phone}, use create_contact.`);
    }

    // An assigned owner must be one of THIS business's roster members,
    // the FK alone is cross-tenant, so without this check a member id from
    // another business could be attached (same guard as the dashboard PATCH).
    let assignedOwnerName = "";
    if (args.owner_employee_id) {
      const { getTeamMember } = await import("@/lib/db/employees");
      const member = await getTeamMember(businessId, args.owner_employee_id);
      if (!member) {
        throw new McpToolError("That employee is not on this business's roster.");
      }
      assignedOwnerName = member.name;
    }

    await updateCustomerOwnerFields(businessId, existing.customer_e164, {
      ...(args.name !== undefined ? { displayName: args.name, nameSource: "manual" } : {}),
      ...(args.email !== undefined ? { email: args.email } : {}),
      ...(args.notes !== undefined ? { pinnedMd: args.notes } : {}),
      ...(args.type !== undefined ? { type: args.type } : {}),
      ...(args.tags !== undefined ? { tags: args.tags } : {}),
      ...(args.owner_employee_id !== undefined
        ? { ownerEmployeeId: args.owner_employee_id }
        : {}),
      ...(args.birthday !== undefined ? { birthday: args.birthday } : {})
    });

    // Tag diff → goal fast-forward + tag_changed triggers, mirroring the
    // dashboard customer PATCH (both hooks are best-effort internally).
    if (args.tags !== undefined) {
      const { fireGoalEvent } = await import("@/lib/ai-flows/goal-hooks");
      const { fireContactEvent } = await import("@/lib/ai-flows/contact-event-hooks");
      const nextTags = normalizeContactTags(args.tags);
      const previousTags = normalizeContactTags(existing.tags ?? []);
      const before = new Set(previousTags.map((t) => t.toLowerCase()));
      const after = new Set(nextTags.map((t) => t.toLowerCase()));
      const eventStamp = Date.now();
      // Runs match goal events by the exact number they were triggered
      // with, which after a profile merge may be an ALIAS, fire for every
      // linked number so a parked run keyed on the old number still jumps.
      const goalNumbers = [existing.customer_e164, ...(existing.alias_e164s ?? [])];
      for (const tag of nextTags) {
        if (before.has(tag.toLowerCase())) continue;
        for (const number of goalNumbers) {
          await fireGoalEvent(businessId, number, { kind: "tag_added", tag });
        }
        await fireContactEvent(businessId, {
          kind: "tag_changed",
          contact: { e164: existing.customer_e164, tags: nextTags },
          tag,
          change: "added",
          dedupeKey: `ce:tag:${existing.customer_e164}:${tag.toLowerCase()}:added:${eventStamp}`
        });
      }
      for (const tag of previousTags) {
        if (after.has(tag.toLowerCase())) continue;
        await fireContactEvent(businessId, {
          kind: "tag_changed",
          contact: { e164: existing.customer_e164, tags: nextTags },
          tag,
          change: "removed",
          dedupeKey: `ce:tag:${existing.customer_e164}:${tag.toLowerCase()}:removed:${eventStamp}`
        });
      }
    }

    // owner_assigned triggers on a real change to a new (non-null) owner.
    // `assignedOwnerName` comes from the roster row validated before the write.
    if (
      args.owner_employee_id !== undefined &&
      args.owner_employee_id !== null &&
      args.owner_employee_id !== existing.owner_employee_id
    ) {
      const { fireContactEvent } = await import("@/lib/ai-flows/contact-event-hooks");
      await fireContactEvent(businessId, {
        kind: "owner_assigned",
        contact: { e164: existing.customer_e164 },
        ...(assignedOwnerName ? { ownerName: assignedOwnerName } : {}),
        dedupeKey: `ce:owner:${existing.customer_e164}:${args.owner_employee_id}:${Date.now()}`
      });
    }

    const changes = await contactFieldChanges(businessId, existing, args, assignedOwnerName);
    return {
      updated: true,
      phone: existing.customer_e164,
      contact_name: existing.display_name,
      changes
    };
  }
});

function show(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? "";
  return trimmed || "none";
}

async function contactFieldChanges(
  businessId: string,
  existing: {
    display_name: string | null;
    email: string | null;
    pinned_md: string | null;
    type: string | null;
    tags: string[] | null;
    owner_employee_id: string | null;
    birthday: string | null;
  },
  args: {
    name?: string;
    email?: string;
    notes?: string;
    type?: string;
    tags?: string[];
    owner_employee_id?: string | null;
    birthday?: string | null;
  },
  assignedOwnerName: string
): Promise<Array<{ field: string; from: string; to: string }>> {
  const changes: Array<{ field: string; from: string; to: string }> = [];
  if (args.name !== undefined && args.name !== (existing.display_name ?? "")) {
    changes.push({ field: "name", from: show(existing.display_name), to: show(args.name) });
  }
  if (args.email !== undefined && args.email !== (existing.email ?? "")) {
    changes.push({ field: "email", from: show(existing.email), to: show(args.email) });
  }
  if (args.notes !== undefined && args.notes !== (existing.pinned_md ?? "")) {
    changes.push({ field: "notes", from: show(existing.pinned_md), to: show(args.notes) });
  }
  if (args.type !== undefined && args.type !== (existing.type ?? "")) {
    changes.push({ field: "type", from: show(existing.type), to: show(args.type) });
  }
  if (args.birthday !== undefined && (args.birthday ?? "") !== (existing.birthday ?? "")) {
    changes.push({
      field: "birthday",
      from: show(existing.birthday),
      to: show(args.birthday)
    });
  }
  if (args.tags !== undefined) {
    const before = (existing.tags ?? []).join(", ");
    const after = args.tags.join(", ");
    if (before !== after) {
      changes.push({ field: "tags", from: show(before), to: show(after) });
    }
  }
  if (args.owner_employee_id !== undefined && args.owner_employee_id !== existing.owner_employee_id) {
    let from = "unassigned";
    if (existing.owner_employee_id) {
      const { getTeamMember } = await import("@/lib/db/employees");
      const previous = await getTeamMember(businessId, existing.owner_employee_id).catch(() => null);
      from = previous?.name?.trim() || "another teammate";
    }
    const to = args.owner_employee_id ? assignedOwnerName.trim() || "another teammate" : "unassigned";
    changes.push({ field: "owner", from, to });
  }
  return changes;
}

export const contactTools = [createContactTool, updateContactTool];
