"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { isSelectableCalendarAccount } from "@/lib/ai-flows/calendar-account-select";
import Link from "next/link";
import { Card } from "@/components/ui/Card";
import { Plus, Trash2, ArrowUp, ArrowDown, Sparkles, Pencil, Copy } from "lucide-react";
import {
  BROWSE_ACTION_KINDS,
  ENGINE_PROVIDED_VARS,
  FLOW_STEP_TYPES,
  GOAL_EVENT_KINDS,
  MATH_OPERATIONS,
  MAX_BRANCH_ARMS,
  MAX_EXTRACT_FIELDS,
  MAX_GOAL_EVENTS,
  VOICE_STEP_TYPES,
  TRIGGER_CONDITION_TYPES,
  HTTP_METHODS,
  type AiFlowDefinition,
  type BranchStep,
  type FlowStep,
  type CallWindow,
  type FlowTimeWindow,
  type FlowTrigger,
  type StepCondition,
  type TriggerCondition
} from "@/lib/ai-flows/schema";
import { preservedDebugMax } from "@/lib/ai-flows/debug-roundtrip";
import {
  defaultEnabledCallWindow,
  defaultEnabledOfferWindow,
  defaultEnabledQuietHours,
  defaultEnabledTimeWindow,
  resolveFlowEditorTimezone,
  savedOrEditorTimezone,
  type FlowEditorTimezoneInput
} from "@/lib/ai-flows/editor-timezone";
import { ownerAllowsFlowDelete } from "@/lib/ai-flows/flow-delete-confirm";
import { campaignEngagementTagOptions } from "@/lib/campaigns/tags";
import { AiFlowCanvas } from "@/components/dashboard/AiFlowCanvas";
import { BrowseActionDemoPanel } from "@/components/dashboard/BrowseActionDemoPanel";
import { BrowseActionPagePicker } from "@/components/dashboard/BrowseActionPagePicker";
import { BrowseActionTryPanel } from "@/components/dashboard/BrowseActionTryPanel";
import {
  findStepById,
  flattenForDisplay,
  hasBranchStep,
  stepIdsBefore,
  insertStepAt,
  moveStepById,
  patchStepById,
  removeStepById,
  varsInScopeBefore,
  varsProducedByStep,
  type StepContainerRef
} from "@/lib/ai-flows/tree";
import { flowStepsIncludeBrowseAction } from "@/lib/ai-flows/browse-action-tree";
import type { AiFlowRow } from "@/lib/ai-flows/db";
import {
  STEP_TYPE_LABELS,
  STEP_TYPE_HELP,
  CONDITION_LABELS,
  BROWSE_ACTION_LABELS,
  friendlyFlowSummary
} from "@/components/dashboard/aiflow-labels";
import { getAiFlowExampleCopy, type AiFlowExampleCopy } from "@/lib/ai-flows/examples";
import { flowHasCalendarTrigger } from "@/lib/calendly/reauth-copy";
import {
  variablesPaletteGroups,
  type VariablePaletteEntry
} from "@/lib/ai-flows/variables-palette";
import {
  documentReceiptTemplate,
  newLeadIntakeTemplate,
  reviewRequestTemplate
} from "@/lib/ai-flows/templates";
import { ReviewRequestCard } from "@/components/dashboard/ReviewRequestCard";
import { DocumentReceiptCard } from "@/components/dashboard/DocumentReceiptCard";
import { NewLeadIntakeCard } from "@/components/dashboard/NewLeadIntakeCard";
import { FlowEnabledStatusPill } from "@/components/dashboard/FlowEnabledStatusPill";
import { StarterWebhookGateBanner } from "@/components/dashboard/StarterWebhookGateBanner";
import {
  webhookFlowBlockedOnStarter,
  webhookTriggerBlockedOnStarter
} from "@/lib/ai-flows/webhook-sources";
import type { DismissibleCardKey } from "@/lib/dashboard/dismissed-cards";
import {
  ContactRefPicker,
  type PickerPerson,
  type PickerRef
} from "@/components/dashboard/ContactRefPicker";
import { SortControl, type SortOption } from "@/components/dashboard/SortControl";
import { sortRows } from "@/lib/dashboard/sort";
import { usePersistentSort } from "@/components/dashboard/usePersistentSort";
import { useUnsavedChangesWarning } from "@/components/dashboard/useBusinessConfigSave";

/** One connected Meta Page, for the flow editor Page picker. */
type MetaPageOption = {
  pageId: string;
  pageName: string | null;
  label: string | null;
  instagramAccountId?: string | null;
};

// Sort fields for the flows list. Default is "last run" desc, matching the
// server's activity ordering so the list opens unchanged.
const AIFLOW_SORT_OPTIONS: SortOption[] = [
  { key: "last_run_at", label: "Last run" },
  { key: "name", label: "Name" },
  { key: "created_at", label: "Created" },
  { key: "updated_at", label: "Updated" }
];

function aiFlowSortValue(row: AiFlowRow, field: string): string | number | null | undefined {
  if (field === "name") return row.name;
  if (field === "created_at") return row.created_at;
  if (field === "updated_at") return row.updated_at;
  return row.last_run_at;
}

// Mirrors EMAIL_PROVIDER_CONFIG_KEYS in src/lib/voice-tools/connections.ts,
// that module is server-only (it pulls in the service-role Supabase client),
// so the client bundle keeps its own copy of these three string keys.
const EMAIL_CONNECTION_KEYS = ["google-mail", "gmail", "google", "outlook"];

/** A connected owner mailbox the editor can offer as an email "From". */
export type EmailConnectionOption = { id: string; label: string };

/** A calendar-capable connected account the calendar trigger can watch. */
export type CalendarAccountOption = { id: string; label: string };

/** A team member with an email, offered in the cc/bcc "Add employee" picker. */
export type EmployeeEmailOption = { name: string; email: string };

/** A shareable business document, offered in the share_document step picker. */
export type DocumentOption = { id: string; title: string; expired: boolean };

/** A saved agent, offered in the run_agent step picker. */
export type AgentOption = { id: string; name: string; enabled: boolean };

/** A business custom table, offered in the add_table_row step picker. */
export type CustomTableOption = {
  id: string;
  name: string;
  fields: Array<{ id: string; label: string }>;
};

const inputClass =
  "w-full rounded-md border border-parchment/15 bg-deep-ink/40 px-3 py-2 text-sm text-parchment placeholder:text-parchment/30 focus:border-signal-teal focus:outline-none";
const labelClass = "block text-xs font-medium text-parchment/60 mb-1";

/**
 * "+ field" for every extraction step, in one place so the cap is enforced
 * identically. At the cap the button becomes a plain-words explanation instead
 * of letting the owner add a field they can only discover is invalid on save.
 * A wider parse belongs in a SECOND extraction step anyway: each step is its
 * own AI read, and a narrower read is a more accurate one.
 */
function AddFieldButton({
  count,
  onAdd
}: {
  count: number;
  onAdd: () => void;
}) {
  if (count >= MAX_EXTRACT_FIELDS) {
    return (
      <p className="text-xs text-parchment/40">
        That is the most fields one step can read ({MAX_EXTRACT_FIELDS}). To pull more, add
        another extraction step after this one: each step is a separate read, and shorter
        lists are read more accurately.
      </p>
    );
  }
  return (
    <button onClick={onAdd} className="text-xs text-signal-teal hover:underline">
      + field
    </button>
  );
}

/** How the workflow starts. Mirrors TRIGGER_CHANNELS in the schema. */
const CHANNEL_LABELS: Record<FlowTrigger["channel"], string> = {
  sms: "Inbound text (SMS)",
  manual: "Manual: Run now button",
  schedule: "On a schedule",
  email: "Inbound email (your connected inbox)",
  tenant_email: "Inbound email (AI coworker's mailbox)",
  webhook: "Webhook (Zapier, Make, or API)",
  calendar: "Calendar event",
  contact_created: "Contact created",
  tag_changed: "Tag added / removed on a contact",
  owner_assigned: "Contact assigned an owner",
  birthday: "Contact's birthday",
  inbound_call_completed: "Inbound call ended",
  voice: "Voice call routing"
};

/** Step types available for a voice flow vs. every other (batch) channel. */
const VOICE_STEP_TYPE_SET = new Set<string>(VOICE_STEP_TYPES);
// The classic form editor offers every batch step EXCEPT branch: nested arm
// steps need the visual canvas builder to author (an existing branch flow
// still loads/saves here untouched).
const NON_VOICE_STEP_TYPES = FLOW_STEP_TYPES.filter(
  (t) => !VOICE_STEP_TYPE_SET.has(t) && t !== "branch"
);
// The visual canvas builder owns branch authoring, so its picker offers every
// batch step INCLUDING branch.
const VISUAL_BATCH_STEP_TYPES = FLOW_STEP_TYPES.filter((t) => !VOICE_STEP_TYPE_SET.has(t));
/** localStorage key for the Visual | Classic editor preference. */
const EDITOR_MODE_STORAGE_KEY = "aiflow-editor-mode";

// Shown when a save landed but the list refresh failed: the flow saved,
// the list on screen may be stale. Neutral copy, never an error.
const SAVE_NOTICE_TEXT =
  "Saved, but the list did not refresh. Reload the page to see the latest.";
/** The review-request starter's flow name (the link arg is irrelevant here). */
const REVIEW_STARTER_NAME = reviewRequestTemplate("https://example.invalid").name;
/** The document-receipt starter's flow name. */
const DOC_RECEIPT_STARTER_NAME = documentReceiptTemplate().name;
/** The New Lead Intake starter's flow name. */
const NEW_LEAD_INTAKE_STARTER_NAME = newLeadIntakeTemplate().name;
/** Inbound voice flows route a live caller; outbound flows place one call. */
const INBOUND_VOICE_STEP_TYPES = VOICE_STEP_TYPES.filter((t) => t !== "outbound_call");
const OUTBOUND_VOICE_STEP_TYPES = ["outbound_call"] as const;

type EditorState = {
  id: string | null;
  name: string;
  enabled: boolean;
  suppressDefaultReply: boolean;
  /** Kick the worker on enqueue instead of waiting for its next tick. */
  startImmediately: boolean;
  captureStepScreenshots: boolean;
  /** Round-tripped so a tenant save does not strip an existing admin max window. */
  debugLevel?: "max";
  debugMaxUntil?: string;
  /** Cancel a contact's pending runs of this flow when they text back. */
  stopOnResponse: boolean;
  /** Pause a contact's follow-up for N days when they reply, then resume (null = off). */
  pauseOnResponseDays: number | null;
  /** Uncheck to enroll each contact at most once (GHL "allow re-entry"). */
  allowReentry: boolean;
  /** Uncheck to still message contacts who already have an appointment booked. */
  skipIfBooked: boolean;
  /** Let the texting coworker enroll the customer it's texting with. */
  agentInvocable: boolean;
  /** Voice call routing: frame this flow's alert texts in a row of asterisks. */
  starAlerts: boolean;
  /** Leave this flow's runs out of the daily/weekly summary email. */
  hideFromDigest: boolean;
  channel: FlowTrigger["channel"];
  correlationWindowMinutes: number;
  conditions: TriggerCondition[];
  scheduleMode: "daily" | "every";
  scheduleTime: string;
  scheduleTimezone: string;
  scheduleDays: number[];
  scheduleEvery: number;
  emailConnectionId: string;
  /** Calendar trigger: which calendar(s) to watch. */
  calendarSource: "primary" | "shared" | "both";
  /** Calendar trigger: fire on new events, ahead of a start, after an end, or on cancel. */
  calendarOn: "event_created" | "event_start" | "event_end" | "event_canceled";
  /** Calendar trigger (event_start): minutes before the start to run. */
  calendarLeadMinutes: number;
  /** Calendar trigger (event_end): minutes after the ACTUAL end to run (0 = right away). */
  calendarFollowMinutes: number;
  /** Calendar trigger: workspace connection row id, "" = the automatic account. */
  calendarConnectionId: string;
  /** Calendar trigger: one run per guest instead of one run per event. */
  calendarPerGuest: boolean;
  /** Voice trigger: the E.164 caller id that fires inbound routing. */
  voiceFromE164: string;
  /** Voice trigger: a saved person whose live number matches the caller instead. */
  voiceFromRef: PickerRef | null;
  /** Voice trigger direction: "inbound" matches a caller; "outbound" places a call. */
  voiceDirection: "inbound" | "outbound";
  /** Outbound voice only: auto-dial on the schedule fields above (else manual). */
  voiceOutboundScheduled: boolean;
  /** tag_changed trigger: the tag to watch ("" = any tag). */
  tagChangedTag: string;
  /** tag_changed trigger: fire when the tag is added or removed. */
  tagChangedChange: "added" | "removed";
  /** birthday trigger: local send time (24h HH:MM). */
  birthdayTime: string;
  /** birthday trigger: IANA zone ("" = the business timezone). */
  birthdayTimezone: string;
  /** inbound_call_completed: days before the same phone can enroll again. */
  reenrollAfterDays: number;
  /** Flow-level drip pacing: minutes between bulk-enqueued runs (null = off). */
  dripIntervalMinutes: number | null;
  /**
   * Multi-trigger (OR) support: the OTHER triggers in the flow's set, as
   * stored FlowTrigger objects, the per-channel fields above always hold the
   * ONE trigger currently being edited. `editingTriggerIndex` is that
   * trigger's position within the full ordered set (composed at save/switch
   * time by inserting the edited trigger back among these).
   */
  extraTriggers: FlowTrigger[];
  editingTriggerIndex: number;
  /** Flow-level business-hours gate on communication steps (null = always). */
  timeWindow: FlowTimeWindow | null;
  steps: FlowStep[];
};

function editorTz(
  businessTimezone: string | null | undefined,
  timeWindowTimezone?: string | null
): FlowEditorTimezoneInput {
  return { businessTimezone, timeWindowTimezone };
}

function emptyEditor(businessTimezone?: string | null): EditorState {
  return {
    id: null,
    name: "",
    enabled: true,
    suppressDefaultReply: false,
    startImmediately: false,
    captureStepScreenshots: false,
    stopOnResponse: false,
    pauseOnResponseDays: null,
    allowReentry: true,
    skipIfBooked: true,
    agentInvocable: false,
    starAlerts: false,
    hideFromDigest: false,
    channel: "sms",
    correlationWindowMinutes: 10,
    conditions: [{ type: "has_url" }],
    scheduleMode: "daily",
    scheduleTime: "08:30",
    scheduleTimezone: savedOrEditorTimezone(undefined, editorTz(businessTimezone)),
    scheduleDays: [],
    scheduleEvery: 60,
    emailConnectionId: "",
    calendarSource: "both",
    calendarOn: "event_created",
    calendarLeadMinutes: 30,
    calendarFollowMinutes: 0,
    calendarConnectionId: "",
    calendarPerGuest: false,
    voiceFromE164: "",
    voiceFromRef: null,
    voiceDirection: "inbound",
    voiceOutboundScheduled: false,
    tagChangedTag: "",
    tagChangedChange: "added",
    birthdayTime: "09:00",
    birthdayTimezone: "",
    reenrollAfterDays: 60,
    dripIntervalMinutes: null,
    extraTriggers: [],
    editingTriggerIndex: 0,
    timeWindow: null,
    steps: []
  };
}

/** The flow's full ordered trigger set with the edited trigger re-inserted. */
function composeTriggerSet(s: EditorState): FlowTrigger[] {
  const full = [...s.extraTriggers];
  const at = Math.min(Math.max(0, s.editingTriggerIndex), full.length);
  full.splice(at, 0, editorTrigger(s));
  return full;
}

/** Switch which trigger of the set the per-channel fields edit. */
function selectTriggerForEdit(
  s: EditorState,
  index: number,
  businessTimezone?: string | null
): EditorState {
  const full = composeTriggerSet(s);
  const clamped = Math.min(Math.max(0, index), full.length - 1);
  const chosen = full[clamped];
  const rest = full.filter((_, i) => i !== clamped);
  return {
    ...s,
    ...triggerToEditorFields(chosen, editorTz(businessTimezone, s.timeWindow?.timezone)),
    extraTriggers: rest,
    editingTriggerIndex: clamped
  };
}

/** Trigger-derived editor fields (shared by editorFromRow + the AI generator). */
function triggerToEditorFields(trigger: FlowTrigger, tz: FlowEditorTimezoneInput): Pick<
  EditorState,
  | "channel"
  | "correlationWindowMinutes"
  | "conditions"
  | "scheduleMode"
  | "scheduleTime"
  | "scheduleTimezone"
  | "scheduleDays"
  | "scheduleEvery"
  | "emailConnectionId"
  | "calendarSource"
  | "calendarOn"
  | "calendarLeadMinutes"
  | "calendarFollowMinutes"
  | "calendarConnectionId"
  | "calendarPerGuest"
  | "voiceFromE164"
  | "voiceFromRef"
  | "voiceDirection"
  | "voiceOutboundScheduled"
  | "tagChangedTag"
  | "tagChangedChange"
  | "birthdayTime"
  | "birthdayTimezone"
  | "reenrollAfterDays"
> {
  const base = {
    channel: trigger.channel,
    correlationWindowMinutes: 10,
    conditions: [] as TriggerCondition[],
    scheduleMode: "daily" as const,
    scheduleTime: "08:30",
    scheduleTimezone: savedOrEditorTimezone(undefined, tz),
    scheduleDays: [] as number[],
    scheduleEvery: 60,
    emailConnectionId: "",
    calendarSource: "both" as const,
    calendarOn: "event_created" as const,
    calendarLeadMinutes: 30,
    calendarFollowMinutes: 0,
    calendarConnectionId: "",
    calendarPerGuest: false,
    voiceFromE164: "",
    voiceFromRef: null as PickerRef | null,
    voiceDirection: "inbound" as const,
    voiceOutboundScheduled: false,
    tagChangedTag: "",
    tagChangedChange: "added" as const,
    birthdayTime: "09:00",
    birthdayTimezone: "",
    reenrollAfterDays: 60
  };
  switch (trigger.channel) {
    case "sms":
      return {
        ...base,
        correlationWindowMinutes: trigger.correlationWindowMinutes ?? 10,
        conditions: trigger.conditions
      };
    case "manual":
      return base;
    case "schedule":
      if (trigger.everyMinutes !== undefined) {
        return { ...base, scheduleMode: "every", scheduleEvery: trigger.everyMinutes };
      }
      return {
        ...base,
        scheduleTime: trigger.time ?? "08:30",
        scheduleTimezone: savedOrEditorTimezone(trigger.timezone, tz),
        scheduleDays: trigger.daysOfWeek ?? []
      };
    case "email":
      return {
        ...base,
        conditions: trigger.conditions,
        emailConnectionId: trigger.connectionId
      };
    case "tenant_email":
      return { ...base, conditions: trigger.conditions };
    case "webhook":
      return { ...base, conditions: trigger.conditions };
    case "contact_created":
      return { ...base, conditions: trigger.conditions };
    case "tag_changed":
      return {
        ...base,
        conditions: trigger.conditions,
        tagChangedTag: trigger.tag ?? "",
        tagChangedChange: trigger.change ?? "added"
      };
    case "owner_assigned":
      return { ...base, conditions: trigger.conditions };
    case "birthday":
      return {
        ...base,
        conditions: trigger.conditions,
        birthdayTime: trigger.time ?? "09:00",
        birthdayTimezone: trigger.timezone ?? ""
      };
    case "inbound_call_completed":
      return {
        ...base,
        conditions: trigger.conditions,
        reenrollAfterDays: trigger.reenrollAfterDays ?? 60
      };
    case "calendar":
      return {
        ...base,
        conditions: trigger.conditions,
        calendarSource: trigger.calendar ?? "both",
        calendarOn: trigger.on,
        calendarLeadMinutes: trigger.leadMinutes ?? 30,
        calendarFollowMinutes: trigger.followMinutes ?? 0,
        calendarConnectionId: trigger.connectionId ?? "",
        calendarPerGuest: trigger.perGuest === true
      };
    case "voice": {
      const scheduled =
        trigger.direction === "outbound" &&
        (trigger.everyMinutes !== undefined ||
          (trigger.time !== undefined && trigger.timezone !== undefined));
      const sched = scheduled
        ? trigger.everyMinutes !== undefined
          ? { scheduleMode: "every" as const, scheduleEvery: trigger.everyMinutes }
          : {
              scheduleMode: "daily" as const,
              scheduleTime: trigger.time ?? "08:30",
              scheduleTimezone: savedOrEditorTimezone(trigger.timezone, tz),
              scheduleDays: trigger.daysOfWeek ?? []
            }
        : {};
      return {
        ...base,
        ...sched,
        voiceFromE164: trigger.fromE164 ?? "",
        voiceFromRef: trigger.fromRef ?? null,
        voiceDirection: trigger.direction === "outbound" ? "outbound" : "inbound",
        voiceOutboundScheduled: scheduled
      };
    }
  }
}

/** Pause days from a saved pauseOnResponse option, or null when unset/invalid. */
function pauseOnResponseDaysOrNull(value: unknown): number | null {
  if (!value || typeof value !== "object") return null;
  const days = (value as { days?: unknown }).days;
  return typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= 30
    ? days
    : null;
}

function editorFromRow(row: AiFlowRow, businessTimezone?: string | null): EditorState {
  const def = row.definition;
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    suppressDefaultReply: def.options?.suppressDefaultReply ?? false,
    startImmediately: def.options?.startImmediately ?? false,
    captureStepScreenshots: def.options?.captureStepScreenshots ?? false,
    ...preservedDebugMax(def.options),
    stopOnResponse: def.options?.stopOnResponse ?? false,
    pauseOnResponseDays: pauseOnResponseDaysOrNull(def.options?.pauseOnResponse),
    allowReentry: def.options?.allowReentry ?? true,
    skipIfBooked: def.options?.skipIfBooked ?? true,
    agentInvocable: def.options?.agentInvocable ?? false,
    starAlerts: def.options?.starAlerts ?? false,
    hideFromDigest: def.options?.hideFromDigest ?? false,
    ...triggerToEditorFields(def.trigger, editorTz(businessTimezone, def.timeWindow?.timezone)),
    extraTriggers: def.triggers ?? [],
    editingTriggerIndex: 0,
    timeWindow: def.timeWindow ?? null,
    dripIntervalMinutes: def.drip?.intervalMinutes ?? null,
    steps: def.steps
  };
}

/** A NEW (unsaved) editor pre-loaded from a definition, used by AI generate
 *  and the "Adapt with AI" library hand-off. Starts disabled for review.
 *  Does not copy debugLevel: a new flow has no admin window to preserve. */
function editorFromDefinition(
  def: AiFlowDefinition,
  name: string,
  businessTimezone?: string | null
): EditorState {
  return {
    id: null,
    name,
    enabled: false,
    suppressDefaultReply: def.options?.suppressDefaultReply ?? false,
    startImmediately: def.options?.startImmediately ?? false,
    captureStepScreenshots: def.options?.captureStepScreenshots ?? false,
    stopOnResponse: def.options?.stopOnResponse ?? false,
    pauseOnResponseDays: pauseOnResponseDaysOrNull(def.options?.pauseOnResponse),
    allowReentry: def.options?.allowReentry ?? true,
    skipIfBooked: def.options?.skipIfBooked ?? true,
    agentInvocable: def.options?.agentInvocable ?? false,
    starAlerts: def.options?.starAlerts ?? false,
    hideFromDigest: def.options?.hideFromDigest ?? false,
    ...triggerToEditorFields(def.trigger, editorTz(businessTimezone, def.timeWindow?.timezone)),
    extraTriggers: def.triggers ?? [],
    editingTriggerIndex: 0,
    timeWindow: def.timeWindow ?? null,
    dripIntervalMinutes: def.drip?.intervalMinutes ?? null,
    steps: def.steps
  };
}

function freshStepId(): string {
  return `s_${(crypto.randomUUID?.() ?? String(Date.now())).slice(0, 8)}`;
}

function newStep(type: FlowStep["type"], examples: AiFlowExampleCopy): FlowStep {
  const id = freshStepId();
  switch (type) {
    case "extract_url":
      return { id, type, saveAs: "lead_url" };
    case "browse_extract":
      return { id, type, urlVar: "lead_url", fields: [{ name: examples.contactVar, description: "" }] };
    case "extract_text":
      return { id, type, fields: [{ name: examples.contactVar, description: "" }] };
    case "email_extract":
      return {
        id,
        type,
        connectionId: "",
        fromContains: "",
        lookbackMinutes: 60,
        fillOnlyEmpty: true,
        fields: [{ name: examples.contactVar, description: "" }]
      };
    case "doc_extract":
      return {
        id,
        type,
        fields: [{ name: "renewal_date", description: "The policy/renewal date, YYYY-MM-DD" }]
      };
    case "send_sms":
      return { id, type, to: `{{vars.${examples.contactVar}}}`, body: "" };
    case "send_whatsapp":
      return { id, type, to: `{{vars.${examples.contactVar}}}`, body: "" };
    case "reply_to_comment":
      // Public by default: the safe one. Instagram allows only ONE private
      // reply per comment, so that mode is a deliberate choice, not a default.
      return { id, type, replyMode: "public", body: "" };
    case "send_email":
      return { id, type, to: "", subject: "", body: "" };
    case "email_organize":
      return {
        id,
        type,
        messageIdTemplate: "{{trigger.message_id}}",
        archive: true,
        markRead: true
      };
    case "approval_gate":
      return { id, type, prompt: "Send this message?" };
    case "notify_owner":
      return { id, type, message: "" };
    case "notify_lead_owner":
      return { id, type, message: "", phoneVar: examples.contactVar };
    case "http_call":
      return { id, type, label: "", method: "POST", path: "", bodyTemplate: "", saveAs: "" };
    case "warm_call":
      return {
        id,
        type,
        phoneVar: examples.contactVar,
        nameVar: "lead_name",
        responseMinutes: 5
      };
    case "route_to_team":
      return {
        id,
        type,
        offerTemplate:
          "New lead {{vars.lead_name}} ({{vars.lead_phone}}) in {{vars.location}}. " +
          "Reply 1 to claim or 2 to pass by {{offer.deadline}}.\n" +
          'You can also reply "1, <ETA>" to claim and tell us when you\'ll reach out ' +
          '(e.g. "1, 20 min").\n' +
          'Passing? You can reply "2, <reason>" to tell us why (e.g. "2, out of town").',
        responseMinutes: 10,
        ownerFallbackTemplate:
          "No agent claimed {{vars.lead_name}} ({{vars.lead_phone}}). It's back to you."
        // claimedNotifyTemplate is optional and omitted by default, an empty
        // string would fail the schema's min(1)-when-present rule on save.
      };
    case "browse_action":
      return {
        id,
        type,
        urlVar: "lead_url",
        actions: [{ kind: "click_text", target: "" }]
      };
    case "recall_url":
      return { id, type, keyFromTrigger: "participants", saveAs: "saved_url" };
    case "upsert_customer":
      return { id, type, phoneVar: "lead_phone", nameVar: "lead_name", emailVar: "lead_email" };
    case "add_table_row":
      // tableId is filled from the picker; the empty string never saves (the
      // API validates the table exists for this business).
      return { id, type, tableId: "", values: {} };
    case "update_contact":
      return { id, type, phoneVar: "lead_phone", addTags: ["Contacted"], removeTags: ["New Lead"] };
    case "classify":
      return {
        id,
        type,
        textVar: "reply_text",
        saveAs: "intent",
        categories: [
          { value: "wants_a_call", description: "asks to talk, call, book, or schedule" },
          { value: "not_interested", description: "declines or asks to stop" }
        ]
      };
    case "generate_image":
      return { id, type, promptTemplate: "", saveAs: "image_url" };
    case "share_document":
      // documentId is filled from the picker; the placeholder uuid never
      // saves (the API validates the document exists for this business).
      return {
        id,
        type,
        documentId: "",
        to: `{{vars.${examples.contactVar}}}`,
        via: "sms",
        messageTemplate: "Here it is: {{share_url}}"
      };
    case "run_agent":
      // agentId is filled from the picker; the empty id never saves (the API
      // validates the agent exists + is enabled for this business).
      return {
        id,
        type,
        agentId: "",
        input: "{{trigger.windowText}}",
        saveAs: "agent_output"
      };
    case "sleep":
      return { id, type, minutes: 300 };
    case "wait_for_reply":
      return { id, type, phoneVar: examples.contactVar, saveAs: "reply_text", timeoutMinutes: 300 };
    case "follow_up_cadence":
      return {
        id,
        type,
        source: "stored",
        phoneVar: examples.contactVar,
        emailVar: "lead_email",
        nameVar: "lead_name"
      };
    case "place_ai_call":
      return {
        id,
        type,
        toVar: examples.contactVar,
        personaTemplate:
          "Hi, I'm calling with the office. How are you today? We're following up, is now a good time to talk?",
        notifyE164: "",
        saveAs: "call_outcome"
      };
    case "arm_voice_transfer":
      return { id, type, toE164: "", windowMinutes: 20 };
    case "goal":
      return { id, type, label: "Appointment booked", events: [{ kind: "appointment_booked" }] };
    case "math":
      return { id, type, operation: "add", left: "{{vars.lead_score}}", right: "10", saveAs: "lead_score" };
    case "check_calendar":
      return {
        id,
        type,
        emailTemplate: "{{vars.lead_email}}",
        phoneTemplate: "{{vars.lead_phone}}",
        nameTemplate: "{{vars.lead_name}}",
        days: 14,
        saveAs: "already_scheduled"
      };
    case "branch":
      // Authored via the visual canvas builder; the classic form never offers
      // this type (NON_VOICE_STEP_TYPES filters it) but the switch stays
      // exhaustive over FlowStep["type"].
      return {
        id,
        type,
        question: "Which path?",
        branches: [
          {
            id: freshStepId(),
            label: "Path 1",
            condition: { var: examples.contactVar, notEquals: "none" },
            steps: []
          }
        ],
        else: []
      };
    case "ring_handoff":
      return { id, type, toE164: "", ringSeconds: 20 };
    case "voice_brief":
      return { id, type, fromE164: "", noteTemplate: "", withinMinutes: 30 };
    case "wait_for_call":
      return { id, type, fromE164: "", withinMinutes: 30, timeoutMinutes: 60 };
    case "voice_ai_intake":
      return {
        id,
        type,
        notifyE164: "",
        persona: "",
        captureFields: ["name", "phone", "reason for calling"]
      };
    case "voice_transfer":
      return { id, type, toE164: "", whisper: "" };
    case "outbound_call":
      return {
        id,
        type,
        toE164: "",
        notifyE164: "",
        persona: "",
        captureFields: ["name", "phone", "reason for calling"]
      };
  }
}

/**
 * Deep-clone a step with fresh ids, for the per-step duplicate button. A
 * branch clone refreshes every nested step/arm id too, step ids must stay
 * unique across the whole flow tree.
 */
function duplicateOf(step: FlowStep): FlowStep {
  const clone = { ...(JSON.parse(JSON.stringify(step)) as FlowStep), id: freshStepId() };
  if (clone.type === "branch") {
    clone.branches = clone.branches.map((arm) => ({
      ...arm,
      id: freshStepId(),
      steps: arm.steps.map(duplicateOf)
    }));
    clone.else = clone.else.map(duplicateOf);
  }
  return clone;
}

/** All vars produced by steps BEFORE `index`, the legal targets for a `when`. */
function varsProducedBefore(steps: FlowStep[], index: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < index; i++) {
    for (const v of varsProducedByStep(steps[i])) {
      if (!seen.has(v)) {
        seen.add(v);
        out.push(v);
      }
    }
  }
  return out;
}

/**
 * Save-time condition cleanup: a from_matches with a picked ref must not also
 * carry stale text (exactly-one rule), and an empty text value is dropped so
 * the semantic "needs a sender" message shows instead of a zod min(1) error.
 * The final from_matches value is also reconciled against the Page pins:
 * typing keeps pins while the value is still an incomplete Meta source (a
 * prefix like "facebook" or an extension like "facebook_lead_ads_v2"), but
 * a saved flow must never carry a field_equals pin its source cannot match,
 * so the pins drop here regardless of isIncompleteMetaSourceValue. An exact
 * Meta source keeps its matching pin and drops only a mismatched one.
 * field_equals is picker-only (the condition dropdown never offers it), so
 * the only pins this can drop are Page pins on Meta webhook flows.
 */
function sanitizeConditions(conditions: TriggerCondition[]): TriggerCondition[] {
  const cleaned = conditions.map((c) =>
    c.type === "from_matches"
      ? { ...c, value: c.ref ? undefined : c.value?.trim() || undefined }
      : c
  );
  return dropStalePagePins(cleaned, metaPagePickerSource(cleaned));
}

/**
 * Meta webhook sources a flow can be pinned to one connected Page. The Page
 * picker (below) only appears when the trigger's from_matches names one of
 * these; a bridge webhook or a DM source has no Page pin to write.
 */
const META_PAGE_PICKER_SOURCES = [
  "facebook_lead_ads",
  "facebook_comment",
  "instagram_comment"
] as const;
type MetaPagePickerSource = (typeof META_PAGE_PICKER_SOURCES)[number];

function metaPagePickerSource(conditions: TriggerCondition[]): MetaPagePickerSource | null {
  for (const c of conditions) {
    if (c.type !== "from_matches" || typeof c.value !== "string") continue;
    const source = c.value.trim();
    if ((META_PAGE_PICKER_SOURCES as readonly string[]).includes(source)) {
      return source as MetaPagePickerSource;
    }
  }
  return null;
}

/** The id field a Page pin tests: the IG account for Instagram comments. */
function metaPagePickerField(
  source: MetaPagePickerSource
): "page_id" | "instagram_account_id" {
  return source === "instagram_comment" ? "instagram_account_id" : "page_id";
}

/**
 * A source value still being typed: it is a strict prefix of a Meta source
 * ("facebook_lead_ad" on the way to facebook_lead_ads) or has a Meta
 * source as a strict prefix ("facebook_lead_adsx" before a backspace).
 * An exact Meta source is resolved, not incomplete. While the value is
 * incomplete, the Page pins stay: reconciling on each keystroke would drop
 * pins the user is about to retype into a valid source, and retyping does
 * not restore them. Once the value resolves (an exact Meta source, or a
 * value that can never become one), reconcile as usual.
 */
function isIncompleteMetaSourceValue(value: string): boolean {
  const text = value.trim();
  return META_PAGE_PICKER_SOURCES.some(
    (source) =>
      source !== text && (source.startsWith(text) || text.startsWith(source))
  );
}

/**
 * Drop Page pins that no longer match the webhook source after an edit.
 * `source` is the Meta source the trigger is pinned to now (null when none):
 * a pin testing a different field than the new source's can never match
 * (events on the new source never carry that other id), and with no Meta
 * source at all no pin can match, so every field_equals pin goes. Switching
 * between two Facebook sources keeps a page_id pin, since both use that
 * field; switching to or from instagram_comment drops the old pin.
 */
function dropStalePagePins(
  conditions: TriggerCondition[],
  source: MetaPagePickerSource | null
): TriggerCondition[] {
  if (source === null) {
    return conditions.filter((c) => c.type !== "field_equals");
  }
  const field = metaPagePickerField(source);
  return conditions.filter((c) => !(c.type === "field_equals" && c.field !== field));
}

/** "Main Page (Acme Bakery)", or the name/id alone when there is no label. */
function metaPageDisplayName(page: MetaPageOption): string {
  return page.label
    ? `${page.label} (${page.pageName ?? page.pageId})`
    : (page.pageName ?? page.pageId);
}

/** The name a pinned Page shows as in a condition row, falling back to label, then id. */
function metaPageShortName(page: MetaPageOption): string {
  return page.pageName ?? page.label ?? page.pageId;
}

function editorTrigger(s: EditorState): FlowTrigger {
  switch (s.channel) {
    case "sms":
      return {
        channel: "sms",
        correlationWindowMinutes: s.correlationWindowMinutes,
        conditions: sanitizeConditions(s.conditions)
      };
    case "manual":
      return { channel: "manual" };
    case "schedule":
      return s.scheduleMode === "every"
        ? { channel: "schedule", everyMinutes: s.scheduleEvery }
        : {
            channel: "schedule",
            time: s.scheduleTime,
            timezone: s.scheduleTimezone,
            ...(s.scheduleDays.length > 0 ? { daysOfWeek: [...s.scheduleDays].sort() } : {})
          };
    case "email":
      return {
        channel: "email",
        connectionId: s.emailConnectionId,
        conditions: sanitizeConditions(s.conditions)
      };
    case "tenant_email":
      return { channel: "tenant_email", conditions: sanitizeConditions(s.conditions) };
    case "webhook":
      return { channel: "webhook", conditions: sanitizeConditions(s.conditions) };
    case "contact_created":
      return { channel: "contact_created", conditions: sanitizeConditions(s.conditions) };
    case "tag_changed":
      return {
        channel: "tag_changed",
        ...(s.tagChangedTag.trim() ? { tag: s.tagChangedTag.trim() } : {}),
        ...(s.tagChangedChange === "removed" ? { change: "removed" as const } : {}),
        conditions: sanitizeConditions(s.conditions)
      };
    case "owner_assigned":
      return { channel: "owner_assigned", conditions: sanitizeConditions(s.conditions) };
    case "birthday":
      return {
        channel: "birthday",
        ...(s.birthdayTime && s.birthdayTime !== "09:00" ? { time: s.birthdayTime } : {}),
        ...(s.birthdayTimezone.trim() ? { timezone: s.birthdayTimezone.trim() } : {}),
        conditions: sanitizeConditions(s.conditions)
      };
    case "inbound_call_completed": {
      const days = s.reenrollAfterDays;
      return {
        channel: "inbound_call_completed",
        conditions: sanitizeConditions(s.conditions),
        ...(Number.isInteger(days) && days >= 1 && days !== 60 ? { reenrollAfterDays: days } : {})
      };
    }
    case "calendar":
      return {
        channel: "calendar",
        calendar: s.calendarSource,
        on: s.calendarOn,
        ...(s.calendarOn === "event_start" ? { leadMinutes: s.calendarLeadMinutes } : {}),
        // 0 = fire right at the event's end, which is the schema default,
        // only a real delay is stored.
        ...(s.calendarOn === "event_end" && s.calendarFollowMinutes > 0
          ? { followMinutes: s.calendarFollowMinutes }
          : {}),
        ...(s.calendarConnectionId ? { connectionId: s.calendarConnectionId } : {}),
        ...(s.calendarPerGuest ? { perGuest: true as const } : {}),
        conditions: sanitizeConditions(s.conditions)
      };
    case "voice":
      if (s.voiceDirection !== "outbound") {
        // Exactly one caller source: a saved-person ref (live number) or a
        // hardcoded E.164.
        return s.voiceFromRef
          ? { channel: "voice", fromRef: s.voiceFromRef }
          : { channel: "voice", fromE164: s.voiceFromE164.trim() };
      }
      if (!s.voiceOutboundScheduled) {
        return { channel: "voice", direction: "outbound" };
      }
      return s.scheduleMode === "every"
        ? { channel: "voice", direction: "outbound", everyMinutes: s.scheduleEvery }
        : {
            channel: "voice",
            direction: "outbound",
            time: s.scheduleTime,
            timezone: s.scheduleTimezone,
            ...(s.scheduleDays.length > 0 ? { daysOfWeek: [...s.scheduleDays].sort() } : {})
          };
  }
}

/**
 * browse_action looping (forEachLink) is mutually exclusive with same-pass
 * extraction, screenshot, remember-link, expectText, and
 * continueWhenMissingControl (enforced in validateDefinitionSemantics). The
 * builder HIDES those controls while a forEachLink selector is set but keeps
 * their values in editor state, so clearing the selector restores them without
 * data loss. We strip them here, at save time, so the persisted definition is
 * always valid.
 */
function sanitizeStepForSave(step: FlowStep): FlowStep {
  // branch: recurse so nested arm/else steps get the same save-time cleanup
  // as trunk steps (ref-wins rules, blank-field drops, forEachLink stripping).
  if (step.type === "branch") {
    return {
      ...step,
      branches: step.branches.map((arm) => ({
        ...arm,
        steps: arm.steps.map(sanitizeStepForSave)
      })),
      else: step.else.map(sanitizeStepForSave)
    };
  }
  // ring_handoff / voice_transfer: the number source is EITHER a saved-contact
  // ref (live number) or a hardcoded E.164, a chosen ref supersedes any stale
  // text, and a blank text field is dropped so the semantic "no number to
  // ring" message shows instead of a regex error.
  if (step.type === "ring_handoff" || step.type === "voice_transfer") {
    const toE164 = step.toRef ? undefined : step.toE164?.trim() || undefined;
    return { ...step, toE164 };
  }
  // arm_voice_transfer: same ref-wins + blank-drop rules as voice_transfer,
  // plus a blank whisper is dropped (an empty string fails min(1)-when-present).
  if (step.type === "arm_voice_transfer") {
    return {
      ...step,
      toE164: step.toRef ? undefined : step.toE164?.trim() || undefined,
      whisper: step.whisper?.trim() || undefined
    };
  }
  // voice_ai_intake: same ref-wins rule for the notify number, plus drop blank
  // capture-detail rows (the editor leaves an empty input when you click
  // "+ detail"); an empty string fails the schema's min(1)-per-item rule, and
  // an empty array fails min(1)-when-present.
  if (step.type === "voice_ai_intake") {
    const captureFields = (step.captureFields ?? []).map((f) => f.trim()).filter(Boolean);
    return {
      ...step,
      notifyE164: step.notifyRef ? undefined : step.notifyE164?.trim() || undefined,
      captureFields: captureFields.length > 0 ? captureFields : undefined
    };
  }
  // outbound_call: same blank-row + ref-wins cleanup on BOTH numbers; an empty
  // default toE164 is simply dropped (the entry point supplies the callee).
  if (step.type === "outbound_call") {
    const captureFields = (step.captureFields ?? []).map((f) => f.trim()).filter(Boolean);
    const toE164 = step.toRef ? undefined : step.toE164?.trim() || undefined;
    return {
      ...step,
      toE164,
      notifyE164: step.notifyRef ? undefined : step.notifyE164?.trim() || undefined,
      captureFields: captureFields.length > 0 ? captureFields : undefined
    };
  }
  // place_ai_call: ref-wins cleanup on the notify number and the transfer
  // target, blank capture-detail rows dropped (same conventions as
  // voice_ai_intake/outbound_call); a transfer with no target at all is
  // dropped so the semantic "no target" message never fires on an untouched
  // optional block.
  if (step.type === "place_ai_call") {
    const captureFields = (step.captureFields ?? []).map((f) => f.trim()).filter(Boolean);
    const transferTo = step.transfer?.toRef
      ? undefined
      : step.transfer?.toE164?.trim() || undefined;
    const transfer =
      step.transfer && (transferTo || step.transfer.toRef)
        ? {
            ...step.transfer,
            toE164: transferTo,
            preSmsTemplate: step.transfer.preSmsTemplate?.trim() || undefined
          }
        : undefined;
    // reachTeammate: picker rows left empty are dropped; a block with no refs
    // at all is dropped whole so the schema's min(1) never fires on an
    // untouched optional block. A kept block supersedes transfer (one handoff
    // style per step, and the checkbox UI enforces the same).
    const reachRefs = (step.reachTeammate?.refs ?? []).filter(Boolean);
    const reachTeammate =
      step.reachTeammate && reachRefs.length > 0
        ? {
            ...step.reachTeammate,
            refs: reachRefs,
            preSmsTemplate: step.reachTeammate.preSmsTemplate?.trim() || undefined
          }
        : undefined;
    // notifyOwner is the tenant-neutral recipient and supersedes both explicit
    // ones, so the "exactly one summary recipient" rule passes even with stale
    // hidden state from before the box was checked. notifyFirstReachTarget
    // can only survive WITH a ladder (no ladder means no first target) and
    // likewise supersedes the explicit numbers.
    const notifyFirstReachTarget =
      step.notifyFirstReachTarget && reachTeammate ? (true as const) : undefined;
    return {
      ...step,
      contextTemplate: step.contextTemplate?.trim() || undefined,
      voicemailTemplate: step.voicemailTemplate?.trim() || undefined,
      noAnswerSummaryNote: step.noAnswerSummaryNote?.trim() || undefined,
      notifyE164:
        step.notifyOwner || step.notifyRef || notifyFirstReachTarget
          ? undefined
          : step.notifyE164?.trim() || undefined,
      notifyRef: step.notifyOwner || notifyFirstReachTarget ? undefined : step.notifyRef,
      notifyFirstReachTarget,
      transfer: reachTeammate ? undefined : transfer,
      reachTeammate,
      captureFields: captureFields.length > 0 ? captureFields : undefined
    };
  }
  // send_sms / route_to_team: a picked ref supersedes the text alternatives so
  // the "exactly one recipient/agent" rules pass even with stale hidden state.
  // Group reply is its own recipient source and supersedes everything.
  if (step.type === "send_sms" && step.replyToGroup) {
    return {
      ...step,
      to: undefined,
      toAgentName: undefined,
      toAgentNameVar: undefined,
      toRef: undefined
    };
  }
  if (step.type === "send_sms" && step.toRef) {
    return { ...step, to: undefined, toAgentName: undefined, toAgentNameVar: undefined };
  }
  if (step.type === "send_whatsapp" && step.toRef) {
    return { ...step, to: undefined, toAgentName: undefined, toAgentNameVar: undefined };
  }
  // route_to_team offer-set sources are mutually exclusive (schema-enforced):
  // broadcast-all > broadcast list > dynamic var pin > picked ref > typed
  // name. One cascading pass, so a dropped source (e.g. a lone broadcast
  // name mid-typing, which the schema's 2-10 rule would reject) still lets
  // the remaining sources resolve by priority instead of failing the save.
  if (step.type === "route_to_team") {
    const s =
      step.agentNames && step.agentNames.length < 2
        ? { ...step, agentNames: undefined }
        : step;
    if (s.broadcastAll) {
      return {
        ...s,
        agentName: undefined,
        agentRef: undefined,
        agentNameVar: undefined,
        agentNames: undefined
      };
    }
    // A pin or named list already said exactly who to offer, so a leftover
    // tag filter would fail validation on save.
    if (s.agentNames && s.agentNames.length >= 2) {
      return {
        ...s,
        agentName: undefined,
        agentRef: undefined,
        agentNameVar: undefined,
        teamTagTemplate: undefined
      };
    }
    if (s.agentNameVar) {
      return { ...s, agentName: undefined, agentRef: undefined, teamTagTemplate: undefined };
    }
    if (s.agentRef) {
      return { ...s, agentName: undefined, teamTagTemplate: undefined };
    }
    if (s.agentName) {
      return { ...s, teamTagTemplate: undefined };
    }
    return s;
  }
  if (step.type !== "browse_action") return step;
  if (step.forEachLink) {
    return {
      id: step.id,
      type: step.type,
      ...(step.url ? { url: step.url } : {}),
      ...(step.urlVar ? { urlVar: step.urlVar } : {}),
      actions: step.actions,
      forEachLink: step.forEachLink,
      ...(step.forEachLinkMatchVar ? { forEachLinkMatchVar: step.forEachLinkMatchVar } : {}),
      ...(step.forEachLinkMatchText && step.forEachLinkMatchText.length > 0
        ? { forEachLinkMatchText: step.forEachLinkMatchText }
        : {}),
      ...(step.forEachSetupActions && step.forEachSetupActions.length > 0
        ? { forEachSetupActions: step.forEachSetupActions }
        : {}),
      ...(step.skipWhenText ? { skipWhenText: step.skipWhenText } : {}),
      ...(step.continueWhenText ? { continueWhenText: step.continueWhenText } : {}),
      ...(step.auth ? { auth: step.auth } : {}),
      ...(step.when ? { when: step.when } : {})
    };
  }
  // forEachLinkMatchVar, forEachLinkMatchText and forEachSetupActions are
  // only valid alongside forEachLink. The editor hides (but keeps) them when
  // the selector is cleared, so drop stale values here, otherwise
  // parseAiFlowDefinition rejects the otherwise-valid flow on save.
  if (step.forEachLinkMatchVar || step.forEachLinkMatchText || step.forEachSetupActions) {
    const {
      forEachLinkMatchVar: _drop,
      forEachLinkMatchText: _dropText,
      forEachSetupActions: _dropSetup,
      ...rest
    } = step;
    return rest;
  }
  return step;
}

function toDefinition(s: EditorState): AiFlowDefinition {
  const [primary, ...rest] = composeTriggerSet(s);
  return {
    version: 1,
    trigger: primary,
    ...(rest.length > 0 ? { triggers: rest } : {}),
    steps: s.steps.map(sanitizeStepForSave),
    ...(s.timeWindow ? { timeWindow: s.timeWindow } : {}),
    ...(s.dripIntervalMinutes && s.dripIntervalMinutes >= 1
      ? { drip: { intervalMinutes: Math.round(s.dripIntervalMinutes) } }
      : {}),
    options: {
      suppressDefaultReply: s.suppressDefaultReply,
      startImmediately: s.startImmediately,
      captureStepScreenshots: s.captureStepScreenshots,
      ...preservedDebugMax(s),
      stopOnResponse: s.stopOnResponse,
      ...(s.pauseOnResponseDays ? { pauseOnResponse: { days: s.pauseOnResponseDays } } : {}),
      allowReentry: s.allowReentry,
      skipIfBooked: s.skipIfBooked,
      agentInvocable: s.agentInvocable,
      starAlerts: s.starAlerts,
      hideFromDigest: s.hideFromDigest
    }
  };
}

export function AiFlowsManager({
  businessId,
  businessType,
  initialFlows,
  initialEditId,
  initialAdaptDraft,
  webhooksEnabled = true,
  currentTier = "starter",
  outboundAiCallsEnabled = true,
  browseActionEnabled = true,
  initialDismissedCards,
  calendarPausedCopy,
  businessTimezone
}: {
  businessId: string;
  businessType?: string | null;
  initialFlows: AiFlowRow[];
  /** When set (e.g. from `?edit=<id>`), open that flow in the editor on mount. */
  initialEditId?: string | null;
  /** When true (`?adapt=1`), load the AI-adapted draft stashed in sessionStorage. */
  initialAdaptDraft?: boolean;
  /**
   * False on starter: webhook-triggered flows stay saved/editable but external
   * events are refused server-side, so the webhook trigger help shows an
   * upgrade note instead of setup instructions.
   */
  webhooksEnabled?: boolean;
  /** Live `businesses.tier` for the webhook Starter gate copy. */
  currentTier?: string | null;
  /**
   * False on starter: hide place_ai_call / outbound voice authoring and refuse
   * Place call; dial paths also refuse server-side.
   */
  outboundAiCallsEnabled?: boolean;
  /**
   * False on starter: hide browse_action from step pickers; save/API and
   * worker also refuse with an upgrade message.
   */
  browseActionEnabled?: boolean;
  /** Starter cards this user has hidden (per user, not per business). */
  initialDismissedCards?: DismissibleCardKey[];
  /** Honest pause when every Calendly PAT needs reconnect. */
  calendarPausedCopy?: string | null;
  /**
   * `businesses.timezone`. New windows (quiet hours, offer window, business
   * hours, calling hours, a daily clock) default to this, then the flow's
   * own time window, then America/New_York. Never the editor's browser zone.
   */
  businessTimezone?: string | null;
}) {
  const examples = getAiFlowExampleCopy(businessType);
  const [flows, setFlows] = useState<AiFlowRow[]>(initialFlows);
  const [dismissedCards, setDismissedCards] = useState<Set<string>>(
    () => new Set(initialDismissedCards ?? [])
  );
  const [sort, setSort] = usePersistentSort(
    "dashboard.aiflows.sort",
    { field: "last_run_at", dir: "desc" },
    AIFLOW_SORT_OPTIONS.map((o) => o.key)
  );
  // Connected Meta Pages, for the Page picker in the trigger editor below.
  // Best-effort: when the fetch fails the picker simply stays hidden.
  const [metaPages, setMetaPages] = useState<MetaPageOption[]>([]);
  const [editor, setEditor] = useState<EditorState | null>(() => {
    if (!initialEditId) return null;
    const row = initialFlows.find((f) => f.id === initialEditId);
    return row ? editorFromRow(row, businessTimezone) : null;
  });
  // Snapshot of the editor as it was OPENED (or last saved): the flow editor
  // is dirty whenever the live state has drifted from it. `null` while the
  // editor holds an AI-generated draft, those are unsaved by definition
  // (leaving would throw away paid AI work). Tenant feedback: flow edits
  // were being silently lost by navigating away.
  const [editorBaseline, setEditorBaseline] = useState<string | null>(() => {
    if (!initialEditId) return null;
    const row = initialFlows.find((f) => f.id === initialEditId);
    // editorFromRow is deterministic, so this matches the editor initializer.
    return row ? JSON.stringify(editorFromRow(row, businessTimezone)) : null;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  // Dirty = the draft drifted from its opened/saved snapshot, OR there's an
  // ungenerated "Generate with AI" description sitting in the box (typing a
  // prompt and leaving loses it just the same, the exact miss from Truly's
  // first test of this guard). The AI box only renders for NEW flows
  // (editor.id === null), so leftover prompt text must not dirty an edit
  // session where the box isn't even visible.
  const editorDirty =
    editor !== null &&
    (editorBaseline === null ||
      JSON.stringify(editor) !== editorBaseline ||
      (editor.id === null && aiPrompt.trim().length > 0));
  useUnsavedChangesWarning(editorDirty);
  // Best-effort salvage notes from the last AI generate (shown until the next).
  const [aiWarnings, setAiWarnings] = useState<string[]>([]);
  // True when the warnings above came from a save (sender identification)
  // rather than an AI generate: the box heading says which. Cleared with
  // the warnings themselves on every editor open/close.
  const [aiWarningsFromSave, setAiWarningsFromSave] = useState(false);
  // Neutral notice when a save landed but the list refresh failed: the flow
  // saved, the list on screen may be stale. Never an error, never orange.
  // Cleared on the next editor message reset, at the start of a save, and
  // when a later refresh succeeds.
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  // One place to clear every editor message (error plus the sender-identity
  // banner): opening a new editor, cancelling, or loading an adapt draft
  // must never inherit the previous editor's outcome.
  const resetEditorMessages = () => {
    setError(null);
    setAiWarnings([]);
    setAiWarningsFromSave(false);
    setSaveNotice(null);
  };
  const [emailConns, setEmailConns] = useState<EmailConnectionOption[]>([]);
  const [calendarAccounts, setCalendarAccounts] = useState<CalendarAccountOption[]>([]);
  const [employees, setEmployees] = useState<EmployeeEmailOption[]>([]);
  // Saved-person options for the dynamic-number pickers (live-resolved refs).
  const [rosterPeople, setRosterPeople] = useState<PickerPerson[]>([]);
  const [contactPeople, setContactPeople] = useState<PickerPerson[]>([]);
  const [campaignTagOptions, setCampaignTagOptions] = useState<
    Array<{ tag: string; label: string }>
  >([]);
  const pickerPeople = [...rosterPeople, ...contactPeople];
  // Client-shareable business documents for the share_document step picker.
  const [documents, setDocuments] = useState<DocumentOption[]>([]);
  // Saved agents for the run_agent step picker.
  const [agents, setAgents] = useState<AgentOption[]>([]);
  // Business custom tables for the add_table_row step picker.
  const [tables, setTables] = useState<CustomTableOption[]>([]);
  // Run-now panel: which flow's panel is open, its input, and the last outcome.
  const [runFor, setRunFor] = useState<string | null>(null);
  const [runInput, setRunInput] = useState("");
  const [runNotice, setRunNotice] = useState<string | null>(null);
  // "Test with a contact": which row's test panel is open + its inputs.
  const [testFor, setTestFor] = useState<string | null>(null);
  const [testContact, setTestContact] = useState("");
  const [testInput, setTestInput] = useState("");
  // Place-call panel (outbound voice flows): which flow's panel is open + the
  // optional one-off callee override.
  const [callFor, setCallFor] = useState<string | null>(null);
  const [callTo, setCallTo] = useState("");
  // Visual | Classic editor preference. Visual (the GHL-style canvas) is the
  // default; the choice persists per browser. Hydration starts at the default
  // and the effect below applies the stored preference (a brief flash beats an
  // SSR/client mismatch).
  const [editorMode, setEditorModeState] = useState<"visual" | "classic">("visual");
  useEffect(() => {
    void (async () => {
      await Promise.resolve();
      try {
        if (localStorage.getItem(EDITOR_MODE_STORAGE_KEY) === "classic") {
          setEditorModeState("classic");
        }
      } catch {
        /* storage unavailable, keep the default */
      }
    })();
  }, []);
  const setEditorMode = (mode: "visual" | "classic") => {
    setEditorModeState(mode);
    try {
      localStorage.setItem(EDITOR_MODE_STORAGE_KEY, mode);
    } catch {
      /* preference just won't persist */
    }
  };
  // The canvas-selected node: a step id, "trigger", or null (nothing open).
  const [selectedNode, setSelectedNode] = useState<string | null>(null);

  // "Adapt with AI" hand-off: the library detail page stashes the adapted
  // definition in sessionStorage then navigates here with ?adapt=1. Load it
  // once into a fresh (disabled) editor for review, then clear the stash so a
  // refresh doesn't re-open it.
  useEffect(() => {
    if (!initialAdaptDraft) return;
    void (async () => {
      await Promise.resolve();
      try {
        const raw = sessionStorage.getItem("aiflow_adapt_draft");
        if (!raw) return;
        const def = JSON.parse(raw) as AiFlowDefinition;
        if (def && Array.isArray(def.steps) && def.trigger) {
          // Only drop the stash once the (paid) draft parsed and validated, so a
          // malformed payload can still be retried from storage on reload.
          sessionStorage.removeItem("aiflow_adapt_draft");
          // A fresh draft must not inherit the previous editor's messages.
          resetEditorMessages();
          // Best-effort salvage notes from the adapt call, if any.
          try {
            const warnRaw = sessionStorage.getItem("aiflow_adapt_warnings");
            if (warnRaw) {
              sessionStorage.removeItem("aiflow_adapt_warnings");
              const warns = JSON.parse(warnRaw) as unknown;
              if (Array.isArray(warns)) {
                setAiWarnings(warns.filter((w): w is string => typeof w === "string"));
              }
            }
          } catch {
            /* warnings are advisory, never block the draft on them */
          }
          setEditor(editorFromDefinition(def, "Adapted automation", businessTimezone));
          // An adapted draft is unsaved AI work, dirty until saved.
          setEditorBaseline(null);
        }
      } catch {
        /* malformed/absent draft, fall back to the normal list view */
      }
    })();
  }, [initialAdaptDraft, businessTimezone]);

  // Connected Meta Pages for the Page picker (GET /api/integrations/meta
  // already lists them for the integrations card). Best-effort: on any
  // failure the picker simply stays hidden.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/integrations/meta?businessId=${encodeURIComponent(businessId)}`,
          { cache: "no-store" }
        );
        const json = (await res.json()) as {
          ok: boolean;
          data?: {
            connections?: Array<{
              page_id?: string | null;
              page_name?: string | null;
              label?: string | null;
              instagram_account_id?: string | null;
            }>;
          };
        };
        if (cancelled || !json.ok || !json.data?.connections) return;
        setMetaPages(
          json.data.connections
            .filter((c) => typeof c.page_id === "string" && c.page_id.length > 0)
            .map((c) => ({
              pageId: c.page_id as string,
              pageName: c.page_name ?? null,
              label: c.label ?? null,
              instagramAccountId: c.instagram_account_id ?? null
            }))
        );
      } catch {
        /* the picker stays hidden; the list still renders */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId]);

  // Connected owner mailboxes for the send_email "From" dropdown (and the
  // quiet-hours email fallback). Best-effort: on any failure the dropdown
  // simply offers only the AI coworker's own mailbox.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/integrations/workspace?businessId=${encodeURIComponent(businessId)}`,
          { cache: "no-store" }
        );
        const json = (await res.json()) as {
          ok: boolean;
          data?: Array<{
            id: string;
            providerConfigKey: string;
            connectionId: string;
            metadata?: Record<string, unknown>;
            oauthScope?: string | null;
            transport?: string | null;
          }>;
        };
        if (cancelled || !json.ok || !json.data) return;
        setCalendarAccounts(
          json.data
            .filter((c) =>
              isSelectableCalendarAccount({
                provider_config_key: c.providerConfigKey,
                oauth_scope: c.oauthScope ?? null,
                is_active: true,
                transport: c.transport ?? null
              })
            )
            .map((c) => {
              const m = c.metadata ?? {};
              const email =
                (typeof m.provider_account_email === "string" && m.provider_account_email) ||
                (typeof m.email === "string" && m.email) ||
                (typeof m.provider_account_display_name === "string" &&
                  m.provider_account_display_name) ||
                "";
              return {
                id: c.id,
                label: email ? `${c.providerConfigKey}: ${email}` : c.providerConfigKey
              };
            })
        );
        setEmailConns(
          json.data
            .filter((c) => EMAIL_CONNECTION_KEYS.includes(c.providerConfigKey))
            .map((c) => {
              // `provider_account_email` is the REAL account behind the OAuth
              // grant. `end_user_*` are the dashboard login that started the
              // connect session (identical for every account the owner
              // connects), legacy-row fallbacks only.
              const m = c.metadata ?? {};
              const email =
                (typeof m.provider_account_email === "string" && m.provider_account_email) ||
                (typeof m.email === "string" && m.email) ||
                (typeof m.provider_account_display_name === "string" &&
                  m.provider_account_display_name) ||
                (typeof m.end_user_email === "string" && m.end_user_email) ||
                (typeof m.end_user_display_name === "string" && m.end_user_display_name) ||
                "";
              return {
                id: c.id,
                label: email ? `${c.providerConfigKey}: ${email}` : c.providerConfigKey
              };
            })
        );
      } catch {
        /* options stay empty; the dropdown still offers the AI coworker mailbox */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId]);

  // Team roster (ai_flow_team_members) for the cc/bcc "Add employee" picker
  // and the dynamic-number "saved contact" pickers. Best-effort: on any
  // failure the pickers simply hide and owners type values by hand.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/dashboard/employees?businessId=${encodeURIComponent(businessId)}`,
          { cache: "no-store" }
        );
        const json = (await res.json()) as {
          ok: boolean;
          data?: {
            members?: Array<{
              id?: string;
              name?: string;
              email?: string | null;
              phone_e164?: string;
            }>;
          };
        };
        if (cancelled || !json.ok || !json.data?.members) return;
        setEmployees(
          json.data.members
            .filter((m): m is { name?: string; email: string } =>
              typeof m.email === "string" && m.email.length > 0
            )
            .map((m) => ({ name: typeof m.name === "string" ? m.name : m.email, email: m.email }))
        );
        setRosterPeople(
          json.data.members
            .filter(
              (m): m is { id: string; name?: string; phone_e164: string } =>
                typeof m.id === "string" && typeof m.phone_e164 === "string" && m.phone_e164.length > 0
            )
            .map((m) => ({
              source: "employee" as const,
              id: m.id,
              name: typeof m.name === "string" && m.name ? m.name : m.phone_e164,
              phone: m.phone_e164
            }))
        );
      } catch {
        /* picker stays empty; owners can still type cc/bcc addresses */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId]);

  // Client-shareable documents for the share_document step picker.
  // Best-effort: on failure the picker hides and the step shows a hint.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/dashboard/documents?businessId=${encodeURIComponent(businessId)}`,
          { cache: "no-store" }
        );
        const json = (await res.json()) as {
          ok: boolean;
          data?: {
            documents?: Array<{
              id?: string;
              title?: string;
              audience?: string;
              status?: string;
              expires_at?: string | null;
            }>;
          };
        };
        if (cancelled || !json.ok || !json.data?.documents) return;
        setDocuments(
          json.data.documents
            .filter(
              (d): d is { id: string; title: string; audience?: string; status?: string; expires_at?: string | null } =>
                typeof d.id === "string" &&
                typeof d.title === "string" &&
                d.status === "ready" &&
                d.audience !== "staff"
            )
            .map((d) => ({
              id: d.id,
              title: d.title,
              expired: Boolean(d.expires_at && Date.parse(d.expires_at) <= Date.now())
            }))
        );
      } catch {
        /* picker stays empty */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId]);

  // Saved agents for the run_agent step picker. Best-effort: on failure the
  // picker hides and the step shows a hint.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/dashboard/agents?businessId=${encodeURIComponent(businessId)}`,
          { cache: "no-store" }
        );
        const json = (await res.json()) as {
          ok: boolean;
          data?: { agents?: Array<{ id?: string; name?: string; enabled?: boolean }> };
        };
        if (cancelled || !json.ok || !json.data?.agents) return;
        setAgents(
          json.data.agents
            .filter(
              (a): a is { id: string; name: string; enabled?: boolean } =>
                typeof a.id === "string" && typeof a.name === "string"
            )
            .map((a) => ({ id: a.id, name: a.name, enabled: a.enabled !== false }))
        );
      } catch {
        /* picker stays empty */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId]);

  // Business custom tables for the add_table_row step picker. Best-effort:
  // on failure the picker hides and the step shows a hint.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/dashboard/custom-tables?businessId=${encodeURIComponent(businessId)}`,
          { cache: "no-store" }
        );
        const json = (await res.json()) as {
          ok: boolean;
          data?: {
            tables?: Array<{
              id?: string;
              name?: string;
              fields?: Array<{ id?: string; label?: string; enabled?: boolean }>;
            }>;
          };
        };
        if (cancelled || !json.ok || !json.data?.tables) return;
        setTables(
          json.data.tables
            .filter(
              (t): t is { id: string; name: string; fields: Array<{ id: string; label: string; enabled?: boolean }> } =>
                typeof t.id === "string" && typeof t.name === "string" && Array.isArray(t.fields)
            )
            .map((t) => ({
              id: t.id,
              name: t.name,
              fields: t.fields
                .filter(
                  (f): f is { id: string; label: string } =>
                    typeof f.id === "string" && typeof f.label === "string" && f.enabled !== false
                )
                .map((f) => ({ id: f.id, label: f.label }))
            }))
        );
      } catch {
        /* picker stays empty */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId]);

  // Contact directory (contacts table) for the saved-contact number pickers.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/dashboard/customers?businessId=${encodeURIComponent(businessId)}&limit=200`,
          { cache: "no-store" }
        );
        const json = (await res.json()) as {
          ok: boolean;
          data?: {
            customers?: Array<{ id?: string; customerE164?: string; displayName?: string | null }>;
          };
        };
        if (cancelled || !json.ok || !json.data?.customers) return;
        setContactPeople(
          json.data.customers
            .filter(
              (c): c is { id: string; customerE164: string; displayName?: string | null } =>
                typeof c.id === "string" && typeof c.customerE164 === "string" && c.customerE164.length > 0
            )
            .map((c) => ({
              source: "contact" as const,
              id: c.id,
              name: c.displayName?.trim() || c.customerE164,
              phone: c.customerE164
            }))
        );
      } catch {
        /* picker stays empty; owners can still type numbers by hand */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId]);

  // Campaign open/click tags, so a tag_changed flow can pick them without
  // typing the short id. The list is the campaign subject plus the event.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/dashboard/campaigns?businessId=${encodeURIComponent(businessId)}`,
          { cache: "no-store" }
        );
        const json = (await res.json()) as {
          ok: boolean;
          data?: { campaigns?: Array<{ id?: string; subject?: string }> };
        };
        if (cancelled || !json.ok || !json.data?.campaigns) return;
        setCampaignTagOptions(
          campaignEngagementTagOptions(
            json.data.campaigns.filter(
              (c): c is { id: string; subject: string } =>
                typeof c.id === "string" && typeof c.subject === "string"
            )
          )
        );
      } catch {
        /* picker stays empty; the tag can still be typed */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId]);

  const patchStep = (index: number, patch: Record<string, unknown>) => {
    setEditor((e) =>
      e
        ? { ...e, steps: e.steps.map((st, i) => (i === index ? ({ ...st, ...patch } as FlowStep) : st)) }
        : e
    );
  };

  const moveStep = (index: number, dir: -1 | 1) => {
    setEditor((e) => {
      if (!e) return e;
      const j = index + dir;
      if (j < 0 || j >= e.steps.length) return e;
      const steps = [...e.steps];
      [steps[index], steps[j]] = [steps[j], steps[index]];
      return { ...e, steps };
    });
  };

  // ── Visual-canvas mutations: address steps by ID anywhere in the tree
  // (trunk, branch arms, else paths) via the immutable helpers in
  // src/lib/ai-flows/tree.ts. The classic form keeps flat-index editing above.
  const patchNodeById = (id: string, patch: Record<string, unknown>) => {
    setEditor((e) => (e ? { ...e, steps: patchStepById(e.steps, id, patch) } : e));
  };
  const insertNode = (container: StepContainerRef, index: number, type: FlowStep["type"]) => {
    const step = newStep(type, examples);
    setEditor((e) => (e ? { ...e, steps: insertStepAt(e.steps, container, index, step) } : e));
    setSelectedNode(step.id);
  };
  const moveNodeById = (id: string, dir: -1 | 1) => {
    setEditor((e) => (e ? { ...e, steps: moveStepById(e.steps, id, dir) } : e));
  };
  const duplicateNodeById = (id: string) => {
    setEditor((e) => {
      if (!e) return e;
      const entry = flattenForDisplay(e.steps).find((x) => x.step.id === id);
      if (!entry) return e;
      return {
        ...e,
        steps: insertStepAt(
          e.steps,
          entry.container,
          entry.indexInContainer + 1,
          duplicateOf(entry.step)
        )
      };
    });
  };
  const removeNodeById = (id: string) => {
    setEditor((e) => (e ? { ...e, steps: removeStepById(e.steps, id) } : e));
    setSelectedNode((cur) => (cur === id ? null : cur));
  };

  // The list refresh never throws: callers only need to know whether the
  // list on screen is fresh. A failed refresh leaves the old list in place
  // and reports false, so the caller can say so instead of failing the
  // operation that triggered it (a save that already landed, for example).
  // A successful refresh means the list is fresh again, so any stale-list
  // notice goes away.
  const reload = async (): Promise<boolean> => {
    try {
      const res = await fetch(`/api/aiflows?businessId=${encodeURIComponent(businessId)}`, {
        cache: "no-store"
      });
      const json = (await res.json()) as { ok: boolean; data?: AiFlowRow[] };
      if (json.ok && json.data) {
        setFlows(json.data);
        setSaveNotice(null);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  /**
   * Hide a starter card for this user. The local set moves first so the card
   * disappears instantly; a failed write puts it back, since a card that
   * silently reappears on the next load is worse than one that never went
   * away.
   */
  const dismissStarterCard = async (cardKey: DismissibleCardKey) => {
    setDismissedCards((prev) => new Set(prev).add(cardKey));
    try {
      const res = await fetch("/api/dashboard/dismissed-cards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cardKey })
      });
      if (!res.ok) throw new Error("request failed");
    } catch {
      setDismissedCards((prev) => {
        const next = new Set(prev);
        next.delete(cardKey);
        return next;
      });
    }
  };

  const save = async () => {
    if (!editor) return;
    setBusy(true);
    setError(null);
    // A new save starts: clear the earlier sender-identity result/banner so
    // only the current outcome shows (a stale "Saved, but..." heading must
    // not survive into the next attempt).
    setAiWarnings([]);
    setAiWarningsFromSave(false);
    // A new save starts: the stale-list notice belongs to the previous
    // attempt, not this one.
    setSaveNotice(null);
    try {
      // Only the write is guarded: a failed list refresh after a successful
      // write must never report "Save failed" (the flow already saved).
      let writeRes: Response | undefined;
      let writeJson:
        | {
            ok: boolean;
            error?: { message: string };
            data?: { id?: string; warnings?: string[] };
          }
        | undefined;
      try {
        const definition = toDefinition(editor);
        const payload = { businessId, name: editor.name, enabled: editor.enabled, definition };
        writeRes = editor.id
          ? await fetch(`/api/aiflows/${editor.id}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload)
            })
          : await fetch(`/api/aiflows`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload)
            });
        writeJson = (await writeRes.json()) as {
          ok: boolean;
          error?: { message: string };
          data?: { id?: string; warnings?: string[] };
        };
      } catch {
        // A thrown fetch (network failure) or a non-JSON error page must
        // show an error instead of an unhandled rejection. A 2xx with an
        // unparseable body may still have landed, so never call it a plain
        // failure: ask for a refresh before saving again.
        setError(
          writeRes?.ok
            ? "We could not confirm the save. Refresh the page before saving again."
            : "Save failed"
        );
        return;
      }
      if (!writeJson) {
        setError("Save failed");
        return;
      }
      const json = writeJson;
      if (!json.ok) {
        // The save failed: clear the earlier sender-identity result/banner
        // so only the error shows (a stale "Saved, but..." heading must not
        // sit above it claiming the last attempt saved).
        setAiWarnings([]);
        setAiWarningsFromSave(false);
        setError(json.error?.message ?? "Save failed");
        return;
      }
      const warnings = (json.data?.warnings ?? []).filter(
        (w): w is string => typeof w === "string"
      );
      if (warnings.length > 0) {
        // The save landed, the warnings are advisory, so the editor stays
        // open with them shown instead of closing. A new flow gets its
        // server id now, so a second save updates instead of duplicating.
        const savedEditor = { ...editor, id: json.data?.id ?? editor.id };
        setEditor(savedEditor);
        setEditorBaseline(JSON.stringify(savedEditor));
        setAiWarnings(warnings);
        setAiWarningsFromSave(true);
        setAiPrompt("");
        setSelectedNode(null);
        const refreshed = await reload();
        if (!refreshed) setSaveNotice(SAVE_NOTICE_TEXT);
        return;
      }
      setEditor(null);
      setEditorBaseline(null);
      setAiWarnings([]);
      setAiWarningsFromSave(false);
      setAiPrompt("");
      setSelectedNode(null);
      const refreshed = await reload();
      if (!refreshed) setSaveNotice(SAVE_NOTICE_TEXT);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string, name: string) => {
    if (!ownerAllowsFlowDelete(name, (message) => window.confirm(message))) {
      return;
    }
    setBusy(true);
    try {
      await fetch(`/api/aiflows/${id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId })
      });
      await reload();
    } finally {
      setBusy(false);
    }
  };

  /** Create a disabled copy of an existing flow ("Name (copy)"). */
  const duplicateFlow = async (row: AiFlowRow) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/aiflows`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          name: `${row.name} (copy)`.slice(0, 120),
          enabled: false,
          copy: true, // pragma: allowlist secret
          definition: row.definition
        })
      });
      const json = (await res.json()) as { ok: boolean; error?: { message: string } };
      if (!json.ok) {
        setError(json.error?.message ?? "Duplicate failed");
        return;
      }
      await reload();
    } finally {
      setBusy(false);
    }
  };

  /** Start one manual run (any trigger channel; the flow must be enabled). */
  const runNow = async (row: AiFlowRow) => {
    setBusy(true);
    setRunNotice(null);
    try {
      const res = await fetch(`/api/aiflows/${row.id}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId, input: runInput.trim() || undefined })
      });
      const json = (await res.json()) as { ok: boolean; error?: { message: string } };
      if (!json.ok) {
        setRunNotice(json.error?.message ?? "Run failed to start");
        return;
      }
      setRunNotice("Run queued; see View runs for progress.");
      setRunInput("");
      setRunFor(null);
    } finally {
      setBusy(false);
    }
  };

  /**
   * Start a TEST run: real engine, simulated side effects, waits resolve
   * instantly. Works on disabled flows (testing a draft is the point).
   */
  const testRun = async (row: AiFlowRow) => {
    setBusy(true);
    setRunNotice(null);
    try {
      const res = await fetch(`/api/aiflows/${row.id}/test-run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          contactE164: testContact.trim(),
          input: testInput.trim() || undefined
        })
      });
      const json = (await res.json()) as { ok: boolean; error?: { message: string } };
      if (!json.ok) {
        setRunNotice(json.error?.message ?? "Test failed to start");
        return;
      }
      setRunNotice(
        "Test run queued, nothing is actually sent. See View runs for what each step WOULD have done."
      );
      setTestInput("");
      setTestFor(null);
    } finally {
      setBusy(false);
    }
  };

  /** Place one outbound call for a voice flow with direction "outbound". */
  const placeCall = async (row: AiFlowRow) => {
    setBusy(true);
    setRunNotice(null);
    try {
      const res = await fetch(`/api/aiflows/${row.id}/place-call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId, toE164: callTo.trim() || undefined })
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { to?: string };
        error?: { message: string };
      };
      if (!json.ok) {
        setRunNotice(json.error?.message ?? "Could not place the call");
        return;
      }
      setRunNotice(`Calling ${json.data?.to ?? "the number"} now…`);
      setCallTo("");
      setCallFor(null);
    } finally {
      setBusy(false);
    }
  };

  // Timestamps render in the OWNER's timezone, so they must not be part of
  // the server-rendered markup (the server would bake in ITS zone and
  // mismatch on hydration), the status-times span mounts client-side only.
  // Client-only clock: the server snapshot is false so SSR markup omits the
  // owner-timezone stamps, and the client snapshot is true after hydration.
  const clockMounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );

  /** "Jul 10, 3:12 PM", compact stamp for the list row's status times. */
  const shortWhen = (iso: string | null | undefined): string | null => {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit"
    });
  };

  const toggleEnabled = async (row: AiFlowRow) => {
    await fetch(`/api/aiflows/${row.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ businessId, enabled: !row.enabled })
    });
    await reload();
  };

  const generateWithAi = async () => {
    if (!aiPrompt.trim()) return;
    setAiBusy(true);
    setError(null);
    setAiWarnings([]);
    try {
      const res = await fetch(`/api/aiflows/compile`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId, description: aiPrompt })
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { definition: AiFlowDefinition; warnings?: string[] };
        error?: { message: string };
      };
      if (!json.ok || !json.data) {
        setError(json.error?.message ?? "AI generation failed");
        return;
      }
      // Best-effort salvage warnings: the draft loaded, but parts were
      // repaired/removed, tell the owner exactly what to double-check.
      const warnings = json.data.warnings ?? [];
      setAiWarnings(warnings);
      setAiWarningsFromSave(false);
      const def = json.data.definition;
      setEditor((e) => ({
        id: e?.id ?? null,
        name: e?.name || "New automation",
        // A salvaged draft (warnings present) must be REVIEWED before it can
        // run: load it disabled, like the adapt hand-off does.
        enabled: warnings.length > 0 ? false : (e?.enabled ?? true),
        suppressDefaultReply: def.options?.suppressDefaultReply ?? false,
        startImmediately: def.options?.startImmediately ?? false,
        captureStepScreenshots: e?.captureStepScreenshots ?? def.options?.captureStepScreenshots ?? false,
        ...preservedDebugMax(e),
        stopOnResponse: def.options?.stopOnResponse ?? false,
        pauseOnResponseDays: pauseOnResponseDaysOrNull(def.options?.pauseOnResponse),
        allowReentry: def.options?.allowReentry ?? true,
        skipIfBooked: def.options?.skipIfBooked ?? true,
        agentInvocable: def.options?.agentInvocable ?? false,
        starAlerts: def.options?.starAlerts ?? false,
        hideFromDigest: def.options?.hideFromDigest ?? false,
        ...triggerToEditorFields(
          def.trigger,
          editorTz(businessTimezone, def.timeWindow?.timezone)
        ),
        extraTriggers: def.triggers ?? [],
        editingTriggerIndex: 0,
        timeWindow: def.timeWindow ?? null,
        dripIntervalMinutes: def.drip?.intervalMinutes ?? null,
        steps: def.steps
      }));
      // A generated draft is unsaved AI work, dirty until saved.
      setEditorBaseline(null);
    } finally {
      setAiBusy(false);
    }
  };

  if (editor) {
    // A flow with branch steps can't round-trip through the flat classic form,
    // so it always edits visually regardless of the stored preference.
    const flowHasBranch = hasBranchStep(editor.steps);
    const mode: "visual" | "classic" = flowHasBranch ? "visual" : editorMode;
    const selectedStep =
      mode === "visual" && selectedNode && selectedNode !== "trigger"
        ? findStepById(editor.steps, selectedNode)
        : null;
    const batchTypes = VISUAL_BATCH_STEP_TYPES.filter(
      (t) =>
        (outboundAiCallsEnabled || t !== "place_ai_call") &&
        (browseActionEnabled || t !== "browse_action")
    );
    // The Page picker: which Meta source this webhook trigger is pinned to
    // (if any), the id field the pin tests, and the Page it names. A pin is
    // one field_equals condition; picking All Pages removes it.
    const pickerSource =
      editor.channel === "webhook" ? metaPagePickerSource(editor.conditions) : null;
    const pickerField = pickerSource ? metaPagePickerField(pickerSource) : null;
    const pickerPages = pickerField
      ? metaPages.filter((page) =>
          pickerField === "page_id" ? true : page.instagramAccountId != null
        )
      : [];
    const pickerPin =
      pickerField === null
        ? undefined
        : editor.conditions.find(
            (c): c is Extract<TriggerCondition, { type: "field_equals" }> =>
              c.type === "field_equals" && c.field === pickerField
          );
    const pickerSelectedPageId =
      pickerPin && pickerField
        ? (pickerPages.find(
            (page) =>
              (pickerField === "page_id" ? page.pageId : page.instagramAccountId) ===
              pickerPin.value
          )?.pageId ?? "")
        : "";
    const setPagePin = (pageId: string) => {
      if (!pickerField) return;
      // Remove EVERY field_equals pin, not only the current field's, so a
      // leftover from an earlier source cannot remain alongside the new one.
      const withoutPin = editor.conditions.filter((c) => c.type !== "field_equals");
      if (!pageId) {
        setEditor({ ...editor, conditions: withoutPin });
        return;
      }
      const page = metaPages.find((p) => p.pageId === pageId);
      const value = pickerField === "page_id" ? page?.pageId : page?.instagramAccountId;
      if (!value) return;
      setEditor({
        ...editor,
        conditions: [...withoutPin, { type: "field_equals", field: pickerField, value }]
      });
    };
    const canvasAddable =
      editor.channel === "voice"
        ? editor.voiceDirection === "outbound"
          ? outboundAiCallsEnabled
            ? OUTBOUND_VOICE_STEP_TYPES
            : ([] as const)
          : INBOUND_VOICE_STEP_TYPES
        : batchTypes;
    return (
      <Card className="space-y-6">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-semibold text-parchment">
            {editor.id ? "Edit AiFlow" : "New AiFlow"}
          </h2>
          <div className="flex items-center gap-3">
            <div className="flex rounded-md border border-parchment/15 p-0.5 text-xs">
              {(["visual", "classic"] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => setEditorMode(m)}
                  disabled={m === "classic" && flowHasBranch}
                  title={
                    m === "classic" && flowHasBranch
                      ? "This flow uses branching, edit it in Visual."
                      : undefined
                  }
                  className={`rounded px-2.5 py-1 font-medium transition-colors ${
                    mode === m
                      ? "bg-signal-teal/20 text-signal-teal"
                      : "text-parchment/50 hover:text-parchment"
                  } disabled:cursor-not-allowed disabled:opacity-40`}
                >
                  {m === "visual" ? "Visual" : "Classic"}
                </button>
              ))}
            </div>
            {editorDirty && !busy && (
              <span className="text-xs text-amber-300/80">Unsaved changes</span>
            )}
            <button
              onClick={() => {
                // Closing throws away edits, make that a decision, not an
                // accident (the browser prompt only covers page unloads).
                if (
                  editorDirty &&
                  !window.confirm("Discard unsaved changes to this automation?")
                ) {
                  return;
                }
                setEditor(null);
                setEditorBaseline(null);
                // Salvage notes and the AI description belong to the draft
                // being abandoned.
                resetEditorMessages();
                setAiPrompt("");
                setSelectedNode(null);
              }}
              className="text-sm text-parchment/50 hover:text-parchment"
            >
              Cancel
            </button>
          </div>
        </div>

        {error && (
          <p className="rounded-md border border-spark-orange/40 bg-spark-orange/5 px-3 py-2 text-sm text-spark-orange">
            {error}
          </p>
        )}

        {saveNotice && (
          <p className="rounded-md border border-signal-teal/40 bg-signal-teal/5 px-3 py-2 text-sm text-signal-teal">
            {saveNotice}
          </p>
        )}

        {aiWarnings.length > 0 && !(aiWarningsFromSave && editorDirty) && (
          <div className="rounded-md border border-amber-300/40 bg-amber-300/5 px-3 py-2 text-sm text-amber-200">
            <p className="font-medium">
              {aiWarningsFromSave
                ? "Saved, but these messages do not say who they are from:"
                : "Loaded a best-effort draft, a few things need your eyes:"}
            </p>
            <ul className="mt-1 list-disc pl-5 text-xs space-y-0.5">
              {aiWarnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          </div>
        )}

        <div>
          <label className={labelClass}>Name</label>
          <input
            className={inputClass}
            value={editor.name}
            onChange={(ev) => setEditor({ ...editor, name: ev.target.value })}
            placeholder={examples.namePlaceholder}
          />
        </div>

        {editor.id === null && (
          <div className="rounded-md border border-parchment/10 bg-deep-ink/20 p-4 space-y-3">
            <div className="flex items-center gap-2 text-parchment/70">
              <Sparkles className="h-4 w-4 text-signal-teal" />
              <span className="text-sm font-medium">Generate with AI</span>
            </div>
            <p className="text-[11px] text-parchment/40">
              Describe what you want in plain English and we’ll draft the steps for you. You can
              edit everything afterward.
            </p>
            <textarea
              className={inputClass}
              rows={2}
              value={aiPrompt}
              onChange={(ev) => setAiPrompt(ev.target.value)}
              placeholder={examples.aiPromptPlaceholder}
            />
            <button
              onClick={generateWithAi}
              disabled={aiBusy}
              className="rounded-md bg-signal-teal/20 px-3 py-1.5 text-sm text-signal-teal hover:bg-signal-teal/30 disabled:opacity-50"
            >
              {aiBusy ? "Generating…" : "Generate steps"}
            </button>
          </div>
        )}

        {mode === "visual" && (
          <section className="space-y-3">
            <p className="text-[11px] text-parchment/40">
              Click the trigger or a step to configure it; use the + between steps to add one.
              Each step&apos;s panel lists the variables you can use, e.g.{" "}
              {`{{vars.${examples.tipVar}}}`}, or {"{{vars.lead_name.first}}"} for just a first
              name.
            </p>
            <div className="rounded-md border border-parchment/10 bg-deep-ink/20 p-3">
              <AiFlowCanvas
                trigger={editorTrigger(editor)}
                steps={editor.steps}
                selectedId={selectedNode ?? undefined}
                addableTypes={canvasAddable}
                calendarPausedCopy={calendarPausedCopy}
                onSelectStep={(id) => setSelectedNode((cur) => (cur === id ? null : id))}
                onSelectTrigger={() =>
                  setSelectedNode((cur) => (cur === "trigger" ? null : "trigger"))
                }
                onInsertStep={insertNode}
                onMoveStep={moveNodeById}
                onDuplicateStep={duplicateNodeById}
                onRemoveStep={removeNodeById}
              />
            </div>
            {selectedStep && (
              <div className="rounded-md border border-signal-teal/25 bg-deep-ink/20 p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-parchment">
                    {STEP_TYPE_LABELS[selectedStep.type]}
                  </span>
                  <button
                    onClick={() => setSelectedNode(null)}
                    className="text-xs text-parchment/50 hover:text-parchment"
                  >
                    Close
                  </button>
                </div>
                <p className="text-[11px] text-parchment/40">
                  {STEP_TYPE_HELP[selectedStep.type]}
                </p>
                {!VOICE_STEP_TYPE_SET.has(selectedStep.type) && (
                  <VariablesPalette
                    steps={editor.steps}
                    stepId={selectedStep.id}
                    channels={[editor.channel, ...editor.extraTriggers.map((t) => t.channel)]}
                  />
                )}
                {selectedStep.type === "branch" ? (
                  <BranchFields
                    step={selectedStep}
                    earlierVars={[
                      ...varsInScopeBefore(editor.steps, selectedStep.id),
                      ...ENGINE_PROVIDED_VARS
                    ]}
                    patch={(p) => patchNodeById(selectedStep.id, p)}
                    examples={examples}
                  />
                ) : (
                  <StepFields
                    businessId={businessId}
                    step={selectedStep}
                    index={0}
                    patchStep={(_i, p) => patchNodeById(selectedStep.id, p)}
                    earlierStepIds={stepIdsBefore(editor.steps, selectedStep.id)}
                    emailConns={emailConns}
                    employees={employees}
                    people={pickerPeople}
                    documents={documents}
                    agents={agents}
                    tables={tables}
                    examples={examples}
                    timezoneInput={editorTz(businessTimezone, editor.timeWindow?.timezone)}
                    suggestVars={
                      // Same scope as the VariablesPalette above, for the
                      // demonstration panel's literal-to-variable suggestions.
                      VOICE_STEP_TYPE_SET.has(selectedStep.type)
                        ? []
                        : (() => {
                            const groups = variablesPaletteGroups({
                              steps: editor.steps,
                              stepId: selectedStep.id,
                              channels: [
                                editor.channel,
                                ...editor.extraTriggers.map((t) => t.channel)
                              ]
                            });
                            return [
                              ...groups.trigger,
                              ...groups.earlier,
                              ...groups.always
                            ].flatMap((entry) => [
                              entry.placeholder,
                              ...(entry.nameParts
                                ? [entry.nameParts.first, entry.nameParts.last]
                                : [])
                            ]);
                          })()
                    }
                  />
                )}
                {!VOICE_STEP_TYPE_SET.has(selectedStep.type) && (
                  <WhenEditor
                    step={selectedStep}
                    index={0}
                    earlierVars={[
                      ...varsInScopeBefore(editor.steps, selectedStep.id),
                      ...ENGINE_PROVIDED_VARS
                    ]}
                    patchStep={(_i, p) => patchNodeById(selectedStep.id, p)}
                    examples={examples}
                  />
                )}
              </div>
            )}
          </section>
        )}

        {(mode === "classic" || selectedNode === "trigger") && (
        <section className="space-y-3">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-parchment/40">
            {editor.extraTriggers.length > 0 ? "Triggers" : "Trigger"}
          </h3>
          <p className="text-[11px] text-parchment/40">
            {editor.extraTriggers.length > 0
              ? "This workflow starts when ANY of these triggers fires. Click one to edit it."
              : "The trigger is what kicks off this workflow; pick how it should start below."}
          </p>
          {(editor.extraTriggers.length > 0 || editor.channel !== "voice") && (
            <div className="flex flex-wrap items-center gap-2">
              {composeTriggerSet(editor).map((t, i) => (
                <span
                  key={i}
                  className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs ${
                    i === editor.editingTriggerIndex
                      ? "border-signal-teal/60 bg-signal-teal/10 text-parchment"
                      : "border-parchment/15 text-parchment/60"
                  }`}
                >
                  <button onClick={() => setEditor(selectTriggerForEdit(editor, i, businessTimezone))}>
                    {CHANNEL_LABELS[t.channel]}
                  </button>
                  {composeTriggerSet(editor).length > 1 && (
                    <button
                      onClick={() => {
                        const full = composeTriggerSet(editor);
                        full.splice(i, 1);
                        const next: EditorState = {
                          ...editor,
                          ...triggerToEditorFields(
                            full[0],
                            editorTz(businessTimezone, editor.timeWindow?.timezone)
                          ),
                          extraTriggers: full.slice(1),
                          editingTriggerIndex: 0
                        };
                        setEditor(next);
                      }}
                      className="text-parchment/40 hover:text-spark-orange"
                      aria-label="Remove this trigger"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </span>
              ))}
              {composeTriggerSet(editor).length < 5 && editor.channel !== "voice" && (
                <button
                  onClick={() => {
                    // Append a fresh manual trigger and select it for editing.
                    const full = composeTriggerSet(editor);
                    full.push({ channel: "manual" });
                    const next: EditorState = {
                      ...editor,
                      ...triggerToEditorFields(
                        full[full.length - 1],
                        editorTz(businessTimezone, editor.timeWindow?.timezone)
                      ),
                      extraTriggers: full.slice(0, -1),
                      editingTriggerIndex: full.length - 1
                    };
                    setEditor(next);
                  }}
                  className="text-xs text-signal-teal hover:underline"
                >
                  + Add another trigger
                </button>
              )}
            </div>
          )}
          <div>
            <label className={labelClass}>Starts when</label>
            <select
              className={inputClass}
              value={editor.channel}
              onChange={(ev) =>
                setEditor({ ...editor, channel: ev.target.value as FlowTrigger["channel"] })
              }
            >
              {(Object.keys(CHANNEL_LABELS) as FlowTrigger["channel"][])
                // Voice runs on the live call path and stays single-trigger,
                // so it can't be one of several triggers.
                .filter((c) => c !== "voice" || editor.extraTriggers.length === 0)
                .map((c) => (
                  <option key={c} value={c}>
                    {CHANNEL_LABELS[c]}
                  </option>
                ))}
            </select>
          </div>
          {editor.channel === "manual" && (
            <p className="text-xs text-parchment/50">
              This workflow only starts from the Run now button on the AiFlows list (you can
              pass it a link or text when starting it).
            </p>
          )}
          {editor.channel === "schedule" && (
            <div className="space-y-2">
              <select
                className={inputClass}
                value={editor.scheduleMode}
                onChange={(ev) =>
                  setEditor({ ...editor, scheduleMode: ev.target.value as "daily" | "every" })
                }
              >
                <option value="daily">Daily at a time</option>
                <option value="every">Every N minutes</option>
              </select>
              {editor.scheduleMode === "daily" ? (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className={labelClass}>Time (24h HH:MM)</label>
                    <input
                      className={inputClass}
                      value={editor.scheduleTime}
                      onChange={(ev) => setEditor({ ...editor, scheduleTime: ev.target.value })}
                    />
                  </div>
                  <div>
                    <label className={labelClass}>Time zone</label>
                    <input
                      className={inputClass}
                      value={editor.scheduleTimezone}
                      onChange={(ev) => setEditor({ ...editor, scheduleTimezone: ev.target.value })}
                    />
                  </div>
                  <div className="col-span-2">
                    <label className={labelClass}>Days (default: every day)</label>
                    <div className="flex flex-wrap gap-2">
                      {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d, di) => (
                        <label key={d} className="flex items-center gap-1 text-xs text-parchment/70">
                          <input
                            type="checkbox"
                            checked={editor.scheduleDays.includes(di)}
                            onChange={(ev) =>
                              setEditor({
                                ...editor,
                                scheduleDays: ev.target.checked
                                  ? [...editor.scheduleDays, di]
                                  : editor.scheduleDays.filter((x) => x !== di)
                              })
                            }
                          />
                          {d}
                        </label>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <div>
                  <label className={labelClass}>Every N minutes (min 15)</label>
                  <input
                    type="number"
                    className={inputClass}
                    value={editor.scheduleEvery}
                    onChange={(ev) =>
                      setEditor({ ...editor, scheduleEvery: Number(ev.target.value) || 60 })
                    }
                  />
                </div>
              )}
            </div>
          )}
          {editor.channel === "email" && (
            <div>
              <label className={labelClass}>Watch mailbox</label>
              <select
                className={inputClass}
                value={editor.emailConnectionId}
                onChange={(ev) => setEditor({ ...editor, emailConnectionId: ev.target.value })}
              >
                <option value="">Select a connected mailbox…</option>
                {emailConns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
                {editor.emailConnectionId &&
                  !emailConns.some((c) => c.id === editor.emailConnectionId) && (
                    <option value={editor.emailConnectionId}>
                      connected mailbox (disconnected?)
                    </option>
                  )}
              </select>
              <p className="mt-1 text-[11px] text-parchment/40">
                Connect another mailbox under Settings → Integrations to see it here.
              </p>
            </div>
          )}
          {editor.channel === "tenant_email" && (
            <div className="rounded-md border border-parchment/10 bg-deep-ink/20 p-3">
              <p className="text-[11px] text-parchment/60">
                This runs when your AI coworker&apos;s own email address receives a message. The
                address is shown (and can be personalized on Standard and above) under Settings →
                Mailbox. No mailbox connection is needed.
              </p>
            </div>
          )}
          {editor.channel === "webhook" && (
            <div className="rounded-md border border-parchment/10 bg-deep-ink/20 p-3 space-y-1.5">
              {webhookTriggerBlockedOnStarter(
                { channel: "webhook", conditions: editor.conditions },
                webhooksEnabled
              ) && <StarterWebhookGateBanner compact currentTier={currentTier} />}
              <p className="text-[11px] text-parchment/60">
                This runs when an outside tool (Zapier, Make.com, or any API client) sends an
                event to your coworker&apos;s webhook address. Point the tool at{" "}
                <code className="font-mono text-signal-teal break-all">
                  POST /api/public/v1/flow-events
                </code>{" "}
                with an API key from the dashboard Integrations page. Great for capturing leads
                from Meta (Facebook/Instagram) lead ads and other lead sources.
              </p>
              <p className="text-[11px] text-parchment/50">
                Step-by-step setup:{" "}
                <Link
                  href="/dashboard/aiflows/guides/meta-leads"
                  className="text-signal-teal hover:underline"
                >
                  How to capture Meta ad leads
                </Link>
              </p>
            </div>
          )}
          {editor.channel === "voice" && !outboundAiCallsEnabled && (
            <div className="rounded-md border border-parchment/10 bg-deep-ink/20 p-3">
              <p className="text-[11px] text-amber-400/90">
                Outbound AI calls are a Standard plan perk. Inbound voice still works on your
                plan. Upgrade to{" "}
                <Link href="/dashboard/billing" className="text-signal-teal hover:underline">
                  place AI calls
                </Link>{" "}
                (and add &ldquo;Call them&rdquo; steps on batch flows).
              </p>
            </div>
          )}
          {editor.channel !== "voice" &&
            !outboundAiCallsEnabled &&
            editor.steps.some((s) => s.type === "place_ai_call") && (
              <div className="rounded-md border border-parchment/10 bg-deep-ink/20 p-3">
                <p className="text-[11px] text-amber-400/90">
                  Outbound AI calls are a Standard plan perk. This flow can be saved, but Call
                  them steps won&apos;t dial until you{" "}
                  <Link href="/dashboard/billing" className="text-signal-teal hover:underline">
                    upgrade your plan
                  </Link>
                  .
                </p>
              </div>
            )}
          {editor.channel !== "voice" &&
            !browseActionEnabled &&
            flowStepsIncludeBrowseAction(editor.steps) && (
              <div className="rounded-md border border-parchment/10 bg-deep-ink/20 p-3">
                <p className="text-[11px] text-amber-400/90">
                  Browser actions (click and fill on websites) are a Standard plan perk. Remove
                  those steps or{" "}
                  <Link href="/dashboard/billing" className="text-signal-teal hover:underline">
                    upgrade your plan
                  </Link>{" "}
                  to save and run them.
                </p>
              </div>
            )}
          {editor.channel === "calendar" && (
            <div className="space-y-2">
              <div>
                <label className={labelClass}>Calendar account</label>
                <select
                  className={inputClass}
                  value={editor.calendarConnectionId}
                  onChange={(ev) =>
                    setEditor({ ...editor, calendarConnectionId: ev.target.value })
                  }
                >
                  <option value="">Your connected calendar (automatic)</option>
                  {calendarAccounts.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                  {editor.calendarConnectionId &&
                    !calendarAccounts.some((c) => c.id === editor.calendarConnectionId) && (
                      <option value={editor.calendarConnectionId}>
                        Connected calendar (disconnected?)
                      </option>
                    )}
                </select>
                <p className="mt-1 text-[11px] text-parchment/40">
                  Automatic watches the account bookings go to. Pick a connected Google or
                  Microsoft account to watch only that one.
                </p>
              </div>
              <div>
                <label className={labelClass}>Run when</label>
                <select
                  className={inputClass}
                  value={editor.calendarOn}
                  onChange={(ev) =>
                    setEditor({
                      ...editor,
                      calendarOn:
                        ev.target.value === "event_start"
                          ? "event_start"
                          : ev.target.value === "event_end"
                            ? "event_end"
                            : ev.target.value === "event_canceled"
                              ? "event_canceled"
                              : "event_created"
                    })
                  }
                >
                  <option value="event_created">A new event is added to the calendar</option>
                  <option value="event_start">An event is about to start</option>
                  <option value="event_end">An event has ended</option>
                  <option value="event_canceled">An event is canceled</option>
                </select>
              </div>
              {editor.calendarOn === "event_start" && (
                <div>
                  <label className={labelClass}>How long before the event (minutes, min 1)</label>
                  <input
                    type="number"
                    min={1}
                    className={inputClass}
                    value={editor.calendarLeadMinutes}
                    onChange={(ev) =>
                      setEditor({
                        ...editor,
                        // The due window is [start - lead, start), so zero can
                        // never fire; clamp instead of saving a dead flow.
                        calendarLeadMinutes: Math.max(1, Number(ev.target.value) || 1)
                      })
                    }
                  />
                </div>
              )}
              {editor.calendarOn === "event_end" && (
                <div>
                  <label className={labelClass}>
                    How long after the event ends (minutes, 0 = right away)
                  </label>
                  <input
                    type="number"
                    min={0}
                    className={inputClass}
                    value={editor.calendarFollowMinutes}
                    onChange={(ev) =>
                      setEditor({
                        ...editor,
                        calendarFollowMinutes: Math.max(0, Number(ev.target.value) || 0)
                      })
                    }
                  />
                  <p className="mt-1 text-[11px] text-parchment/40">
                    Anchored to the event&apos;s actual end time, a 30-minute and a 2-hour
                    appointment both follow up on schedule, no guessed wait needed.
                  </p>
                </div>
              )}
              <div>
                <label className={labelClass}>Which calendar</label>
                <select
                  className={inputClass}
                  value={editor.calendarSource}
                  onChange={(ev) =>
                    setEditor({
                      ...editor,
                      calendarSource:
                        ev.target.value === "primary" || ev.target.value === "shared"
                          ? ev.target.value
                          : "both"
                    })
                  }
                >
                  <option value="both">Both: my calendar + the NewCoworker calendar</option>
                  <option value="primary">My connected calendar</option>
                  <option value="shared">The shared NewCoworker calendar</option>
                </select>
              </div>
              <label className="flex items-start gap-2 text-xs text-parchment/80">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={editor.calendarPerGuest}
                  onChange={(ev) => setEditor({ ...editor, calendarPerGuest: ev.target.checked })}
                />
                <span>
                  Run once for each guest. Each guest who is not the organizer and not one of
                  your connected accounts gets their own run, with guest_email, guest_name, and
                  guest_phone. guest_phone is the contact&apos;s phone, or none when there is no
                  dialable number, so a later step can text when it is not none and email the
                  guest when it is none.
                </span>
              </label>
              <p className="text-[11px] text-parchment/40">
                The shared team calendar is where your AI coworker books appointments;
                it&apos;s created with the first booking. Conditions below match the event&apos;s
                title, description, location, and attendees.
              </p>
            </div>
          )}
          {editor.channel === "contact_created" && (
            <p className="text-[11px] text-parchment/40">
              Runs when a NEW contact lands on your Contacts page, added by hand, imported,
              or filed by another workflow&apos;s &quot;Save / update a customer contact&quot; step.
              Conditions below match the contact&apos;s name, phone, email, and tags.
            </p>
          )}
          {editor.channel === "inbound_call_completed" && (
            <div className="space-y-2">
              <div>
                <label className={labelClass}>Do not enroll the same phone again for (days)</label>
                <input
                  type="number"
                  min={1}
                  max={3650}
                  className={inputClass}
                  value={editor.reenrollAfterDays}
                  onChange={(ev) => {
                    const n = Number(ev.target.value);
                    setEditor({
                      ...editor,
                      reenrollAfterDays: Number.isInteger(n) && n >= 1 && n <= 3650 ? n : 60
                    });
                  }}
                />
              </div>
              <p className="text-[11px] text-parchment/40">
                Runs when an inbound AI call ends, the caller said something, and the call
                lasted at least 10 seconds. The same phone is not enrolled again until this
                many days have passed (60 if you leave the default). Turn off Allow re-entry
                to never enroll them again. A long silent call alerts you instead of
                texting the caller. A greeting should use the caller&apos;s name and leave it
                blank when there is none, so it reads &quot;Hi, thanks&quot; rather than a
                stand-in name.
              </p>
            </div>
          )}
          {editor.channel === "tag_changed" && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className={labelClass}>Tag to watch (empty = any tag)</label>
                  <input
                    className={inputClass}
                    value={editor.tagChangedTag}
                    placeholder="Appointment Scheduled"
                    list="campaign-engagement-tags"
                    onChange={(ev) => setEditor({ ...editor, tagChangedTag: ev.target.value })}
                  />
                  <datalist id="campaign-engagement-tags">
                    {campaignTagOptions.map((option) => (
                      <option key={option.tag} value={option.tag}>
                        {option.label}
                      </option>
                    ))}
                  </datalist>
                </div>
                <div>
                  <label className={labelClass}>When it is</label>
                  <select
                    className={inputClass}
                    value={editor.tagChangedChange}
                    onChange={(ev) =>
                      setEditor({
                        ...editor,
                        tagChangedChange: ev.target.value === "removed" ? "removed" : "added"
                      })
                    }
                  >
                    <option value="added">Added to the contact</option>
                    <option value="removed">Removed from the contact</option>
                  </select>
                </div>
              </div>
              <p className="text-[11px] text-parchment/40">
                Fires for dashboard tag edits AND tags other workflows set, chain workflows
                off your lead statuses. A workflow never retriggers itself through its own tag
                changes. Campaign open and click tags are listed in the field above (the
                subject tells you which campaign). Opens are approximate: some mail apps
                fetch images before anyone reads the message. A click is the stronger signal.
              </p>
            </div>
          )}
          {editor.channel === "owner_assigned" && (
            <p className="text-[11px] text-parchment/40">
              Runs when a contact gets an owning team member, a teammate claims the lead, or
              you assign one on the contact page.
            </p>
          )}
          {editor.channel === "birthday" && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className={labelClass}>Send at (24h HH:MM)</label>
                  <input
                    className={inputClass}
                    value={editor.birthdayTime}
                    placeholder="09:00"
                    onChange={(ev) => setEditor({ ...editor, birthdayTime: ev.target.value })}
                  />
                </div>
                <div>
                  <label className={labelClass}>Time zone (empty = business timezone)</label>
                  <input
                    className={inputClass}
                    value={editor.birthdayTimezone}
                    onChange={(ev) =>
                      setEditor({ ...editor, birthdayTimezone: ev.target.value })
                    }
                  />
                </div>
              </div>
              <p className="text-[11px] text-parchment/40">
                Fires once per year for every contact whose birthday (set on their contact
                page) is today. Contacts without a birthday never fire.
              </p>
            </div>
          )}
          {editor.channel === "voice" && (
            <div className="space-y-2">
              <div>
                <label className={labelClass}>Direction</label>
                <select
                  className={inputClass}
                  value={editor.voiceDirection}
                  onChange={(ev) =>
                    setEditor({
                      ...editor,
                      voiceDirection: ev.target.value === "outbound" ? "outbound" : "inbound"
                    })
                  }
                >
                  <option value="inbound">Inbound: a call comes in</option>
                  <option value="outbound">Outbound: you place a call</option>
                </select>
              </div>
              {editor.voiceDirection === "inbound" ? (
                <>
                  <ContactRefPicker
                    label="Caller number (E.164, e.g. +14155551234)"
                    placeholder="+14155551234"
                    textValue={editor.voiceFromE164}
                    refValue={editor.voiceFromRef ?? undefined}
                    people={pickerPeople}
                    onChangeText={(v) => setEditor({ ...editor, voiceFromE164: v.trim() })}
                    onChangeRef={(ref) => setEditor({ ...editor, voiceFromRef: ref ?? null })}
                    help="Calls from this person fire the flow."
                  />
                  <p className="text-[11px] text-parchment/40">
                    When a call comes in from this number, the steps below route it in real time: ring
                    people in order, then optionally hand off to your AI, or connect straight to one
                    number. Voice flows run on the call as it happens, so Run now and the batch
                    conditions don&apos;t apply.
                  </p>
                </>
              ) : (
                <>
                  <p className="text-[11px] text-parchment/40">
                    An outbound flow places a call when you press Place call on the flow. Add a single
                    Place an outbound call step below; when the callee answers, the AI talks to them,
                    captures the details, and texts you a summary. Voice budget is checked first, so an
                    over-budget account can&apos;t place AI calls.
                  </p>
                  <label className="flex items-center gap-2 text-xs text-parchment/70">
                    <input
                      type="checkbox"
                      checked={editor.voiceOutboundScheduled}
                      onChange={(ev) =>
                        setEditor({ ...editor, voiceOutboundScheduled: ev.target.checked })
                      }
                    />
                    Auto-dial on a schedule (otherwise place calls manually)
                  </label>
                  {editor.voiceOutboundScheduled && (
                    <div className="space-y-2 rounded-md border border-parchment/10 bg-deep-ink/20 p-3">
                      <select
                        className={inputClass}
                        value={editor.scheduleMode}
                        onChange={(ev) =>
                          setEditor({ ...editor, scheduleMode: ev.target.value as "daily" | "every" })
                        }
                      >
                        <option value="daily">Daily at a time</option>
                        <option value="every">Every N minutes</option>
                      </select>
                      {editor.scheduleMode === "daily" ? (
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className={labelClass}>Time (24h HH:MM)</label>
                            <input
                              className={inputClass}
                              value={editor.scheduleTime}
                              onChange={(ev) =>
                                setEditor({ ...editor, scheduleTime: ev.target.value })
                              }
                            />
                          </div>
                          <div>
                            <label className={labelClass}>Time zone</label>
                            <input
                              className={inputClass}
                              value={editor.scheduleTimezone}
                              onChange={(ev) =>
                                setEditor({ ...editor, scheduleTimezone: ev.target.value })
                              }
                            />
                          </div>
                          <div className="col-span-2">
                            <label className={labelClass}>Days (default: every day)</label>
                            <div className="flex flex-wrap gap-2">
                              {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d, di) => (
                                <label
                                  key={d}
                                  className="flex items-center gap-1 text-xs text-parchment/70"
                                >
                                  <input
                                    type="checkbox"
                                    checked={editor.scheduleDays.includes(di)}
                                    onChange={(ev) =>
                                      setEditor({
                                        ...editor,
                                        scheduleDays: ev.target.checked
                                          ? [...editor.scheduleDays, di]
                                          : editor.scheduleDays.filter((x) => x !== di)
                                      })
                                    }
                                  />
                                  {d}
                                </label>
                              ))}
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div>
                          <label className={labelClass}>Every N minutes (min 15)</label>
                          <input
                            type="number"
                            className={inputClass}
                            value={editor.scheduleEvery}
                            onChange={(ev) =>
                              setEditor({ ...editor, scheduleEvery: Number(ev.target.value) || 60 })
                            }
                          />
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          {editor.channel === "sms" && (
            <div>
              <label className={labelClass}>Combine related texts that arrive within (minutes)</label>
              <input
                type="number"
                className={inputClass}
                value={editor.correlationWindowMinutes}
                onChange={(ev) =>
                  setEditor({ ...editor, correlationWindowMinutes: Number(ev.target.value) || 0 })
                }
              />
              <p className="mt-1 text-[11px] text-parchment/40">
                If a lead sends several texts in a row, wait this long to group them together
                before starting the workflow.
              </p>
            </div>
          )}
          {pickerSource && pickerPages.length > 0 && (
            <div className="flex items-center gap-2">
              <label className={labelClass}>Only for this Page</label>
              <select
                aria-label="Pin this flow to one Page"
                className={inputClass}
                value={pickerSelectedPageId}
                onChange={(ev) => setPagePin(ev.target.value)}
              >
                <option value="">All Pages</option>
                {pickerPages.map((page) => (
                  <option key={page.pageId} value={page.pageId}>
                    {metaPageDisplayName(page)}
                  </option>
                ))}
              </select>
              <span className="text-[11px] text-parchment/40">
                Only events from this Page start the flow.
              </span>
            </div>
          )}
          {(editor.channel === "sms" ||
            editor.channel === "email" ||
            editor.channel === "tenant_email" ||
            editor.channel === "webhook" ||
            editor.channel === "calendar" ||
            editor.channel === "contact_created" ||
            editor.channel === "tag_changed" ||
            editor.channel === "owner_assigned" ||
            editor.channel === "birthday") &&
            editor.conditions.map((c, i) => (
            <div key={i} className="flex items-center gap-2">
              {c.type === "field_equals" ? (
                // A Page pin, written by the picker above: read-only here,
                // shown by Page name or label, removed with the trash button
                // like any other condition (or by picking All Pages above).
                <span className="flex-1 text-sm text-parchment">
                  Page equals{" "}
                  {(() => {
                    const page = metaPages.find(
                      (p) =>
                        (c.field === "page_id" ? p.pageId : p.instagramAccountId) === c.value
                    );
                    return page ? metaPageShortName(page) : c.value;
                  })()}
                </span>
              ) : (
                <>
              <select
                className={inputClass}
                value={c.type}
                onChange={(ev) => {
                  // The dropdown offers only the four generic types
                  // (field_equals is picker-only and renders no select).
                  const type = ev.target.value as (typeof TRIGGER_CONDITION_TYPES)[number];
                  const next: TriggerCondition =
                    type === "has_url" ? { type } : { type, value: ("value" in c ? c.value : "") ?? "" };
                  setEditor({
                    ...editor,
                    conditions: editor.conditions.map((x, xi) => (xi === i ? next : x))
                  });
                }}
              >
                {TRIGGER_CONDITION_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {CONDITION_LABELS[t]}
                  </option>
                ))}
              </select>
              {c.type === "from_matches" ? (
                // Sender can be typed text OR a saved person whose live
                // identity (phone + email) is matched at event time.
                <ContactRefPicker
                  label=""
                  placeholder="text / sender"
                  textValue={c.value ?? ""}
                  refValue={c.ref}
                  people={pickerPeople}
                  onChangeText={(v) => {
                    // Changing the webhook source can strand the Page pin:
                    // a pin for the old source's field never matches events
                    // on the new source, so drop it (or every pin, when the
                    // new source is not a Meta Page-picker source). But only
                    // once the typed value has resolved: while it is still
                    // an incomplete Meta source (a backspace or a character
                    // between facebook_lead_ads and facebook_comment), keep
                    // every pin, or the keystroke would drop pins retyping
                    // cannot restore.
                    const next = editor.conditions.map((x, xi) =>
                      xi === i ? ({ ...x, value: v, ref: undefined } as TriggerCondition) : x
                    );
                    setEditor({
                      ...editor,
                      conditions: isIncompleteMetaSourceValue(v)
                        ? next
                        : dropStalePagePins(next, metaPagePickerSource(next))
                    });
                  }}
                  onChangeRef={(ref) => {
                    // Switching to a saved-person sender drops the source
                    // label entirely, so no Page pin can match anymore.
                    const next = editor.conditions.map((x, xi) =>
                      // Spread so options like caseInsensitive survive the
                      // switch to a saved-person sender.
                      xi === i ? ({ ...x, ref, value: undefined } as TriggerCondition) : x
                    );
                    setEditor({
                      ...editor,
                      conditions: dropStalePagePins(next, metaPagePickerSource(next))
                    });
                  }}
                />
              ) : (
                c.type !== "has_url" && (
                  <input
                    className={inputClass}
                    value={c.value ?? ""}
                    onChange={(ev) =>
                      setEditor({
                        ...editor,
                        conditions: editor.conditions.map((x, xi) =>
                          xi === i ? ({ ...x, value: ev.target.value } as TriggerCondition) : x
                        )
                      })
                    }
                    placeholder="text / pattern / sender"
                  />
                )
              )}
                </>
              )}
              <button
                onClick={() =>
                  setEditor({
                    ...editor,
                    conditions: editor.conditions.filter((_, xi) => xi !== i)
                  })
                }
                className="text-parchment/40 hover:text-spark-orange"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
          {(editor.channel === "sms" ||
            editor.channel === "email" ||
            editor.channel === "tenant_email" ||
            editor.channel === "webhook" ||
            editor.channel === "calendar" ||
            editor.channel === "contact_created" ||
            editor.channel === "tag_changed" ||
            editor.channel === "owner_assigned" ||
            editor.channel === "birthday" ||
            editor.channel === "inbound_call_completed") && (
            <button
              onClick={() =>
                setEditor({ ...editor, conditions: [...editor.conditions, { type: "contains", value: "" }] })
              }
              className="inline-flex items-center gap-1 text-sm text-signal-teal hover:underline"
            >
              <Plus className="h-3 w-3" /> Add condition
            </button>
          )}
        </section>
        )}

        {mode === "classic" && (
        <section className="space-y-3">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-parchment/40">Steps</h3>
          <p className="text-[11px] text-parchment/40">
            Steps run top to bottom. Each step lists the variables you can use, e.g.{" "}
            {`{{vars.${examples.tipVar}}}`} to reuse a detail an earlier step found,{" "}
            {"{{vars.lead_name.first}}"} for just a first name, or {"{{trigger.url}}"} for the link
            from the text that started the workflow.
          </p>
          {editor.steps.map((step, i) => (
            <div key={step.id} className="rounded-md border border-parchment/10 bg-deep-ink/20 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-parchment">
                  {i + 1}. {STEP_TYPE_LABELS[step.type]}
                </span>
                <div className="flex items-center gap-2 text-parchment/40">
                  <button onClick={() => moveStep(i, -1)} aria-label="Move up">
                    <ArrowUp className="h-4 w-4 hover:text-parchment" />
                  </button>
                  <button onClick={() => moveStep(i, 1)} aria-label="Move down">
                    <ArrowDown className="h-4 w-4 hover:text-parchment" />
                  </button>
                  <button
                    onClick={() =>
                      setEditor({
                        ...editor,
                        steps: [
                          ...editor.steps.slice(0, i + 1),
                          duplicateOf(step),
                          ...editor.steps.slice(i + 1)
                        ]
                      })
                    }
                    aria-label="Duplicate step"
                    title="Duplicate step"
                  >
                    <Copy className="h-4 w-4 hover:text-signal-teal" />
                  </button>
                  <button
                    onClick={() =>
                      setEditor({ ...editor, steps: editor.steps.filter((_, xi) => xi !== i) })
                    }
                    aria-label="Remove step"
                  >
                    <Trash2 className="h-4 w-4 hover:text-spark-orange" />
                  </button>
                </div>
              </div>
              <p className="text-[11px] text-parchment/40">{STEP_TYPE_HELP[step.type]}</p>
              {!VOICE_STEP_TYPE_SET.has(step.type) && (
                <VariablesPalette
                  steps={editor.steps}
                  stepId={step.id}
                  channels={[editor.channel, ...editor.extraTriggers.map((t) => t.channel)]}
                />
              )}
              <StepFields
                businessId={businessId}
                step={step}
                index={i}
                patchStep={patchStep}
                earlierStepIds={editor.steps.slice(0, i).map((s) => s.id)}
                emailConns={emailConns}
                employees={employees}
                people={pickerPeople}
                documents={documents}
                agents={agents}
                tables={tables}
                examples={examples}
                timezoneInput={editorTz(businessTimezone, editor.timeWindow?.timezone)}
                suggestVars={
                  // The same scope the VariablesPalette above renders, as
                  // plain placeholders (name-part variants included), for the
                  // demonstration panel's literal-to-variable suggestions.
                  VOICE_STEP_TYPE_SET.has(step.type)
                    ? []
                    : (() => {
                        const groups = variablesPaletteGroups({
                          steps: editor.steps,
                          stepId: step.id,
                          channels: [editor.channel, ...editor.extraTriggers.map((t) => t.channel)]
                        });
                        return [...groups.trigger, ...groups.earlier, ...groups.always].flatMap(
                          (entry) => [
                            entry.placeholder,
                            ...(entry.nameParts
                              ? [entry.nameParts.first, entry.nameParts.last]
                              : [])
                          ]
                        );
                      })()
                }
              />
              {/* Voice steps have no `when` guard (they run on the real-time call
                  path, not the var-producing batch engine), so hide it for them. */}
              {!VOICE_STEP_TYPE_SET.has(step.type) && (
                <WhenEditor
                  step={step}
                  index={i}
                  earlierVars={[...varsProducedBefore(editor.steps, i), ...ENGINE_PROVIDED_VARS]}
                  patchStep={patchStep}
                  examples={examples}
                />
              )}
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            {(editor.channel === "voice"
              ? editor.voiceDirection === "outbound"
                ? outboundAiCallsEnabled
                  ? OUTBOUND_VOICE_STEP_TYPES
                  : ([] as const)
                : INBOUND_VOICE_STEP_TYPES
              : NON_VOICE_STEP_TYPES.filter(
                  (t) =>
                    (outboundAiCallsEnabled || t !== "place_ai_call") &&
                    (browseActionEnabled || t !== "browse_action")
                )
            ).map((t) => (
              <button
                key={t}
                onClick={() => setEditor({ ...editor, steps: [...editor.steps, newStep(t, examples)] })}
                title={STEP_TYPE_HELP[t]}
                className="inline-flex items-center gap-1 rounded-md border border-parchment/15 px-2 py-1 text-xs text-parchment/70 hover:border-signal-teal hover:text-signal-teal"
              >
                <Plus className="h-3 w-3" /> {STEP_TYPE_LABELS[t]}
              </button>
            ))}
          </div>
        </section>
        )}

        <TimeWindowFields
          value={editor.timeWindow}
          timezoneInput={editorTz(businessTimezone)}
          onChange={(tw) => setEditor({ ...editor, timeWindow: tw })}
        />

        <section className="space-y-2">
          <label className="flex items-center gap-2 text-sm text-parchment/70">
            <input
              type="checkbox"
              checked={editor.dripIntervalMinutes !== null}
              onChange={(ev) =>
                setEditor({
                  ...editor,
                  dripIntervalMinutes: ev.target.checked ? 5 : null
                })
              }
            />
            Drip: space out bulk runs instead of sending all at once
          </label>
          {editor.dripIntervalMinutes !== null && (
            <div className="pl-6">
              <label className={labelClass}>Minutes between runs (1–1440)</label>
              <input
                type="number"
                min={1}
                max={1440}
                className={inputClass}
                value={editor.dripIntervalMinutes}
                onChange={(ev) =>
                  setEditor({
                    ...editor,
                    dripIntervalMinutes: Math.min(1440, Math.max(1, Number(ev.target.value) || 1))
                  })
                }
              />
              <p className="mt-1 text-[11px] text-parchment/40">
                When many leads enroll at once (an import, a webhook burst), runs start this
                far apart so the flow trickles instead of bursting. A single inbound text
                still runs immediately.
              </p>
            </div>
          )}
        </section>

        <section className="space-y-2">
          {editor.channel === "sms" && (
            <label className="flex items-center gap-2 text-sm text-parchment/70">
              <input
                type="checkbox"
                checked={editor.suppressDefaultReply}
                onChange={(ev) => setEditor({ ...editor, suppressDefaultReply: ev.target.checked })}
              />
              Suppress the normal Coworker reply when this flow matches
            </label>
          )}
          {editor.channel === "sms" && (
            <div>
              <label className="flex items-center gap-2 text-sm text-parchment/70">
                <input
                  type="checkbox"
                  checked={editor.startImmediately}
                  onChange={(ev) => setEditor({ ...editor, startImmediately: ev.target.checked })}
                />
                Start the moment the text arrives
              </label>
              <p className="mt-1 pl-6 text-[11px] text-parchment/40">
                Normally a workflow begins at the next check, up to about a minute after the
                text. Turn this on for a lead source that takes the lead back if nobody
                responds fast, so the first step starts within seconds instead. Leave it off
                otherwise: for everything else a minute makes no difference.
              </p>
            </div>
          )}
          <label className="flex items-center gap-2 text-sm text-parchment/70">
            <input
              type="checkbox"
              checked={editor.captureStepScreenshots}
              onChange={(ev) =>
                setEditor({ ...editor, captureStepScreenshots: ev.target.checked })
              }
            />
            Capture screenshots of each browser step (for debugging failures)
          </label>
          {editor.debugLevel === "max" && (
            <p className="pl-6 text-[11px] text-parchment/40">
              Debug max is on. Only a verified platform admin can turn it on. This save keeps
              that window as it is.
            </p>
          )}
          <div>
            <label className="flex items-center gap-2 text-sm text-parchment/70">
              <input
                type="checkbox"
                checked={editor.stopOnResponse}
                onChange={(ev) =>
                  setEditor({
                    ...editor,
                    stopOnResponse: ev.target.checked,
                    pauseOnResponseDays: ev.target.checked ? null : editor.pauseOnResponseDays
                  })
                }
              />
              Stop for a contact when they reply
            </label>
            <p className="mt-1 pl-6 text-[11px] text-parchment/40">
              When the contact texts back, their pending runs of this flow end so the
              remaining follow-ups don&apos;t fire at someone who already answered. A step
              that&apos;s explicitly waiting for their reply still handles it.
            </p>
          </div>
          <div>
            <label className="flex items-center gap-2 text-sm text-parchment/70">
              <input
                type="checkbox"
                checked={editor.pauseOnResponseDays !== null}
                disabled={editor.stopOnResponse}
                onChange={(ev) =>
                  setEditor({
                    ...editor,
                    pauseOnResponseDays: ev.target.checked ? 5 : null
                  })
                }
              />
              Pause the follow-up for a few days when they reply
            </label>
            {editor.pauseOnResponseDays !== null && (
              <div className="mt-1 flex items-center gap-2 pl-6">
                <label className="text-[11px] text-parchment/40">Pause for</label>
                <input
                  type="number"
                  min={1}
                  max={30}
                  className={inputClass}
                  value={editor.pauseOnResponseDays}
                  onChange={(ev) =>
                    setEditor({
                      ...editor,
                      pauseOnResponseDays: Math.min(
                        30,
                        Math.max(1, Number(ev.target.value) || 5)
                      )
                    })
                  }
                />
                <span className="text-[11px] text-parchment/40">
                  days, then resume at the next step
                </span>
              </div>
            )}
            <p className="mt-1 pl-6 text-[11px] text-parchment/40">
              When the contact texts back, the remaining follow-ups wait instead of
              ending, then pick up where they left off. A reply during the pause
              extends it. Only signing up (or STOP) ends the sequence. Cannot be
              combined with stopping on reply above.
            </p>
          </div>
          <div>
            <label className="flex items-center gap-2 text-sm text-parchment/70">
              <input
                type="checkbox"
                checked={editor.allowReentry}
                onChange={(ev) => setEditor({ ...editor, allowReentry: ev.target.checked })}
              />
              Allow contacts to go through this flow more than once
            </label>
            <p className="mt-1 pl-6 text-[11px] text-parchment/40">
              Uncheck to enroll each contact at most once, a lead who already ran this
              flow won&apos;t be re-enrolled when it triggers for them again. Test runs
              never count.
            </p>
          </div>
          <div>
            <label className="flex items-center gap-2 text-sm text-parchment/70">
              <input
                type="checkbox"
                checked={editor.skipIfBooked}
                onChange={(ev) => setEditor({ ...editor, skipIfBooked: ev.target.checked })}
              />
              Skip sends to contacts who already have an appointment booked
            </label>
            <p className="mt-1 pl-6 text-[11px] text-parchment/40">
              Uncheck to still message people who already have an upcoming booking,
              for example a Black Friday send to current clients. Checked, a booked
              contact&apos;s lead-facing sends are skipped, or the run jumps to the
              appointment_booked goal when the flow has one.
            </p>
          </div>
          {editor.channel === "voice" && (
            <div>
              <label className="flex items-center gap-2 text-sm text-parchment/70">
                <input
                  type="checkbox"
                  checked={editor.starAlerts}
                  onChange={(ev) => setEditor({ ...editor, starAlerts: ev.target.checked })}
                />
                Frame this flow&apos;s alert texts in a row of asterisks
              </label>
              <p className="mt-1 pl-6 text-[11px] text-parchment/40">
                The texts this call routing sends (someone missed or answered the
                transfer, and the AI intake summary) arrive wrapped in **** so a live
                transfer stands out from routine messages. The wording doesn&apos;t
                change, only the framing.
              </p>
            </div>
          )}
          <div>
            <label className="flex items-center gap-2 text-sm text-parchment/70">
              <input
                type="checkbox"
                checked={editor.hideFromDigest}
                onChange={(ev) => setEditor({ ...editor, hideFromDigest: ev.target.checked })}
              />
              Leave this flow out of the daily summary email
            </label>
            <p className="mt-1 pl-6 text-[11px] text-parchment/40">
              Its runs won&apos;t be listed in your daily or weekly summary, and won&apos;t
              count toward the event total. Worth checking for a flow that runs on a
              schedule or watches a mailbox: dozens of identical lines bury the calls and
              texts you opened the email to read. The flow itself keeps running, and its
              alerts and run history are unchanged.
            </p>
          </div>
          <div>
            <label className="flex items-center gap-2 text-sm text-parchment/70">
              <input
                type="checkbox"
                checked={editor.agentInvocable}
                onChange={(ev) => setEditor({ ...editor, agentInvocable: ev.target.checked })}
              />
              Texting coworker may enroll customers in this flow
            </label>
            <p className="mt-1 pl-6 text-[11px] text-parchment/40">
              When a conversation clearly calls for it, your texting coworker can put the
              customer it&apos;s texting with into this flow (never anyone else, and never
              someone already in it). Leave unchecked to keep this flow owner-started only.
            </p>
          </div>
          <label className="flex items-center gap-2 text-sm text-parchment/70">
            <input
              type="checkbox"
              checked={editor.enabled}
              onChange={(ev) => setEditor({ ...editor, enabled: ev.target.checked })}
            />
            Enabled
          </label>
        </section>

        <div className="flex items-center justify-end gap-3">
          {editorDirty && !busy && (
            <span className="text-xs text-amber-300/80">Unsaved changes</span>
          )}
          <button
            onClick={save}
            disabled={busy}
            className="rounded-md bg-signal-teal px-4 py-2 text-sm font-semibold text-deep-ink hover:bg-signal-teal/90 disabled:opacity-50"
          >
            {busy ? "Saving…" : "Save AiFlow"}
          </button>
        </div>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {error && (
        <p className="rounded-md border border-spark-orange/40 bg-spark-orange/5 px-3 py-2 text-sm text-spark-orange">
          {error}
        </p>
      )}
      {saveNotice && (
        <p className="rounded-md border border-signal-teal/40 bg-signal-teal/5 px-3 py-2 text-sm text-signal-teal">
          {saveNotice}
        </p>
      )}
      <div className="flex items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {flows.length > 0 ? (
            <SortControl
              options={AIFLOW_SORT_OPTIONS}
              field={sort.field}
              dir={sort.dir}
              onChange={setSort}
              idPrefix="aiflow-sort"
            />
          ) : (
            <span />
          )}
        </div>
        <button
          onClick={() => {
            resetEditorMessages();
            const fresh = emptyEditor(businessTimezone);
            setEditor(fresh);
            // A pristine new flow isn't dirty until the owner types something.
            setEditorBaseline(JSON.stringify(fresh));
          }}
          className="inline-flex items-center gap-1 rounded-md bg-signal-teal px-3 py-2 text-sm font-semibold text-deep-ink hover:bg-signal-teal/90"
        >
          <Plus className="h-4 w-4" /> New AiFlow
        </button>
      </div>
      {metaPages.length > 0 && (
        <p className="text-xs text-parchment/50">
          Leads and comments carry the Page they came from. Each event includes the Page
          name and its label, so a flow can tell Pages apart, and a comment reply goes
          out from the Page the comment was left on. Open a Meta lead or comment flow
          to pin it to one Page.
        </p>
      )}
      {runNotice && (
        <p className="rounded-md border border-signal-teal/40 bg-signal-teal/5 px-3 py-2 text-sm text-signal-teal">
          {runNotice}
        </p>
      )}
      {/* Starter installers, driven by the live flow list so installs appear
          below immediately and deleting the starter re-offers the installer.
          Each is hidden once the user dismisses it; every starter stays
          available from Browse library either way. */}
      {!dismissedCards.has("aiflows.review_request") && (
        <ReviewRequestCard
          businessId={businessId}
          installedFlow={(() => {
            const row = flows.find((f) => f.name === REVIEW_STARTER_NAME);
            return row ? { id: row.id, enabled: row.enabled } : null;
          })()}
          onInstalled={async () => {
            await reload();
          }}
          onDismiss={() => dismissStarterCard("aiflows.review_request")}
          onEdit={(flowId) => {
            const row = flows.find((f) => f.id === flowId);
            if (!row) return;
            resetEditorMessages();
            const opened = editorFromRow(row, businessTimezone);
            setEditor(opened);
            setEditorBaseline(JSON.stringify(opened));
          }}
        />
      )}
      {!dismissedCards.has("aiflows.document_receipt") && (
        <DocumentReceiptCard
          businessId={businessId}
          installedFlow={(() => {
            const row = flows.find((f) => f.name === DOC_RECEIPT_STARTER_NAME);
            return row ? { id: row.id, enabled: row.enabled } : null;
          })()}
          onInstalled={async () => {
            await reload();
          }}
          onDismiss={() => dismissStarterCard("aiflows.document_receipt")}
          onEdit={(flowId) => {
            const row = flows.find((f) => f.id === flowId);
            if (!row) return;
            resetEditorMessages();
            const opened = editorFromRow(row, businessTimezone);
            setEditor(opened);
            setEditorBaseline(JSON.stringify(opened));
          }}
        />
      )}
      {!dismissedCards.has("aiflows.new_lead_intake") && (
        <NewLeadIntakeCard
          businessId={businessId}
          installedFlow={(() => {
            const row = flows.find((f) => f.name === NEW_LEAD_INTAKE_STARTER_NAME);
            return row ? { id: row.id, enabled: row.enabled } : null;
          })()}
          onInstalled={async () => {
            await reload();
          }}
          onDismiss={() => dismissStarterCard("aiflows.new_lead_intake")}
          onEdit={(flowId) => {
            const row = flows.find((f) => f.id === flowId);
            if (!row) return;
            resetEditorMessages();
            const opened = editorFromRow(row, businessTimezone);
            setEditor(opened);
            setEditorBaseline(JSON.stringify(opened));
          }}
        />
      )}
      {flows.length === 0 ? (
        <Card>
          <p className="py-6 text-center text-sm text-parchment/60">
            No AiFlows yet. Create one to automate a workflow: start it from a text, an email, a schedule, or run it on demand.
          </p>
        </Card>
      ) : (
        sortRows(flows, (row) => aiFlowSortValue(row, sort.field), sort.dir).map((row) => (
          <Card key={row.id} className="space-y-3">
            {/* Stacks on phones (full-width name, actions row below); the
                sm+ layout is byte-identical to the original single row. */}
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
              <div className="min-w-0">
                {/* items-start (not center): a long name wraps to a second
                    clamped line, and the pill + status times stay pinned to
                    the first line instead of floating mid-block. */}
                <div className="flex items-start gap-2">
                  <Link
                    href={`/dashboard/aiflows/${row.id}`}
                    title={row.name}
                    className="min-w-0 break-words font-semibold text-parchment line-clamp-2 hover:text-signal-teal hover:underline"
                  >
                    {row.name}
                  </Link>
                  <FlowEnabledStatusPill
                    enabled={row.enabled}
                    webhookBlockedOnStarter={webhookFlowBlockedOnStarter(
                      row.definition,
                      webhooksEnabled
                    )}
                  />
                  {/* Status times: when the flow last fired, and how long the
                      current on/off state has held (toggle time; falls back to
                      created_at when never toggled). Client-mounted only (see
                      clockMounted) and hidden on narrow screens so the name
                      keeps room. */}
                  {clockMounted && (
                    <span className="mt-1 hidden shrink-0 whitespace-nowrap text-[10px] text-parchment/40 sm:inline">
                      last triggered {shortWhen(row.last_run_at) ?? "never"} ·{" "}
                      {row.enabled ? "on" : "off"} since{" "}
                      {shortWhen(row.enabled_changed_at ?? row.created_at)}
                    </span>
                  )}
                </div>
                <p
                  title={(() => {
                    const summary = friendlyFlowSummary(row.definition);
                    return calendarPausedCopy && flowHasCalendarTrigger(row.definition)
                      ? `${summary} ${calendarPausedCopy}`
                      : summary;
                  })()}
                  className="mt-1 text-xs text-parchment/50 line-clamp-2"
                >
                  {friendlyFlowSummary(row.definition)}
                  {calendarPausedCopy && flowHasCalendarTrigger(row.definition) ? (
                    <span className="block text-spark-orange/90">{calendarPausedCopy}</span>
                  ) : null}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-parchment/50 sm:shrink-0 sm:flex-nowrap">
                {/* Voice flows run on the real-time call path; the /run API rejects
                    them, so don't offer Run now (it would always error). */}
                {row.enabled && row.definition.trigger.channel !== "voice" && (
                  <button
                    onClick={() => {
                      setRunNotice(null);
                      setRunInput("");
                      setRunFor(runFor === row.id ? null : row.id);
                    }}
                    className="text-xs text-signal-teal hover:underline"
                  >
                    Run now
                  </button>
                )}
                {/* Test with a contact: works on DISABLED flows too (testing a
                    draft is the point); every side effect is simulated. */}
                {row.definition.trigger.channel !== "voice" && (
                  <button
                    onClick={() => {
                      setRunNotice(null);
                      setTestContact("");
                      setTestInput("");
                      setTestFor(testFor === row.id ? null : row.id);
                    }}
                    className="text-xs text-signal-teal hover:underline"
                  >
                    Test
                  </button>
                )}
                {/* Outbound voice flows are started on demand here, the call is
                    placed and metered by telnyx-voice-originate. */}
                {row.enabled &&
                  outboundAiCallsEnabled &&
                  row.definition.trigger.channel === "voice" &&
                  row.definition.trigger.direction === "outbound" && (
                    <button
                      onClick={() => {
                        setRunNotice(null);
                        setCallTo("");
                        setCallFor(callFor === row.id ? null : row.id);
                      }}
                      className="text-xs text-signal-teal hover:underline"
                    >
                      Place call
                    </button>
                  )}
                <button onClick={() => toggleEnabled(row)} className="text-xs hover:text-parchment">
                  {row.enabled ? "Disable" : "Enable"}
                </button>
                <button
                  onClick={() => {
                    resetEditorMessages();
                    const opened = editorFromRow(row, businessTimezone);
                    setEditor(opened);
                    // Opening a saved flow starts clean; edits make it dirty.
                    setEditorBaseline(JSON.stringify(opened));
                  }}
                  aria-label="Edit"
                >
                  <Pencil className="h-4 w-4 hover:text-signal-teal" />
                </button>
                <button
                  onClick={() => duplicateFlow(row)}
                  aria-label="Duplicate AiFlow"
                  title="Duplicate AiFlow"
                  disabled={busy}
                >
                  <Copy className="h-4 w-4 hover:text-signal-teal" />
                </button>
                <button onClick={() => remove(row.id, row.name)} aria-label="Delete" disabled={busy}>
                  <Trash2 className="h-4 w-4 hover:text-spark-orange" />
                </button>
              </div>
            </div>
            {runFor === row.id && (
              <div className="flex items-center gap-2 border-t border-parchment/10 pt-3">
                <input
                  className={inputClass}
                  value={runInput}
                  onChange={(ev) => setRunInput(ev.target.value)}
                  placeholder="Optional input: paste a link or message text for {{trigger.url}} / {{trigger.windowText}}"
                />
                <button
                  onClick={() => runNow(row)}
                  disabled={busy}
                  className="shrink-0 rounded-md bg-spark-orange px-3 py-2 text-sm font-semibold text-deep-ink hover:bg-spark-orange/90 disabled:opacity-50"
                >
                  {busy ? "Starting…" : "Start run"}
                </button>
              </div>
            )}
            {testFor === row.id && (
              <div className="space-y-2 border-t border-parchment/10 pt-3">
                <div className="flex items-center gap-2">
                  <input
                    className={inputClass}
                    value={testContact}
                    onChange={(ev) => setTestContact(ev.target.value)}
                    placeholder="Contact phone to test as (E.164, e.g. +16025551234)"
                  />
                  <input
                    className={inputClass}
                    value={testInput}
                    onChange={(ev) => setTestInput(ev.target.value)}
                    placeholder="Optional sample message text"
                  />
                  <button
                    onClick={() => testRun(row)}
                    disabled={busy || !testContact.trim()}
                    className="shrink-0 rounded-md bg-signal-teal px-3 py-2 text-sm font-semibold text-deep-ink hover:bg-signal-teal/90 disabled:opacity-50"
                  >
                    {busy ? "Starting…" : "Start test"}
                  </button>
                </div>
                <p className="text-[11px] text-parchment/40">
                  A test run plays the whole flow through instantly with NOTHING actually
                  sent, texts, emails, team offers, and contact updates are recorded as &quot;what
                  would have happened&quot; on the runs page. The contact must exist on your
                  Contacts page.
                </p>
              </div>
            )}
            {callFor === row.id && (
              <div className="flex items-center gap-2 border-t border-parchment/10 pt-3">
                <input
                  className={inputClass}
                  value={callTo}
                  onChange={(ev) => setCallTo(ev.target.value)}
                  placeholder="Number to call (leave blank to use the flow's default)"
                />
                <button
                  onClick={() => placeCall(row)}
                  disabled={busy}
                  className="shrink-0 rounded-md bg-spark-orange px-3 py-2 text-sm font-semibold text-deep-ink hover:bg-spark-orange/90 disabled:opacity-50"
                >
                  {busy ? "Calling…" : "Place call"}
                </button>
              </div>
            )}
          </Card>
        ))
      )}
    </div>
  );
}

/**
 * "From" mailbox picker shared by send_email and the send_sms quiet-hours
 * fallback: "" = the business's own AI coworker mailbox, otherwise a
 * workspace_oauth_connections.id (send as the owner's connected mailbox).
 * A stored id that no longer resolves to a connection is still shown (as
 * "connected mailbox (disconnected?)") so saving doesn't silently reset it.
 */
function FromMailboxSelect({
  value,
  onChange,
  emailConns
}: {
  value: string;
  onChange: (connectionId: string | undefined) => void;
  emailConns: EmailConnectionOption[];
}) {
  return (
    <div>
      <label className={labelClass}>From</label>
      <select
        className={inputClass}
        value={value}
        onChange={(ev) => onChange(ev.target.value || undefined)}
      >
        <option value="">Your AI coworker&apos;s email</option>
        {value && !emailConns.some((c) => c.id === value) && (
          <option value={value}>connected mailbox (disconnected?)</option>
        )}
        {emailConns.map((c) => (
          <option key={c.id} value={c.id}>
            {c.label}
          </option>
        ))}
      </select>
      <p className="mt-1 text-[11px] text-parchment/40">
        Connect another mailbox under Settings → Integrations to see it here.
      </p>
    </div>
  );
}

/** Cap mirrors the schema's `.max(10)` on each of cc/bcc. */
const MAX_CC_BCC = 10;

/**
 * A cc/bcc editor: a comma-separated text input backed by a string[] plus an
 * "Add employee" dropdown that appends a roster member's email. Stores
 * `undefined` (not []) when empty so the schema strips the optional field.
 */
function RecipientListField({
  label,
  value,
  onChange,
  employees
}: {
  label: string;
  value: string[] | undefined;
  onChange: (list: string[] | undefined) => void;
  employees: EmployeeEmailOption[];
}) {
  const current = value ?? [];
  const commit = (list: string[]) => onChange(list.length > 0 ? list.slice(0, MAX_CC_BCC) : undefined);
  const addEmployee = (email: string) => {
    if (!email || current.some((e) => e.toLowerCase() === email.toLowerCase())) return;
    commit([...current, email]);
  };
  // Roster members not already in this list, so the picker never re-adds a dupe.
  const available = employees.filter(
    (m) => !current.some((e) => e.toLowerCase() === m.email.toLowerCase())
  );
  return (
    <div>
      <label className={labelClass}>{label}</label>
      <input
        className={inputClass}
        value={current.join(", ")}
        onChange={(e) =>
          commit(
            e.target.value
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s.length > 0)
          )
        }
      />
      {available.length > 0 && (
        <select
          className={`${inputClass} mt-1`}
          value=""
          onChange={(e) => {
            addEmployee(e.target.value);
            e.target.value = "";
          }}
        >
          <option value="">Add employee…</option>
          {available.map((m) => (
            <option key={m.email} value={m.email}>
              {m.name ? `${m.name}: ${m.email}` : m.email}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

/**
 * "Variables you can use", placeholder discoverability for the step editor.
 * The scope math (trigger fields per channel, earlier-step vars, name-part
 * variants) lives in src/lib/ai-flows/variables-palette.ts under the
 * coverage gate; this renders the chips and copies a clicked placeholder to
 * the clipboard for pasting into any template field.
 */
function VariablesPalette({
  steps,
  stepId,
  channels
}: {
  steps: FlowStep[];
  stepId: string;
  channels: string[];
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const groups = variablesPaletteGroups({ steps, stepId, channels });
  const copy = (placeholder: string) => {
    try {
      void navigator.clipboard.writeText(placeholder);
      setCopied(placeholder);
      window.setTimeout(() => setCopied((c) => (c === placeholder ? null : c)), 1200);
    } catch {
      /* clipboard blocked, the chip still shows the exact placeholder to retype */
    }
  };
  const chip = (text: string, key: string, hint?: string) => (
    <button
      key={key}
      type="button"
      onClick={() => copy(text)}
      title={hint ? `${hint}, click to copy` : "Click to copy"}
      className="rounded border border-parchment/15 bg-deep-ink/40 px-1.5 py-0.5 font-mono text-[10px] text-parchment/70 hover:border-signal-teal/60 hover:text-parchment"
    >
      {copied === text ? "Copied!" : text}
    </button>
  );
  const section = (title: string, entries: VariablePaletteEntry[], empty?: string) =>
    entries.length === 0 && !empty ? null : (
      <div className="space-y-1">
        <p className="text-[10px] uppercase tracking-wider text-parchment/30">{title}</p>
        {entries.length === 0 ? (
          <p className="text-[10px] text-parchment/35">{empty}</p>
        ) : (
          <div className="flex flex-wrap gap-1">
            {entries.flatMap((e) => [
              chip(e.placeholder, e.placeholder, e.hint),
              ...(e.nameParts
                ? [
                    chip(e.nameParts.first, e.nameParts.first, "first name only"),
                    chip(e.nameParts.last, e.nameParts.last, "last name only")
                  ]
                : [])
            ])}
          </div>
        )}
      </div>
    );
  return (
    <div className="rounded-md border border-parchment/10 bg-deep-ink/30 p-2 space-y-2">
      <p className="text-[11px] text-parchment/50">
        Variables you can use in this step&apos;s text fields, click one to copy it, then paste it
        where the value should appear.
      </p>
      {section("From the trigger", groups.trigger)}
      {section(
        "From earlier steps",
        groups.earlier,
        'No variables yet, add a "read details" step above this one to capture things like the lead\'s name and phone.'
      )}
      {section("Always available", groups.always)}
    </div>
  );
}

function StepFields({
  businessId,
  step,
  index,
  patchStep,
  earlierStepIds,
  emailConns,
  employees,
  people,
  documents,
  agents,
  tables,
  examples,
  suggestVars,
  timezoneInput
}: {
  /** Owner's business, for the browse-step page picker's probe call. */
  businessId: string;
  step: FlowStep;
  index: number;
  patchStep: (index: number, patch: Record<string, unknown>) => void;
  /**
   * The variables palette's in-scope placeholders for THIS step, for the
   * demonstration panel's suggest call (map typed literals to variables).
   * Computed at the call site, which owns the whole flow and its channels.
   */
  suggestVars: string[];
  /**
   * Ids of the steps BEFORE this one, for approval_gate's redraft picker. A
   * gate re-runs from its target, so pointing forward would skip the work it
   * is meant to redo.
   */
  earlierStepIds: string[];
  emailConns: EmailConnectionOption[];
  employees: EmployeeEmailOption[];
  /** Saved employees + contacts for the dynamic-number pickers. */
  people: PickerPerson[];
  /** Client-shareable business documents for the share_document picker. */
  documents: DocumentOption[];
  /** Saved agents for the run_agent picker. */
  agents: AgentOption[];
  /** Business custom tables for the add_table_row picker. */
  tables: CustomTableOption[];
  examples: AiFlowExampleCopy;
  /** Business zone, then this flow's time window. Used only when a window is turned on. */
  timezoneInput: FlowEditorTimezoneInput;
}) {
  if (step.type === "extract_url") {
    return (
      <Field
        label="Save the link as"
        value={step.saveAs}
        onChange={(v) => patchStep(index, { saveAs: v })}
        help="A short name for the link so later steps can reuse it (e.g. lead_url)."
      />
    );
  }
  if (step.type === "browse_extract") {
    const fields = step.fields ?? [];
    const links = step.extractLinks ?? [];
    return (
      <div className="space-y-2">
        <Field
          label="Which saved link to open"
          value={step.urlVar ?? ""}
          onChange={(v) => patchStep(index, { urlVar: v.trim() ? v.trim() : undefined })}
          help="The name of a link an earlier step saved (e.g. lead_url). Leave blank to open the fixed page URL below instead."
        />
        <Field
          label="Fixed page URL (optional)"
          value={step.url ?? ""}
          onChange={(v) => patchStep(index, { url: v.trim() ? v.trim() : undefined })}
          help="A known page to open when no saved link is set, e.g. https://example.com/today. When both are set, the saved link wins and this is the fallback."
        />
        <AlreadyDoneMarkers
          stopValue={step.skipWhenText ?? ""}
          continueValue={step.continueWhenText ?? ""}
          onChangeStop={(v) => patchStep(index, { skipWhenText: v })}
          onChangeContinue={(v) => patchStep(index, { continueWhenText: v })}
          trigger="If the page carries one of these phrases, we stop trying to read it."
          stopExample="already claimed"
          stopMeaning="There is nothing left to read here, and nothing later in the flow can use it."
          continueExample="details pending"
          continueMeaning="The page just is not ready yet, so a later step can try again."
        />
        <ForceWhenTextEditor
          key={step.id}
          value={step.forceWhenText}
          onChange={(forceWhenText) => patchStep(index, { forceWhenText })}
        />
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.fillOnlyEmpty === true}
            onChange={(ev) =>
              patchStep(index, { fillOnlyEmpty: ev.target.checked ? true : undefined })
            }
          />
          Only fill in details that earlier steps left empty
        </label>
        <p className="text-[11px] text-parchment/40">
          Turn this on when you are re-opening a page to look for details that were not there
          the first time, so a page that is still blank cannot erase what you already have.
        </p>
        <FailWhenBlankField
          value={step.failWhenBlank}
          onChange={(failWhenBlank) => patchStep(index, { failWhenBlank })}
        />
        <label className={labelClass}>Fields to extract</label>
        {fields.map((f, fi) => (
          <div key={fi} className="flex gap-2">
            <input
              className={inputClass}
              value={f.name}
              placeholder={examples.contactVar}
              onChange={(ev) =>
                patchStep(index, {
                  fields: fields.map((x, xi) =>
                    xi === fi ? { ...x, name: ev.target.value } : x
                  )
                })
              }
            />
            <input
              className={inputClass}
              value={f.description ?? ""}
              placeholder="description (optional)"
              onChange={(ev) =>
                patchStep(index, {
                  fields: fields.map((x, xi) =>
                    xi === fi ? { ...x, description: ev.target.value } : x
                  )
                })
              }
            />
            <button
              onClick={() =>
                patchStep(index, {
                  // Drop the key entirely when the last field is removed so an
                  // empty array doesn't trip the schema's min(1)-when-present
                  // (a links-only browse_extract is valid).
                  fields: fields.length === 1 ? undefined : fields.filter((_, xi) => xi !== fi)
                })
              }
              className="text-xs text-parchment/40 hover:text-rust"
              aria-label="Remove field"
            >
              ✕
            </button>
          </div>
        ))}
        <AddFieldButton
          count={fields.length}
          onAdd={() => patchStep(index, { fields: [...fields, { name: "", description: "" }] })}
        />
        <label className={labelClass}>Links to capture (by button text)</label>
        {links.map((l, li) => (
          <div key={li} className="flex gap-2">
            <input
              className={inputClass}
              value={l.name}
              placeholder="claim_link"
              onChange={(ev) =>
                patchStep(index, {
                  extractLinks: links.map((x, xi) =>
                    xi === li ? { ...x, name: ev.target.value } : x
                  )
                })
              }
            />
            <input
              className={inputClass}
              value={l.matchText}
              placeholder="button text, e.g. Call me to claim referral"
              onChange={(ev) =>
                patchStep(index, {
                  extractLinks: links.map((x, xi) =>
                    xi === li ? { ...x, matchText: ev.target.value } : x
                  )
                })
              }
            />
            <button
              onClick={() =>
                patchStep(index, {
                  // Drop the key entirely when the last link is removed so an
                  // empty array doesn't trip the schema's min(1)-when-present.
                  extractLinks:
                    links.length === 1 ? undefined : links.filter((_, xi) => xi !== li)
                })
              }
              className="text-xs text-parchment/40 hover:text-rust"
              aria-label="Remove link"
            >
              ✕
            </button>
          </div>
        ))}
        <button
          onClick={() => patchStep(index, { extractLinks: [...links, { name: "", matchText: "" }] })}
          className="text-xs text-signal-teal hover:underline"
        >
          + link
        </button>
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.screenshot ?? false}
            onChange={(ev) =>
              // Optional: round-trip false as undefined so it's dropped on save.
              patchStep(index, { screenshot: ev.target.checked ? true : undefined })
            }
          />
          Capture a screenshot of the page
        </label>
        <BrowseScreenshotNameFields step={step} index={index} patchStep={patchStep} />
      </div>
    );
  }
  if (step.type === "extract_text") {
    return (
      <div className="space-y-2">
        <p className="text-xs text-parchment/50">
          Reads these details straight from the incoming message - no link needed.
        </p>
        <label className={labelClass}>Fields to extract</label>
        {step.fields.map((f, fi) => (
          <div key={fi} className="flex gap-2">
            <input
              className={inputClass}
              value={f.name}
              placeholder={examples.contactVar}
              onChange={(ev) =>
                patchStep(index, {
                  fields: step.fields.map((x, xi) =>
                    xi === fi ? { ...x, name: ev.target.value } : x
                  )
                })
              }
            />
            <input
              className={inputClass}
              value={f.description ?? ""}
              placeholder="description (optional)"
              onChange={(ev) =>
                patchStep(index, {
                  fields: step.fields.map((x, xi) =>
                    xi === fi ? { ...x, description: ev.target.value } : x
                  )
                })
              }
            />
          </div>
        ))}
        <AddFieldButton
          count={step.fields.length}
          onAdd={() =>
            patchStep(index, { fields: [...step.fields, { name: "", description: "" }] })
          }
        />
      </div>
    );
  }
  if (step.type === "doc_extract") {
    return (
      <div className="space-y-2">
        <p className="text-xs text-parchment/50">
          Reads these details out of the document attached to the triggering email
          (PDFs included). If the email carries no document, the step is skipped.
        </p>
        <Field
          label="Document to read (template; empty = the triggering email's attachment)"
          value={step.sourceTemplate ?? ""}
          onChange={(v) =>
            patchStep(index, { sourceTemplate: v.trim() ? v : undefined })
          }
          help="Usually left empty ({{trigger.document}})."
        />
        <label className={labelClass}>Fields to extract</label>
        {step.fields.map((f, fi) => (
          <div key={fi} className="flex gap-2">
            <input
              className={inputClass}
              value={f.name}
              placeholder="renewal_date"
              onChange={(ev) =>
                patchStep(index, {
                  fields: step.fields.map((x, xi) =>
                    xi === fi ? { ...x, name: ev.target.value } : x
                  )
                })
              }
            />
            <input
              className={inputClass}
              value={f.description ?? ""}
              placeholder="description (optional)"
              onChange={(ev) =>
                patchStep(index, {
                  fields: step.fields.map((x, xi) =>
                    xi === fi ? { ...x, description: ev.target.value } : x
                  )
                })
              }
            />
          </div>
        ))}
        <AddFieldButton
          count={step.fields.length}
          onAdd={() =>
            patchStep(index, { fields: [...step.fields, { name: "", description: "" }] })
          }
        />
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.fileAs !== undefined}
            onChange={(ev) =>
              patchStep(index, {
                fileAs: ev.target.checked
                  ? { titleTemplate: "{{trigger.document_name}}", audience: "staff" }
                  : undefined
              })
            }
          />
          Also file the document into your Documents (searchable + shareable)
        </label>
        {step.fileAs !== undefined && (
          <div className="pl-6 space-y-2">
            <Field
              label="Document title"
              value={step.fileAs.titleTemplate}
              onChange={(v) => patchStep(index, { fileAs: { ...step.fileAs, titleTemplate: v } })}
              help="Templates work, e.g. Renewal, {{vars.customer_name}}."
            />
            <div>
              <label className={labelClass}>Who can it answer for</label>
              <select
                className={inputClass}
                value={step.fileAs.audience ?? "staff"}
                onChange={(ev) =>
                  patchStep(index, {
                    fileAs: {
                      ...step.fileAs,
                      audience: ev.target.value as "clients" | "staff" | "both"
                    }
                  })
                }
              >
                <option value="staff">Staff only (back-office paperwork)</option>
                <option value="clients">Clients only</option>
                <option value="both">Clients and staff</option>
              </select>
            </div>
            <Field
              label="Link to the contact whose phone is in (optional)"
              value={step.fileAs.contactPhoneVar ?? ""}
              onChange={(v) =>
                patchStep(index, {
                  fileAs: { ...step.fileAs, contactPhoneVar: v.trim() ? v.trim() : undefined }
                })
              }
              help="A variable name, from an earlier step (e.g. lead_phone) or one of this step's own fields. The filed document becomes a record on that contact."
            />
            <label className="flex items-center gap-2 text-xs text-parchment/70">
              <input
                type="checkbox"
                checked={step.fileAs.recordFieldsFromExtraction === true}
                onChange={(ev) =>
                  patchStep(index, {
                    fileAs: {
                      ...step.fileAs,
                      recordFieldsFromExtraction: ev.target.checked ? true : undefined
                    }
                  })
                }
              />
              Save the extracted fields onto the record (carrier, premium, …)
            </label>
            <div>
              <label className={labelClass}>Renewal date from field (optional)</label>
              <select
                className={inputClass}
                value={step.fileAs.renewalDateField ?? ""}
                onChange={(ev) =>
                  patchStep(index, {
                    fileAs: {
                      ...step.fileAs,
                      renewalDateField: ev.target.value ? ev.target.value : undefined
                    }
                  })
                }
              >
                <option value="">not set</option>
                {step.fields
                  .filter((f) => f.name.trim())
                  .map((f) => (
                    <option key={f.name} value={f.name}>
                      {f.name}
                    </option>
                  ))}
              </select>
              <p className="mt-1 text-[11px] text-parchment/40">
                Sets the record&apos;s renewal date from that extracted field, so your renewal
                reminders fire ahead of it.
              </p>
            </div>
          </div>
        )}
      </div>
    );
  }
  if (step.type === "email_extract") {
    return (
      <div className="space-y-2">
        <p className="text-xs text-parchment/50">
          Reads a recent email from a connected mailbox and pulls these details out
          of it - handy as a fallback when a web page was slow or empty.
        </p>
        <Field
          label="Mailbox connection ID"
          value={step.connectionId}
          onChange={(v) => patchStep(index, { connectionId: v })}
        />
        <Field
          label="From contains (sender filter, optional)"
          value={step.fromContains ?? ""}
          onChange={(v) => patchStep(index, { fromContains: v || undefined })}
        />
        <Field
          label="Subject must name this first name anywhere (whole word, optional)"
          value={step.subjectFirstName ?? ""}
          onChange={(v) =>
            patchStep(index, { subjectFirstName: v.trim() ? v.trim() : undefined })
          }
        />
        <Field
          label="Match terms (one per line; the email must contain ALL of them)"
          value={(step.matchTemplates ?? []).join("\n")}
          onChange={(v) => {
            const terms = v
              .split("\n")
              .map((t) => t.trim())
              .filter((t) => t.length > 0);
            patchStep(index, { matchTemplates: terms.length > 0 ? terms : undefined });
          }}
          textarea
        />
        <Field
          label="Look back (minutes)"
          value={String(step.lookbackMinutes ?? 60)}
          onChange={(v) => {
            const n = Number(v);
            patchStep(index, { lookbackMinutes: Number.isFinite(n) && n > 0 ? n : undefined });
          }}
        />
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.fillOnlyEmpty !== false}
            onChange={(ev) => patchStep(index, { fillOnlyEmpty: ev.target.checked })}
          />
          Only fill in details that earlier steps left empty (recommended)
        </label>
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.continueOnFailure === true}
            onChange={(ev) =>
              patchStep(index, { continueOnFailure: ev.target.checked ? true : undefined })
            }
          />
          Keep going if the mailbox read fails, so a later offer still goes out
        </label>
        <NoMatchVarsField
          key={step.id}
          value={step.noMatchVars}
          onChange={(v) => patchStep(index, { noMatchVars: v })}
        />
        <label className={labelClass}>Fields to extract</label>
        {step.fields.map((f, fi) => (
          <div key={fi} className="flex gap-2">
            <input
              className={inputClass}
              value={f.name}
              placeholder={examples.contactVar}
              onChange={(ev) =>
                patchStep(index, {
                  fields: step.fields.map((x, xi) =>
                    xi === fi ? { ...x, name: ev.target.value } : x
                  )
                })
              }
            />
            <input
              className={inputClass}
              value={f.description ?? ""}
              placeholder="description (optional)"
              onChange={(ev) =>
                patchStep(index, {
                  fields: step.fields.map((x, xi) =>
                    xi === fi ? { ...x, description: ev.target.value } : x
                  )
                })
              }
            />
          </div>
        ))}
        <AddFieldButton
          count={step.fields.length}
          onAdd={() =>
            patchStep(index, { fields: [...step.fields, { name: "", description: "" }] })
          }
        />
      </div>
    );
  }
  if (step.type === "send_sms") {
    const qh = step.quietHours;
    return (
      <div className="space-y-2">
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={Boolean(step.replyToGroup)}
            onChange={(ev) =>
              // Group reply is its own recipient source, clear any prior
              // `to`/`toAgentName`/`toRef` so the "exactly one recipient" rule
              // passes on save (those fields are hidden while group reply is on).
              patchStep(
                index,
                ev.target.checked
                  ? {
                      replyToGroup: true,
                      to: undefined,
                      toAgentName: undefined,
                      toAgentNameVar: undefined,
                      toRef: undefined
                    }
                  : { replyToGroup: undefined }
              )
            }
          />
          Reply into the group text (everyone on the thread except your number)
        </label>
        {!step.replyToGroup &&
          (step.toRef ? (
            // Saved-contact recipient: the person's LIVE number is resolved at
            // send time (renumbers/merges propagate automatically).
            <ContactRefPicker
              label="Recipient (saved contact: live number)"
              textValue=""
              refValue={step.toRef}
              people={people}
              onChangeText={() => patchStep(index, { toRef: undefined })}
              onChangeRef={(ref) =>
                patchStep(index, {
                  toRef: ref,
                  to: undefined,
                  toAgentName: undefined,
                  toAgentNameVar: undefined
                })
              }
            />
          ) : (
            <>
              {/* Recipient is phone OR team-member (typed or from a variable)
                  OR saved contact, never more than one. Hide the other
                  controls once one is chosen; but if several text fields are
                  somehow set (invalid imported/legacy data) keep them visible
                  so it can be corrected. */}
              {(!step.toAgentName && !step.toAgentNameVar) || Boolean(step.to) ? (
                <Field
                  label="Recipient (phone or {{vars.x}})"
                  value={step.to ?? ""}
                  onChange={(v) => patchStep(index, { to: v.trim() ? v : undefined })}
                />
              ) : null}
              {(!step.to && !step.toAgentNameVar) || Boolean(step.toAgentName) ? (
                <Field
                  label="Or send to a team member by name (resolves their phone; body can use {{agent.name}})"
                  value={step.toAgentName ?? ""}
                  onChange={(v) =>
                    patchStep(index, {
                      toAgentName: v.trim() ? v : undefined,
                      ...(v.trim() ? { toAgentNameVar: undefined } : {})
                    })
                  }
                />
              ) : null}
              {(!step.to && !step.toAgentName) || Boolean(step.toAgentNameVar) ? (
                <Field
                  label="Or send to the team member a variable names (e.g. claimed_agent)"
                  value={step.toAgentNameVar ?? ""}
                  onChange={(v) =>
                    patchStep(index, {
                      toAgentNameVar: v.trim() ? v : undefined,
                      ...(v.trim() ? { toAgentName: undefined } : {})
                    })
                  }
                  help='Use this to hand a lead off after a "Offer the lead to your team" step: claimed_agent names whoever claimed it. The value is matched to your active roster when the step runs, so it stays right as your team changes, and the message counts as an internal teammate text (never delayed by the lead&rsquo;s quiet hours, never filed as a customer). Empty or "none" (nobody claimed) skips the step.'
                />
              ) : null}
              {!step.to && !step.toAgentName && !step.toAgentNameVar && people.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const first = people[0];
                    patchStep(index, {
                      toRef: { source: first.source, id: first.id, label: first.name },
                      to: undefined,
                      toAgentName: undefined,
                      toAgentNameVar: undefined
                    });
                  }}
                  className="text-[11px] text-signal-teal hover:underline"
                >
                  Or pick a saved contact (live number)
                </button>
              )}
            </>
          ))}
        <Field label="Message" value={step.body} onChange={(v) => patchStep(index, { body: v })} textarea />
        <Field
          label='Attach image (variable from an earlier "Create an AI-generated image" step, optional)'
          value={step.mediaUrlVar ?? ""}
          onChange={(v) => patchStep(index, { mediaUrlVar: v.trim() ? v.trim() : undefined })}
          help="Sends the text as a picture message (MMS). If the image is missing at run time, the text still goes out on its own."
        />
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.attachScreenshot ?? false}
            onChange={(ev) =>
              patchStep(index, { attachScreenshot: ev.target.checked ? true : undefined })
            }
          />
          Attach the screenshot from an earlier browse step (sent as a picture message)
        </label>
        <AttachScreenshotsField
          value={step.attachScreenshots}
          onChange={(v) => patchStep(index, { attachScreenshots: v })}
        />
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={Boolean(step.ownerFacing)}
            onChange={(ev) =>
              patchStep(index, { ownerFacing: ev.target.checked ? true : undefined })
            }
          />
          This text goes to the owner, not a customer (skips the opt-out footer)
        </label>
        <p className="text-[11px] text-parchment/50">
          Only for owner alerts sent as a plain text (e.g. a hardcoded alert number the owner
          tables do not know). The footer is skipped only for recipients positively known to be
          internal; a non-lead consumer number still gets it. Never check this on a lead text.
        </p>
        <div className="rounded-md border border-parchment/10 bg-deep-ink/30 px-3 py-2 space-y-2">
          <label className="flex items-center gap-2 text-xs text-parchment/70">
            <input
              type="checkbox"
              checked={Boolean(qh)}
              onChange={(ev) =>
                patchStep(index, {
                  quietHours: ev.target.checked ? defaultEnabledQuietHours(timezoneInput) : undefined
                })
              }
            />
            Quiet hours
          </label>
          {qh && (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-2">
                <Field
                  label="Time zone"
                  value={qh.timezone}
                  onChange={(v) => patchStep(index, { quietHours: { ...qh, timezone: v } })}
                />
                <Field
                  label="No texts after"
                  value={qh.noSendAfter}
                  onChange={(v) => patchStep(index, { quietHours: { ...qh, noSendAfter: v } })}
                />
                <Field
                  label="Resume texting at"
                  value={qh.resumeAt}
                  onChange={(v) => patchStep(index, { quietHours: { ...qh, resumeAt: v } })}
                />
              </div>
              <Field
                label="After-hours email: variable holding the lead's email (optional; emailed right away while the text waits until morning)"
                value={qh.emailFallbackVar ?? ""}
                onChange={(v) =>
                  patchStep(index, {
                    quietHours: { ...qh, emailFallbackVar: v.trim() ? v.trim() : undefined }
                  })
                }
              />
              {qh.emailFallbackVar && (
                <>
                  <Field
                    label="Fallback email subject"
                    value={qh.emailSubject ?? ""}
                    onChange={(v) =>
                      patchStep(index, {
                        quietHours: { ...qh, emailSubject: v.trim() ? v : undefined }
                      })
                    }
                  />
                  <FromMailboxSelect
                    value={qh.emailFromConnectionId ?? ""}
                    onChange={(connectionId) =>
                      patchStep(index, {
                        quietHours: { ...qh, emailFromConnectionId: connectionId }
                      })
                    }
                    emailConns={emailConns}
                  />
                </>
              )}
            </div>
          )}
        </div>
        <LocationIdField
          value={step.locationId ?? ""}
          onChange={(v) => patchStep(index, { locationId: v.trim() ? v.trim() : undefined })}
        />
      </div>
    );
  }
  if (step.type === "send_whatsapp") {
    return (
      <div className="space-y-2">
        {step.toRef ? (
          <ContactRefPicker
            label="Recipient (saved contact: live number)"
            textValue=""
            refValue={step.toRef}
            people={people}
            onChangeText={() => patchStep(index, { toRef: undefined })}
            onChangeRef={(ref) =>
              patchStep(index, {
                toRef: ref,
                to: undefined,
                toAgentName: undefined,
                toAgentNameVar: undefined
              })
            }
          />
        ) : (
          <>
            {(!step.toAgentName && !step.toAgentNameVar) || Boolean(step.to) ? (
              <Field
                label="Recipient (phone or {{vars.x}})"
                value={step.to ?? ""}
                onChange={(v) => patchStep(index, { to: v.trim() ? v : undefined })}
              />
            ) : null}
            {(!step.to && !step.toAgentNameVar) || Boolean(step.toAgentName) ? (
              <Field
                label="Or send to a team member by name (resolves their phone; body can use {{agent.name}})"
                value={step.toAgentName ?? ""}
                onChange={(v) =>
                  patchStep(index, {
                    toAgentName: v.trim() ? v : undefined,
                    ...(v.trim() ? { toAgentNameVar: undefined } : {})
                  })
                }
              />
            ) : null}
            {(!step.to && !step.toAgentName) || Boolean(step.toAgentNameVar) ? (
              <Field
                label="Or send to the team member a variable names (e.g. claimed_agent)"
                value={step.toAgentNameVar ?? ""}
                onChange={(v) =>
                  patchStep(index, {
                    toAgentNameVar: v.trim() ? v : undefined,
                    ...(v.trim() ? { toAgentName: undefined } : {})
                  })
                }
                help='Matched to your active roster when the step runs, so a hand-off stays right as your team changes. Empty or "none" skips the step.'
              />
            ) : null}
            {!step.to && !step.toAgentName && !step.toAgentNameVar && people.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  const first = people[0];
                  patchStep(index, {
                    toRef: { source: first.source, id: first.id, label: first.name },
                    to: undefined,
                    toAgentName: undefined,
                    toAgentNameVar: undefined
                  });
                }}
                className="text-[11px] text-signal-teal hover:underline"
              >
                Or pick a saved contact (live number)
              </button>
            )}
          </>
        )}
        <Field label="Message" value={step.body} onChange={(v) => patchStep(index, { body: v })} textarea />
        <p className="text-[11px] text-parchment/40">
          Sends from your connected WhatsApp Business number. If the person hasn&apos;t
          messaged you within 24 hours, the message goes out through an approved
          template (Meta bills per template message); if the template is still in
          review, the step is skipped with a note.
        </p>
      </div>
    );
  }
  if (step.type === "reply_to_comment") {
    return (
      <div className="space-y-2">
        <label className={labelClass}>How to reply</label>
        <div className="flex flex-wrap gap-2">
          {(["public", "private"] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => patchStep(index, { replyMode: m })}
              className={`rounded-md border px-2 py-1 text-xs ${
                step.replyMode === m
                  ? "border-signal-teal text-signal-teal"
                  : "border-parchment/15 text-parchment/60 hover:border-parchment/40"
              }`}
            >
              {m === "public" ? "Publicly, on the comment" : "Privately, in their inbox"}
            </button>
          ))}
        </div>
        <Field
          label="Reply"
          value={step.body}
          onChange={(v) => patchStep(index, { body: v })}
          textarea
        />
        <Field
          label="Which comment (leave empty to answer the one that started this flow)"
          value={step.commentId ?? ""}
          onChange={(v) => patchStep(index, { commentId: v.trim() ? v : undefined })}
          help="Defaults to {{trigger.comment_id}}, the comment that triggered the run."
        />
        <p className="text-[11px] text-parchment/40">
          {step.replyMode === "private"
            ? "Instagram allows only ONE private reply per comment, and only within 7 days of it (during the broadcast, for a Live). Past that, the step is skipped with a note rather than retried."
            : "Posts a reply on the comment thread, where everyone reading the post sees it."}
        </p>
        {step.replyMode === "public" ? (
          <p className="text-[11px] text-spark-orange/80">
            On Instagram this works today. On Facebook Pages it is waiting on approval from
            Meta, so a Facebook flow skips the public reply with a note instead of posting.
            Private replies work on both.
          </p>
        ) : null}
      </div>
    );
  }
  if (step.type === "send_email") {
    return (
      <div className="space-y-2">
        <Field
          label="Recipient email"
          value={step.to}
          onChange={(v) => patchStep(index, { to: v })}
        />
        <RecipientListField
          label="Cc (optional, comma-separated)"
          value={step.cc}
          onChange={(list) => patchStep(index, { cc: list })}
          employees={employees}
        />
        <RecipientListField
          label="Bcc (optional, comma-separated)"
          value={step.bcc}
          onChange={(list) => patchStep(index, { bcc: list })}
          employees={employees}
        />
        <FromMailboxSelect
          value={step.fromConnectionId ?? ""}
          onChange={(connectionId) => patchStep(index, { fromConnectionId: connectionId })}
          emailConns={emailConns}
        />
        <Field
          label={`Subject (e.g. ${examples.emailSubjectExample})`}
          value={step.subject}
          onChange={(v) => patchStep(index, { subject: v })}
        />
        <Field label="Body" value={step.body} onChange={(v) => patchStep(index, { body: v })} textarea />
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.attachScreenshot ?? false}
            onChange={(ev) =>
              patchStep(index, { attachScreenshot: ev.target.checked ? true : undefined })
            }
          />
          Attach the screenshot from an earlier browse step (AI coworker email only)
        </label>
        <AttachScreenshotsField
          value={step.attachScreenshots}
          onChange={(v) => patchStep(index, { attachScreenshots: v })}
        />
        <Field
          label="Attach a document (optional)"
          value={step.attachDocumentTemplate ?? ""}
          onChange={(v) => patchStep(index, { attachDocumentTemplate: v.trim() ? v : undefined })}
          help={
            'A document ref like business-docs:{{vars.summary_document_id}} (from a "Run an agent" ' +
            "step that saves its result as a document), or business-docs:<document id> for a fixed " +
            "library document. AI coworker email only, if the ref comes up empty the email still " +
            "sends, just without the attachment."
          }
        />
        <Field
          label="Reply on the triggering conversation (optional)"
          value={step.replyToEmailLogId ?? ""}
          onChange={(v) => patchStep(index, { replyToEmailLogId: v.trim() ? v : undefined })}
          help={
            "Use {{trigger.email_log_id}} to send this as a reply inside the original email thread " +
            "instead of starting a new conversation. Leave it empty and the email opens its own " +
            "thread, which is what happens today."
          }
        />
        <label className="flex items-start gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={step.brandedSignature === true}
            onChange={(ev) =>
              patchStep(index, { brandedSignature: ev.target.checked ? true : undefined })
            }
          />
          <span>
            Sign with the New Coworker signature
            <span className="block text-parchment/45">
              Adds the branded sign-off (logo, founder, phone) and sends the email in both
              plain text and HTML. This is the PLATFORM signature, so it only applies to New
              Coworker&apos;s own mail: on any other business the setting is ignored rather
              than putting our details under your From address.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={step.replyAll === false}
            onChange={(ev) => patchStep(index, { replyAll: ev.target.checked ? false : undefined })}
          />
          <span>
            Do not reply-all
            <span className="block text-parchment/45">
              A threaded reply normally also goes to everyone on the original, since an
              introduction puts the prospect there while the introducer sits in From. Tick this
              to answer only the address above, which is what you want when the flow sends
              separate, tailored emails to each person.
            </span>
          </span>
        </label>
      </div>
    );
  }
  if (step.type === "email_organize") {
    return (
      <div className="space-y-2">
        <div>
          <label className={labelClass}>Mailbox to organize</label>
          <select
            className={inputClass}
            value={step.connectionId ?? ""}
            onChange={(ev) =>
              patchStep(index, { connectionId: ev.target.value || undefined })
            }
          >
            <option value="">AI coworker mailbox (in-app folders and labels)</option>
            {(step.connectionId ?? "") &&
              !emailConns.some((c) => c.id === step.connectionId) && (
                <option value={step.connectionId}>connected mailbox (disconnected?)</option>
              )}
            {emailConns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[11px] text-parchment/40">
            Leave blank for the AI mailbox. Pick a connected Gmail/Outlook mailbox to
            organize there (Outlook needs a reconnect after Mail.ReadWrite is granted).
          </p>
        </div>
        <Field
          label="Message id template"
          value={step.messageIdTemplate ?? "{{trigger.message_id}}"}
          onChange={(v) =>
            patchStep(index, {
              messageIdTemplate: v.trim() && v.trim() !== "{{trigger.message_id}}" ? v : undefined
            })
          }
          help="Defaults to the triggering email's provider message id (messageIdTemplate)."
        />
        <Field
          label="Move to folder (optional)"
          value={step.moveToFolder ?? ""}
          onChange={(v) => patchStep(index, { moveToFolder: v.trim() ? v.trim() : undefined })}
          help="Gmail user label, Outlook folder display name, or AI-mailbox folder (moveToFolder)."
        />
        <Field
          label="Importance score 1-10 (optional)"
          value={step.importanceTemplate ?? ""}
          onChange={(v) =>
            patchStep(index, { importanceTemplate: v.trim() ? v.trim() : undefined })
          }
          help={
            "Usually a variable from an earlier step, e.g. {{vars.email_importance}} " +
            "(importanceTemplate). Sorts the Emails page and nothing else: it never " +
            "decides whether you get alerted, because a model's number is not steady " +
            "enough to trust with that. Anything that isn't a number scores nothing."
          }
        />
        <Field
          label="Add labels (optional, comma-separated)"
          value={(step.addLabels ?? []).join(", ")}
          onChange={(v) => {
            const addLabels = v
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            patchStep(index, { addLabels: addLabels.length ? addLabels : undefined });
          }}
          help="addLabels"
        />
        <Field
          label="Remove labels (optional, comma-separated)"
          value={(step.removeLabels ?? []).join(", ")}
          onChange={(v) => {
            const removeLabels = v
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            patchStep(index, { removeLabels: removeLabels.length ? removeLabels : undefined });
          }}
          help="removeLabels"
        />
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.archive ?? false}
            onChange={(ev) =>
              patchStep(index, {
                archive: ev.target.checked ? true : undefined,
                ...(ev.target.checked ? { unarchive: undefined } : {})
              })
            }
          />
          Archive
        </label>
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.star ?? false}
            onChange={(ev) =>
              patchStep(index, {
                star: ev.target.checked ? true : undefined,
                ...(ev.target.checked ? { unstar: undefined } : {})
              })
            }
          />
          Star (Gmail star / Outlook flag)
        </label>
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.unstar ?? false}
            onChange={(ev) =>
              patchStep(index, {
                unstar: ev.target.checked ? true : undefined,
                ...(ev.target.checked ? { star: undefined } : {})
              })
            }
          />
          Unstar
        </label>
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.trash ?? false}
            onChange={(ev) =>
              patchStep(index, {
                trash: ev.target.checked ? true : undefined,
                // Binning and restoring in one step is an authoring mistake,
                // so ticking this clears the two that undo it.
                ...(ev.target.checked ? { unarchive: undefined, markUnread: undefined } : {})
              })
            }
          />
          Move to trash (recoverable for 30 days)
        </label>
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.unarchive ?? false}
            onChange={(ev) =>
              patchStep(index, {
                unarchive: ev.target.checked ? true : undefined,
                ...(ev.target.checked ? { archive: undefined } : {})
              })
            }
          />
          Unarchive (return to Inbox)
        </label>
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.markRead ?? false}
            onChange={(ev) =>
              patchStep(index, {
                markRead: ev.target.checked ? true : undefined,
                ...(ev.target.checked ? { markUnread: undefined } : {})
              })
            }
          />
          Mark read
        </label>
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.markUnread ?? false}
            onChange={(ev) =>
              patchStep(index, {
                markUnread: ev.target.checked ? true : undefined,
                ...(ev.target.checked ? { markRead: undefined } : {})
              })
            }
          />
          Mark unread
        </label>
      </div>
    );
  }
  if (step.type === "approval_gate") {
    const modify = step.allowModify;
    // Only an EARLIER step is a sane rewind target: the gate re-runs from
    // there, so pointing forward would skip the work it is meant to redo.
    const earlier = earlierStepIds;
    return (
      <div className="space-y-2">
        <Field label="Approval prompt" value={step.prompt} onChange={(v) => patchStep(index, { prompt: v })} />
        <Field
          label="Steps this approval covers (optional, default 1)"
          value={step.guardsNextSteps ? String(step.guardsNextSteps) : ""}
          onChange={(v) => {
            const n = Number.parseInt(v.trim(), 10);
            patchStep(index, {
              guardsNextSteps: Number.isFinite(n) && n > 1 ? Math.min(n, 5) : undefined
            });
          }}
          help={
            "How many steps directly after this gate the approval decides. Leave empty for the " +
            "usual one. Set it to 2 when the gate fronts two sends, or replying \u201cskip\u201d " +
            "would skip only the first and the second would still go out unapproved."
          }
        />
        <div className="rounded-md border border-parchment/10 bg-deep-ink/30 px-3 py-2 space-y-2">
          <label className="flex items-center gap-2 text-xs text-parchment/70">
            <input
              type="checkbox"
              checked={Boolean(modify)}
              // Only block TURNING IT ON with no target. Disabling an already
              // checked box would trap the setting: reorder the gate to the
              // front of the flow and the owner could never switch it off.
              disabled={earlier.length === 0 && !modify}
              onChange={(ev) =>
                patchStep(index, {
                  allowModify: ev.target.checked ? { redraftStepId: earlier[earlier.length - 1] } : undefined
                })
              }
            />
            Let me reply with changes, not just a number
          </label>
          {modify && (
            <label className="block text-xs text-parchment/70">
              Redo this step with my changes
              <select
                className="mt-1 w-full rounded border border-parchment/15 bg-deep-ink px-2 py-1 text-sm text-parchment"
                value={modify.redraftStepId}
                onChange={(ev) =>
                  patchStep(index, { allowModify: { redraftStepId: ev.target.value } })
                }
              >
                {earlier.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-parchment/50">
                Texting back &quot;shorter, drop the second paragraph&quot; re-runs that step with
                what you said and asks again, instead of only accepting a number.
              </span>
            </label>
          )}
        </div>
      </div>
    );
  }
  if (step.type === "warm_call") {
    return (
      <div className="space-y-2">
        <Field
          label="Lead's phone is in"
          value={step.phoneVar}
          onChange={(v) => patchStep(index, { phoneVar: v })}
          help="The variable an earlier step saved, usually lead_phone."
        />
        <Field
          label="Lead's name is in"
          value={step.nameVar ?? ""}
          onChange={(v) => patchStep(index, { nameVar: v.trim() ? v.trim() : undefined })}
          help="Optional. Used in the offer and in the text sent if the lead does not answer."
        />
        <Field
          label="Offer text"
          value={step.offerTemplate ?? ""}
          onChange={(v) => patchStep(index, { offerTemplate: v.trim() ? v : undefined })}
          textarea
          help="Leave blank for: Reply 1 and I'll call you, then connect the lead."
        />
        <Field
          label="Minutes to reply 1"
          value={String(step.responseMinutes ?? 5)}
          onChange={(v) => {
            const n = Number(v);
            patchStep(index, {
              responseMinutes: Number.isFinite(n) && n >= 1 ? Math.min(Math.round(n), 1440) : 5
            });
          }}
        />
      </div>
    );
  }
  if (step.type === "notify_owner") {
    const cd = step.cooldown;
    return (
      <div className="space-y-2">
        <Field
          label="Owner message"
          value={step.message}
          onChange={(v) => patchStep(index, { message: v })}
          textarea
        />
        <div className="rounded-md border border-parchment/10 bg-deep-ink/30 px-3 py-2 space-y-2">
          <label className="flex items-center gap-2 text-xs text-parchment/70">
            <input
              type="checkbox"
              checked={Boolean(cd)}
              onChange={(ev) =>
                patchStep(index, {
                  cooldown: ev.target.checked
                    ? { key: "{{trigger.thread_id}}", minutes: 720 }
                    : undefined
                })
              }
            />
            Only text me once about the same thing
          </label>
          {cd && (
            <div className="flex flex-wrap gap-2">
              <Field
                label="What counts as the same thing"
                value={cd.key}
                onChange={(v) => patchStep(index, { cooldown: { ...cd, key: v } })}
                help="Use {{trigger.thread_id}} for one text per email conversation, so a reply on a thread you were already told about stays quiet. {{vars.lead_phone}} does the same per lead."
              />
              <Field
                label="Stay quiet for (minutes)"
                value={String(cd.minutes)}
                onChange={(v) => {
                  const n = Number(v);
                  patchStep(index, {
                    cooldown: {
                      ...cd,
                      minutes: Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), 10080) : 720
                    }
                  });
                }}
              />
            </div>
          )}
        </div>
      </div>
    );
  }
  if (step.type === "route_to_team") {
    const ow = step.offerWindow;
    const reminders = step.unclaimedReminders;
    return (
      <div className="space-y-2">
        <Field
          label="Agent offer SMS (use {{agent.name}} / {{offer.deadline}}, reply 1=claim / 2=pass)"
          value={step.offerTemplate}
          onChange={(v) => patchStep(index, { offerTemplate: v })}
          textarea
        />
        <Field
          label="Minutes to respond before escalating"
          value={String(step.responseMinutes ?? 10)}
          onChange={(v) => {
            const n = Number(v);
            patchStep(index, { responseMinutes: Number.isFinite(n) && n > 0 ? Math.round(n) : 10 });
          }}
        />
        <ContactRefPicker
          label={`Pin to one team member (optional; e.g. ${examples.pinExample})`}
          placeholder={examples.pinExample}
          textValue={step.agentName ?? ""}
          refValue={step.agentRef}
          people={people}
          employeesOnly
          onChangeText={(v) =>
            patchStep(index, {
              agentName: v.trim() ? v : undefined,
              ...(v.trim()
                ? {
                    agentNameVar: undefined,
                    agentNames: undefined,
                    broadcastAll: undefined,
                    teamTagTemplate: undefined
                  }
                : {})
            })
          }
          onChangeRef={(ref) =>
            patchStep(index, {
              agentRef: ref,
              agentName: undefined,
              agentNameVar: undefined,
              agentNames: undefined,
              broadcastAll: undefined,
              teamTagTemplate: undefined
            })
          }
          help="Picked employees resolve to their current number at send time."
        />
        <Field
          label="Or pin dynamically from a variable (optional; e.g. assigned_agent)"
          value={step.agentNameVar ?? ""}
          onChange={(v) => {
            const name = v.trim();
            patchStep(
              index,
              name
                ? {
                    agentNameVar: name,
                    agentName: undefined,
                    agentRef: undefined,
                    agentNames: undefined,
                    broadcastAll: undefined,
                    teamTagTemplate: undefined
                  }
                : { agentNameVar: undefined }
            );
          }}
          help='The variable&rsquo;s value (an extracted teammate name, e.g. from "I want Gabby to have this") is matched to your active roster at run time. Empty or "none" means no pin; a name that matches nobody sends the lead back to you.'
        />
        <div className="rounded-md border border-parchment/10 bg-deep-ink/30 px-3 py-2 space-y-2">
          <label className="flex items-center gap-2 text-xs text-parchment/70">
            <input
              type="checkbox"
              checked={Boolean(step.broadcastAll)}
              onChange={(ev) =>
                patchStep(
                  index,
                  ev.target.checked
                    ? {
                        broadcastAll: true,
                        agentName: undefined,
                        agentRef: undefined,
                        agentNameVar: undefined,
                        agentNames: undefined
                      }
                    : { broadcastAll: undefined }
                )
              }
            />
            Offer the WHOLE active roster at once (first &ldquo;1&rdquo; wins)
          </label>
          {!step.broadcastAll && (
            <Field
              label="Or offer several members at once (comma-separated names, 2-10; optional)"
              value={(step.agentNames ?? []).join(", ")}
              onChange={(v) => {
                const names = v
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean);
                patchStep(index, {
                  agentNames: names.length > 0 ? names : undefined,
                  ...(names.length > 0
                    ? {
                        agentName: undefined,
                        agentRef: undefined,
                        agentNameVar: undefined,
                        teamTagTemplate: undefined
                      }
                    : {})
                });
              }}
              help="Enter at least two names. Everyone listed is texted the offer at the same time and shares one deadline; the lead falls back to you when everyone passes or time runs out. A single name saves as no broadcast (use the pin above for one person)."
            />
          )}
        </div>
        {Boolean(step.broadcastAll) ||
        (!step.agentName &&
          !step.agentRef &&
          !step.agentNameVar &&
          !(step.agentNames && step.agentNames.length > 0)) ? (
          <Field
            label="Only offer teammates tagged (optional)"
            value={step.teamTagTemplate ?? ""}
            onChange={(v) =>
              patchStep(index, { teamTagTemplate: v.trim() ? v : undefined })
            }
            help={
              "Matches the tags on each teammate, e.g. seller. You can use a variable " +
              "like {{vars.lead_type}} so a seller lead reaches whoever handles sellers. " +
              "On an unpinned rotation, leaving this blank infers the type from the lead. " +
              "If the tag matches nobody, everyone still gets the offer rather than no one."
            }
          />
        ) : null}
        <Field
          label="Owner fallback SMS (when no agent claims)"
          value={step.ownerFallbackTemplate}
          onChange={(v) => patchStep(index, { ownerFallbackTemplate: v })}
          textarea
        />
        <Field
          label="Owner notice when claimed (optional)"
          value={step.claimedNotifyTemplate ?? ""}
          onChange={(v) =>
            // Optional: an empty value must round-trip as undefined, not "",
            // since the schema requires min(1) when the key is present.
            patchStep(index, { claimedNotifyTemplate: v.trim() ? v : undefined })
          }
          textarea
        />
        <Field
          label="Also email the claim outcome to (optional)"
          value={step.claimedNotifyEmail ?? ""}
          onChange={(v) =>
            // Optional like claimedNotifyTemplate: empty round-trips as undefined.
            patchStep(index, { claimedNotifyEmail: v.trim() ? v.trim() : undefined })
          }
          help="Emails this address whenever the lead is claimed, released (86), or claimed LATE (a teammate replies 1 up to 24 hours after the window closed, after the no-claim notice already went out). Use your team inbox to keep an email record of who owns each lead."
        />
        <div className="rounded-md border border-parchment/10 bg-deep-ink/30 px-3 py-2 space-y-2">
          <label className="flex items-center gap-2 text-xs text-parchment/70">
            <input
              type="checkbox"
              checked={Boolean(step.ownerDirectWhen)}
              onChange={(ev) =>
                // Both-or-neither (enforced on save): enabling seeds the $1M
                // example; disabling clears the pair.
                patchStep(
                  index,
                  ev.target.checked
                    ? {
                        ownerDirectWhen: { var: "price_band", equals: "over_1m" },
                        ownerDirectTemplate:
                          step.ownerDirectTemplate ??
                          "HIGH-VALUE lead kept for you, not offered to the team."
                      }
                    : {
                        ownerDirectWhen: undefined,
                        ownerDirectTemplate: undefined,
                        ownerDirectAttachScreenshots: undefined,
                        // Nudges are only valid alongside the keep-for-owner
                        // pair; an orphaned flag would fail validation on save.
                        ownerDirectNudges: undefined
                      }
                )
              }
            />
            Keep the lead for the owner (no team offer) when…
          </label>
          {step.ownerDirectWhen && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  className={`${inputClass} w-auto`}
                  value={step.ownerDirectWhen.var}
                  placeholder="price_band"
                  onChange={(ev) =>
                    patchStep(index, {
                      ownerDirectWhen: { ...step.ownerDirectWhen, var: ev.target.value }
                    })
                  }
                />
                <select
                  className={`${inputClass} w-auto`}
                  value={whenOperatorOf(step.ownerDirectWhen)}
                  onChange={(ev) => {
                    const value =
                      step.ownerDirectWhen?.equals ??
                      step.ownerDirectWhen?.notEquals ??
                      step.ownerDirectWhen?.contains ??
                      "";
                    const v = step.ownerDirectWhen?.var ?? "";
                    patchStep(index, {
                      ownerDirectWhen: whenCondition(
                        v,
                        ev.target.value as WhenOperator,
                        value,
                        step.ownerDirectWhen?.caseInsensitive
                      )
                    });
                  }}
                >
                  <option value="equals">equals</option>
                  <option value="notEquals">does not equal</option>
                  <option value="contains">contains</option>
                  <option value="blank">is blank</option>
                </select>
                {whenOperatorOf(step.ownerDirectWhen) !== "blank" && (
                  <input
                    className={`${inputClass} flex-1`}
                    value={
                      step.ownerDirectWhen.equals ??
                      step.ownerDirectWhen.notEquals ??
                      step.ownerDirectWhen.contains ??
                      ""
                    }
                    placeholder="over_1m"
                    onChange={(ev) => {
                      const w = step.ownerDirectWhen!;
                      patchStep(index, {
                        ownerDirectWhen: whenCondition(
                          w.var,
                          whenOperatorOf(w),
                          ev.target.value,
                          w.caseInsensitive
                        )
                      });
                    }}
                  />
                )}
              </div>
              <Field
                label="Owner SMS when kept (sent instead of any team offer)"
                value={step.ownerDirectTemplate ?? ""}
                onChange={(v) => patchStep(index, { ownerDirectTemplate: v })}
                textarea
              />
              <AttachScreenshotsField
                label="Attach named screenshots to the owner text (optional)"
                value={step.ownerDirectAttachScreenshots}
                onChange={(v) => patchStep(index, { ownerDirectAttachScreenshots: v })}
                help="Names from earlier browse steps' screenshot name, comma-separated in attach order (up to 3), or all for every named screenshot in capture order. Leave empty and the owner text stays text-only, even when agent offers carry screenshots. A screenshot whose browse step failed is simply left off."
              />
              <label className="flex items-center gap-2 text-xs text-parchment/70">
                <input
                  type="checkbox"
                  checked={Boolean(step.ownerDirectNudges)}
                  onChange={(ev) =>
                    patchStep(index, {
                      ownerDirectNudges: ev.target.checked ? true : undefined
                    })
                  }
                />
                Remind me at 10 and 30 minutes until I acknowledge the kept lead
              </label>
              <p className="text-[11px] text-parchment/50">
                Checked once, before anyone is offered. Steps gated on a claim are
                skipped, and the outcome notification says the lead was kept.
              </p>
            </>
          )}
        </div>
        <div className="rounded-md border border-parchment/10 bg-deep-ink/30 px-3 py-2 space-y-2">
          <label className="flex items-center gap-2 text-xs text-parchment/70">
            <input
              type="checkbox"
              checked={Boolean(ow)}
              onChange={(ev) =>
                patchStep(index, {
                  offerWindow: ev.target.checked ? defaultEnabledOfferWindow(timezoneInput) : undefined
                })
              }
            />
            After-hours offers: the claim countdown starts in the morning
          </label>
          {ow && (
            <div className="flex flex-wrap gap-2">
              <Field
                label="Time zone"
                value={ow.timezone}
                onChange={(v) => patchStep(index, { offerWindow: { ...ow, timezone: v } })}
              />
              <Field
                label="Quiet from"
                value={ow.quietStart}
                onChange={(v) => patchStep(index, { offerWindow: { ...ow, quietStart: v } })}
              />
              <Field
                label="Until"
                value={ow.quietEnd}
                onChange={(v) => patchStep(index, { offerWindow: { ...ow, quietEnd: v } })}
              />
              <Field
                label="Grace minutes"
                value={String(ow.graceMinutes ?? 10)}
                onChange={(v) => {
                  const n = Number(v);
                  patchStep(index, {
                    offerWindow: {
                      ...ow,
                      graceMinutes: Number.isFinite(n) && n >= 0 ? Math.round(n) : 10
                    }
                  });
                }}
              />
            </div>
          )}
        </div>
        <LocationIdField
          value={step.locationId ?? ""}
          onChange={(v) => patchStep(index, { locationId: v.trim() ? v.trim() : undefined })}
        />
        <div className="rounded-md border border-parchment/10 bg-deep-ink/30 px-3 py-2 space-y-2">
          <label className="flex items-center gap-2 text-xs text-parchment/70">
            <input
              type="checkbox"
              checked={Boolean(reminders)}
              onChange={(ev) =>
                patchStep(index, {
                  unclaimedReminders: ev.target.checked
                    ? { rounds: 3, intervalMinutes: 20 }
                    : undefined
                })
              }
            />
            Nobody claimed it: remind the same teammates before it comes back to me
          </label>
          {reminders && (
            <>
              <div className="flex flex-wrap gap-2">
                <Field
                  label="Reminder rounds"
                  value={String(reminders.rounds)}
                  onChange={(v) => {
                    const n = Number(v);
                    patchStep(index, {
                      unclaimedReminders: {
                        ...reminders,
                        rounds: Number.isFinite(n) ? Math.min(5, Math.max(1, Math.round(n))) : 3
                      }
                    });
                  }}
                />
                <Field
                  label="Minutes apart"
                  value={String(reminders.intervalMinutes)}
                  onChange={(v) => {
                    const n = Number(v);
                    patchStep(index, {
                      unclaimedReminders: {
                        ...reminders,
                        intervalMinutes: Number.isFinite(n)
                          ? Math.min(240, Math.max(5, Math.round(n)))
                          : 20
                      }
                    });
                  }}
                />
              </div>
              <Field
                label="Compact context repeated in each reminder (optional)"
                value={reminders.detailsTemplate ?? ""}
                onChange={(v) =>
                  patchStep(index, {
                    unclaimedReminders: {
                      ...reminders,
                      detailsTemplate: v.trim() ? v : undefined
                    }
                  })
                }
                textarea
              />
              <p className="text-[11px] text-parchment/50">
                Reminders go to whoever was already offered the lead, not the whole
                roster, and only when nobody answered. If everyone explicitly passes,
                the lead comes back to you right away. The last round leads with a row
                of double exclamation marks, and you inherit the lead one interval
                later. Reminders never re-send the full offer text, so keep this line
                short.
              </p>
            </>
          )}
        </div>
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={Boolean(step.shareContactHistory)}
            onChange={(ev) =>
              patchStep(index, {
                shareContactHistory: ev.target.checked ? true : undefined
              })
            }
          />
          Show the team what the lead has already said (their texts, and their own
          words from recent calls)
        </label>
        <p className="text-[11px] text-parchment/50">
          A short excerpt on each offer, and a fuller one texted to whoever claims
          the lead. Only the lead&apos;s side is shown, never our replies. Adds a few
          lines to every offer text.
        </p>
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.attachScreenshot ?? false}
            onChange={(ev) =>
              patchStep(index, { attachScreenshot: ev.target.checked ? true : undefined })
            }
          />
          Attach the screenshot from an earlier browse step to each agent offer (MMS)
        </label>
        <AttachScreenshotsField
          value={step.attachScreenshots}
          onChange={(v) => patchStep(index, { attachScreenshots: v })}
        />
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.firstToClaim !== false}
            onChange={(ev) =>
              // ON is the default, so checked round-trips as undefined and
              // only an explicit opt-out stores firstToClaim: false.
              patchStep(index, { firstToClaim: ev.target.checked ? undefined : false })
            }
          />
          First to claim: teammates offered earlier can still grab a live offer with a
          bare &quot;1&quot; (an ETA reply never preempts the active window)
        </label>
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.preferContactOwner === true}
            onChange={(ev) =>
              patchStep(index, { preferContactOwner: ev.target.checked ? true : undefined })
            }
          />
          Offer the contact&apos;s owner first: when this lead already belongs to a teammate
          (they claimed them before, or you assigned them on the contact page), they get the
          offer before the normal rotation
        </label>
      </div>
    );
  }
  if (step.type === "browse_action") {
    return (
      <div className="space-y-2">
        <Field
          label="URL variable"
          value={step.urlVar ?? ""}
          onChange={(v) => patchStep(index, { urlVar: v.trim() ? v.trim() : undefined })}
          help="The name of a link an earlier step saved (e.g. lead_url). Leave blank to open the fixed page URL below instead."
        />
        <Field
          label="Fixed page URL (optional)"
          value={step.url ?? ""}
          onChange={(v) => patchStep(index, { url: v.trim() ? v.trim() : undefined })}
          help="A known page to open when no saved link is set, e.g. https://example.com/today. When both are set, the saved link wins and this is the fallback."
        />
        <Field
          label="Login integration label (optional; for pages behind the owner's account)"
          value={step.auth?.integrationLabel ?? ""}
          onChange={(v) =>
            patchStep(index, { auth: v.trim() ? { integrationLabel: v } : undefined })
          }
        />
        <AlreadyDoneMarkers
          stopValue={step.skipWhenText ?? ""}
          continueValue={step.continueWhenText ?? ""}
          onChangeStop={(v) => patchStep(index, { skipWhenText: v })}
          onChangeContinue={(v) => patchStep(index, { continueWhenText: v })}
          trigger="If an action fails and the page carries one of these phrases, we treat the job as already done rather than reporting a failure."
          stopExample="already claimed"
          stopMeaning="Someone else got there first, so there is nothing left to do anywhere."
          continueExample="you accepted this lead"
          continueMeaning="This step already worked, so the later steps that file the lead and tell your team still need to run."
        />
        {!step.forEachLink && (
          <>
            <label className="flex items-center gap-2 text-xs text-parchment/70">
              <input
                type="checkbox"
                checked={step.continueWhenMissingControl === true}
                onChange={(ev) =>
                  patchStep(index, {
                    continueWhenMissingControl: ev.target.checked ? true : undefined,
                    ...(ev.target.checked ? {} : { missingControlSaveAs: undefined })
                  })
                }
              />
              If the button is missing after waiting, keep going (do not fail the run)
            </label>
            {step.continueWhenMissingControl === true && (
              <Field
                label="Write this variable as missing when the button was gone (optional)"
                value={step.missingControlSaveAs ?? ""}
                onChange={(v) =>
                  patchStep(index, { missingControlSaveAs: v.trim() ? v.trim() : undefined })
                }
                help='A later step can then wait only when this is not "missing", or text you when it is.'
              />
            )}
          </>
        )}
        <div className="space-y-1 rounded-lg border border-parchment/10 bg-deep-ink/30 p-3">
          <p className="text-xs font-semibold text-parchment/80">Proof it worked (optional)</p>
          <input
            className={inputClass}
            value={step.expectText ?? ""}
            placeholder={"We're calling you at"}
            onChange={(ev) =>
              patchStep(index, {
                expectText: ev.target.value.trim() ? ev.target.value : undefined
              })
            }
          />
          <p className="text-[11px] leading-snug text-parchment/60">
            After every action, the page must show this, or the step counts as failed. Worth
            setting on any click that matters: a button can be clicked and still do nothing while
            the page is loading, and without this the step reports success having changed nothing.
          </p>
        </div>
        <FailWhenBlankField
          value={step.failWhenBlank}
          onChange={(failWhenBlank) => patchStep(index, { failWhenBlank })}
        />
        <label className={labelClass}>
          Page actions, in order (use {"{{vars.actions_taken}}"} in a fill value to describe what this flow did)
        </label>
        {step.actions.map((a, ai) => (
          <div key={ai} className="flex flex-wrap items-center gap-2">
            <select
              className={`${inputClass} w-auto`}
              value={a.kind}
              onChange={(ev) =>
                patchStep(index, {
                  actions: step.actions.map((x, xi) =>
                    xi === ai ? { ...x, kind: ev.target.value as (typeof BROWSE_ACTION_KINDS)[number] } : x
                  )
                })
              }
            >
              {BROWSE_ACTION_KINDS.map((k) => (
                <option key={k} value={k}>
                  {BROWSE_ACTION_LABELS[k]}
                </option>
              ))}
            </select>
            <input
              className={`${inputClass} flex-1`}
              value={a.target}
              placeholder={
                a.kind === "select_option" || a.kind.endsWith("_selector")
                  ? "CSS selector"
                  : a.kind === "click_role"
                    ? "ARIA role (e.g. option, button)"
                    : "visible text / placeholder"
              }
              onChange={(ev) =>
                patchStep(index, {
                  actions: step.actions.map((x, xi) =>
                    xi === ai ? { ...x, target: ev.target.value } : x
                  )
                })
              }
            />
            {(a.kind.startsWith("fill") || a.kind === "click_role" || a.kind === "select_option") && (
              <input
                className={`${inputClass} flex-1`}
                value={a.valueTemplate ?? ""}
                placeholder={
                  a.kind === "click_role"
                    ? "accessible name to click"
                    : a.kind === "select_option"
                      ? "option to choose"
                      : "value to type"
                }
                onChange={(ev) =>
                  patchStep(index, {
                    actions: step.actions.map((x, xi) =>
                      xi === ai
                        ? { ...x, valueTemplate: ev.target.value ? ev.target.value : undefined }
                        : x
                    )
                  })
                }
              />
            )}
            <button
              onClick={() =>
                patchStep(index, { actions: step.actions.filter((_, xi) => xi !== ai) })
              }
              className="text-parchment/40 hover:text-spark-orange"
              aria-label="Remove action"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        ))}
        <button
          onClick={() =>
            patchStep(index, {
              actions: [...step.actions, { kind: "click_text", target: "" }]
            })
          }
          className="text-xs text-signal-teal hover:underline"
        >
          + action
        </button>
        {/* Pick a real control off the real page instead of typing a selector
            from memory: the miss this costs is silent (the step fails on a
            live lead, weeks later), so the fix belongs where the guess is
            made. */}
        <BrowseActionPagePicker
          businessId={businessId}
          {...(step.auth?.integrationLabel
            ? { integrationLabel: step.auth.integrationLabel }
            : {})}
          onAddAction={(action) =>
            patchStep(index, { actions: [...step.actions, action] })
          }
        />
        {/* Pick a control off the page, then prove the sequence still resolves.
            Together these replace "find out on a live lead, days later". */}
        <BrowseActionTryPanel
          businessId={businessId}
          {...(step.auth?.integrationLabel
            ? { integrationLabel: step.auth.integrationLabel }
            : {})}
          actions={step.actions}
        />
        {/* The third surface, and the only one that ACTS: perform the task
            once on the live page and record each interaction as an action.
            This is what reaches past the as-loaded limitation the two panels
            above state (a wizard's later pages exist only after a click). */}
        <BrowseActionDemoPanel
          businessId={businessId}
          {...(step.auth?.integrationLabel
            ? { integrationLabel: step.auth.integrationLabel }
            : {})}
          existingActionsCount={step.actions.length}
          onFinish={(actions, mode) =>
            patchStep(index, {
              actions: mode === "replace" ? actions : [...step.actions, ...actions]
            })
          }
          varsInScope={suggestVars}
          onSetExpectText={(text) =>
            patchStep(index, { expectText: text.trim() ? text.trim() : undefined })
          }
        />
        <Field
          label="Repeat the actions for each list link matching this CSS selector (optional; loops over a list)"
          value={step.forEachLink ?? ""}
          onChange={(v) => patchStep(index, { forEachLink: v.trim() ? v.trim() : undefined })}
          help="Leave blank to act on a single page. When set, the actions run on every matching link; extraction fields, screenshot, and remember-link are hidden and dropped on save (they're kept in the editor so clearing the selector restores them)."
        />
        {step.forEachLink ? (
          <>
            <Field
              label="Only loop over links naming one of these (optional; variable name)"
              value={step.forEachLinkMatchVar ?? ""}
              onChange={(v) =>
                patchStep(index, { forEachLinkMatchVar: v.trim() ? v.trim() : undefined })
              }
              help="A variable from an earlier step holding a list of names (comma/newline/semicolon separated). Only list links whose text contains one of those names are acted on. Leave blank to act on every matching link."
            />
            <ForEachLinkMatchTextField
              value={step.forEachLinkMatchText}
              onChange={(markers) =>
                patchStep(index, { forEachLinkMatchText: markers })
              }
            />
            <label className={labelClass}>
              Actions to run once before the list is collected (optional; e.g. open the tab
              holding the rows)
            </label>
            {(step.forEachSetupActions ?? []).map((a, ai) => (
              <div key={ai} className="flex flex-wrap items-center gap-2">
                <select
                  className={`${inputClass} w-auto`}
                  value={a.kind}
                  onChange={(ev) =>
                    patchStep(index, {
                      forEachSetupActions: (step.forEachSetupActions ?? []).map((x, xi) =>
                        xi === ai
                          ? { ...x, kind: ev.target.value as (typeof BROWSE_ACTION_KINDS)[number] }
                          : x
                      )
                    })
                  }
                >
                  {BROWSE_ACTION_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {BROWSE_ACTION_LABELS[k]}
                    </option>
                  ))}
                </select>
                <input
                  className={`${inputClass} flex-1`}
                  value={a.target}
                  placeholder={
                    a.kind === "select_option" || a.kind.endsWith("_selector")
                      ? "CSS selector"
                      : a.kind === "click_role"
                        ? "ARIA role (e.g. option, button)"
                        : "visible text / placeholder"
                  }
                  onChange={(ev) =>
                    patchStep(index, {
                      forEachSetupActions: (step.forEachSetupActions ?? []).map((x, xi) =>
                        xi === ai ? { ...x, target: ev.target.value } : x
                      )
                    })
                  }
                />
                {(a.kind.startsWith("fill") || a.kind === "click_role" || a.kind === "select_option") && (
                  <input
                    className={`${inputClass} flex-1`}
                    value={a.valueTemplate ?? ""}
                    placeholder={
                      a.kind === "click_role"
                        ? "accessible name to click"
                        : a.kind === "select_option"
                          ? "option to choose"
                          : "value to type"
                    }
                    onChange={(ev) =>
                      patchStep(index, {
                        forEachSetupActions: (step.forEachSetupActions ?? []).map((x, xi) =>
                          xi === ai
                            ? { ...x, valueTemplate: ev.target.value ? ev.target.value : undefined }
                            : x
                        )
                      })
                    }
                  />
                )}
                <button
                  onClick={() => {
                    const next = (step.forEachSetupActions ?? []).filter((_, xi) => xi !== ai);
                    patchStep(index, {
                      forEachSetupActions: next.length > 0 ? next : undefined
                    });
                  }}
                  className="text-parchment/40 hover:text-spark-orange"
                  aria-label="Remove setup action"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            <button
              onClick={() =>
                patchStep(index, {
                  forEachSetupActions: [
                    ...(step.forEachSetupActions ?? []),
                    { kind: "click_text", target: "" }
                  ]
                })
              }
              className="text-xs text-signal-teal hover:underline"
            >
              + setup action
            </button>
            <p className="text-xs text-parchment/50">
              Looping over each matching link, so per-page field extraction, screenshot, and
              remember-link are unavailable. Clear the selector above to re-enable them.
            </p>
          </>
        ) : (
          <>
            <label className={labelClass}>Fields to extract after the actions (optional)</label>
            {(step.fields ?? []).map((f, fi) => (
              <div key={fi} className="flex gap-2">
                <input
                  className={inputClass}
                  value={f.name}
                  placeholder={examples.contactVar}
                  onChange={(ev) =>
                    patchStep(index, {
                      fields: (step.fields ?? []).map((x, xi) =>
                        xi === fi ? { ...x, name: ev.target.value } : x
                      )
                    })
                  }
                />
                <input
                  className={inputClass}
                  value={f.description ?? ""}
                  placeholder="description (optional)"
                  onChange={(ev) =>
                    patchStep(index, {
                      fields: (step.fields ?? []).map((x, xi) =>
                        xi === fi ? { ...x, description: ev.target.value } : x
                      )
                    })
                  }
                />
                <button
                  onClick={() => {
                    const next = (step.fields ?? []).filter((_, xi) => xi !== fi);
                    patchStep(index, { fields: next.length ? next : undefined });
                  }}
                  className="text-parchment/40 hover:text-spark-orange"
                  aria-label="Remove field"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
            <AddFieldButton
              count={(step.fields ?? []).length}
              onAdd={() =>
                patchStep(index, {
                  fields: [...(step.fields ?? []), { name: "", description: "" }]
                })
              }
            />
            <label className="flex items-center gap-2 text-xs text-parchment/70">
              <input
                type="checkbox"
                checked={step.screenshot ?? false}
                onChange={(ev) =>
                  patchStep(index, { screenshot: ev.target.checked ? true : undefined })
                }
              />
              Capture a screenshot after the actions (audit trail)
            </label>
            <BrowseScreenshotNameFields step={step} index={index} patchStep={patchStep} />
            <Field
              label="Remember this link for later runs, keyed by this phone variable (optional)"
              value={step.rememberUrlKeyedByVar ?? ""}
              onChange={(v) =>
                patchStep(index, { rememberUrlKeyedByVar: v.trim() ? v.trim() : undefined })
              }
            />
          </>
        )}
      </div>
    );
  }
  if (step.type === "recall_url") {
    return (
      <div className="space-y-2">
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.keyFromTrigger === "participants"}
            onChange={(ev) =>
              patchStep(index, { keyFromTrigger: ev.target.checked ? "participants" : undefined })
            }
          />
          Match by the people in the incoming group text
        </label>
        <Field
          label="Or match by phone variables (comma-separated, optional)"
          value={(step.keyVars ?? []).join(", ")}
          onChange={(v) => {
            const list = v
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            patchStep(index, { keyVars: list.length > 0 ? list : undefined });
          }}
        />
        <Field label="Save the link as" value={step.saveAs} onChange={(v) => patchStep(index, { saveAs: v })} />
      </div>
    );
  }
  if (step.type === "notify_lead_owner") {
    return (
      <div className="space-y-2">
        <Field
          label="Message"
          value={step.message}
          onChange={(v) => patchStep(index, { message: v })}
          textarea
          help="Sent to whoever owns this lead. Reuse what earlier steps found, e.g. {{vars.lead_name}}."
        />
        <Field
          label="Phone variable that finds the contact (optional)"
          value={step.phoneVar ?? ""}
          onChange={(v) => patchStep(index, { phoneVar: v || undefined })}
        />
        <Field
          label="Name variable that finds the contact (optional)"
          value={step.nameVar ?? ""}
          onChange={(v) => patchStep(index, { nameVar: v || undefined })}
          help="Only used when the phone finds nothing, and only when exactly one contact matches the name."
        />
        <label className="block text-xs text-parchment/70">
          When nobody owns the lead
          <select
            className={inputClass}
            value={step.unownedFallback ?? "owner"}
            onChange={(ev) =>
              patchStep(index, {
                unownedFallback:
                  ev.target.value === "team" ? "team" : undefined
              })
            }
          >
            <option value="owner">Text the business owner</option>
            <option value="team">Alert the team</option>
          </select>
        </label>
        {step.unownedFallback === "team" ? (
          <Field
            label="Only alert teammates tagged (optional)"
            value={step.teamTagTemplate ?? ""}
            onChange={(v) => patchStep(index, { teamTagTemplate: v.trim() ? v : undefined })}
            help={
              "Matches the tags on each teammate, e.g. buyer. You can use a variable " +
              "like {{vars.route_lead_type}} so a buyer lead reaches whoever handles buyers. " +
              "If the tag matches nobody, everyone gets the alert rather than no one."
            }
          />
        ) : null}
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.attachScreenshot ?? false}
            onChange={(ev) =>
              patchStep(index, { attachScreenshot: ev.target.checked ? true : undefined })
            }
          />
          Attach the screenshot from an earlier browse step (sent as a picture message)
        </label>
        <AttachScreenshotsField
          value={step.attachScreenshots}
          onChange={(v) => patchStep(index, { attachScreenshots: v })}
        />
      </div>
    );
  }

  if (step.type === "upsert_customer") {
    return (
      <div className="space-y-2">
        <Field
          label="Phone variable (keys the contact)"
          value={step.phoneVar}
          onChange={(v) => patchStep(index, { phoneVar: v })}
        />
        <Field
          label="Name variable (optional)"
          value={step.nameVar ?? ""}
          onChange={(v) => patchStep(index, { nameVar: v || undefined })}
        />
        <Field
          label="Email variable (optional)"
          value={step.emailVar ?? ""}
          onChange={(v) => patchStep(index, { emailVar: v || undefined })}
        />
        <Field
          label="Language variable (optional)"
          value={step.languageVar ?? ""}
          onChange={(v) => patchStep(index, { languageVar: v || undefined })}
          help='A variable holding "en" or "es" (anything else is ignored), e.g. a field that extracted "she speaks Spanish". Saves it on the contact so later texts, emails, and AI replies use that language. Their own replies can still correct it.'
        />
      </div>
    );
  }
  if (step.type === "add_table_row") {
    const table = tables.find((t) => t.id === step.tableId);
    const mappedKeys = Object.keys(step.values);
    return (
      <div className="space-y-2">
        <div>
          <label className={labelClass}>Table</label>
          <select
            className={inputClass}
            value={step.tableId}
            onChange={(e) => {
              const picked = tables.find((t) => t.id === e.target.value);
              // A new table has its own columns, so stale mappings and the
              // upsert key go with the old table.
              patchStep(index, {
                tableId: e.target.value,
                tableName: picked?.name,
                values: {},
                upsertKeyField: undefined
              });
            }}
          >
            <option value="">Pick a table…</option>
            {tables.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
          {tables.length === 0 && (
            <p className="mt-1 text-[11px] text-parchment/40">
              No custom tables yet, create one under Data → Tables first.
            </p>
          )}
        </div>
        {table && (
          <>
            <label className={labelClass}>Column values (templates)</label>
            {table.fields.map((f) => (
              <Field
                key={f.id}
                label={f.label}
                value={step.values[f.id] ?? ""}
                onChange={(v) => {
                  const next = { ...step.values };
                  if (v.trim()) next[f.id] = v;
                  else delete next[f.id];
                  // Dropping a mapped column drops it as the upsert key too.
                  patchStep(index, {
                    values: next,
                    ...(step.upsertKeyField === f.id && !next[f.id]
                      ? { upsertKeyField: undefined }
                      : {})
                  });
                }}
                help="A template, e.g. {{vars.lead_name}} or {{trigger.page_name}}."
              />
            ))}
            <div>
              <label className={labelClass}>Upsert key (optional)</label>
              <select
                className={inputClass}
                value={step.upsertKeyField ?? ""}
                onChange={(e) =>
                  patchStep(index, { upsertKeyField: e.target.value || undefined })
                }
              >
                <option value="">Insert a new row every time</option>
                {mappedKeys.map((k) => {
                  const field = table.fields.find((f) => f.id === k);
                  return (
                    <option key={k} value={k}>
                      {field?.label ?? k}
                    </option>
                  );
                })}
              </select>
              <p className="mt-1 text-[11px] text-parchment/40">
                When set, a redelivery updates the row whose key column matches instead of
                adding a duplicate.
              </p>
            </div>
          </>
        )}
        <Field
          label="Contact phone variable (optional)"
          value={step.contactPhoneVar ?? ""}
          onChange={(v) => patchStep(index, { contactPhoneVar: v.trim() ? v.trim() : undefined })}
          help="A variable holding the lead's phone, e.g. lead_phone. On a contact-linked table the row is linked to that contact, and the step fails when no contact with that phone exists yet."
        />
        <Field
          label="Save the row id as (optional)"
          value={step.saveAs ?? ""}
          onChange={(v) => patchStep(index, { saveAs: v.trim() ? v.trim() : undefined })}
          help="A short name so later steps can reuse the row id (e.g. lead_row_id)."
        />
      </div>
    );
  }
  if (step.type === "classify") {
    return (
      <div className="space-y-2">
        <Field
          label="Message to read (variable; empty = the triggering message)"
          value={step.textVar ?? ""}
          onChange={(v) => patchStep(index, { textVar: v.trim() ? v.trim() : undefined })}
          help='Usually the reply a "Wait for their reply" step saved, e.g. reply_text.'
        />
        <Field
          label="Context for the AI (optional)"
          value={step.question ?? ""}
          onChange={(v) => patchStep(index, { question: v.trim() ? v : undefined })}
          help='e.g. "The lead was asked why they are shopping for insurance."'
        />
        <label className={labelClass}>Categories (the AI picks exactly one)</label>
        {step.categories.map((c, ci) => (
          <div key={ci} className="flex gap-2">
            <input
              className={inputClass}
              value={c.value}
              placeholder="wants_a_call"
              onChange={(ev) =>
                patchStep(index, {
                  categories: step.categories.map((x, xi) =>
                    xi === ci ? { ...x, value: ev.target.value } : x
                  )
                })
              }
            />
            <input
              className={inputClass}
              value={c.description ?? ""}
              placeholder="when to pick this (optional)"
              onChange={(ev) =>
                patchStep(index, {
                  categories: step.categories.map((x, xi) =>
                    xi === ci ? { ...x, description: ev.target.value || undefined } : x
                  )
                })
              }
            />
            <button
              onClick={() =>
                patchStep(index, { categories: step.categories.filter((_, xi) => xi !== ci) })
              }
              className="text-parchment/40 hover:text-spark-orange"
              aria-label="Remove category"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        ))}
        <button
          onClick={() =>
            patchStep(index, { categories: [...step.categories, { value: "" }] })
          }
          className="text-xs text-signal-teal hover:underline"
        >
          + category
        </button>
        <Field
          label="Save the answer as"
          value={step.saveAs}
          onChange={(v) => patchStep(index, { saveAs: v })}
        />
        <p className="text-[11px] text-parchment/40">
          The chosen category (or &quot;unclear&quot; when nothing fits) lands in this variable,
          add a Branch step after this one with an arm per category to take the right path.
        </p>
      </div>
    );
  }
  if (step.type === "share_document") {
    return (
      <div className="space-y-2">
        <div>
          <label className={labelClass}>Document to share</label>
          <select
            className={inputClass}
            value={step.documentId}
            onChange={(e) => {
              const doc = documents.find((d) => d.id === e.target.value);
              patchStep(index, {
                documentId: e.target.value,
                documentTitle: doc?.title
              });
            }}
          >
            <option value="">Pick a document…</option>
            {documents.map((d) => (
              <option key={d.id} value={d.id}>
                {d.title}
                {d.expired ? " (expired, extend it first)" : ""}
              </option>
            ))}
          </select>
          {documents.length === 0 && (
            <p className="mt-1 text-[11px] text-parchment/40">
              No shareable documents on file yet, upload one under Memory → Documents first.
            </p>
          )}
        </div>
        <div>
          <label className={labelClass}>Deliver by</label>
          <select
            className={inputClass}
            value={step.via ?? "sms"}
            onChange={(e) => patchStep(index, { via: e.target.value })}
          >
            <option value="sms">Text message</option>
            <option value="email">Email</option>
          </select>
        </div>
        <Field
          label={(step.via ?? "sms") === "email" ? "Email address" : "Phone number"}
          value={step.to}
          onChange={(v) => patchStep(index, { to: v })}
          help="Usually a variable an earlier step extracted, e.g. {{vars.lead_phone}} or {{trigger.from}}."
        />
        <Field
          label="Message (optional)"
          value={step.messageTemplate ?? ""}
          onChange={(v) => patchStep(index, { messageTemplate: v.trim() ? v : undefined })}
          textarea
          help="Use {{share_url}} to place the link; without it the link is added at the end."
        />
        <Field
          label="Save the link as (optional)"
          value={step.saveAs ?? ""}
          onChange={(v) => patchStep(index, { saveAs: v.trim() ? v : undefined })}
          help="A short name so later steps can reuse the link (e.g. price_sheet_url)."
        />
        <p className="text-[11px] text-parchment/40">
          Only client-facing, unexpired documents can be shared. If the document expires later,
          this step stops sending it and notifies you instead.
        </p>
      </div>
    );
  }
  if (step.type === "run_agent") {
    return (
      <div className="space-y-2">
        <div>
          <label className={labelClass}>Agent to run</label>
          <select
            className={inputClass}
            value={step.agentId}
            onChange={(e) => {
              const agent = agents.find((a) => a.id === e.target.value);
              patchStep(index, {
                agentId: e.target.value,
                agentName: agent?.name
              });
            }}
          >
            <option value="">Pick an agent…</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.enabled ? "" : " (disabled, enable it first)"}
              </option>
            ))}
          </select>
          {agents.length === 0 && (
            <p className="mt-1 text-[11px] text-parchment/40">
              No agents saved yet, create one on the Agents page first.
            </p>
          )}
        </div>
        <div>
          <label className={labelClass}>Run it on</label>
          <select
            className={inputClass}
            value={step.documentTemplate !== undefined || step.input === undefined ? "document" : "text"}
            onChange={(e) =>
              e.target.value === "document"
                ? patchStep(index, { input: undefined, documentTemplate: "{{trigger.document}}" })
                : patchStep(index, { input: "{{trigger.windowText}}", documentTemplate: undefined })
            }
          >
            <option value="text">Text from this workflow</option>
            <option value="document">The document attached to the triggering email</option>
          </select>
        </div>
        {step.documentTemplate !== undefined || step.input === undefined ? (
          <Field
            label="Document to run on (template)"
            value={step.documentTemplate ?? ""}
            onChange={(v) =>
              patchStep(index, { documentTemplate: v.trim() ? v : "{{trigger.document}}" })
            }
            help="Usually {{trigger.document}} (the triggering email's PDF/text attachment). If the email carries no document, the step is skipped."
          />
        ) : (
          <Field
            label="What to run it on"
            value={step.input ?? ""}
            onChange={(v) => patchStep(index, { input: v })}
            textarea
            help="The text handed to the agent, e.g. {{trigger.windowText}} (the triggering message/email) or a variable an earlier step extracted."
          />
        )}
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.saveDocument !== undefined}
            onChange={(ev) =>
              patchStep(index, {
                saveDocument: ev.target.checked
                  ? { titleTemplate: "Agent output, {{trigger.document_name}}" }
                  : undefined
              })
            }
          />
          Also save the result into your Documents (staff-only)
        </label>
        {step.saveDocument !== undefined && (
          <div className="pl-6">
            <Field
              label="Document title"
              value={step.saveDocument.titleTemplate}
              onChange={(v) => patchStep(index, { saveDocument: { titleTemplate: v } })}
              help="Templates work, e.g. Quote comparison, {{trigger.document_name}}."
            />
          </div>
        )}
        <Field
          label="Save the result as"
          value={step.saveAs}
          onChange={(v) => patchStep(index, { saveAs: v })}
          help="A short name so later steps can use the agent's output (e.g. agent_output)."
        />
        <p className="text-[11px] text-parchment/40">
          The agent&apos;s saved instructions transform the input; the result lands in{" "}
          {`{{vars.${step.saveAs || "agent_output"}}}`} for a later email, text, or notification.
          Each run draws from your monthly AI budget.
        </p>
      </div>
    );
  }
  if (step.type === "generate_image") {
    return (
      <div className="space-y-2">
        <Field
          label="Describe the image to create (or the edit to apply)"
          value={step.promptTemplate}
          onChange={(v) => patchStep(index, { promptTemplate: v })}
          textarea
          help="You can reuse details earlier steps found, e.g. {{vars.listing_address}}."
        />
        <Field
          label="Start from an existing photo (optional)"
          value={step.inputImageTemplate ?? ""}
          onChange={(v) =>
            patchStep(index, { inputImageTemplate: v.trim() ? v : undefined })
          }
          help='Use {{trigger.image}} for a photo attached to the triggering text or email, or an earlier step&apos;s image variable. Leave empty to create from scratch.'
        />
        <Field
          label="Save the image link as"
          value={step.saveAs}
          onChange={(v) => patchStep(index, { saveAs: v })}
        />
        <p className="text-[11px] text-parchment/40">
          Attach the saved link to a later &quot;Send a text&quot; step (goes out as a picture
          message) or include {`{{vars.${step.saveAs || "image_url"}}}`} in an email body. Each
          image draws from your monthly AI budget.
        </p>
      </div>
    );
  }
  if (step.type === "update_contact") {
    const parseTags = (v: string): string[] | undefined => {
      const list = v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      return list.length > 0 ? list : undefined;
    };
    return (
      <div className="space-y-2">
        <Field
          label="Phone variable (identifies the contact)"
          value={step.phoneVar}
          onChange={(v) => patchStep(index, { phoneVar: v })}
        />
        <Field
          label="Add tags (comma-separated)"
          value={(step.addTags ?? []).join(", ")}
          onChange={(v) => patchStep(index, { addTags: parseTags(v) })}
          help='e.g. "Contacted", tags show on the Contacts page and power its filters.'
        />
        <Field
          label="Remove tags (comma-separated)"
          value={(step.removeTags ?? []).join(", ")}
          onChange={(v) => patchStep(index, { removeTags: parseTags(v) })}
          help='e.g. "New Lead", removals apply before additions, so one step moves a lead between statuses.'
        />
        <Field
          label="Event note (optional)"
          value={step.noteTemplate ?? ""}
          onChange={(v) => patchStep(index, { noteTemplate: v.trim() ? v : undefined })}
          help="Carried on the tag-change event as its note line ({{trigger.note}} in any flow the tag starts): how this step explains itself to the flow it triggers."
        />
      </div>
    );
  }
  if (step.type === "follow_up_cadence") {
    return (
      <div className="space-y-2">
        <p className="text-xs text-parchment/50">
          The schedule and the wording live under Settings, Business. This step reads that saved schedule. It does not keep its own cadence. It stops when the person replies or opts out.
        </p>
        <Field
          label="Phone variable"
          value={step.phoneVar ?? ""}
          onChange={(v) => patchStep(index, { phoneVar: v.trim() ? v.trim() : undefined })}
        />
        <Field
          label="Email variable"
          value={step.emailVar ?? ""}
          onChange={(v) => patchStep(index, { emailVar: v.trim() ? v.trim() : undefined })}
        />
        <Field
          label="Name variable"
          value={step.nameVar ?? ""}
          onChange={(v) => patchStep(index, { nameVar: v.trim() ? v.trim() : undefined })}
        />
      </div>
    );
  }
  if (step.type === "sleep") {
    const sleepMode =
      step.minutes !== undefined
        ? "minutes"
        : step.untilDateTemplate !== undefined
          ? "untilDate"
          : step.relativeToTemplate !== undefined || step.offsetMinutes !== undefined
            ? "relativeTo"
            : "until";
    const setMode = (mode: string) => {
      const cleared = {
        minutes: undefined,
        untilTime: undefined,
        timezone: undefined,
        untilDateTemplate: undefined,
        relativeToTemplate: undefined,
        offsetMinutes: undefined
      };
      if (mode === "minutes") patchStep(index, { ...cleared, minutes: 300 });
      else if (mode === "until")
        patchStep(index, {
          ...cleared,
          untilTime: "08:30",
          timezone: resolveFlowEditorTimezone(timezoneInput)
        });
      else if (mode === "untilDate")
        patchStep(index, { ...cleared, untilDateTemplate: "{{vars.renewal_date}}" });
      else
        patchStep(index, {
          ...cleared,
          relativeToTemplate: "{{trigger.starts_at}}",
          offsetMinutes: -120
        });
    };
    return (
      <div className="space-y-2">
        <div>
          <label className={labelClass}>Wait mode</label>
          <select
            className={inputClass}
            value={sleepMode}
            onChange={(ev) => setMode(ev.target.value)}
          >
            <option value="minutes">Wait a set amount of time</option>
            <option value="until">Wait until a time of day</option>
            <option value="untilDate">Wait until a date from the flow&apos;s data</option>
            <option value="relativeTo">Wait relative to a date (before / after)</option>
          </select>
        </div>
        {sleepMode === "until" && (
          <div className="grid grid-cols-2 gap-2">
            <Field
              label="Continue at (24h HH:MM)"
              value={step.untilTime ?? ""}
              onChange={(v) => patchStep(index, { untilTime: v.trim() })}
            />
            <Field
              label="Time zone"
              value={step.timezone ?? ""}
              onChange={(v) => patchStep(index, { timezone: v.trim() })}
            />
          </div>
        )}
        {sleepMode === "minutes" && (
          <Field
            label="Minutes to wait (e.g. 300 = 5 hours; max 43200 = 30 days)"
            value={String(step.minutes ?? 300)}
            onChange={(v) => {
              const n = Number(v);
              patchStep(index, {
                minutes: Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
              });
            }}
          />
        )}
        {sleepMode === "untilDate" && (
          <Field
            label="Continue on this date (a variable or ISO date)"
            value={step.untilDateTemplate ?? ""}
            onChange={(v) => patchStep(index, { untilDateTemplate: v })}
            help="e.g. {{vars.renewal_date}}, a date an earlier step extracted. An unreadable date skips the wait instead of failing."
          />
        )}
        {sleepMode === "relativeTo" && (
          <div className="grid grid-cols-2 gap-2">
            <Field
              label="Anchor date/time (variable or ISO)"
              value={step.relativeToTemplate ?? ""}
              onChange={(v) => patchStep(index, { relativeToTemplate: v })}
              help="e.g. {{trigger.starts_at}} for a calendar-triggered flow."
            />
            <Field
              label="Offset minutes (negative = before)"
              value={String(step.offsetMinutes ?? -120)}
              onChange={(v) => {
                const n = Number(v);
                patchStep(index, {
                  offsetMinutes: Number.isFinite(n) ? Math.round(n) : undefined
                });
              }}
            />
          </div>
        )}
        <p className="text-[11px] text-parchment/40">
          The workflow pauses here, then continues with the next step. Nothing is sent while
          waiting.
        </p>
      </div>
    );
  }
  if (step.type === "math") {
    const OP_LABELS: Record<(typeof MATH_OPERATIONS)[number], string> = {
      add: "Add (left + right)",
      subtract: "Subtract (left − right)",
      multiply: "Multiply (left × right)",
      divide: "Divide (left ÷ right)",
      round: "Round (left to the nearest whole number)",
      less_than: 'Less than ("yes" when left < right, else "no")',
      date_add_minutes: "Date + minutes (left date, right minutes)",
      date_diff_days: "Days between dates (left → right)"
    };
    return (
      <div className="space-y-2">
        <div>
          <label className={labelClass}>Operation</label>
          <select
            className={inputClass}
            value={step.operation}
            onChange={(ev) => {
              const operation = ev.target.value as (typeof MATH_OPERATIONS)[number];
              patchStep(index, {
                operation,
                ...(operation === "round" ? { right: undefined } : { right: step.right ?? "0" })
              });
            }}
          >
            {MATH_OPERATIONS.map((op) => (
              <option key={op} value={op}>
                {OP_LABELS[op]}
              </option>
            ))}
          </select>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Field
            label="Left value"
            value={step.left}
            onChange={(v) => patchStep(index, { left: v })}
            help="A number, a date, or a variable like {{vars.quote_amount}}."
          />
          {step.operation !== "round" && (
            <Field
              label="Right value"
              value={step.right ?? ""}
              onChange={(v) => patchStep(index, { right: v })}
            />
          )}
        </div>
        <Field
          label="Save the result as"
          value={step.saveAs}
          onChange={(v) => patchStep(index, { saveAs: v })}
        />
        <p className="text-[11px] text-parchment/40">
          Use the result in later conditions and branches (e.g. lead scoring, &quot;renewal
          within 30 days&quot;). A value that isn&apos;t a number/date saves
          &quot;not_a_number&quot; instead of failing the workflow.
        </p>
      </div>
    );
  }
  if (step.type === "check_calendar") {
    return (
      <div className="space-y-2">
        <Field
          label="Email to look up"
          value={step.emailTemplate ?? ""}
          onChange={(v) => patchStep(index, { emailTemplate: v.trim() ? v : undefined })}
          help="Usually {{vars.lead_email}}."
        />
        <Field
          label="Phone to look up"
          value={step.phoneTemplate ?? ""}
          onChange={(v) => patchStep(index, { phoneTemplate: v.trim() ? v : undefined })}
          help="Usually {{vars.lead_phone}}."
        />
        <Field
          label="Name to look up"
          value={step.nameTemplate ?? ""}
          onChange={(v) => patchStep(index, { nameTemplate: v.trim() ? v : undefined })}
          help="Usually {{vars.lead_name}}. A name matches whole words."
        />
        <Field
          label="Days ahead"
          value={String(step.days ?? 14)}
          onChange={(v) => {
            const n = Number(v);
            patchStep(index, {
              days: Number.isFinite(n) ? Math.min(60, Math.max(1, Math.round(n))) : undefined
            });
          }}
        />
        <Field
          label="Save yes or no as"
          value={step.saveAs}
          onChange={(v) => patchStep(index, { saveAs: v })}
        />
        <p className="text-[11px] text-parchment/40">
          A yes means they already have an appointment on a calendar you have connected, so
          later texts, emails, and calls in this workflow are skipped.
        </p>
      </div>
    );
  }
  if (step.type === "wait_for_reply") {
    return (
      <div className="space-y-2">
        <Field
          label="Wait for a text back from (phone variable)"
          value={step.phoneVar}
          onChange={(v) => patchStep(index, { phoneVar: v })}
          help="A variable an earlier step produced, e.g. lead_phone."
        />
        <Field
          label="Save their reply as"
          value={step.saveAs ?? "reply_text"}
          onChange={(v) => patchStep(index, { saveAs: v.trim() ? v.trim() : undefined })}
        />
        <Field
          label="Give up after (minutes, e.g. 300 = 5 hours)"
          value={String(step.timeoutMinutes ?? 1440)}
          onChange={(v) => {
            const n = Number(v);
            patchStep(index, {
              timeoutMinutes: Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
            });
          }}
        />
        <Field
          label="Or compute the wait from a variable (optional template)"
          value={step.timeoutMinutesTemplate ?? ""}
          onChange={(v) =>
            patchStep(index, { timeoutMinutesTemplate: v.trim() ? v : undefined })
          }
          help={
            'E.g. {{vars.report_wait_minutes}} from an earlier math step. When it renders to a positive number it wins over the fixed minutes above.'
          }
        />
        <p className="text-[11px] text-parchment/40">
          While waiting, their next text is captured by this workflow (the AI&apos;s normal
          conversational reply stays quiet for that message). If they don&apos;t reply in time,
          the saved reply becomes &quot;no_reply&quot;, add a follow-up step with the condition
          &quot;{step.saveAs ?? "reply_text"} equals no_reply&quot; to send a nudge, and another
          with &quot;not equals no_reply&quot; for when they did reply.
        </p>
      </div>
    );
  }
  if (step.type === "place_ai_call") {
    const transferOn = step.transfer !== undefined;
    return (
      <div className="space-y-2">
        <Field
          label="Phone variable to call (from an earlier step)"
          value={step.toVar}
          onChange={(v) => patchStep(index, { toVar: v })}
          help='The variable holding their phone number, e.g. "lead_phone".'
        />
        <Field
          label="What the AI says (opening script)"
          value={step.personaTemplate}
          onChange={(v) => patchStep(index, { personaTemplate: v })}
          textarea
          help="How the AI opens and what the call is about. You can reuse details earlier steps found, e.g. {{vars.lead_name}}."
        />
        <Field
          label="What the AI already knows about them (optional)"
          value={step.contextTemplate ?? ""}
          onChange={(v) => patchStep(index, { contextTemplate: v.trim() ? v : undefined })}
          textarea
          help='Details the AI must never re-ask for, e.g. "Their name: {{vars.lead_name}}. Address: {{vars.lead_address}}."'
        />
        <Field
          label="What to say if a machine picks up (optional)"
          value={step.voicemailTemplate ?? ""}
          onChange={(v) => patchStep(index, { voicemailTemplate: v.trim() ? v : undefined })}
          textarea
          help="Leave this blank and the AI hangs up on voicemail. Fill it in and it waits for the greeting to finish, says this once, and hangs up. Keep it short: nobody can reply, and long messages get cut off."
        />
        <Field
          label="Add to your call summary when nobody answers (optional)"
          value={step.noAnswerSummaryNote ?? ""}
          onChange={(v) => patchStep(index, { noAnswerSummaryNote: v.trim() ? v : undefined })}
          help='A short clause, 200 characters at most, added to the one summary text when the call reaches voicemail. Example: "and sent text" makes the outcome line "left the scripted message, and sent text." The summary goes out when the call hangs up, before any follow-up text, so write it as if that text follows. It is not said on the call, and it does not send you a second text. Leave blank and the summary stays as it is today. Variables work, for example {{vars.lead_name}}.'
        />
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={Boolean(step.notifyOwner)}
            onChange={(ev) =>
              patchStep(
                index,
                ev.target.checked
                  ? {
                      notifyOwner: true,
                      notifyE164: undefined,
                      notifyRef: undefined,
                      notifyFirstReachTarget: undefined
                    }
                  : { notifyOwner: undefined }
              )
            }
          />
          Text the call summary to me (your alert number)
        </label>
        {Boolean(step.reachTeammate) && (
          <label className="flex items-center gap-2 text-xs text-parchment/70">
            <input
              type="checkbox"
              checked={Boolean(step.notifyFirstReachTarget)}
              onChange={(ev) =>
                patchStep(
                  index,
                  ev.target.checked
                    ? {
                        notifyFirstReachTarget: true,
                        notifyOwner: undefined,
                        notifyE164: undefined,
                        notifyRef: undefined
                      }
                    : { notifyFirstReachTarget: undefined }
                )
              }
            />
            Text the summary to whichever teammate rang first on this call
          </label>
        )}
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={Boolean(step.copySummaryToAssignedAgent)}
            onChange={(ev) =>
              patchStep(
                index,
                ev.target.checked
                  ? { copySummaryToAssignedAgent: true }
                  : { copySummaryToAssignedAgent: undefined }
              )
            }
          />
          Also text the call summary to the contact&apos;s assigned agent
        </label>
        {!step.notifyOwner && !step.notifyFirstReachTarget && (
          <ContactRefPicker
            label="Text the summary to (E.164, e.g. +16025551234)"
            placeholder="+16025551234"
            textValue={step.notifyE164 ?? ""}
            refValue={step.notifyRef}
            people={people}
            onChangeText={(v) =>
              patchStep(index, { notifyE164: v.trim() ? v.trim() : undefined })
            }
            onChangeRef={(ref) => patchStep(index, { notifyRef: ref, notifyE164: undefined })}
            help="After the call, the AI texts this number a summary and transcript."
          />
        )}
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={transferOn}
            onChange={(ev) =>
              patchStep(index, {
                transfer: ev.target.checked ? { toE164: "" } : undefined,
                // One handoff style per step: mirror the reach checkbox,
                // which clears transfer. Without this, checking transfer
                // left the ladder in place and save-time cleanup silently
                // kept the ladder and dropped the transfer.
                ...(ev.target.checked ? { reachTeammate: undefined } : {})
              })
            }
          />
          Live-transfer the call to a person when they say it&apos;s a good time
        </label>
        {transferOn && (
          <div className="space-y-2 rounded border border-parchment/10 p-2">
            <ContactRefPicker
              label="Transfer the call to (E.164, e.g. +16025551234)"
              placeholder="+16025551234"
              textValue={step.transfer?.toE164 ?? ""}
              refValue={step.transfer?.toRef}
              people={people}
              onChangeText={(v) =>
                patchStep(index, {
                  transfer: { ...step.transfer, toE164: v.trim() ? v.trim() : undefined }
                })
              }
              onChangeRef={(ref) =>
                patchStep(index, {
                  transfer: { ...step.transfer, toRef: ref, toE164: undefined }
                })
              }
              help="When the person confirms now is a good time, the AI connects them to this number."
            />
            <Field
              label="Heads-up text sent to them as the transfer starts (optional)"
              value={step.transfer?.preSmsTemplate ?? ""}
              onChange={(v) =>
                patchStep(index, {
                  transfer: { ...step.transfer, preSmsTemplate: v.trim() ? v : undefined }
                })
              }
              textarea
              help='e.g. "LIVE TRANSFER incoming: {{vars.lead_name}} ({{vars.lead_phone}}). Pick up!"'
            />
          </div>
        )}
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={Boolean(step.reachTeammate)}
            onChange={(ev) =>
              patchStep(index, {
                reachTeammate: ev.target.checked ? { refs: [] } : undefined,
                ...(ev.target.checked ? { transfer: undefined } : {})
              })
            }
          />
          Reach a teammate on a second line (the AI keeps them talking while phones ring)
        </label>
        {Boolean(step.reachTeammate) && (
          <div className="space-y-2 rounded border border-parchment/10 p-2">
            {[0, 1, 2].map((slot) => (
              <ContactRefPicker
                key={slot}
                label={
                  slot === 0
                    ? "Try first (saved contact)"
                    : slot === 1
                      ? "Then try (optional)"
                      : "Last resort (optional)"
                }
                placeholder="pick a saved contact"
                textValue=""
                refValue={step.reachTeammate?.refs?.[slot]}
                people={people}
                employeesOnly
                onChangeText={() => undefined}
                onChangeRef={(ref) => {
                  const refs = [...(step.reachTeammate?.refs ?? [])];
                  if (ref) refs[slot] = ref;
                  else refs.splice(slot, 1);
                  patchStep(index, {
                    reachTeammate: { ...step.reachTeammate, refs: refs.filter(Boolean) }
                  });
                }}
                help={
                  slot === 0
                    ? "Teammates ring IN ORDER on a separate line; the person on the call never hears ringback, and the AI explains honestly if nobody picks up."
                    : undefined
                }
              />
            ))}
            <div>
              <label className="block text-xs font-medium text-parchment/60 mb-1">
                Take turns ringing first
              </label>
              <select
                className="w-full rounded-md border border-parchment/15 bg-deep-ink/40 px-3 py-2 text-sm text-parchment"
                value={String(step.reachTeammate?.rotateFirst ?? "")}
                onChange={(ev) => {
                  const v = ev.target.value;
                  patchStep(index, {
                    reachTeammate: {
                      refs: [],
                      ...step.reachTeammate,
                      rotateFirst: v ? Number(v) : undefined
                    }
                  });
                }}
              >
                <option value="">Off (always ring in the order above)</option>
                <option value="2">First two alternate call by call</option>
                <option value="3">First three rotate call by call</option>
              </select>
              <p className="mt-1 text-xs text-parchment/40">
                Teammates in the rotating window take turns ringing first; anyone after it keeps their spot (the last resort stays last).
              </p>
            </div>
            <label className="flex items-center gap-2 text-xs text-parchment/70">
              <input
                type="checkbox"
                checked={Boolean(step.reachTeammate?.reachAssignedAgentFirst)}
                onChange={(ev) =>
                  patchStep(index, {
                    reachTeammate: {
                      refs: [],
                      ...step.reachTeammate,
                      reachAssignedAgentFirst: ev.target.checked ? true : undefined
                    }
                  })
                }
              />
              Ring the contact&apos;s assigned agent first
            </label>
            <Field
              label="Each phone rings for (seconds, optional)"
              value={
                step.reachTeammate?.ringSeconds === undefined
                  ? ""
                  : String(step.reachTeammate.ringSeconds)
              }
              onChange={(v) => {
                const n = Number(v.trim());
                patchStep(index, {
                  reachTeammate: {
                    refs: [],
                    ...step.reachTeammate,
                    ringSeconds: v.trim() && Number.isFinite(n) ? n : undefined
                  }
                });
              }}
              help="Default 20. After this long unanswered, the next teammate's phone rings."
            />
            <Field
              label="Heads-up text sent to each teammate as their phone rings (optional)"
              value={step.reachTeammate?.preSmsTemplate ?? ""}
              onChange={(v) =>
                patchStep(index, {
                  reachTeammate: {
                    refs: [],
                    ...step.reachTeammate,
                    preSmsTemplate: v.trim() ? v : undefined
                  }
                })
              }
              textarea
              help='e.g. "Seller on the line NOW: {{vars.lead_name}} ({{vars.lead_phone}}). Pick up!"'
            />
          </div>
        )}
        <CallWindowFields
          value={step.callWindow ?? null}
          timezoneInput={timezoneInput}
          onChange={(cw) => patchStep(index, { callWindow: cw ?? undefined })}
        />
        <LocationIdField
          value={step.locationId ?? ""}
          onChange={(v) => patchStep(index, { locationId: v.trim() ? v.trim() : undefined })}
        />
        <Field
          label="Give up waiting for the outcome after (minutes, optional)"
          value={step.waitMinutes === undefined ? "" : String(step.waitMinutes)}
          onChange={(v) => {
            const n = Number(v.trim());
            patchStep(index, {
              waitMinutes: v.trim() && Number.isFinite(n) ? n : undefined
            });
          }}
          help="Default 45. Only a safety net for a lost hangup notification: a call that ends normally continues the workflow right away. Lower it (e.g. 20) when a later step, like offering the lead to your team, should not wait long."
        />
        <Field
          label="Save the call outcome as"
          value={step.saveAs ?? "call_outcome"}
          onChange={(v) => patchStep(index, { saveAs: v.trim() ? v : undefined })}
          help="Later steps can branch on it: transferred / answered / no_answer / not_placed / failed."
        />
        <p className="text-[11px] text-parchment/40">
          The workflow pauses while the call happens and continues once it ends, with the
          outcome saved. Calls use your voice minutes like any other AI call.
        </p>
      </div>
    );
  }
  if (step.type === "goal") {
    const kindLabel: Record<(typeof GOAL_EVENT_KINDS)[number], string> = {
      replied: "They text back",
      appointment_booked: "An appointment is booked",
      tag_added: "A tag is added to the contact",
      claimed: "A teammate claims the lead"
    };
    return (
      <div className="space-y-2">
        <Field
          label="Goal name"
          value={step.label}
          onChange={(v) => patchStep(index, { label: v })}
          help='Shown on the canvas and in run history, e.g. "Appointment booked".'
        />
        <label className={labelClass}>Jump here the moment any of these happen</label>
        {step.events.map((ev, ei) => (
          <div key={ei} className="flex gap-2">
            <select
              className={inputClass}
              value={ev.kind}
              onChange={(e) => {
                const kind = e.target.value as (typeof GOAL_EVENT_KINDS)[number];
                patchStep(index, {
                  events: step.events.map((x, xi) =>
                    xi === ei
                      ? kind === "tag_added"
                        ? { kind, tag: x.tag ?? "" }
                        : { kind }
                      : x
                  )
                });
              }}
            >
              {GOAL_EVENT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {kindLabel[k]}
                </option>
              ))}
            </select>
            {ev.kind === "tag_added" && (
              <input
                className={inputClass}
                value={ev.tag ?? ""}
                placeholder="Appointment Scheduled"
                onChange={(e) =>
                  patchStep(index, {
                    events: step.events.map((x, xi) =>
                      xi === ei ? { ...x, tag: e.target.value } : x
                    )
                  })
                }
              />
            )}
            {step.events.length > 1 && (
              <button
                onClick={() =>
                  patchStep(index, { events: step.events.filter((_, xi) => xi !== ei) })
                }
                className="text-parchment/40 hover:text-spark-orange"
                aria-label="Remove goal event"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
        ))}
        {step.events.length < MAX_GOAL_EVENTS && (
          <button
            onClick={() =>
              patchStep(index, { events: [...step.events, { kind: "replied" as const }] })
            }
            className="text-xs text-signal-teal hover:underline"
          >
            + milestone
          </button>
        )}
        <p className="text-[11px] text-parchment/40">
          When the milestone happens, this lead&apos;s run skips everything between where it is
          and this checkpoint, so someone who already converted stops getting follow-ups. If
          the run reaches this step normally, it just passes through.
        </p>
      </div>
    );
  }
  if (step.type === "ring_handoff") {
    return (
      <div className="space-y-2">
        <ContactRefPicker
          label="Ring this number (E.164, e.g. +16025551234)"
          placeholder="+16025551234"
          textValue={step.toE164 ?? ""}
          refValue={step.toRef}
          people={people}
          onChangeText={(v) => patchStep(index, { toE164: v.trim() ? v.trim() : undefined })}
          onChangeRef={(ref) => patchStep(index, { toRef: ref, toE164: undefined })}
        />
        <Field
          label="Ring for (seconds before moving on)"
          value={String(step.ringSeconds ?? 20)}
          onChange={(v) => {
            const n = Number(v);
            patchStep(index, {
              ringSeconds: Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
            });
          }}
          help="If they don't pick up within this time, the next ring step (or AI takeover) runs."
        />
      </div>
    );
  }
  if (step.type === "voice_ai_intake") {
    const fields = step.captureFields ?? [];
    return (
      <div className="space-y-2">
        <ContactRefPicker
          label="Text the summary to (E.164, e.g. +16025551234)"
          placeholder="+16025551234"
          textValue={step.notifyE164 ?? ""}
          refValue={step.notifyRef}
          people={people}
          onChangeText={(v) => patchStep(index, { notifyE164: v.trim() ? v.trim() : undefined })}
          onChangeRef={(ref) => patchStep(index, { notifyRef: ref, notifyE164: undefined })}
          help="After the AI talks to the caller, it texts this number a summary and transcript."
        />
        <Field
          label="AI persona / instructions (optional)"
          value={step.persona ?? ""}
          onChange={(v) => patchStep(index, { persona: v.trim() ? v : undefined })}
          textarea
          help="How the AI should introduce itself and what to ask, e.g. 'Amy's assistant taking a message.'"
        />
        <label className={labelClass}>Details to capture from the caller</label>
        {fields.map((f, fi) => (
          <div key={fi} className="flex gap-2">
            <input
              className={inputClass}
              value={f}
              placeholder="e.g. name"
              onChange={(ev) =>
                patchStep(index, {
                  captureFields: fields.map((x, xi) => (xi === fi ? ev.target.value : x))
                })
              }
            />
            <button
              onClick={() => {
                const next = fields.filter((_, xi) => xi !== fi);
                patchStep(index, { captureFields: next.length ? next : undefined });
              }}
              className="text-parchment/40 hover:text-spark-orange"
              aria-label="Remove field"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        ))}
        <button
          onClick={() => patchStep(index, { captureFields: [...fields, ""] })}
          className="text-xs text-signal-teal hover:underline"
        >
          + detail
        </button>
        <ContactRefPicker
          label="Also text the summary to (optional)"
          placeholder="+16025551234"
          textValue={step.alsoNotifyE164 ?? ""}
          refValue={step.alsoNotifyRef}
          people={people}
          onChangeText={(v) =>
            patchStep(index, { alsoNotifyE164: v.trim() ? v.trim() : undefined })
          }
          onChangeRef={(ref) => patchStep(index, { alsoNotifyRef: ref, alsoNotifyE164: undefined })}
          help="A second copy of the same summary, e.g. the details go to the agent working the lead and a copy to you."
        />
        <div className="rounded-md border border-parchment/10 p-3 space-y-2">
          <label className="flex items-center gap-2 text-sm text-parchment/70">
            <input
              type="checkbox"
              checked={step.answerFirst === true}
              onChange={(ev) =>
                patchStep(index, {
                  answerFirst: ev.target.checked ? true : undefined,
                  ...(ev.target.checked
                    ? {}
                    : {
                        acceptDigits: undefined,
                        mediaStartSeconds: undefined,
                        briefFromSmsContaining: undefined,
                        acceptOnPrompt: undefined
                      })
                })
              }
            />
            The AI answers this call itself
          </label>
          <p className="text-[11px] text-parchment/40">
            Instead of ringing the people above, the AI picks up immediately and handles the
            whole call. They become the backup, rung only if the AI cannot run (no voice
            minutes left, or the AI is offline). Use it for a partner line where accepting on
            the call is what wins the lead.
          </p>
          {step.answerFirst === true && (
            <>
              <label className="flex items-center gap-2 text-sm text-parchment/70">
                <input
                  type="checkbox"
                  checked={Boolean(step.acceptOnPrompt)}
                  onChange={(ev) =>
                    patchStep(index, {
                      // The two accept styles own the same keypress, so turning
                      // one on clears the other rather than saving an invalid flow.
                      acceptOnPrompt: ev.target.checked ? { digit: "1" } : undefined,
                      ...(ev.target.checked
                        ? { acceptDigits: undefined, mediaStartSeconds: undefined }
                        : {})
                    })
                  }
                />
                Press the key when the recording asks for it
              </label>
              <p className="text-[11px] text-parchment/40">
                The AI listens to the partner&apos;s announcement and presses the moment it is
                asked to accept, instead of guessing how long the announcement runs. It stays
                silent until a real person is connected.
              </p>
              {step.acceptOnPrompt ? (
                <>
                  <Field
                    label="Key to press when asked"
                    value={step.acceptOnPrompt.digit}
                    onChange={(v) => {
                      const digit = v.trim();
                      if (!/^[0-9*#]$/.test(digit)) return;
                      patchStep(index, {
                        acceptOnPrompt: { ...step.acceptOnPrompt!, digit }
                      });
                    }}
                    help='The key the announcement asks for, e.g. "1" for "press 1 to accept".'
                  />
                  <Field
                    label="Press it anyway after this long (seconds)"
                    value={String(step.acceptOnPrompt.fallbackSeconds ?? 20)}
                    onChange={(v) => {
                      const n = Number(v);
                      patchStep(index, {
                        acceptOnPrompt: {
                          ...step.acceptOnPrompt!,
                          fallbackSeconds:
                            Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined
                        }
                      });
                    }}
                    help="Backstop for an announcement the AI does not recognize. Not pressing at all would lose the lead, so it presses blind once this long has passed."
                  />
                </>
              ) : (
                <>
              <Field
                label="Press these keys after answering"
                value={(step.acceptDigits ?? [])
                  .map((d) => `${d.digit}@${d.afterSeconds ?? 0}`)
                  .join(", ")}
                onChange={(v) => {
                  // "1@3, 1@2" reads as: press 1 after 3s, then 1 after 2 more.
                  const parsed = v
                    .split(",")
                    .map((chunk) => chunk.trim())
                    .filter(Boolean)
                    .map((chunk) => {
                      const [digit, secs] = chunk.split("@");
                      const raw = (secs ?? "").trim();
                      const n = Number(raw);
                      // A written "@0" MUST persist as 0: omitting it would mean
                      // "no wait chosen", which the engine reads as the
                      // announcement default, the opposite of what was typed.
                      const authored = raw.length > 0 && Number.isFinite(n) && n >= 0;
                      return {
                        digit: (digit ?? "").trim(),
                        ...(authored ? { afterSeconds: Math.round(n) } : {})
                      };
                    })
                    .filter((d) => /^[0-9*#]$/.test(d.digit));
                  patchStep(index, { acceptDigits: parsed.length ? parsed : undefined });
                }}
                help='Digit@seconds, in order, e.g. "1@3" presses 1 three seconds in, once the announcement has played. Blank presses 1 after 3 seconds.'
              />
              <Field
                label="Wait this long before the AI speaks (seconds)"
                value={String(step.mediaStartSeconds ?? 2)}
                onChange={(v) => {
                  const n = Number(v);
                  patchStep(index, {
                    mediaStartSeconds:
                      Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined
                  });
                }}
                help="Time for the partner to connect the customer after you accept, so the AI does not greet hold music. The keys plus this wait cannot exceed 5 seconds total."
              />
                </>
              )}
              <Field
                label="Brief the AI from the alert text containing (optional)"
                value={step.briefFromSmsContaining ?? ""}
                onChange={(v) =>
                  patchStep(index, { briefFromSmsContaining: v.trim() ? v.trim() : undefined })
                }
                help='e.g. "HomeLight Referral". The newest text containing this becomes what the AI already knows when it picks up, since the call arrives seconds after the alert.'
              />
            </>
          )}
        </div>
      </div>
    );
  }
  if (step.type === "voice_brief") {
    return (
      <div className="space-y-2">
        <Field
          label="The line whose live call to brief (E.164)"
          value={step.fromE164 ?? ""}
          onChange={(v) => patchStep(index, { fromE164: v.trim() })}
          help="The number the call came FROM, e.g. the referral partner's line. Nothing happens when no call from it is live."
        />
        <Field
          label="What the AI should now know"
          value={step.noteTemplate ?? ""}
          onChange={(v) => patchStep(index, { noteTemplate: v })}
          textarea
          help='Rendered from this run, e.g. "Client notes: {{vars.lead_notes}}. Property: {{vars.lead_address}}." The AI works it in and tells them their details came through, so they never repeat themselves.'
        />
        <Field
          label="Only brief a call started within (minutes)"
          value={String(step.withinMinutes ?? 30)}
          onChange={(v) => {
            const n = Number(v);
            patchStep(index, {
              withinMinutes: Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
            });
          }}
        />
      </div>
    );
  }
  if (step.type === "wait_for_call") {
    const prefix = step.capturePrefix ?? "call_";
    return (
      <div className="space-y-2">
        <Field
          label="The line whose call to wait for (E.164)"
          value={step.fromE164 ?? ""}
          onChange={(v) => patchStep(index, { fromE164: v.trim() })}
          help="The number the call came FROM, e.g. the referral partner's line. If there is no call, this step just continues."
        />
        <Field
          label="Only wait on a call started within (minutes)"
          value={String(step.withinMinutes ?? 30)}
          onChange={(v) => {
            const n = Number(v);
            patchStep(index, {
              withinMinutes: Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
            });
          }}
        />
        <Field
          label="Give up waiting after (minutes)"
          value={String(step.timeoutMinutes ?? 60)}
          onChange={(v) => {
            const n = Number(v);
            patchStep(index, {
              timeoutMinutes: Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
            });
          }}
          help="A long call should never strand the follow-up. When this lapses the workflow carries on anyway."
        />
        <Field
          label="Wait this long for a call to even start (minutes, 0 = don't wait)"
          value={String(step.awaitStartMinutes ?? 0)}
          onChange={(v) => {
            const n = Number(v);
            patchStep(index, {
              awaitStartMinutes: Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
            });
          }}
          help="Leave at 0 and this step only attaches to a call already in progress. Set it and the workflow checks once a minute for one to begin. Keep it small (2 to 5): everything after this step waits too, so a big number delays telling your team about the lead."
        />
        <Field
          label="Save the outcome as"
          value={step.saveAs ?? "call_outcome"}
          onChange={(v) => patchStep(index, { saveAs: v.trim() ? v.trim() : undefined })}
          help='"answered" when there was a call, "no_call" when there was not.'
        />
        <p className="text-[11px] text-parchment/40">
          What the AI captured on the call lands in {`{{vars.${prefix}phone}}`},{" "}
          {`{{vars.${prefix}name}}`}, {`{{vars.${prefix}address}}`} and so on, kept separate from
          anything the partner&apos;s own page gave you so you can show both.
        </p>
        <Field
          label="Also fill in these when still empty (optional)"
          value={(step.backfill ?? []).map((b) => `${b.from}->${b.to}`).join(", ")}
          onChange={(v) => {
            // "phone->lead_phone, name->lead_name" reads as: if the partner
            // never gave us one, use what the person said on the call.
            const parsed = v
              .split(",")
              .map((chunk) => chunk.trim())
              .filter(Boolean)
              .map((chunk) => {
                const [from, to] = chunk.split("->");
                return { from: (from ?? "").trim(), to: (to ?? "").trim() };
              })
              .filter((b) => /^[a-z][a-z0-9_]*$/.test(b.from) && /^[a-z][a-z0-9_]*$/.test(b.to));
            patchStep(index, { backfill: parsed.length ? parsed : undefined });
          }}
          help='e.g. "phone->lead_phone". Only fills a detail nothing else supplied, so a value the partner did send always wins.'
        />
      </div>
    );
  }
  if (step.type === "voice_transfer") {
    return (
      <div className="space-y-2">
        <ContactRefPicker
          label="Connect the caller to (E.164, e.g. +16025551234)"
          placeholder="+16025551234"
          textValue={step.toE164 ?? ""}
          refValue={step.toRef}
          people={people}
          onChangeText={(v) => patchStep(index, { toE164: v.trim() ? v.trim() : undefined })}
          onChangeRef={(ref) => patchStep(index, { toRef: ref, toE164: undefined })}
        />
        <Field
          label="Say this to the caller first (optional)"
          value={step.whisper ?? ""}
          onChange={(v) => patchStep(index, { whisper: v.trim() ? v : undefined })}
          help="A short message played to the caller before they're connected, e.g. 'Connecting you now.'"
        />
        <label className="flex items-center gap-2 text-xs text-parchment/70">
          <input
            type="checkbox"
            checked={step.missedCallback !== false}
            onChange={(ev) =>
              patchStep(index, { missedCallback: ev.target.checked ? undefined : false })
            }
          />
          Call the caller back when nobody answers
        </label>
        <p className="text-[11px] text-parchment/40">
          When no one on the ladder picks up, the caller hears that you will call them right
          back, and every number on the ladder gets a missed-transfer text. Uncheck to just
          hang up instead.
        </p>
      </div>
    );
  }
  if (step.type === "arm_voice_transfer") {
    return (
      <div className="space-y-2">
        <ContactRefPicker
          label="Send the expected call to (E.164, e.g. +16025551234)"
          placeholder="+16025551234"
          textValue={step.toE164 ?? ""}
          refValue={step.toRef}
          people={people}
          onChangeText={(v) => patchStep(index, { toE164: v.trim() ? v.trim() : undefined })}
          onChangeRef={(ref) => patchStep(index, { toRef: ref, toE164: undefined })}
          help="For the window below, the next incoming call that doesn't match your per-caller call routing connects straight to this person instead of the AI."
        />
        <Field
          label="Window (minutes)"
          value={String(step.windowMinutes ?? 20)}
          onChange={(v) => {
            const n = Number(v);
            patchStep(index, {
              windowMinutes: Number.isFinite(n) && n > 0 ? Math.min(120, Math.round(n)) : undefined
            });
          }}
          help="How long to expect the call (1-120 minutes; default 20). One window connects one call."
        />
        <Field
          label="Say this to the caller first (optional)"
          value={step.whisper ?? ""}
          onChange={(v) => patchStep(index, { whisper: v.trim() ? v : undefined })}
          help="A short message played to the caller before they're connected, e.g. 'Connecting you now.'"
        />
      </div>
    );
  }
  if (step.type === "outbound_call") {
    const fields = step.captureFields ?? [];
    return (
      <div className="space-y-2">
        <ContactRefPicker
          label="Default number to call (E.164, e.g. +16025551234)"
          placeholder="+16025551234"
          textValue={step.toE164 ?? ""}
          refValue={step.toRef}
          people={people}
          onChangeText={(v) => patchStep(index, { toE164: v.trim() ? v.trim() : undefined })}
          onChangeRef={(ref) => patchStep(index, { toRef: ref, toE164: undefined })}
          help="Pre-fills the callee when you press Place call. You can override it for a one-off call."
        />
        <ContactRefPicker
          label="Text the summary to (E.164, e.g. +16025551234)"
          placeholder="+16025551234"
          textValue={step.notifyE164 ?? ""}
          refValue={step.notifyRef}
          people={people}
          onChangeText={(v) => patchStep(index, { notifyE164: v.trim() ? v.trim() : undefined })}
          onChangeRef={(ref) => patchStep(index, { notifyRef: ref, notifyE164: undefined })}
          help="After the AI talks to the callee, it texts this number a summary and transcript."
        />
        <Field
          label="AI persona / instructions (optional)"
          value={step.persona ?? ""}
          onChange={(v) => patchStep(index, { persona: v.trim() ? v : undefined })}
          textarea
          help="How the AI should introduce itself and what to say, e.g. 'Amy's assistant following up on your inquiry.'"
        />
        <label className={labelClass}>Details to capture from the callee</label>
        {fields.map((f, fi) => (
          <div key={fi} className="flex gap-2">
            <input
              className={inputClass}
              value={f}
              placeholder="e.g. name"
              onChange={(ev) =>
                patchStep(index, {
                  captureFields: fields.map((x, xi) => (xi === fi ? ev.target.value : x))
                })
              }
            />
            <button
              onClick={() => {
                const next = fields.filter((_, xi) => xi !== fi);
                patchStep(index, { captureFields: next.length ? next : undefined });
              }}
              className="text-parchment/40 hover:text-spark-orange"
              aria-label="Remove field"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        ))}
        <button
          onClick={() => patchStep(index, { captureFields: [...fields, ""] })}
          className="text-xs text-signal-teal hover:underline"
        >
          + detail
        </button>
      </div>
    );
  }
  if (step.type === "http_call") {
    return (
      <div className="space-y-2">
        <Field label="Integration label" value={step.label} onChange={(v) => patchStep(index, { label: v })} />
        <div>
          <label className={labelClass}>Method</label>
          <select
            className={inputClass}
            value={step.method ?? "POST"}
            onChange={(ev) => patchStep(index, { method: ev.target.value })}
          >
            {HTTP_METHODS.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>
        <Field label="Path" value={step.path ?? ""} onChange={(v) => patchStep(index, { path: v })} />
        <Field
          label="Body template"
          value={step.bodyTemplate ?? ""}
          onChange={(v) => patchStep(index, { bodyTemplate: v })}
          textarea
        />
        <Field
          label="Save response as"
          value={step.saveAs ?? ""}
          onChange={(v) => patchStep(index, { saveAs: v })}
        />
      </div>
    );
  }
  // branch: paths + nested steps are authored in the visual canvas builder;
  // the classic form shows the step header/help only.
  return (
    <p className="text-[11px] text-parchment/40">
      This step splits the workflow into paths. Edit its paths in the visual builder.
    </p>
  );
}

/** The comparison a `when` guard can use; mirrors whenSchema's mutually-exclusive keys. */
type WhenOperator = "contains" | "equals" | "notEquals" | "blank";

function whenOperatorOf(cond: {
  equals?: string;
  notEquals?: string;
  contains?: string;
  blank?: boolean;
}): WhenOperator {
  if (cond.blank === true) return "blank";
  if (cond.equals !== undefined) return "equals";
  if (cond.notEquals !== undefined) return "notEquals";
  return "contains";
}

function whenCondition(
  variable: string,
  operator: WhenOperator,
  value: string,
  caseInsensitive: boolean | undefined
): StepCondition {
  const next: StepCondition =
    operator === "blank"
      ? { var: variable, blank: true }
      : operator === "equals"
        ? { var: variable, equals: value }
        : operator === "notEquals"
          ? { var: variable, notEquals: value }
          : { var: variable, contains: value };
  if (caseInsensitive !== undefined) next.caseInsensitive = caseInsensitive;
  return next;
}

/**
 * Optional "Only run when" guard per step. Lets the author gate a step on a var
 * an EARLIER step produced (e.g. run the buyer SMS only when lead_type contains
 * "buyer", or notify differently when phone_lead_type does not equal "none").
 * Writes `when` straight onto the step so the zod schema round-trips it; toggling
 * off clears it (undefined → dropped on JSON save).
 */
function WhenEditor({
  step,
  index,
  earlierVars,
  patchStep,
  examples
}: {
  step: FlowStep;
  index: number;
  earlierVars: string[];
  patchStep: (index: number, patch: Record<string, unknown>) => void;
  examples: AiFlowExampleCopy;
}) {
  const when = step.when;
  const operator: WhenOperator = when ? whenOperatorOf(when) : "contains";
  const value = when?.equals ?? when?.notEquals ?? when?.contains ?? "";

  const setWhen = (next: StepCondition) => patchStep(index, { when: next });

  const buildWhen = (over: Partial<{ var: string; operator: WhenOperator; value: string }>) => {
    const v = over.var ?? when?.var ?? earlierVars[0] ?? "";
    const op = over.operator ?? operator;
    const val = over.value ?? value;
    // Carry through a non-default caseInsensitive flag set elsewhere (e.g. AI
    // authoring or a hand-edited definition); the editor doesn't surface it, so
    // rebuilding the object would otherwise silently reset it to the default.
    return whenCondition(v, op, val, when?.caseInsensitive);
  };

  return (
    <div className="rounded-md border border-parchment/10 bg-deep-ink/30 px-3 py-2">
      <label className="flex items-center gap-2 text-xs text-parchment/70">
        <input
          type="checkbox"
          checked={Boolean(when)}
          onChange={(ev) =>
            patchStep(index, { when: ev.target.checked ? buildWhen({}) : undefined })
          }
        />
        Only run when…
      </label>
      {when && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <select
            className={`${inputClass} w-auto`}
            value={when.var}
            onChange={(ev) => setWhen(buildWhen({ var: ev.target.value }))}
          >
            {earlierVars.length === 0 && <option value="">(no earlier variables)</option>}
            {!earlierVars.includes(when.var) && when.var !== "" && (
              <option value={when.var}>{when.var}</option>
            )}
            {earlierVars.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
          <select
            className={`${inputClass} w-auto`}
            value={operator}
            onChange={(ev) => setWhen(buildWhen({ operator: ev.target.value as WhenOperator }))}
          >
            <option value="contains">contains</option>
            <option value="equals">equals</option>
            <option value="notEquals">does not equal</option>
            <option value="blank">is blank</option>
          </select>
          {operator !== "blank" && (
            <input
              className={`${inputClass} flex-1`}
              value={value}
              placeholder={examples.whenValuePlaceholder}
              onChange={(ev) => setWhen(buildWhen({ value: ev.target.value }))}
            />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Config panel for a branch step (visual builder only): the question, each
 * path's label + condition, and add/remove path controls. The steps INSIDE a
 * path are edited on the canvas itself, not here.
 */
function BranchFields({
  step,
  earlierVars,
  patch,
  examples
}: {
  step: BranchStep;
  earlierVars: string[];
  patch: (p: Record<string, unknown>) => void;
  examples: AiFlowExampleCopy;
}) {
  const setArm = (armId: string, armPatch: Partial<BranchStep["branches"][number]>) =>
    patch({
      branches: step.branches.map((a) => (a.id === armId ? { ...a, ...armPatch } : a))
    });
  return (
    <div className="space-y-2">
      <Field
        label="Question (the label shown on the canvas)"
        value={step.question}
        onChange={(v) => patch({ question: v })}
      />
      {step.branches.map((arm, ai) => (
        <div
          key={arm.id}
          className="rounded-md border border-parchment/10 bg-deep-ink/30 p-3 space-y-2"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-parchment/60">Path {ai + 1}</span>
            {step.branches.length > 1 && (
              <button
                onClick={() => patch({ branches: step.branches.filter((a) => a.id !== arm.id) })}
                aria-label="Remove path"
                title={
                  arm.steps.length > 0
                    ? `Removes this path AND its ${arm.steps.length} step(s)`
                    : "Remove this path"
                }
              >
                <Trash2 className="h-4 w-4 text-parchment/40 hover:text-spark-orange" />
              </button>
            )}
          </div>
          <Field label="Label" value={arm.label} onChange={(v) => setArm(arm.id, { label: v })} />
          <ArmConditionEditor
            condition={arm.condition}
            earlierVars={earlierVars}
            examples={examples}
            onChange={(c) => setArm(arm.id, { condition: c })}
          />
          {arm.steps.length > 0 && (
            <p className="text-[11px] text-parchment/40">
              {arm.steps.length} step(s) on this path, edit them on the canvas above.
            </p>
          )}
        </div>
      ))}
      {step.branches.length < MAX_BRANCH_ARMS && (
        <button
          onClick={() =>
            patch({
              branches: [
                ...step.branches,
                {
                  id: freshStepId(),
                  label: `Path ${step.branches.length + 1}`,
                  condition: { var: earlierVars[0] ?? examples.contactVar, notEquals: "none" },
                  steps: []
                }
              ]
            })
          }
          className="inline-flex items-center gap-1 text-sm text-signal-teal hover:underline"
        >
          <Plus className="h-3 w-3" /> Add a path
        </button>
      )}
      <p className="text-[11px] text-parchment/40">
        Paths are checked top to bottom, the first match wins; no match runs the “None
        matched” path.
      </p>
    </div>
  );
}

/** A branch arm's condition (always present, unlike a step's optional `when`). */
function ArmConditionEditor({
  condition,
  earlierVars,
  onChange,
  examples
}: {
  condition: StepCondition;
  earlierVars: string[];
  onChange: (c: StepCondition) => void;
  examples: AiFlowExampleCopy;
}) {
  const operator: WhenOperator = whenOperatorOf(condition);
  const value = condition.equals ?? condition.notEquals ?? condition.contains ?? "";
  const build = (over: Partial<{ var: string; operator: WhenOperator; value: string }>) => {
    const v = over.var ?? condition.var;
    const op = over.operator ?? operator;
    const val = over.value ?? value;
    return whenCondition(v, op, val, condition.caseInsensitive);
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        className={`${inputClass} w-auto`}
        value={condition.var}
        onChange={(ev) => onChange(build({ var: ev.target.value }))}
      >
        {earlierVars.length === 0 && <option value="">(no earlier variables)</option>}
        {!earlierVars.includes(condition.var) && condition.var !== "" && (
          <option value={condition.var}>{condition.var}</option>
        )}
        {earlierVars.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
      <select
        className={`${inputClass} w-auto`}
        value={operator}
        onChange={(ev) => onChange(build({ operator: ev.target.value as WhenOperator }))}
      >
        <option value="contains">contains</option>
        <option value="equals">equals</option>
        <option value="notEquals">does not equal</option>
        <option value="blank">is blank</option>
      </select>
      {operator !== "blank" && (
        <input
          className={`${inputClass} flex-1`}
          value={value}
          placeholder={examples.whenValuePlaceholder}
          onChange={(ev) => onChange(build({ value: ev.target.value }))}
        />
      )}
    </div>
  );
}

const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * Per-step calling window on a place_ai_call step.
 *
 * Separate from TimeWindowFields because the interesting choice here is the
 * one the flow-level window cannot express: what happens OUTSIDE the hours.
 * Skipping only the call keeps the rest of the workflow on time, which is what
 * a follow-up attempt wants; deferring holds everything, which is what a
 * single-call workflow usually wants.
 */
function CallWindowFields({
  value,
  timezoneInput,
  onChange
}: {
  value: CallWindow | null;
  timezoneInput: FlowEditorTimezoneInput;
  onChange: (v: CallWindow | null) => void;
}) {
  return (
    <section className="space-y-2">
      <label className="flex items-center gap-2 text-xs text-parchment/70">
        <input
          type="checkbox"
          checked={Boolean(value)}
          onChange={(ev) =>
            onChange(
              ev.target.checked ? defaultEnabledCallWindow(timezoneInput) : null
            )
          }
        />
        Only place this call during certain hours
      </label>
      {value && (
        <div className="space-y-2 rounded border border-parchment/10 p-2">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <Field
              label="Can call from (24h HH:MM)"
              value={value.start}
              onChange={(v) => onChange({ ...value, start: v })}
            />
            <Field
              label="Until (24h HH:MM)"
              value={value.end}
              onChange={(v) => onChange({ ...value, end: v })}
            />
            <Field
              label="Time zone"
              value={value.timezone}
              onChange={(v) => onChange({ ...value, timezone: v })}
            />
          </div>
          <div>
            <label className={labelClass}>Days (default: every day)</label>
            <div className="flex flex-wrap gap-2">
              {WEEKDAY_LABELS.map((d, di) => (
                <label key={d} className="flex items-center gap-1 text-xs text-parchment/70">
                  <input
                    type="checkbox"
                    checked={(value.daysOfWeek ?? []).includes(di)}
                    onChange={(ev) => {
                      const days = ev.target.checked
                        ? [...(value.daysOfWeek ?? []), di].sort()
                        : (value.daysOfWeek ?? []).filter((x) => x !== di);
                      onChange({ ...value, daysOfWeek: days.length > 0 ? days : undefined });
                    }}
                  />
                  {d}
                </label>
              ))}
            </div>
          </div>
          <div>
            <label className={labelClass}>Outside those hours</label>
            <select
              className={inputClass}
              value={value.outside ?? "defer"}
              onChange={(ev) =>
                onChange({ ...value, outside: ev.target.value as "defer" | "skip" })
              }
            >
              <option value="skip">Skip the call, keep the rest of the workflow moving</option>
              <option value="defer">Hold the whole workflow until the hours open</option>
            </select>
            <p className="mt-1 text-[11px] text-parchment/40">
              Skip suits a follow-up attempt: a lead that arrives at 10:40pm still gets their
              text and still reaches your team tonight, and only the call is dropped. Hold
              suits a workflow whose whole point is the call.
            </p>
          </div>
        </div>
      )}
    </section>
  );
}

/** Flow-level business-hours window (definition.timeWindow), both editor modes. */
function TimeWindowFields({
  value,
  timezoneInput,
  onChange
}: {
  value: FlowTimeWindow | null;
  timezoneInput: FlowEditorTimezoneInput;
  onChange: (v: FlowTimeWindow | null) => void;
}) {
  return (
    <section className="space-y-2">
      <label className="flex items-center gap-2 text-sm text-parchment/70">
        <input
          type="checkbox"
          checked={Boolean(value)}
          onChange={(ev) =>
            onChange(
              ev.target.checked ? defaultEnabledTimeWindow(timezoneInput) : null
            )
          }
        />
        Only contact people during business hours
      </label>
      {value && (
        <div className="space-y-2 rounded-md border border-parchment/10 bg-deep-ink/20 p-3">
          <p className="text-[11px] text-parchment/40">
            Texts, emails, notifications, and team offers outside this window wait for the
            next open slot. Reading and waiting steps still run any time.
          </p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <Field
              label="Opens (24h HH:MM)"
              value={value.start}
              onChange={(v) => onChange({ ...value, start: v })}
            />
            <Field
              label="Closes (24h HH:MM)"
              value={value.end}
              onChange={(v) => onChange({ ...value, end: v })}
            />
            <Field
              label="Time zone"
              value={value.timezone}
              onChange={(v) => onChange({ ...value, timezone: v })}
            />
          </div>
          <div>
            <label className={labelClass}>Days (default: every day)</label>
            <div className="flex flex-wrap gap-2">
              {WEEKDAY_LABELS.map((d, di) => (
                <label key={d} className="flex items-center gap-1 text-xs text-parchment/70">
                  <input
                    type="checkbox"
                    checked={(value.daysOfWeek ?? []).includes(di)}
                    onChange={(ev) => {
                      const days = ev.target.checked
                        ? [...(value.daysOfWeek ?? []), di].sort()
                        : (value.daysOfWeek ?? []).filter((x) => x !== di);
                      onChange({
                        ...value,
                        daysOfWeek: days.length > 0 ? days : undefined
                      });
                    }}
                  />
                  {d}
                </label>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

/** Content equality for two noMatchVars records (order-insensitive). */
function sameNoMatchVars(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined
): boolean {
  if (a === undefined || b === undefined) return a === b;
  const ak = Object.keys(a);
  return ak.length === Object.keys(b).length && ak.every((k) => a[k] === b[k]);
}

/**
 * `email_extract.noMatchVars` editor: "name = value" lines.
 *
 * Keeps the RAW text in local state and publishes only the lines that parse.
 * Deriving the textarea's value from the parsed record looked simpler and was
 * unusable: a half-typed line has no "=" yet, so the parse dropped it and the
 * controlled value snapped back on every keystroke, nothing could be typed,
 * only a finished line pasted (Bugbot, PR #1401).
 *
 * The buffer re-seeds whenever `value` changes to something OTHER than what
 * this field last published (React's adjust-state-during-render pattern):
 * an AI regenerate can replace the step in place while REUSING its id, so the
 * call site's `key={step.id}` remount alone would keep the previous draft and
 * a later keystroke would overwrite the regenerated record with it (Bugbot's
 * second catch on the same PR). While typing, the round-tripped prop is
 * content-equal to what was just published, so the guard never fights the
 * keyboard.
 */
function NoMatchVarsField({
  value,
  onChange
}: {
  value: Record<string, string> | undefined;
  onChange: (v: Record<string, string> | undefined) => void;
}) {
  const toText = (rec: Record<string, string> | undefined) =>
    Object.entries(rec ?? {})
      .map(([k, v]) => `${k} = ${v}`)
      .join("\n");
  const [text, setText] = useState(() => toText(value));
  const [lastKnown, setLastKnown] = useState(value);
  if (!sameNoMatchVars(value, lastKnown)) {
    setLastKnown(value);
    setText(toText(value));
  }
  return (
    <Field
      label="When no email matches, set (optional; one per line, name = value)"
      value={text}
      onChange={(raw) => {
        setText(raw);
        const entries = raw
          .split("\n")
          .map((line) => {
            const eq = line.indexOf("=");
            if (eq < 0) return null;
            const name = line.slice(0, eq).trim();
            const val = line.slice(eq + 1).trim();
            return name && val ? ([name, val] as const) : null;
          })
          .filter((e): e is readonly [string, string] => e !== null);
        const next = entries.length > 0 ? Object.fromEntries(entries) : undefined;
        setLastKnown(next);
        onChange(next);
      }}
      help='Without this, finding no email writes nothing at all, and a later step waiting on e.g. "status is missing" never runs. Example line: u1_status = missing'
      textarea
    />
  );
}

type ForceWhenTextRule = { contains: string; set: Record<string, string> };

/** One rule per line: `phrase | var = value; var2 = value2`. Blank lines drop. */
function formatForceWhenText(rules: ForceWhenTextRule[] | undefined): string {
  if (!rules?.length) return "";
  return rules
    .map((rule) => {
      const sets = Object.entries(rule.set)
        .map(([key, value]) => `${key} = ${value}`)
        .join("; ");
      return `${rule.contains} | ${sets}`;
    })
    .join("\n");
}

function parseForceWhenText(text: string): ForceWhenTextRule[] | undefined {
  const rules: ForceWhenTextRule[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const pipe = trimmed.indexOf("|");
    if (pipe < 0) continue;
    const contains = trimmed.slice(0, pipe).trim();
    const set: Record<string, string> = {};
    for (const part of trimmed.slice(pipe + 1).split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      const key = part.slice(0, eq).trim();
      const value = part.slice(eq + 1).trim();
      if (key && value) set[key] = value;
    }
    if (contains && Object.keys(set).length > 0) rules.push({ contains, set });
  }
  return rules.length > 0 ? rules.slice(0, 4) : undefined;
}

function sameForceRules(
  a: ForceWhenTextRule[] | undefined,
  b: ForceWhenTextRule[] | undefined
): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  return a.every((rule, i) => {
    const other = b[i];
    if (!other || rule.contains !== other.contains) return false;
    const keys = Object.keys(rule.set);
    return (
      keys.length === Object.keys(other.set).length && keys.every((key) => rule.set[key] === other.set[key])
    );
  });
}

function ForceWhenTextEditor({
  value,
  onChange
}: {
  value: ForceWhenTextRule[] | undefined;
  onChange: (next: ForceWhenTextRule[] | undefined) => void;
}) {
  // Raw text stays local. Publishing only complete lines, then feeding the
  // formatted result back into the textarea, snaps away a half-typed rule
  // (the same trap NoMatchVarsField already documents).
  const [text, setText] = useState(() => formatForceWhenText(value));
  const [lastKnown, setLastKnown] = useState(value);
  if (!sameForceRules(value, lastKnown)) {
    setLastKnown(value);
    setText(formatForceWhenText(value));
  }
  return (
    <Field
      label="Overwrite the read when the page still says"
      value={text}
      textarea
      onChange={(raw) => {
        setText(raw);
        const next = parseForceWhenText(raw);
        setLastKnown(next);
        onChange(next);
      }}
      help="The page wins over the model. One rule per line: phrase | var = value. Example: Call me to claim referral | claim_state = NOT CONFIRMED, claim by hand now"
    />
  );
}

/**
 * The "what if it already happened" markers, as one titled group instead of
 * three sibling text boxes.
 *
 * `skipWhenText` and `continueWhenText` differ by ONE thing, what happens to
 * the rest of the run, and the old layout buried that in two paragraphs of
 * help text sitting under near-identical labels ("Finish gracefully when the
 * page says" / "Treat this step as already done when the page says"). The
 * distinction is not cosmetic: a lead-accept step whose wizard finished but
 * whose last click timed out HAS accepted the lead, so ending the run there
 * loses the filing, the owner email and the team hand-off (Amy / Clever, Aug
 * 4 2026). Putting the consequence on the same line as the box is the whole
 * point of this component.
 *
 * Both stay editable rather than becoming one either/or control: the schema
 * allows both, several live flows set both, and a radio would silently drop
 * whichever the owner did not pick.
 *
 * A marker may also be an array of phrases (up to 5). The boxes are one
 * phrase per line, so an array is shown joined with newlines and a note
 * says how many phrases are set. The stored value is untouched unless the
 * owner edits the box, and an edit never flattens the array into one
 * combined needle: typing splits on newlines (trim, drop blanks, cap at
 * 5), so the two phrases stay two phrases. A single remaining phrase
 * becomes a plain string. A save without an edit keeps the array exactly
 * as it is. Commas stay inside a phrase: a stored single phrase such as
 * "Sorry, this lead was claimed" must never be split into an array, or a
 * bare "Sorry" would then match almost any page.
 *
 * While a box is focused it shows the raw typed text, held in local state:
 * parsing on every keystroke would trim each segment and drop blanks, so a
 * trailing space or newline would be erased on the next render and a
 * multi-word phrase or a second phrase could not be typed key by key. The
 * typed text is parsed into the stored value on blur (clicking Save blurs
 * the box first, so the blur commit is what the save reads). A blur that
 * changed nothing leaves the stored value alone, so focusing and leaving a
 * box does not mark the flow dirty.
 */
function parseMarkerEdit(typed: string): string | string[] | undefined {
  const phrases = typed
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .slice(0, 5);
  if (phrases.length === 0) return undefined;
  if (phrases.length === 1) return phrases[0];
  return phrases;
}

function sameMarker(
  a: string | string[] | undefined,
  b: string | string[] | undefined
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => v === b[i])
    );
  }
  return false;
}

function AlreadyDoneMarkers({
  stopValue,
  continueValue,
  onChangeStop,
  onChangeContinue,
  trigger,
  stopExample,
  stopMeaning,
  continueExample,
  continueMeaning
}: {
  stopValue: string | string[];
  continueValue: string | string[];
  onChangeStop: (v: string | string[] | undefined) => void;
  onChangeContinue: (v: string | string[] | undefined) => void;
  /** What has to happen before these are even consulted. */
  trigger: string;
  stopExample: string;
  stopMeaning: string;
  continueExample: string;
  continueMeaning: string;
}) {
  const stopText = Array.isArray(stopValue) ? stopValue.join("\n") : stopValue;
  const continueText = Array.isArray(continueValue) ? continueValue.join("\n") : continueValue;
  const stopPhrases = Array.isArray(stopValue) ? stopValue.length : 0;
  const continuePhrases = Array.isArray(continueValue) ? continueValue.length : 0;
  const bothSet = stopText.trim().length > 0 && continueText.trim().length > 0;
  // Raw typed text while a box is focused; null when not editing, so the box
  // shows the stored value. parseMarkerEdit runs on blur, never per
  // keystroke, or a trailing space or newline would be erased on the next
  // render and the phrase could not be typed.
  const [stopDraft, setStopDraft] = useState<string | null>(null);
  const [continueDraft, setContinueDraft] = useState<string | null>(null);
  const commitStop = () => {
    if (stopDraft === null) return;
    // A blur that changed nothing leaves the stored value alone, so
    // focusing and leaving a box does not mark the flow dirty.
    if (stopDraft !== stopText) {
      const parsed = parseMarkerEdit(stopDraft);
      if (!sameMarker(parsed, stopValue)) onChangeStop(parsed);
    }
    setStopDraft(null);
  };
  const commitContinue = () => {
    if (continueDraft === null) return;
    if (continueDraft !== continueText) {
      const parsed = parseMarkerEdit(continueDraft);
      if (!sameMarker(parsed, continueValue)) onChangeContinue(parsed);
    }
    setContinueDraft(null);
  };
  return (
    <div className="space-y-2 rounded-lg border border-parchment/10 bg-deep-ink/30 p-3">
      <p className="text-xs font-semibold text-parchment/80">
        When the job turns out to be already done
      </p>
      <p className="text-[11px] leading-snug text-parchment/50">{trigger} Both are optional.</p>

      <div>
        <textarea
          className={inputClass}
          rows={2}
          value={stopDraft ?? stopText}
          placeholder={stopExample}
          onFocus={() => setStopDraft(stopText)}
          onChange={(e) => setStopDraft(e.target.value)}
          onBlur={commitStop}
        />
        {stopPhrases > 1 && (
          <p className="mt-1 text-[11px] leading-snug text-parchment/40">
            {stopPhrases} phrases set. Editing keeps them as separate phrases; one
            phrase per line.
          </p>
        )}
        <p className="mt-1 text-[11px] leading-snug text-parchment/60">
          <span className="font-semibold text-parchment/80">then stop the whole flow.</span>{" "}
          {stopMeaning} The run finishes as done, not failed.
        </p>
      </div>

      <div>
        <textarea
          className={inputClass}
          rows={2}
          value={continueDraft ?? continueText}
          placeholder={continueExample}
          onFocus={() => setContinueDraft(continueText)}
          onChange={(e) => setContinueDraft(e.target.value)}
          onBlur={commitContinue}
        />
        {continuePhrases > 1 && (
          <p className="mt-1 text-[11px] leading-snug text-parchment/40">
            {continuePhrases} phrases set. Editing keeps them as separate phrases; one
            phrase per line.
          </p>
        )}
        <p className="mt-1 text-[11px] leading-snug text-parchment/60">
          <span className="font-semibold text-parchment/80">
            then skip just this step and keep going.
          </span>{" "}
          {continueMeaning}
        </p>
      </div>

      {/* Surfaced only once it can actually bite: the engine checks the stop
          phrase first, so an owner who set both needs to know which wins. */}
      {bothSet && (
        <p className="text-[11px] text-parchment/40">
          Both are filled in. If the page shows both phrases, the flow stops.
        </p>
      )}
    </div>
  );
}

/**
 * Blank-parse guard editor (failWhenBlank): comma-separated field names. When
 * EVERY one of them comes back blank the step fails and the owner and team are
 * paged with the lead link, instead of the flow working a lead with nothing in it.
 */
function FailWhenBlankField({
  value,
  onChange
}: {
  value: string[] | undefined;
  onChange: (next: string[] | undefined) => void;
}) {
  // Keep the raw text while typing so a trailing comma survives; parse on blur.
  const saved = (value ?? []).join(", ");
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (text: string) => {
    const names = text
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean);
    onChange(names.length > 0 ? names : undefined);
    setDraft(null);
  };
  return (
    <div>
      <label className={labelClass}>Stop the run if all of these come back blank (optional)</label>
      <input
        className={inputClass}
        value={draft ?? saved}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
      />
      <p className="mt-1 text-[11px] text-parchment/40">
        Field names, for example lead_name, lead_phone, lead_email, lead_address. Use it when a
        page that loads but shows no details would otherwise send your team an empty lead.
      </p>
    </div>
  );
}

/** "lead_info, houses" / "all" text <-> attachScreenshots value. */
function formatAttachScreenshots(value: string[] | "all" | undefined): string {
  if (value === "all") return "all";
  return (value ?? []).join(", ");
}
function parseAttachScreenshots(text: string): string[] | "all" | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase() === "all") return "all";
  const names = trimmed
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  return names.length > 0 ? names : undefined;
}

/**
 * Named-screenshot attach list for a send/offer step. Empty keeps the
 * legacy behavior (the attachScreenshot checkbox above attaches only the
 * latest shot); a list attaches those named shots in order, "all" attaches
 * every published shot in capture order (max 3 either way).
 */
function AttachScreenshotsField({
  value,
  onChange,
  label = "Or attach named screenshots (optional)",
  help
}: {
  value: string[] | "all" | undefined;
  onChange: (v: string[] | "all" | undefined) => void;
  label?: string;
  help?: string;
}) {
  const formatted = formatAttachScreenshots(value);
  // Keep the raw text while typing (a trailing comma/space would vanish
  // through the parse/format round trip), but follow external value
  // changes such as loading a different step.
  const [draft, setDraft] = useState({ text: formatted, formatted });
  if (draft.formatted !== formatted) {
    setDraft({
      formatted,
      text:
        formatAttachScreenshots(parseAttachScreenshots(draft.text)) === formatted
          ? draft.text
          : formatted
    });
  }
  return (
    <Field
      label={label}
      value={draft.text}
      onChange={(v) => {
        setDraft({ text: v, formatted });
        onChange(parseAttachScreenshots(v));
      }}
      help={
        help ??
        "Names from earlier browse steps' screenshot name, comma-separated in attach order " +
          "(up to 3), or all for every named screenshot in capture order. Overrides the " +
          "single-screenshot checkbox above. A screenshot whose browse step failed is " +
          "simply left off; the message still goes out."
      }
    />
  );
}

/** Screenshot name + skip-on-failure controls for a browse step. */
function BrowseScreenshotNameFields({
  step,
  index,
  patchStep
}: {
  step: { screenshotName?: string; continueOnFailure?: boolean };
  index: number;
  patchStep: (index: number, patch: Record<string, unknown>) => void;
}) {
  return (
    <>
      <Field
        label="Screenshot name (optional, to attach several screenshots later)"
        value={step.screenshotName ?? ""}
        onChange={(v) =>
          patchStep(index, { screenshotName: v.trim() ? v.trim() : undefined })
        }
        help={
          "e.g. lead_info. A later text/offer step can then attach this shot by name " +
          "alongside others. Naming it also captures the screenshot."
        }
      />
      <label className="flex items-center gap-2 text-xs text-parchment/70">
        <input
          type="checkbox"
          checked={step.continueOnFailure ?? false}
          onChange={(ev) =>
            patchStep(index, { continueOnFailure: ev.target.checked ? true : undefined })
          }
        />
        If this page fails (login or layout problem), skip this step and keep the
        flow going
      </label>
    </>
  );
}

/**
 * Marker-phrase editor (forEachLinkMatchText): comma-separated static
 * phrases. Keeps the raw text while typing and parses on blur, like
 * FailWhenBlankField: parsing on every keystroke strips the space inside
 * "awaiting update" and the trailing comma before a second phrase, so the
 * phrases could never be typed (lupe low on #2577).
 */
function ForEachLinkMatchTextField({
  value,
  onChange
}: {
  value: string[] | undefined;
  onChange: (next: string[] | undefined) => void;
}) {
  const saved = (value ?? []).join(", ");
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (text: string) => {
    const markers = text
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean)
      .slice(0, 5);
    onChange(markers.length > 0 ? markers : undefined);
    setDraft(null);
  };
  return (
    <div>
      <label className={labelClass}>
        Only loop over rows marked with one of these phrases (optional; comma separated)
      </label>
      <input
        className={inputClass}
        value={draft ?? saved}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
      />
      <p className="mt-1 text-[11px] text-parchment/40">
        Static marker phrases, e.g. awaiting update. Only rows whose row text contains one of
        these are acted on, whatever tab or due date they sit under. Leave blank to act on every
        matching row.
      </p>
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  textarea,
  help
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  textarea?: boolean;
  help?: string;
}) {
  return (
    <div>
      <label className={labelClass}>{label}</label>
      {textarea ? (
        <textarea className={inputClass} rows={2} value={value} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input className={inputClass} value={value} onChange={(e) => onChange(e.target.value)} />
      )}
      {help && <p className="mt-1 text-[11px] text-parchment/40">{help}</p>}
    </div>
  );
}

/**
 * Location clock for send_sms, place_ai_call and route_to_team. The value is
 * a business_locations row id; there is no locations picker in the dashboard
 * yet, so the id is pasted in and the save validator rejects a non-UUID.
 * At run time the location time zone sits between the contact and the
 * business when quiet hours or the call window resolve. The offer window
 * on a route_to_team step resolves on the staff clock instead: the team
 * member first, then the location, then the business.
 */
function LocationIdField({
  value,
  onChange
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <Field
      label="Location id (optional)"
      value={value}
      onChange={onChange}
      help="The clinic or office this step belongs to, as a business_locations id. Its time zone sits between the contact and the business when quiet hours or the call window resolve; the offer window on a route_to_team step resolves on the staff clock instead (team member, then location, then business). Leave blank for no location clock."
    />
  );
}
