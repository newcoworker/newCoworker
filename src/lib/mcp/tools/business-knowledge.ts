/**
 * Business knowledge tools: read and section-splice the coworker's
 * identity document (`business_configs.identity_md`), services, pricing,
 * greetings, policies. The one-shot class this makes self-serve is the
 * Scar Fairy repair: a broken greeting or a missing price fixed by editing
 * ONE section, never by rewriting the document.
 *
 * OWNER-ONLY, twice over: the handler requires the caller's role to be
 * literally `owner` (manage_settings is not enough, this document IS the
 * coworker's voice), and the splice core refuses whole-document rewrites
 * structurally. Writes ride the identity editor's exact pipeline
 * (patchBusinessConfig + KG extract + vault sync), so chat edits and
 * dashboard edits can never diverge.
 */

import { z } from "zod";
import { McpToolError, requireMcpBusinessRole, resolveMcpBusinessId } from "@/lib/mcp/auth";
import { defineMcpTool, TOOL_BEHAVIOR } from "@/lib/mcp/tooling";
import {
  formatHoldOffNote,
  redactContestedValues
} from "@/lib/knowledge-contradictions/holdoff";
import { getBusiness } from "@/lib/db/businesses";
import { listOpenConflicts } from "@/lib/knowledge-contradictions/store";
import {
  KNOWLEDGE_SPLICE_MAX_CHARS,
  readBusinessKnowledge,
  updateBusinessKnowledgeCore
} from "@/lib/knowledge-tools/identity-sections";
import { logger } from "@/lib/logger";

const SECTION_SHAPE = z.object({
  index: z.number(),
  heading: z.string().nullable(),
  content: z.string()
});

async function requireOwner(
  auth: Parameters<typeof requireMcpBusinessRole>[0],
  businessId: string
): Promise<void> {
  const role = await requireMcpBusinessRole(auth, businessId, "manage_settings");
  if (role !== "owner") {
    throw new McpToolError("Only the business owner can work with the coworker's knowledge.");
  }
}

export const getBusinessKnowledgeTool = defineMcpTool({
  name: "get_business_knowledge",
  title: "Read the coworker's knowledge",
  annotations: TOOL_BEHAVIOR.readLocal,
  outputSchema: z.object({
    sections: z.array(SECTION_SHAPE),
    total_chars: z.number(),
    hold_off_note: z.string().optional()
  }),
  description:
    "Read the coworker's identity document (services, pricing, greetings, policies) split into its markdown sections, each with a stable index. Call this BEFORE update_business_knowledge so you edit the right section with its real current text. Owner only. While a fact is in dispute, every disputed value in the sections reads [unconfirmed] and the output carries a hold_off_note naming the fact: never quote a [unconfirmed] value, say you will confirm it with the owner. A section showing [unconfirmed] is redacted, not the real text: never write it back through update_business_knowledge, which refuses content containing [unconfirmed]. Confirm the value with the owner first, then write the confirmed value.",
  schema: {
    business_id: z
      .string()
      .uuid()
      .optional()
      .describe("Business to read. Optional when the account has exactly one business.")
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireOwner(auth, businessId);
    const read = await readBusinessKnowledge(businessId);
    // The hold-off, same shape as buildBusinessContextBlock: while a
    // conflict is open, every disputed value reads [unconfirmed] and the
    // note rides along, so the model never sees the number it must not
    // quote. The note itself never prints a contested value. Best-effort
    // like the context block: a conflicts read that fails must not take
    // down the knowledge read, it degrades to the unredacted sections.
    // With no open conflict the output is byte-identical to before.
    let conflicts: Awaited<ReturnType<typeof listOpenConflicts>> = [];
    try {
      conflicts = await listOpenConflicts(businessId);
    } catch (err) {
      logger.warn("mcp get_business_knowledge: open conflicts read failed", {
        businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      return read;
    }
    const business = await getBusiness(businessId).catch(() => null);
    const holdOffContext = {
      businessPhone: business?.phone ?? null,
      businessAddress: business?.address ?? null
    };
    const holdOffNote = formatHoldOffNote(conflicts, holdOffContext);
    if (!holdOffNote) return read;
    let totalChars = read.total_chars;
    const sections = read.sections.map((section) => {
      const content = redactContestedValues(section.content, conflicts, holdOffContext);
      totalChars += content.length - section.content.length;
      return { ...section, content };
    });
    return { sections, total_chars: totalChars, hold_off_note: holdOffNote };
  }
});

export const updateBusinessKnowledgeTool = defineMcpTool({
  name: "update_business_knowledge",
  title: "Edit one knowledge section",
  annotations: TOOL_BEHAVIOR.mutateLocal,
  outputSchema: z.object({
    updated: z.boolean(),
    sections: z.array(SECTION_SHAPE).optional(),
    total_chars: z.number().optional(),
    needs_confirmation: z.boolean().optional(),
    removed_lines: z.array(z.string()).optional(),
    message: z.string().optional()
  }),
  description:
    `Replace ONE section of the coworker's identity document, or append one new heading-led section. Whole-document rewrites are refused by design: call get_business_knowledge first, then target the section by heading or index. mode "replace" keeps the section's heading line and swaps its body; mode "append_section" adds new content that must start with its own markdown heading. Content is capped at ${KNOWLEDGE_SPLICE_MAX_CHARS} characters per edit. Content containing [unconfirmed] is refused: that marker means the value is unsettled, confirm it with the owner first. The live coworker picks the change up right away. Owner only. A replace that would REMOVE lines takes two calls: the first call (without confirm_removal) writes nothing and returns the exact removed lines with needs_confirmation true, show those lines to the owner and ask for an explicit yes, then call again with the same edit plus confirm_removal true. Only a clear yes applies it; a no, or anything ambiguous, means do not call again and nothing was changed. A pure add (append_section, or a replace that removes no line) applies on the first call and needs no confirmation.`,
  schema: {
    business_id: z
      .string()
      .uuid()
      .optional()
      .describe("Business to update. Optional when the account has exactly one business."),
    mode: z
      .enum(["replace", "append_section"])
      .describe('"replace" swaps one section\'s body; "append_section" adds a new section at the end.'),
    section_heading: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe('For replace: the section\'s heading text, e.g. "Pricing".'),
    section_index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("For replace: the section's index from get_business_knowledge (wins over heading)."),
    content: z
      .string()
      .min(1)
      .max(KNOWLEDGE_SPLICE_MAX_CHARS)
      .describe("The new section text (for append_section, start with a markdown heading line)."),
    confirm_removal: z
      .boolean()
      .optional()
      .describe("Only on the second call, after the owner said yes: confirms a replace that removes lines. Never invent a yes.")
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireOwner(auth, businessId);
    const result = await updateBusinessKnowledgeCore(businessId, {
      mode: args.mode,
      ...(args.section_index !== undefined ? { sectionIndex: args.section_index } : {}),
      ...(args.section_heading !== undefined ? { sectionHeading: args.section_heading } : {}),
      content: args.content,
      ...(args.confirm_removal !== undefined ? { confirmRemoval: args.confirm_removal } : {})
    });
    if (!result.ok && "needsConfirmation" in result && result.needsConfirmation) {
      return {
        updated: false,
        needs_confirmation: true,
        removed_lines: result.removedLines,
        message: result.message
      };
    }
    if (!result.ok) throw new McpToolError(result.message);
    return { updated: true, sections: result.sections, total_chars: result.total_chars };
  }
});

export const businessKnowledgeTools = [getBusinessKnowledgeTool, updateBusinessKnowledgeTool];
