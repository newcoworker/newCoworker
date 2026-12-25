/**
 * AiFlows step planner: the PURE half of the step catalog.
 *
 * `planStep` turns a definition step + the current run scope ({ vars, trigger })
 * into a normalized `StepAction` describing the SINGLE side effect the worker
 * should perform (or an error). All templating / variable resolution / "is the
 * required input present?" logic lives here so it is unit-tested; the
 * ai-flow-worker (supabase/functions/ai-flow-worker/index.ts) stays a thin IO
 * dispatcher that switches on `action.kind`.
 */
import {
  coerceDialableE164,
  firstUrlInText,
  isE164,
  isPlaceholderLeadName,
  normalizeMxToE164,
  normalizeNanpToE164,
  LEAD_EMAIL_KEYS,
  renderTemplate,
  type PhoneCountry
} from "./engine.ts";
import { normalizeMarkerValue } from "./page_markers.ts";
import type { ReminderPhoneSource } from "./reminder_phone_fallback.ts";
import { triggeringMessageText } from "./referral_identity.ts";
import { branchChoiceVar, chooseBranchArm } from "./branching.ts";
import { isHomeLightContactDetailRead } from "./homelight_contact_retry.ts";
import { goalReachedVar } from "./goal_events.ts";
import { resolveNotificationMessage } from "./extract_recovery.ts";
import { applyStandardLeadHeader } from "./lead_alert_header.ts";
import { classifyNotifyOwnerForBatch } from "./notify_batch.ts";
import { withUntextableSmsNote } from "./untextable_sms.ts";
import {
  cleverAcceptExpectTimeoutMs,
  withCleverAcceptBriefing,
  withCleverTakenMarkers
} from "./clever_accept_briefing.ts";
import { emailContactKey } from "../contact_key.ts";
import { isPlausibleEmail } from "../email_shape.ts";
import { normalizeIanaTimezone, resolveTimezone } from "../timezone.ts";
import { clipNoAnswerSummaryNote } from "../voice_outbound.ts";
import { applyLeadFacingSourceNames, overridesFromVars } from "../leads/public_lead_source.ts";
import { dropPlaceholderIndustryClause, scrubUnsourcedIndustry } from "./industry_source.ts";
import {
  WARM_CALL_DEFAULT_RESPONSE_MINUTES,
  WARM_CALL_DEFAULT_SAVE_AS,
  warmCallFirstName,
  warmCallMarker,
  warmCallOfferBody
} from "./warm_call.ts";
import type {
  AttachScreenshots,
  BrowseActionItem,
  BrowseAuth,
  CallWindow,
  ContactRef,
  ExtractField,
  ExtractLink,
  FlowStep,
  RouteOfferWindow,
  StepCondition
} from "./types.ts";

/**
 * What a place_ai_call step's saveAs var holds when the callee's phone is
 * missing/unusable or origination refused before dialing. A named sentinel,
 * not "", so when/branch conditions can test it.
 */
export const CALL_NOT_PLACED_SENTINEL = "not_placed";

/** Timeout sentinel for a place_ai_call whose end webhook never arrived. */
export const CALL_NO_ANSWER_SENTINEL = "no_answer";

/**
 * Does this step's OWN window replace the flow-level `timeWindow` for it?
 *
 * The flow-level window is a blunt instrument: outside its hours it defers the
 * whole run. That is right for most communication steps, but it cannot express
 * "drop just this call and let the rest of the run continue", which is exactly
 * what a retry attempt in a first-contact ladder needs. A place_ai_call
 * carrying its own `callWindow` has declared both its hours AND what to do
 * outside them, so the flow window must stand aside: otherwise the run defers
 * before the step's `outside: "skip"` can ever be read, and the setting
 * silently does nothing on any flow that also has business hours.
 *
 * The rule is deliberately narrow and stated as "hours set on the call itself
 * win for that call". A step with no `callWindow` is unaffected and keeps
 * obeying the flow window exactly as before.
 */
export function stepOverridesFlowTimeWindow(step: FlowStep): boolean {
  return step.type === "place_ai_call" && step.callWindow !== undefined;
}

/**
 * Resolve a step zone against the run scope (contact/location/business for a
 * recipient clock, team member/location/business for a staff clock). Returns
 * "" when nothing resolves: the quiet/time-window helpers fail closed on
 * that empty zone and defer one hour. A step literal is the location-level
 * default, below a known contact zone; blank or "recipient" resolves. An
 * opt-in author lock (explicitLocked) restores the old literal-wins
 * behavior for that step; default off, and no existing flow sets one.
 */
export function resolveRecipientZone(
  scope: StepScope,
  explicit?: string | null,
  explicitLocked?: boolean
): string {
  return (
    resolveTimezone({
      audience: "recipient",
      explicit: explicit ?? null,
      explicitLocked: explicitLocked === true,
      contactTimezone: scope.contactTimezone,
      locationTimezone: scope.locationTimezone,
      businessTimezone: scope.businessTimezone
    }).zone ?? ""
  );
}

export function resolveStaffZone(
  scope: StepScope,
  explicit?: string | null,
  teamMemberTimezone?: string | null
): string {
  return (
    resolveTimezone({
      audience: "staff",
      explicit: explicit ?? null,
      teamMemberTimezone: teamMemberTimezone ?? null,
      locationTimezone: scope.locationTimezone,
      businessTimezone: scope.businessTimezone
    }).zone ?? ""
  );
}

/**
 * Resolve a place_ai_call window against the contact's own clock (Nov 23
 * rule): the contact zone wins over a zone typed into the step. With no
 * contact zone the normal recipient resolution applies (typed zone, then
 * location, then business). Sleep/wait steps keep the zone typed into the
 * step, so they do not use this helper. No step carries a "locked" flag
 * today, so the locked-keeps-typed-zone clause has no carrier yet.
 */
export function resolveCallWindowZone(scope: StepScope, explicit?: string | null): string {
  const contact = normalizeIanaTimezone(scope.contactTimezone);
  if (contact) return contact;
  return resolveRecipientZone(scope, explicit);
}

/**
 * Resolve a route_to_team offer window against the staff clock, with the
 * offered teammate's own zone first when the caller knows it (single-offer
 * path). A shared deadline (broadcast / ladder rounds) passes no member, so
 * the location, then the business, decides. Undefined in, undefined out.
 */
export function resolveOfferWindow(
  scope: StepScope,
  window: RouteOfferWindow | undefined,
  teamMemberTimezone?: string | null
): RouteOfferWindow | undefined {
  if (!window) return undefined;
  return { ...window, timezone: resolveStaffZone(scope, window.timezone, teamMemberTimezone) };
}

export type StepScope = {
  vars?: Record<string, unknown>;
  trigger?: Record<string, unknown>;
  /** The AI coworker's own mailbox, referenceable in templates as {{coworker.email}}. */
  coworker?: { email?: string };
  /** Relative-date tokens ({{now.*}}); see engine.buildNowScope. Derived, never persisted. */
  now?: unknown;
  /**
   * IANA zone from the business row. Calendar reminder clocks fall back to
   * it when the event has no invitee zone. The worker sets it; absent in
   * unit tests that do not care about the clock.
   */
  businessTimezone?: string;
  /**
   * IANA zone from the run contact's contacts row, when known. The worker
   * loads it at claim start (trigger sender / lead phone / contact ref) and
   * refreshes it when a phone key first appears mid-claim; absent means the
   * contact has no stored zone and resolution falls through to the location,
   * then the business.
   */
  contactTimezone?: string;
  /**
   * Ambiguous candidate zones for the run contact (a multi-zone area code
   * or a split-state address), set by the worker when inference finds no
   * unique zone. A send_sms quiet-hours check uses these together and never
   * falls through to the step literal, the location, or the business while
   * they are set. Derived only; buildContext omits it.
   */
  contactTimezoneCandidates?: string[];
  /**
   * IANA zone from the current step's business_locations row (step.locationId),
   * when the step names one. The worker loads it per step; absent means the
   * step has no location and resolution falls through to the business.
   */
  locationTimezone?: string;
  /**
   * How BARE (unprefixed) phone digits in rendered recipients and memory
   * keys are read (see engine.PhoneCountry): the worker derives it once per
   * run from the business row. Absent means "US", the historical behavior.
   */
  phoneCountry?: PhoneCountry;
};

/**
 * A send_sms step's quiet-hours plan with templates already resolved: the
 * email-fallback recipient comes from the configured var ("" when absent) and
 * the subject is rendered, so the worker only has to pick a branch.
 */
export type SendSmsQuietPlan = {
  timezone: string;
  /**
   * The author locked the step to its typed zone (Brian's rule: a locked
   * step keeps its typed zone for everything). The worker's stale-reminder
   * check reads this, not the quiet-hours decision, so a locked step
   * dates the "today" check in the typed zone even when the contact is
   * on another clock or has several candidate zones.
   */
  lockTimezone?: true;
  noSendAfter: string;
  resumeAt: string;
  /**
   * Days sending is allowed (0=Sun..6=Sat), from the flow time window when
   * the plan is built from it. Absent means every day. The worker's quiet
   * check defers a closed day to the next open day at resumeAt.
   */
  daysOfWeek?: number[];
  /**
   * Ambiguous candidate zones for the contact, when the worker inferred
   * more than one. The worker decides quiet hours across all of them and
   * ignores timezone (which is "" then); absent means a single zone.
   */
  candidateTimezones?: string[];
  /** Resolved lead email for the email-instead branch; "" → defer instead. */
  emailTo: string;
  emailSubject: string;
  emailFromConnectionId?: string;
};

/**
 * Playwright treats `:has-text("")` as "contains the empty string", which is
 * every element. A blank `{{vars.lead_first_name}}` renders the referrals
 * row selector into that and would click the first lead on the list.
 */
function emptyHasTextSelector(target: string): boolean {
  return /:has-text\(\s*(['"])\s*\1\s*\)/i.test(target);
}

/** One resolved browse_action UI action (valueTemplate already rendered). */
export type BrowseActionPlanned = {
  kind:
    | "click_text"
    | "click_selector"
    | "fill_selector"
    | "fill_placeholder"
    | "click_text_while_present"
    | "click_role"
    | "select_option";
  target: string;
  value: string;
  /** Skip (instead of fail) when the target is not on the page. Authoring
   * restricts this to select_option (see browseActionItemSchema). */
  optional?: boolean;
  /** Other controls to click when `target` is not on the page. */
  alternateTargets?: string[];
  /** Wait this long for a while-present target before treating it as absent. */
  appearWithinMs?: number;
  /** Skip the while-present clicks when the page already shows this text. */
  untilText?: string;
};

/** Hard ceiling on any wait (sleep / wait_for_reply): 30 days, in minutes. */
export const MAX_WAIT_MINUTES = 43200;

/**
 * The literal token a share_document message uses to place the minted link.
 * NOT a scope reference: the worker substitutes it AFTER the link exists, so
 * the planner must shield it from renderTemplate (which resolves unknown
 * references to "").
 */
export const SHARE_URL_TOKEN = "{{share_url}}";
const SHARE_URL_RE = /\{\{\s*share_url\s*\}\}/g;
/** Render-safe stand-in for the token while the var renderer runs. */
const SHARE_URL_SENTINEL = "\u0000SHARE_URL\u0000";

/**
 * What a math step saves when an operand doesn't parse (or a divide hits
 * zero). A named sentinel, not "", so when/branch conditions can test it.
 */
export const MATH_NOT_A_NUMBER = "not_a_number";

/** Loose numeric parse: strips currency symbols/commas/spaces ("$1,200" → 1200). */
function parseLooseNumber(raw: string): number | null {
  const cleaned = raw.trim().replace(/[$€£,\s]/g, "");
  if (!cleaned || !/^[-+]?(\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** ISO datetime parse to epoch ms, or null. */
function parseIsoMs(raw: string): number | null {
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

/** Format a finite number without float noise ("0.30000000000000004" → "0.3"). */
function formatNumber(n: number): string {
  return Number(n.toFixed(6)).toString();
}

/**
 * Compute a math step's result from its RENDERED operands. Pure; every
 * unusable input lands on the MATH_NOT_A_NUMBER sentinel instead of throwing,
 * a data gap is not a flow bug, and branches can test the sentinel.
 */
export function computeMath(
  operation:
    | "add"
    | "subtract"
    | "multiply"
    | "divide"
    | "round"
    | "less_than"
    | "date_add_minutes"
    | "date_diff_days",
  left: string,
  right: string
): string {
  switch (operation) {
    case "round": {
      const l = parseLooseNumber(left);
      return l === null ? MATH_NOT_A_NUMBER : formatNumber(Math.round(l));
    }
    // A deterministic threshold gate ("yes" / "no" / the not_a_number
    // sentinel), built for price bands: asking a model to extract a price AND
    // separately judge "is it a million or more" produced price "$613K" with
    // band "over_1m" in one call. Consumers pick which way the sentinel
    // fails: a gate written `notEquals "no"` treats an unparseable price as
    // under the threshold, `equals "no"` demands a proven over.
    case "less_than": {
      const l = parseLooseNumber(left);
      const r = parseLooseNumber(right);
      if (l === null || r === null) return MATH_NOT_A_NUMBER;
      return l < r ? "yes" : "no";
    }
    case "add":
    case "subtract":
    case "multiply":
    case "divide": {
      const l = parseLooseNumber(left);
      const r = parseLooseNumber(right);
      if (l === null || r === null) return MATH_NOT_A_NUMBER;
      if (operation === "add") return formatNumber(l + r);
      if (operation === "subtract") return formatNumber(l - r);
      if (operation === "multiply") return formatNumber(l * r);
      return r === 0 ? MATH_NOT_A_NUMBER : formatNumber(l / r);
    }
    case "date_add_minutes": {
      const l = parseIsoMs(left);
      const r = parseLooseNumber(right);
      if (l === null || r === null) return MATH_NOT_A_NUMBER;
      return new Date(l + r * 60_000).toISOString();
    }
    case "date_diff_days": {
      const l = parseIsoMs(left);
      const r = parseIsoMs(right);
      if (l === null || r === null) return MATH_NOT_A_NUMBER;
      return formatNumber(Math.trunc((r - l) / 86_400_000));
    }
  }
}

/**
 * What a wait_for_reply step's saveAs var holds when the lead never texted
 * back (timeout, or no usable phone to wait on). A named sentinel, not "",
 * because when-conditions (equals/notEquals) require a non-empty value.
 * Must match the SQL literal in resume_overdue_reply_waits().
 */
export const NO_REPLY_SENTINEL = "no_reply";

export type StepAction =
  | { kind: "set_vars"; vars: Record<string, string> }
  | {
      /**
       * Pause-then-continue. The WORKER computes the resume instant (it owns
       * the clock/zone helpers) and defers the run via earliest_claim_at;
       * `marker` is the context var it stamps so re-entry after the deferral
       * completes instead of re-sleeping.
       */
      kind: "sleep";
      minutes?: number;
      untilTime?: string;
      timezone?: string;
      /**
       * Date-anchored wake instant (untilDateTemplate / relativeToTemplate
       * already rendered + offset applied by the planner). `null` = the
       * template rendered to something unparseable, the worker skips with a
       * note instead of failing (fail-open, like a bad timezone).
       */
      untilIso?: string | null;
      marker: string;
    }
  | {
      /**
       * Park the run until `from` texts back or the timeout lapses. The
       * planner resolves the phone; the worker persists the awaiting_reply
       * state. `marker` is the per-STEP resolution flag (stamped by the
       * resume/timeout paths alongside `saveAs`), resolution is tracked per
       * step, not per saveAs var, so two waits sharing a var both park.
       * A marker already set → the planner returns set_vars {} instead, so
       * this action always means "park now".
       */
      kind: "wait_for_reply";
      from: string;
      saveAs: string;
      marker: string;
      timeoutMinutes: number;
    }
  | {
      kind: "browse";
      url: string;
      fields?: ExtractField[];
      extractLinks?: ExtractLink[];
      auth?: BrowseAuth;
      screenshot?: boolean;
      /** Publish the shot under this name for attachScreenshots. Implies screenshot. */
      screenshotName?: string;
      /** Failure records a skip and the run continues. See FlowStep. */
      continueOnFailure?: boolean;
      /** Backfill only: keep a value an earlier step already established. */
      fillOnlyEmpty?: boolean;
      /**
       * Terminal-state marker: when the fetched page contains this
       * (case-insensitive) text, the worker ends the run gracefully (step
       * "skipped", run "done") instead of extracting from a page that has
       * nothing to read, see FlowStep (browse_extract).skipWhenText.
       */
      skipWhenText?: string | string[];
      /**
       * Already-satisfied marker: same trigger, but the worker records the step
       * "skipped" and CARRIES ON with the rest of the run instead of ending it,
       * see FlowStep (browse_extract).continueWhenText. skipWhenText wins when
       * both match.
       */
      continueWhenText?: string | string[];
      /**
       * Page phrases that overwrite extracted vars after the model answers.
       * See FlowStep (browse_extract).forceWhenText.
       */
      forceWhenText?: Array<{ contains: string; set: Record<string, string> }>;
      /** Blank-parse guard, see FlowStep (browse_extract).failWhenBlank. */
      failWhenBlank?: string[];
    }
  | { kind: "extract_text"; text: string; fields: ExtractField[] }
  | {
      // Read + extract from a connected mailbox. The planner resolves the
      // body-match terms (rendered matchTemplates, blanks dropped); the worker
      // performs the IO (mailbox read via the platform proxy, then the same Gemini
      // extraction).
      kind: "email_extract";
      connectionId: string;
      fromContains: string;
      /** Rendered terms the message text must ALL contain ([] → no body filter). */
      bodyContains: string[];
      lookbackMinutes: number;
      fields: ExtractField[];
      fillOnlyEmpty: boolean;
      /**
       * When true, the worker records a mailbox or extraction failure as a
       * skip and continues the run. See FlowStep.continueOnFailure.
       */
      continueOnFailure?: boolean;
      /**
       * Written (into still-empty vars only) when NO message matches, so
       * downstream gates can see "looked and found nothing" instead of an
       * unset var that no equals/contains gate can match.
       */
      noMatchVars?: Record<string, string>;
      /**
       * Optional whole-word subject guard: the first name the fetched
       * message's subject must name as a whole word anywhere in it
       * (subjectNamesFirstName). When set and the subject fails the test,
       * the step returns { found: false, skipped_subject } before any
       * extraction, merge, or follow-up. A HomeLight contact-detail read
       * defaults this to the lead's first name when the step omits it.
       */
      subjectFirstName?: string;
      /**
       * When this is set, the worker requires the "Contact information for" prefix
       * (isHomeLightContactEmailSubject) before extraction, so a
       * non-prefixed message that happens to contain the name cannot
       * overwrite the lead's contact. Not an authorable step field. The
       * HomeLight contact retry sets it, and the planner sets it for a
       * HomeLight contact-detail read (sender homelight.com, extracts a
       * phone, email, or street, and does not also parse referral-alert
       * fields such as price, timeframe, or summary).
       */
      requireHomeLightSubject?: boolean;
    }
  | {
      // Document field extraction. The planner resolves the source ref
      // (rendered sourceTemplate, default {{trigger.document}}) and the
      // filing title; the worker proxies the read + Gemini extraction (+
      // optional Business Documents filing) to the platform. A trigger with
      // no document plans a skip (skipReason), all-text emails must not
      // fail the flow.
      kind: "doc_extract";
      /** Rendered document ref (email-attachments:<path> / business-docs:<id>); "" = skip. */
      sourceRef: string;
      fields: ExtractField[];
      /** Rendered filing title; absent = don't file. */
      fileTitle?: string;
      fileAudience?: "clients" | "staff" | "both";
      /** Resolved contact phone to link the filed record to (earlier var). */
      fileContactPhone?: string;
      /** THIS step's extracted field carrying the contact phone (platform resolves post-extraction). */
      fileContactField?: string;
      /** Stamp the extracted fields onto the filed record (record_fields). */
      fileRecordFields?: boolean;
      /** Extracted field parsed as the record's renewal_date. */
      fileRenewalField?: string;
      skipReason?: string;
    }
  | {
      kind: "send_sms";
      /** Primary recipient (used for logging / opt-out; recipients[0] for a group). */
      to: string;
      /** All recipients for a group MMS reply; absent for a normal 1:1 send. */
      recipients?: string[];
      /**
       * When set, the worker resolves this named roster member's phone at run
       * time (the planner can't reach the DB) and renders `body` with {{agent.*}}
       * in scope. `to` is left empty until then.
       */
      toAgentName?: string;
      /**
       * The ALREADY-RENDERED value of the step's toAgentNameVar: the teammate
       * the worker must resolve against the active roster (by name, or by an
       * E.164 that is on the roster). The planner can render the var but cannot
       * read the roster, so it passes the value through with a RAW body, like
       * toAgentName. An empty/"none" value arrives as a skipReason instead.
       */
      toAgentNameValue?: string;
      /**
       * When set, the worker resolves this saved employee/contact's current
       * phone at run time (see ContactRef). The planner passes it through with a
       * RAW body (like toAgentName) because only the worker knows whether to put
       * {{agent.*}} in scope (employee) or render against plain vars (contact).
       */
      toRef?: ContactRef;
      body: string;
      quiet?: SendSmsQuietPlan;
      /**
       * Explicit owner-facing flag from the step: the text goes to the
       * owner (or another internal number the owner tables do not know),
       * so the worker skips the opt-out footer for it. Absent/false on
       * every other send, including non-lead consumer numbers, which keep
       * the footer.
       */
      ownerFacing?: boolean;
      /**
       * Resolved image URL to attach (an earlier generate_image step's var):
       * the worker sends MMS instead of plain SMS. Absent when the step has
       * no mediaUrlVar or the var resolved empty (plain-text degrade).
       */
      mediaUrl?: string;
      /**
       * When true, the worker signs `scope.vars.screenshot_path` and sends
       * that URL as MMS next to `mediaUrl` (if any). Omitted unless the step
       * asked for it, so a plain text plan stays unchanged. The
       * no-recipient skip carries it as well, for the reminder phone
       * fallback rewrite into a send.
       */
      attachScreenshot?: boolean;
      /**
       * Named screenshots to attach instead of only the latest (see
       * AttachScreenshots). Presence implies attaching and wins over
       * attachScreenshot. Carried on the no-recipient skip too, for the
       * reminder phone fallback rewrite.
       */
      attachScreenshots?: AttachScreenshots;
      /**
       * Set when a TEMPLATED recipient resolved to nothing usable (the lead
       * had no phone, or the self-number scrub cleared a bogus extraction).
       * The worker skips the send with an actions_taken note instead of
       * failing the run, a lead-data gap is not a flow-config bug.
       */
      skipReason?: string;
      /**
       * Set by the worker (never the planner) when a calendar
       * event_start reminder's missing recipient was resolved from a
       * saved contact / lead record (NCPO-134). The worker runs the
       * full lead-send protections on the resolved number, including
       * do-not-contact on reminderPhoneEmail, and records the source
       * in the step result.
       */
      reminderPhoneSource?: ReminderPhoneSource;
      /** Invitee email paired with a reminderPhoneSource resolution. */
      reminderPhoneEmail?: string;
      /**
       * Emails on the matching lead rows (lead_record source only):
       * each one is do-not-contact checked before the send, since a
       * website-tied lead can belong to a different email than the
       * invitee.
       */
      reminderPhoneLeadEmails?: string[];
    }
  | {
      /**
       * WhatsApp outbound to a contact or teammate. The worker delegates
       * delivery to the platform's internal whatsapp-send endpoint, which
       * picks free-form text (24h window open) vs the approved utility
       * template (window closed; Meta bills the tenant per message).
       * Recipient semantics mirror send_sms minus group replies + MMS.
       */
      kind: "send_whatsapp";
      to: string;
      toAgentName?: string;
      /** Rendered toAgentNameVar value; see send_sms toAgentNameValue. */
      toAgentNameValue?: string;
      toRef?: ContactRef;
      body: string;
      /** Templated recipient resolved to nothing usable → skip, not fail. */
      skipReason?: string;
      /** Worker-set reminder phone fallback source; see send_sms. */
      reminderPhoneSource?: ReminderPhoneSource;
      /** Invitee email paired with a reminderPhoneSource resolution. */
      reminderPhoneEmail?: string;
      /**
       * Emails on the matching lead rows (lead_record source only):
       * each one is do-not-contact checked before the send, since a
       * website-tied lead can belong to a different email than the
       * invitee.
       */
      reminderPhoneLeadEmails?: string[];
    }
  | {
      /**
       * Answer the triggering Instagram comment, publicly on the thread or
       * privately in the commenter's inbox. The worker posts it through the
       * platform's internal comment-reply endpoint (the Graph
       * client needs Node), same bridge shape as send_whatsapp.
       */
      kind: "reply_to_comment";
      replyMode: "public" | "private";
      /**
       * Which surface to answer on, derived from the trigger source rather
       * than authored: a run started by facebook_comment answers on Facebook,
       * anything else on Instagram. Keeping it off the step means an owner
       * cannot pick the wrong one.
       */
      platform: "instagram" | "facebook";
      commentId: string;
      body: string;
      /**
       * The Page the triggering comment was left on (facebook_comment
       * runs), read from the trigger so the worker can route the reply to
       * the connection that owns that Page instead of the business's first
       * one. Absent when the trigger carries no page id (or the step names
       * a different comment outright, whose Page is unknown).
       */
      pageId?: string;
      /**
       * The IG professional account the triggering comment was left on
       * (instagram_comment runs). Same routing job as pageId, on the other
       * surface: the reply goes out through the Page linked to this account.
       */
      instagramAccountId?: string;
      /** Nothing to answer (no comment id in scope) → skip, not fail. */
      skipReason?: string;
    }
  | {
      /**
       * Share a business document: the WORKER validates the doc (ready,
       * client-audience, not expired), mints a business_document_shares
       * link, substitutes it for the `{{share_url}}` token in `message`
       * (appending when absent), stamps `saveAs`, then delivers via the
       * same SMS/email machinery as send_sms/send_email.
       */
      kind: "share_document";
      documentId: string;
      /** Editor display hint, the owner-notice fallback title when the doc row is gone. */
      documentTitle?: string;
      /** Rendered recipient: E.164-ish for "sms", email address for "email". */
      to: string;
      via: "sms" | "email";
      /** Rendered message with the {{share_url}} token still unsubstituted. */
      message: string;
      saveAs?: string;
      /** Templated recipient resolved to nothing usable → skip, not fail. */
      skipReason?: string;
    }
  | {
      kind: "send_email";
      to: string;
      /** Resolved cc recipients (templated, empties dropped). Omitted when none. */
      cc?: string[];
      /** Resolved bcc recipients (templated, empties dropped). Omitted when none. */
      bcc?: string[];
      subject: string;
      body: string;
      attachScreenshot: boolean;
      /** Named screenshots to attach instead of only the latest. Wins over attachScreenshot. */
      attachScreenshots?: AttachScreenshots;
      /**
       * Rendered `business-docs:<documentId>` ref to attach (Resend path
       * only). Absent when the template rendered blank, the send goes out
       * without an attachment.
       */
      attachDocumentRef?: string;
      /**
       * RESOLVED email_log row id to thread this send against (the worker
       * loads its provider thread id + Message-Id). Absent when the step
       * declared no reply target or the template rendered blank, in which
       * case the send opens a new conversation as it always did.
       */
      replyToEmailLogId?: string;
      /** False threads without mirroring the original's recipients. */
      replyAll?: boolean;
      /** Sign with the branded platform signature (platform mail only). */
      brandedSignature?: boolean;
      /** Send via the owner's connected mailbox instead of platform Resend. */
      fromConnectionId?: string;
      /** Templated recipient resolved to nothing usable → skip, not fail. */
      skipReason?: string;
    }
  | {
      kind: "email_organize";
      messageId: string;
      emailLogId?: string;
      connectionId?: string;
      markRead?: boolean;
      markUnread?: boolean;
      archive?: boolean;
      unarchive?: boolean;
      star?: boolean;
      unstar?: boolean;
      /**
       * Move to the provider's trash. Recoverable (Gmail keeps it 30 days);
       * there is no hard-delete counterpart anywhere in the engine, because
       * the caller is usually an AI classification.
       */
      trash?: boolean;
      addLabels?: string[];
      removeLabels?: string[];
      moveToFolder?: string;
      /**
       * The RENDERED importance template, still text. Carried unparsed on
       * purpose: the platform gateway owns coercing it to a 1-10 integer (or
       * dropping it), so the range rule lives in one place next to the column's
       * check constraint instead of being reimplemented in the engine.
       */
      importanceText?: string;
    }
  | {
      /**
       * Run a saved Agent on flow content: the worker POSTs the rendered
       * input (text or a document ref) to the platform's gateway-guarded
       * run-agent endpoint (which re-checks the agent exists + is enabled,
       * executes on central Gemini, meters the spend, and records the
       * agent_runs row) and stamps the returned artifact into
       * {{vars.<saveAs>}}.
       */
      kind: "run_agent";
      agentId: string;
      /** Editor display hint, used in failure notes when the agent row is gone. */
      agentName?: string;
      /** Rendered input text ("" in document mode). */
      input: string;
      /** Rendered document ref (email-attachments:<path> / business-docs:<id>). */
      documentRef?: string;
      /** Rendered filing title; absent = don't file the artifact. */
      saveTitle?: string;
      saveAs: string;
      /** Templated input resolved to nothing usable → skip, not fail. */
      skipReason?: string;
    }
  // `cooldown.key` is the RENDERED key. The whole object is absent when the
  // step declared no cooldown OR its key template resolved to nothing, so the
  // worker's "no cooldown object means send unconditionally" branch covers
  // both. stepId scopes the window to this step, so reordering a flow's steps
  // cannot reset a live cooldown the way a positional index would.
  | {
      kind: "notify_owner";
      message: string;
      cooldown?: { stepId: string; key: string; minutes: number };
      /**
       * Set only for a batchable no-reply result (see notify_batch.ts):
       * the worker queues it into the burst summary instead of sending
       * one text per contact. Absent for every other owner alert.
       */
      notifyBatch?: { stepId: string; leadName: string; prefix: string; rest: string };
    }
  // Text whoever the lead belongs to: the contact's owning employee when one
  // is on record, else the business owner. phone/name are the RESOLVED var
  // values (not var names) the worker locates the contact with.
  | {
      kind: "notify_lead_owner";
      message: string;
      phone?: string;
      name?: string;
      /** "team" alerts the broadcastable roster when the lead has no owner. */
      unownedFallback?: "owner" | "team";
      /** Rendered tag filter for a team alert ("" = no filter). */
      teamTag?: string;
      /**
       * When true, the worker signs the run's latest browse screenshot and
       * attaches it as MMS on the contact-owner text, the team alert, and
       * the business-owner fallback. Omitted unless the step asked for it.
       */
      attachScreenshot?: boolean;
      /** Named screenshots to attach instead of only the latest. Wins over attachScreenshot. */
      attachScreenshots?: AttachScreenshots;
    }
  // Arm the business's voice_expected_transfers window (see the FlowStep doc).
  // toRef passes through UNRESOLVED, the worker resolves the person's CURRENT
  // number at execution time (same late-binding rule as route_to_team.agentRef).
  | {
      kind: "arm_voice_transfer";
      toE164?: string;
      toRef?: ContactRef;
      windowMinutes: number;
      whisper?: string;
    }
  // Brief the AI on a live call from `fromE164` with `note` (already rendered).
  // An empty render means the extraction this brief was meant to carry came up
  // empty: `skipReason` set, so the worker notes it rather than telling the
  // model it now knows nothing.
  | {
      kind: "voice_brief";
      fromE164: string;
      note: string;
      withinMinutes: number;
      skipReason?: string;
    }
  // Park until the AI's live call from `fromE164` ends, then hydrate what it
  // captured. `resumed` is set when the run is coming BACK from that park, so
  // the worker hydrates and continues instead of parking a second time.
  | {
      kind: "wait_for_call";
      fromE164: string;
      withinMinutes: number;
      timeoutMinutes: number;
      /** Poll this long for a call to START before giving up. 0 = don't wait. */
      awaitStartMinutes: number;
      saveAs: string;
      marker: string;
      capturePrefix: string;
      /** Captured field → flow var, filled only when that var is empty. */
      backfill: Array<{ from: string; to: string }>;
      resumed: boolean;
    }
  | {
      kind: "await_approval";
      prompt: string;
      /**
       * How many steps directly after the gate this approval covers. The
       * worker's "skip" advance used to be hard-coded to one, so a gate
       * guarding two sends skipped the first and ran the second unapproved.
       */
      guardsNextSteps?: number;
    }
  | {
      kind: "http_call";
      label: string;
      method: string;
      path: string;
      body: string;
      saveAs?: string;
    }
  | {
      /**
       * Rendered lookup for check_calendar. The worker asks the platform
       * whether this person is already on a calendar, then stamps saveAs.
       */
      kind: "check_calendar";
      email: string;
      phone: string;
      name: string;
      days: number;
      saveAs: string;
    }
  | {
      // Templates are passed through UNRENDERED: the offer/claimed copy reference
      // {{agent.*}} / {{offer.*}}, which only the worker knows after it selects
      // an agent and resolves the offer deadline.
      kind: "route_to_team";
      offerTemplate: string;
      responseMinutes: number;
      ownerFallbackTemplate: string;
      claimedNotifyTemplate?: string;
      /** Rendered + validated claim-outcome email recipient (see FlowStep). */
      claimedNotifyEmail?: string;
      /** Pin offers to the single roster member with this name. */
      agentName?: string;
      /** DYNAMIC pin: var name whose VALUE the worker resolves against the
       * active roster at execution (empty/"none" = un-pinned; unresolved
       * non-empty = owner fallback). Exclusive with the other pin modes. */
      agentNameVar?: string;
      /** Pin offers to a saved roster member by reference (worker resolves the
       * current name, then routes exactly like agentName). Employee source only. */
      agentRef?: ContactRef;
      /** BROADCAST: offer all of these roster members at once (first "1" wins).
       * Always >= 2 entries when present; exclusive with agentName/agentRef. */
      agentNames?: string[];
      /** BROADCAST-ALL: offer the entire active roster at once, resolved at
       * execution time (worker caps at 10). Exclusive with every pin. */
      broadcastAll?: boolean;
      /** Rendered lead-type tag narrowing a broadcastAll or unpinned rotation
       * offer (fail-safe: see team_broadcast.ts). */
      teamTag?: string;
      /** After-hours claim-deadline extension. */
      offerWindow?: RouteOfferWindow;
      /** Attach the stored browse screenshot to each agent offer as MMS. */
      attachScreenshot: boolean;
      /** Named screenshots per offer instead of only the latest. Wins over attachScreenshot. */
      attachScreenshots?: AttachScreenshots;
      /** Opt-in named screenshots for the keep-for-owner text only. Absent = text-only. */
      ownerDirectAttachScreenshots?: AttachScreenshots;
      /** First to claim (ON when undefined; false disables the bare-"1" yank). */
      firstToClaim?: boolean;
      /** Keep-for-owner rule (see FlowStep): matched on first entry → no team
       * offer; the owner gets ownerDirectTemplate instead. */
      ownerDirectWhen?: StepCondition;
      /** Passed UNRENDERED like the other route templates (worker renders it). */
      ownerDirectTemplate?: string;
      /** ALL-CAPS 10/30-minute owner reminders on the keep-for-owner alert,
       * acked (stopped) by the owner replying "1". */
      ownerDirectNudges?: boolean;
      /** Offer the lead's owning employee (contacts.owner_employee_id) first. */
      preferContactOwner?: boolean;
      /** Reminder rounds to the SAME offerees before the owner inherits an
       * unclaimed lead. Absent = the historical straight-to-owner behavior.
       * detailsTemplate is passed UNRENDERED (the worker renders it per
       * round, like the other route templates). */
      unclaimedReminders?: {
        rounds: number;
        intervalMinutes: number;
        detailsTemplate?: string;
      };
      /** Append the lead's own words to offers, and text them on claim. */
      shareContactHistory?: boolean;
    }
  | {
      kind: "warm_call";
      /** Dialable lead number, or "" when the var is missing or not a phone. */
      leadE164: string;
      leadFirst: string;
      offerBody: string;
      responseMinutes: number;
      saveAs: string;
      marker: string;
    }
  | {
      kind: "browse_action";
      url: string;
      auth?: BrowseAuth;
      actions: BrowseActionPlanned[];
      /** Same-pass field extraction over the post-action page text, if any. */
      fields?: ExtractField[];
      screenshot: boolean;
      /** Publish the shot under this name for attachScreenshots. Implies screenshot. */
      screenshotName?: string;
      /** Failure records a skip and the run continues. See FlowStep. */
      continueOnFailure?: boolean;
      /**
       * Var name whose (phone) value the worker normalizes and persists the
       * final URL under, resolved AFTER any same-pass extraction, so a phone
       * this step itself extracts can be the key.
       */
      rememberKeyVar?: string;
      /**
       * CSS selector for list rows: the render service collects each match's
       * href and runs `actions` on every one in turn (loop-over-list). When set,
       * fields/screenshot/rememberKeyVar don't apply.
       */
      forEachLink?: string;
      /**
       * Names to restrict a forEachLink loop to (rows whose text contains one of
       * these). Resolved by the planner from forEachLinkMatchVar; only present
       * when forEachLink is set AND the var yielded >= 1 name.
       */
      forEachMatch?: string[];
      /**
       * Static marker phrases to restrict a forEachLink loop to (rows whose
       * row/container text contains one of these). Resolved by the planner
       * from forEachLinkMatchText; only present when forEachLink is set.
       * Present-but-empty cannot occur from a valid definition (schema
       * requires 1-5 non-blank markers); the render service still treats an
       * empty list as matching nothing.
       */
      forEachMatchText?: string[];
      /**
       * Pre-loop actions for a forEachLink sweep, rendered like `actions`
       * (targets and fill values may template on run vars). Only present when
       * forEachLink is set; the render service runs them once on the landing
       * page before collecting the list.
       */
      forEachSetupActions?: BrowseActionPlanned[];
      /**
       * Terminal-state marker: when an action fails and the page contains this
       * (case-insensitive) text, the worker ends the run gracefully (step
       * "skipped", run "done") instead of failing, see FlowStep.skipWhenText.
       */
      skipWhenText?: string | string[];
      /**
       * Already-satisfied marker: same trigger, but the worker records the step
       * "skipped" and CARRIES ON with the rest of the run instead of ending it,
       * see FlowStep.continueWhenText. skipWhenText wins when both match.
       */
      continueWhenText?: string | string[];
      /**
       * Soft-fail: skip this step and keep the run going when the action error
       * is "no matching control on the page" after the appear wait. See
       * FlowStep.continueWhenMissingControl. Page markers still win.
       */
      continueWhenMissingControl?: boolean;
      /**
       * Var written as "missing" when continueWhenMissingControl fires.
       */
      missingControlSaveAs?: string;
      /**
       * Postcondition the render service holds the page to AFTER the actions:
       * visible text must show this marker or the step fails like an action
       * failure (and the markers above classify it), see FlowStep.expectText.
       */
      expectText?: string;
      /**
       * How long the render service waits for expectText, in milliseconds.
       * Absent keeps the service default. Clever's accept GET can outlast
       * that default while the button still says it is working.
       */
      expectTimeoutMs?: number;
      /** Blank-parse guard, see FlowStep (browse_action).failWhenBlank. */
      failWhenBlank?: string[];
    }
  | {
      kind: "recall_url";
      /** Candidate (normalized) phone keys to look up, in priority order. */
      keys: string[];
      saveAs: string;
    }
  | {
      /**
       * Generate an AI image from the (already rendered) prompt and save a
       * signed URL to the stored image into vars[saveAs]. The worker owns the
       * IO: spend gate, Gemini image call, storage upload, signing, metering.
       */
      kind: "generate_image";
      prompt: string;
      /**
       * Rendered source-image reference for editing mode (a Telnyx media URL,
       * an `email-attachments:<path>` ref, an own-storage signed URL, or a
       * generated-images path). Absent → generate from scratch. The WORKER
       * validates/fetches it against its platform-source allowlist.
       */
      inputImage?: string;
      saveAs: string;
    }
  | {
      // Enrich/create a customer profile. The planner resolves the phone (key)
      // and reads the name/email vars; the worker does the alias-aware, fill-only
      // write (and skips known business contacts).
      kind: "upsert_customer";
      /** The contact KEY: an E.164 number, or an `email:` key for a phoneless lead. */
      e164: string;
      name: string;
      email: string;
      /**
       * The flow's own var name for the address, present only when the key IS
       * an email key. The duplicate-lead guard matches prior runs on this field
       * (a phoneless lead has no lead_phone to match on).
       */
      emailVar?: string;
      /**
       * Resolved lead language ("en"/"es") when the step named a var holding
       * one. Any other value is dropped at plan time, so the worker never
       * writes a junk language.
       */
      language?: string;
      /** Set when the phone var was missing/unusable, skip, never fail. */
      skipReason?: string;
    }
  | {
      // Add a row to one of the business's custom tables. The planner renders
      // every value template and resolves the contact phone to E.164; the
      // worker validates the rendered values against the table's schema and
      // inserts (or upserts) the row. All rendered values empty is a plan
      // error, never a row of blanks.
      kind: "add_table_row";
      tableId: string;
      tableName?: string;
      /** Rendered column values, keyed by column id or label. Empty renders are dropped by the planner. */
      values: Record<string, string>;
      upsertKeyField?: string;
      /** E.164 of the lead, for a contact-linked table. Absent when the step names no contact phone var. */
      contactE164?: string;
      saveAs?: string;
    }
  | {
      /**
       * Classify `text` into exactly one of `values` (or the reserved
       * "unclear" fallback), saving the winner into vars[saveAs]. The planner
       * resolves the text (a var or the trigger's message) and pre-computes
       * the fallback: empty text plans `resolved: "unclear"` directly so the
       * worker never burns a model call on nothing.
       */
      kind: "classify";
      text: string;
      question?: string;
      categories: { value: string; description?: string }[];
      saveAs: string;
      /** Set when no model call is needed (empty text), the decided value. */
      resolved?: string;
    }
  | {
      /**
       * Maintain the contact's lead-state tags. The planner resolves the
       * phone; `skipReason` set means the phone was unusable, the worker
       * notes the skip instead of failing (a lead-data gap is not a flow
       * bug), mirroring send_sms's templated-recipient behavior.
       */
      kind: "update_contact";
      e164: string;
      addTags: string[];
      removeTags: string[];
      /** Rendered noteTemplate, forwarded as the tag_changed event's note. */
      note?: string;
      skipReason?: string;
    }
  | {
      /**
       * Goal Event checkpoint. `reachedVia` is the event kind when an
       * external jump fast-forwarded the run here (stamped in vars as
       * `__goal_<id>`). "passed_inline" means execution simply arrived.
       * The worker records that as not met, not as a reached goal.
       */
      kind: "goal";
      label: string;
      reachedVia: string;
    }
  | {
      /**
       * Follow-up series. The planner only resolves who the lead is. The
       * worker loads the schedule, decides the next touch, and re-parks.
       */
      kind: "follow_up_cadence";
      stepId: string;
      source: "stored" | "inline";
      phone: string;
      email: string;
      name: string;
      cadence?: unknown;
    }
  | {
      /**
       * Place an outbound AI call and PARK the run until it ends. The planner
       * resolves the callee phone and renders the persona/pre-alert templates;
       * the worker owns the IO (dial ledger, origination call, park). The
       * notify/transfer refs pass through UNRESOLVED (only the worker can
       * reach the roster/contacts tables). `marker` is the per-step
       * resolution flag (stamped by the resume paths alongside `saveAs`).
       * `skipReason` set means the callee phone was unusable, the worker
       * stamps the not_placed sentinel and skips instead of failing (a
       * lead-data gap is not a flow bug), mirroring send_sms.
       */
      kind: "place_ai_call";
      to: string;
      persona: string;
      /** Rendered known-details note ("" = none configured). */
      contextNote: string;
      /** Rendered voicemail message. Absent = hang up on a machine, as before. */
      voicemailScript?: string;
      /**
       * Rendered clause for the owner call summary when nobody live answered.
       * Absent = the summary wording is unchanged. Never sent to the model.
       */
      noAnswerSummaryNote?: string;
      notifyE164?: string;
      notifyRef?: ContactRef;
      /** Send the summary to the business owner (tenant-neutral recipient). */
      notifyOwner?: boolean;
      transferToE164?: string;
      transferToRef?: ContactRef;
      /** Rendered pre-alert SMS body ("" = none configured). */
      preSmsBody: string;
      /** Second-leg reach ladder targets, in order (mutually exclusive with transfer). */
      reachRefs?: ContactRef[];
      /** How long each reach target rings before the next one is tried. */
      reachRingSeconds?: number;
      /** Rendered reach pre-alert SMS body ("" = none configured). */
      reachPreSmsBody?: string;
      /** Round-robin window: the worker reorders the first N resolved targets. */
      reachRotateFirst?: number;
      /** Ring the dialed contact's assigned agent before the ladder. */
      reachAssignedAgentFirst?: true;
      /** Summary recipient follows the resolved first ladder target. */
      notifyFirstReachTarget?: true;
      /** Copy the summary to the contact's assigned agent (worker-resolved). */
      copySummaryToAssignedAgent?: true;
      /** Copy the summary to this saved teammate (worker-resolved). */
      alsoNotifyRef?: ContactRef;
      captureFields?: string[];
      /** Per-step calling window, passed through for the worker to evaluate. */
      callWindow?: CallWindow;
      /** Park ceiling override in minutes (see FlowStep.waitMinutes). */
      waitMinutes?: number;
      saveAs: string;
      marker: string;
      skipReason?: string;
    };

export type StepPlan =
  | { ok: true; action: StepAction }
  | { ok: false; error: string };

function triggerString(scope: StepScope, key: string): string {
  const v = scope.trigger?.[key];
  return typeof v === "string" ? v : "";
}

/**
 * The teammate a send step's `toAgentNameVar` asks for: the var's trimmed
 * value, or "" when the flow reached this step without one (unset, empty, or
 * the "none" the engine writes into claimed_agent when nobody claimed). Same
 * empty/"none" convention as route_to_team's agentNameVar; the actual roster
 * resolution happens in the worker, which alone can read the roster.
 */
function agentNameVarValue(varName: string, scope: StepScope): string {
  const raw = scope.vars?.[varName];
  const wanted = typeof raw === "string" ? raw.trim() : "";
  return !wanted || wanted.toLowerCase() === "none" ? "" : wanted;
}

/** Max cc (and, separately, bcc) recipients on one send. Mirrors the schema. */
const MAX_CC_BCC_RECIPIENTS = 10;

/**
 * The tokens a field extraction produces when the lead simply has no value:
 * the prompts say "answer 'none'", and models reach for the other four too.
 * Kept in one place because every recipient-taking step has to treat them the
 * same way, and a step that missed one used to fail whole runs.
 */
export const EMPTYISH_RECIPIENTS = ["none", "n/a", "na", "null", "unknown"];

/**
 * True when a rendered recipient carries no usable value: blank, or one of the
 * extraction sentinels above.
 *
 * Callers pair this with a `{{` check on the RAW template. A recipient that
 * came from a template var can legitimately be missing (the lead had no phone
 * or email, or the scrub cleared a bogus one), which is a lead-data gap and
 * plans a SKIP. A LITERAL empty recipient is a flow-config bug and stays a
 * hard plan failure.
 */
function isEmptyishRecipient(rendered: string): boolean {
  return !rendered || EMPTYISH_RECIPIENTS.includes(rendered.toLowerCase());
}

/**
 * Render each cc/bcc template, then normalize the results the same way every
 * other send path does: split comma/semicolon/whitespace lists, validate each
 * address, lowercase, de-dup, and cap. Keeps the platform (Resend) path in
 * lockstep with the owner-mailbox adapter and the email_log it writes.
 */
function normalizeFlowRecipients(templates: string[] | undefined, scope: StepScope): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const template of templates ?? []) {
    const rendered = renderTemplate(template, scope);
    for (const part of rendered.split(/[,;\s]+/)) {
      const addr = part.trim().toLowerCase();
      if (!addr || seen.has(addr) || !isPlausibleEmail(addr)) continue;
      seen.add(addr);
      out.push(addr);
      if (out.length >= MAX_CC_BCC_RECIPIENTS) return out;
    }
  }
  return out;
}

/**
 * A var that holds the lead's own email address. The list is the same one
 * the contact-filing path uses (`LEAD_EMAIL_KEYS`): seller, buyer, invitee,
 * and the rest, not only keys that contain "lead". Owner, agent, team, and
 * staff addresses are not on that list, so those emails keep the internal
 * vendor name.
 */
function isLeadEmailKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return LEAD_EMAIL_KEYS.some((candidate) => candidate === normalized);
}

/**
 * True when this rendered recipient is an address the run already knows as
 * the lead's. Owner QT mail and a literal office address do not match, so
 * those bodies keep the internal vendor name.
 */
function emailGoesToLead(to: string, scope: StepScope): boolean {
  const target = to.trim().toLowerCase();
  if (!target.includes("@")) return false;
  const vars = scope.vars ?? {};
  for (const [key, value] of Object.entries(vars)) {
    if (typeof value !== "string") continue;
    if (!isLeadEmailKey(key)) continue;
    if (value.trim().toLowerCase() === target) return true;
  }
  const trigger = scope.trigger;
  if (trigger) {
    for (const key of ["contact_email", "from"] as const) {
      const value = trigger[key];
      if (typeof value !== "string") continue;
      if (value.trim().toLowerCase() === target) return true;
    }
  }
  return false;
}

/** Lead-facing prose: internal vendor names become the public site name. A business's display-name overrides (seeded into the run vars at run start) rewrite the built-in spelling to the tenant's spelling. */
function leadFacingCopy(text: string, scope: StepScope): string {
  return applyLeadFacingSourceNames(text, overridesFromVars(scope.vars ?? {})).text;
}

/**
 * A mailbox or extraction failure on an email_extract. When the step opted
 * in with continueOnFailure, the run records a skip and continues, so a
 * later team offer still goes out. Otherwise the failure stands.
 */
export function emailExtractTransportOutcome(
  continueOnFailure: boolean,
  error: string
):
  | { kind: "fail"; error: string }
  | {
      kind: "ok";
      skipped: true;
      result: { skipped: "mailbox_unavailable"; error: string };
    } {
  if (!continueOnFailure) return { kind: "fail", error };
  return {
    kind: "ok",
    skipped: true,
    result: { skipped: "mailbox_unavailable", error }
  };
}

/**
 * A browser step (browse_extract / browse_action) failure. When the step
 * opted in with continueOnFailure, the run records a skip and continues, so
 * a portal login/layout failure cannot stop the lead text or team offer
 * behind it (and a named screenshot it would have published is simply
 * absent from the later attach). Otherwise the failure stands, including
 * the retry path for transient faults. Diagnostic result fields the failed
 * step attached (failure screenshot/source paths) ride along on the skip.
 */
export function browserStepFailureOutcome(
  continueOnFailure: boolean,
  error: string,
  result?: Record<string, unknown>
):
  | { kind: "fail"; error: string; result?: Record<string, unknown> }
  | {
      kind: "ok";
      skipped: true;
      result: { skipped: "browser_failed"; error: string } & Record<string, unknown>;
    } {
  if (!continueOnFailure) {
    return { kind: "fail", error, ...(result ? { result } : {}) };
  }
  return {
    kind: "ok",
    skipped: true,
    result: { ...(result ?? {}), skipped: "browser_failed", error }
  };
}

/**
 * Render one browse_action action list against run vars. Shared by the step's
 * main `actions` and its forEachLink `forEachSetupActions`.
 *
 * A target may itself be a template: `click_text "{{vars.lead_name}}"` is
 * how a flow opens ONE lead's row on a portal list whose rows carry no
 * hrefs (HomeLight's referral dashboard), where forEachLink cannot reach
 * and a search-box fill races the list re-render. Rendered only when the
 * braces are present, so every existing literal target stays
 * byte-identical. An empty render fails the step here, at plan time: the
 * sidecar would otherwise wait the full click timeout on "" and blame
 * the page for a value the run never had.
 *
 * `label` names the list in the error ("setup" for the setup list, "" for
 * the main list, keeping its existing message byte-identical).
 */
function renderBrowseActionItems(
  items: BrowseActionItem[],
  scope: StepScope,
  label: string
): { ok: true; actions: BrowseActionPlanned[] } | { ok: false; error: string } {
  const what = label ? `${label} action` : "action";
  const actions: BrowseActionPlanned[] = [];
  for (const a of items) {
    const target = a.target.includes("{{")
      ? renderTemplate(a.target, scope).trim()
      : a.target;
    if (!target) {
      return {
        ok: false,
        error: `browse_action: ${what} target "${a.target}" rendered empty`
      };
    }
    const alternates = (a.alternateTargets ?? [])
      .map((item) => (item.includes("{{") ? renderTemplate(item, scope).trim() : item.trim()))
      .filter((item) => item.length > 0);
    // Playwright `:has-text("")` matches every element. A blank name
    // renders the referrals-row selector that way and would open the
    // wrong lead. Fail here, the same as an empty target.
    if (emptyHasTextSelector(target) || alternates.some(emptyHasTextSelector)) {
      return {
        ok: false,
        error: `browse_action: ${what} target "${a.target}" rendered an empty :has-text(), which matches every row`
      };
    }
    const untilText = typeof a.untilText === "string" ? a.untilText.trim() : "";
    const appearWithinMs =
      typeof a.appearWithinMs === "number" && a.appearWithinMs > 0
        ? Math.min(60000, Math.floor(a.appearWithinMs))
        : 0;
    actions.push({
      kind: a.kind,
      target,
      value: a.valueTemplate ? renderTemplate(a.valueTemplate, scope).trim() : "",
      ...(a.optional === true ? { optional: true } : {}),
      ...(alternates.length > 0 ? { alternateTargets: alternates } : {}),
      ...(appearWithinMs > 0 ? { appearWithinMs } : {}),
      ...(untilText ? { untilText } : {})
    });
  }
  return { ok: true, actions };
}

/**
 * Resolve the page a browse step opens. Precedence: urlVar when it resolves
 * to a non-empty value, otherwise the fixed url rendered against scope (so
 * {{vars.*}} / {{now.*}} in its path or query fill in at plan time). A
 * url-only step therefore plans fine in a schedule-trigger scope with no URL
 * variable. The resolved URL still passes the worker's normalizeBrowseUrl
 * SSRF check before anything is fetched, whichever source it came from.
 */
function resolveBrowseStepUrl(
  step: { type: "browse_extract" | "browse_action"; url?: string; urlVar?: string },
  scope: StepScope
): { ok: true; url: string } | { ok: false; error: string } {
  const fromVar = step.urlVar ? scope.vars?.[step.urlVar] : undefined;
  if (typeof fromVar === "string" && fromVar.trim()) return { ok: true, url: fromVar };
  if (step.url) {
    const rendered = renderTemplate(step.url, scope).trim();
    if (rendered) return { ok: true, url: rendered };
    return { ok: false, error: `${step.type}: url rendered empty` };
  }
  if (step.urlVar) {
    return { ok: false, error: `${step.type}: urlVar "${step.urlVar}" is not set` };
  }
  return { ok: false, error: `${step.type}: no url or urlVar configured` };
}

/**
 * Plan the one side effect for a step. Pure: never performs IO, only decides
 * WHAT the worker should do and validates that the inputs the step needs are
 * present in scope. Returns `{ ok: false }` for a recoverable "missing input"
 * so the worker can mark the step failed without throwing.
 */
export function planStep(step: FlowStep, scope: StepScope): StepPlan {
  switch (step.type) {
    case "extract_url": {
      const fromTrigger = triggerString(scope, "url");
      const url = fromTrigger || firstUrlInText(triggerString(scope, "windowText"));
      if (!url) {
        return { ok: false, error: "extract_url: no URL in the triggering messages" };
      }
      return { ok: true, action: { kind: "set_vars", vars: { [step.saveAs]: url } } };
    }
    case "browse_extract": {
      const resolved = resolveBrowseStepUrl(step, scope);
      if (!resolved.ok) return resolved;
      const url = resolved.url;
      const skipMarker = withCleverTakenMarkers(normalizeMarkerValue(step.skipWhenText));
      const continueMarker = normalizeMarkerValue(step.continueWhenText);
      return {
        ok: true,
        action: {
          kind: "browse",
          url,
          ...(step.fields && step.fields.length > 0 ? { fields: step.fields } : {}),
          ...(step.extractLinks && step.extractLinks.length > 0
            ? { extractLinks: step.extractLinks }
            : {}),
          auth: step.auth,
          screenshot:
            step.screenshot === true || Boolean(step.screenshotName) ? true : step.screenshot,
          ...(step.screenshotName ? { screenshotName: step.screenshotName } : {}),
          ...(step.continueOnFailure === true ? { continueOnFailure: true } : {}),
          ...(step.fillOnlyEmpty === true ? { fillOnlyEmpty: true } : {}),
          ...(skipMarker !== undefined ? { skipWhenText: skipMarker } : {}),
          ...(continueMarker !== undefined ? { continueWhenText: continueMarker } : {}),
          ...(step.forceWhenText && step.forceWhenText.length > 0
            ? {
                forceWhenText: step.forceWhenText
                  .map((rule) => ({
                    contains: rule.contains.trim(),
                    set: rule.set
                  }))
                  .filter((rule) => rule.contains.length > 0)
              }
            : {}),
          ...(step.failWhenBlank && step.failWhenBlank.length > 0
            ? { failWhenBlank: step.failWhenBlank }
            : {})
        }
      };
    }
    case "extract_text": {
      // Read the same structured fields out of the inbound message text rather
      // than a fetched page. For an SMS run, that text is the message that
      // started the run (the one that carries trigger.url), not the oldest
      // alert still sitting in the correlation window. A single-message
      // window is unchanged.
      const text = triggeringMessageText(scope.trigger).trim();
      if (!text) {
        return { ok: false, error: "extract_text: no message text to read" };
      }
      return { ok: true, action: { kind: "extract_text", text, fields: step.fields } };
    }
    case "doc_extract": {
      // Default source: the triggering email's document attachment. A blank
      // ref (no attachment on this trigger, or an upstream var that never
      // filled) plans a SKIP, not a failure, an all-text email arriving on
      // a doc-intake flow is normal traffic.
      const sourceRef = renderTemplate(step.sourceTemplate ?? "{{trigger.document}}", scope).trim();
      if (!sourceRef) {
        return {
          ok: true,
          action: {
            kind: "doc_extract",
            sourceRef: "",
            fields: step.fields,
            skipReason: "no document on this trigger to read"
          }
        };
      }
      const fileTitle = step.fileAs
        ? renderTemplate(step.fileAs.titleTemplate, scope).trim()
        : "";
      // Contact-link source: when contactPhoneVar names one of THIS step's
      // extracted fields, only the platform can resolve it (extraction
      // happens there), pass the field NAME. Otherwise resolve the var
      // from scope now; an empty value still rides along so the platform
      // reports the "no phone value" note instead of silently unlinking.
      const contactVar = step.fileAs?.contactPhoneVar;
      const contactFromOwnField =
        contactVar !== undefined && step.fields.some((f) => f.name === contactVar);
      const contactPhone =
        contactVar !== undefined && !contactFromOwnField
          ? String(scope.vars?.[contactVar] ?? "").trim()
          : "";
      return {
        ok: true,
        action: {
          kind: "doc_extract",
          sourceRef,
          fields: step.fields,
          // A filing title that rendered blank falls back to the ref's file
          // name at the platform side; keep filing intent by sending a title.
          ...(step.fileAs
            ? {
                fileTitle: fileTitle || "Filed document",
                fileAudience: step.fileAs.audience ?? "staff",
                ...(contactFromOwnField ? { fileContactField: contactVar } : {}),
                ...(contactVar !== undefined && !contactFromOwnField
                  ? { fileContactPhone: contactPhone }
                  : {}),
                ...(step.fileAs.recordFieldsFromExtraction ? { fileRecordFields: true } : {}),
                ...(step.fileAs.renewalDateField
                  ? { fileRenewalField: step.fileAs.renewalDateField }
                  : {})
              }
            : {})
        }
      };
    }
    case "email_extract": {
      // The body-match terms narrow the inbox read to THIS lead's email; render
      // them now (the worker does only IO) and drop any that render blank (e.g. a
      // city var that wasn't captured) so a missing optional term never blocks the
      // match. No terms means "no body filter", fromContains + recency still
      // scope the read.
      const bodyContains = (step.matchTemplates ?? [])
        .map((t) => renderTemplate(t, scope).trim())
        .filter((t) => t.length > 0);
      // The author's whole-word subject guard, when the step sets one. A
      // blank render means the step did not pin a name.
      const authoredSubjectFirstName = step.subjectFirstName
        ? renderTemplate(step.subjectFirstName, scope).trim()
        : "";
      const fromContains = (step.fromContains ?? "").trim();
      // Contact-detail reads default the guard to the lead's first name and
      // require the contact-email subject. New Referral alert parses (they
      // also extract price, timeframe, or summary) do not, so they still
      // match the notification email.
      const contactDetailRead = isHomeLightContactDetailRead(
        fromContains,
        step.fields.map((field) => field.name)
      );
      const leadFirstRaw = scope.vars?.lead_first_name;
      const leadFirstName = typeof leadFirstRaw === "string" ? leadFirstRaw.trim() : "";
      const subjectFirstName = authoredSubjectFirstName || (contactDetailRead ? leadFirstName : "");
      const requireHomeLightSubject = contactDetailRead && subjectFirstName.length > 0;
      return {
        ok: true,
        action: {
          kind: "email_extract",
          connectionId: step.connectionId,
          fromContains,
          bodyContains,
          lookbackMinutes: Math.max(1, Math.round(step.lookbackMinutes ?? 60)),
          fields: step.fields,
          fillOnlyEmpty: step.fillOnlyEmpty === true,
          ...(step.continueOnFailure === true ? { continueOnFailure: true } : {}),
          ...(step.noMatchVars && Object.keys(step.noMatchVars).length > 0
            ? { noMatchVars: step.noMatchVars }
            : {}),
          ...(subjectFirstName ? { subjectFirstName } : {}),
          ...(requireHomeLightSubject ? { requireHomeLightSubject: true } : {}) // pragma: allowlist secret
        }
      };
    }
    case "send_sms": {
      // MMS attachment: resolve the image URL var an earlier generate_image
      // step produced. Anything that is not an http(s) URL (empty var, failed
      // generation prose) degrades to a plain text send, the message itself
      // must never be blocked by an image hiccup.
      let mediaUrl: string | undefined;
      if (step.mediaUrlVar) {
        const rawMedia = scope.vars?.[step.mediaUrlVar];
        const candidate = typeof rawMedia === "string" ? rawMedia.trim() : "";
        if (/^https?:\/\//i.test(candidate)) mediaUrl = candidate;
      }
      // One flag for every real send. The no-recipient skip below
      // carries it too: the reminder phone fallback may rewrite that
      // skip into a send, which must attach exactly like a normal one.
      const shot = {
        ...(step.attachScreenshot === true ? { attachScreenshot: true as const } : {}),
        ...(step.attachScreenshots !== undefined
          ? { attachScreenshots: step.attachScreenshots }
          : {})
      };
      let quiet: SendSmsQuietPlan | undefined;
      if (step.quietHours) {
        const q = step.quietHours;
        const emailRaw = q.emailFallbackVar ? scope.vars?.[q.emailFallbackVar] : "";
        // The fallback address comes from page EXTRACTION, which answers "none"
        // (or other prose) when the lead has no email, only an @-bearing value
        // may select the email-instead branch; anything else means defer.
        const emailTo = typeof emailRaw === "string" ? emailRaw.trim() : "";
        const candidates = (scope.contactTimezoneCandidates ?? []).filter(
          (zone) => typeof zone === "string" && zone.trim()
        );
        // A known unique contact zone beats ambiguous candidates; the worker
        // sets one or the other, never both, so this is only a guard. An
        // author lock beats them too: the locked literal decides alone and
        // the ambiguous branch never runs.
        const ambiguous =
          candidates.length >= 2 && !scope.contactTimezone && q.lockTimezone !== true;
        quiet = {
          // With ambiguous candidate zones the quiet check decides across
          // all of them and never falls through to the step literal, the
          // location, or the business: a known-but-ambiguous contact must
          // not text on the clinic clock. Otherwise a literal zone is the
          // location-level default, below a known contact zone, unless the
          // author locked it; blank or "recipient" resolves against the
          // run contact / step location / business.
          timezone: ambiguous
            ? ""
            : resolveRecipientZone(scope, q.timezone, q.lockTimezone === true),
          ...(ambiguous ? { candidateTimezones: candidates } : {}),
          // Carry the author lock so the worker's stale-reminder check
          // can honor it: without this the lock never reaches the send
          // step and the check re-resolves without it.
          ...(q.lockTimezone === true ? { lockTimezone: true as const } : {}),
          noSendAfter: q.noSendAfter,
          resumeAt: q.resumeAt,
          emailTo: emailTo.includes("@") ? emailTo : "",
          emailSubject: renderTemplate(
            q.emailSubject ?? "Following up on your inquiry",
            scope
          ).trim(),
          ...(q.emailFromConnectionId ? { emailFromConnectionId: q.emailFromConnectionId } : {})
        };
      }
      // Named-agent send: the planner can't reach the roster DB, so pass the
      // agent name + the UNRENDERED body through; the worker resolves the
      // member's phone and renders the body with {{agent.*}} in scope.
      if (step.toAgentName) {
        return {
          ok: true,
          action: {
            kind: "send_sms",
            to: "",
            body: step.body,
            toAgentName: step.toAgentName.trim(),
            ...(step.ownerFacing === true ? { ownerFacing: true } : {}),
            ...(quiet ? { quiet } : {}),
            ...(mediaUrl ? { mediaUrl } : {}),
            ...shot
          }
        };
      }
      // Dynamic teammate send: render the var here, resolve it against the
      // roster in the worker. Empty or "none" means the flow reached this step
      // without a teammate (a route_to_team nobody claimed, an un-pinned
      // hand-off). That is a state gap, so SKIP with a note rather than fail.
      if (step.toAgentNameVar) {
        const wanted = agentNameVarValue(step.toAgentNameVar, scope);
        if (!wanted) {
          return {
            ok: true,
            action: { kind: "send_sms", to: "", body: step.body, skipReason: "no_teammate_named" }
          };
        }
        return {
          ok: true,
          action: {
            kind: "send_sms",
            to: "",
            body: step.body,
            toAgentNameValue: wanted,
            ...(step.ownerFacing === true ? { ownerFacing: true } : {}),
            ...(quiet ? { quiet } : {}),
            ...(mediaUrl ? { mediaUrl } : {}),
            ...shot
          }
        };
      }
      // Dynamic recipient (saved employee/contact). Like toAgentName, the worker
      // resolves the number AND renders the body (it alone knows the source), so
      // the planner passes the raw body through.
      if (step.toRef) {
        return {
          ok: true,
          action: {
            kind: "send_sms",
            to: "",
            body: step.body,
            toRef: step.toRef,
            ...(step.ownerFacing === true ? { ownerFacing: true } : {}),
            ...(quiet ? { quiet } : {}),
            ...(mediaUrl ? { mediaUrl } : {}),
            ...shot
          }
        };
      }
      // collapseEmpty: an empty personalization var must not leave a broken
      // "Hi !" greeting in the customer-facing text (bug-hunt round 4).
      const body = scrubUnsourcedIndustry(
        renderTemplate(step.body, scope, { collapseEmpty: true }).trim(),
        scope
      );
      if (!body) return { ok: false, error: "send_sms: body is empty after templating" };
      // Leave the vendor name in the body. A plain `to` can be a templated
      // roster number (`{{vars.claimed_agent_phone}}`), and only the worker
      // can tell that from a lead. It rewrites after the roster check.
      // Named teammates already returned above with the raw template.
      // Group reply: recipients come from the inbound thread roster, not `to`.
      // Everyone in trigger.participants except our own business number
      // (trigger.to), de-duped, preserving order.
      if (step.replyToGroup) {
        const ownNumber = triggerString(scope, "to");
        const raw = scope.trigger?.participants;
        const seen = new Set<string>();
        const recipients: string[] = [];
        if (Array.isArray(raw)) {
          for (const p of raw) {
            if (typeof p !== "string") continue;
            const n = p.trim();
            if (!n || n === ownNumber || seen.has(n)) continue;
            seen.add(n);
            recipients.push(n);
          }
        }
        if (recipients.length === 0) {
          return {
            ok: false,
            error: "send_sms: replyToGroup but the trigger has no other group participants"
          };
        }
        return {
          ok: true,
          action: {
            kind: "send_sms",
            to: recipients[0],
            recipients,
            body,
            ...(step.ownerFacing === true ? { ownerFacing: true } : {}),
            ...(quiet ? { quiet } : {}),
            ...(mediaUrl ? { mediaUrl } : {}),
            ...shot
          }
        };
      }
      const toRaw = renderTemplate(step.to ?? "", scope).trim();
      // A recipient that came from a TEMPLATE VAR (extraction output) can
      // legitimately be missing: the lead had no phone, or the scrub cleared
      // a bogus one. That's a lead-data gap, not a flow-config bug, so plan a
      // SKIP (the worker notes it in actions_taken) instead of failing the
      // whole run. A LITERAL bad recipient stays a hard plan failure.
      const fromTemplateVar = (step.to ?? "").includes("{{");
      const emptyish = isEmptyishRecipient(toRaw);
      if (emptyish) {
        if (fromTemplateVar) {
          // Carry every field a normal send would: the worker may
          // rewrite this skip into a real send when the reminder
          // phone fallback resolves a number, and that send must
          // still honor quiet hours, media, and the screenshot flag.
          // A skip that stays a skip ignores them, and test-mode
          // simulation reports the skip unchanged.
          return {
            ok: true,
            action: {
              kind: "send_sms",
              to: "",
              body,
              // ownerFacing stays off: the fallback never rewrites an
              // owner-facing step, so the flag has no send to ride.
              ...(quiet ? { quiet } : {}),
              ...(mediaUrl ? { mediaUrl } : {}),
              ...shot,
              skipReason: "no_recipient_phone"
            }
          };
        }
        return { ok: false, error: "send_sms: recipient is empty after templating" };
      }
      // Telnyx only accepts E.164. Extracted phones arrive in page formatting,
      // "(840) 275-3158", "840.275.3158", so coerce NANP shapes to +1XXXXXXXXXX
      // and fail fast (no retries) on anything unparseable instead of burning
      // MAX_ATTEMPTS on a guaranteed Telnyx 40310 "Invalid 'to' address".
      const to = coerceDialableE164(toRaw, { defaultCountry: scope.phoneCountry });
      if (!to) {
        if (fromTemplateVar) {
          return {
            ok: true,
            action: { kind: "send_sms", to: "", body, skipReason: "unparseable_recipient_phone" }
          };
        }
        return {
          ok: false,
          error: `send_sms: recipient "${toRaw}" is not a valid phone number`
        };
      }
      return {
        ok: true,
        action: {
          kind: "send_sms",
          to,
          body,
          ...(step.ownerFacing === true ? { ownerFacing: true } : {}),
          ...(quiet ? { quiet } : {}),
          ...(mediaUrl ? { mediaUrl } : {}),
          ...shot
        }
      };
    }
    case "reply_to_comment": {
      const replyBody = leadFacingCopy(
        renderTemplate(step.body, scope, { collapseEmpty: true }).trim(),
        scope
      );
      if (!replyBody) {
        return { ok: false, error: "reply_to_comment: body is empty after templating" };
      }
      // Default to the comment that triggered the run. webhookTriggerScope
      // publishes it as both comment_id and event_id; prefer the named one
      // so a flow reads plainly, and fall back for older runs.
      // Derived, never authored: the surface follows the trigger that
      // started the run.
      const replyPlatform =
        String((scope.trigger as Record<string, unknown> | undefined)?.from ?? "") ===
        "facebook_comment"
          ? "facebook"
          : "instagram";
      const commentTemplate = step.commentId ?? "{{trigger.comment_id}}";
      const commentId =
        renderTemplate(commentTemplate, scope).trim() ||
        (step.commentId ? "" : renderTemplate("{{trigger.event_id}}", scope).trim());
      if (!commentId) {
        // A flow that also runs off a non-comment trigger has nothing to
        // answer here, so skip it rather than failing the whole run.
        return {
          ok: true,
          action: {
            kind: "reply_to_comment",
            replyMode: step.replyMode,
            platform: replyPlatform,
            commentId: "",
            body: replyBody,
            skipReason: "no_comment_id"
          }
        };
      }
      // The Page the comment was left on, so the worker routes the reply to
      // the connection that owns it. Only for the triggering comment: a step
      // naming a different comment outright has no known Page, and routing
      // it by the trigger's Page would post from the wrong one.
      const pageId = step.commentId
        ? ""
        : renderTemplate("{{trigger.page_id}}", scope).trim();
      const instagramAccountId = step.commentId
        ? ""
        : renderTemplate("{{trigger.instagram_account_id}}", scope).trim();
      return {
        ok: true,
        action: {
          kind: "reply_to_comment",
          replyMode: step.replyMode,
          platform: replyPlatform,
          commentId,
          body: replyBody,
          ...(pageId ? { pageId } : {}),
          ...(instagramAccountId ? { instagramAccountId } : {})
        }
      };
    }

    case "send_whatsapp": {
      // Same recipient semantics as send_sms (minus group replies and MMS):
      // named roster member / saved contact ref pass through UNRENDERED for
      // the worker to resolve; a templated `to` renders here with the same
      // lead-data-gap skip rules.
      if (step.toAgentName) {
        return {
          ok: true,
          action: {
            kind: "send_whatsapp",
            to: "",
            body: step.body,
            toAgentName: step.toAgentName.trim()
          }
        };
      }
      if (step.toAgentNameVar) {
        const waWanted = agentNameVarValue(step.toAgentNameVar, scope);
        if (!waWanted) {
          return {
            ok: true,
            action: {
              kind: "send_whatsapp",
              to: "",
              body: step.body,
              skipReason: "no_teammate_named"
            }
          };
        }
        return {
          ok: true,
          action: {
            kind: "send_whatsapp",
            to: "",
            body: step.body,
            toAgentNameValue: waWanted
          }
        };
      }
      if (step.toRef) {
        return {
          ok: true,
          action: { kind: "send_whatsapp", to: "", body: step.body, toRef: step.toRef }
        };
      }
      // Same as SMS: the worker rewrites after it knows the recipient is a
      // lead. A templated roster number must keep the internal vendor name.
      const waBody = renderTemplate(step.body, scope, { collapseEmpty: true }).trim();
      if (!waBody) {
        return { ok: false, error: "send_whatsapp: body is empty after templating" };
      }
      const waToRaw = renderTemplate(step.to ?? "", scope).trim();
      const waFromTemplateVar = (step.to ?? "").includes("{{");
      const waEmptyish = isEmptyishRecipient(waToRaw);
      if (waEmptyish) {
        if (waFromTemplateVar) {
          return {
            ok: true,
            action: {
              kind: "send_whatsapp",
              to: "",
              body: waBody,
              skipReason: "no_recipient_phone"
            }
          };
        }
        return { ok: false, error: "send_whatsapp: recipient is empty after templating" };
      }
      // Unlike SMS (Telnyx, NANP-biased), WhatsApp recipients are wa_ids:
      // plus-less INTERNATIONAL digit runs round-trip straight from
      // inbound webhooks and lead vars (e.g. UK "447911123456"). Accept
      // E.164, NANP shapes, and any 8-15 digit non-zero-leading run,
      // mirroring the deliver helper's toWaId.
      const waDigits = waToRaw.replace(/\D/g, "");
      const waToLoose = isE164(waToRaw)
        ? waToRaw
        : (coerceDialableE164(waToRaw, { defaultCountry: scope.phoneCountry }) ??
          (waDigits.length >= 8 && waDigits.length <= 15 && !waDigits.startsWith("0")
            ? `+${waDigits}`
            : null));
      // Country code 1 is NANP-only: a `+1` result the strict normalizer
      // rejects (wrong length, or 0/1-leading area/exchange code) is just as
      // undialable on WhatsApp, and the digit-run fallback above would
      // otherwise resurrect exactly the junk coerceDialableE164 stops. The
      // +52 arm applies the same national-plan strictness for Mexico.
      const waTo = waToLoose?.startsWith("+1")
        ? normalizeNanpToE164(waToLoose)
        : waToLoose?.startsWith("+52")
          ? normalizeMxToE164(waToLoose)
          : waToLoose;
      if (!waTo) {
        if (waFromTemplateVar) {
          return {
            ok: true,
            action: {
              kind: "send_whatsapp",
              to: "",
              body: waBody,
              skipReason: "unparseable_recipient_phone"
            }
          };
        }
        return {
          ok: false,
          error: `send_whatsapp: recipient "${waToRaw}" is not a valid phone number`
        };
      }
      return { ok: true, action: { kind: "send_whatsapp", to: waTo, body: waBody } };
    }
    case "share_document": {
      const via = step.via ?? "sms";
      // Shield the {{share_url}} placement token from the var renderer (it
      // is substituted by the worker AFTER the link is minted), then render
      // everything else normally.
      const shielded = (step.messageTemplate ?? "").replace(SHARE_URL_RE, SHARE_URL_SENTINEL);
      const message = leadFacingCopy(
        renderTemplate(shielded, scope, { collapseEmpty: true })
          .split(SHARE_URL_SENTINEL)
          .join(SHARE_URL_TOKEN)
          .trim(),
        scope
      );
      const toRaw = renderTemplate(step.to, scope).trim();
      // Same lead-data-gap semantics as send_sms: a TEMPLATED recipient that
      // resolved to nothing usable plans a SKIP; a literal bad recipient is a
      // hard config failure.
      const fromTemplateVar = step.to.includes("{{");
      const emptyish = isEmptyishRecipient(toRaw);
      const base = {
        kind: "share_document" as const,
        documentId: step.documentId,
        ...(step.documentTitle ? { documentTitle: step.documentTitle } : {}),
        via,
        message,
        ...(step.saveAs ? { saveAs: step.saveAs } : {})
      };
      if (emptyish) {
        if (fromTemplateVar) {
          return { ok: true, action: { ...base, to: "", skipReason: "no_recipient" } };
        }
        return { ok: false, error: "share_document: recipient is empty after templating" };
      }
      if (via === "sms") {
        const to = coerceDialableE164(toRaw, { defaultCountry: scope.phoneCountry });
        if (!to) {
          if (fromTemplateVar) {
            return {
              ok: true,
              action: { ...base, to: "", skipReason: "unparseable_recipient_phone" }
            };
          }
          return {
            ok: false,
            error: `share_document: recipient "${toRaw}" is not a valid phone number`
          };
        }
        return { ok: true, action: { ...base, to } };
      }
      if (!toRaw.includes("@")) {
        if (fromTemplateVar) {
          return {
            ok: true,
            action: { ...base, to: "", skipReason: "unparseable_recipient_email" }
          };
        }
        return {
          ok: false,
          error: `share_document: recipient "${toRaw}" is not an email address`
        };
      }
      return { ok: true, action: { ...base, to: toRaw } };
    }
    case "run_agent": {
      const base = {
        kind: "run_agent" as const,
        agentId: step.agentId,
        ...(step.agentName ? { agentName: step.agentName } : {}),
        saveAs: step.saveAs
      };
      const saveTitle = step.saveDocument
        ? renderTemplate(step.saveDocument.titleTemplate, scope).trim()
        : "";
      // A filing title that rendered blank keeps the filing intent; the
      // platform falls back to the agent's artifact filename.
      const save = step.saveDocument ? { saveTitle: saveTitle || "Agent output" } : {};
      // Document mode: the ref template (default {{trigger.document}})
      // resolves to an email-attachments:/business-docs: ref. A blank ref
      // (no attachment on this trigger, or an upstream var that never
      // filled) plans a SKIP, not a failure, an all-text email arriving on
      // a document flow is normal traffic.
      if (step.documentTemplate !== undefined || step.input === undefined) {
        const documentRef = renderTemplate(
          step.documentTemplate ?? "{{trigger.document}}",
          scope
        ).trim();
        if (!documentRef) {
          return {
            ok: true,
            action: { ...base, input: "", skipReason: "no document on this trigger to run on" }
          };
        }
        return { ok: true, action: { ...base, input: "", documentRef, ...save } };
      }
      const input = renderTemplate(step.input, scope, { collapseEmpty: true }).trim();
      // Same lead-data-gap semantics as send_sms recipients: a TEMPLATED
      // input that rendered to nothing plans a SKIP (the var lands ""); a
      // literal empty input can't pass the schema's min(1), so this only
      // fires for genuinely missing run data.
      if (!input) {
        if (step.input.includes("{{")) {
          return { ok: true, action: { ...base, input: "", skipReason: "no_input" } };
        }
        return { ok: false, error: "run_agent: input is empty after templating" };
      }
      return { ok: true, action: { ...base, input, ...save } };
    }
    case "send_email": {
      const to = renderTemplate(step.to, scope).trim();
      // collapseEmpty like send_sms: a sentinel location drops its
      // prepositional phrase ("your move in {{vars.lead_city}}" with no city
      // reads "your move"), instead of printing the model's "the area" filler.
      let subject = renderTemplate(step.subject, scope, { collapseEmpty: true }).trim();
      let body = renderTemplate(step.body, scope, { collapseEmpty: true }).trim();
      // Only mail whose recipient is the lead. A QT email to the owner keeps
      // the internal source name in the body. A business with a display-name
      // override is the exception: the tenant chose that spelling for every
      // surface, owner mail included, so the override rewrites both.
      if (emailGoesToLead(to, scope) || overridesFromVars(scope.vars ?? {})) {
        subject = leadFacingCopy(subject, scope);
        body = leadFacingCopy(body, scope);
      }
      // Same lead-data-gap semantics as send_sms / send_whatsapp /
      // share_document: a TEMPLATED recipient that resolved to nothing usable
      // plans a SKIP, a literal one is a hard config failure. This step was the
      // last recipient-taking holdout, and the gap was not theoretical: a
      // HomeLight referral whose portal had not yet released the client's email
      // left {{vars.lead_email}} empty and killed the whole run 11 minutes in,
      // taking the two late-contact retry rungs and the owner wrap-up with it.
      //
      // Checked BEFORE subject/body on purpose. If we are not sending, a blank
      // subject on the mail we are skipping must not fail the run either.
      if (isEmptyishRecipient(to)) {
        if (step.to.includes("{{")) {
          return {
            ok: true,
            action: {
              kind: "send_email",
              to: "",
              subject,
              body,
              attachScreenshot: step.attachScreenshot === true,
              ...(step.attachScreenshots !== undefined
                ? { attachScreenshots: step.attachScreenshots }
                : {}),
              skipReason: "no_recipient_email"
            }
          };
        }
        return { ok: false, error: "send_email: recipient is empty after templating" };
      }
      if (!subject) return { ok: false, error: "send_email: subject is empty after templating" };
      if (!body) return { ok: false, error: "send_email: body is empty after templating" };
      // Render + normalize cc/bcc (validate, split lists, lowercase, de-dup,
      // cap) so the platform and owner-mailbox paths, and the email_log,
      // all carry the exact addresses that get delivered.
      const cc = normalizeFlowRecipients(step.cc, scope);
      const bcc = normalizeFlowRecipients(step.bcc, scope);
      // A templated document ref that rendered blank (e.g. the run_agent
      // step above it skipped, so {{vars.x_document_id}} never filled)
      // sends WITHOUT the attachment rather than failing the step; the
      // worker fails loudly only on a non-blank ref it cannot resolve. A
      // bare "business-docs:" prefix (the id var collapsed empty) counts
      // as blank for the same reason.
      const renderedAttachRef = step.attachDocumentTemplate
        ? renderTemplate(step.attachDocumentTemplate, scope, { collapseEmpty: true }).trim()
        : "";
      const attachDocumentRef = renderedAttachRef === "business-docs:" ? "" : renderedAttachRef;
      // A reply target that rendered blank sends UNTHREADED rather than
      // failing, same degrade as the attachment above: the mail is still
      // worth sending, it just opens its own conversation.
      const replyToEmailLogId = step.replyToEmailLogId
        ? renderTemplate(step.replyToEmailLogId, scope, { collapseEmpty: true }).trim()
        : "";
      return {
        ok: true,
        action: {
          kind: "send_email",
          to,
          ...(cc.length > 0 ? { cc } : {}),
          ...(bcc.length > 0 ? { bcc } : {}),
          subject,
          body,
          attachScreenshot: step.attachScreenshot === true,
          ...(step.attachScreenshots !== undefined
            ? { attachScreenshots: step.attachScreenshots }
            : {}),
          ...(attachDocumentRef ? { attachDocumentRef } : {}),
          ...(replyToEmailLogId ? { replyToEmailLogId } : {}),
          ...(step.replyAll === false ? { replyAll: false } : {}),
          ...(step.brandedSignature ? { brandedSignature: true } : {}),
          ...(step.fromConnectionId ? { fromConnectionId: step.fromConnectionId } : {})
        }
      };
    }
    case "email_organize": {
      const messageIdTpl = step.messageIdTemplate?.trim() || "{{trigger.message_id}}";
      const messageId = renderTemplate(messageIdTpl, scope, { collapseEmpty: true }).trim();
      // Prefer step.connectionId; on connected `email` triggers fall back to
      // trigger.connection_id so organize writes the provider mailbox.
      const triggerConnectionRaw = scope.trigger?.connection_id;
      const triggerConnectionId =
        typeof triggerConnectionRaw === "string" && triggerConnectionRaw.trim()
          ? triggerConnectionRaw.trim()
          : undefined;
      const connectionId = step.connectionId?.trim() || triggerConnectionId;
      if (!messageId && !connectionId) {
        // Tenant path can still organize via email_log_id alone.
        const emailLogIdRaw = scope.trigger?.email_log_id;
        const emailLogId =
          typeof emailLogIdRaw === "string" ? emailLogIdRaw.trim() : "";
        if (!emailLogId) {
          return { ok: false, error: "email_organize: message id is empty after templating" };
        }
      } else if (!messageId && connectionId) {
        return { ok: false, error: "email_organize: message id is empty after templating" };
      }
      const emailLogIdRaw = scope.trigger?.email_log_id;
      const emailLogId =
        typeof emailLogIdRaw === "string" && emailLogIdRaw.trim()
          ? emailLogIdRaw.trim()
          : undefined;
      const addLabels = (step.addLabels ?? [])
        .map((l) => renderTemplate(l, scope, { collapseEmpty: true }).trim())
        .filter(Boolean);
      const removeLabels = (step.removeLabels ?? [])
        .map((l) => renderTemplate(l, scope, { collapseEmpty: true }).trim())
        .filter(Boolean);
      const moveToFolder = step.moveToFolder
        ? renderTemplate(step.moveToFolder, scope, { collapseEmpty: true }).trim()
        : "";
      // Display-only 1-10 score. Rendered here and PARSED at the API boundary,
      // so a model that answered "6/10", "high", or nothing at all costs the
      // score and never the step: the labelling this flow actually depends on
      // must not fail over a cosmetic field.
      const importanceText = step.importanceTemplate
        ? renderTemplate(step.importanceTemplate, scope, { collapseEmpty: true }).trim()
        : "";
      return {
        ok: true,
        action: {
          kind: "email_organize",
          ...(importanceText ? { importanceText } : {}),
          messageId,
          ...(emailLogId ? { emailLogId } : {}),
          ...(connectionId ? { connectionId } : {}),
          ...(step.markRead ? { markRead: true } : {}),
          ...(step.markUnread ? { markUnread: true } : {}),
          ...(step.archive ? { archive: true } : {}),
          ...(step.unarchive ? { unarchive: true } : {}),
          ...(step.trash ? { trash: true } : {}),
          ...(step.star ? { star: true } : {}),
          ...(step.unstar ? { unstar: true } : {}),
          ...(addLabels.length ? { addLabels } : {}),
          ...(removeLabels.length ? { removeLabels } : {}),
          ...(moveToFolder ? { moveToFolder } : {})
        }
      };
    }
    case "notify_owner": {
      const resolved = resolveNotificationMessage(step.message, scope);
      if (!resolved.ok) return { ok: false, error: "notify_owner: message is empty after templating" };
      // An owner alert written for the normal path ("I sent them the
      // greeting") must not be the last word when this run skipped a lead
      // text as untextable: the honest note about what actually went out
      // (and by which channel) rides every owner-facing alert that follows.
      // omitUnknownLeadType: a batch run with no lead context at all (a
      // weekly portal sweep) must not gain a "Lead type: Unknown" line it
      // never asked for; a real lead run still has a lead var and keeps it.
      // A placeholder industry ("Industry: your business") drops the whole
      // clause from the owner alert; lead-facing texts keep the var.
      const message = dropPlaceholderIndustryClause(
        applyStandardLeadHeader(
          withUntextableSmsNote(resolved.message, scope.vars),
          scope.vars ?? {},
          { omitUnknownLeadType: true }
        )
      );
      // An unrenderable cooldown key (no thread id on this provider, a var the
      // run never set) drops the cooldown rather than falling back to a shared
      // empty key, which would silence every alert from the step after the
      // first one.
      const cooldownKey = step.cooldown
        ? renderTemplate(step.cooldown.key, scope, { collapseEmpty: true }).trim()
        : "";
      // A no-reply result joins the burst summary instead of texting the
      // owner once per contact. Per-person alerts (interested, a question)
      // never classify, so they keep today's immediate send.
      const batch = classifyNotifyOwnerForBatch({
        step: { id: step.id, when: step.when },
        message,
        vars: scope.vars ?? {}
      });
      return {
        ok: true,
        action: {
          kind: "notify_owner",
          message,
          ...(batch.batchable
            ? {
                notifyBatch: {
                  stepId: batch.stepId,
                  leadName: batch.leadName,
                  prefix: batch.prefix,
                  rest: batch.rest
                }
              }
            : {}),
          ...(step.cooldown && cooldownKey
            ? {
                cooldown: {
                  stepId: step.id,
                  key: cooldownKey,
                  minutes: step.cooldown.minutes
                }
              }
            : {})
        }
      };
    }
    case "notify_lead_owner": {
      const resolved = resolveNotificationMessage(step.message, scope);
      if (!resolved.ok) {
        return { ok: false, error: "notify_lead_owner: message is empty after templating" };
      }
      // Same honesty rule as notify_owner: whoever owns this lead hears that
      // the texts did not go out. Same header rule too: no lead context, no
      // "Lead type: Unknown" line on a batch alert. Same placeholder
      // industry drop: the owner never sees "Industry: your business".
      const message = dropPlaceholderIndustryClause(
        applyStandardLeadHeader(
          withUntextableSmsNote(resolved.message, scope.vars),
          scope.vars ?? {},
          { omitUnknownLeadType: true }
        )
      );
      const readVar = (name?: string): string => {
        const v = name ? scope.vars?.[name] : undefined;
        return typeof v === "string" ? v.trim() : "";
      };
      const phone = readVar(step.phoneVar);
      const name = readVar(step.nameVar);
      // An all-empty render means "no filter", not "a tag nobody has": the
      // whole point of the fallback is that a bad filter costs noise, never
      // silence.
      const teamTag = step.teamTagTemplate
        ? renderTemplate(step.teamTagTemplate, scope, { collapseEmpty: true }).trim()
        : "";
      return {
        ok: true,
        action: {
          kind: "notify_lead_owner",
          message,
          ...(phone ? { phone } : {}),
          ...(name ? { name } : {}),
          ...(step.unownedFallback ? { unownedFallback: step.unownedFallback } : {}),
          ...(teamTag ? { teamTag } : {}),
          ...(step.attachScreenshot === true ? { attachScreenshot: true as const } : {}),
          ...(step.attachScreenshots !== undefined
            ? { attachScreenshots: step.attachScreenshots }
            : {})
        }
      };
    }
    case "approval_gate": {
      return {
        ok: true,
        action: {
          kind: "await_approval",
          prompt: renderTemplate(step.prompt, scope).trim(),
          ...(step.guardsNextSteps ? { guardsNextSteps: step.guardsNextSteps } : {})
        }
      };
    }
    case "http_call": {
      const method = (step.method ?? "GET").toUpperCase();
      const path = renderTemplate(step.path ?? "", scope);
      const body = renderTemplate(step.bodyTemplate ?? "", scope);
      return {
        ok: true,
        action: { kind: "http_call", label: step.label, method, path, body, saveAs: step.saveAs }
      };
    }
    case "warm_call": {
      const rawPhone = scope.vars?.[step.phoneVar];
      const coerced =
        typeof rawPhone === "string" ? coerceDialableE164(rawPhone) : null;
      const rawName = step.nameVar ? scope.vars?.[step.nameVar] : "";
      const leadFirst = warmCallFirstName(typeof rawName === "string" ? rawName : "");
      const authored = step.offerTemplate?.trim()
        ? renderTemplate(step.offerTemplate, scope, { collapseEmpty: true }).trim()
        : "";
      return {
        ok: true,
        action: {
          kind: "warm_call",
          leadE164: coerced || "",
          leadFirst,
          offerBody: authored || warmCallOfferBody(leadFirst),
          responseMinutes: Math.min(
            1440,
            Math.max(1, Math.round(step.responseMinutes ?? WARM_CALL_DEFAULT_RESPONSE_MINUTES))
          ),
          saveAs: step.saveAs?.trim() || WARM_CALL_DEFAULT_SAVE_AS,
          marker: warmCallMarker(step.id)
        }
      };
    }
    case "route_to_team": {
      const offerTemplate = step.offerTemplate.trim();
      const ownerFallbackTemplate = step.ownerFallbackTemplate.trim();
      if (!offerTemplate) {
        return { ok: false, error: "route_to_team: offerTemplate is empty" };
      }
      if (!ownerFallbackTemplate) {
        return { ok: false, error: "route_to_team: ownerFallbackTemplate is empty" };
      }
      const responseMinutes = Math.max(1, Math.round(step.responseMinutes ?? 10));
      const claimed = step.claimedNotifyTemplate?.trim();
      // Claim-outcome email recipient: rendered NOW (it never references
      // {{agent.*}}/{{offer.*}}) and dropped when it doesn't resolve to a
      // deliverable address, a bad template degrades to SMS-only, never
      // fails the route step after a successful claim.
      const claimedEmail = step.claimedNotifyEmail
        ? renderTemplate(step.claimedNotifyEmail, scope).trim().toLowerCase()
        : "";
      const agentName = step.agentName?.trim();
      // Broadcast list: trimmed, empties dropped. The schema guarantees >= 2
      // names and exclusivity with agentName/agentRef at author time.
      const agentNames = (step.agentNames ?? [])
        .map((n) => n.trim())
        .filter((n) => n.length > 0);
      // Keep-for-owner rule: carried only as a complete pair (the schema
      // enforces both-or-neither; a half-configured rule is dropped, not
      // half-applied). Template stays unrendered like the other route copy.
      const ownerDirect = step.ownerDirectWhen && step.ownerDirectTemplate?.trim();
      const routeTeamTag = step.teamTagTemplate
        ? renderTemplate(step.teamTagTemplate, scope, { collapseEmpty: true }).trim()
        : "";
      return {
        ok: true,
        action: {
          kind: "route_to_team",
          offerTemplate,
          responseMinutes,
          ownerFallbackTemplate,
          claimedNotifyTemplate: claimed ? claimed : undefined,
          ...(isPlausibleEmail(claimedEmail) ? { claimedNotifyEmail: claimedEmail } : {}),
          ...(agentName ? { agentName } : {}),
          ...(step.agentNameVar ? { agentNameVar: step.agentNameVar } : {}),
          ...(step.agentRef ? { agentRef: step.agentRef } : {}),
          ...(agentNames.length >= 2 ? { agentNames } : {}),
          ...(step.broadcastAll === true ? { broadcastAll: true } : {}),
          // Rendered here, like the notify_lead_owner team alert: an all-empty
          // render means "no filter", not "a tag nobody has", so a template
          // pointing at an unset var offers the whole roster rather than
          // nobody. Rotation infers the type when this is omitted.
          ...(routeTeamTag ? { teamTag: routeTeamTag } : {}),
          ...(step.offerWindow ? { offerWindow: step.offerWindow } : {}),
          attachScreenshot: step.attachScreenshot === true,
          ...(step.attachScreenshots !== undefined
            ? { attachScreenshots: step.attachScreenshots }
            : {}),
          // Only an explicit opt-out is carried; undefined means ON.
          ...(step.firstToClaim === false ? { firstToClaim: false } : {}),
          ...(step.preferContactOwner === true ? { preferContactOwner: true } : {}),
          // Carried whole: the worker owns the round counter and the copy, so
          // there is nothing to normalize here beyond the schema's bounds.
          ...(step.unclaimedReminders ? { unclaimedReminders: step.unclaimedReminders } : {}),
          // Only an explicit opt-in is carried; absence IS the off state.
          ...(step.shareContactHistory === true ? { shareContactHistory: true } : {}),
          ...(ownerDirect
            ? {
                ownerDirectWhen: step.ownerDirectWhen,
                ownerDirectTemplate: step.ownerDirectTemplate!.trim(),
                ...(step.ownerDirectNudges === true ? { ownerDirectNudges: true } : {}),
                ...(step.ownerDirectAttachScreenshots !== undefined
                  ? { ownerDirectAttachScreenshots: step.ownerDirectAttachScreenshots }
                  : {})
              }
            : {})
        }
      };
    }
    case "browse_action": {
      const resolved = resolveBrowseStepUrl(step, scope);
      if (!resolved.ok) return resolved;
      const url = resolved.url;
      if (step.actions.length === 0) {
        return { ok: false, error: "browse_action: no actions configured" };
      }
      // A target may itself be a template (see renderBrowseActionItems):
      // `click_text "{{vars.lead_name}}"` is how a flow opens ONE lead's row
      // on a portal list whose rows carry no hrefs (HomeLight's referral
      // dashboard), where forEachLink cannot reach and a search-box fill
      // races the list re-render.
      // Clever's accept heading is still "You just accepted", but since
      // 2026-12-13 that card sits behind a Continue / "I agree, introduce me"
      // briefing. The stored actions may predate that page. Adding the clicks
      // here means a run reaches the contact card even when the saved
      // definition still only loops on Next. Labels that are not on the page
      // are zero-click successes, so a deal that skips the briefing is unchanged.
      const renderedActions = renderBrowseActionItems(
        withCleverAcceptBriefing(step, step.actions),
        scope,
        ""
      );
      if (!renderedActions.ok) return renderedActions;
      const actions = renderedActions.actions;
      // Pre-loop setup for a forEachLink sweep: same rendering as the main
      // actions, planned only when the step actually loops. A setup without
      // a loop is rejected at author time; dropping a stale value here keeps
      // it from ever reaching the render service.
      let forEachSetupActions: BrowseActionPlanned[] | undefined;
      if (step.forEachLink && step.forEachSetupActions && step.forEachSetupActions.length > 0) {
        const renderedSetup = renderBrowseActionItems(step.forEachSetupActions, scope, "setup");
        if (!renderedSetup.ok) return renderedSetup;
        forEachSetupActions = renderedSetup.actions;
      }
      // Resolve the forEachLink name filter: split the var's value on
      // commas/newlines/semicolons, trim, drop empties, dedupe. When the author
      // requested a filter (forEachLinkMatchVar set) we ALWAYS attach the list,
      // even when it resolves to EMPTY, so the render service updates NOTHING
      // rather than silently falling back to acting on every row. An empty list
      // is reported by the worker as "found no matching list items".
      let forEachMatch: string[] | undefined;
      if (step.forEachLink && step.forEachLinkMatchVar) {
        const raw = scope.vars?.[step.forEachLinkMatchVar];
        const seen = new Set<string>();
        const names: string[] = [];
        if (typeof raw === "string") {
          for (const part of raw.split(/[,\n;]+/)) {
            const name = part.trim();
            const key = name.toLowerCase();
            if (name && !seen.has(key)) {
              seen.add(key);
              names.push(name);
            }
          }
        }
        forEachMatch = names;
      }
      // Resolve the static marker filter: trim, drop empties, dedupe
      // case-insensitively. Only alongside forEachLink; a stale value on a
      // non-looping step is dropped here so it never reaches the render
      // service (authoring rejects it, this is the runtime belt).
      let forEachMatchText: string[] | undefined;
      if (step.forEachLink && step.forEachLinkMatchText) {
        const seen = new Set<string>();
        const markers: string[] = [];
        for (const raw of step.forEachLinkMatchText) {
          const marker = raw.trim();
          const key = marker.toLowerCase();
          if (marker && !seen.has(key)) {
            seen.add(key);
            markers.push(marker);
          }
        }
        forEachMatchText = markers;
      }
      // Pass the remember-key VAR NAME (not a resolved value): the worker reads
      // and normalizes it AFTER any same-pass extraction, so a phone this step
      // itself extracts can serve as the key.
      const skipMarker = withCleverTakenMarkers(normalizeMarkerValue(step.skipWhenText));
      const continueMarker = normalizeMarkerValue(step.continueWhenText);
      const expectTimeoutMs = cleverAcceptExpectTimeoutMs(step);
      return {
        ok: true,
        action: {
          kind: "browse_action",
          url,
          auth: step.auth,
          actions,
          ...(step.fields && step.fields.length > 0 ? { fields: step.fields } : {}),
          screenshot: step.screenshot === true || Boolean(step.screenshotName),
          ...(step.screenshotName ? { screenshotName: step.screenshotName } : {}),
          ...(step.continueOnFailure === true ? { continueOnFailure: true } : {}),
          ...(step.rememberUrlKeyedByVar ? { rememberKeyVar: step.rememberUrlKeyedByVar } : {}),
          ...(step.forEachLink ? { forEachLink: step.forEachLink } : {}),
          ...(forEachMatch !== undefined ? { forEachMatch } : {}),
          ...(forEachMatchText !== undefined ? { forEachMatchText } : {}),
          ...(forEachSetupActions ? { forEachSetupActions } : {}),
          ...(skipMarker !== undefined ? { skipWhenText: skipMarker } : {}),
          ...(continueMarker !== undefined ? { continueWhenText: continueMarker } : {}),
          ...(step.continueWhenMissingControl === true
            ? { continueWhenMissingControl: true }
            : {}),
          ...(step.missingControlSaveAs
            ? { missingControlSaveAs: step.missingControlSaveAs }
            : {}),
          ...(step.expectText && step.expectText.trim()
            ? { expectText: step.expectText.trim() }
            : {}),
          ...(expectTimeoutMs > 0 ? { expectTimeoutMs } : {}),
          ...(step.failWhenBlank && step.failWhenBlank.length > 0
            ? { failWhenBlank: step.failWhenBlank }
            : {})
        }
      };
    }
    case "recall_url": {
      // Gather candidate phone keys: the inbound group participants and/or vars
      // the author named, all normalized to E.164 and deduped (priority order).
      const keys: string[] = [];
      const seen = new Set<string>();
      const add = (raw: unknown) => {
        if (typeof raw !== "string") return;
        // Same country-aware normalization the WRITE side (the worker's
        // rememberKey) applies, so a URL stored under +52 is found under
        // +52: loose digits follow the tenant's phone country, +52/+1 get
        // their national-plan strictness, other E.164 passes through.
        const norm = coerceDialableE164(raw, { defaultCountry: scope.phoneCountry });
        if (norm && !seen.has(norm)) {
          seen.add(norm);
          keys.push(norm);
        }
      };
      if (step.keyFromTrigger === "participants") {
        const parts = scope.trigger?.participants;
        if (Array.isArray(parts)) for (const p of parts) add(p);
      }
      for (const v of step.keyVars ?? []) add(scope.vars?.[v]);
      return { ok: true, action: { kind: "recall_url", keys, saveAs: step.saveAs } };
    }
    case "sleep": {
      // Re-entry after the deferral: the worker stamped the marker before
      // parking, so the step completes as a no-op instead of re-sleeping.
      const marker = `__slept_${step.id}`;
      if (scope.vars?.[marker]) {
        return { ok: true, action: { kind: "set_vars", vars: {} } };
      }
      // Date-anchored modes resolve HERE (the planner has the scope): render
      // the template, parse, apply the offset. An unparseable render passes
      // `untilIso: null` so the worker fails OPEN (skip with a note), a
      // lead-data gap must not brick the run.
      let untilIso: string | null | undefined;
      const dateTemplate = step.untilDateTemplate ?? step.relativeToTemplate;
      if (dateTemplate !== undefined) {
        const rendered = renderTemplate(dateTemplate, scope).trim();
        const parsedMs = rendered ? Date.parse(rendered) : NaN;
        untilIso = Number.isFinite(parsedMs)
          ? new Date(parsedMs + (step.offsetMinutes ?? 0) * 60_000).toISOString()
          : null;
      }
      return {
        ok: true,
        action: {
          kind: "sleep",
          ...(step.minutes !== undefined
            ? { minutes: Math.min(Math.max(1, Math.round(step.minutes)), MAX_WAIT_MINUTES) }
            : {}),
          ...(step.untilTime ? { untilTime: step.untilTime } : {}),
          // A literal zone stays literal; blank or "recipient" resolves
          // against the run contact / step location / business. The typed
          // zone is locked (Nov 23 rule: sleep keeps the zone typed into
          // the step): the contact clock must not override a sleep the
          // author anchored to a zone, even though a literal is otherwise
          // the location-level default and loses to a known contact zone.
          // "recipient" is not a literal, so the lock is a no-op there.
          ...(step.timezone
            ? { timezone: resolveRecipientZone(scope, step.timezone, true) }
            : {}),
          ...(untilIso !== undefined ? { untilIso } : {}),
          marker
        }
      };
    }
    case "follow_up_cadence": {
      const raw = (key: string | undefined) => {
        if (!key) return "";
        const value = scope.vars?.[key];
        return typeof value === "string" ? value.trim() : "";
      };
      return {
        ok: true,
        action: {
          kind: "follow_up_cadence",
          stepId: step.id,
          source: step.source ?? "stored",
          phone: raw(step.phoneVar),
          email: raw(step.emailVar),
          name: raw(step.nameVar),
          ...(step.cadence !== undefined ? { cadence: step.cadence } : {})
        }
      };
    }
    case "wait_for_reply": {
      const saveAs = step.saveAs ?? "reply_text";
      // Resolution is tracked PER STEP (not per saveAs var): a later wait
      // reusing the same var must still park, so an earlier wait's reply can
      // never satisfy this one. The resume/timeout paths stamp this marker
      // alongside the saveAs var.
      const marker = `__waited_${step.id}`;
      if (scope.vars?.[marker] !== undefined) {
        return { ok: true, action: { kind: "set_vars", vars: {} } };
      }
      const raw = scope.vars?.[step.phoneVar];
      const phone = typeof raw === "string" ? raw.trim() : "";
      const e164 = phone ? coerceDialableE164(phone, { defaultCountry: scope.phoneCountry }) : null;
      if (!e164) {
        // A lead-data gap, not a flow bug: resolve straight to the no-reply
        // branch instead of parking a run that can never be resumed.
        // NO_REPLY_SENTINEL (not ""): when-conditions require non-empty values.
        return {
          ok: true,
          action: { kind: "set_vars", vars: { [saveAs]: NO_REPLY_SENTINEL, [marker]: "1" } }
        };
      }
      // Dynamic timeout wins when it renders to a positive number; an empty
      // or unparseable render (e.g. a math step's "not_a_number" sentinel)
      // falls back to the static timeoutMinutes / the 1440 default.
      let timeoutRaw = step.timeoutMinutes ?? 1440;
      if (step.timeoutMinutesTemplate) {
        const rendered = renderTemplate(step.timeoutMinutesTemplate, scope).trim();
        const parsed = rendered ? Number(rendered) : NaN;
        if (Number.isFinite(parsed) && parsed > 0) timeoutRaw = parsed;
      }
      const timeoutMinutes = Math.min(Math.max(1, Math.round(timeoutRaw)), MAX_WAIT_MINUTES);
      return {
        ok: true,
        action: { kind: "wait_for_reply", from: e164, saveAs, marker, timeoutMinutes }
      };
    }
    case "place_ai_call": {
      const saveAs = step.saveAs ?? "call_outcome";
      // Resolution is tracked PER STEP (like wait_for_reply): the resume
      // paths stamp this marker alongside the outcome var, so re-entry after
      // the call completes the step instead of dialing again.
      const marker = `__called_${step.id}`;
      if (scope.vars?.[marker] !== undefined) {
        return { ok: true, action: { kind: "set_vars", vars: {} } };
      }
      const persona = renderTemplate(step.personaTemplate, scope, { collapseEmpty: true }).trim();
      if (!persona) {
        return { ok: false, error: "place_ai_call: call script is empty after templating" };
      }
      const contextNote = step.contextTemplate
        ? renderTemplate(step.contextTemplate, scope, { collapseEmpty: true }).trim()
        : "";
      const preSmsBody = step.transfer?.preSmsTemplate
        ? renderTemplate(step.transfer.preSmsTemplate, scope, { collapseEmpty: true }).trim()
        : "";
      const reachPreSmsBody = step.reachTeammate?.preSmsTemplate
        ? renderTemplate(step.reachTeammate.preSmsTemplate, scope, { collapseEmpty: true }).trim()
        : "";
      // An all-empty render is deliberately dropped rather than sent as "":
      // no script means the AMD path keeps its pre-#1214 behavior (hang up on
      // the verdict), which is the safe direction. Speaking a half-rendered
      // sentence at a stranger's voicemail is not.
      const voicemailScript = step.voicemailTemplate
        ? leadFacingCopy(
            renderTemplate(step.voicemailTemplate, scope, { collapseEmpty: true }).trim(),
            scope
          )
        : "";
      // An all-empty render is dropped, same as the voicemail script: a note
      // that templated away to nothing must not change the owner's summary.
      const noAnswerSummaryNote = step.noAnswerSummaryNote
        ? clipNoAnswerSummaryNote(
            renderTemplate(step.noAnswerSummaryNote, scope, { collapseEmpty: true })
          )
        : "";
      const base = {
        kind: "place_ai_call" as const,
        persona,
        contextNote,
        ...(voicemailScript ? { voicemailScript } : {}),
        ...(noAnswerSummaryNote ? { noAnswerSummaryNote } : {}),
        ...(step.notifyE164 ? { notifyE164: step.notifyE164 } : {}),
        ...(step.notifyRef ? { notifyRef: step.notifyRef } : {}),
        ...(step.notifyOwner === true ? { notifyOwner: true } : {}),
        ...(step.transfer?.toE164 ? { transferToE164: step.transfer.toE164 } : {}),
        ...(step.transfer?.toRef ? { transferToRef: step.transfer.toRef } : {}),
        preSmsBody,
        ...(step.reachTeammate
          ? {
              reachRefs: step.reachTeammate.refs,
              ...(typeof step.reachTeammate.ringSeconds === "number"
                ? { reachRingSeconds: step.reachTeammate.ringSeconds }
                : {}),
              ...(typeof step.reachTeammate.rotateFirst === "number"
                ? { reachRotateFirst: step.reachTeammate.rotateFirst }
                : {}),
              ...(step.reachTeammate.reachAssignedAgentFirst === true
                ? { reachAssignedAgentFirst: true as const }
                : {}),
              reachPreSmsBody
            }
          : {}),
        ...(step.notifyFirstReachTarget === true ? { notifyFirstReachTarget: true as const } : {}),
        ...(step.copySummaryToAssignedAgent === true
          ? { copySummaryToAssignedAgent: true as const }
          : {}),
        ...(step.alsoNotifyRef ? { alsoNotifyRef: step.alsoNotifyRef } : {}),
        ...(step.captureFields && step.captureFields.length > 0
          ? { captureFields: step.captureFields }
          : {}),
        // The worker enforces this window against the recipient clock; the
        // planner resolves it here (same scope, same claim) so the resolved
        // zone is what the worker sees. Nov 23 rule: the contact's own zone
        // wins over a zone typed into the step.
        ...(step.callWindow
          ? {
              callWindow: {
                ...step.callWindow,
                timezone: resolveCallWindowZone(scope, step.callWindow.timezone)
              }
            }
          : {}),
        ...(typeof step.waitMinutes === "number" ? { waitMinutes: step.waitMinutes } : {}),
        saveAs,
        marker
      };
      const raw = scope.vars?.[step.toVar];
      const phone = typeof raw === "string" ? raw.trim() : "";
      const e164 = phone ? coerceDialableE164(phone, { defaultCountry: scope.phoneCountry }) : null;
      if (!e164) {
        // A lead-data gap, not a flow bug: skip with the not_placed sentinel
        // instead of failing a run that can still notify/branch usefully.
        return { ok: true, action: { ...base, to: "", skipReason: "no_callee_phone" } };
      }
      return { ok: true, action: { ...base, to: e164 } };
    }
    case "branch": {
      // Evaluate the arms top to bottom (first match wins, else on no match)
      // and record the choice as an engine var. The worker's flat loop then
      // skips every step on an untaken arm via isOnActivePath, the branch
      // step itself is just this one var write.
      const chosen = chooseBranchArm(step, scope);
      const label =
        chosen === "else"
          ? "none matched"
          : (step.branches.find((a) => a.id === chosen)?.label ?? chosen);
      return {
        ok: true,
        action: {
          kind: "set_vars",
          vars: { [branchChoiceVar(step.id)]: chosen, [`__branch_label_${step.id}`]: label }
        }
      };
    }
    case "upsert_customer": {
      const raw = scope.vars?.[step.phoneVar];
      const phone = typeof raw === "string" ? raw.trim() : "";
      // Accept an already-E.164 phone or a loose North-American number; the
      // customer record is keyed by E.164, so an unusable value is a recoverable
      // "missing input" (skip-able), not a thrown error.
      const e164 = phone ? coerceDialableE164(phone, { defaultCountry: scope.phoneCountry }) : null;
      const readVar = (name?: string): string => {
        if (!name) return "";
        const v = scope.vars?.[name];
        return typeof v === "string" ? v.trim() : "";
      };
      const leadEmail = readVar(step.emailVar);
      // No usable phone, but an address: file the contact keyed by that
      // address rather than skipping. This is the ReferralExchange /
      // Realtor.com shape (an emailed lead with no number), which used to
      // leave the lead with no contact row at all: invisible in Contacts,
      // untaggable, unownable, and unreachable by every tag-triggered cadence.
      const emailKey = e164 ? null : emailContactKey(leadEmail);
      const contactKey = e164 ?? emailKey;
      if (!contactKey) {
        // Skip (with a note), never fail, mirroring update_contact and the
        // send steps. A "none"/empty/scrubbed phone slips past a
        // `notEquals: "none"` when-guard as the empty string, and filing is
        // auxiliary bookkeeping: a phoneless lead must not kill a run whose
        // send steps would have skipped gracefully for the same value
        // (Bugbot on the Kav calendar-filing PR, Jul 24 2026).
        return {
          ok: true,
          action: {
            kind: "upsert_customer",
            e164: "",
            name: "",
            email: "",
            skipReason: "no_contact_phone"
          }
        };
      }
      // Language: only the two supported tokens survive, so an extraction that
      // answered "none" (or anything else) simply leaves the stored language
      // alone instead of writing junk onto the contact.
      const languageRaw = readVar(step.languageVar).toLowerCase();
      const language = languageRaw === "en" || languageRaw === "es" ? languageRaw : "";
      // Name: same doctrine as language above. An extractor told to default to
      // a greeting stand-in ("'there' if unknown", the shape several library
      // templates use) answers with one for every nameless lead, and filing it
      // makes the CRM claim the person is called "there". An empty name leaves
      // the stored name alone, which is the correct outcome for a lead who
      // never gave one.
      const nameRaw = readVar(step.nameVar);
      const name = isPlaceholderLeadName(nameRaw) ? "" : nameRaw;
      return {
        ok: true,
        action: {
          kind: "upsert_customer",
          e164: contactKey,
          name,
          email: leadEmail,
          // The var NAME the flow used for the address, carried so the
          // duplicate-lead guard can match a re-submitted EMAIL lead on the
          // same field the flow filled, instead of guessing a convention.
          ...(emailKey && step.emailVar ? { emailVar: step.emailVar } : {}),
          ...(language ? { language } : {})
        }
      };
    }
    case "add_table_row": {
      // Render every mapped value template; empty renders drop out (a column
      // whose template read empty was not answered, and the worker treats a
      // missing required column as a step failure). All renders empty is a
      // plan error, never a row of blanks.
      const rendered: Record<string, string> = {};
      for (const [key, template] of Object.entries(step.values)) {
        const value = renderTemplate(template, scope).trim();
        if (value) rendered[key] = value;
      }
      if (Object.keys(rendered).length === 0) {
        return {
          ok: false,
          error: "add_table_row: every value rendered empty"
        };
      }
      // Contact phone: resolve the named var to E.164 when the step names
      // one. A non-empty but undialable value is a plan error (the worker
      // would fail the step anyway); no var named means no contact link.
      let contactE164: string | undefined;
      if (step.contactPhoneVar) {
        const raw = scope.vars?.[step.contactPhoneVar];
        const phone = typeof raw === "string" ? raw.trim() : "";
        if (phone) {
          const e164 = coerceDialableE164(phone, { defaultCountry: scope.phoneCountry });
          if (!e164) {
            return {
              ok: false,
              error: `add_table_row: contactPhoneVar "${step.contactPhoneVar}" is not a usable phone number`
            };
          }
          contactE164 = e164;
        }
      }
      return {
        ok: true,
        action: {
          kind: "add_table_row",
          tableId: step.tableId,
          ...(step.tableName ? { tableName: step.tableName } : {}),
          values: rendered,
          ...(step.upsertKeyField ? { upsertKeyField: step.upsertKeyField } : {}),
          ...(contactE164 ? { contactE164 } : {}),
          ...(step.saveAs ? { saveAs: step.saveAs } : {})
        }
      };
    }
    case "classify": {
      // Text source: the named var, or the triggering message's window text.
      const raw = step.textVar ? scope.vars?.[step.textVar] : triggerString(scope, "windowText");
      const text = typeof raw === "string" ? raw.trim() : "";
      // The engine's no-reply/customer-called sentinels are already decisive
      // categories in their own right, don't ask a model to re-read them.
      const sentinel = text === "no_reply" || text === "customer_called" || text === "";
      return {
        ok: true,
        action: {
          kind: "classify",
          text,
          ...(step.question ? { question: step.question } : {}),
          categories: step.categories,
          saveAs: step.saveAs,
          ...(sentinel ? { resolved: text === "" ? "unclear" : text } : {})
        }
      };
    }
    case "generate_image": {
      const prompt = renderTemplate(step.promptTemplate, scope).trim();
      if (!prompt) {
        return { ok: false, error: "generate_image: prompt is empty after templating" };
      }
      // Editing mode: an empty render means the triggering message simply
      // carried no photo, generate from scratch. A non-empty render is
      // validated/fetched by the worker against its platform-source allowlist.
      const inputImage = step.inputImageTemplate
        ? renderTemplate(step.inputImageTemplate, scope).trim()
        : "";
      return {
        ok: true,
        action: {
          kind: "generate_image",
          prompt,
          ...(inputImage ? { inputImage } : {}),
          saveAs: step.saveAs
        }
      };
    }
    case "update_contact": {
      const raw = scope.vars?.[step.phoneVar];
      const phone = typeof raw === "string" ? raw.trim() : "";
      const e164 = phone ? coerceDialableE164(phone, { defaultCountry: scope.phoneCountry }) : null;
      // Same fallback as upsert_customer: an email-only lead has a contact row
      // now, so their tags are reachable. Without this the tag write skips and
      // every tag-triggered cadence stays closed to them.
      const emailRaw = step.emailVar ? scope.vars?.[step.emailVar] : undefined;
      const contactKey =
        e164 ?? emailContactKey(typeof emailRaw === "string" ? emailRaw : "");
      const addTags = step.addTags ?? [];
      const removeTags = step.removeTags ?? [];
      const note = step.noteTemplate ? renderTemplate(step.noteTemplate, scope).trim() : "";
      if (!contactKey) {
        // Skip (with a note), never fail: the tag write is auxiliary
        // bookkeeping and a missing lead phone must not kill the run.
        return {
          ok: true,
          action: {
            kind: "update_contact",
            e164: "",
            addTags,
            removeTags,
            skipReason: "no_contact_phone"
          }
        };
      }
      return {
        ok: true,
        action: {
          kind: "update_contact",
          e164: contactKey,
          addTags,
          removeTags,
          ...(note ? { note } : {})
        }
      };
    }
    case "math": {
      // Pure compute: render the operands, do the arithmetic, save the
      // result, the worker just applies set_vars.
      const left = renderTemplate(step.left, scope).trim();
      const right = renderTemplate(step.right ?? "", scope).trim();
      return {
        ok: true,
        action: {
          kind: "set_vars",
          vars: { [step.saveAs]: computeMath(step.operation, left, right) }
        }
      };
    }
    case "check_calendar": {
      const daysRaw = step.days ?? 14;
      const days = Math.min(60, Math.max(1, Math.round(daysRaw)));
      return {
        ok: true,
        action: {
          kind: "check_calendar",
          email: renderTemplate(step.emailTemplate ?? "", scope, { collapseEmpty: true }).trim(),
          phone: renderTemplate(step.phoneTemplate ?? "", scope, { collapseEmpty: true }).trim(),
          name: renderTemplate(step.nameTemplate ?? "", scope, { collapseEmpty: true }).trim(),
          days,
          saveAs: step.saveAs
        }
      };
    }
    case "goal": {
      // Checkpoint marker. A goal-event jump stamps `__goal_<id>` (the event
      // kind) before re-queuing. Inline arrival has no such stamp. The worker
      // does not count passed_inline as the goal being reached.
      const via = scope.vars?.[goalReachedVar(step.id)];
      return {
        ok: true,
        action: {
          kind: "goal",
          label: step.label,
          reachedVia: typeof via === "string" && via ? via : "passed_inline"
        }
      };
    }
    case "arm_voice_transfer": {
      // The authoring validator enforces exactly one of toE164/toRef; clamp the
      // window to the schema's bounds so a hand-written row can't park a
      // permanent hijack.
      const windowMinutes = Math.min(120, Math.max(1, Math.round(step.windowMinutes ?? 20)));
      const whisper = step.whisper?.trim();
      return {
        ok: true,
        action: {
          kind: "arm_voice_transfer",
          ...(step.toE164 ? { toE164: step.toE164 } : {}),
          ...(step.toRef ? { toRef: step.toRef } : {}),
          windowMinutes,
          ...(whisper ? { whisper } : {})
        }
      };
    }
    case "voice_brief": {
      const note = renderTemplate(step.noteTemplate, scope).trim();
      // "Nothing to say" is NOT an empty render: a note like "Client notes:
      // {{vars.lead_notes}}" still renders its literal scaffolding when the
      // extraction came up dry. Compare against the same template rendered with
      // NO vars in scope: an identical result means not one var contributed, so
      // there is nothing worth interrupting a live call for.
      const scaffolding = renderTemplate(step.noteTemplate, {
        ...scope,
        vars: {}
      }).trim();
      const substantive = note.length > 0 && note !== scaffolding;
      return {
        ok: true,
        action: {
          kind: "voice_brief",
          fromE164: step.fromE164,
          note,
          withinMinutes: Math.min(120, Math.max(1, Math.round(step.withinMinutes ?? 30))),
          ...(substantive ? {} : { skipReason: "nothing_to_brief" })
        }
      };
    }
    case "wait_for_call": {
      // Unlike place_ai_call, re-entry does NOT short-circuit on the marker:
      // the return trip is exactly when the captured fields become available, so
      // the executor runs again to hydrate them and only then continues.
      const marker = `__waited_call_${step.id}`;
      return {
        ok: true,
        action: {
          kind: "wait_for_call",
          fromE164: step.fromE164,
          withinMinutes: Math.min(120, Math.max(1, Math.round(step.withinMinutes ?? 30))),
          timeoutMinutes: Math.min(1440, Math.max(1, Math.round(step.timeoutMinutes ?? 60))),
          // Default 0 keeps the historical "attach or give up instantly"
          // behavior for every flow that does not opt in.
          awaitStartMinutes: Math.min(60, Math.max(0, Math.round(step.awaitStartMinutes ?? 0))),
          saveAs: step.saveAs ?? "call_outcome",
          marker,
          capturePrefix: step.capturePrefix ?? "call_",
          backfill: (step.backfill ?? []).filter((b) => b?.from && b?.to),
          resumed: scope.vars?.[marker] !== undefined
        }
      };
    }
    // Voice steps execute on the real-time Telnyx call path (telnyx-voice-inbound),
    // never on the async worker, they are only valid under a voice trigger, which
    // the batch enqueue paths skip and the worker rejects via isExecutableDefinition.
    // If one somehow reaches here, fail the step rather than silently no-op.
    case "ring_handoff":
    case "voice_ai_intake":
    case "voice_transfer":
    case "outbound_call":
      return {
        ok: false,
        error: `${step.type}: voice steps run on the call path, not the flow worker`
      };
  }
}
