import crypto from "node:crypto";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { NextResponse } from "next/server";
import { resolveRowboatWebhookClaims } from "@/lib/rowboat/webhook-jwt";
import { resolveBusinessIdForRowboatProject } from "@/lib/db/vps-gateway-tokens";
import { isAgentToolEnabled } from "@/lib/db/agent-tool-settings";
import { checkInFlightChatJobEditGate } from "@/lib/db/dashboard-chat-jobs";
import {
  createSignupPaymentLink,
  findUnpaidSignupByContact
} from "@/lib/billing/signup-payment-link";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import {
  CUSTOMER_TOOL_SURFACES,
  TOOL_GATES,
  baseToolKey,
  toolSurface
} from "@/lib/agent-tools/rowboat-gates";
import {
  customTableAddRowArgsSchema,
  customTableAddRowTool,
  customTableCreateArgsSchema,
  customTableCreateTool,
  customTableDeleteArgsSchema,
  customTableDeleteRowArgsSchema,
  customTableDeleteRowTool,
  customTableDeleteTool,
  customTableFindRowsArgsSchema,
  customTableFindRowsTool,
  customTableHistoryArgsSchema,
  customTableHistoryTool,
  customTableListTool,
  customTableRestoreArgsSchema,
  customTableRestoreTool,
  customTableUndoTool,
  customTableUpdateRowArgsSchema,
  customTableUpdateRowTool,
  customTableUpdateSchemaArgsSchema,
  customTableUpdateSchemaTool
} from "@/lib/custom-tables/tool-handlers";

/**
 * Attribution for anything the Rowboat fallback writes to a custom table.
 *
 * This path runs when the inline turn could not (over budget, or no
 * platform key), so "your coworker" is still the honest answer, and there is
 * no caller identity on it to name an actor with.
 */
const ROWBOAT_CT_DEPS = { edit: { source: "ai_dashboard", actor: null } } as const;

/** The one custom-table arg shape the shared core has no schema for. */
const customTableUndoArgsSchema = z.object({ changeId: z.number().int().positive() });
import {
  appendCustomerPinnedNote,
  lookupCustomerByPhone,
  setCustomerBirthday,
  setCustomerDisplayName,
  E164_RE
} from "@/lib/customer-tools/handlers";
import { getTelnyxMessagingForBusiness, sendTelnyxSms } from "@/lib/telnyx/messaging";
import { checkSmsOptOut } from "@/lib/sms/opt-outs";
import { checkDoNotContactByPhone } from "@/lib/do-not-contact/guard";
import { deliverWhatsApp } from "@/lib/whatsapp/deliver";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { sendCoworkerEmail } from "@/lib/email/coworker-send";
import { normalizeRecipients } from "@/lib/email/recipients";
import { recordOutboundAssistantEmail } from "@/lib/db/email-log";
import { lookupBusinessKnowledge } from "@/lib/knowledge-tools/handlers";
import {
  listDocumentsTool,
  requestDocumentSignatureTool,
  setDocumentExpirationTool,
  shareDocumentTool,
  updateDocumentTool
} from "@/lib/documents/tool-handlers";
import { captureWebchatLead } from "@/lib/webchat/lead-capture";
import { findCalendarSlots, bookCalendarAppointment } from "@/lib/calendar-tools/handlers";
import {
  rememberSmsOfferedSlots,
  smsSlotEventsForBooking,
  smsSlotStoreFromClient
} from "@/lib/calendar-tools/booking-slot-sms";
import { searchCalendarEventsTool } from "@/lib/calendar-tools/event-search-all";
import {
  listAiFlowsTool,
  runAiFlowTool,
  runAiflowToolArgsSchema
} from "@/lib/ai-flows/manual-run-tool";
import { editAiFlowTool, editAiflowToolArgsSchema } from "@/lib/ai-flows/edit-flow-tool";
import { DASHBOARD_CHAT_ACTOR } from "@/lib/ai-flows/actor-display";
import { undoAiFlowEditTool, undoAiflowToolArgsSchema } from "@/lib/ai-flows/undo-flow-tool";
import {
  startAiFlowForContactTool,
  startAiflowForContactArgsSchema
} from "@/lib/ai-flows/agent-start-flow";
import { scheduleTextArgsSchema, scheduleTextTool } from "@/lib/sms/schedule-text";
import { applyNotificationPreferenceToggles } from "@/lib/notifications/preferences-tool";
import { updateNotificationPreferencesArgsSchema } from "@/lib/dashboard-chat/action-tools";
import {
  cancelCalendarAppointment,
  rescheduleCalendarAppointment
} from "@/lib/calendar-tools/reschedule";
import { joinCalendarWaitlist } from "@/lib/calendar-tools/waitlist-join";
import { insertCoworkerLog } from "@/lib/db/logs";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { coerceOwnerPhoneToE164 } from "@/lib/phone/e164";
import { smsReachability } from "@/lib/phone/deliverability";
import { truncateAtWord } from "../../../../../supabase/functions/_shared/text_truncate";
import {
  generateImageForDashboard,
  generateImageForSms,
  normalizeAspectRatio
} from "@/lib/image-tools/handlers";
import { logger } from "@/lib/logger";

/**
 * Rowboat project tool webhook, makes the Rowboat-mediated coworkers'
 * tools REAL.
 *
 * Every per-tenant Rowboat project is seeded (vps/scripts/deploy-client.sh)
 * with `webhookUrl` pointing here and `isWebhook: true` on its workflow
 * tools. When the texting coworker (`Coworker`/`CoworkerLocal`) or the
 * dashboard coworker (`OwnerCoworker`/`OwnerCoworkerLocal`) calls a tool,
 * Rowboat's agents runtime POSTs `{ requestId, content }` here with an
 * HS256 `x-signature-jwt` (see src/lib/rowboat/webhook-jwt.ts), and the
 * JSON we return is fed back to the model as the tool result. The
 * rowboat fork additionally sends the in-flight dashboard chat job id
 * as `jobId` in the body and in the JWT claims, only when the turn has
 * one, so the flow-edit gate can resolve against that job instead of
 * the business (see the gate call in POST).
 *
 * Before this endpoint existed those tools were Rowboat "placeholder"
 * tools, the model received LLM-mocked results and nothing actually
 * persisted. Now each call is fulfilled by the same cores the voice bridge
 * adapters use, and enforced against Settings → Coworker tools
 * (`agent_tool_settings`) per call.
 *
 * Agent attribution: Rowboat's webhook payload carries the project + tool
 * but NOT which agent invoked it, so the workflow gives each surface its
 * own tool names, the texting coworker declares `customer_*` and the
 * dashboard coworker declares `dashboard_customer_*` + `send_sms`. That
 * keeps the Settings toggles per-surface AND records customer interactions
 * under the right channel. The voice path never crosses this endpoint (the
 * bridge posts /api/voice/tools/* directly), so the `voice` toggles stay
 * independent.
 *
 * Responses are HTTP 200 even for failures (`{ ok:false, detail }`):
 * Rowboat treats non-2xx as a thrown error that can wedge the turn, while
 * a structured failure lets the model explain the problem to the user.
 * Only authentication problems hard-fail with 401.
 */

// Image generation runs 5–15s on the lite model; keep well within Rowboat's
// tool-call wait (the chat worker's turn timeout is 240s) but above the
// default function budget.
export const maxDuration = 60;

const bodySchema = z.object({
  requestId: z.string().min(1),
  content: z.string().min(1),
  /**
   * In-flight dashboard chat job id, sent by the rowboat fork only
   * when the turn has one (field name is the shared contract with
   * the fork PR). A bare string here: the value is trusted only when
   * it matches the JWT claim of the same name (see POST), so a
   * malformed or unverified value is ignored and the request behaves
   * exactly as a request without one, never a 400.
   */
  jobId: z.string().min(1).max(64).optional()
});

const contentSchema = z.object({
  toolCall: z.object({
    id: z.string(),
    type: z.literal("function"),
    function: z.object({
      name: z.string().min(1),
      arguments: z.string()
    })
  })
});

const phoneSchema = z.string().regex(E164_RE, "phone must be E.164, e.g. +15551234567");

const lookupArgsSchema = z.object({ phone: phoneSchema });
/**
 * Both optional: the model may know only the number texting it, only the
 * email they signed up with, or both. Neither alone is trusted to identify a
 * paid account, since the lookup only ever matches an UNPAID signup.
 */
const signupPaymentLinkArgsSchema = z
  .object({
    phone: z.string().trim().min(1).max(32).optional(),
    email: z.string().trim().email().optional()
  })
  // The Rowboat webhook carries no caller context, so nothing can inject the
  // texter's number on the model's behalf. Requiring one identifier turns
  // "the model sent neither" into an actionable invalid_args instead of a
  // misleading signup_not_found on the very turn this tool exists for.
  .refine((a) => Boolean(a.phone || a.email), {
    message: "provide the phone they are texting from, or the email they signed up with"
  });
const setNameArgsSchema = z.object({ displayName: z.string().min(1).max(200), phone: phoneSchema });
const pinNoteArgsSchema = z.object({ note: z.string().min(1).max(1500), phone: phoneSchema });
const setBirthdayArgsSchema = z.object({
  birthday: z.string().min(1).max(64),
  phone: phoneSchema
});
const sendSmsArgsSchema = z.object({
  toE164: phoneSchema,
  body: z.string().min(1).max(1600)
});
const sendEmailArgsSchema = z.object({
  toEmail: z.string().email(),
  subject: z.string().min(1).max(150),
  bodyText: z.string().min(1).max(4000),
  cc: z.union([z.string(), z.array(z.string())]).optional(),
  bcc: z.union([z.string(), z.array(z.string())]).optional(),
  // Not z.string().email(): a bad choice must come back as unknown_from_account
  // with the real list, not a generic invalid_args the model cannot correct.
  fromAccount: z.string().trim().max(320).optional()
});
const knowledgeArgsSchema = z.object({ question: z.string().min(1).max(500) });
const captureLeadArgsSchema = z.object({
  name: z.string().max(200).optional(),
  phone: z.string().max(32).optional(),
  email: z.string().email().optional(),
  interest: z.string().max(1000).optional(),
  notes: z.string().max(2000).optional(),
  sessionRef: z.string().max(64).optional()
});
const findSlotsArgsSchema = z.object({
  purpose: z.string().max(200).optional(),
  earliest: z.string().optional(),
  latest: z.string().optional(),
  durationMinutes: z.number().int().min(5).max(480).default(30),
  timezone: z.string().optional(),
  // Vagaro connections only: explicit service to search.
  serviceId: z.string().max(120).optional(),
  meetingTypeId: z.string().uuid().optional()
});
const searchEventsArgsSchema = z.object({
  email: z.string().max(320).optional(),
  phone: z.string().max(40).optional(),
  name: z.string().max(200).optional(),
  days: z.number().int().min(1).max(60).optional()
});
const dashboardGenerateImageArgsSchema = z.object({
  prompt: z.string().min(1).max(2000),
  aspectRatio: z.string().max(10).optional(),
  // Source image to EDIT (uploaded/attached/previously generated): the
  // /api/dashboard/images/... URL or bare ref the model saw in conversation.
  inputImageUrl: z.string().max(300).optional()
});
const smsGenerateImageArgsSchema = z.object({
  prompt: z.string().min(1).max(2000),
  phone: phoneSchema,
  caption: z.string().max(500).optional(),
  // Source image to EDIT: the stored ref of a photo the texter sent (MMS),
  // surfaced to the model in its context notes.
  inputImageRef: z.string().max(300).optional()
});
const bookAppointmentArgsSchema = z.object({
  // offset:true, the tool description tells the model "ISO 8601 with
  // timezone offset"; the bare .datetime() only accepted trailing-Z UTC, so
  // a model following its own instructions had every booking rejected.
  startIso: z.string().datetime({ offset: true }),
  endIso: z.string().datetime({ offset: true }),
  summary: z.string().min(1).max(200),
  attendeeName: z.string().min(1).max(200),
  attendeeEmail: z.string().email().optional(),
  attendeePhone: z.string().max(32).optional(),
  notes: z.string().max(2000).optional(),
  timezone: z.string().optional(),
  // Vagaro connections only: explicit service to book.
  serviceId: z.string().max(120).optional(),
  // Explicit escape hatch for the attendee duplicate guard: the customer has
  // confirmed they want an ADDITIONAL appointment on top of an existing one.
  allowAdditional: z.boolean().optional(),
  meetingTypeId: z.string().uuid().optional(),
  // Id stamped on a calendar_find_slots slot. Optional: an exact start that
  // matches the confirmed slot still books.
  slotId: z.string().min(1).max(40).optional()
});
const rescheduleAppointmentArgsSchema = z.object({
  newStartIso: z.string().datetime({ offset: true }),
  newEndIso: z.string().datetime({ offset: true }),
  attendeeName: z.string().max(200).optional(),
  attendeeEmail: z.string().email().optional(),
  attendeePhone: z.string().max(32).optional(),
  appointmentStartIso: z.string().datetime({ offset: true }).optional(),
  timezone: z.string().optional()
});
const cancelAppointmentArgsSchema = z.object({
  attendeeName: z.string().max(200).optional(),
  attendeeEmail: z.string().email().optional(),
  attendeePhone: z.string().max(32).optional(),
  appointmentStartIso: z.string().datetime({ offset: true }).optional()
});
const joinWaitlistArgsSchema = z.object({
  attendeeName: z.string().max(200).optional(),
  attendeeEmail: z.string().email().optional(),
  // Required on the webhook path: no caller context, and the offer rides SMS.
  attendeePhone: z.string().max(32),
  durationMinutes: z.number().int().min(5).max(480).optional(),
  latestIso: z.string().optional(),
  timezone: z.string().optional()
});
const documentShareArgsSchema = z.object({
  /** Document id or (partial) title. */
  document: z.string().min(1).max(300),
  phone: phoneSchema.optional(),
  email: z.string().email().optional(),
  message: z.string().max(500).optional()
});
const documentUpdateArgsSchema = z.object({
  document: z.string().min(1).max(300),
  instruction: z.string().min(3).max(2000)
});
const documentSetExpirationArgsSchema = z.object({
  document: z.string().min(1).max(300),
  /** ISO date/datetime; omit/empty/null to clear (never expires). */
  expiresAt: z.string().max(64).nullish()
});
const documentRequestSignatureArgsSchema = z.object({
  document: z.string().min(1).max(300),
  signerName: z.string().min(1).max(200),
  phone: phoneSchema.optional(),
  email: z.string().email().optional(),
  message: z.string().max(1000).optional()
});
const notifyTeamArgsSchema = z.object({
  /** What the team needs to do, in plain language. */
  message: z.string().min(1).max(1000),
  /** Customer's name if known, so the owner knows who to get back to. */
  customerName: z.string().max(200).optional(),
  /** Customer's phone if the model knows it (the webhook has no caller context). */
  customerPhone: z.string().max(32).optional(),
  /**
   * Whether this is a seller or a buyer, when the conversation makes it
   * clear. Used only to narrow WHO hears about a lead nobody owns yet: the
   * teammates who cover that lead type are alerted before the business owner.
   * Unset, or a value no teammate covers, alerts every eligible teammate, so
   * a wrong guess costs noise rather than a missed lead.
   */
  leadType: z.enum(["seller", "buyer"]).optional()
});

type ToolResult = { ok: boolean; detail?: string; data?: unknown; message?: string };

/**
 * Model-facing guidance attached to a failed booking (their persona says
 * nothing about failure handling, and without this the model either blames
 * "a system error" or retry-loops, Truly's lead was offered four failing
 * times in a row until he gave up). Attributed to availability, per-surface
 * escalation: the texting coworker escalates via notify_team, the website
 * widget saves the request via capture_lead, and dashboard chat just tells
 * the owner directly.
 */
function bookFailureGuidance(toolName: string, detail: string): string {
  const escalate =
    toolName === "calendar_book_appointment"
      ? "call notify_team with their preferred day/time and tell the customer a team member will confirm the appointment"
      : toolName === "webchat_calendar_book_appointment"
        ? "save their preferred day/time with capture_lead and say the team will confirm the appointment"
        : "tell the owner the booking could not be completed";
  if (detail === "calendar_not_connected") {
    return (
      "No calendar is connected, so you cannot book or promise any appointment time. " +
      `Collect the preferred day/time, then ${escalate}.`
    );
  }
  return (
    "The booking did not go through, treat that time as no longer available and " +
    "never blame a technical error. Re-check availability with the find-slots tool " +
    `and offer a fresh option. If a second booking also fails, stop offering times: ${escalate}.`
  );
}

/**
 * Model-facing guidance for failed reschedule/cancel calls, same rationale
 * as bookFailureGuidance: without it the model blames "a system error" or,
 * worse, books a SECOND event to fake a reschedule (the exact lifecycle
 * failure this tool exists to prevent). Null for details that need no
 * extra steering (e.g. invalid_window, a plain arg fix).
 */
function lifecycleFailureGuidance(detail: string, verb: "reschedule" | "cancel"): string | null {
  if (detail === "booking_not_found") {
    return (
      "No upcoming appointment was found for this person. Confirm the appointment's " +
      "current time (pass it as appointmentStartIso), or the phone number or email it was " +
      `booked under. Never book a new appointment to fake a ${verb}, if it still can't be ` +
      "found, call notify_team with the details and tell them a team member will sort it out."
    );
  }
  if (detail === "calendar_not_connected") {
    return (
      "No calendar is connected, so you cannot change or cancel any appointment. " +
      "Call notify_team with the request and tell them a team member will handle it."
    );
  }
  if (detail === "acuity_auth_failed") {
    return (
      `The Acuity connection was rejected, so the appointment was NOT ${verb === "cancel" ? "canceled" : "changed"}. ` +
      "Call notify_team so the owner can reconnect Acuity, and tell the customer a team " +
      `member will handle the ${verb === "cancel" ? "cancellation" : "change"}. Never book a ` +
      "duplicate appointment as a workaround."
    );
  }
  if (detail === "acuity_slot_taken") {
    return (
      "Acuity refused that time, so nothing changed. Call calendar_find_slots again and " +
      "offer the customer one of the times it returns. Never book a duplicate appointment " +
      "as a workaround."
    );
  }
  if (detail === "vagaro_auth_failed") {
    return (
      `The Vagaro connection was rejected, so the appointment was NOT ${verb === "cancel" ? "canceled" : "changed"}. ` +
      "Call notify_team so the owner can reconnect Vagaro, and tell the customer a team " +
      `member will handle the ${verb === "cancel" ? "cancellation" : "change"}. Never book a ` +
      "duplicate appointment as a workaround."
    );
  }
  if (detail === "calendar_reschedule_failed" || detail === "calendar_cancel_failed") {
    return (
      `The ${verb} did not go through, never blame a technical error and never book a ` +
      "second appointment as a workaround. Call notify_team with the requested change and " +
      "tell them a team member will confirm it."
    );
  }
  return null;
}

// TOOL_GATES (the dispatch allowlist), the customer-tool surface map, and
// the name-prefix helpers moved to src/lib/agent-tools/rowboat-gates.ts so
// the seed-parity CI test can import them (a Next route module may only
// export HTTP handlers). Semantics unchanged.

async function dispatch(businessId: string, name: string, args: unknown): Promise<ToolResult> {
  const surface = CUSTOMER_TOOL_SURFACES[name];
  switch (baseToolKey(name)) {
    case "send_signup_payment_link": {
      // Platform-only. The seed declares this on every box so the workflow
      // stays identical fleet-wide, but only New Coworker sells New Coworker,
      // so a tenant box can never actually mint a signup checkout.
      if (businessId !== HQ_BUSINESS_ID) {
        return { ok: false, detail: "not_available" };
      }
      const parsed = signupPaymentLinkArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      const signup = await findUnpaidSignupByContact({
        phone: parsed.data.phone ?? null,
        email: parsed.data.email ?? null
      });
      if (!signup) {
        return {
          ok: false,
          detail: "signup_not_found",
          message:
            "No unfinished signup matches that phone or email. Ask them which email they used on the questionnaire, and if they have not filled it in yet, send them to the pricing page to start."
        };
      }
      // A stated email is a FALLBACK, never an override: it only supplies an
      // address when the signup has none of its own (a questionnaire-only
      // abandoner has no customer profile). Passing it as `ownerEmail` would
      // let someone matched by phone put an arbitrary address on the checkout.
      const link = await createSignupPaymentLink({
        businessId: signup.id,
        fallbackOwnerEmail: parsed.data.email
      });
      if (!link.ok) {
        return { ok: false, detail: link.refusal, message: link.message };
      }
      return {
        ok: true,
        data: {
          url: link.url,
          businessName: signup.name,
          tier: link.tier,
          billingPeriod: link.billingPeriod
        },
        message:
          "Send this url to them exactly as written. It expires 24 hours from now, so if they come back later, call this tool again for a fresh one rather than resending the old link."
      };
    }
    case "customer_lookup_by_phone": {
      const parsed = lookupArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return lookupCustomerByPhone(businessId, parsed.data.phone);
    }
    case "customer_set_display_name": {
      const parsed = setNameArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      const displayName = parsed.data.displayName.trim();
      if (!displayName) return { ok: false, detail: "invalid_args:displayName empty" };
      return setCustomerDisplayName(businessId, parsed.data.phone, displayName, surface.channel);
    }
    case "customer_append_pinned_note": {
      const parsed = pinNoteArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      const note = parsed.data.note.trim();
      if (!note) return { ok: false, detail: "invalid_args:note empty" };
      return appendCustomerPinnedNote(
        businessId,
        parsed.data.phone,
        note,
        surface.channel,
        surface.stamp
      );
    }
    case "customer_set_birthday": {
      const parsed = setBirthdayArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      // No texter binding on this webhook (same trust model as
      // customer_set_display_name): the model passes the texter number
      // the SMS prompt states, phoneSchema refuses email keys and
      // malformed numbers, and the core never overwrites a birthday
      // already on file.
      return setCustomerBirthday(businessId, parsed.data.phone, parsed.data.birthday, "sms");
    }
    case "business_knowledge_lookup": {
      const parsed = knowledgeArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      // Owner dashboard reads as staff (sees internal docs); customer
      // surfaces read as clients.
      return lookupBusinessKnowledge(businessId, parsed.data.question, {
        audience: toolSurface(name) === "dashboard" ? "staff" : "clients"
      });
    }
    case "document_list": {
      return listDocumentsTool(businessId);
    }
    // Run-automations tools (dashboard_ names only, see TOOL_GATES): the
    // SAME cores as the inline dashboard path, so the Rowboat fallback path
    // resolves flows, refuses disabled/voice flows, and enqueues manual runs
    // byte-identically.
    case "list_aiflows": {
      return await listAiFlowsTool(businessId);
    }
    case "run_aiflow": {
      const parsed = runAiflowToolArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await runAiFlowTool(businessId, parsed.data);
    }
    // Edit-automations tools (dashboard_ names only, see TOOL_GATES): the
    // SAME cores as the inline dashboard path, so the Rowboat fallback path
    // stages, confirms, applies, versions, and undoes edits byte-identically.
    // editSource "ai_edit_dashboard" is the dashboard-chat surface, which
    // also selects the step-patch compile mode in the shared core; the
    // worker IS the dashboard chat fallback, so it edits as that surface.
    // Actor is the dashboard_chat system label, not null: the Rowboat
    // webhook carries no caller identity, and updateAiFlow fails closed on
    // a stamped source with a null actor. History renders the label as
    // "dashboard chat" (see actor-display). surfaceKind stays the "rich"
    // default: the owner reads the reply in dashboard chat, where they can
    // see the automation, so a wording change and a behavior change are
    // both approvable here, unlike the text surfaces.
    case "edit_aiflow": {
      const parsed = editAiflowToolArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await editAiFlowTool(businessId, parsed.data, {
        toolName: "dashboard_edit_aiflow",
        editSource: "ai_edit_dashboard",
        editActor: DASHBOARD_CHAT_ACTOR
      });
    }
    case "undo_aiflow_edit": {
      const parsed = undoAiflowToolArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await undoAiFlowEditTool(businessId, parsed.data, {
        editSource: "ai_edit_dashboard",
        editActor: DASHBOARD_CHAT_ACTOR
      });
    }
    // Custom tables (dashboard_ names only, see TOOL_GATES). Same cores as
    // the inline dashboard path, so the fallback resolves tables, refuses,
    // and steers the model byte-identically.
    case "custom_table_list": {
      return await customTableListTool(businessId, ROWBOAT_CT_DEPS);
    }
    case "custom_table_find_rows": {
      const parsed = customTableFindRowsArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await customTableFindRowsTool(businessId, parsed.data, ROWBOAT_CT_DEPS);
    }
    case "custom_table_history": {
      const parsed = customTableHistoryArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await customTableHistoryTool(businessId, parsed.data, ROWBOAT_CT_DEPS);
    }
    case "custom_table_add_row": {
      const parsed = customTableAddRowArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await customTableAddRowTool(businessId, parsed.data, ROWBOAT_CT_DEPS);
    }
    case "custom_table_update_row": {
      const parsed = customTableUpdateRowArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await customTableUpdateRowTool(businessId, parsed.data, ROWBOAT_CT_DEPS);
    }
    case "custom_table_delete_row": {
      const parsed = customTableDeleteRowArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await customTableDeleteRowTool(businessId, parsed.data, ROWBOAT_CT_DEPS);
    }
    case "custom_table_undo": {
      const parsed = customTableUndoArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await customTableUndoTool(businessId, parsed.data, ROWBOAT_CT_DEPS);
    }
    case "custom_table_create": {
      const parsed = customTableCreateArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await customTableCreateTool(businessId, parsed.data, ROWBOAT_CT_DEPS);
    }
    case "custom_table_update_schema": {
      const parsed = customTableUpdateSchemaArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await customTableUpdateSchemaTool(businessId, parsed.data, ROWBOAT_CT_DEPS);
    }
    case "custom_table_delete": {
      const parsed = customTableDeleteArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await customTableDeleteTool(businessId, parsed.data, ROWBOAT_CT_DEPS);
    }
    case "custom_table_restore": {
      const parsed = customTableRestoreArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await customTableRestoreTool(businessId, parsed.data, ROWBOAT_CT_DEPS);
    }
    // The texting coworker's ONLY automation tool (bare sms name, see the
    // TOOL_GATES comment): enrolls the CURRENT texter into a flow the owner
    // flagged options.agentInvocable. The core refuses everything else.
    case "start_aiflow_for_contact": {
      const parsed = startAiflowForContactArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return await startAiFlowForContactTool(businessId, parsed.data);
    }
    // The only FUTURE send. On the texting coworker the recipient is the
    // conversation (NANP by construction), so the bare name adds no
    // reachability of its own. The dashboard_ twin (OwnerCoworker fallback)
    // takes any contact the owner names, so it gets the same up-front
    // NANP refusal as inline send_sms/schedule_text: a queued text that
    // dies at dispatch days later is a silently broken promise.
    case "schedule_text": {
      const parsed = scheduleTextArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      if (
        toolSurface(name) === "dashboard" &&
        // Scheduling only (Bugbot): a cancel sends nothing and must always
        // be able to reach an existing row, whatever number it points at.
        parsed.data.action !== "cancel" &&
        smsReachability(parsed.data.phone) !== "nanp"
      ) {
        return {
          ok: false,
          detail: "sms_unreachable_destination",
          message: `Our texting numbers can only deliver SMS to US and Canada (+1) numbers, so a scheduled text to ${parsed.data.phone} would sit in the queue and never arrive. Tell the owner honestly; voice calls, email, and WhatsApp still work internationally.`
        };
      }
      return await scheduleTextTool(businessId, parsed.data);
    }
    // Notification toggles from the texting surface, ENABLE-ONLY here: the
    // SMS Coworker serves customers and staff with the same agent, so a
    // prompt-injected customer must never be able to silence the owner's
    // alerts (see rowboat-gates.ts). The shared core owns the whitelist and
    // the enable-only refusal wording.
    case "update_notification_preferences": {
      const parsed = updateNotificationPreferencesArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      const result = await applyNotificationPreferenceToggles(businessId, parsed.data, {
        enableOnly: true
      });
      if (!result.ok) return result;
      return {
        ok: true,
        data: {
          ...result.data,
          note: "Confirm to the teammate exactly which alerts were turned on."
        }
      };
    }
    case "document_share": {
      const parsed = documentShareArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return shareDocumentTool(
        businessId,
        {
          documentRef: parsed.data.document,
          ...(parsed.data.phone ? { phone: parsed.data.phone } : {}),
          ...(parsed.data.email ? { email: parsed.data.email } : {}),
          ...(parsed.data.message ? { message: parsed.data.message } : {})
        },
        toolSurface(name)
      );
    }
    case "document_update": {
      const parsed = documentUpdateArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return updateDocumentTool(
        businessId,
        { documentRef: parsed.data.document, instruction: parsed.data.instruction },
        toolSurface(name)
      );
    }
    case "document_set_expiration": {
      const parsed = documentSetExpirationArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return setDocumentExpirationTool(
        businessId,
        { documentRef: parsed.data.document, expiresAt: parsed.data.expiresAt ?? null },
        toolSurface(name)
      );
    }
    case "document_request_signature": {
      const parsed = documentRequestSignatureArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return requestDocumentSignatureTool(
        businessId,
        {
          documentRef: parsed.data.document,
          signerName: parsed.data.signerName,
          ...(parsed.data.phone ? { phone: parsed.data.phone } : {}),
          ...(parsed.data.email ? { email: parsed.data.email } : {}),
          ...(parsed.data.message ? { message: parsed.data.message } : {})
        },
        toolSurface(name)
      );
    }
    case "capture_lead": {
      const parsed = captureLeadArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return captureWebchatLead(businessId, parsed.data);
    }
    case "calendar_find_slots": {
      const parsed = findSlotsArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      const found = await findCalendarSlots(businessId, parsed.data);
      if (toolSurface(name) !== "sms") return found;
      const store = smsSlotStoreFromClient(await createSupabaseServiceClient());
      return rememberSmsOfferedSlots(store, businessId, found);
    }
    case "calendar_search_events": {
      const parsed = searchEventsArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return searchCalendarEventsTool(businessId, parsed.data, {
        audience: toolSurface(name) === "dashboard" ? "owner" : "customer"
      });
    }
    case "calendar_book_appointment": {
      const parsed = bookAppointmentArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      // No caller context on the webhook path, the model must supply any
      // attendee phone explicitly. Guidance is scoped to the two details
      // where availability/escalation framing is TRUE: a generic book
      // failure and a missing calendar. Other failures (invalid_window,
      // Calendly link modes, ...) are not slot conflicts, telling the model
      // "the time was taken" would send it retry-looping the same mistake.
      // The unassigned-booking owner alert fires only from CUSTOMER-facing
      // surfaces (texting/webchat twins), a dashboard_ booking is the
      // owner's own action.
      const bookSurface = toolSurface(name);
      const { slotId, ...bookArgs } = parsed.data;
      let slotEvents = null;
      let smsStore: ReturnType<typeof smsSlotStoreFromClient> | null = null;
      if (bookSurface === "sms") {
        smsStore = smsSlotStoreFromClient(await createSupabaseServiceClient());
        slotEvents = await smsSlotEventsForBooking(smsStore, {
          businessId,
          attendeePhone: bookArgs.attendeePhone
        });
      }
      let booked = await bookCalendarAppointment(
        businessId,
        bookArgs,
        null,
        bookSurface === "dashboard"
          ? {}
          : {
              alertSurface: bookSurface,
              ...(slotEvents ? { slotGuard: { events: slotEvents, slotId } } : {})
            }
      );
      // A failed book that returns other open times is a new offer. Without
      // this, the texter can pick one of those times and the guard still
      // only knows the earlier menu. Pass the attendee phone so the offer
      // lands on this texter's log even while another conversation is
      // processing at the same time.
      if (smsStore)
        booked = await rememberSmsOfferedSlots(smsStore, businessId, booked, new Date(), bookArgs.attendeePhone);
      if (
        !booked.ok &&
        (booked.detail === "calendar_book_failed" || booked.detail === "calendar_not_connected")
      ) {
        return { ...booked, message: bookFailureGuidance(name, booked.detail) };
      }
      return booked;
    }
    case "calendar_reschedule_appointment": {
      const parsed = rescheduleAppointmentArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      const rescheduled = await rescheduleCalendarAppointment(businessId, parsed.data, null);
      if (!rescheduled.ok && rescheduled.detail) {
        const message = lifecycleFailureGuidance(rescheduled.detail, "reschedule");
        if (message) return { ...rescheduled, message };
      }
      // Calendly cannot move an event on the invitee's behalf: the tool
      // returns the invitee's own reschedule link. Without this steering the
      // model would confirm a new time that does not exist yet.
      if (rescheduled.ok && rescheduled.detail === "reschedule_link_created") {
        return {
          ...rescheduled,
          message:
            "The appointment has NOT been moved yet. Send the customer the rescheduleLink " +
            "so they pick the new time themselves, the SAME appointment gets updated when " +
            "they finish. Never state the reschedule is done or confirm a new time."
        };
      }
      return rescheduled;
    }
    case "calendar_cancel_appointment": {
      const parsed = cancelAppointmentArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      const canceled = await cancelCalendarAppointment(businessId, parsed.data, null);
      if (!canceled.ok && canceled.detail) {
        const message = lifecycleFailureGuidance(canceled.detail, "cancel");
        if (message) return { ...canceled, message };
      }
      return canceled;
    }
    case "calendar_join_waitlist": {
      const parsed = joinWaitlistArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      // The core carries its own model-facing guidance on every failure
      // detail (phone_required / waitlist_disabled / waitlist_failed).
      return joinCalendarWaitlist(businessId, parsed.data, null);
    }
    case "notify_team": {
      const parsed = notifyTeamArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      // Normalize the model-supplied phone before it is stored or
      // dispatched: contact-owner routing and the needs-human transport
      // dedupe compare it against worker-normalized E.164 values, and the
      // model sometimes writes "612-708-7408" shapes (Bugbot, PR #1115).
      // An uncoercible value passes through raw rather than being dropped.
      const rawCustomerPhone = parsed.data.customerPhone ?? null;
      const customerPhone = rawCustomerPhone
        ? (coerceOwnerPhoneToE164(rawCustomerPhone) ?? rawCustomerPhone)
        : null;
      // Dashboard log row first, so the request is visible even if every
      // notification channel is disabled or fails (mirrors the voice twin).
      const logId = randomUUID();
      const logPayload = {
        source: "sms_tool_notify_team",
        message: parsed.data.message,
        customerName: parsed.data.customerName ?? null,
        customerPhone
      };
      await insertCoworkerLog({
        id: logId,
        business_id: businessId,
        task_type: "sms",
        status: "urgent_alert",
        log_payload: logPayload
      });
      const who = parsed.data.customerName
        ? `${parsed.data.customerName}${customerPhone ? ` (${customerPhone})` : ""}`
        : customerPhone ?? "a texter";
      let notified = false;
      try {
        const { results } = await dispatchUrgentNotification({
          businessId,
          // This alert is ABOUT this texter, so it goes to whichever
          // teammate owns them. When NOBODY owns them it goes to the
          // teammates who cover this lead type, and only then to the business
          // owner: a lead asking for a human is exactly the case where
          // reaching one person and stopping is the wrong answer.
          contactE164: customerPhone,
          leadTag: parsed.data.leadType ?? null,
          // Labels the claimable broadcast, so "which lead did you mean?"
          // can name them rather than reading back a phone number.
          leadLabel: parsed.data.customerName ?? null,
          summary: truncateAtWord(`Texter follow-up needed: ${parsed.data.message}`, 200),
          kind: "sms_team_notify",
          payload: { logId, ...logPayload },
          emailSubject: `Follow up with ${who}`,
          emailBody:
            `Your texting coworker was messaging with ${who} and promised the team ` +
            `would follow up.\n\nRequest: ${parsed.data.message}`,
          // No claim affordance here: only a TEAM BROADCAST records a row for
          // a "1" to attach to, and this caller cannot know whether the
          // dispatcher will broadcast or fall back to the owner. Inviting a
          // digit on an owner-addressed alert would send it to an unrelated
          // live offer, which is the failure this whole change removes. The
          // dispatcher appends the line itself when the row exists.
          smsBody: truncateAtWord(`[Coworker] Follow up with ${who}: ${parsed.data.message}`, 640)
        });
        notified = results.some((r) => r.status === "sent");
      } catch (err) {
        // The dashboard log row is already written; report the degraded
        // state truthfully so the model doesn't tell the texter the team
        // was reached when no channel delivered.
        logger.warn("rowboat/tool-call: notify_team dispatch failed", {
          businessId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return { ok: true, data: { logId, notified } };
    }
    case "send_email": {
      const parsed = sendEmailArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      const ccEmails = normalizeRecipients(parsed.data.cc);
      const bccEmails = normalizeRecipients(parsed.data.bcc);
      const result = await sendCoworkerEmail(businessId, {
        toEmail: parsed.data.toEmail,
        subject: parsed.data.subject,
        bodyText: parsed.data.bodyText,
        ccEmails,
        bccEmails,
        ...(parsed.data.fromAccount ? { fromAccount: parsed.data.fromAccount } : {})
      });
      if (!result.ok) {
        return { ok: false, detail: result.detail };
      }
      await recordOutboundAssistantEmail({
        businessId,
        toEmail: parsed.data.toEmail,
        subject: parsed.data.subject,
        bodyText: parsed.data.bodyText,
        source: "sms_assistant",
        fromEmail: result.fromEmail,
        providerMessageId: result.messageId,
        ccEmails,
        bccEmails
      });
      return {
        ok: true,
        data: { messageId: result.messageId, provider: result.provider, fromEmail: result.fromEmail }
      };
    }
    case "generate_image": {
      // Two surfaces, one base key: the dashboard twin returns an inline
      // image URL; the texting tool delivers straight to the texter as MMS.
      if (name.startsWith("dashboard_")) {
        const parsed = dashboardGenerateImageArgsSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return generateImageForDashboard(businessId, parsed.data.prompt, {
          aspectRatio: normalizeAspectRatio(parsed.data.aspectRatio),
          ...(parsed.data.inputImageUrl ? { inputImageRef: parsed.data.inputImageUrl } : {})
        });
      }
      const parsed = smsGenerateImageArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      return generateImageForSms(businessId, parsed.data.prompt, parsed.data.phone, {
        ...(parsed.data.caption !== undefined ? { caption: parsed.data.caption } : {}),
        ...(parsed.data.inputImageRef ? { inputImageRef: parsed.data.inputImageRef } : {})
      });
    }
    case "send_whatsapp": {
      const parsed = sendSmsArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      // Same gate as send_sms: a flagged contact or a DNC tag is never
      // messaged, and a lookup error fails closed.
      const dnc = await checkDoNotContactByPhone(businessId, parsed.data.toE164);
      if (!dnc.ok) {
        logger.error("rowboat/tool-call: do-not-contact check failed; refusing (fail closed)", {
          businessId,
          error: dnc.error
        });
        return { ok: false, detail: "do_not_contact_check_failed" };
      }
      if (dnc.blocked) {
        return { ok: false, detail: "do_not_contact" };
      }
      const delivered = await deliverWhatsApp({
        businessId,
        to: parsed.data.toE164,
        text: parsed.data.body,
        audience: "contact"
      });
      if (!delivered.ok) {
        if (delivered.reason === "not_connected") {
          return {
            ok: false,
            detail: "whatsapp_not_connected",
            message:
              "WhatsApp is not connected. Point the owner to Integrations to connect WhatsApp Business."
          };
        }
        if (delivered.reason === "connection_inactive") {
          return {
            ok: false,
            detail: "whatsapp_connection_inactive",
            message:
              "The WhatsApp connection is inactive or expired. Point the owner to Integrations to reconnect WhatsApp Business."
          };
        }
        if (delivered.reason === "template_not_approved") {
          return {
            ok: false,
            detail: "whatsapp_window_closed",
            message:
              "The recipient has not messaged on WhatsApp in the last 24 hours and the message template is still in Meta review. Offer to text them with send_sms instead."
          };
        }
        return { ok: false, detail: "whatsapp_send_failed" };
      }
      return {
        ok: true,
        data: { messageId: delivered.messageId, toE164: parsed.data.toE164, via: delivered.via }
      };
    }
    case "send_sms": {
      const parsed = sendSmsArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { ok: false, detail: `invalid_args:${parsed.error.issues[0]?.message}` };
      }
      // Non-NANP destination: guaranteed to die at Telnyx (long codes are
      // domestic-only, error 40309), so refuse before the attempt with the
      // real story and the working alternative. Without this the model saw a
      // bare sms_send_failed and told the owner to "check that your
      // international number is enabled to receive standard SMS" (KYP Ads,
      // Jul 30 2026) instead of recommending WhatsApp.
      if (smsReachability(parsed.data.toE164) !== "nanp") {
        return {
          ok: false,
          detail: "sms_unreachable_destination",
          message:
            "Our texting numbers can only deliver SMS to US and Canada (+1) numbers, so this text will never arrive and no account or number setting changes that. Recommend WhatsApp for this number instead: offer to send it with send_whatsapp if WhatsApp is connected, otherwise point the owner to Integrations to connect WhatsApp Business. Voice calls, email, and dashboard alerts still work internationally."
        };
      }
      // STOP-list gate (fail closed, matching the Edge send paths).
      const optOut = await checkSmsOptOut(businessId, parsed.data.toE164);
      if (!optOut.ok) {
        logger.error("rowboat/tool-call: opt-out check failed; refusing (fail closed)", {
          businessId,
          error: optOut.error
        });
        return { ok: false, detail: "opt_out_check_failed" };
      }
      if (optOut.optedOut) {
        return { ok: false, detail: "recipient_opted_out" };
      }
      // Do-not-contact flag OR DNC tag, right after the opt-out check. A
      // lookup error fails closed.
      const dnc = await checkDoNotContactByPhone(businessId, parsed.data.toE164);
      if (!dnc.ok) {
        logger.error("rowboat/tool-call: do-not-contact check failed; refusing (fail closed)", {
          businessId,
          error: dnc.error
        });
        return { ok: false, detail: "do_not_contact_check_failed" };
      }
      if (dnc.blocked) {
        return { ok: false, detail: "do_not_contact" };
      }
      // Assistant → customer message: eligible tenants go RCS-first w/ SMS fallback.
      const config = await getTelnyxMessagingForBusiness(businessId, undefined, {
        resolveRcs: true
      });
      try {
        const { id: messageId, channel } = await sendTelnyxSms(
          config,
          parsed.data.toE164,
          parsed.data.body,
          {
            meterBusinessId: businessId
          }
        );
        // Best-effort durable log so the text renders in the dashboard Text
        // history like every other outbound path. These sends used to be
        // invisible platform-side (metered but never logged), diagnosing the
        // KYP Ads "didn't receive anything" test texts required the Telnyx
        // portal. A failed insert must not fail the tool call, the SMS
        // already went out.
        try {
          const db = await createSupabaseServiceClient();
          const { error: logErr } = await db.from("sms_outbound_log").insert({
            business_id: businessId,
            to_e164: parsed.data.toE164,
            from_e164: config.fromE164 ?? null,
            body: parsed.data.body,
            source: "dashboard_chat",
            run_id: null,
            flow_id: null,
            telnyx_message_id: messageId,
            channel
          });
          if (logErr) throw new Error(logErr.message);
        } catch (logErr) {
          logger.error("rowboat/tool-call: sms outbound log insert failed", {
            businessId,
            error: logErr instanceof Error ? logErr.message : String(logErr)
          });
        }
        return { ok: true, data: { messageId, toE164: parsed.data.toE164 } };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const isQuota = /Monthly SMS limit|SMS quota blocked|throttled/i.test(message);
        logger.warn("rowboat/tool-call: sms send failed", { businessId, error: message });
        return { ok: false, detail: isQuota ? "sms_quota_blocked" : "sms_send_failed" };
      }
    }
    /* v8 ignore next 3 -- unreachable: TOOL_GATES allowlists every name before dispatch. */
    default:
      return { ok: false, detail: "unknown_tool" };
  }
}

/**
 * What the model is told when an edit/undo tool is disabled. The generic
 * tool_disabled line says "tell them plainly", but an edit refusal needs
 * the two facts in the reply itself: the edit did not go through and was
 * not applied, and the next step (the dashboard editor, or the toggle).
 * Never a "platform limitation": the toggle is the owner's own setting.
 */
const EDIT_TOOL_DISABLED_MESSAGE =
  "The edit did not go through and was not applied: the owner turned off " +
  "Settings → Coworker tools → Edit automations. Tell the owner plainly, " +
  "and that they can make the change directly at /dashboard/aiflows or turn " +
  "the toggle back on.";

/**
 * What the model is told when the edit/undo tool is enabled but the
 * turn's initiator may not use it. Same honest shape as the toggle-off
 * refusal (the edit did not go through, was not applied, next step),
 * with the real reason instead: the inline path offers these tools only
 * when editAiflowEnabled && canManageAiflows, and the dashboard chat
 * job for this turn was started by a teammate without the
 * manage_aiflows role. Never a "platform limitation": the role bar is
 * the same one /api/aiflows/[id] enforces.
 */
const EDIT_TOOL_ROLE_MESSAGE =
  "The edit did not go through and was not applied: editing automations " +
  "from dashboard chat needs a manager or owner role, and this chat was " +
  "started by a teammate without that access. Tell the owner plainly, " +
  "and that they can make the change directly at /dashboard/aiflows or " +
  "ask a manager or the owner to make it.";

/**
 * What the model is told when the edit/undo tool is enabled but the
 * in-flight job lookup could not confirm the turn may use it: no job, a
 * NULL bit, several jobs in flight, a stale claim, or a read error.
 * Same honest shape as the role refusal (the edit did not go through,
 * was not applied, next step), but it claims no missing role: none of
 * these reasons says anything about who started the chat, so the next
 * step is to try again, not to find a manager.
 */
const EDIT_TOOL_UNCONFIRMED_MESSAGE =
  "The edit did not go through and was not applied: I couldn't confirm " +
  "permission for this chat, so I can't tell whether editing automations " +
  "is allowed from here. Please try again, and if it keeps happening, " +
  "make the change directly at /dashboard/aiflows.";

export async function POST(request: Request) {
  const jwt = request.headers.get("x-signature-jwt") ?? "";
  const claims = await resolveRowboatWebhookClaims(jwt);
  if (!claims) {
    return NextResponse.json({ ok: false, detail: "unauthorized" }, { status: 401 });
  }

  const rawBody = await request.json().catch(() => null);
  const body = bodySchema.safeParse(rawBody);
  if (!body.success) {
    return NextResponse.json({ ok: false, detail: "invalid_body" });
  }

  // The JWT binds the signature to this exact payload: bodyHash covers the
  // content string and requestId must match the signed claim, so a token
  // cannot be replayed against a different tool call within its 5-minute
  // validity window.
  const contentHash = crypto.createHash("sha256").update(body.data.content, "utf8").digest("hex");
  if (contentHash !== claims.bodyHash || body.data.requestId !== claims.requestId) {
    return NextResponse.json({ ok: false, detail: "unauthorized" }, { status: 401 });
  }

  // The JWT's projectId is `business_configs.rowboat_project_id`, which can be
  // re-pointed, so map it to the OWNING business before gating/dispatching tools
  // (the same resolver JWT verification used to pick the secret). Using the raw
  // projectId here would run a re-pointed tenant's tools against the wrong UUID.
  let businessId: string;
  try {
    businessId = await resolveBusinessIdForRowboatProject(claims.projectId);
  } catch (err) {
    logger.warn("rowboat/tool-call: project resolve failed", {
      projectId: claims.projectId,
      error: err instanceof Error ? err.message : String(err)
    });
    return NextResponse.json({ ok: false, detail: "invalid_project" });
  }
  if (!z.string().uuid().safeParse(businessId).success) {
    return NextResponse.json({ ok: false, detail: "invalid_project" });
  }

  let name = "";
  let args: unknown = {};
  try {
    const content = contentSchema.parse(JSON.parse(body.data.content));
    name = content.toolCall.function.name;
    args = JSON.parse(content.toolCall.function.arguments || "{}");
  } catch {
    return NextResponse.json({ ok: false, detail: "invalid_tool_call" });
  }

  // TOOL_GATES doubles as the allowlist: every dispatchable name has a
  // toggle, and anything else is rejected before reaching a handler.
  const gate = TOOL_GATES[name];
  if (!gate) {
    return NextResponse.json({ ok: false, detail: "unknown_tool" });
  }
  const enabled = await isAgentToolEnabled(businessId, gate.agentKey, gate.toolKey);
  if (!enabled) {
    logger.info("rowboat/tool-call: tool disabled", { businessId, tool: name });
    return NextResponse.json({
      ok: false,
      detail: "tool_disabled",
      message:
        name === "dashboard_edit_aiflow" || name === "dashboard_undo_aiflow_edit"
          ? EDIT_TOOL_DISABLED_MESSAGE
          : "The owner turned this tool off under Settings → Coworker tools. Tell them plainly instead of pretending it worked."
    });
  }

  // Role bar for the two dashboard edit tools (PR #2302 rework round 1,
  // reason split round 4): the toggle above is only half the inline gate.
  // Inline offers edit_aiflow / undo_aiflow_edit only when
  // editAiflowEnabled && canManageAiflows, so the worker path must refuse
  // a turn whose initiating caller lacks manage_aiflows, even with the
  // toggle on. The bit lives on the in-flight dashboard chat job
  // (snapshotted at enqueue from callerRole).
  //
  // Job-scoped lookup: the rowboat fork sends the in-flight job id as
  // `jobId` in the POST body and in the JWT claims, only when the turn
  // has one. The body value is trusted only when it matches the signed
  // claim (bodyHash covers the content string, not jobId, so the claim
  // is the authentic copy); a missing, mismatched, or unverified id
  // is ignored and the gate falls back to the business-level lookup,
  // so the request behaves exactly as before the fork shipped. When
  // the verified id names a fresh processing job for this business,
  // the gate resolves against that one row, so two overlapping worker
  // chats in one business no longer collapse into multiple_jobs.
  // Toggle-off still refuses above, before this check runs.
  // Only a false bit gets the role copy: the other refusals say nothing
  // about who started the chat, so they get honest fail-closed copy
  // ("couldn't confirm permission, please try again") instead.
  if (name === "dashboard_edit_aiflow" || name === "dashboard_undo_aiflow_edit") {
    const verifiedJobId =
      body.data.jobId && claims.jobId && body.data.jobId === claims.jobId
        ? body.data.jobId
        : undefined;
    if (body.data.jobId && !verifiedJobId) {
      logger.warn("rowboat/tool-call: unverified jobId ignored, using business-level gate", {
        businessId,
        tool: name
      });
    }
    const gate = verifiedJobId
      ? await checkInFlightChatJobEditGate(businessId, undefined, { jobId: verifiedJobId })
      : await checkInFlightChatJobEditGate(businessId);
    if (!gate.allowed) {
      logger.info("rowboat/tool-call: edit tool refused", {
        businessId,
        tool: name,
        reason: gate.reason
      });
      return NextResponse.json({
        ok: false,
        detail: "tool_disabled",
        message:
          gate.reason === "role" ? EDIT_TOOL_ROLE_MESSAGE : EDIT_TOOL_UNCONFIRMED_MESSAGE
      });
    }
  }

  try {
    const result = await dispatch(businessId, name, args);
    logger.info("rowboat/tool-call: dispatched", {
      businessId,
      tool: name,
      ok: result.ok,
      detail: result.detail
    });
    return NextResponse.json(result);
  } catch (err) {
    logger.warn("rowboat/tool-call: handler failed", {
      businessId,
      tool: name,
      error: err instanceof Error ? err.message : String(err)
    });
    return NextResponse.json({ ok: false, detail: "internal_error" });
  }
}
