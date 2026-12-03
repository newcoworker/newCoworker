/**
 * Partner-portal status write-back.
 *
 * Amy's ReferralExchange portal still said "Will keep following up" for Jim
 * Deluca days after the cadence sent "this is our last message" and ended,
 * and in the past 90 days 80 leads got that final text from flow 9c1dbf7f
 * with none of their portals updated. RE scores referral quality from these
 * updates, so a stale promise costs referrals.
 *
 * Shape, end to end:
 *
 *   1. INTAKE records the link. A browse step that opens a partner lead page
 *      upserts `contact_partner_links` (business, contact, partner) with the
 *      final URL, keyed off the step's auth integration label. A backfill
 *      script covers past intake runs from their stored leadUrl.
 *   2. TRANSITIONS enqueue. The nurture cadence (#2300) emits
 *      `ai_flow_run_nurture_<entered|paused|ended|converted>`; the worker
 *      enqueues one `portal_updates` row per partner link for the lead
 *      (one partner-less row when no link is on file), idempotent per
 *      (run, state, partner). Enqueue never fails the cadence step.
 *   3. SWEEP posts. `portal-update-sweep` (pg_cron every 15 min -> Edge
 *      bridge -> Next.js internal route -> `runPortalUpdateSweep` here)
 *      claims pending rows for flag-enabled businesses, plans the update
 *      through the per-partner adapter, posts it through the same render
 *      service `browse_action` uses, and writes the contact tags in the
 *      same transition. Transient render failures retry with backoff;
 *      permanent ones (login, gone selector, expired link) fail the row
 *      and surface for an owner alert with the failure screenshot.
 *
 * Honesty is by construction: the adapter maps (state, reached, reason) to
 * an exact RE option path and note, and no path ever writes "will keep
 * following up" after ended or nurture. The RE modal tree is the one read
 * live Aug 17-18 2026 and documented in docs/tenants/amy-laidlaw-real-estate.md:
 * a sub-option is REQUIRED (submit stays disabled without one), and
 * sub-option labels embed the lead's first name, so actions match the stable
 * fragment, never the whole label.
 *
 * Everything is dependency-injected (client + clock + fetch) and never
 * throws across the sweep boundary, so the whole surface is unit-testable
 * under the shared 100% coverage gate. The Next.js route owns the owner
 * alert dispatch (src/lib, not importable from Deno); the sweep returns the
 * permanent failures for it to send.
 */
import {
  parseActionResponse,
  renderErrorFields,
  renderErrorKind
} from "./ai_flows/browse.ts";
import type { BrowseActionItem } from "./ai_flows/types.ts";
import { NO_REPLY_SENTINEL } from "./ai_flows/steps.ts";
import { applyGoalEvent } from "./ai_flows/goal_events.ts";
import {
  contactEventTriggerMatches,
  enqueueContactEventRuns
} from "./ai_flows/contact_events.ts";
import { staffNumberCheck } from "./ai_flows/staff_numbers.ts";
import { systemLog } from "./system_log.ts";
import { contactAliasOrFilter, emailIlikePattern } from "./contact_key.ts";
import { coerceDialableE164 } from "./ai_flows/engine.ts";

// Minimal structural client (matches the _shared convention).
// deno-lint-ignore no-explicit-any
type AnyClient = any;

/** Partners a portal update can target. */
export type PortalPartner = "referral_exchange" | "homelight" | "clever";

/** Cadence states the write-back consumes. */
export type PortalState = "active" | "paused" | "nurture" | "ended" | "converted";

/** How a conversion happened, for the adapter mapping. */
export type PortalConversionKind = "booked" | "listed" | "claimed";

/** Row statuses in `portal_updates`. */
export type PortalUpdateStatus =
  | "pending"
  | "processing"
  | "posted"
  | "skipped"
  | "failed"
  | "dry_run"
  | "superseded";

/** Run var holding the sticky reached flag, once any wake sees the lead. */
export const PORTAL_REACHED_VAR = "__portal_reached";
/** Minutes a row may sit in processing before the next sweep reclaims it. */
export const PORTAL_PROCESSING_STALE_MS = 15 * 60_000;
/**
 * Wall-clock budget for one sweep pass. The Next.js route caps at 150s
 * (maxDuration) under the 280s cron limit, so 120s leaves room for the
 * route overhead and the owner alerts after the last row.
 */
export const PORTAL_SWEEP_BUDGET_MS = 120_000;
/** Hosts a ReferralExchange lead page may live on (RE + its consumer brand). */
export const RE_ALLOWED_HOSTS = ["referralexchange.com", "realestateagents.com"] as const;

/** The cadence tag that enrolls a lead, and the one it replaces in nurture. */
export const NEEDS_FOLLOW_UP_TAG = "Needs Follow Up";
export const NURTURE_TAG = "Nurture";

/** Max tag count on a contacts row, matching update_contact. */
const MAX_TAGS_PER_CONTACT = 25;
/** Per-tag length cap, matching update_contact. */
const MAX_TAG_LENGTH = 40;

/** ReferralExchange modal labels, read live Aug 17 2026. */
export const RE_PARENT_NO_INTERACTION = "No interaction yet";
export const RE_PARENT_IN_CONTACT = "We are in contact";
export const RE_PARENT_LISTING = "Listing / showing properties";
export const RE_PARENT_NO_LONGER = "No longer working this referral";
/** Stable fragments the actions match on; labels embed the first name. */
export const RE_SUB_STILL_TRYING = "I am still trying to contact";
export const RE_SUB_OPEN = "is open to working with me";
export const RE_SUB_APPOINTMENT = "I have an appointment with";
export const RE_SUB_DOES_NOT_WANT = "does not want to work with me";
/** The modal's own controls, verbatim from the live modal. */
export const RE_LEAVE_UPDATE_TEXT = "Leave an update";
export const RE_MESSAGE_SELECTOR = 'textarea[name="message"]';
export const RE_SUBMIT_SELECTOR = ".update-status-container .submit.action-details button";
export const RE_REMINDER_PICK_BUTTON = "#reminder-selector";
export const RE_REMINDER_DATE_INPUT = 'input[name="reminderDate"]';
export const RE_REMINDER_HOUR_SELECT = 'select[name="reminderHour"]';
export const RE_REMINDER_MINUTES_SELECT = 'select[name="reminderMinutes"]';
export const RE_REMINDER_AMPM_SELECT = 'select[name="reminderAmPm"]';
/** Reminder time for a nurture next touch, matching the intake precedent. */
export const RE_REMINDER_HOUR = "9";
export const RE_REMINDER_MINUTES = "00";
export const RE_REMINDER_AMPM = "AM";
/** The saved-login label the intake browse steps carry for RE. */
export const RE_INTEGRATION_LABEL = "Referral Exchange";

/** Rows the sweep claims per pass. */
export const PORTAL_SWEEP_LIMIT = 25;
/** Attempts before a transient failure goes terminal. */
export const PORTAL_MAX_ATTEMPTS = 5;
/** Render-service call budget, matching the probe page. */
export const PORTAL_RENDER_TIMEOUT_MS = 90_000;
/** Screenshot bucket, shared with the ai-flow-worker. */
export const PORTAL_SCREENSHOT_BUCKET = "aiflow-screenshots";

/**
 * Map a saved-login integration label to a partner. Labels vary in the
 * wild ("HomeLight" vs "Home Light", "Clever Buyer"), so match on the
 * label with case and spaces stripped; anything else is not a portal.
 */
export function partnerFromIntegrationLabel(
  label: string | null | undefined
): PortalPartner | null {
  if (typeof label !== "string") return null;
  const key = label.trim().toLowerCase().replace(/\s+/g, "");
  if (key === "referralexchange") return "referral_exchange";
  if (key === "homelight") return "homelight";
  if (key === "clever" || key === "cleverbuyer") return "clever";
  return null;
}

/** Idempotency key for one transition: repeats are no-ops. */
export function portalIdempotencyKey(
  runId: string,
  state: PortalState,
  partner: PortalPartner | null
): string {
  return `${runId}:${state}:${partner ?? "none"}`;
}

/** A date as RE's native date input wants it, YYYY-MM-DD, or null. */
export function formatPortalDate(iso: string | null | undefined): string | null {
  if (typeof iso !== "string" || !iso.trim()) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

/** Retry delay for a transient failure: 5 minutes per attempt, capped at 1h. */
export function portalRetryDelayMs(attempts: number): number {
  return Math.min(5 * 60_000 * Math.max(1, attempts), 60 * 60_000);
}

/** Whether a run already stamped the sticky reached flag. */
export function readPortalReachedFlag(vars: Record<string, unknown>): boolean {
  return vars[PORTAL_REACHED_VAR] === "1";
}

/** Stamp the sticky reached flag on the run's vars; it rides every persist. */
export function stampPortalReachedFlag(vars: Record<string, unknown>): void {
  vars[PORTAL_REACHED_VAR] = "1";
}

/**
 * Whether this wake sees the lead as reached: any reply, any answered or
 * transferred call, or any wait_for_reply saveAs var holding a real reply
 * (anything but the "no_reply" sentinel). Read alongside the persisted
 * flag, never instead of it: the flag is what survives the anchor moving
 * or a later call overwriting call_outcome.
 */
export function portalReachedEvidence(input: {
  humanReplied: boolean;
  booked: boolean;
  callOutcome: string | null | undefined;
  vars: Record<string, unknown>;
  replyVarNames: string[];
}): boolean {
  if (input.humanReplied || input.booked) return true;
  if (input.callOutcome === "answered" || input.callOutcome === "transferred") {
    return true;
  }
  for (const name of input.replyVarNames) {
    const value = input.vars[name];
    if (typeof value !== "string") continue;
    const text = value.trim();
    if (text && text !== NO_REPLY_SENTINEL) return true;
  }
  return false;
}

/**
 * wait_for_reply saveAs vars to check for a lead reply, from the flow's
 * flattened steps. Always includes the two conventional names: the
 * cadence flow saves its reply as "lead_reply", and a wait step without
 * an explicit saveAs writes "reply_text" (steps.ts default).
 */
export function portalReplyVarNames(
  flatSteps: Array<{ step: { type?: unknown; saveAs?: unknown } }>
): string[] {
  const names = new Set<string>(["lead_reply", "reply_text"]);
  for (const entry of flatSteps) {
    if (entry.step.type !== "wait_for_reply") continue;
    const saveAs = entry.step.saveAs;
    names.add(
      typeof saveAs === "string" && saveAs.trim() ? saveAs.trim() : "reply_text"
    );
  }
  return [...names];
}

/** What the adapter planned, or why it refused to plan. */
export type PortalPlan =
  | {
      supported: true;
      partner: PortalPartner;
      parentLabel: string;
      /** Full sub-option label with the first name filled in, for display. */
      subLabel: string | null;
      /** Stable fragment the click matches on; null when no sub-option. */
      subFragment: string | null;
      note: string;
      /** YYYY-MM-DD for the portal reminder, or null when none is set. */
      reminderDate: string | null;
      integrationLabel: string;
      actions: BrowseActionItem[];
    }
  | { supported: false; reason: string };

export type PortalPlanInput = {
  partner: PortalPartner;
  state: PortalState;
  /** Cadence done reason (not_interested, opted_out, complete, ...). */
  reason: string;
  /** Whether the lead was ever reached (reply, answered/transferred call). */
  reached: boolean;
  firstName: string;
  /** ISO timestamp of the next touch, for the nurture note and reminder. */
  nextTouchAt: string | null;
  conversionKind?: PortalConversionKind;
  /**
   * Nurture stop tag that converted the run, when it is not Booked or
   * Listed (a custom goal tag such as "Sold"). Named in the note so the
   * portal never reads "claimed by the team" for a tag conversion.
   */
  stopTag?: string;
};

/** True when a lead URL is a ReferralExchange page we may post to. */
export function isReferralExchangeLeadUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return RE_ALLOWED_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
}

/** Dispatch to the per-partner adapter. Only RE is built; the rest refuse. */
export function planPortalUpdate(input: PortalPlanInput): PortalPlan {
  if (input.partner === "referral_exchange") return planReferralExchangeUpdate(input);
  return { supported: false, reason: "partner_not_supported" };
}

function fillFirstName(fragment: string, firstName: string): string {
  const name = firstName.trim();
  if (!name) return fragment;
  if (fragment === RE_SUB_STILL_TRYING) return `${fragment} ${name}`;
  if (fragment === RE_SUB_APPOINTMENT) return `${fragment} ${name}`;
  return `${name} ${fragment}`;
}

/**
 * The RE mapping, honest by construction. Every (state, reached) pair maps
 * to one exact option path and note; no path ever writes "will keep
 * following up" after ended or nurture, and an ended sequence never claims
 * contact it did not make.
 */
export function planReferralExchangeUpdate(input: PortalPlanInput): PortalPlan {
  const firstName = (input.firstName ?? "").trim();
  const reminderDate =
    input.state === "nurture" ? formatPortalDate(input.nextTouchAt) : null;
  let parentLabel: string;
  let subFragment: string | null;
  let note: string;

  if (input.state === "converted") {
    if (input.conversionKind === "booked") {
      parentLabel = RE_PARENT_IN_CONTACT;
      subFragment = RE_SUB_APPOINTMENT;
      note = "Booked an appointment with the client.";
    } else if (input.conversionKind === "listed") {
      parentLabel = RE_PARENT_LISTING;
      subFragment = null;
      note = "The client listed a property.";
    } else if (input.conversionKind === "claimed") {
      parentLabel = RE_PARENT_IN_CONTACT;
      subFragment = RE_SUB_OPEN;
      // A custom stop tag converted the run, not a team claim: name the
      // tag so the portal does not read "claimed by the team" for it.
      const stopTag = (input.stopTag ?? "").trim();
      note = stopTag
        ? `The lead was tagged "${stopTag}" and we are following up directly.`
        : "The referral was claimed by the team and we are following up directly.";
    } else {
      return { supported: false, reason: "conversion_kind_missing" };
    }
  } else if (input.state === "ended") {
    // Ended maps by reason, not by reached alone: a refusal or an opt-out
    // is a "does not want" even when the reach evidence is thin, an
    // owner stop writes nothing, and no channel means no way to reach
    // them at all. Any other ended reason keeps the reached-based map.
    if (input.reason === "not_interested" || input.reason === "opted_out") {
      parentLabel = RE_PARENT_IN_CONTACT;
      subFragment = RE_SUB_DOES_NOT_WANT;
      note = "The client asked us to stop following up.";
    } else if (
      input.reason === "never_auto_follow_up" ||
      input.reason === "nurture_tag_removed"
    ) {
      // Owner-stopped: the owner ended nurture (tag removed, or the
      // contact was never auto-followed). No portal write, and the skip
      // reason says so; the row's own reason keeps which one it was.
      return { supported: false, reason: "owner_stopped" };
    } else if (input.reason === "no_channel") {
      parentLabel = RE_PARENT_NO_LONGER;
      subFragment = null;
      note = "No phone or email on file, so there was no way to reach the client.";
    } else if (input.reached) {
      parentLabel = RE_PARENT_IN_CONTACT;
      subFragment = RE_SUB_DOES_NOT_WANT;
      note = "The client asked us to stop following up.";
    } else {
      parentLabel = RE_PARENT_NO_LONGER;
      subFragment = null;
      note = "Our follow-up sequence ended without reaching the client.";
    }
  } else if (input.state === "nurture") {
    if (input.reached) {
      parentLabel = RE_PARENT_IN_CONTACT;
      subFragment = RE_SUB_OPEN;
      note = reminderDate
        ? `Moving to a monthly check-in; next one about ${reminderDate}.`
        : "Moving to a monthly check-in.";
    } else {
      parentLabel = RE_PARENT_NO_INTERACTION;
      subFragment = RE_SUB_STILL_TRYING;
      note = reminderDate
        ? `Not reached yet. Moving to a monthly check-in; next one about ${reminderDate}.`
        : "Not reached yet. Moving to a monthly check-in.";
    }
  } else if (input.reached) {
    // active or paused, after contact was made.
    parentLabel = RE_PARENT_IN_CONTACT;
    subFragment = RE_SUB_OPEN;
    note = "Following up by call and text.";
  } else {
    // active or paused, never reached.
    parentLabel = RE_PARENT_NO_INTERACTION;
    subFragment = RE_SUB_STILL_TRYING;
    note = "Following up by call and text.";
  }

  const subLabel = subFragment ? fillFirstName(subFragment, firstName) : null;
  const actions: BrowseActionItem[] = [
    { kind: "click_text", target: RE_LEAVE_UPDATE_TEXT },
    { kind: "click_text", target: parentLabel }
  ];
  if (subFragment) actions.push({ kind: "click_text", target: subFragment });
  actions.push({
    kind: "fill_selector",
    target: RE_MESSAGE_SELECTOR,
    valueTemplate: note
  });
  if (reminderDate) {
    actions.push(
      { kind: "click_selector", target: RE_REMINDER_PICK_BUTTON },
      {
        kind: "fill_selector",
        target: RE_REMINDER_DATE_INPUT,
        valueTemplate: reminderDate
      },
      {
        kind: "select_option",
        target: RE_REMINDER_HOUR_SELECT,
        valueTemplate: RE_REMINDER_HOUR
      },
      {
        kind: "select_option",
        target: RE_REMINDER_MINUTES_SELECT,
        valueTemplate: RE_REMINDER_MINUTES
      },
      {
        kind: "select_option",
        target: RE_REMINDER_AMPM_SELECT,
        valueTemplate: RE_REMINDER_AMPM
      }
    );
  }
  actions.push({ kind: "click_selector", target: RE_SUBMIT_SELECTOR });

  return {
    supported: true,
    partner: "referral_exchange",
    parentLabel,
    subLabel,
    subFragment,
    note,
    reminderDate,
    integrationLabel: RE_INTEGRATION_LABEL,
    actions
  };
}

/**
 * The tag change one transition carries. Entering nurture swaps the
 * enrollment tag (Needs Follow Up becomes Nurture); ending or converting
 * drops Needs Follow Up. Active and paused touch no tags. Lifecycle stage
 * tags are platform-owned and never appear here.
 */
export function planPortalTagChange(
  state: PortalState,
  tags: unknown
): { add: string[]; remove: string[] } {
  const carried = new Set<string>();
  for (const t of Array.isArray(tags) ? tags : []) {
    if (typeof t === "string" && t.trim()) carried.add(t.trim().toLowerCase());
  }
  const add: string[] = [];
  const remove: string[] = [];
  if (state === "nurture") {
    if (!carried.has(NURTURE_TAG.toLowerCase())) add.push(NURTURE_TAG);
    if (carried.has(NEEDS_FOLLOW_UP_TAG.toLowerCase())) remove.push(NEEDS_FOLLOW_UP_TAG);
  } else if (state === "ended" || state === "converted") {
    if (carried.has(NEEDS_FOLLOW_UP_TAG.toLowerCase())) remove.push(NEEDS_FOLLOW_UP_TAG);
  }
  return { add, remove };
}

/** Apply an add/remove plan to a tag list, the update_contact algorithm. */
export function applyPortalTagPlan(
  tags: unknown,
  add: string[],
  remove: string[]
): { next: string[]; added: string[]; removed: string[]; droppedAtCap: string[] } {
  const removeSet = new Set(remove.map((t) => t.trim().toLowerCase()));
  const seen = new Set<string>();
  const next: string[] = [];
  const removed: string[] = [];
  for (const t of Array.isArray(tags) ? tags : []) {
    if (typeof t !== "string") continue;
    const tag = t.trim().slice(0, MAX_TAG_LENGTH);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    if (removeSet.has(key)) {
      removed.push(tag);
      continue;
    }
    seen.add(key);
    next.push(tag);
  }
  const added: string[] = [];
  const droppedAtCap: string[] = [];
  for (const t of add) {
    const tag = t.trim().slice(0, MAX_TAG_LENGTH);
    const key = tag.toLowerCase();
    if (!tag || removeSet.has(key)) continue;
    if (seen.has(key)) continue;
    if (next.length >= MAX_TAGS_PER_CONTACT) {
      droppedAtCap.push(tag);
      continue;
    }
    seen.add(key);
    next.push(tag);
    added.push(tag);
  }
  return { next, added, removed, droppedAtCap };
}

/**
 * Does one tag_changed event match the cadence flow's trigger? The shared
 * matcher, re-exported so the no-retrigger guarantee is asserted against
 * the real predicate, not a copy of it.
 */
export function portalTagEventRetriggersCadence(input: {
  tag: string;
  change: "added" | "removed";
}): boolean {
  return contactEventTriggerMatches(
    { channel: "tag_changed", tag: NEEDS_FOLLOW_UP_TAG },
    {
      kind: "tag_changed",
      contact: { e164: "" },
      tag: input.tag,
      change: input.change,
      dedupeKey: "portal:no-retrigger-check"
    }
  );
}

/** One row of `contact_partner_links` as the sweep reads it. */
export type PartnerLink = {
  partner: PortalPartner;
  leadUrl: string;
  externalId: string | null;
};

/** A contact row as the portal code reads it. */
export type PortalContact = {
  id: string;
  tags: string[] | null;
  type: string | null;
  customer_e164: string | null;
  alias_e164s: string[] | null;
  email?: string | null;
};

/** One row of `portal_updates` as the sweep reads it. */
export type PortalUpdateRow = {
  id: string;
  business_id: string;
  run_id: string | null;
  flow_id: string | null;
  contact_id: string | null;
  partner: PortalPartner | null;
  state: PortalState;
  reason: string | null;
  conversion_kind: PortalConversionKind | null;
  /** Nurture stop tag that converted the run, when it is not Booked/Listed. */
  stop_tag: string | null;
  reached: boolean;
  first_name: string | null;
  next_touch_at: string | null;
  lead_phone: string | null;
  lead_email: string | null;
  lead_url: string | null;
  idempotency_key: string;
  status: PortalUpdateStatus;
  attempts: number;
  next_attempt_at: string | null;
  planned_actions: unknown;
  last_error: string | null;
  screenshot_path: string | null;
  dry_run: boolean;
  created_at: string;
};

function asPartner(value: unknown): PortalPartner | null {
  return value === "referral_exchange" || value === "homelight" || value === "clever"
    ? value
    : null;
}

function asState(value: unknown): PortalState | null {
  return value === "active" ||
    value === "paused" ||
    value === "nurture" ||
    value === "ended" ||
    value === "converted"
    ? value
    : null;
}

function asPortalRow(raw: unknown): PortalUpdateRow | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const partner = asPartner(r.partner);
  const state = asState(r.state);
  if (typeof r.id !== "string" || typeof r.business_id !== "string" || !state) return null;
  return {
    id: r.id,
    business_id: r.business_id,
    run_id: typeof r.run_id === "string" ? r.run_id : null,
    flow_id: typeof r.flow_id === "string" ? r.flow_id : null,
    contact_id: typeof r.contact_id === "string" ? r.contact_id : null,
    partner,
    state,
    reason: typeof r.reason === "string" ? r.reason : null,
    conversion_kind:
      r.conversion_kind === "booked" ||
      r.conversion_kind === "listed" ||
      r.conversion_kind === "claimed"
        ? r.conversion_kind
        : null,
    stop_tag: typeof r.stop_tag === "string" ? r.stop_tag : null,
    reached: r.reached === true,
    first_name: typeof r.first_name === "string" ? r.first_name : null,
    next_touch_at: typeof r.next_touch_at === "string" ? r.next_touch_at : null,
    lead_phone: typeof r.lead_phone === "string" ? r.lead_phone : null,
    lead_email: typeof r.lead_email === "string" ? r.lead_email : null,
    lead_url: typeof r.lead_url === "string" ? r.lead_url : null,
    idempotency_key: typeof r.idempotency_key === "string" ? r.idempotency_key : "",
    status:
      r.status === "pending" ||
      r.status === "processing" ||
      r.status === "posted" ||
      r.status === "skipped" ||
      r.status === "failed" ||
      r.status === "dry_run" ||
      r.status === "superseded"
        ? r.status
        : "pending",
    attempts: typeof r.attempts === "number" ? r.attempts : 0,
    next_attempt_at: typeof r.next_attempt_at === "string" ? r.next_attempt_at : null,
    planned_actions: r.planned_actions ?? null,
    last_error: typeof r.last_error === "string" ? r.last_error : null,
    screenshot_path: typeof r.screenshot_path === "string" ? r.screenshot_path : null,
    dry_run: r.dry_run === true,
    created_at: typeof r.created_at === "string" ? r.created_at : ""
  };
}

function asContact(raw: unknown): PortalContact | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string") return null;
  return {
    id: r.id,
    tags: Array.isArray(r.tags) ? (r.tags as string[]) : null,
    type: typeof r.type === "string" ? r.type : null,
    customer_e164: typeof r.customer_e164 === "string" ? r.customer_e164 : null,
    alias_e164s: Array.isArray(r.alias_e164s) ? (r.alias_e164s as string[]) : null,
    email: typeof r.email === "string" ? r.email : null
  };
}

function asLink(raw: unknown): PartnerLink | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const partner = asPartner(r.partner);
  if (!partner || typeof r.lead_url !== "string") return null;
  return {
    partner,
    leadUrl: r.lead_url,
    externalId: typeof r.external_id === "string" ? r.external_id : null
  };
}

function isoNow(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

/** The per-business flag; missing row or read error means off. */
export async function portalWritebackEnabled(
  supabase: AnyClient,
  businessId: string
): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("business_configs")
      .select("portal_status_writeback_enabled")
      .eq("business_id", businessId)
      .maybeSingle();
    if (error) {
      console.error("portal_writeback_enabled read", error);
      return false;
    }
    return (
      (data as { portal_status_writeback_enabled?: unknown } | null)
        ?.portal_status_writeback_enabled === true
    );
  } catch (e) {
    console.error("portal_writeback_enabled threw", e);
    return false;
  }
}

/** The businesses with the write-back flag on; a read error means none. */
export async function portalWritebackEnabledBusinessIds(
  supabase: AnyClient
): Promise<Set<string>> {
  try {
    const { data, error } = await supabase
      .from("business_configs")
      .select("business_id")
      .eq("portal_status_writeback_enabled", true);
    if (error) {
      console.error("portal_writeback_enabled_businesses read", error);
      return new Set();
    }
    const ids = new Set<string>();
    for (const row of Array.isArray(data) ? data : []) {
      const id = (row as { business_id?: unknown }).business_id;
      if (typeof id === "string" && id) ids.add(id);
    }
    return ids;
  } catch (e) {
    console.error("portal_writeback_enabled_businesses threw", e);
    return new Set();
  }
}

/**
 * The contact for a lead phone or email, alias-aware like update_contact.
 * Phone first (the alias arm only exists for numbers); email falls back to
 * a case-insensitive match. Null when neither key is usable or no row matches.
 */
export async function findPortalContact(
  supabase: AnyClient,
  businessId: string,
  phone: string | null | undefined,
  email: string | null | undefined
): Promise<PortalContact | null> {
  const dial =
    typeof phone === "string" && phone.trim()
      ? coerceDialableE164(phone.trim(), {})
      : null;
  const address =
    typeof email === "string" && email.trim() ? email.trim() : "";
  if (!dial && !address) return null;
  try {
    const base = supabase
      .from("contacts")
      .select("id, tags, type, customer_e164, alias_e164s, email")
      .eq("business_id", businessId);
    let query = base;
    if (dial) {
      // dial is a validated E.164 phone, so the alias filter always applies
      // (contactAliasOrFilter only returns null for email keys).
      query = base.or(contactAliasOrFilter(dial)!);
    } else {
      query = base.ilike("email", emailIlikePattern(address));
    }
    const { data, error } = await query.maybeSingle();
    if (error) {
      console.error("portal contact lookup", error);
      return null;
    }
    return asContact(data);
  } catch (e) {
    console.error("portal contact lookup threw", e);
    return null;
  }
}

/** Every partner link on file for a contact, resolved by phone or email. */
export async function findContactPartnerLinks(
  supabase: AnyClient,
  businessId: string,
  phone: string | null | undefined,
  email: string | null | undefined
): Promise<{ contact: PortalContact | null; links: PartnerLink[] }> {
  const contact = await findPortalContact(supabase, businessId, phone, email);
  if (!contact) return { contact: null, links: [] };
  try {
    const { data, error } = await supabase
      .from("contact_partner_links")
      .select("partner, lead_url, external_id")
      .eq("business_id", businessId)
      .eq("contact_id", contact.id);
    if (error) {
      console.error("portal partner links read", error);
      return { contact, links: [] };
    }
    const links: PartnerLink[] = [];
    for (const row of Array.isArray(data) ? data : []) {
      const link = asLink(row);
      if (link) links.push(link);
    }
    return { contact, links };
  } catch (e) {
    console.error("portal partner links read threw", e);
    return { contact, links: [] };
  }
}

/**
 * Record the partner lead page an intake browse step just opened. The
 * latest URL wins per (business, contact, partner). Best-effort: a failed
 * write is logged, never thrown, so intake can never fail on bookkeeping.
 */
export async function recordPartnerLink(
  supabase: AnyClient,
  input: {
    businessId: string;
    partner: PortalPartner | null;
    leadUrl: string;
    externalId: string;
    phone: string | null | undefined;
    email: string | null | undefined;
  }
): Promise<{ written: boolean; reason?: string }> {
  if (!input.partner) return { written: false, reason: "unknown_partner" };
  if (!input.leadUrl.trim()) return { written: false, reason: "no_url" };
  const contact = await findPortalContact(
    supabase,
    input.businessId,
    input.phone,
    input.email
  );
  if (!contact) return { written: false, reason: "no_contact" };
  try {
    const { error } = await supabase.from("contact_partner_links").upsert(
      {
        business_id: input.businessId,
        contact_id: contact.id,
        partner: input.partner,
        lead_url: input.leadUrl,
        external_id: input.externalId ? input.externalId : null,
        updated_at: new Date().toISOString()
      },
      { onConflict: "business_id,contact_id,partner" }
    );
    if (error) {
      console.error("portal partner link write", error);
      await systemLog(supabase, {
        businessId: input.businessId,
        source: "aiflow",
        level: "warn",
        event: "portal_partner_link_write_failed",
        message: `Partner link write failed: ${error.message}`,
        payload: { partner: input.partner, contact_id: contact.id }
      });
      return { written: false, reason: "write_failed" };
    }
    return { written: true };
  } catch (e) {
    console.error("portal partner link write threw", e);
    return { written: false, reason: "write_failed" };
  }
}

/** One transition to enqueue, as the worker hands it over. */
export type PortalTransitionInput = {
  businessId: string;
  runId: string;
  flowId: string;
  state: PortalState;
  reason: string;
  reached: boolean;
  firstName: string;
  nextTouchAt: string | null;
  leadPhone: string;
  leadEmail: string;
  conversionKind?: PortalConversionKind;
  /** Nurture stop tag that converted the run, when it is not Booked/Listed. */
  stopTag?: string;
  dryRun?: boolean;
  links: Array<{ partner: PortalPartner; leadUrl: string }>;
};

/**
 * Enqueue one `portal_updates` row per partner link (one partner-less row
 * when the lead has no link on file, so the sweep can log the skip). A
 * repeat transition collides on the idempotency key and counts as a
 * duplicate, never a second row. A non-duplicate write error throws; the
 * caller decides whether the transition survives it.
 */
export async function enqueuePortalUpdate(
  supabase: AnyClient,
  input: PortalTransitionInput
): Promise<{ enqueued: number; duplicates: number }> {
  const targets =
    input.links.length > 0
      ? input.links.map((l) => ({ partner: l.partner as PortalPartner | null, leadUrl: l.leadUrl }))
      : [{ partner: null as PortalPartner | null, leadUrl: null as string | null }];
  let enqueued = 0;
  let duplicates = 0;
  for (const target of targets) {
    const { error } = await supabase.from("portal_updates").insert({
      business_id: input.businessId,
      run_id: input.runId,
      flow_id: input.flowId,
      partner: target.partner,
      state: input.state,
      reason: input.reason,
      conversion_kind: input.conversionKind ?? null,
      stop_tag: input.stopTag?.trim() ? input.stopTag.trim() : null,
      reached: input.reached,
      first_name: input.firstName,
      next_touch_at: input.nextTouchAt,
      lead_phone: input.leadPhone,
      lead_email: input.leadEmail,
      lead_url: target.leadUrl,
      idempotency_key: portalIdempotencyKey(input.runId, input.state, target.partner),
      status: "pending",
      attempts: 0,
      dry_run: input.dryRun === true
    });
    if (!error) {
      enqueued += 1;
      continue;
    }
    if ((error as { code?: string }).code === "23505") {
      duplicates += 1;
      continue;
    }
    throw new Error(`portal_updates enqueue: ${error.message}`);
  }
  return { enqueued, duplicates };
}

/** Nurture transition names as the worker emits them. */
export type NurtureTransitionName = "entered" | "paused" | "ended" | "converted";

function transitionToState(transition: NurtureTransitionName): PortalState {
  if (transition === "entered") return "nurture";
  return transition;
}

/**
 * Enqueue a nurture transition for the write-back. Flag-off businesses
 * queue nothing: the transition is dropped here, so the sweep never sees
 * it and no row waits for a flag that may never flip on. Resolves the
 * lead's partner links first so each portal gets its own row. Never
 * throws: the cadence step that emitted the transition must never fail
 * on this.
 */
export async function enqueuePortalUpdateForTransition(
  supabase: AnyClient,
  input: {
    businessId: string;
    runId: string;
    flowId: string;
    transition: NurtureTransitionName;
    reason: string;
    reached: boolean;
    firstName: string;
    nextTouchAt: string | null;
    leadPhone: string;
    leadEmail: string;
    conversionKind?: PortalConversionKind;
    stopTag?: string;
  }
): Promise<{ enqueued: number; duplicates: number }> {
  try {
    if (!(await portalWritebackEnabled(supabase, input.businessId))) {
      return { enqueued: 0, duplicates: 0 };
    }
    const { links } = await findContactPartnerLinks(
      supabase,
      input.businessId,
      input.leadPhone,
      input.leadEmail
    );
    return await enqueuePortalUpdate(supabase, {
      businessId: input.businessId,
      runId: input.runId,
      flowId: input.flowId,
      state: transitionToState(input.transition),
      reason: input.reason,
      reached: input.reached,
      firstName: input.firstName,
      nextTouchAt: input.nextTouchAt,
      leadPhone: input.leadPhone,
      leadEmail: input.leadEmail,
      conversionKind: input.conversionKind,
      stopTag: input.stopTag,
      links: links.map((l) => ({ partner: l.partner, leadUrl: l.leadUrl }))
    });
  } catch (e) {
    console.error("portal transition enqueue", e);
    await systemLog(supabase, {
      businessId: input.businessId,
      source: "aiflow",
      level: "warn",
      event: "portal_transition_enqueue_failed",
      message: `Portal update enqueue failed: ${e instanceof Error ? e.message : String(e)}`,
      payload: { run_id: input.runId, transition: input.transition }
    });
    return { enqueued: 0, duplicates: 0 };
  }
}

/**
 * Claim the oldest due pending rows, atomically, plus rows stuck in
 * processing for 15 minutes or more (a sweep that died mid-pass left
 * them claimed). When businessIds is given, only flag-on businesses are
 * claimed; an empty set claims nothing. The select finds candidates, the
 * conditional update is the claim, and only rows this caller actually
 * moved to processing are returned. A concurrent sweep claiming the same
 * rows wins none of them twice: the pending update is guarded by the
 * status flip, and the stale update is guarded by updated_at, which the
 * update itself bumps past the cutoff. A stale row that exhausts its
 * retries is failed by the reclaim write and returned with it, so the
 * sweep can report it instead of dropping it silently.
 */
export async function claimPendingPortalUpdates(
  supabase: AnyClient,
  limit: number,
  nowMs: number,
  businessIds?: Set<string>
): Promise<PortalUpdateRow[]> {
  if (businessIds !== undefined && businessIds.size === 0) return [];
  const nowIso = isoNow(nowMs);
  const staleCutoffIso = new Date(nowMs - PORTAL_PROCESSING_STALE_MS).toISOString();
  try {
    const staleSelect = supabase
      .from("portal_updates")
      .select("*")
      .eq("status", "processing")
      .lte("updated_at", staleCutoffIso);
    const pendingSelect = supabase
      .from("portal_updates")
      .select("*")
      .eq("status", "pending")
      .or(`next_attempt_at.is.null,next_attempt_at.lte.${nowIso}`);
    if (businessIds !== undefined) {
      const ids = [...businessIds];
      staleSelect.in("business_id", ids);
      pendingSelect.in("business_id", ids);
    }
    const { data: staleData, error: staleErr } = await staleSelect
      .order("updated_at", { ascending: true })
      .limit(limit);
    if (staleErr) {
      console.error("portal updates stale claim read", staleErr);
      return [];
    }
    const { data: pendingData, error: pendingErr } = await pendingSelect
      .order("created_at", { ascending: true })
      .limit(limit);
    if (pendingErr) {
      console.error("portal updates claim read", pendingErr);
      return [];
    }
    const staleRows = (Array.isArray(staleData) ? staleData : [])
      .map((r) => asPortalRow(r))
      .filter((r): r is PortalUpdateRow => r !== null);
    const pendingRows = (Array.isArray(pendingData) ? pendingData : [])
      .map((r) => asPortalRow(r))
      .filter((r): r is PortalUpdateRow => r !== null);
    // Stale rows first: they have waited longest.
    const candidates = [...staleRows, ...pendingRows].slice(0, limit);
    if (candidates.length === 0) return [];
    const claimedById = new Map<string, PortalUpdateRow>();
    const exhaustedById = new Map<string, PortalUpdateRow>();
    const staleCandidates = candidates.filter((r) => r.status === "processing");
    const pendingIds = candidates
      .filter((r) => r.status === "pending")
      .map((r) => r.id);
    if (pendingIds.length > 0) {
      const { data, error } = await supabase
        .from("portal_updates")
        .update({ status: "processing", updated_at: nowIso })
        .in("id", pendingIds)
        .eq("status", "pending")
        .select("*");
      if (error) {
        console.error("portal updates claim write", error);
        return [];
      }
      for (const row of (Array.isArray(data) ? data : [])
        .map((r) => asPortalRow(r))
        .filter((r): r is PortalUpdateRow => r !== null)) {
        claimedById.set(row.id, row);
      }
    }
    if (staleCandidates.length > 0) {
      // Reclaim one row at a time: each reclaim counts as an attempt, so
      // a row that keeps dying in processing is failed after
      // PORTAL_MAX_ATTEMPTS instead of being reclaimed forever.
      for (const staleRow of staleCandidates) {
        const attempts = staleRow.attempts + 1;
        const exhausted = attempts >= PORTAL_MAX_ATTEMPTS;
        const { data, error } = await supabase
          .from("portal_updates")
          .update(
            exhausted
              ? {
                  status: "failed",
                  attempts,
                  last_error: "retry_exhausted: stuck_in_processing",
                  updated_at: nowIso
                }
              : { status: "processing", attempts, updated_at: nowIso }
          )
          .eq("id", staleRow.id)
          .eq("status", "processing")
          .lte("updated_at", staleCutoffIso)
          .select("*");
        if (error) {
          console.error("portal updates stale claim write", error);
          continue;
        }
        if (exhausted) {
          // Report only rows the give-up write returned. When it returns
          // no rows another sweep won the row, so inventing a failed row
          // here would cause a phantom or duplicate owner alert.
          const failedRows = (Array.isArray(data) ? data : [])
            .map((r) => asPortalRow(r))
            .filter((r): r is PortalUpdateRow => r !== null);
          for (const row of failedRows) exhaustedById.set(row.id, row);
          continue;
        }
        for (const row of (Array.isArray(data) ? data : [])
          .map((r) => asPortalRow(r))
          .filter((r): r is PortalUpdateRow => r !== null)) {
          claimedById.set(row.id, row);
        }
      }
    }
    // Keep candidate order (stale first), not update order.
    return candidates
      .filter((r) => claimedById.has(r.id) || exhaustedById.has(r.id))
      .map(
        (r) =>
          (claimedById.get(r.id) ?? exhaustedById.get(r.id)) as PortalUpdateRow
      );
  } catch (e) {
    console.error("portal updates claim threw", e);
    return [];
  }
}

/** Best-effort row patch; false when the write itself failed. */
async function updatePortalRow(
  supabase: AnyClient,
  id: string,
  patch: Record<string, unknown>
): Promise<boolean> {
  try {
    const { error } = await supabase.from("portal_updates").update(patch).eq("id", id);
    if (error) {
      console.error("portal_updates row update", error);
      return false;
    }
    return true;
  } catch (e) {
    console.error("portal_updates row update threw", e);
    return false;
  }
}

/** Release claimed rows back to pending (flag off for their business). */
async function releasePortalRows(
  supabase: AnyClient,
  ids: string[],
  nowMs: number
): Promise<void> {
  try {
    const { error } = await supabase
      .from("portal_updates")
      .update({ status: "pending", updated_at: isoNow(nowMs) })
      .in("id", ids);
    if (error) console.error("portal_updates row release", error);
  } catch (e) {
    console.error("portal_updates row release threw", e);
  }
}

/**
 * What the sweep needs from its caller: clock, render endpoint, fetch.
 * renderUrl may carry a {businessId} placeholder (AIFLOW_RENDER_URL_TEMPLATE);
 * the render service is deployed per tenant, so the placeholder is resolved
 * per row. A static URL has no placeholder and the substitution is a no-op.
 */
export type PortalSweepDeps = {
  nowMs: number;
  renderUrl: string | null;
  renderToken: string;
  fetchImpl?: typeof fetch;
  limit?: number;
  /** Wall-clock budget for this pass; default PORTAL_SWEEP_BUDGET_MS. */
  budgetMs?: number;
  /** Clock the budget reads; default Date.now. Tests inject a fake clock. */
  nowImpl?: () => number;
};

/** One render-service call, classified the way browse_action classifies it. */
export type PortalBrowseResult =
  | { ok: true; finalUrl: string; actionsCompleted: number }
  | {
      ok: false;
      kind: "login" | "action" | "transient";
      error: string;
      screenshotBase64?: string;
    };

function readBodyScreenshot(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const shot = (body as Record<string, unknown>).screenshotBase64;
  return typeof shot === "string" && shot ? shot : undefined;
}

/**
 * Post one planned update to a partner portal through the tenant's render
 * sidecar, the same POST `browse_action` sends (url, businessId, auth,
 * actions, screenshot). A 200 body carries the error code; a real non-2xx
 * is a transport failure and retries. A completed count short of the
 * requested actions means the submit never ran, so it fails permanent.
 */
export async function executePortalBrowse(
  deps: PortalSweepDeps,
  input: {
    businessId: string;
    url: string;
    integrationLabel: string;
    actions: BrowseActionItem[];
  }
): Promise<PortalBrowseResult> {
  if (!deps.renderUrl) {
    return { ok: false, kind: "transient", error: "render_not_configured" };
  }
  // Per-tenant sidecar: resolve the {businessId} placeholder for this
  // row's business. A static URL has no placeholder; the substitution is
  // then a no-op.
  const renderUrl = deps.renderUrl.replace(
    /\{businessId\}/g,
    encodeURIComponent(input.businessId)
  );
  const fetchImpl = deps.fetchImpl ?? fetch;
  const controller = new AbortController();
  /* c8 ignore next -- timer fires only on a real sidecar hang */
  const timer = setTimeout(() => controller.abort(), PORTAL_RENDER_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (deps.renderToken) headers.Authorization = `Bearer ${deps.renderToken}`;
    const res = await fetchImpl(renderUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        url: input.url,
        businessId: input.businessId,
        auth: { integrationLabel: input.integrationLabel },
        actions: input.actions,
        screenshot: true
      }),
      signal: controller.signal
    });
    const raw = await res.text();
    let body: unknown = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const screenshotBase64 = readBodyScreenshot(body);
    if (!res.ok) {
      return {
        ok: false,
        kind: "transient",
        error: `render_http_${res.status}`,
        ...(screenshotBase64 ? { screenshotBase64 } : {})
      };
    }
    const { error: errCode, detail } = renderErrorFields(body);
    if (errCode) {
      return {
        ok: false,
        kind: renderErrorKind(errCode),
        error: detail ? `${errCode}: ${detail}` : errCode,
        ...(screenshotBase64 ? { screenshotBase64 } : {})
      };
    }
    const parsed = parseActionResponse(body, input.url);
    if (!parsed) {
      return { ok: false, kind: "transient", error: "unparseable_render_response" };
    }
    if (parsed.actionsCompleted < input.actions.length) {
      return {
        ok: false,
        kind: "action",
        error:
          `partial_actions: ${parsed.actionsCompleted} of ${input.actions.length} completed`,
        ...(screenshotBase64 ? { screenshotBase64 } : {})
      };
    }
    return { ok: true, finalUrl: parsed.finalUrl, actionsCompleted: parsed.actionsCompleted };
  } catch (e) {
    return {
      ok: false,
      kind: "transient",
      error: e instanceof Error ? e.message : String(e)
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Store a failure screenshot for the owner alert and the admin view.
 * Best-effort: a storage hiccup must not change the row's outcome.
 */
export async function storePortalScreenshot(
  supabase: AnyClient,
  businessId: string,
  rowId: string,
  base64: string | undefined
): Promise<string> {
  if (!base64) return "";
  try {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const path = `portal-updates/${businessId}/${rowId}.jpg`;
    const { error } = await supabase.storage
      .from(PORTAL_SCREENSHOT_BUCKET)
      .upload(path, new Blob([bytes], { type: "image/jpeg" }), {
        contentType: "image/jpeg",
        upsert: true
      });
    if (error) {
      console.error("portal screenshot store", error);
      return "";
    }
    return path;
  } catch (e) {
    console.error("portal screenshot store threw", e);
    return "";
  }
}

/** What applying the transition's tag change did, or why it did not run. */
export type PortalTagResult =
  | { applied: true; added: string[]; removed: string[]; droppedAtCap: string[] }
  | { applied: false; reason: string };

/**
 * Apply one transition's tag change through the SHARED tag-write mechanism
 * (the same one update_contact and the segment sweep use): plan the change
 * against the 25-tag cap, announce it with a goal event per added tag and a
 * tag_changed contact event per change, then persist by merging into the
 * row as it stands now.
 *
 * No retrigger of the cadence flow: a removal fires `change: "removed"`,
 * which never matches an "added" trigger, and an added "Nurture" matches
 * no trigger watching "Needs Follow Up"; the source flow is loop-guarded
 * on top of that, and the re-entry gate blocks a second enrollment of a
 * contact who already has a run. All three are asserted in tests.
 */
export async function applyPortalTagChange(
  supabase: AnyClient,
  input: {
    businessId: string;
    contact: PortalContact;
    flowId: string | null;
    runId: string | null;
    state: PortalState;
    nowMs: number;
  }
): Promise<PortalTagResult> {
  const contact = input.contact;
  const numbers = [
    ...new Set(
      [contact.customer_e164 ?? "", ...(contact.alias_e164s ?? [])].filter(Boolean)
    )
  ];
  const check = await staffNumberCheck(
    supabase,
    input.businessId,
    numbers,
    contact.type
  );
  if (check.readFailed || check.staff) {
    return { applied: false, reason: "staff_contact_protected" };
  }
  const plan = planPortalTagChange(input.state, contact.tags ?? []);
  if (plan.add.length === 0 && plan.remove.length === 0) {
    return { applied: false, reason: "no_change" };
  }
  const first = applyPortalTagPlan(contact.tags ?? [], plan.add, plan.remove);
  const dedupeBase = `ce:portal:${input.runId ?? "none"}`;
  if (numbers.length > 0) {
    for (const tag of first.added) {
      for (const number of numbers) {
        await applyGoalEvent(supabase, input.businessId, number, {
          kind: "tag_added",
          tag,
          dedupeKey: `${dedupeBase}:${tag.toLowerCase()}:added`
        });
      }
    }
    const primary = contact.customer_e164 ?? numbers[0];
    for (const [changed, change] of [
      ...first.added.map((t) => [t, "added"] as const),
      ...first.removed.map((t) => [t, "removed"] as const)
    ]) {
      await enqueueContactEventRuns(supabase, input.businessId, {
        kind: "tag_changed",
        contact: { e164: primary, tags: first.next },
        tag: changed,
        change,
        ...(input.flowId ? { sourceFlowId: input.flowId } : {}),
        dedupeKey: `${dedupeBase}:${changed.toLowerCase()}:${change}`
      });
    }
  }
  // Persist by merging into the row as it stands now, never by writing back
  // the snapshot the hooks were planned from: a teammate, another flow, or
  // an inbound message may have tagged the contact while the hooks ran.
  const { data, error } = await supabase
    .from("contacts")
    .select("tags")
    .eq("id", contact.id)
    .maybeSingle();
  if (error) {
    return { applied: false, reason: `contact_reread_failed: ${error.message}` };
  }
  const fresh = (data as { tags?: unknown } | null)?.tags ?? [];
  const freshPlan = planPortalTagChange(input.state, fresh);
  const replanned = applyPortalTagPlan(fresh, freshPlan.add, freshPlan.remove);
  const { error: updErr } = await supabase
    .from("contacts")
    .update({ tags: replanned.next, updated_at: isoNow(input.nowMs) })
    .eq("id", contact.id);
  if (updErr) {
    return { applied: false, reason: `contact_write_failed: ${updErr.message}` };
  }
  return {
    applied: true,
    added: replanned.added,
    removed: replanned.removed,
    droppedAtCap: replanned.droppedAtCap
  };
}

/** One processed row, for the sweep summary and the owner alert. */
export type PortalProcessResult =
  | { outcome: "posted"; rowId: string; businessId: string; partner: PortalPartner; tagError?: string }
  | { outcome: "skipped"; rowId: string; businessId: string; reason: string; tagError?: string }
  | {
      outcome: "failed";
      rowId: string;
      businessId: string;
      partner: PortalPartner | null;
      reason: string;
      permanent: boolean;
      screenshotPath?: string;
      firstName?: string;
    }
  | { outcome: "dry_run"; rowId: string; businessId: string; partner: PortalPartner };

/** Resolve the link a row posts to, or the reason it cannot post. */
async function resolvePortalLink(
  supabase: AnyClient,
  row: PortalUpdateRow
): Promise<
  | { contact: PortalContact; link: PartnerLink }
  | { contact: PortalContact | null; skipReason: string }
> {
  let contact: PortalContact | null = null;
  if (row.contact_id) {
    const { data, error } = await supabase
      .from("contacts")
      .select("id, tags, type, customer_e164, alias_e164s, email")
      .eq("id", row.contact_id)
      .maybeSingle();
    if (!error) contact = asContact(data);
  }
  if (!contact) {
    contact = await findPortalContact(
      supabase,
      row.business_id,
      row.lead_phone,
      row.lead_email
    );
  }
  if (!contact) return { contact: null, skipReason: "missing_contact" };
  if (row.partner) {
    const { data, error } = await supabase
      .from("contact_partner_links")
      .select("partner, lead_url, external_id")
      .eq("business_id", row.business_id)
      .eq("contact_id", contact.id)
      .eq("partner", row.partner)
      .maybeSingle();
    if (error) {
      console.error("portal link read", error);
      return { contact, skipReason: "missing_link" };
    }
    const link = asLink(data);
    if (!link || !link.leadUrl.trim()) return { contact, skipReason: "missing_link" };
    return { contact, link };
  }
  const { links } = await findContactPartnerLinks(
    supabase,
    row.business_id,
    row.lead_phone,
    row.lead_email
  );
  if (links.length === 0) return { contact, skipReason: "missing_link" };
  if (links.length > 1) return { contact, skipReason: "ambiguous_partner" };
  const link = links[0];
  if (!link.leadUrl.trim()) return { contact, skipReason: "missing_link" };
  return { contact, link };
}

/**
 * Process one claimed row: resolve the link, plan the update, write the
 * tags, post it (or record the dry-run plan). A missing link is a logged
 * skip with a digest line, never a failure; a transient render failure
 * retries with backoff; a permanent one fails the row for an owner alert.
 * Never throws.
 */
export async function processPortalUpdate(
  supabase: AnyClient,
  row: PortalUpdateRow,
  deps: PortalSweepDeps
): Promise<PortalProcessResult> {
  const nowIso = isoNow(deps.nowMs);
  const skip = async (
    reason: string,
    contact?: PortalContact | null
  ): Promise<PortalProcessResult> => {
    // Tags first, when a contact was resolved: the sweep is the only path
    // that adds Nurture and drops Needs Follow Up, so a skipped post must
    // still carry the transition. A missing contact cannot be tagged, and
    // a tag failure never blocks the skip. A dry run never writes tags,
    // even when skip() runs first: the dry-run plan path records no tag
    // write, so a dry-run skip must not either.
    let tagError: string | undefined;
    if (contact && !row.dry_run) {
      const tagResult = await applyPortalTagChange(supabase, {
        businessId: row.business_id,
        contact,
        flowId: row.flow_id,
        runId: row.run_id,
        state: row.state,
        nowMs: deps.nowMs
      });
      tagError = tagResult.applied ? undefined : tagResult.reason;
    }
    await updatePortalRow(supabase, row.id, {
      status: "skipped",
      last_error: reason,
      updated_at: nowIso
    });
    await systemLog(supabase, {
      businessId: row.business_id,
      source: "aiflow",
      level: "warn",
      event: "portal_update_skipped",
      message: `Portal update skipped (${reason}) for run ${row.run_id ?? "unknown"}`,
      payload: {
        run_id: row.run_id,
        flow_id: row.flow_id,
        state: row.state,
        reason
      }
    });
    return {
      outcome: "skipped",
      rowId: row.id,
      businessId: row.business_id,
      reason,
      ...(tagError ? { tagError } : {})
    };
  };

  const resolved = await resolvePortalLink(supabase, row);
  if ("skipReason" in resolved) return skip(resolved.skipReason, resolved.contact);
  const { contact, link } = resolved;

  // A ReferralExchange row must point at a ReferralExchange page. A
  // Clever URL saved under the RE label (mislabeled intake step) would
  // otherwise get RE actions posted to the wrong portal.
  if (link.partner === "referral_exchange" && !isReferralExchangeLeadUrl(link.leadUrl)) {
    return skip("host_mismatch", contact);
  }

  const plan = planPortalUpdate({
    partner: link.partner,
    state: row.state,
    reason: row.reason ?? "",
    reached: row.reached,
    firstName: row.first_name ?? "",
    nextTouchAt: row.next_touch_at,
    conversionKind: row.conversion_kind ?? undefined,
    stopTag: row.stop_tag ?? undefined
  });
  if (!plan.supported) return skip(plan.reason, contact);

  if (row.dry_run) {
    await updatePortalRow(supabase, row.id, {
      status: "dry_run",
      planned_actions: plan.actions,
      updated_at: nowIso
    });
    return {
      outcome: "dry_run",
      rowId: row.id,
      businessId: row.business_id,
      partner: link.partner
    };
  }

  // Tags first, so the contact carries the transition even if the portal
  // post fails; a tag failure never blocks the post.
  const tagResult = await applyPortalTagChange(supabase, {
    businessId: row.business_id,
    contact,
    flowId: row.flow_id,
    runId: row.run_id,
    state: row.state,
    nowMs: deps.nowMs
  });
  const tagError = tagResult.applied ? undefined : tagResult.reason;

  const browsed = await executePortalBrowse(deps, {
    businessId: row.business_id,
    url: link.leadUrl,
    integrationLabel: plan.integrationLabel,
    actions: plan.actions
  });
  if (browsed.ok) {
    await updatePortalRow(supabase, row.id, {
      status: "posted",
      attempts: row.attempts + 1,
      planned_actions: plan.actions,
      posted_at: nowIso,
      updated_at: nowIso
    });
    return {
      outcome: "posted",
      rowId: row.id,
      businessId: row.business_id,
      partner: link.partner,
      ...(tagError ? { tagError } : {})
    };
  }
  if (browsed.kind === "transient") {
    const attempts = row.attempts + 1;
    if (attempts >= PORTAL_MAX_ATTEMPTS) {
      await updatePortalRow(supabase, row.id, {
        status: "failed",
        attempts,
        last_error: `retry_exhausted: ${browsed.error}`,
        updated_at: nowIso
      });
      return {
        outcome: "failed",
        rowId: row.id,
        businessId: row.business_id,
        partner: link.partner,
        reason: `retry_exhausted: ${browsed.error}`,
        permanent: false,
        ...(row.first_name ? { firstName: row.first_name } : {})
      };
    }
    await updatePortalRow(supabase, row.id, {
      status: "pending",
      attempts,
      last_error: browsed.error,
      next_attempt_at: new Date(deps.nowMs + portalRetryDelayMs(attempts)).toISOString(),
      updated_at: nowIso
    });
    return {
      outcome: "failed",
      rowId: row.id,
      businessId: row.business_id,
      partner: link.partner,
      reason: browsed.error,
      permanent: false,
      ...(row.first_name ? { firstName: row.first_name } : {})
    };
  }
  const screenshotPath = await storePortalScreenshot(
    supabase,
    row.business_id,
    row.id,
    browsed.screenshotBase64
  );
  await updatePortalRow(supabase, row.id, {
    status: "failed",
    attempts: row.attempts + 1,
    last_error: browsed.error,
    ...(screenshotPath ? { screenshot_path: screenshotPath } : {}),
    updated_at: nowIso
  });
  return {
    outcome: "failed",
    rowId: row.id,
    businessId: row.business_id,
    partner: link.partner,
    reason: browsed.error,
    permanent: true,
    ...(screenshotPath ? { screenshotPath } : {}),
    ...(row.first_name ? { firstName: row.first_name } : {})
  };
}

/** The sweep summary, for the route log and the owner alerts. */
export type PortalSweepResult = {
  claimed: number;
  processed: number;
  posted: number;
  dryRun: number;
  flagSkipped: number;
  /** Older rows for a contact and partner a newer row superseded. */
  superseded: number;
  /** True when the time budget stopped the pass with rows still claimed. */
  budgetStopped: boolean;
  skipped: Array<{ rowId: string; businessId: string; reason: string }>;
  failed: Array<{
    rowId: string;
    businessId: string;
    partner: PortalPartner | null;
    reason: string;
    permanent: boolean;
    screenshotPath?: string;
    firstName?: string;
  }>;
  tagErrors: Array<{ rowId: string; businessId: string; reason: string }>;
};

/** The contact key several pending rows share: id, normalized phone, email. */
export function portalUpdateContactKey(row: PortalUpdateRow): string | null {
  if (row.contact_id) return `id:${row.contact_id}`;
  const phone =
    row.lead_phone && row.lead_phone.trim()
      ? coerceDialableE164(row.lead_phone.trim(), {})
      : null;
  if (phone) return `phone:${phone}`;
  const email = row.lead_email?.trim().toLowerCase();
  if (email) return `email:${email}`;
  return null;
}

/**
 * Of several claimed rows for the same contact and partner, keep only the
 * latest (by created_at) and mark the older ones superseded, so one post
 * per contact and partner goes out. Rows with no contact key cannot be
 * grouped and always process. A failed supersede write keeps every row:
 * the pass falls back to the old behavior rather than dropping work.
 */
export async function supersedeOlderPortalUpdates(
  supabase: AnyClient,
  rows: PortalUpdateRow[],
  nowMs: number
): Promise<{ kept: PortalUpdateRow[]; superseded: PortalUpdateRow[] }> {
  const groups = new Map<string, PortalUpdateRow[]>();
  const ungrouped: PortalUpdateRow[] = [];
  for (const row of rows) {
    const key = portalUpdateContactKey(row);
    if (!key) {
      ungrouped.push(row);
      continue;
    }
    const groupKey = `${row.business_id}:${row.partner ?? "none"}:${key}`;
    const list = groups.get(groupKey) ?? [];
    list.push(row);
    groups.set(groupKey, list);
  }
  const kept: PortalUpdateRow[] = [...ungrouped];
  const superseded: PortalUpdateRow[] = [];
  for (const list of groups.values()) {
    if (list.length === 1) {
      kept.push(list[0]);
      continue;
    }
    const sorted = [...list].sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
      return a.id < b.id ? 1 : -1;
    });
    kept.push(sorted[0]);
    superseded.push(...sorted.slice(1));
  }
  if (superseded.length === 0) return { kept, superseded };
  try {
    const { error } = await supabase
      .from("portal_updates")
      .update({
        status: "superseded",
        last_error: "superseded",
        updated_at: isoNow(nowMs)
      })
      .in(
        "id",
        superseded.map((r) => r.id)
      );
    if (error) {
      console.error("portal_updates supersede write", error);
      return { kept: rows, superseded: [] };
    }
  } catch (e) {
    console.error("portal_updates supersede write threw", e);
    return { kept: rows, superseded: [] };
  }
  return { kept, superseded };
}

/**
 * One sweep pass: claim due rows for flag-on businesses, supersede the
 * older rows for a contact and partner, and process the rest within the
 * time budget. Rows the budget leaves unprocessed go back to pending so
 * the next pass picks them up. Never throws; a row that throws
 * mid-process is failed, not retried blind.
 */
export async function runPortalUpdateSweep(
  supabase: AnyClient,
  deps: PortalSweepDeps
): Promise<PortalSweepResult> {
  const result: PortalSweepResult = {
    claimed: 0,
    processed: 0,
    posted: 0,
    dryRun: 0,
    flagSkipped: 0,
    superseded: 0,
    budgetStopped: false,
    skipped: [],
    failed: [],
    tagErrors: []
  };
  const startedRealMs = Date.now();
  // The budget clock is anchored to the sweep's start instant, not to the
  // wall clock: deps.nowMs is the start, and the default clock advances
  // from it in real time, so a test that starts the sweep at a fixed
  // timestamp does not read as already over budget.
  const now = deps.nowImpl ?? (() => deps.nowMs + (Date.now() - startedRealMs));
  const budgetMs = deps.budgetMs ?? PORTAL_SWEEP_BUDGET_MS;
  const deadlineMs = deps.nowMs + budgetMs;
  // Claim only flag-on businesses: the flag read happens once, up front,
  // and the same set guards the per-business check below, so a flag that
  // flips off mid-pass still holds its rows pending.
  const enabledBusinessIds = await portalWritebackEnabledBusinessIds(supabase);
  const rows = await claimPendingPortalUpdates(
    supabase,
    deps.limit ?? PORTAL_SWEEP_LIMIT,
    deps.nowMs,
    enabledBusinessIds
  );
  result.claimed = rows.length;
  if (rows.length === 0) return result;

  // Rows the reclaim already failed (retry_exhausted: stuck_in_processing)
  // come back with status failed. Report them and never process them:
  // they are done, and processing one would post it again. Permanent, so
  // the route sends the owner alert for them like any other permanent
  // failure.
  for (const row of rows.filter((r) => r.status === "failed")) {
    result.failed.push({
      rowId: row.id,
      businessId: row.business_id,
      partner: row.partner,
      reason: "retry_exhausted: stuck_in_processing",
      permanent: true,
      ...(row.screenshot_path ? { screenshotPath: row.screenshot_path } : {}),
      ...(row.first_name ? { firstName: row.first_name } : {})
    });
  }
  const claimRows = rows.filter((r) => r.status !== "failed");
  if (claimRows.length === 0) return result;

  const { kept, superseded } = await supersedeOlderPortalUpdates(
    supabase,
    claimRows,
    deps.nowMs
  );
  result.superseded = superseded.length;

  const byBusiness = new Map<string, PortalUpdateRow[]>();
  for (const row of kept) {
    const list = byBusiness.get(row.business_id) ?? [];
    list.push(row);
    byBusiness.set(row.business_id, list);
  }
  const processedIds = new Set<string>();
  const releasedIds = new Set<string>();
  for (const [businessId, businessRows] of byBusiness) {
    if (!enabledBusinessIds.has(businessId)) {
      result.flagSkipped += businessRows.length;
      await releasePortalRows(
        supabase,
        businessRows.map((r) => r.id),
        deps.nowMs
      );
      for (const row of businessRows) releasedIds.add(row.id);
      continue;
    }
    for (const row of businessRows) {
      // A render may take the full 90s timeout, so only start a row the
      // budget can still finish; the rest go back to pending below.
      if (now() + PORTAL_RENDER_TIMEOUT_MS > deadlineMs) {
        result.budgetStopped = true;
        break;
      }
      result.processed += 1;
      processedIds.add(row.id);
      try {
        const outcome = await processPortalUpdate(supabase, row, deps);
        if (outcome.outcome === "posted") {
          result.posted += 1;
          if (outcome.tagError) {
            result.tagErrors.push({
              rowId: row.id,
              businessId: row.business_id,
              reason: outcome.tagError
            });
          }
        } else if (outcome.outcome === "dry_run") {
          result.dryRun += 1;
        } else if (outcome.outcome === "skipped") {
          result.skipped.push({
            rowId: row.id,
            businessId: row.business_id,
            reason: outcome.reason
          });
          if (outcome.tagError) {
            result.tagErrors.push({
              rowId: row.id,
              businessId: row.business_id,
              reason: outcome.tagError
            });
          }
        } else {
          result.failed.push({
            rowId: row.id,
            businessId: row.business_id,
            partner: outcome.partner,
            reason: outcome.reason,
            permanent: outcome.permanent,
            ...(outcome.screenshotPath ? { screenshotPath: outcome.screenshotPath } : {}),
            ...(outcome.firstName ? { firstName: outcome.firstName } : {})
          });
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        await updatePortalRow(supabase, row.id, {
          status: "failed",
          attempts: row.attempts + 1,
          last_error: `sweep_error: ${reason}`,
          updated_at: isoNow(deps.nowMs)
        });
        result.failed.push({
          rowId: row.id,
          businessId: row.business_id,
          partner: row.partner,
          reason: `sweep_error: ${reason}`,
          permanent: false
        });
      }
    }
    if (result.budgetStopped) break;
  }
  if (result.budgetStopped) {
    // Release every claimed row the budget left unprocessed, so none sits
    // in processing until the 15-minute reclaim. The row that trips the
    // budget check is always unprocessed, so this list is never empty.
    const unprocessed = kept.filter(
      (r) => !processedIds.has(r.id) && !releasedIds.has(r.id)
    );
    await releasePortalRows(
      supabase,
      unprocessed.map((r) => r.id),
      deps.nowMs
    );
  }
  return result;
}

/** One past intake run as the backfill script reads it. */
export type BackfillRunRow = {
  runId: string;
  businessId: string;
  leadUrl: string | null;
  leadPhone: string | null;
  leadEmail: string | null;
  /** buyer / seller / both, when the run recorded it. */
  leadType: string | null;
  referralId: string | null;
};

export type BackfillPlan = {
  links: Array<{
    runId: string;
    businessId: string;
    contactKey: string;
    partner: PortalPartner;
    leadUrl: string;
    externalId: string | null;
  }>;
  skipped: Array<{ runId: string; reason: string }>;
};

/**
 * One phone per line, in any format the planner accepts; blank lines and
 * lines that do not coerce to a dialable number are dropped. The backfill
 * script reads its --phones file through this so the list and the planner
 * normalize the same way.
 */
export function parsePhoneList(text: string): Set<string> {
  const phones = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const phone = coerceDialableE164(line.trim(), {});
    if (phone) phones.add(phone);
  }
  return phones;
}

/**
 * Shape past intake runs into partner links. The Nov 20 audit counted the
 * seller/both leads whose final text went out with no portal update; buyer
 * leads are out of that scope and skipped here. A run with no lead URL or
 * no contact key cannot name a link. First run wins per contact key so a
 * lead referred twice keeps its earliest page. `limit` caps the phone
 * list the script will write; rows past it are skipped as over_limit.
 * `phones` limits the plan to an exact list of normalized phones; a run
 * whose phone is not on it (or has no phone) is skipped as
 * not_in_phone_list.
 */
export function planPartnerLinkBackfill(
  rows: BackfillRunRow[],
  opts?: { limit?: number; phones?: Set<string> }
): BackfillPlan {
  const links: BackfillPlan["links"] = [];
  const skipped: BackfillPlan["skipped"] = [];
  const limit = opts?.limit ?? Number.POSITIVE_INFINITY;
  const phones = opts?.phones;
  const seenPhones = new Set<string>();
  const seenEmails = new Set<string>();
  for (const row of rows) {
    const type = (row.leadType ?? "").trim().toLowerCase();
    if (type === "buyer") {
      skipped.push({ runId: row.runId, reason: "buyer_lead" });
      continue;
    }
    if (!row.leadUrl || !row.leadUrl.trim()) {
      skipped.push({ runId: row.runId, reason: "no_url" });
      continue;
    }
    const phone =
      typeof row.leadPhone === "string" && row.leadPhone.trim()
        ? coerceDialableE164(row.leadPhone.trim(), {})
        : null;
    const email =
      typeof row.leadEmail === "string" && row.leadEmail.trim()
        ? row.leadEmail.trim().toLowerCase()
        : "";
    const contactKey = phone ?? (email ? `email:${email}` : "");
    if (!contactKey) {
      skipped.push({ runId: row.runId, reason: "no_contact_key" });
      continue;
    }
    if (phones !== undefined && !(phone && phones.has(phone))) {
      skipped.push({ runId: row.runId, reason: "not_in_phone_list" });
      continue;
    }
    // Dedupe on the normalized phone when there is one: every formatting
    // of the same number coerces to one E.164, so "(480) 555-1234" and
    // "+14805551234" are the same contact. A phone run also records its
    // email, so a later email-only run for the same lead is the same
    // contact, not a second link. The phone decides when present, so two
    // leads who share an email address keep their own links.
    const phoneKey = phone ? `${row.businessId}:phone:${phone}` : null;
    const emailKey = email ? `${row.businessId}:email:${email}` : null;
    if (
      (phoneKey && seenPhones.has(phoneKey)) ||
      (!phone && emailKey && seenEmails.has(emailKey))
    ) {
      skipped.push({ runId: row.runId, reason: "duplicate_contact" });
      continue;
    }
    if (links.length >= limit) {
      skipped.push({ runId: row.runId, reason: "over_limit" });
      continue;
    }
    if (phoneKey) seenPhones.add(phoneKey);
    if (emailKey) seenEmails.add(emailKey);
    links.push({
      runId: row.runId,
      businessId: row.businessId,
      contactKey,
      partner: "referral_exchange",
      leadUrl: row.leadUrl.trim(),
      externalId: row.referralId && row.referralId.trim() ? row.referralId.trim() : null
    });
  }
  return { links, skipped };
}
