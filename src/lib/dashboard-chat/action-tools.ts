/**
 * Dashboard-chat INLINE action tools, send_sms + calendar lifecycle.
 *
 * The worker-path dashboard coworker (Rowboat `OwnerCoworker`) has had
 * `send_sms` and the `dashboard_calendar_*` tools since launch, fulfilled by
 * /api/rowboat/tool-call. When the INLINE path became primary (PR #612 /
 * #655) it shipped with only creation + knowledge tools, so a healthy inline
 * path silently REMOVED the owner's ability to text and book from chat,
 * James's (KYP Ads) test texts only worked because his turns happened to
 * fall back to the worker. This module gives the inline turn the same
 * actions through the same cores the Rowboat webhook dispatch uses.
 *
 * Design notes:
 *  - Every helper returns a plain JSON payload destined for a Gemini
 *    functionResponse, never throws (a tool blow-up must degrade to an
 *    honest failure the model can relay, not kill the turn).
 *  - send_sms mirrors the voice follow-up adapter's posture: canonicalize
 *    the destination, STOP-list check fails CLOSED, metered send, then a
 *    best-effort `sms_outbound_log` insert (source `dashboard_chat`) so the
 *    text renders in the dashboard Text history, tool sends used to be
 *    invisible platform-side (the only record lived in Telnyx).
 *  - Calendar failures carry the same model-facing guidance strings the
 *    Rowboat dispatch attaches, re-phrased for the owner surface (dashboard
 *    chat talks TO the owner; there is no notify_team here).
 */

import { z } from "zod";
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
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getTelnyxMessagingForBusiness, sendTelnyxSms } from "@/lib/telnyx/messaging";
import { checkSmsOptOut } from "@/lib/sms/opt-outs";
import { scheduleTextTool } from "@/lib/sms/schedule-text";
import { deliverWhatsApp } from "@/lib/whatsapp/deliver";
import { normalizeContactNumber } from "@/lib/telnyx/format";
import { smsReachability } from "@/lib/phone/deliverability";
import { findCalendarSlots, bookCalendarAppointment } from "@/lib/calendar-tools/handlers";
import { searchCalendarEventsTool } from "@/lib/calendar-tools/event-search-all";
import {
  cancelCalendarAppointment,
  rescheduleCalendarAppointment
} from "@/lib/calendar-tools/reschedule";
import { joinCalendarWaitlist } from "@/lib/calendar-tools/waitlist-join";
import { listAiFlows, enqueueAiFlowRun, updateAiFlow } from "@/lib/ai-flows/db";
import {
  undoAiFlowEditTool,
  undoAiflowToolArgsSchema
} from "@/lib/ai-flows/undo-flow-tool";
import {
  listAiFlowsTool,
  runAiFlowTool,
  runAiflowToolArgsSchema
} from "@/lib/ai-flows/manual-run-tool";
import {
  editAiFlowTool,
  editAiflowToolArgsSchema,
  type EditSurfaceKind
} from "@/lib/ai-flows/edit-flow-tool";
import { editAiFlowDefinition } from "@/lib/ai-flows/compile-service";
import { generateImageForDashboard, normalizeAspectRatio } from "@/lib/image-tools/handlers";
import { recordInteractionAndIncrement } from "@/lib/customer-memory/db";
import { flagContactSpam } from "@/lib/customer-tools/flag-spam";
import { setContactTextingMode } from "@/lib/customer-tools/reply-mode";
import { manageEmployee } from "@/lib/employees/manage-tool";
import {
  applyNotificationPreferenceToggles,
  NOTIFICATION_TOGGLE_KEYS
} from "@/lib/notifications/preferences-tool";
import type { GeminiFunctionDeclaration } from "@/lib/gemini-chat";
import { logger } from "@/lib/logger";
import { OWNER_SURFACES } from "@/lib/owner-surfaces/registry";
import { runClaimLead, type ClaimActor } from "@/lib/leads/claim-tool";
import {
  knowledgeConflictActorKey,
  resolveKnowledgeConflictFromChat
} from "@/lib/knowledge-contradictions/chat-resolve";
import { listOpenConflicts } from "@/lib/knowledge-contradictions/store";

/** Tool names as declared to the inline Gemini call (base keys, no prefix). */
export const ACTION_TOOL_NAMES = [
  "send_sms",
  "send_whatsapp",
  "schedule_text",
  "calendar_find_slots",
  "calendar_search_events",
  "calendar_book_appointment",
  "calendar_reschedule_appointment",
  "calendar_cancel_appointment",
  "calendar_join_waitlist",
  "list_aiflows",
  "run_aiflow",
  "edit_aiflow",
  "undo_aiflow_edit",
  "generate_image",
  "update_notification_preferences",
  "flag_contact_spam",
  "set_contact_reply_mode",
  "claim_lead",
  "manage_employee",
  "custom_table_list",
  "custom_table_find_rows",
  "custom_table_history",
  "custom_table_add_row",
  "custom_table_update_row",
  "custom_table_delete_row",
  "custom_table_undo",
  "custom_table_create",
  "custom_table_update_schema",
  "custom_table_delete",
  "custom_table_restore",
  "resolve_knowledge_conflict"
] as const;

export type ActionToolName = (typeof ACTION_TOOL_NAMES)[number];

export function isActionToolName(name: string): name is ActionToolName {
  return (ACTION_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * Settings → Coworker tools gate state for the action tools (dashboard
 * agent). The chat route reads the toggles once per turn, same pattern as
 * `emailToolEnabled` / `knowledgeToolEnabled`, and tools that are OFF are
 * never even declared to the model. `list_aiflows` and `run_aiflow` share
 * the single `run_aiflow` Settings toggle (listing exists to serve running).
 */
export type ActionToolGates = {
  send_sms: boolean;
  send_whatsapp: boolean;
  /**
   * Queue ONE later text per contact through the shared `scheduled_sms`
   * queue (the same core the texting coworker got in #1728; rows carry
   * created_by 'sms_coworker' and show on the Text history page where the
   * owner can cancel them). Deferred send_sms, so it rides surfaces the
   * same way send_sms does; the customer-facing email coworker and web
   * chat deliberately never hold it (unverified correspondents must not
   * queue texts, the same posture that keeps send_sms off those surfaces).
   */
  schedule_text: boolean;
  calendar_find_slots: boolean;
  calendar_search_events: boolean;
  calendar_book_appointment: boolean;
  calendar_reschedule_appointment: boolean;
  calendar_cancel_appointment: boolean;
  /**
   * Cancellation waitlist: put a customer in line for an earlier slot; a
   * freed slot texts them an offer (waitlist-fill core). Same registry
   * toggle as the Rowboat dashboard_ twin.
   */
  calendar_join_waitlist: boolean;
  list_aiflows: boolean;
  run_aiflow: boolean;
  /**
   * `edit_aiflow` applies a validated in-place edit to a LIVE automation
   * (no builder-review step), so it carries its own Settings toggle ("Edit
   * automations") separate from run_aiflow.
   */
  edit_aiflow: boolean;
  /**
   * Put back the definition the last edit replaced. Shares the `edit_aiflow`
   * Settings toggle rather than carrying its own (the same way list_aiflows
   * shares run_aiflow's): a surface allowed to rewrite a live automation
   * must always be allowed to take that rewrite back, and a toggle that
   * could disable only the undo would be a footgun with no use case.
   */
  undo_aiflow_edit: boolean;
  /**
   * The dashboard `generate_image` Settings toggle. The Rowboat
   * OwnerCoworker has had `dashboard_generate_image` since the tool
   * shipped, but the INLINE primary path never declared it, so a healthy
   * inline path told owners "I don't have an image creation tool" (Truly
   * Insurance, Jul 16 2026) while only worker-fallback turns could
   * generate. Same parity gap this module exists to close for send_sms.
   */
  generate_image: boolean;
  /**
   * Settings toggle AND the caller's manage_settings role (manager+),
   * computed per turn by the chat route, a staff-role teammate never even
   * sees this tool declared. INLINE-ONLY by design: the Rowboat fallback
   * carries no caller role, so it gets no dashboard_ twin.
   */
  update_notification_preferences: boolean;
  /**
   * Owner declared a lead spam: opt-out suppression + pending-run cancels +
   * contact tag through the shared core (customer-tools/flag-spam.ts).
   * INLINE-ONLY by design, declared solely on the owner-verified surfaces
   * (dashboard chat, owner-SMS operator turn); the customer-facing Rowboat
   * texting coworker must never hold an irreversible suppression tool. On
   * dashboard chat the gate also requires the caller's manage_settings role
   * (same bar as /api/dashboard/sms-optouts, the suppression cannot be
   * undone from the platform); the owner-SMS surface is the verified owner.
   */
  flag_contact_spam: boolean;
  /**
   * "Stop texting X" / "resume texting X": sms_reply_mode suppress/auto +
   * pending-run cancels through the shared core
   * (customer-tools/reply-mode.ts). The REVERSIBLE sibling of
   * flag_contact_spam, added after the Chris Gregoris incident (Jul 24
   * 2026) where the spam block was the only tool that could stop
   * follow-ups. Inline-only like the other contact tools; needs no
   * manage_settings (the dashboard thread's reply-mode toggle is
   * operate_messages-level).
   */
  set_contact_reply_mode: boolean;
  /**
   * Assign an unowned lead. Staff may claim only for themselves. Owners
   * and managers may name a teammate. Inline-only: the Rowboat fallback
   * has no verified caller, so it must not hold this tool.
   */
  claim_lead: boolean;
  /**
   * Roster CRUD: add a teammate, edit them, deactivate them, and set the
   * three lead-availability switches. Inline-only on verified owner surfaces
   * (dashboard chat, owner-SMS operator turn) plus MCP; the customer-facing
   * texting coworker must never be able to put someone on the roster that
   * receives leads. On dashboard chat the gate also requires manage_settings,
   * the same bar the Employees page itself enforces.
   */
  manage_employee: boolean;
  /**
   * Custom tables. Ten names over three toggles, matching the Settings
   * page and the Rowboat gates: reads, row writes, and schema work are the
   * three questions an owner has an opinion about.
   */
  custom_table_list: boolean;
  custom_table_find_rows: boolean;
  custom_table_history: boolean;
  custom_table_add_row: boolean;
  custom_table_update_row: boolean;
  custom_table_delete_row: boolean;
  custom_table_undo: boolean;
  custom_table_create: boolean;
  custom_table_update_schema: boolean;
  custom_table_delete: boolean;
  custom_table_restore: boolean;
  /**
   * Confirm a disputed business fact from chat ("it is $150/week").
   * Rides the `update_business_knowledge` Settings toggle AND the
   * caller's owner role, computed per turn by the chat route: a manager
   * or staff speaker never even sees this tool declared, and the core
   * refuses them again at call time. INLINE-ONLY by design: the Rowboat
   * fallback carries no caller role, so it gets no dashboard_ twin (see
   * chat-resolve.ts). The undo rides the same gate, a surface that can
   * confirm a value must be able to take the confirmation back.
   */
  resolve_knowledge_conflict: boolean;
};

// Every clock time in an outbound body carries a named timezone (KYP/Ayanna
// Jul 20 2026: a "3:00 PM" confirmation with no timezone went to a
// Central-time lead about an Eastern-time call, a plausible no-show cause).
const OUTBOUND_TIMEZONE_RULE =
  ' If the body mentions a clock time, always name the timezone (e.g. "1:00 PM Eastern", never a bare "1:00 PM"), and when the recipient is known to be in a different timezone, give the time in THEIR timezone too.';

// Outbound-first recipients must exist as contacts (KYP/Ayanna: a number the
// owner texted twice had no contact row, so the assistant later denied any
// record of her). Optional, the send never depends on it.
const CONTACT_NAME_PARAM = {
  type: "string",
  description:
    "The recipient's name, when the owner mentioned one, files them as a contact so the send is never to an invisible number. An existing contact's name is never overwritten."
} as const;

const SEND_SMS_DECLARATION: GeminiFunctionDeclaration = {
  name: "send_sms",
  description:
    "Send a text message from the business number to any phone number. Use ONLY when the owner explicitly asks, in this conversation, for a text to be sent. Never invent recipients or bodies, send exactly what the owner asked for, and when re-sending after a delivery complaint, send the SAME intended message again (never your own previous chat reply). After the tool returns, tell the owner the exact body that was sent." +
    OUTBOUND_TIMEZONE_RULE,
  parameters: {
    type: "object",
    properties: {
      toE164: {
        type: "string",
        description: "Recipient phone in E.164, e.g. +15551234567."
      },
      body: {
        type: "string",
        description: "Plain-text message body, at most 1600 characters."
      },
      contactName: CONTACT_NAME_PARAM
    },
    required: ["toE164", "body"]
  }
};

const SEND_WHATSAPP_DECLARATION: GeminiFunctionDeclaration = {
  name: "send_whatsapp",
  description:
    "Send a WhatsApp message from the business's connected WhatsApp number to any phone number. Use ONLY when the owner explicitly asks, in this conversation, for a WHATSAPP message (texting is send_sms). Never invent recipients or bodies. If the recipient hasn't messaged the business on WhatsApp in the last 24 hours, the message is delivered through an approved template; the tool result says which. After the tool returns, tell the owner the exact body that was sent." +
    OUTBOUND_TIMEZONE_RULE,
  parameters: {
    type: "object",
    properties: {
      toE164: {
        type: "string",
        description: "Recipient phone in E.164, e.g. +15551234567."
      },
      body: {
        type: "string",
        description: "Plain-text message body, at most 1600 characters."
      },
      contactName: CONTACT_NAME_PARAM
    },
    required: ["toE164", "body"]
  }
};

const SCHEDULE_TEXT_DECLARATION: GeminiFunctionDeclaration = {
  name: "schedule_text",
  description:
    "Queue ONE text message to send later from the business number (a real SMS goes out at that time; it appears on the Text history page where it can be canceled). Use when the owner asks for a text at a future time; for right now use send_sms. Only one AI-queued pending text can exist per recipient: scheduling again MOVES that one (the result names the time it replaced). Say a later text is set ONLY after this returns ok, quoting the result's sendAtLocal. If it returns automatic_reminder_exists, an automation already texts this contact before their booked call; tell the owner and only re-call with confirmed true if they still want it. action cancel drops the pending queued text." +
    OUTBOUND_TIMEZONE_RULE,
  parameters: {
    type: "object",
    properties: {
      phone: {
        type: "string",
        description: "Recipient phone in E.164, e.g. +15551234567."
      },
      action: {
        type: "string",
        description: 'schedule (default) or cancel.'
      },
      sendAtIso: {
        type: "string",
        description:
          "When to send, ISO 8601 WITH a timezone offset (e.g. 2026-08-31T18:30:00-04:00). Required for schedule."
      },
      text: {
        type: "string",
        description: "Plain-text message body, at most 1600 characters. Required for schedule."
      },
      confirmed: {
        type: "boolean",
        description:
          "Pass true ONLY after the owner re-confirms despite an automatic_reminder_exists result."
      },
      contactName: CONTACT_NAME_PARAM
    },
    required: ["phone"]
  }
};

const FIND_SLOTS_DECLARATION: GeminiFunctionDeclaration = {
  name: "calendar_find_slots",
  description:
    "Find up to 3 free time ranges on the owner's connected calendar. Use when the owner asks about availability. Times are ISO 8601 with timezone offsets.",
  parameters: {
    type: "object",
    properties: {
      purpose: {
        type: "string",
        description:
          "What the appointment is for. When a meeting lists staff or equipment, pass that meeting's exact name."
      },
      meetingTypeId: {
        type: "string",
        description: "Booking-page meeting id, when the owner names one that lists staff or equipment."
      },
      earliest: { type: "string", description: "Earliest acceptable start, ISO 8601 (optional)." },
      latest: { type: "string", description: "Latest acceptable end, ISO 8601 (optional)." },
      durationMinutes: {
        type: "number",
        description: "Appointment length in minutes (default 30)."
      },
      timezone: { type: "string", description: "IANA timezone for interpreting times (optional)." }
    },
    required: []
  }
};

const SEARCH_EVENTS_DAYS_PARAM = {
  type: "number",
  description:
    "How many days ahead to search. Defaults to the Book up to setting, or 14 when that is not set. Cannot exceed that window or 60."
} as const;

const SEARCH_EVENTS_EMAIL_PARAM = {
  type: "string",
  description: "Attendee email to match exactly."
} as const;

const SEARCH_EVENTS_PHONE_PARAM = {
  type: "string",
  description: "Phone number to match in the title, description, or location. Formatting is fine."
} as const;

const SEARCH_EVENTS_NAME_PARAM = {
  type: "string",
  description:
    "Name to match as whole words in the event title or attendee names. Spacing, capitalization, and accents do not matter. On a customer channel a Latin name must be at least 3 letters."
} as const;

const SEARCH_EVENTS_DECLARATION: GeminiFunctionDeclaration = {
  name: "calendar_search_events",
  description:
    "Find upcoming events on every calendar this business reads, not only the primary calendar. Pass an attendee email, a phone number, a name, or any combination. A name matches whole words in the event title or an attendee name. A phone matches the title, description, or location. days defaults to the Book up to setting on Bookings, or 14 when that is not set, and cannot exceed that window or 60. Returns title, start, end, attendee names and emails, and which calendar. If incomplete is true, a calendar could not be read, so an empty list is not proof the person is free.",
  parameters: {
    type: "object",
    properties: {
      email: SEARCH_EVENTS_EMAIL_PARAM,
      phone: SEARCH_EVENTS_PHONE_PARAM,
      name: SEARCH_EVENTS_NAME_PARAM,
      days: SEARCH_EVENTS_DAYS_PARAM
    },
    required: []
  }
};

/** Email and a non-owner speaker may only search the person they are helping. */
const CUSTOMER_SEARCH_EVENTS_DECLARATION: GeminiFunctionDeclaration = {
  name: "calendar_search_events",
  description:
    "Find upcoming events for one person on every calendar this business reads, not only the primary calendar. Pass their email, phone, or name. Any one of those is enough. A name matches whole words in the event title or an attendee name. A Latin name must be at least 3 letters, and a one-letter word is never enough. A phone matches the title, description, or location. Other people on the event are left off the result. days defaults to the Book up to setting on Bookings, or 14 when that is not set, and cannot exceed that window or 60. Returns the title, start, end, and which calendar. If incomplete is true, a calendar could not be read, so an empty list is not proof the person is free.",
  parameters: {
    type: "object",
    properties: {
      email: SEARCH_EVENTS_EMAIL_PARAM,
      phone: SEARCH_EVENTS_PHONE_PARAM,
      name: SEARCH_EVENTS_NAME_PARAM,
      days: SEARCH_EVENTS_DAYS_PARAM
    },
    required: []
  }
};

const BOOK_DECLARATION: GeminiFunctionDeclaration = {
  name: "calendar_book_appointment",
  description:
    "Book an appointment on the owner's connected calendar. Use ONLY when the owner explicitly asks to book, with a confirmed start/end time. Times MUST be ISO 8601 with a timezone offset. Confirm the booked day/time by reading the result's startLocal verbatim. If it fails with attendee_already_booked, the attendee already has an upcoming appointment, follow the result's guidance (keep / reschedule / cancel) and only pass allowAdditional true after the owner explicitly confirms an additional appointment.",
  parameters: {
    type: "object",
    properties: {
      startIso: { type: "string", description: "Start time, ISO 8601 with offset." },
      endIso: { type: "string", description: "End time, ISO 8601 with offset." },
      summary: {
        type: "string",
        description:
          "Short event title. Include the meeting's exact name when that meeting lists staff or equipment."
      },
      meetingTypeId: {
        type: "string",
        description: "Booking-page meeting id, when this appointment holds that meeting's staff or equipment."
      },
      attendeeName: { type: "string", description: "Attendee's name." },
      attendeeEmail: { type: "string", description: "Attendee's email (optional)." },
      attendeePhone: { type: "string", description: "Attendee's phone (optional)." },
      notes: { type: "string", description: "Notes for the event body (optional)." },
      timezone: { type: "string", description: "IANA timezone (optional)." },
      allowAdditional: {
        type: "boolean",
        description:
          "True ONLY after the owner explicitly confirmed an ADDITIONAL appointment on top of the attendee's existing upcoming one."
      }
    },
    required: ["startIso", "endIso", "summary", "attendeeName"]
  }
};

const RESCHEDULE_DECLARATION: GeminiFunctionDeclaration = {
  name: "calendar_reschedule_appointment",
  description:
    "Move an EXISTING appointment to a new time, the invitation is updated in place, never duplicated. Identify the appointment by the attendee's name, phone, or email; pass appointmentStartIso too when the owner names the current time. If several appointments match the name you get multiple_matches with their start times, then ask which one. Times MUST be ISO 8601 with a timezone offset.",
  parameters: {
    type: "object",
    properties: {
      newStartIso: { type: "string", description: "New start time, ISO 8601 with offset." },
      newEndIso: { type: "string", description: "New end time, ISO 8601 with offset." },
      attendeeName: {
        type: "string",
        description: "Attendee's name; enough on its own to find the appointment."
      },
      attendeeEmail: { type: "string", description: "Attendee's email (optional)." },
      attendeePhone: { type: "string", description: "Attendee's phone (optional)." },
      appointmentStartIso: {
        type: "string",
        description:
          "The appointment's CURRENT start, ISO 8601 with offset, whenever the owner names it (for example Tuesday 4pm). Disambiguates same-name appointments."
      },
      timezone: { type: "string", description: "IANA timezone (optional)." }
    },
    required: ["newStartIso", "newEndIso"]
  }
};

const CANCEL_DECLARATION: GeminiFunctionDeclaration = {
  name: "calendar_cancel_appointment",
  description:
    "Cancel an EXISTING appointment, the attendee gets a single cancellation notice. Identify the appointment by the attendee's name, phone, or email; pass appointmentStartIso too when the owner names the current time. If several appointments match the name you get multiple_matches with their start times, then ask which one. Use ONLY when the owner explicitly asks to cancel.",
  parameters: {
    type: "object",
    properties: {
      attendeeName: {
        type: "string",
        description: "Attendee's name; enough on its own to find the appointment."
      },
      attendeeEmail: { type: "string", description: "Attendee's email (optional)." },
      attendeePhone: { type: "string", description: "Attendee's phone (optional)." },
      appointmentStartIso: {
        type: "string",
        description:
          "The appointment's CURRENT start, ISO 8601 with offset, whenever the owner names it (for example Tuesday 4pm). Disambiguates same-name appointments."
      }
    },
    required: []
  }
};

const JOIN_WAITLIST_DECLARATION: GeminiFunctionDeclaration = {
  name: "calendar_join_waitlist",
  description:
    "Put a customer on the cancellation waitlist: when a cancellation frees an appointment slot EARLIER than what they hold (or any slot, if they have no booking), they get ONE text offering it. Use when the owner asks to waitlist someone for an earlier or sooner time. A valid mobile number is required, the offer arrives by text. Never promise that an earlier time WILL open up.",
  parameters: {
    type: "object",
    properties: {
      attendeePhone: {
        type: "string",
        description: "Customer's mobile number (E.164 preferred). Required."
      },
      attendeeName: { type: "string", description: "Customer's name (optional)." },
      attendeeEmail: { type: "string", description: "Customer's email (optional)." },
      durationMinutes: {
        type: "number",
        description: "Appointment length they want in minutes (default 30)."
      },
      latestIso: {
        type: "string",
        description:
          "Latest slot start they would accept, ISO 8601 (optional; defaults to their current booking's start)."
      }
    },
    required: ["attendeePhone"]
  }
};

const LIST_AIFLOWS_DECLARATION: GeminiFunctionDeclaration = {
  name: "list_aiflows",
  description:
    "List this business's AiFlow automations (id, name, enabled, what starts them). Use it to check whether an automation already exists for what the owner is asking, when one matches, OFFER it as an option alongside doing the action directly, and let the owner choose.",
  parameters: { type: "object", properties: {}, required: [] }
};

const RUN_AIFLOW_DECLARATION: GeminiFunctionDeclaration = {
  name: "run_aiflow",
  description:
    "Run one of the business's ENABLED AiFlow automations now (a manual run). Use ONLY after the owner explicitly chooses to run it in this conversation. `flow` is the flow's id or its exact-enough name; `input` is the context text handed to the flow (contact details, notes, whatever the owner supplied). Disabled flows cannot be run, tell the owner to review and enable them at /dashboard/aiflows first.",
  parameters: {
    type: "object",
    properties: {
      flow: { type: "string", description: "Flow id (uuid) or name (case-insensitive match)." },
      input: {
        type: "string",
        description: "Context text passed to the flow as its manual-run input (optional)."
      }
    },
    required: ["flow"]
  }
};

const EDIT_AIFLOW_DECLARATION: GeminiFunctionDeclaration = {
  name: "edit_aiflow",
  description:
    "Change one of the business's EXISTING AiFlow automations: wording, trigger type or timing (including birthday, schedule, tag, and appointment-end triggers), recipients, goal steps, or larger restructuring, keeping its id, run history and enabled state. Behavior settings are fair game too: the owner can ask the flow to still message people who already have an appointment booked, to stop on reply, or to pause on reply, so carry that ask in `instructions` in plain English. THIS TAKES TWO CALLS. Call it FIRST without confirmationToken: nothing is changed, and you get back a plain-English summary of exactly what the edit would do plus a confirmationToken. Read that summary back to the owner in your own words and wait for a clear yes. ONLY then call it again with the same flow and instructions plus that confirmationToken, which applies it. If the owner says no or anything ambiguous, do not call it again. `flow` is the flow's id or its exact-enough name; `instructions` is the complete, specific change including any exact wording the owner gave. The platform validates the edit and refuses anything unsafe; when it refuses, the flow is unchanged, so relay the reason honestly and never claim a change was applied.",
  parameters: {
    type: "object",
    properties: {
      flow: { type: "string", description: "Flow id (uuid) or name (case-insensitive match)." },
      instructions: {
        type: "string",
        description:
          "The complete requested change, plain English (what to change and the exact new wording/values)."
      },
      newName: {
        type: "string",
        description: "A new name for the automation, ONLY when the owner asked to rename it."
      },
      confirmationToken: {
        type: "string",
        description:
          "ONLY on the second call, after the owner said yes: the token the first call returned. Never invent one."
      }
    },
    required: ["flow", "instructions"]
  }
};

const UNDO_AIFLOW_EDIT_DECLARATION: GeminiFunctionDeclaration = {
  name: "undo_aiflow_edit",
  description:
    "Undo the LAST change made to one of the business's existing AiFlow automations, putting the exact previous version back. Use this when the owner says a recent edit was wrong, not what they asked for, or should be reverted (\"put that back\", \"undo what you just changed\", \"that broke it\"). Do NOT try to reverse an edit by calling edit_aiflow with the opposite instruction: that generates a THIRD version rather than restoring the original. Takes effect immediately, and is itself reversible (the undo is recorded too). `flow` is the flow's id or its exact-enough name. Restores the definition and the name; it deliberately does NOT switch the automation on or off.",
  parameters: {
    type: "object",
    properties: {
      flow: { type: "string", description: "Flow id (uuid) or name (case-insensitive match)." }
    },
    required: ["flow"]
  }
};

const GENERATE_IMAGE_DECLARATION: GeminiFunctionDeclaration = {
  name: "generate_image",
  description:
    "Create an AI-generated image for the owner and return a URL plus ready-to-use markdown. Can also EDIT an image: when the owner attached an image to their message (an /api/dashboard/images/... URL) or refers to an image you generated earlier in this conversation, pass that URL as inputImageUrl and describe the change in the prompt. ONLY use this when the owner explicitly asks you to create, generate, edit, or make an image, never call it proactively or as decoration. Embed the returned markdown in your reply so the image renders inline. Expensive: limited per conversation (Standard allows more); when the tool refuses with image_limit_reached, tell the owner plainly.",
  parameters: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description:
          "A detailed description of the image to generate, or the edit to apply to inputImageUrl, at most 2000 characters."
      },
      aspectRatio: {
        type: "string",
        description: "Optional aspect ratio like 1:1, 3:2, 4:3, 16:9, 9:16. Defaults to 1:1."
      },
      inputImageUrl: {
        type: "string",
        description:
          "Optional source image to edit: an /api/dashboard/images/... URL the owner attached or that you generated earlier in this conversation. Omit to create a new image from scratch."
      }
    },
    required: ["prompt"]
  }
};

// Boolean toggle parameters, one per whitelisted key, self-documenting for
// the model and structurally incapable of carrying recipients (the core
// re-validates regardless).
const NOTIFICATION_TOGGLE_PARAMS = Object.fromEntries(
  NOTIFICATION_TOGGLE_KEYS.map((key) => [
    key,
    { type: "boolean", description: `Set the ${key.replace(/_/g, " ")} toggle.` }
  ])
) as Record<string, { type: string; description: string }>;

const UPDATE_NOTIFICATION_PREFERENCES_DECLARATION: GeminiFunctionDeclaration = {
  name: "update_notification_preferences",
  description:
    "Turn the owner's notification/alert toggles on or off (e.g. customer_reply_alerts to be texted the moment a client texts the business). Use ONLY when the owner explicitly asks, in this conversation, to change how or when they are alerted. Pass only the toggles they asked about. It cannot change the alert phone number or email, that is done from Settings → Notifications. After the tool returns, tell the owner exactly which alerts were changed and their new state.",
  parameters: {
    type: "object",
    properties: NOTIFICATION_TOGGLE_PARAMS,
    required: []
  }
};

const FLAG_CONTACT_SPAM_DECLARATION: GeminiFunctionDeclaration = {
  name: "flag_contact_spam",
  description:
    "PERMANENTLY block a contact as SPAM. Use ONLY when the owner explicitly calls someone spam, junk, fake, a bot, or abusive in this conversation. NEVER use it just because the owner asked to stop texting, stop messaging, or stop following up with someone, that is set_contact_reply_mode, and using this tool instead would irreversibly cut off a real customer. Effects: the number is blocked from ALL outbound texting for this business, every pending automation run for them is canceled, and the contact is tagged spam. The block CANNOT be undone from chat, only the contact texting START lifts it, so when it is not 100% clear the owner means SPAM (not merely quiet), ask them to confirm before calling this. When the owner names a lead without a number, resolve the number from this conversation's context (e.g. the new-lead notification they are replying to). After the tool returns, tell the owner exactly what was done.",
  parameters: {
    type: "object",
    properties: {
      phone: {
        type: "string",
        description: "The number to flag, E.164 preferred, e.g. +15551234567."
      },
      reason: {
        type: "string",
        description: "The owner's stated reason, when they gave one (recorded on the contact)."
      }
    },
    required: ["phone"]
  }
};

const SET_CONTACT_REPLY_MODE_DECLARATION: GeminiFunctionDeclaration = {
  name: "set_contact_reply_mode",
  description:
    'Stop (or resume) the coworker texting one contact. Use mode "suppress" when the owner asks to stop texting, stop messaging, leave alone, or stop following up with someone, the coworker stops auto-replying to that contact and their pending automation runs are stopped, while the contact can still text in, the owner can still text them manually, and calls are unaffected. Use mode "auto" when the owner asks to resume normal replies to them. Fully reversible; this is thread management, NOT a spam block (a contact the owner explicitly calls spam/junk/abusive is flag_contact_spam instead). After the tool returns, tell the owner exactly what changed.',
  parameters: {
    type: "object",
    properties: {
      phone: {
        type: "string",
        description: "The contact's number, E.164 preferred, e.g. +15551234567."
      },
      mode: {
        type: "string",
        description:
          '"suppress" to stop the coworker texting them, "auto" to resume normal replies.'
      }
    },
    required: ["phone", "mode"]
  }
};

const CLAIM_LEAD_DECLARATION: GeminiFunctionDeclaration = {
  name: "claim_lead",
  description:
    "Claim an unowned lead for a teammate. Pass the lead's name or phone, and the teammate's name when claiming it for someone else. Owners and managers may name a teammate. Staff may claim only for themselves. Sets the owner only when the contact is unowned, and names the current owner when someone else already has it. Reassigning a lead to another teammate, or releasing it to unowned, is done on the dashboard. Do not use update_contact to change ownership.",
  parameters: {
    type: "object",
    properties: {
      lead: {
        type: "string",
        description: "The lead's name or phone number, as the owner said it."
      },
      teammate_name: {
        type: "string",
        description:
          "The teammate who should own the lead. Omit when the speaker is claiming it for themselves."
      }
    },
    required: ["lead"]
  }
};

const MANAGE_EMPLOYEE_DECLARATION: GeminiFunctionDeclaration = {
  name: "manage_employee",
  description:
    'Add, edit, deactivate, or reactivate someone on the business\'s employee roster, and control how they receive leads. Use ONLY when the owner asks for a roster change in this conversation ("add Sandy, her cell is 602 555 0134", "Gabby\'s number changed", "take Dave off lead rotation", "Jason is back from leave"). The roster decides who gets lead offers, so: read a NEW teammate\'s number back digit by digit after adding them, and CONFIRM with the owner before deactivating anyone or turning lead rotation off, because both immediately redirect live leads to other people. Never invent a number or a name. To change someone, identify them in "employee" by their roster name or their phone number. Turning a lead-availability switch off never affects the owner\'s own alerts. After the tool returns, tell the owner exactly what changed.',
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        description:
          '"add" a new teammate, "update" an existing one, "deactivate" (they stop receiving everything, history kept), or "reactivate".'
      },
      employee: {
        type: "string",
        description:
          'Who to change for update/deactivate/reactivate: their roster name or phone number. Omit for "add".'
      },
      name: {
        type: "string",
        description: 'The new teammate\'s name for "add", or the corrected name for "update".'
      },
      phone: {
        type: "string",
        description:
          'The new teammate\'s mobile number for "add", or the corrected number for "update". E.164 preferred, e.g. +16025551234.'
      },
      email: {
        type: "string",
        description: "Their email, when the owner gives one. Send an empty string to clear it."
      },
      scheduleText: {
        type: "string",
        description:
          'Working hours in the compact form "mon-fri 09:00-17:00; sat 10:00-14:00". Outside these hours they are not offered leads. Empty string clears the schedule (always available).'
      },
      preferredText: {
        type: "string",
        description:
          "Preferred lead hours, same format. Soft priority only: it moves them to the front of the rotation during those hours, never excludes them."
      },
      leadRotation: {
        type: "boolean",
        description:
          "Whether they receive leads in the round robin, including automatic assignment. False stops those; it does NOT stop an automation that asks for them by name (that is namedLeads)."
      },
      namedLeads: {
        type: "boolean",
        description:
          'Whether an automation can send them one lead by asking for them specifically ("I want Amy on this one"). Independent of leadRotation, so someone can be out of the round robin and still reachable by name.'
      },
      namedGroupOffers: {
        type: "boolean",
        description:
          'Whether they are included when an automation texts one lead to several named people at once and the first to reply "1" takes it.'
      },
      wholeTeamOffers: {
        type: "boolean",
        description:
          "Whether they are included when something is offered to the entire team at once, such as the team-first human handoff."
      }
    },
    required: ["action"]
  }
};

const RESOLVE_KNOWLEDGE_CONFLICT_DECLARATION: GeminiFunctionDeclaration = {
  name: "resolve_knowledge_conflict",
  description:
    "Confirm the true value of a fact the business's records disagree about (an open knowledge conflict, shown in the UNCONFIRMED FACTS note and on the dashboard card). Use ONLY when the owner, in this conversation, settles such a fact (\"it is $150/week\", \"the price is $200/week\"). It rewrites every place that states the old value to the confirmed value, through the same path as the dashboard card, and the result names what changed. Pass conflict_id when the owner names the id from the dashboard card, otherwise pass fact as the fact label from the UNCONFIRMED FACTS note (e.g. \"price\", \"business hours (Saturday)\", or \"refund policy\"). Pass dismiss true when the owner says both values are right or to leave the disagreement alone: nothing is rewritten, and the same disagreement is not asked again. Pass revert true when the owner says to undo a confirmation or a dismissal they just made (\"put that back\", \"undo the price fix\"), which puts every rewritten place back and re-opens the conflict. Owner only: the tool is never declared to a manager or staff speaker. After the tool returns, tell the owner exactly what it changed, reading the result's message.", // pragma: allowlist secret
  parameters: {
    type: "object",
    properties: {
      conflict_id: {
        type: "string",
        description: "The conflict id from the dashboard card, when the owner names one."
      },
      fact: {
        type: "string",
        description:
          "The fact label from the UNCONFIRMED FACTS note, e.g. \"price\", \"business hours (Saturday)\", or \"refund policy\". Use this when no conflict id was named."
      },
      confirmed_value: {
        type: "string",
        description:
          "The true value as the owner stated it, e.g. \"$150/week\". Pick one of the values found, or type the current value. Omit when reverting."
      },
      revert: {
        type: "boolean",
        description:
          "True ONLY to undo a confirmation or a dismissal: puts every rewritten place back and re-opens the conflict. A dismissal had nothing to put back." // pragma: allowlist secret
      },
      dismiss: {
        type: "boolean",
        description:
          "True when the owner says both values are right. Does not rewrite any record. Do not also pass confirmed_value or revert." // pragma: allowlist secret
      }
    },
    required: []
  }
};


// ---------------------------------------------------------------------
// Custom tables (the owner's own Tables page). Kept in lockstep with the
// dashboard_custom_table_* declarations in vps/scripts/deploy-client.sh,
// so both turn paths offer the model the same shapes and the same steering.
// ---------------------------------------------------------------------

const CT_VALUES_PARAM = {
  type: "array",
  description: "Cells to fill in.",
  items: {
    type: "object",
    properties: {
      field: { type: "string", description: "Column name, exactly as listed." },
      value: { type: "string", description: "The value, as text." }
    },
    required: ["field", "value"]
  }
} as const;

const CT_LIST_DECLARATION: GeminiFunctionDeclaration = {
  name: "custom_table_list",
  description:
    "List the tables the owner built themselves (the Tables page), with each table's columns, what kind of value each column holds, its choices when it is a choice column, and how many rows it has. Call this FIRST, before any other custom_table tool, so you use real table and column names instead of guessing at them.",
  parameters: { type: "object", properties: {}, required: [] }
};

const CT_FIND_ROWS_DECLARATION: GeminiFunctionDeclaration = {
  name: "custom_table_find_rows",
  description:
    "Find rows in one of the owner's own tables. `query` is optional free text matched against every cell; `contactPhone` is only allowed on a table whose rows each belong to a contact. Returns each row's id plus a one-line summary, and the id is what you pass when changing or deleting that row.",
  parameters: {
    type: "object",
    properties: {
      table: { type: "string", description: "Table name, as returned by custom_table_list." },
      query: { type: "string", description: "Optional text to match against the rows." },
      contactPhone: {
        type: "string",
        description: "Optional E.164 number, only for a table whose rows belong to contacts."
      },
      limit: { type: "number", description: "Optional cap on rows returned, at most 25." }
    },
    required: ["table"]
  }
};

const CT_HISTORY_DECLARATION: GeminiFunctionDeclaration = {
  name: "custom_table_history",
  description:
    "List the recent changes to one of the owner's own tables in plain English, each with an id you can pass to custom_table_undo. Use it when the owner asks what changed, or wants something put back.",
  parameters: {
    type: "object",
    properties: { table: { type: "string", description: "Table name." } },
    required: ["table"]
  }
};

const CT_ADD_ROW_DECLARATION: GeminiFunctionDeclaration = {
  name: "custom_table_add_row",
  description:
    "Add one row to a table the owner built. `table` must be the EXACT table name, never a partial one: a read that lands on the wrong table is visible, a write that does is not. `values` pairs each column name (exactly as custom_table_list gave it) with its value as text; the platform converts it to the column's kind and refuses with a clear reason when it does not fit.",
  parameters: {
    type: "object",
    properties: {
      table: { type: "string", description: "Exact table name." },
      values: CT_VALUES_PARAM,
      contactPhone: {
        type: "string",
        description: "Only for a table whose rows belong to contacts."
      }
    },
    required: ["table", "values"]
  }
};

const CT_UPDATE_ROW_DECLARATION: GeminiFunctionDeclaration = {
  name: "custom_table_update_row",
  description:
    "Change cells on one existing row. Find the row first with custom_table_find_rows and pass the id it returned as `row`. Only the cells you send change, and sending a value of empty text clears one. `table` must be the EXACT table name.",
  parameters: {
    type: "object",
    properties: {
      table: { type: "string", description: "Exact table name." },
      row: { type: "string", description: "Row id from custom_table_find_rows." },
      values: CT_VALUES_PARAM
    },
    required: ["table", "row", "values"]
  }
};

const CT_DELETE_ROW_DECLARATION: GeminiFunctionDeclaration = {
  name: "custom_table_delete_row",
  description:
    "Delete one row. THIS TAKES TWO CALLS. Call it FIRST without confirm: nothing is deleted and you get back what the row says. Read that back to the owner, wait for a clear yes, then call again with confirm true. Never guess which row: find it with custom_table_find_rows and pass the id.",
  parameters: {
    type: "object",
    properties: {
      table: { type: "string", description: "Exact table name." },
      row: { type: "string", description: "Row id from custom_table_find_rows." },
      confirm: {
        type: "boolean",
        description: "Only true on the second call, after the owner said yes."
      }
    },
    required: ["table", "row"]
  }
};

const CT_UNDO_DECLARATION: GeminiFunctionDeclaration = {
  name: "custom_table_undo",
  description:
    "Put back one change from custom_table_history, using the id it returned. Works for a changed row, a deleted row, and a deleted table. The undo is itself recorded, so it can be undone too.",
  parameters: {
    type: "object",
    properties: {
      changeId: { type: "number", description: "The change id from custom_table_history." }
    },
    required: ["changeId"]
  }
};

const CT_CREATE_DECLARATION: GeminiFunctionDeclaration = {
  name: "custom_table_create",
  description:
    "Make a new table for the owner. `name` is the plural of what they are tracking (Properties, Vehicles). `columns` is the list of columns; each has a label and a kind (text, long_text, number, date, checkbox, select, multi_select), and a select or multi_select needs at least two options. Set linkToContacts true ONLY when every row is about one person in the Contacts list.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Table name, plural." },
      description: { type: "string", description: "Optional one-line description." },
      linkToContacts: {
        type: "boolean",
        description: "True when each row belongs to one contact."
      },
      columns: {
        type: "array",
        description: "The columns to create.",
        items: {
          type: "object",
          properties: {
            label: { type: "string", description: "Column name." },
            type: {
              type: "string",
              description: "text, long_text, number, date, checkbox, select, or multi_select."
            },
            options: {
              type: "array",
              description: "Choices, for select and multi_select only.",
              items: { type: "string" }
            }
          },
          required: ["label"]
        }
      }
    },
    required: ["name", "columns"]
  }
};

const CT_UPDATE_SCHEMA_DECLARATION: GeminiFunctionDeclaration = {
  name: "custom_table_update_schema",
  description:
    "Add, rename, or delete a COLUMN on a table the owner built. Deleting a column also deletes what is written in it on every row, so it takes two calls: once without confirm to hear the warning, then again with confirm true after the owner says yes. A column's kind cannot be changed; delete it and add a new one.",
  parameters: {
    type: "object",
    properties: {
      table: { type: "string", description: "Exact table name." },
      action: {
        type: "string",
        description: "add_column, rename_column, or delete_column."
      },
      column: {
        type: "string",
        description: "The column name. For add_column, the name to give it."
      },
      newName: { type: "string", description: "For rename_column: the new name." },
      type: { type: "string", description: "For add_column: the kind of value it holds." },
      options: {
        type: "array",
        description: "For add_column on a choice column: the choices.",
        items: { type: "string" }
      },
      confirm: {
        type: "boolean",
        description: "Only true on the second call of a delete_column, after the owner said yes."
      }
    },
    required: ["table", "action", "column"]
  }
};

const CT_DELETE_DECLARATION: GeminiFunctionDeclaration = {
  name: "custom_table_delete",
  description:
    "Delete a WHOLE table the owner built. THIS TAKES TWO CALLS. Call it FIRST without confirm: nothing is deleted and you get back how many rows it holds. Tell the owner that number, wait for a clear yes, then call again with confirm true. The table can be brought back for 30 days with custom_table_restore, so say so.",
  parameters: {
    type: "object",
    properties: {
      table: { type: "string", description: "Exact table name." },
      confirm: {
        type: "boolean",
        description: "Only true on the second call, after the owner said yes."
      }
    },
    required: ["table"]
  }
};

const CT_RESTORE_DECLARATION: GeminiFunctionDeclaration = {
  name: "custom_table_restore",
  description:
    "Bring back a table that was deleted, with everything that was in it. Use it when the owner changes their mind about a deletion.",
  parameters: {
    type: "object",
    properties: { table: { type: "string", description: "Name of the deleted table." } },
    required: ["table"]
  }
};

const DECLARATIONS: Record<ActionToolName, GeminiFunctionDeclaration> = {
  send_sms: SEND_SMS_DECLARATION,
  send_whatsapp: SEND_WHATSAPP_DECLARATION,
  schedule_text: SCHEDULE_TEXT_DECLARATION,
  calendar_find_slots: FIND_SLOTS_DECLARATION,
  calendar_search_events: SEARCH_EVENTS_DECLARATION,
  calendar_book_appointment: BOOK_DECLARATION,
  calendar_reschedule_appointment: RESCHEDULE_DECLARATION,
  calendar_cancel_appointment: CANCEL_DECLARATION,
  calendar_join_waitlist: JOIN_WAITLIST_DECLARATION,
  custom_table_list: CT_LIST_DECLARATION,
  custom_table_find_rows: CT_FIND_ROWS_DECLARATION,
  custom_table_history: CT_HISTORY_DECLARATION,
  custom_table_add_row: CT_ADD_ROW_DECLARATION,
  custom_table_update_row: CT_UPDATE_ROW_DECLARATION,
  custom_table_delete_row: CT_DELETE_ROW_DECLARATION,
  custom_table_undo: CT_UNDO_DECLARATION,
  custom_table_create: CT_CREATE_DECLARATION,
  custom_table_update_schema: CT_UPDATE_SCHEMA_DECLARATION,
  custom_table_delete: CT_DELETE_DECLARATION,
  custom_table_restore: CT_RESTORE_DECLARATION,
  list_aiflows: LIST_AIFLOWS_DECLARATION,
  run_aiflow: RUN_AIFLOW_DECLARATION,
  edit_aiflow: EDIT_AIFLOW_DECLARATION,
  undo_aiflow_edit: UNDO_AIFLOW_EDIT_DECLARATION,
  generate_image: GENERATE_IMAGE_DECLARATION,
  update_notification_preferences: UPDATE_NOTIFICATION_PREFERENCES_DECLARATION,
  flag_contact_spam: FLAG_CONTACT_SPAM_DECLARATION,
  set_contact_reply_mode: SET_CONTACT_REPLY_MODE_DECLARATION,
  claim_lead: CLAIM_LEAD_DECLARATION,
  manage_employee: MANAGE_EMPLOYEE_DECLARATION,
  resolve_knowledge_conflict: RESOLVE_KNOWLEDGE_CONFLICT_DECLARATION
};

/**
 * The declarations for every gate that is ON, in stable order.
 * Customer channels (email, and a non-owner speaker) get the search
 * declaration that requires an email. Owner chat keeps name search.
 */
export function actionToolDeclarations(
  gates: ActionToolGates,
  options?: { calendarSearchAudience?: "owner" | "customer" }
): GeminiFunctionDeclaration[] {
  const customerSearch = options?.calendarSearchAudience === "customer";
  return ACTION_TOOL_NAMES.filter((name) => gates[name]).map((name) =>
    name === "calendar_search_events" && customerSearch
      ? CUSTOMER_SEARCH_EVENTS_DECLARATION
      : DECLARATIONS[name]
  );
}

// ---------------------------------------------------------------------
// Arg schemas, kept in lockstep with /api/rowboat/tool-call so both turn
// paths accept the same shapes.
// ---------------------------------------------------------------------

const sendSmsArgsSchema = z.object({
  toE164: z.string().min(5).max(32),
  body: z.string().min(1).max(1600),
  contactName: z.string().max(120).optional()
});

const sendWhatsAppArgsSchema = z.object({
  toE164: z.string().min(5).max(32),
  body: z.string().min(1).max(1600),
  contactName: z.string().max(120).optional()
});

// Mirrors the core fields but takes phone loose like send_sms does (the
// model may echo owner formatting); the executor canonicalizes before the
// core, whose own schema demands strict E.164. contactName is the
// owner-surface convention so an outbound-first recipient gets a contact
// row with a name.
const scheduleTextActionArgsSchema = z.object({
  phone: z.string().min(5).max(32),
  action: z.enum(["schedule", "cancel"]).optional(),
  sendAtIso: z.string().max(64).optional(),
  text: z.string().max(1600).optional(),
  confirmed: z.boolean().optional(),
  contactName: z.string().max(120).optional()
});

// Booleans per whitelisted toggle. PASSTHROUGH (not strict/strip): unknown
// keys must reach the core, whose refusal names the real toggle list,
// stripping them would misreport "no_toggles", and a schema error is less
// actionable for the model. The core owns unknown-key + enable-only
// refusals for every surface (shared with /api/rowboat/tool-call).
export const updateNotificationPreferencesArgsSchema = z
  .object(
    Object.fromEntries(
      NOTIFICATION_TOGGLE_KEYS.map((key) => [key, z.boolean().optional()])
    ) as Record<string, z.ZodOptional<z.ZodBoolean>>
  )
  .passthrough();

const findSlotsArgsSchema = z.object({
  purpose: z.string().max(200).optional(),
  earliest: z.string().optional(),
  latest: z.string().optional(),
  durationMinutes: z.number().int().min(5).max(480).default(30),
  timezone: z.string().optional(),
  serviceId: z.string().max(120).optional(),
  meetingTypeId: z.string().uuid().optional()
});

const bookAppointmentArgsSchema = z.object({
  startIso: z.string().datetime({ offset: true }),
  endIso: z.string().datetime({ offset: true }),
  summary: z.string().min(1).max(200),
  attendeeName: z.string().min(1).max(200),
  attendeeEmail: z.string().email().optional(),
  attendeePhone: z.string().max(32).optional(),
  notes: z.string().max(2000).optional(),
  timezone: z.string().optional(),
  serviceId: z.string().max(120).optional(),
  // Explicit escape hatch for the attendee duplicate guard.
  allowAdditional: z.boolean().optional(),
  meetingTypeId: z.string().uuid().optional()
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
  attendeePhone: z.string().min(5).max(32),
  attendeeName: z.string().max(200).optional(),
  attendeeEmail: z.string().email().optional(),
  durationMinutes: z.number().int().min(5).max(480).optional(),
  latestIso: z.string().optional(),
  timezone: z.string().optional()
});

// Flow-run/edit arg schemas live with the shared cores (manual-run-tool.ts /
// edit-flow-tool.ts) so every caller accepts identical shapes.
const runAiflowArgsSchema = runAiflowToolArgsSchema;
const editAiflowArgsSchema = editAiflowToolArgsSchema;

const undoAiflowArgsSchema = undoAiflowToolArgsSchema;

const flagContactSpamArgsSchema = z.object({
  phone: z.string().min(5).max(32),
  reason: z.string().max(500).optional()
});

const setContactReplyModeArgsSchema = z.object({
  phone: z.string().min(5).max(32),
  mode: z.enum(["suppress", "auto"])
});

const manageEmployeeArgsSchema = z.object({
  action: z.enum(["add", "update", "deactivate", "reactivate"]),
  employee: z.string().max(160).optional(),
  name: z.string().max(120).optional(),
  phone: z.string().max(32).optional(),
  email: z.string().max(254).optional(),
  scheduleText: z.string().max(500).optional(),
  preferredText: z.string().max(500).optional(),
  leadRotation: z.boolean().optional(),
  namedLeads: z.boolean().optional(),
  namedGroupOffers: z.boolean().optional(),
  wholeTeamOffers: z.boolean().optional()
});

// Same shape as the dashboard card's POST body (conflictId,
// confirmedValue, revert): the executor hands it straight to the shared
// chat core, so the two doors cannot drift apart.
const resolveKnowledgeConflictArgsSchema = z.object({
  conflict_id: z.string().uuid().optional(),
  fact: z.string().trim().max(200).optional(),
  confirmed_value: z.string().max(200).optional(),
  revert: z.boolean().optional(),
  dismiss: z.boolean().optional()
});

// Same caps as the Rowboat dispatch's dashboardGenerateImageArgsSchema.
const generateImageArgsSchema = z.object({
  prompt: z.string().min(1).max(2000),
  aspectRatio: z.string().max(10).optional(),
  inputImageUrl: z.string().max(300).optional()
});

// ---------------------------------------------------------------------
// Owner-surface guidance (dashboard chat talks TO the owner, so the
// escalation arm of the Rowboat guidance, notify_team / capture_lead,
// doesn't apply; the honest move here is telling the owner directly).
// ---------------------------------------------------------------------

function bookFailureGuidance(detail: string): string {
  if (detail === "calendar_not_connected") {
    return (
      "No calendar is connected, so you cannot book anything. Tell the owner plainly and " +
      "point them to /dashboard/integrations to connect a calendar."
    );
  }
  return (
    "The booking did not go through, treat that time as no longer available and never " +
    "blame a technical error. Re-check availability with calendar_find_slots and offer a " +
    "fresh option, or tell the owner the booking could not be completed."
  );
}

function lifecycleFailureGuidance(detail: string, verb: "reschedule" | "cancel"): string | null {
  if (detail === "booking_not_found") {
    return (
      "No upcoming appointment was found for that person. Ask the owner for the " +
      "appointment's current time (pass it as appointmentStartIso), or the phone number or " +
      `email it was booked under. Never book a new appointment to fake a ${verb}.`
    );
  }
  if (detail === "calendar_not_connected") {
    return (
      "No calendar is connected, so you cannot change or cancel any appointment. Tell the " +
      "owner plainly and point them to /dashboard/integrations."
    );
  }
  if (detail === "calendar_reschedule_failed" || detail === "calendar_cancel_failed") {
    return (
      `The ${verb} did not go through, never blame a technical error and never book a ` +
      "second appointment as a workaround. Tell the owner it could not be completed."
    );
  }
  return null;
}

const RESCHEDULE_LINK_STEERING =
  "The appointment has NOT been moved yet. Give the owner the rescheduleLink so the " +
  "attendee picks the new time themselves, the SAME appointment gets updated when they " +
  "finish. Never state the reschedule is done or confirm a new time.";

// ---------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------

export type ActionToolDeps = {
  /** Injectable cores (tests). */
  getMessagingConfig?: typeof getTelnyxMessagingForBusiness;
  sendSms?: typeof sendTelnyxSms;
  sendWhatsApp?: typeof deliverWhatsApp;
  scheduleText?: typeof scheduleTextTool;
  checkOptOut?: typeof checkSmsOptOut;
  findSlots?: typeof findCalendarSlots;
  book?: typeof bookCalendarAppointment;
  reschedule?: typeof rescheduleCalendarAppointment;
  cancel?: typeof cancelCalendarAppointment;
  joinWaitlist?: typeof joinCalendarWaitlist;
  createDb?: typeof createSupabaseServiceClient;
  listFlows?: typeof listAiFlows;
  enqueueFlowRun?: typeof enqueueAiFlowRun;
  compileFlowEdit?: typeof editAiFlowDefinition;
  persistFlowUpdate?: typeof updateAiFlow;
  generateImage?: typeof generateImageForDashboard;
  recordContactInteraction?: typeof recordInteractionAndIncrement;
  applyNotificationToggles?: typeof applyNotificationPreferenceToggles;
  flagSpam?: typeof flagContactSpam;
  setReplyMode?: typeof setContactTextingMode;
  manageRoster?: typeof manageEmployee;
  undoFlowEdit?: typeof undoAiFlowEditTool;
  /** Flow-edit provenance for the snapshot trigger; see edit-flow-tool.ts. */
  flowEditSource?: string;
  flowEditActor?: string | null;
  /**
   * "text" on surfaces where the owner cannot see the automation while
   * deciding and a reply is one line (SMS, email). Structural edits refuse
   * there; wording changes still go through the same confirm handshake.
   */
  flowEditSurfaceKind?: EditSurfaceKind;
  /**
   * Who the calendar search is for. Owner chat sees every guest. A
   * customer channel (email from a stranger, a texter who is not the
   * owner) only gets that person's own row. Defaults to the owner view,
   * because this executor is the owner action surface.
   */
  calendarSearchAudience?: "owner" | "customer";
  /**
   * Who is asking. The surface sets this from the verified speaker. The
   * model cannot supply it. Missing means the tool refuses.
   */
  claimCaller?: ClaimActor;
  /** Injectable claim core (tests). */
  claimLead?: typeof runClaimLead;
  /**
   * Injectable conflict-confirmation core (tests). The default is the
   * shared chat core: the same resolveConflict path, rate limit, and
   * undo as the dashboard card. The executor never rewrites anything
   * itself.
   */
  resolveKnowledgeConflict?: typeof resolveKnowledgeConflictFromChat;
  /** Injectable open-conflict list for fact matching (tests). */
  listOpenConflicts?: typeof listOpenConflicts;
};

/**
 * Execute one inline action tool call; the returned payload becomes the
 * Gemini functionResponse. Never throws.
 */
/**
 * Which surface a custom-table write is filed under, from the flow-edit
 * source the caller already passes. Unknown values fall back to the
 * dashboard rather than inventing a surface name the history cannot read.
 */
const CT_SOURCE_BY_FLOW_EDIT: Readonly<Record<string, string>> = Object.fromEntries(
  OWNER_SURFACES.map((surface) => [surface.flowEditSource, surface.customTableSource])
);

export async function executeActionTool(
  businessId: string,
  call: { name: ActionToolName; args: Record<string, unknown> },
  deps: ActionToolDeps = {}
): Promise<unknown> {
  /* c8 ignore start -- production defaults; tests inject */
  const getMessagingConfig = deps.getMessagingConfig ?? getTelnyxMessagingForBusiness;
  const sendSms = deps.sendSms ?? sendTelnyxSms;
  const sendWhatsApp = deps.sendWhatsApp ?? deliverWhatsApp;
  const scheduleText = deps.scheduleText ?? scheduleTextTool;
  const checkOptOut = deps.checkOptOut ?? checkSmsOptOut;
  const findSlots = deps.findSlots ?? findCalendarSlots;
  const book = deps.book ?? bookCalendarAppointment;
  const reschedule = deps.reschedule ?? rescheduleCalendarAppointment;
  const cancel = deps.cancel ?? cancelCalendarAppointment;
  const joinWaitlist = deps.joinWaitlist ?? joinCalendarWaitlist;
  const createDb = deps.createDb ?? createSupabaseServiceClient;
  const listFlows = deps.listFlows ?? listAiFlows;
  const enqueueFlowRun = deps.enqueueFlowRun ?? enqueueAiFlowRun;
  const compileFlowEdit = deps.compileFlowEdit ?? editAiFlowDefinition;
  const persistFlowUpdate = deps.persistFlowUpdate ?? updateAiFlow;
  const generateImage = deps.generateImage ?? generateImageForDashboard;
  const recordContactInteraction = deps.recordContactInteraction ?? recordInteractionAndIncrement;
  const applyNotificationToggles =
    deps.applyNotificationToggles ?? applyNotificationPreferenceToggles;
  const flagSpam = deps.flagSpam ?? flagContactSpam;
  const setReplyMode = deps.setReplyMode ?? setContactTextingMode;
  /* c8 ignore stop */
  // Attribution for the custom-table history rows, so "Changed by your
  // coworker, in Slack" is what the owner reads back later. The surface
  // rides the same dep the flow-edit tools already carry; mapping anything
  // that is not SMS to "dashboard" would file a Slack write under dashboard
  // chat, which is a false attribution in an audit trail.
  const ctDeps = {
    edit: {
      source: CT_SOURCE_BY_FLOW_EDIT[deps.flowEditSource ?? ""] ?? "ai_dashboard",
      actor: deps.flowEditActor ?? null
    }
  };
  /* c8 ignore start */
  const manageRoster = deps.manageRoster ?? manageEmployee;
  const undoAiFlowEdit = deps.undoFlowEdit ?? undoAiFlowEditTool;
  const claimLead = deps.claimLead ?? runClaimLead;
  const resolveFromChat = deps.resolveKnowledgeConflict ?? resolveKnowledgeConflictFromChat;
  const listConflicts = deps.listOpenConflicts ?? listOpenConflicts;
  /* c8 ignore stop */

  // Outbound-first recipients must exist as contacts (KYP/Ayanna, Jul 20
  // 2026: a number the owner texted twice had NO contact row, so the
  // assistant told James "I don't have any record of Ayanna" hours after
  // texting her for him). Rollup only, deliberately NOT ensureCapturedContact,
  // so an owner-initiated outbound never fires contact_created lead-follow-up
  // automations. Best-effort: a failed upsert never fails a sent message.
  const upsertRecipientContact = async (
    toPhone: string,
    channel: "sms" | "whatsapp",
    contactName: string | undefined
  ): Promise<void> => {
    try {
      const db = await createDb();
      await recordContactInteraction(
        businessId,
        toPhone,
        channel,
        { displayName: contactName?.trim() || null },
        db as never
      );
    } catch (err) {
      logger.warn(`dashboard-chat ${channel === "sms" ? "send_sms" : "send_whatsapp"}: contact upsert failed`, {
        businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  };

  try {
    switch (call.name) {
      case "send_sms": {
        const parsed = sendSmsArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        // Canonicalize BEFORE the opt-out check and the send, STOP rows are
        // stored canonical, so a differently-formatted destination must not
        // slip past the exact-match check.
        const normalized = normalizeContactNumber(parsed.data.toE164);
        if (!normalized.ok) {
          return { ok: false, message: "invalid_destination" };
        }
        const toPhone = normalized.value;
        // Non-NANP destination: the send is guaranteed to die at Telnyx
        // (long codes are domestic-only, error 40309), so refuse before the
        // attempt and hand the model the real story plus the working
        // alternative. Without this the model saw a bare send failure and
        // invented advice ("check that your number accepts standard SMS",
        // KYP Ads, Jul 30 2026) instead of recommending WhatsApp.
        if (smsReachability(toPhone) !== "nanp") {
          return {
            ok: false,
            message:
              `sms_unreachable_destination, our texting numbers can only deliver SMS to US and Canada (+1) numbers, so a text to ${toPhone} will never arrive and no account or number setting changes that. Recommend WhatsApp for this number instead: offer to send it with send_whatsapp if WhatsApp is connected, otherwise point the owner to /dashboard/integrations/whatsapp to connect it. Voice calls, email, and dashboard alerts still work internationally.`
          };
        }
        const optOut = await checkOptOut(businessId, toPhone);
        if (!optOut.ok) {
          logger.error("dashboard-chat send_sms: opt-out check failed; refusing (fail closed)", {
            businessId,
            error: optOut.error
          });
          return { ok: false, message: "opt_out_check_failed" };
        }
        if (optOut.optedOut) {
          return {
            ok: false,
            message:
              "recipient_opted_out, this number texted STOP and cannot be messaged. Tell the owner."
          };
        }
        const config = await getMessagingConfig(businessId, undefined, { resolveRcs: true });
        let messageId: string;
        let channel: string | undefined;
        try {
          const sent = await sendSms(config, toPhone, parsed.data.body, {
            meterBusinessId: businessId
          });
          messageId = sent.id;
          channel = sent.channel;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const isQuota = /Monthly SMS limit|SMS quota blocked|throttled/i.test(message);
          logger.warn("dashboard-chat send_sms: send failed", { businessId, error: message });
          return {
            ok: false,
            message: isQuota
              ? "sms_quota_blocked, the monthly SMS limit is used up. Tell the owner; do not retry."
              : "sms_send_failed, the text did NOT go out. Tell the owner honestly."
          };
        }
        // Best-effort durable log so the text renders in the dashboard Text
        // history (source dashboard_chat). A failed insert must not fail the
        // tool call, the SMS already went out.
        try {
          const db = await createDb();
          const { error: logErr } = await db.from("sms_outbound_log").insert({
            business_id: businessId,
            to_e164: toPhone,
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
          logger.error("dashboard-chat send_sms: outbound log insert failed", {
            businessId,
            error: logErr instanceof Error ? logErr.message : String(logErr)
          });
        }
        await upsertRecipientContact(toPhone, "sms", parsed.data.contactName);
        return {
          ok: true,
          messageId,
          toE164: toPhone,
          sentBody: parsed.data.body,
          note: "Tell the owner the exact message body that was texted."
        };
      }
      case "send_whatsapp": {
        const parsed = sendWhatsAppArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        const normalized = normalizeContactNumber(parsed.data.toE164);
        if (!normalized.ok) {
          return { ok: false, message: "invalid_destination" };
        }
        const delivered = await sendWhatsApp({
          businessId,
          to: normalized.value,
          text: parsed.data.body,
          audience: "contact"
        });
        if (!delivered.ok) {
          if (delivered.reason === "not_connected") {
            return {
              ok: false,
              message:
                "whatsapp_not_connected, WhatsApp isn't connected. Point the owner to /dashboard/integrations/whatsapp."
            };
          }
          if (delivered.reason === "connection_inactive") {
            return {
              ok: false,
              message:
                "whatsapp_connection_inactive, the WhatsApp connection is inactive or expired. Point the owner to /dashboard/integrations/whatsapp to reconnect."
            };
          }
          if (delivered.reason === "template_not_approved") {
            return {
              ok: false,
              message:
                "whatsapp_window_closed, the recipient hasn't messaged on WhatsApp in 24 hours and the message template is still in Meta review. Suggest texting them with send_sms instead."
            };
          }
          return {
            ok: false,
            message: "whatsapp_send_failed, the message did NOT go out. Tell the owner honestly."
          };
        }
        await upsertRecipientContact(normalized.value, "whatsapp", parsed.data.contactName);
        return {
          ok: true,
          messageId: delivered.messageId,
          toE164: normalized.value,
          sentBody: parsed.data.body,
          via: delivered.via,
          note:
            delivered.via === "template"
              ? "Delivered through the approved template (the recipient was outside the 24-hour window). Tell the owner the exact message body that was sent."
              : "Tell the owner the exact message body that was sent."
        };
      }
      case "schedule_text": {
        const parsed = scheduleTextActionArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        const normalized = normalizeContactNumber(parsed.data.phone);
        if (!normalized.ok) {
          return { ok: false, message: "invalid_destination" };
        }
        const toPhone = normalized.value;
        // Same up-front reachability refusal as send_sms, and it matters
        // MORE here: an unreachable immediate send fails in front of the
        // model, an unreachable QUEUED send fails days later with nobody
        // watching, which is exactly the broken-promise class this tool
        // exists to end. SCHEDULING only (Bugbot): a cancel sends nothing,
        // and rows for such numbers can exist (the bare SMS path carries no
        // reachability check), so a cancel must always be able to reach
        // them.
        if (parsed.data.action !== "cancel" && smsReachability(toPhone) !== "nanp") {
          return {
            ok: false,
            message:
              `sms_unreachable_destination, our texting numbers can only deliver SMS to US and Canada (+1) numbers, so a scheduled text to ${toPhone} would sit in the queue and never arrive, and no account or number setting changes that. Recommend WhatsApp for this number instead (send_whatsapp sends now; there is no scheduled WhatsApp send). Voice calls, email, and dashboard alerts still work internationally.`
          };
        }
        // Outbound-first recipients get a contact row with the name the
        // owner used (same KYP/Ayanna rule as send_sms; the core's pin
        // write self-creates a bare row, but a bare row files nobody by
        // name). Cancels touch no new number.
        if (parsed.data.action !== "cancel") {
          await upsertRecipientContact(toPhone, "sms", parsed.data.contactName);
        }
        return await scheduleText(businessId, {
          phone: toPhone,
          action: parsed.data.action ?? "schedule",
          sendAtIso: parsed.data.sendAtIso,
          text: parsed.data.text,
          confirmed: parsed.data.confirmed
        });
      }
      case "calendar_find_slots": {
        const parsed = findSlotsArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await findSlots(businessId, parsed.data);
      }
      case "calendar_search_events": {
        const parsed = z
          .object({
            email: z.string().max(320).optional(),
            phone: z.string().max(40).optional(),
            name: z.string().max(200).optional(),
            days: z.number().int().min(1).max(60).optional()
          })
          .safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await searchCalendarEventsTool(businessId, parsed.data, {
          audience: deps.calendarSearchAudience ?? "owner"
        });
      }
      case "calendar_book_appointment": {
        const parsed = bookAppointmentArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        const booked = await book(businessId, parsed.data, null);
        if (
          !booked.ok &&
          (booked.detail === "calendar_book_failed" || booked.detail === "calendar_not_connected")
        ) {
          return { ...booked, message: bookFailureGuidance(booked.detail) };
        }
        return booked;
      }
      case "calendar_reschedule_appointment": {
        const parsed = rescheduleAppointmentArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        const rescheduled = await reschedule(businessId, parsed.data, null);
        if (!rescheduled.ok && rescheduled.detail) {
          const message = lifecycleFailureGuidance(rescheduled.detail, "reschedule");
          if (message) return { ...rescheduled, message };
        }
        // Calendly cannot move an event on the invitee's behalf: the tool
        // returns the invitee's own reschedule link. Without this steering
        // the model would confirm a new time that does not exist yet.
        if (rescheduled.ok && rescheduled.detail === "reschedule_link_created") {
          return { ...rescheduled, message: RESCHEDULE_LINK_STEERING };
        }
        return rescheduled;
      }
      case "calendar_cancel_appointment": {
        const parsed = cancelAppointmentArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        const canceled = await cancel(businessId, { ...parsed.data, cancelledSource: "dashboard" }, null);
        if (!canceled.ok && canceled.detail) {
          const message = lifecycleFailureGuidance(canceled.detail, "cancel");
          if (message) return { ...canceled, message };
        }
        return canceled;
      }
      case "calendar_join_waitlist": {
        const parsed = joinWaitlistArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        // The core carries its own model-facing guidance on failures.
        return await joinWaitlist(businessId, parsed.data, null);
      }
      // Custom tables. Every case hands straight to the shared core in
      // src/lib/custom-tables/tool-handlers.ts, which the Rowboat
      // dashboard_custom_table_* dispatch calls too, so the two paths cannot
      // drift on resolution, refusals, or steering copy.
      case "custom_table_list":
        return await customTableListTool(businessId, ctDeps);
      case "custom_table_find_rows": {
        const parsed = customTableFindRowsArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await customTableFindRowsTool(businessId, parsed.data, ctDeps);
      }
      case "custom_table_history": {
        const parsed = customTableHistoryArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await customTableHistoryTool(businessId, parsed.data, ctDeps);
      }
      case "custom_table_add_row": {
        const parsed = customTableAddRowArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await customTableAddRowTool(businessId, parsed.data, ctDeps);
      }
      case "custom_table_update_row": {
        const parsed = customTableUpdateRowArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await customTableUpdateRowTool(businessId, parsed.data, ctDeps);
      }
      case "custom_table_delete_row": {
        const parsed = customTableDeleteRowArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await customTableDeleteRowTool(businessId, parsed.data, ctDeps);
      }
      case "custom_table_undo": {
        const parsed = z
          .object({ changeId: z.number().int().positive() })
          .safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await customTableUndoTool(businessId, parsed.data, ctDeps);
      }
      case "custom_table_create": {
        const parsed = customTableCreateArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await customTableCreateTool(businessId, parsed.data, ctDeps);
      }
      case "custom_table_update_schema": {
        const parsed = customTableUpdateSchemaArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await customTableUpdateSchemaTool(businessId, parsed.data, ctDeps);
      }
      case "custom_table_delete": {
        const parsed = customTableDeleteArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await customTableDeleteTool(businessId, parsed.data, ctDeps);
      }
      case "custom_table_restore": {
        const parsed = customTableRestoreArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        return await customTableRestoreTool(businessId, parsed.data, ctDeps);
      }
      case "list_aiflows": {
        // Shared core with the Rowboat dispatcher's dashboard_list_aiflows.
        return await listAiFlowsTool(businessId, { listFlows });
      }
      case "run_aiflow": {
        const parsed = runAiflowArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        // Shared core with the Rowboat dispatcher's dashboard_run_aiflow.
        return await runAiFlowTool(businessId, parsed.data, { listFlows, enqueueFlowRun });
      }
      case "edit_aiflow": {
        const parsed = editAiflowArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        // Shared core (edit-flow-tool.ts): validated in-place edit, the
        // compile pipeline refuses anything short of a clean definition, so
        // a live flow is never left half-edited.
        return await editAiFlowTool(businessId, parsed.data, {
          listFlows,
          compileEdit: compileFlowEdit,
          persistUpdate: persistFlowUpdate,
          ...(deps.flowEditSurfaceKind !== undefined
            ? { surfaceKind: deps.flowEditSurfaceKind }
            : {}),
          ...(deps.flowEditSource !== undefined ? { editSource: deps.flowEditSource } : {}),
          ...(deps.flowEditActor !== undefined ? { editActor: deps.flowEditActor } : {})
        });
      }
      case "undo_aiflow_edit": {
        const parsed = undoAiflowArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        // Shared core (undo-flow-tool.ts): restore the previous definition
        // through updateAiFlow, so the restore validates and is snapshotted
        // like any other edit.
        return await undoAiFlowEdit(businessId, parsed.data, {
          listFlows,
          ...(deps.flowEditSource !== undefined ? { editSource: deps.flowEditSource } : {}),
          ...(deps.flowEditActor !== undefined ? { editActor: deps.flowEditActor } : {})
        });
      }
      case "generate_image": {
        const parsed = generateImageArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        // Same core the Rowboat dashboard_generate_image dispatch calls:
        // budget gate → 3-per-thread limit → generate → store → meter. The
        // result's markdown is what the model must embed so the chat UI
        // renders the image inline.
        return await generateImage(businessId, parsed.data.prompt, {
          aspectRatio: normalizeAspectRatio(parsed.data.aspectRatio),
          ...(parsed.data.inputImageUrl ? { inputImageRef: parsed.data.inputImageUrl } : {})
        });
      }
      case "update_notification_preferences": {
        const parsed = updateNotificationPreferencesArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        // FULL boolean control on this surface: the chat route only declares
        // the tool when the authed caller passed manage_settings this turn
        // (see ActionToolGates.update_notification_preferences).
        const result = await applyNotificationToggles(businessId, parsed.data);
        if (!result.ok) return result;
        return {
          ok: true,
          ...result.data,
          note: "Tell the owner exactly which alerts were changed and their new state."
        };
      }
      case "flag_contact_spam": {
        const parsed = flagContactSpamArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        // Shared core: opt-out suppression (load-bearing, fails honestly) →
        // pending-run cancels → contact tag. Never throws.
        return await flagSpam(businessId, parsed.data);
      }
      case "set_contact_reply_mode": {
        const parsed = setContactReplyModeArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        // Shared core: reply-mode write (load-bearing, fails honestly) →
        // pending-run cancels on suppress. Never throws.
        return await setReplyMode(businessId, parsed.data);
      }
      case "claim_lead": {
        const lead = typeof call.args.lead === "string" ? call.args.lead.trim() : "";
        if (!lead) return { ok: false, message: "lead is required" };
        if (!deps.claimCaller) {
          return {
            ok: false,
            message: "I can't tell who is asking, so I didn't assign anyone."
          };
        }
        const teammate =
          typeof call.args.teammate_name === "string" ? call.args.teammate_name.trim() : "";
        return await claimLead(
          {
            businessId,
            lead,
            teammateName: teammate || null,
            actor: deps.claimCaller
          }
        );
      }
      case "manage_employee": {
        const parsed = manageEmployeeArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        // Shared core: the same db helpers the Employees page writes through,
        // so the AI path and the page cannot drift. Never throws.
        return await manageRoster(businessId, parsed.data);
      }
      case "resolve_knowledge_conflict": {
        const parsed = resolveKnowledgeConflictArgsSchema.safeParse(call.args);
        if (!parsed.success) {
          return { ok: false, message: `invalid_args:${parsed.error.issues[0]?.message}` };
        }
        // Owner-only, through the shared chat core: the same
        // resolveConflict path, rate limit, and undo as the dashboard
        // card. The speaker is the surface's verified caller, never the
        // model: claimCaller carries the role, and the actor is the
        // canonical key (their normalized email, or the flow-edit actor
        // when the surface has no email), the same key the card
        // computes, so both paths share one budget and one actor.
        // A missing or non-owner speaker refuses here, before any read.
        const result = await resolveFromChat(
          {
            businessId,
            ...(parsed.data.conflict_id ? { conflictId: parsed.data.conflict_id } : {}),
            ...(parsed.data.fact ? { fact: parsed.data.fact } : {}),
            ...(parsed.data.confirmed_value !== undefined
              ? { confirmedValue: parsed.data.confirmed_value }
              : {}),
            ...(parsed.data.revert === true ? { revert: true } : {}),
            ...(parsed.data.dismiss === true ? { dismiss: true } : {}), // pragma: allowlist secret
            actor: knowledgeConflictActorKey(deps.claimCaller?.email, deps.flowEditActor),
            role: deps.claimCaller?.role ?? null
          },
          { listConflicts }
        );
        if (!result.ok) {
          return { ok: false, code: result.code, message: result.message };
        }
        return {
          ok: true,
          resolved: result.resolved,
          undone: result.undone,
          conflictId: result.conflictId,
          ...(result.confirmedValue !== undefined
            ? { confirmedValue: result.confirmedValue }
            : {}),
          ...(result.dismissed === true ? { dismissed: true } : {}), // pragma: allowlist secret
          edits: result.edits,
          message: result.message,
          note: `Tell the owner exactly what changed: ${result.message}`
        };
      }
    }
  } catch (err) {
    // A tool blow-up must never kill the chat turn, degrade to an honest
    // failure the model can relay to the owner.
    logger.warn("dashboard-chat action tool failed", {
      businessId,
      tool: call.name,
      error: err instanceof Error ? err.message : String(err)
    });
    return {
      ok: false,
      message: "The tool failed unexpectedly. Tell the owner it did not complete, never pretend it did."
    };
  }
}
