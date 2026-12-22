/**
 * Dashboard-chat INLINE turn engine, platform Gemini with creation tools.
 *
 * Runs one owner-chat turn directly on central Gemini (function calling via
 * geminiChatStep) instead of enqueueing to the VPS chat-worker. This is the
 * PRIMARY path (see routing.ts); it exists because it can do what the
 * worker path cannot:
 *
 *   - read ATTACHMENTS (PDF via native inlineData, text formats inline),
 *   - CREATE things: `create_aiflow` runs the shared compile pipeline
 *     (validated, never trusted blindly) and `create_agent` drafts a
 *     reusable agent, both are returned as DRAFTS the UI hands off to the
 *     builder/editor for review; nothing is persisted here.
 *
 * It also exposes `business_knowledge_lookup` (the same core the Rowboat
 * dashboard agent calls through /api/rowboat/tool-call, staff audience) so
 * the PRIMARY path keeps knowledge-base grounding, without it, owner
 * questions like "what's our renewal process?" would only be answerable on
 * the worker FALLBACK path. Declared only when the owner's Settings →
 * Coworker tools toggle allows it (same gate the Rowboat route checks).
 *
 * ACTION-TOOL PARITY (see action-tools.ts): `send_sms` and the calendar
 * lifecycle tools (find/book/reschedule/cancel) are declared per the same
 * Settings gates the Rowboat dispatch enforces, so the primary path can
 * text and manage appointments exactly like the worker path always could.
 *
 * The caller (chat route) owns prompt assembly (same system blocks as the
 * worker path), persistence, email-block fulfilment, and memory capture.
 * Every model step is metered into the shared AI budget (surface
 * `dashboard_chat`); compile calls meter separately under `aiflow_compile`.
 */

import {
  buildFunctionResponseContent,
  geminiChatStep,
  type GeminiChatContent,
  type GeminiChatStepParams,
  type GeminiChatStepResult,
  type GeminiFunctionDeclaration
} from "@/lib/gemini-chat";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import {
  compileAiFlowFromDescription,
  type CompileFlowDeps,
  type CompileFlowResult
} from "@/lib/ai-flows/compile-service";
import type { AiFlowDefinition } from "@/lib/ai-flows/schema";
import {
  AGENT_INSTRUCTIONS_MAX_CHARS,
  AGENT_NAME_MAX_CHARS,
  AGENT_OUTPUT_FORMATS,
  type AgentOutputFormat
} from "@/lib/agents/core";
import { lookupBusinessKnowledge } from "@/lib/knowledge-tools/handlers";
import type { EditSurfaceKind } from "@/lib/ai-flows/edit-flow-tool";
import {
  actionToolDeclarations,
  executeActionTool,
  isActionToolName,
  type ActionToolGates,
  type ActionToolName
} from "@/lib/dashboard-chat/action-tools";
import {
  ASK_CLASSIFIER_TIMEOUT_MS,
  classifyOwnerAsk,
  investigationDirective,
  maxOutputTokensForAsk,
  thinkingLevelForAsk,
  toolStepsForAsk,
  UNKNOWN_ASK
} from "@/lib/dashboard-chat/ask-classifier";
import { guardOutgoingTimeConfirmation } from "@/lib/calendar-tools/availability-guard";
import { describeAiFlowDraft } from "@/lib/dashboard-chat/draft-summary";
import { ownerMessageAsksToBookOrConfirmSlot } from "@/lib/dashboard-chat/booking-ask";
import { looksLikeApprovalCommand } from "../../../supabase/functions/_shared/ai_flows/owner_approval_reply";
import { answerOwnerApprovalReply } from "@/lib/owner-approvals/apply-reply";
import {
  groundUncommittedClaims,
  phoneCandidates,
  recipientPhoneFromToolCall,
  replyMightNameATestNumber,
  toolTurnFact,
  type ToolTurnFact
} from "@/lib/dashboard-chat/claim-grounding";
import { resolveKnownClaimPhones } from "@/lib/dashboard-chat/known-claim-phones";
import { recordSystemLog } from "@/lib/db/system-logs";
import { logger } from "@/lib/logger";
import { VTT_MIME_TYPE, vttToPlainText } from "@/lib/transcripts/vtt";
import {
  leadNameFromContext,
  parseOwnerClaimCommand
} from "../../../supabase/functions/_shared/owner_claim_command";
import {
  claimTeammateIsOnRoster,
  listActiveClaimRoster,
  runClaimLead,
  type ClaimActor
} from "@/lib/leads/claim-tool";
import {
  assignmentSentencesWithCoverage,
  type ToolTraceEntry
} from "@/lib/leads/claim-copy";
import {
  NO_EM_DASH_PROMPT_LINE,
  US_SPELLING_PROMPT_LINE
} from "../../../supabase/functions/_shared/sms_prompt_lines";

/** Attachment formats the inline turn understands. */
export const CHAT_ATTACHMENT_TEXT_MIME_TYPES = [
  "text/plain",
  "text/markdown",
  "text/csv",
  // Meeting transcripts (Zoom/Meet/Teams), converted from cue soup to
  // "Speaker: sentence" lines below, NEVER sent as a PDF inline part.
  VTT_MIME_TYPE
] as const;
export const CHAT_ATTACHMENT_PDF_MIME_TYPE = "application/pdf";
/** Inline text from an attachment is clipped to keep the prompt bounded. */
export const CHAT_ATTACHMENT_MAX_TEXT_CHARS = 40_000;

export type InlineTurnAttachment = {
  filename: string;
  mimeType: string;
  data: Buffer;
};

export type InlineChatDraft =
  | {
      kind: "aiflow";
      definition: AiFlowDefinition;
      warnings: string[];
    }
  | {
      kind: "agent";
      name: string;
      instructions: string;
      outputFormat: AgentOutputFormat;
    };

export type InlineTurnResult =
  | { ok: true; content: string; drafts: InlineChatDraft[] }
  | { ok: false; error: "model_failed" | "empty"; detail?: string };

/**
 * A caller-composed extra tool set (the MCP bridge). The engine stays
 * ignorant of what the tools are: the caller supplies declarations that
 * are appended to the turn's tool list, a never-throwing executor for
 * calls to those names, the subset of names whose ok:true result COMMITS
 * a side effect (pinning the turn against the worker-fallback rerun,
 * exactly like SIDE_EFFECT_TOOLS), and the owner-facing fact line a
 * degraded wrap-up must carry for each committed effect.
 */
export type InlineExtraTools = {
  declarations: GeminiFunctionDeclaration[];
  execute: (call: { name: string; args: Record<string, unknown> }) => Promise<unknown>;
  sideEffectNames: ReadonlySet<string>;
  noteFor: (name: string, result: unknown) => string;
  /**
   * Whether an ok:true extra-tool result actually COMMITTED something.
   * When supplied it replaces the plain ok:true pin check: a staged
   * result (a knowledge replace waiting on the owner's yes, which wrote
   * nothing) must not pin the turn, or a later wrap-up failure would
   * suppress the worker fallback and let the degraded reply imply a
   * write that never happened. Omitted means the old ok:true rule.
   */
  committedEffect?: (name: string, result: unknown) => boolean;
};

const CREATION_TOOLS: GeminiFunctionDeclaration[] = [
  {
    name: "create_aiflow",
    description:
      "Draft a new AiFlow automation from a plain-English description. Use ONLY when the owner asks to create/build an automation, workflow, or AiFlow. Write a complete, specific description including: what starts it (an inbound text, an email, a webhook lead, a schedule, a contact birthday, a tag being added or removed, a contact being created, or a calendar event being created, starting, ending, or canceled), every step in order (including any goal step that should jump the run ahead when its event happens), and any exact message wording the owner gave. A birthday trigger needs the birthday saved on the contact. The platform compiles and validates it into a draft the owner reviews in the AiFlows builder, it is NOT activated automatically.",
    parameters: {
      type: "object",
      properties: {
        description: {
          type: "string",
          description: "Complete plain-English automation spec (trigger + ordered steps + exact wording)."
        }
      },
      required: ["description"]
    }
  },
  {
    name: "create_agent",
    description:
      "Draft a new reusable Agent: a saved instruction set the owner runs repeatedly against attachments (PDF/text/markdown/CSV) to get the same kind of output every time, e.g. 'turn an intake form into a clean client summary'. Use ONLY when the owner asks to create a reusable document task/agent. The draft opens pre-filled in the Agents editor for the owner to review and save, it is NOT saved automatically.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short agent name, e.g. 'Intake form summarizer'." },
        instructions: {
          type: "string",
          description: "The reusable instructions applied to each attachment."
        },
        output_format: {
          type: "string",
          enum: ["markdown", "same_as_input", "pdf", "docx"],
          description:
            "markdown (default, works for everything), same_as_input (CSV in → CSV out), pdf (typeset PDF file), or docx (typeset Word file)."
        }
      },
      required: ["name", "instructions"]
    }
  }
];

/**
 * Exported for the live-AI e2e replay, which must declare the exact
 * production create_aiflow/create_agent descriptions, not paraphrases.
 */
export const CREATION_TOOL_DECLARATIONS: GeminiFunctionDeclaration[] = CREATION_TOOLS;

/**
 * Knowledge-base grounding for the inline path. Same core + staff audience
 * as the Rowboat dashboard agent's `dashboard_business_knowledge_lookup`;
 * only declared when the owner's Settings toggle allows it.
 */
const KNOWLEDGE_TOOL: GeminiFunctionDeclaration = {
  name: "business_knowledge_lookup",
  description:
    "Answer a question about THIS business from its approved knowledge base: uploaded business documents, the crawled website summary, and the business's identity/memory. Use whenever the owner asks an operational or business-specific question (processes, policies, required documents, services, hours, what the website says). Returns a grounded answer, or an honest not-found, never invent an answer instead of calling this.",
  parameters: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description: "The owner's question, self-contained (include the subject, not just 'it')."
      }
    },
    required: ["question"]
  }
};

/** Bound on model↔tool round-trips per turn. */
const MAX_TOOL_STEPS = 4;

// gemini-3.8-flash (on models.list by 2026-09-03): successor to 3.7-flash
// on agentic/tool-loop work at the same post-intro list price ($1.50/$7.50).
const DEFAULT_INLINE_MODEL = "gemini-3.8-flash";
/**
 * Same 404 safety net as knowledge-tools/handlers.ts: a configured (or
 * newly defaulted) model id that Google has retired/renamed must degrade to
 * a known-live id instead of killing the whole inline path, a dead inline
 * path silently demotes text turns to the worker and hard-fails attachment
 * turns (exactly what shipped when the default was `gemini-3.1-flash`, an
 * id that does not exist on the Gemini API). The fallback deliberately sits
 * on a GA id from a DIFFERENT family than the primary (a "-preview" id can
 * itself be retired).
 */
const INLINE_FALLBACK_MODEL = "gemini-3.5-flash-lite";

function resolveModel(): string {
  const configured = (process.env.DASHBOARD_CHAT_MODEL ?? "").trim();
  return configured.length > 0 ? configured : DEFAULT_INLINE_MODEL;
}

/**
 * Render the attachment into the user turn: text formats are decoded and
 * inlined (clipped); PDFs ride along as an inlineData part.
 */
export function buildAttachmentParts(attachment: InlineTurnAttachment): {
  textBlock: string;
  inlinePart: Record<string, unknown> | null;
} {
  const mime = attachment.mimeType.trim().toLowerCase();
  if ((CHAT_ATTACHMENT_TEXT_MIME_TYPES as readonly string[]).includes(mime)) {
    const decoded = attachment.data.toString("utf8").replace(/\u0000/g, "");
    const asText = mime === VTT_MIME_TYPE ? vttToPlainText(decoded) : decoded;
    const text = asText.trim().slice(0, CHAT_ATTACHMENT_MAX_TEXT_CHARS);
    return {
      textBlock: `Attached file "${attachment.filename}" (may be truncated):\n---\n${text}\n---`,
      inlinePart: null
    };
  }
  return {
    textBlock: `The file "${attachment.filename}" is attached.`,
    inlinePart: {
      inlineData: { mimeType: CHAT_ATTACHMENT_PDF_MIME_TYPE, data: attachment.data.toString("base64") }
    }
  };
}

type ChatStepCall = (params: GeminiChatStepParams) => Promise<GeminiChatStepResult>;

export type InlineTurnDeps = {
  /** Injectable model step (tests). */
  chatStep?: ChatStepCall;
  /** Injectable compile pipeline (tests). */
  compileFlow?: (
    args: { businessId: string; description: string },
    deps?: CompileFlowDeps
  ) => Promise<CompileFlowResult>;
  /** Injectable knowledge lookup (tests). */
  lookupKnowledge?: typeof lookupBusinessKnowledge;
  /** Injectable action-tool executor (tests). */
  runActionTool?: typeof executeActionTool;
  /** Injectable owner-ask classifier (tests). */
  classifyAsk?: typeof classifyOwnerAsk;
  /**
   * Injectable stored-phone lookup for the test-number correction.
   * Production uses contacts, employees, and calendar guests.
   */
  resolveKnownPhones?: typeof resolveKnownClaimPhones;
  /** Injectable claim core for the deterministic "NAME is claiming" parse. */
  claimLead?: typeof runClaimLead;
  /**
   * Active roster for the claim pre-parse. A named teammate short-circuits
   * only when this list matches. Omitted uses the live roster.
   */
  listClaimRoster?: typeof listActiveClaimRoster;
  /** Dashboard approval replies. Omitted uses the live writer. */
  answerOwnerApproval?: (reply: string) => Promise<string | null>;
};

/**
 * Action tools whose execution commits an IRREVERSIBLE side effect (a text
 * leaves, a calendar mutates, a link is minted). find_slots is a pure read.
 * Once one of these has RUN, a later model-step failure must never bounce
 * the turn to the worker fallback, the worker would re-answer the same
 * owner message and could re-send/re-book (Bugbot High on PR #668).
 */
const SIDE_EFFECT_TOOLS: ReadonlySet<string> = new Set([
  "send_sms",
  "send_whatsapp",
  "calendar_book_appointment",
  "calendar_reschedule_appointment",
  "calendar_cancel_appointment",
  // A run_aiflow enqueue is committed the moment it lands in the queue,
  // a fallback rerun would enqueue the same automation twice.
  "run_aiflow",
  // An edit_aiflow update is persisted to the live flow the moment the core
  // reports applied:true. NOTE the extra condition in committedSideEffect
  // below: edit_aiflow also returns ok:true when it merely STAGED a change
  // for the owner to confirm, and that wrote nothing.
  "edit_aiflow",
  // An undo restores a definition over the live one just as irreversibly as
  // an edit writes one. Unpinned, a wrap-up failure would let the worker
  // fallback re-run the message and undo a SECOND time (stepping back past
  // the change the owner actually meant to keep), or answer as though
  // nothing had happened when it already had.
  "undo_aiflow_edit",
  // A generated image is stored, metered against the AI budget, and burns
  // one of the 3 per-conversation slots the moment the core returns ok,
  // a worker-fallback rerun would bill and consume a slot all over again.
  "generate_image",
  // Notification toggles persist the moment the core returns ok. The worker
  // fallback deliberately does NOT declare this tool (no caller role on that
  // path), so a post-write model failure falling back would produce a reply
  // claiming the change is impossible, contradicting a write that already
  // happened (Bugbot Medium on PR #805).
  "update_notification_preferences",
  // The spam flag's opt-out write is IRREVERSIBLE the moment the core
  // returns ok (only the contact texting START lifts it). The worker
  // fallback never declares this tool, so a post-write model failure
  // falling back would deny an action that already happened (Bugbot
  // Medium on PR #884).
  "flag_contact_spam",
  // The reply-mode write + run cancels persist the moment the core returns
  // ok; same fallback-denial hazard as the spam flag.
  "set_contact_reply_mode",
  // Every custom-table WRITE is committed the moment the core returns ok.
  // Unpinned, a post-write model failure would bounce the turn to the worker
  // fallback, which re-answers the SAME owner message and would add the row
  // twice, or delete a second one, or undo one change too many. That is the
  // exact shape of the double-send Bugbot caught on PR #668.
  //
  // Reads are deliberately absent: re-running a list or a search costs
  // nothing and changes nothing.
  "custom_table_add_row",
  "custom_table_update_row",
  "custom_table_delete_row",
  "custom_table_undo",
  "custom_table_create",
  "custom_table_update_schema",
  "custom_table_delete",
  "custom_table_restore",
  // The roster write persists the moment the core returns ok, and the worker
  // fallback never declares this tool, so falling back would tell the owner
  // their teammate was not added after the row already exists.
  "manage_employee",
  // Assigning a lead writes ownership, stamps the run, and stops offers.
  // A wrap-up failure must not fall through to a path that assigns again.
  "claim_lead",
  // A conflict confirmation rewrites every conflicting location through
  // resolveConflict the moment the core returns ok. Unpinned, a wrap-up
  // failure would bounce the turn to the worker fallback, which has no
  // twin of this tool and would answer as though nothing had happened
  // after the knowledge was already rewritten.
  "resolve_knowledge_conflict"
]);

/** Committed side effects + the user-facing facts a degraded wrap-up must carry. */
type SideEffectLog = { happened: boolean; notes: string[] };

/**
 * Whether an ok:true result actually COMMITTED something.
 *
 * `edit_aiflow` is the one tool whose success does not imply a write: the
 * first call of the confirm handshake stages a change and returns ok:true
 * having touched nothing. Pinning on that would let a degraded wrap-up tell
 * the owner their automation was updated when it was only described, and
 * would suppress the worker fallback that should have answered instead.
 */
function committedSideEffect(name: ActionToolName, result: unknown): boolean {
  if (!SIDE_EFFECT_TOOLS.has(name)) return false;
  if (typeof result !== "object" || result === null) return false;
  if ((result as { ok?: unknown }).ok !== true) return false;
  if (name === "edit_aiflow") return (result as { applied?: unknown }).applied === true;
  return true;
}

/**
 * How many automations one turn may actually CHANGE. One.
 *
 * A turn can make several tool calls, so a single message could otherwise
 * rewrite three automations before anyone read a word of it. A written-out
 * multi-part spec ("change these six things across the flows") is a project,
 * not a message: the first change goes through the normal confirm handshake
 * and the rest are refused with a pointer, which is also what keeps the
 * owner's confirmation meaningful (they approved ONE described diff).
 *
 * Staging is deliberately not capped: staging writes nothing, and letting
 * the model describe what it would do to a second automation is useful.
 */
const FLOW_CHANGES_PER_TURN = 1;

/**
 * Whether a call would COMMIT a definition change, as opposed to staging or
 * reading one. `edit_aiflow` only applies when it carries the token from a
 * previous staging call; an undo always applies.
 */
function isFlowChangeCall(call: { name: string; args: Record<string, unknown> }): boolean {
  if (call.name === "undo_aiflow_edit") return true;
  return call.name === "edit_aiflow" && typeof call.args.confirmationToken === "string";
}

/** Per-turn tally of automations actually changed. */
type FlowChangeBudget = { spent: number };

/**
 * The owner-facing fact line for one confirmed side effect, used when the
 * wrap-up model step fails or goes silent. Without it the degraded reply
 * would swallow load-bearing values, most critically a Calendly
 * reschedule/booking LINK the owner still has to send onward.
 */
function sideEffectNote(name: ActionToolName, result: unknown): string {
  const r = result as {
    toE164?: unknown;
    sentBody?: unknown;
    data?: { bookingLink?: unknown; rescheduleLink?: unknown; markdown?: unknown };
  };
  if (name === "send_sms") {
    const to = typeof r.toE164 === "string" ? r.toE164 : "the recipient";
    const body = typeof r.sentBody === "string" ? `, "${r.sentBody}"` : "";
    return `Text sent to ${to}${body}.`;
  }
  if (name === "send_whatsapp") {
    const to = typeof r.toE164 === "string" ? r.toE164 : "the recipient";
    const body = typeof r.sentBody === "string" ? `, "${r.sentBody}"` : "";
    return `WhatsApp message sent to ${to}${body}.`;
  }
  if (name === "calendar_book_appointment") {
    return typeof r.data?.bookingLink === "string"
      ? `Single-use booking link created (the appointment is NOT booked until the attendee completes it): ${r.data.bookingLink}`
      : "The appointment was booked.";
  }
  if (name === "calendar_reschedule_appointment") {
    return typeof r.data?.rescheduleLink === "string"
      ? `Reschedule link created (the appointment is NOT moved until the attendee picks the new time): ${r.data.rescheduleLink}`
      : "The appointment was rescheduled.";
  }
  if (name === "run_aiflow") {
    const flowName = (r as { flowName?: unknown }).flowName;
    return `Automation run started${typeof flowName === "string" ? ` ("${flowName}")` : ""}, it can be watched at /dashboard/aiflows.`;
  }
  if (name === "edit_aiflow") {
    const flowName = (r as { flowName?: unknown }).flowName;
    return `Automation${typeof flowName === "string" ? ` "${flowName}"` : ""} was updated as requested, it can be reviewed at /dashboard/aiflows.`;
  }
  if (name === "undo_aiflow_edit") {
    const flowName = (r as { flowName?: unknown }).flowName;
    return `Automation${typeof flowName === "string" ? ` "${flowName}"` : ""} was put back to the version before the last change, it can be reviewed at /dashboard/aiflows.`;
  }
  if (name === "generate_image") {
    // The markdown IS the deliverable: without it a degraded wrap-up
    // would charge the owner for an image nobody can see.
    return typeof r.data?.markdown === "string"
      ? `The image was generated:\n\n${r.data.markdown}`
      : "The image was generated, it's saved with this conversation.";
  }
  if (name === "update_notification_preferences") {
    const updated = (r as { updated?: unknown }).updated;
    const changes =
      updated && typeof updated === "object"
        ? Object.entries(updated as Record<string, boolean>)
            .map(([key, value]) => `${key} ${value ? "ON" : "OFF"}`)
            .join(", ")
        : "";
    return `Notification settings were changed${changes ? `: ${changes}` : ""}.`;
  }
  if (name === "set_contact_reply_mode") {
    const phone = (r as { phoneE164?: unknown }).phoneE164;
    const target = typeof phone === "string" ? phone : "the contact";
    const mode = (r as { mode?: unknown }).mode;
    if (mode === "auto") {
      return `Texting resumed for ${target}: the coworker will reply to them automatically again.`;
    }
    // Mirror the core's honesty: an unconfirmed run sweep must not read as
    // "automations were stopped" (Bugbot Medium on PR #898).
    const sweepComplete = (r as { runsSweepComplete?: unknown }).runsSweepComplete !== false;
    return sweepComplete
      ? `Texting stopped for ${target}: the coworker will no longer auto-reply to them and their pending automations were stopped (manual texts still work; reversible).`
      : `Texting stopped for ${target}: the coworker will no longer auto-reply to them, but some of their pending automations could not be confirmed as stopped and may still send (manual texts still work; reversible).`;
  }
  if (name === "flag_contact_spam") {
    // The core's note carries the full honest outcome (blocked numbers,
    // stopped runs, tag state), keep it, minus the model instruction.
    const phone = (r as { phoneE164?: unknown }).phoneE164;
    const target = typeof phone === "string" ? phone : "the number";
    const note = (r as { note?: unknown }).note;
    const outcome =
      typeof note === "string"
        ? note.replace(/^Tell the owner: /, "")
        : "the number is blocked from all texting and their pending follow-ups were stopped.";
    return `Spam flag applied to ${target}: ${outcome}`;
  }
  if (name === "manage_employee") {
    const employee = (r as { employee?: { name?: unknown; phoneE164?: unknown } }).employee;
    const who =
      typeof employee?.name === "string" && employee.name ? employee.name : "the teammate";
    const phone = typeof employee?.phoneE164 === "string" ? ` (${employee.phoneE164})` : "";
    const action = (r as { action?: unknown }).action;
    if (action === "add") return `${who}${phone} was added to the employee roster.`;
    if (action === "deactivate") {
      return `${who}${phone} was deactivated: they receive no lead offers until reactivated.`;
    }
    if (action === "reactivate") return `${who}${phone} was reactivated on the roster.`;
    // The core's note already states the resulting availability in plain
    // English; keep it minus the model instruction.
    const note = (r as { note?: unknown }).note;
    const outcome =
      typeof note === "string"
        ? note.replace(/^Tell the owner exactly what changed for [^.]*\. /, "")
        : "";
    return `${who}${phone} was updated on the employee roster. ${outcome}`.trim();
  }
  // Custom tables. Without these the fallthrough below would tell the owner
  // "The appointment was canceled." after a table write, which is worse than
  // saying nothing: it is a confident, wrong account of what just happened.
  if (name === "claim_lead") {
    const message = (r as { message?: unknown }).message;
    return typeof message === "string" && message.trim()
      ? message.trim()
      : "The lead was assigned.";
  }
  if (name === "resolve_knowledge_conflict") {
    // The core's message already states what changed (or was undone) in
    // plain English; the degraded wrap-up repeats it verbatim.
    const message = (r as { message?: unknown }).message;
    return typeof message === "string" && message.trim()
      ? message.trim()
      : "The conflict was resolved.";
  }
  if (name.startsWith("custom_table_")) {
    const table = typeof (r as { table?: unknown }).table === "string"
      ? ` in "${(r as { table: string }).table}"`
      : "";
    if (name === "custom_table_add_row") {
      const summary = (r as { summary?: unknown }).summary;
      return `A row was added${table}${typeof summary === "string" && summary ? `: ${summary}` : ""}.`;
    }
    if (name === "custom_table_update_row") {
      const summary = (r as { summary?: unknown }).summary;
      return `A row was changed${table}${typeof summary === "string" && summary ? `, it now reads: ${summary}` : ""}.`;
    }
    if (name === "custom_table_delete_row") {
      const deleted = (r as { deleted?: unknown }).deleted;
      return `A row was deleted${table}${typeof deleted === "string" && deleted ? ` (it read: ${deleted})` : ""}. It can be put back from Recent changes.`;
    }
    if (name === "custom_table_undo") return "A change to one of your tables was put back.";
    if (name === "custom_table_create") {
      const created = (r as { table?: unknown }).table;
      return `A new table${typeof created === "string" ? ` "${created}"` : ""} was created, it is at /dashboard/tables.`;
    }
    if (name === "custom_table_update_schema") {
      const note = (r as { note?: unknown }).note;
      return typeof note === "string" ? note : `A column was changed${table}.`;
    }
    if (name === "custom_table_delete") {
      const deletedTable = (r as { table?: unknown }).table;
      return `The table${typeof deletedTable === "string" ? ` "${deletedTable}"` : ""} was deleted. It can be brought back for 30 days from /dashboard/tables.`;
    }
    const restored = (r as { table?: unknown }).table;
    return `The table${typeof restored === "string" ? ` "${restored}"` : ""} was brought back, with everything that was in it.`;
  }
  return "The appointment was canceled.";
}

/** Execute one requested tool call; returns the functionResponse payload. */
async function executeToolCall(
  businessId: string,
  call: { name: string; args: Record<string, unknown> },
  drafts: InlineChatDraft[],
  compileFlow: NonNullable<InlineTurnDeps["compileFlow"]>,
  lookupKnowledge: NonNullable<InlineTurnDeps["lookupKnowledge"]>,
  runActionTool: NonNullable<InlineTurnDeps["runActionTool"]>,
  declaredActionTools: ReadonlySet<string>,
  sideEffects: SideEffectLog,
  extraTools: InlineExtraTools | null,
  declaredExtraNames: ReadonlySet<string>,
  flowChanges: FlowChangeBudget,
  toolTrace: ToolTraceEntry[]
): Promise<unknown> {
  // Action tools (send_sms + calendar lifecycle): only dispatch names that
  // were actually DECLARED this turn, a Settings-disabled tool the model
  // hallucinates a call to must fail closed, not execute anyway.
  if (isActionToolName(call.name)) {
    if (!declaredActionTools.has(call.name)) {
      return { ok: false, message: `unknown tool: ${call.name}` };
    }
    if (isFlowChangeCall(call) && flowChanges.spent >= FLOW_CHANGES_PER_TURN) {
      return {
        ok: false,
        message:
          "One automation per message. Another automation was already changed in this turn, so this one was NOT changed. Tell the owner what you did change, and ask them to send the next change as a separate message so they can see each one before it happens."
      };
    }
    const result = await runActionTool(businessId, { name: call.name, args: call.args });
    if (
      isFlowChangeCall(call) &&
      typeof result === "object" &&
      result !== null &&
      (result as { ok?: unknown }).ok === true
    ) {
      flowChanges.spent += 1;
    }
    // Marked only on a CONFIRMED effect: a cleanly-refused send (opt-out,
    // validation, quota), a failed booking, or an edit that was merely
    // STAGED for confirmation committed nothing, so pinning the turn would
    // both suppress a legitimate worker fallback and let the degraded copy
    // imply an action that never happened.
    if (committedSideEffect(call.name, result)) {
      sideEffects.happened = true;
      sideEffects.notes.push(sideEffectNote(call.name, result));
      toolTrace.push({ name: call.name, args: call.args, result });
    }
    return result;
  }
  if (call.name === "business_knowledge_lookup") {
    const question = typeof call.args.question === "string" ? call.args.question.trim() : "";
    if (!question) {
      return { ok: false, message: "question is required" };
    }
    try {
      // Owner dashboard reads as staff, sees internal docs, same audience
      // the Rowboat tool-call route resolves for dashboard_* tool names.
      const result = await lookupKnowledge(businessId, question.slice(0, 2000), {
        audience: "staff"
      });
      if (!result.ok || !result.data) {
        return {
          ok: false,
          message:
            "The knowledge base couldn't answer right now. Tell the owner you couldn't check the knowledge base, do NOT invent an answer."
        };
      }
      return { ok: true, answer: result.data.answer };
    } catch (err) {
      logger.warn("dashboard-chat business_knowledge_lookup tool failed", {
        businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      return {
        ok: false,
        message:
          "The knowledge base couldn't answer right now. Tell the owner you couldn't check the knowledge base, do NOT invent an answer."
      };
    }
  }
  if (call.name === "create_aiflow") {
    const description = typeof call.args.description === "string" ? call.args.description.trim() : "";
    if (!description) {
      return { ok: false, message: "description is required" };
    }
    try {
      const result = await compileFlow({ businessId, description: description.slice(0, 4000) });
      if (!result.ok) {
        return { ok: false, message: result.message };
      }
      drafts.push({ kind: "aiflow", definition: result.definition, warnings: result.warnings });
      return {
        ok: true,
        stepCount: result.definition.steps.length,
        triggerChannel: result.definition.trigger.channel,
        warnings: result.warnings,
        note: "Draft created and validated. The owner will see an 'Open in AiFlows builder' card under your reply, tell them to review and save it there. Do NOT repeat the JSON definition in your reply. IMPORTANT: saving in the builder stores the automation switched OFF, so tell the owner plainly that after saving they must also turn it ON before it runs, and that any older automation covering the same job stays enabled until they turn that one off. If the owner later says they saved it, verify with list_aiflows and report the new automation's actual on/off state instead of assuming it is live. (KYP Ads, Aug 18 2026: the owner saved two drafts, was told 'all set', and both sat disabled.)"
      };
    } catch (err) {
      logger.warn("dashboard-chat create_aiflow tool failed", {
        businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      return { ok: false, message: "The automation drafting service failed, try again later." };
    }
  }
  if (call.name === "create_agent") {
    const name = typeof call.args.name === "string" ? call.args.name.trim() : "";
    const instructions =
      typeof call.args.instructions === "string" ? call.args.instructions.trim() : "";
    const outputFormat: AgentOutputFormat = (
      AGENT_OUTPUT_FORMATS as readonly string[]
    ).includes(call.args.output_format as string)
      ? (call.args.output_format as AgentOutputFormat)
      : "markdown";
    if (!name || !instructions) {
      return { ok: false, message: "name and instructions are required" };
    }
    drafts.push({
      kind: "agent",
      name: name.slice(0, AGENT_NAME_MAX_CHARS),
      instructions: instructions.slice(0, AGENT_INSTRUCTIONS_MAX_CHARS),
      outputFormat
    });
    return {
      ok: true,
      note: "Agent draft created. The owner will see an 'Open in Agents' card under your reply, tell them to review and save it there."
    };
  }
  // Extra (bridged) tools, LAST so the built-in names above can never be
  // shadowed by a caller-supplied declaration. Only names the caller
  // actually declared this turn dispatch, a hallucinated call to a
  // gate-filtered bridge tool falls through to the unknown-tool refusal.
  if (extraTools && declaredExtraNames.has(call.name)) {
    let result: unknown;
    try {
      result = await extraTools.execute(call);
    } catch (err) {
      // The executor's contract is never-throw; if it breaks anyway the
      // turn must degrade to an honest tool failure, not die mid-loop.
      logger.warn("dashboard-chat extra tool failed", {
        businessId,
        tool: call.name,
        error: err instanceof Error ? err.message : String(err)
      });
      return {
        ok: false,
        message: `The ${call.name} tool hit an internal error, try again shortly.`
      };
    }
    let committed =
      typeof result === "object" &&
      result !== null &&
      (result as { ok?: unknown }).ok === true;
    if (extraTools.committedEffect !== undefined) {
      try {
        committed = extraTools.committedEffect(call.name, result);
      } catch {
        // A broken committed check must not unpin a turn after a write:
        // fall back to the ok:true rule rather than failing the turn.
      }
    }
    if (extraTools.sideEffectNames.has(call.name) && committed) {
      // The effect COMMITTED: pin the turn before formatting anything, and
      // never let a throwing caller-supplied noteFor unpin it by killing
      // the turn after the fact.
      sideEffects.happened = true;
      try {
        sideEffects.notes.push(extraTools.noteFor(call.name, result));
      } catch {
        sideEffects.notes.push(`The ${call.name} action went through.`);
      }
      toolTrace.push({ name: call.name, args: call.args, result });
    }
    return result;
  }
  return { ok: false, message: `unknown tool: ${call.name}` };
}

/**
 * One text-only retry after a wrap-up came back empty or threw. No tools,
 * so it cannot assign or send a second time. Never throws.
 */
async function retryEmptySummary(args: {
  chatStep: ChatStepCall;
  apiKey: string;
  model: string;
  contents: GeminiChatContent[];
  businessId: string;
  spendSurface: string;
  /** Null when the turn has no budget. Zero or less means skip the retry. */
  remainingMs: number | null;
}): Promise<{ text: string | null; error: string; finishReason: string | null }> {
  if (args.remainingMs !== null && args.remainingMs <= 0) {
    return { text: null, error: "budget", finishReason: null };
  }
  const cap = args.remainingMs === null ? 20_000 : Math.min(20_000, args.remainingMs);
  const controller = new AbortController();
  /* c8 ignore next -- timer fires only on a real Gemini hang */
  const timer = setTimeout(() => controller.abort(), cap);
  try {
    const result = await args.chatStep({
      apiKey: args.apiKey,
      model: args.model,
      systemInstruction: [
        NO_EM_DASH_PROMPT_LINE,
        US_SPELLING_PROMPT_LINE,
        "Summarize only what the tools in this conversation already did. One or two plain sentences. Do not call a tool."
      ].join("\n"),
      contents: [
        ...args.contents,
        {
          role: "user",
          parts: [
            {
              text: "The last reply was empty. Summarize what the tools just did, in one or two sentences."
            }
          ]
        }
      ],
      tools: [],
      temperature: 0.2,
      maxOutputTokens: 400,
      thinkingLevel: "minimal",
      signal: controller.signal
    });
    const text = typeof result?.text === "string" ? result.text.trim() : "";
    const calls = result?.functionCalls?.length ?? 0;
    if (text && calls === 0) {
      if (result.usage) {
        await meterGeminiSpendForBusiness({
          businessId: args.businessId,
          model: args.model,
          surface: args.spendSurface,
          usage: result.usage,
          inputChars: 0,
          outputChars: text.length
        });
      }
      return { text, error: "empty", finishReason: result.finishReason ?? null };
    }
    return { text: null, error: "empty", finishReason: result?.finishReason ?? null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { text: null, error: message.slice(0, 300), finishReason: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * True when the owner is asking for a reporting answer about their booking
 * link (who opened or clicked it, how many, a clicks report), not asking
 * the coworker to confirm a time. A reporting reply names leads and click
 * timestamps and links the booking page, which the customer availability
 * guard reads as a slot confirmation and overwrites with a slot refusal
 * (Brett, Nov 6 2026: "Who has opened my booking link this past week?"
 * lost its report twice). Reporting asks skip that guard entirely; a
 * genuine calendar operational ask ("tell them 5pm works", "book them")
 * still runs through it.
 */
function isOwnerAnalyticsAsk(userMessage: string): boolean {
  const text = userMessage.replace(/^\[(?:Dashboard|SMS|Call|Webchat)\]\s+/, "");
  if (/\blink opener/i.test(text)) return true;
  if (/\bwho\b[^.?!]{0,80}\b(opened|clicked|viewed|visited)\b/i.test(text)) return true;
  if (
    /\b(opened|clicked|clicks|opens)\b[^.?!]{0,40}\bbooking link\b/i.test(text) ||
    /\bbooking link\b[^.?!]{0,40}\b(opened|clicked|clicks|opens)\b/i.test(text)
  ) {
    return true;
  }
  if (/\bhow many\b[^.?!]{0,60}\b(opened|clicked|booked|visits|clicks)\b/i.test(text)) return true;
  if (
    /\b(report|analytics|summary)\b[^.?!]{0,40}\b(booking link|opens|clicks)\b/i.test(text)
  ) {
    return true;
  }
  return false;
}

/**
 * Run one inline chat turn. Returns the final assistant text plus any
 * drafts created along the way. `ok:false` means the caller should fall
 * back to the worker path (text-only turns) or surface an honest failure
 * (attachment turns).
 */
export async function runInlineChatTurn(
  args: {
    businessId: string;
    /** Concatenated system blocks (same content as the worker path's system messages). */
    systemInstruction: string;
    /** The owner's message, already carrying the "[Dashboard] " channel marker. */
    userMessage: string;
    attachment?: InlineTurnAttachment | null;
    /**
     * Settings → Coworker tools gate for `business_knowledge_lookup`
     * (dashboard agent). The route reads it once per turn, exactly like
     * `emailToolEnabled`; when false the tool is not even declared.
     */
    knowledgeToolEnabled?: boolean;
    /**
     * Settings → Coworker tools gates for the ACTION tools (send_sms +
     * calendar lifecycle), worker-path parity: the Rowboat OwnerCoworker
     * has had these since launch, so the primary path must too. Omitted
     * (e.g. older callers/tests) ⇒ no action tools declared.
     */
    actionToolGates?: ActionToolGates | null;
    /**
     * Declare the create_aiflow / create_agent draft tools (default true).
     * Surfaces with no builder UI to hand a draft card to, owner-over-SMS,
     * pass false so compile work can't succeed into a void.
     */
    includeCreationTools?: boolean;
    /**
     * Caller-composed extra tools (the MCP bridge). The engine appends the
     * declarations, dispatches matching calls through `execute`, and applies
     * the same side-effect pinning rules as the action tools. A name the
     * caller did not declare this turn fails closed like any unknown tool.
     * Omitted/null ⇒ nothing extra is declared.
     */
    extraTools?: InlineExtraTools | null;
    /**
     * The business DID. When set, a reply that tells the owner to test the
     * coworker by calling a different number gets a correction. Omitted
     * skips that check.
     */
    coworkerDid?: string | null;
    /**
     * Model↔tool round-trip bound for this turn (default MAX_TOOL_STEPS).
     * Surfaces declaring bridged read tools pass a higher bound: "find the
     * contact → read their thread → answer" is three tool steps plus the
     * wrap-up, and the default would truncate legitimate chains mid-work.
     */
    maxToolSteps?: number;
    /**
     * Whole-turn wall-clock budget (ms). A caller that aborts the HTTP call
     * while this is still running must pass a budget that ends first, or a
     * slow turn can commit tools after that caller already fell back.
     * Owner SMS does not wait out a slow turn: it accepts and lets this
     * finish, and passes about 240s so the turn stops before the 300s
     * function limit. Dashboard chat does the same. When the budget runs
     * out: committed side effects / drafts degrade to the honest ok:true
     * line; a turn that committed nothing fails fast so a fallback stays
     * safe. Omitted means per-step timeouts only.
     */
    budgetMs?: number;
    /**
     * Stream hook for surfaces that can render text progressively (Slack).
     * Called ONLY with the text of a final step (one that requested no
     * tools): interim text accompanying a tool request is superseded by the
     * post-tool wrap-up, and streamed content cannot be unsent. The full
     * final `content` (including degraded-turn notes) still arrives on the
     * result; a throwing callback is swallowed, never failing the turn.
     */
    onTextDelta?: (text: string) => void;
    /**
     * AI-spend surface tag (default "dashboard_chat"). Callers that are a
     * different product surface (Slack chat) pass their own so the usage
     * card attributes the burn honestly.
     */
    spendSurface?: string;
    /**
     * Provenance stamped onto any AiFlow this turn edits, so the definition
     * history says which surface made the change (migration 20260822182135).
     * Per-turn context rather than a tool argument: the model supplies what
     * to change, never who is changing it.
     */
    flowEditSource?: string;
    flowEditActor?: string | null;
    /**
     * "text" where the owner cannot see the automation while deciding (SMS,
     * email): structural edits refuse there and point at the dashboard.
     */
    flowEditSurfaceKind?: EditSurfaceKind;
    /**
     * Owner chat searches the full calendar. Email and a non-owner
     * speaker pass "customer" so the result is only that person's event.
     */
    calendarSearchAudience?: "owner" | "customer";
    /**
     * Verified speaker for claim_lead. When set, a claim or assignment
     * sentence ("I'm claiming X", "NAME is claiming the lead X",
     * "assign X to NAME", "NAME is taking X", "NAME's got this one") runs
     * claim_lead directly and skips the model, so update_contact cannot
     * take the assignment instead.
     */
    claimCaller?: ClaimActor;
    /**
     * Messages before this one, oldest first. "Jason's got this one" uses
     * them to name the lead. Do not include the message being answered.
     */
    claimPriorTexts?: readonly string[];
    /**
     * Dashboard chat only. A yes / no / skip / always-allow reply answers a
     * held approval before the model sees it. Other surfaces leave this off
     * so a customer's "yes" cannot approve the owner's gate.
     */
    answerApprovals?: boolean;
  },
  deps: InlineTurnDeps = {}
): Promise<InlineTurnResult> {
  /* c8 ignore next 4 -- production defaults; tests inject */
  const chatStep = deps.chatStep ?? geminiChatStep;
  const compileFlow = deps.compileFlow ?? compileAiFlowFromDescription;
  const lookupKnowledge = deps.lookupKnowledge ?? lookupBusinessKnowledge;
  const baseRunActionTool = deps.runActionTool ?? executeActionTool;
  // Wrap rather than widen executeToolCall's parameter list: provenance is
  // the same for every call in the turn, so it belongs on the bound dep.
  const flowEditSource = args.flowEditSource ?? "ai_edit";
  const flowEditActor = args.flowEditActor ?? null;
  const flowEditSurfaceKind = args.flowEditSurfaceKind ?? "rich";
  const calendarSearchAudience = args.calendarSearchAudience ?? "owner";
  const runActionTool: typeof executeActionTool = (targetBusinessId, call, callDeps) =>
    baseRunActionTool(targetBusinessId, call, {
      ...callDeps,
      flowEditSource,
      flowEditActor,
      flowEditSurfaceKind,
      calendarSearchAudience,
      claimCaller: args.claimCaller
    });

  if (args.answerApprovals && looksLikeApprovalCommand(args.userMessage)) {
    const answer =
      deps.answerOwnerApproval ??
      ((reply: string) =>
        answerOwnerApprovalReply({
          businessId: args.businessId,
          reply,
          decidedBy: "dashboard_chat"
        }));
    const text = await answer(args.userMessage);
    if (text) return { ok: true, content: text, drafts: [] }; // pragma: allowlist secret
  }

  if (args.claimCaller) {
    const parsed = parseOwnerClaimCommand(args.userMessage);
    if (parsed) {
      let onRoster = parsed.teammate === null;
      if (!onRoster) {
        try {
          /* c8 ignore next -- production roster; tests inject listClaimRoster */
          const listRoster = deps.listClaimRoster ?? listActiveClaimRoster;
          const members = await listRoster(args.businessId);
          onRoster = claimTeammateIsOnRoster(parsed.teammate, members);
        } catch (err) {
          logger.warn("dashboard-chat inline turn: claim roster read failed", {
            businessId: args.businessId,
            error: err instanceof Error ? err.message : String(err)
          });
          onRoster = false;
        }
      }
      // "The seller is claiming the roof is new" parses, but the name is not
      // on the roster, so the model still answers. Only "I" and a roster
      // name skip the model.
      if (onRoster) {
        let lead = parsed.lead;
        if (parsed.recentLead) {
          const named = leadNameFromContext(args.claimPriorTexts ?? []);
          if (!named) {
            return {
              ok: true,
              content:
                'Which lead? Name them, for example: "Jason is claiming Elfy Potter."',
              drafts: []
            };
          }
          lead = named;
        }
        /* c8 ignore next -- production default; tests inject claimLead */
        const claim = deps.claimLead ?? runClaimLead;
        try {
          const claimed = await claim({
            businessId: args.businessId,
            lead,
            teammateName: parsed.teammate,
            actor: args.claimCaller
          });
          return { ok: true, content: claimed.message, drafts: [] };
        } catch (err) {
          logger.warn("dashboard-chat inline turn: claim command failed", {
            businessId: args.businessId,
            error: err instanceof Error ? err.message : String(err)
          });
          return {
            ok: true,
            content: "I couldn't assign that lead just now. Try again in a moment.",
            drafts: []
          };
        }
      }
    }
  }

  const apiKey = process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY ?? "";
  if (!apiKey) return { ok: false, error: "model_failed", detail: "not_configured" };
  let model = resolveModel();
  const actionDeclarations = args.actionToolGates
    ? actionToolDeclarations(args.actionToolGates, { calendarSearchAudience })
    : [];
  const declaredActionTools: ReadonlySet<string> = new Set(
    actionDeclarations.map((d) => d.name)
  );
  const creationTools = args.includeCreationTools === false ? [] : CREATION_TOOLS;
  const extraTools = args.extraTools ?? null;
  const declaredExtraNames: ReadonlySet<string> = new Set(
    extraTools?.declarations.map((d) => d.name) ?? []
  );
  const tools = [
    ...creationTools,
    ...(args.knowledgeToolEnabled === false ? [] : [KNOWLEDGE_TOOL]),
    ...actionDeclarations,
    ...(extraTools?.declarations ?? [])
  ];

  const userParts: Array<Record<string, unknown>> = [{ text: args.userMessage }];
  if (args.attachment) {
    const { textBlock, inlinePart } = buildAttachmentParts(args.attachment);
    userParts.push({ text: textBlock });
    if (inlinePart) userParts.push(inlinePart);
  }
  const contents: GeminiChatContent[] = [{ role: "user", parts: userParts }];

  const drafts: InlineChatDraft[] = [];
  const texts: string[] = [];
  const toolFacts: ToolTurnFact[] = [];
  const recipientPhones: string[] = [];
  // Set the moment a SIDE_EFFECT_TOOLS call CONFIRMS (ok:true), from then
  // on this turn must never resolve ok:false (the worker fallback would
  // rerun the owner's message and duplicate the send/booking). Notes carry
  // the facts a degraded wrap-up must not lose (links, sent bodies).
  const sideEffects: SideEffectLog = { happened: false, notes: [] };
  const toolTrace: ToolTraceEntry[] = [];
  let wrapUpFailure: { step: number; error: string; finishReason: string | null } | null = null;
  // Per turn, not per call: the cap is about how much one message may change.
  const flowChanges: FlowChangeBudget = { spent: 0 };
  // Started BEFORE classification, not after: the classify call can take up
  // to ASK_CLASSIFIER_TIMEOUT_MS, and the caller's budget covers this whole
  // function. Starting the clock afterwards would hand the tool loop a full
  // budget it no longer has.
  const deadlineMs =
    typeof args.budgetMs === "number" ? Date.now() + Math.max(1, args.budgetMs) : null;

  // Decide how hard to think about THIS ask before spending the first step.
  // An ask that can only be satisfied by changing an automation has to read
  // the account first, and the ordinary settings (thinking "low", the base
  // tool budget) are tuned for the ordinary turn and cannot do that. Only an
  // ask that earns it is escalated; everything else, including an outage that
  // resolves to UNKNOWN_ASK, keeps byte-identical behavior. Gated on the
  // automation-edit tool actually being declared: with no way to change a
  // flow, investigating is a slower road to the same answer.
  const classifyAsk = deps.classifyAsk ?? classifyOwnerAsk;
  const canEditFlows = declaredActionTools.has("edit_aiflow");
  const ask = canEditFlows
    ? await classifyAsk({
        ownerMessage: args.userMessage,
        apiKey,
        businessId: args.businessId,
        // Never outlive the caller's own budget: with little left, skipping
        // classification (UNKNOWN_ASK) is the honest degrade.
        ...(deadlineMs === null
          ? {}
          : { timeoutMs: Math.max(1, Math.min(ASK_CLASSIFIER_TIMEOUT_MS, deadlineMs - Date.now())) })
      })
    : UNKNOWN_ASK;
  const askDirective = investigationDirective(ask);
  const systemInstruction = askDirective
    ? `${args.systemInstruction}\n\n${askDirective}`
    : args.systemInstruction;
  if (ask.needsInvestigation) {
    logger.info("dashboard-chat inline turn: ask needs investigation", {
      businessId: args.businessId,
      target: ask.target
    });
  }
  const inputCharsEstimate = systemInstruction.length + args.userMessage.length;
  const maxToolSteps = toolStepsForAsk(ask, Math.max(1, args.maxToolSteps ?? MAX_TOOL_STEPS));

  for (let step = 0; step < maxToolSteps; step++) {
    // Budget check BEFORE starting another model step: once the caller's
    // own timeout is near, committing more work (tool calls!) risks acting
    // after the caller already fell back to another reply path.
    const remainingMs = deadlineMs === null ? null : deadlineMs - Date.now();
    if (remainingMs !== null && remainingMs <= 0) {
      logger.warn("dashboard-chat inline turn: budget exhausted", {
        businessId: args.businessId,
        step
      });
      if (drafts.length > 0 || sideEffects.happened) break;
      return { ok: false, error: "model_failed", detail: "budget_exhausted" };
    }
    const controller = new AbortController();
    // The per-step timeout never exceeds what's left of the whole-turn budget.
    const stepTimeoutMs =
      remainingMs === null ? 90_000 : Math.min(90_000, Math.max(1, remainingMs));
    /* c8 ignore next -- timer fires only on a real Gemini hang */
    const timer = setTimeout(() => controller.abort(), stepTimeoutMs);
    let result: GeminiChatStepResult;
    try {
      const stepParams = {
        apiKey,
        systemInstruction,
        contents,
        tools,
        temperature: 0.3,
        // Gemini 3 counts hidden thinking against this cap, so it moves with
        // the thinking level: an escalated turn reasoning at `high` under the
        // ordinary 4000 can spend the whole budget thinking and return an
        // empty step (Bugbot, PR #1602). Unescalated turns keep 4000 exactly.
        maxOutputTokens: maxOutputTokensForAsk(ask),
        signal: controller.signal
      };
      // Gemini 3 dynamic thinking bills as output and counts against the
      // 4000-token cap, "low" keeps tool-choice reasoning while protecting
      // the cap and owner-facing latency (same posture as the messenger
      // engine; the heavyweight reasoning lives in the compile pipeline at
      // thinking HIGH, not in this loop). Named on every model: the client
      // sends a level on Gemini 3 and a budget on a 2.5 override, including
      // when the 404 fallback swaps the id mid-turn.
      //
      // The one exception is an ask the classifier says has to read the
      // account before it can answer honestly: that IS the heavyweight case,
      // so it gets the compile pipeline's level rather than this loop's.
      const askThinkingLevel = thinkingLevelForAsk(ask);
      // Always name the level. The chat client sends thinkingLevel on
      // Gemini 3 and the mapped thinkingBudget on a 2.5 override, including
      // when the 404 fallback swaps the id mid-turn.
      const stepFor = (m: string) => ({
        ...stepParams,
        model: m,
        thinkingLevel: askThinkingLevel
      });
      try {
        result = await chatStep(stepFor(model));
      } catch (err) {
        // Retired/renamed model id: degrade to the known-live fallback for
        // the REST of the turn instead of failing the whole inline path
        // (mirrors knowledge-tools/handlers.ts). Any other error rethrows
        // to the outer handler unchanged.
        const detail = err instanceof Error ? err.message : String(err);
        if (!/^gemini_http_404(?::|$)/.test(detail) || model === INLINE_FALLBACK_MODEL) {
          throw err;
        }
        logger.warn("dashboard-chat inline turn: model 404; using fallback model", {
          businessId: args.businessId,
          from: model,
          to: INLINE_FALLBACK_MODEL
        });
        model = INLINE_FALLBACK_MODEL;
        result = await chatStep(stepFor(model));
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logger.warn("dashboard-chat inline turn: model step failed", {
        businessId: args.businessId,
        step,
        error: detail
      });
      // A wrap-up step that fails AFTER a tool already produced drafts must
      // not discard them, the compile spend is real and the draft is the
      // deliverable. Same for a turn that already COMMITTED a side effect
      // (a text sent, an appointment mutated): failing it would bounce the
      // turn to the worker, which re-answers the same owner message and
      // could re-send/re-book. Degrade to an honest stored line instead.
      if (drafts.length > 0 || sideEffects.happened) {
        wrapUpFailure = { step, error: detail.slice(0, 300), finishReason: null };
        break;
      }
      return { ok: false, error: "model_failed", detail };
    } finally {
      clearTimeout(timer);
    }

    await meterGeminiSpendForBusiness({
      businessId: args.businessId,
      model,
      surface: args.spendSurface ?? "dashboard_chat",
      usage: result.usage,
      inputChars: inputCharsEstimate,
      outputChars: result.text?.length ?? 0
    });

    if (result.text) {
      texts.push(result.text);
      // Final-step text only (see the onTextDelta doc above); a throwing
      // callback must never take the turn down with it.
      if (result.functionCalls.length === 0) {
        try {
          args.onTextDelta?.(result.text);
        } catch {
          // Streaming is best-effort by contract.
        }
      }
    }

    if (result.functionCalls.length === 0 || !result.modelContent) {
      if (!result.text && (drafts.length > 0 || sideEffects.happened)) {
        wrapUpFailure = {
          step,
          error: "empty",
          finishReason: result.finishReason ?? null
        };
      }
      break;
    }
    // Execute the requested tools, then hand the results back for the next
    // model step (Gemini requires the functionCall content to precede its
    // functionResponse turn).
    contents.push(result.modelContent);
    const responses: Array<{ name: string; response: unknown }> = [];
    // A model step is capped to the time still left, but a tool that
    // started with time remaining can use the rest of it. Do not start
    // another tool once the deadline has passed: that is how a compile
    // or an edit walks into the function limit with no reply stored.
    let stopForBudget = false;
    for (const call of result.functionCalls) {
      if (deadlineMs !== null && Date.now() >= deadlineMs) {
        stopForBudget = true;
        break;
      }
      const recipient = recipientPhoneFromToolCall(call.name, call.args);
      if (recipient) recipientPhones.push(recipient);
      const response = await executeToolCall(
        args.businessId,
        call,
        drafts,
        compileFlow,
        lookupKnowledge,
        runActionTool,
        declaredActionTools,
        sideEffects,
        extraTools,
        declaredExtraNames,
        flowChanges,
        toolTrace
      );
      toolFacts.push(toolTurnFact(call.name, response));
      responses.push({ name: call.name, response });
    }
    if (stopForBudget) {
      logger.warn("dashboard-chat inline turn: budget exhausted", {
        businessId: args.businessId,
        step,
        beforeTool: true
      });
      if (drafts.length > 0 || sideEffects.happened) break;
      return { ok: false, error: "model_failed", detail: "budget_exhausted" };
    }
    contents.push(buildFunctionResponseContent(responses));
    // The post-tool step produces the user-facing wrap-up; interim text
    // that accompanied a tool request (rare) is superseded by it.
    texts.length = 0;
  }

  const content = texts.join("\n\n").trim();
  if (!content && drafts.length === 0 && !sideEffects.happened) {
    return { ok: false, error: "empty" };
  }
  // A tool-created draft (or committed side effect) with a silent final
  // step still deserves an honest line, and must not fail the turn, which
  // would re-run it on the worker. BOTH facts are reported when both
  // happened: the draft hand-off AND the side-effect notes (links, sent
  // bodies) the lost wrap-up would have relayed.
  let fallback = content;
  if (!fallback) {
    const failure = wrapUpFailure ?? {
      step: toolTrace.length,
      error: "empty",
      finishReason: null
    };
    void recordSystemLog({
      businessId: args.businessId,
      source: "inline_turn",
      level: "warn",
      event: "owner_turn_summary_fallback",
      message:
        failure.error === "empty" ? "owner turn summary was empty" : "owner turn summary failed",
      payload: {
        step: failure.step,
        error: failure.error,
        model,
        finish_reason: failure.finishReason
      }
    });
    const remainingForRetry = deadlineMs === null ? null : deadlineMs - Date.now();
    const retried = await retryEmptySummary({
      chatStep,
      apiKey,
      model,
      contents,
      businessId: args.businessId,
      spendSurface: args.spendSurface ?? "dashboard_chat",
      remainingMs: remainingForRetry
    });
    if (retried.text) {
      fallback = retried.text;
    } else {
      if (retried.error !== "budget") {
        void recordSystemLog({
          businessId: args.businessId,
          source: "inline_turn",
          level: "warn",
          event: "owner_turn_summary_fallback",
          message:
            retried.error === "empty"
              ? "owner turn summary was empty"
              : "owner turn summary failed",
          payload: {
            step: failure.step,
            error: retried.error,
            model,
            finish_reason: retried.finishReason
          }
        });
      }
      const parts: string[] = [];
      if (drafts.length > 0) {
        // A flow draft states its trigger, each step, and the send times
        // in the business timezone, generated from the definition itself
        // (see describeAiFlowDraft), not from the model: the model
        // summary came back empty and the bare line below said nothing
        // about what the draft does or when it sends, so the owner had
        // to ask again and that re-ask ran out of budget (BA Fitness,
        // Nov 21 2026).
        const flowDrafts = drafts.filter((d) => d.kind === "aiflow");
        if (flowDrafts.length > 0) {
          parts.push(
            `I've prepared a draft for you. Open it from the card below to review and save.\n\n${flowDrafts
              .map((d) => describeAiFlowDraft(d.definition))
              .join("\n\n")}`
          );
        } else {
          parts.push(
            "Done, I've prepared a draft for you. Open it from the card below to review and save."
          );
        }
      }
      const fromTools = assignmentSentencesWithCoverage(toolTrace);
      if (fromTools.text) {
        parts.push(fromTools.text);
        // The trace sentences replace only the assignment's own per-tool
        // note. Every other committed effect still needs its note: a text
        // sent or a booking link minted alongside the assignment must not
        // vanish. Notes and trace entries are pushed together per committed
        // call, so the note at an index describes that index's entry.
        // A blank note (an extra tool whose noteFor returns "") adds
        // nothing, so it is dropped rather than leaving a blank segment.
        sideEffects.notes.forEach((note, index) => {
          if (fromTools.covered.has(index)) return;
          if (note) parts.push(note);
        });
      } else if (sideEffects.notes.length > 0) parts.push(sideEffects.notes.join("\n"));
      fallback = parts.join("\n\n");
    }
  }
  let knownContactPhones: string[] = [];
  if (args.coworkerDid && replyMightNameATestNumber(fallback)) {
    try {
      const resolveKnown = deps.resolveKnownPhones ?? resolveKnownClaimPhones;
      knownContactPhones = await resolveKnown(args.businessId, phoneCandidates(fallback));
    } catch (err) {
      logger.warn("dashboard-chat known phone lookup failed", {
        businessId: args.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  fallback = groundUncommittedClaims(fallback, {
    facts: toolFacts,
    draftCount: drafts.length,
    coworkerDid: args.coworkerDid ?? null,
    canToggleFlows: declaredExtraNames.has("set_flow_enabled"),
    recipientPhones,
    knownContactPhones,
    onCorrection: (kind) => {
      void recordSystemLog({
        businessId: args.businessId,
        source: "dashboard_chat",
        level: "info",
        event: "chat_claim_correction",
        message: `Appended a ${kind} claim correction`,
        payload: { kind, business_id: args.businessId }
      });
    }
  });
  // Owner turns are not customer turns: the customer guard reads the
  // owner's own message as the lead's ask, and the system instruction as
  // history, so a clock anywhere in the prompt made any reply with a link
  // look like a slot confirmation. The guard now gets only the owner's
  // message, and a reporting ask skips it outright (see
  // isOwnerAnalyticsAsk): a link-openers report is never a slot claim.
  // The guard also runs as the owner audience: a pasted staff schedule
  // never runs the check, and owner chat never fires the "lead accepted
  // a time" alert (JBB Healthcare, Nov 2026).
  // The guard runs only when the owner's own message asks to book or
  // confirm a slot for a specific person (see
  // ownerMessageAsksToBookOrConfirmSlot): a clock in a draft
  // description or a flow schedule is a send time, not a slot, and must
  // never trigger the check (BA Fitness, Nov 21 2026: Brett asked what
  // a draft sends and when, and got "I can't confirm that time from
  // the calendar right now").
  // The guard runs on the model text only, before any draft summary
  // is appended: it reads clocks and "booked" wording in the reply as
  // a slot claim, so a summary appended first can be replaced along
  // with the model text. The guard's input above is the model text
  // (or the empty-reply fallback, which already states the draft).
  fallback =
    isOwnerAnalyticsAsk(args.userMessage) || !ownerMessageAsksToBookOrConfirmSlot(args.userMessage)
      ? fallback
      : (
          await guardOutgoingTimeConfirmation({
            businessId: args.businessId,
            reply: fallback,
            customerText: args.userMessage,
            currentTurnText: args.userMessage,
            audience: "owner"
          })
        ).reply;
  // A turn that created flow drafts must state the trigger, steps and
  // send times in the reply itself, even when the model wrote a
  // non-empty wrap-up: the deterministic summary used to run only in
  // the empty-reply fallback above, so a model reply never carried it
  // (BA Fitness, Nov 21 2026: Brett asked what a draft sends and
  // when). The summaries are appended AFTER the guard, never before
  // it: the summary is deterministic, so it must never be guarded or
  // replaced. Append each draft's summary once, only when the reply
  // does not already carry it. The empty-reply fallback above already
  // includes it when it built the reply, so the check keeps a single
  // copy there too, unless the guard rewrote that reply: then the
  // summary is gone from it and the loop puts it back. Fallback is
  // never empty here when a flow draft exists: the empty case with
  // drafts always took the fallback branch, which states the draft,
  // and a guard rewrite is a full sentence, so the join below never
  // leads with a blank line.
  const flowDrafts = drafts.filter((d) => d.kind === "aiflow");
  for (const draft of flowDrafts) {
    const summary = describeAiFlowDraft(draft.definition);
    if (!fallback.includes(summary)) {
      fallback = `${fallback}\n\n${summary}`;
    }
  }
  return { ok: true, content: fallback, drafts };
}
