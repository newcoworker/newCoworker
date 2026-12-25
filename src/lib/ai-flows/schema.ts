/**
 * AiFlows authoring schema + semantic validation (Next.js / Node side).
 *
 * This is the WRITE-time validator for an AiFlow `definition`: the dashboard
 * builder and the `/api/aiflows` CRUD routes parse owner input through here
 * before it lands in `ai_flows.definition`. It mirrors the runtime engine types
 * in `supabase/functions/_shared/ai_flows/types.ts` (kept in sync deliberately,
 * the same dual-runtime pattern as the chat spend cap) but adds the rich,
 * surfaceable error messages a no-code builder needs.
 *
 * Two layers:
 *   1. `aiFlowDefinitionSchema` (zod); shape + bounds.
 *   2. `validateDefinitionSemantics`; cross-step invariants zod can't express:
 *      unique step ids, and a variable-flow check so a template never references
 *      a `{{vars.x}}` / `{{trigger.x}}` that isn't in scope at that point.
 */
import { z } from "zod";
import { formatDurationMinutes } from "./duration";
// The AI-first accept budget is a RUNTIME rule (one Telnyx webhook holds the
// whole sequence), so the constant and its arithmetic live with the other pure
// handoff helpers the edge function uses and are imported here rather than
// duplicated.
import {
  AI_FIRST_MAX_DELAY_SECONDS,
  aiFirstDelaySeconds
} from "../../../supabase/functions/_shared/voice_handoff";
// Same reasoning: the outcome/reason/label vocabulary is written by the worker
// and the call-end webhook, so it lives with them and is imported here rather
// than duplicated into the authoring layer.
import { callOutcomeCompanionVars } from "../../../supabase/functions/_shared/ai_flows/call_outcome_meta";
import { warmCallProducedVars } from "../../../supabase/functions/_shared/ai_flows/warm_call";
// Same arrangement for the vars a forEachLink sweep publishes when it ends
// (`<id>_updated` / `<id>_left`): the worker writes them, so the worker's
// module names them and the authoring layer imports the names.
import { forEachOutcomeVars } from "../../../supabase/functions/_shared/ai_flows/browse";
import { cadenceProblems } from "../../../supabase/functions/_shared/follow_up_cadence";

export const TRIGGER_CONDITION_TYPES = [
  "contains",
  "regex",
  "has_url",
  "from_matches"
] as const;

export const FLOW_STEP_TYPES = [
  "extract_url",
  "browse_extract",
  "extract_text",
  "email_extract",
  // Read typed fields out of a DOCUMENT (the triggering email's PDF/text
  // attachment) via Gemini's native PDF understanding, optionally filing it
  // into Business Documents, the back-office primitive (renewal review,
  // doc intake) built on the existing documents store.
  "doc_extract",
  "send_sms",
  "send_whatsapp",
  // Answer the Instagram comment that triggered the flow: publicly on the
  // comment thread, or privately in the commenter's Instagram inbox
  // (Meta's "private reply", one per comment, within 7 days).
  "reply_to_comment",
  "send_email",
  // Organize a triggering email: label / move / archive / mark read in the
  // connected Gmail/Outlook mailbox or the AI coworker's in-app email_log.
  "email_organize",
  "approval_gate",
  "notify_owner",
  // Notify whoever the lead BELONGS to: the contact's owning employee
  // (contacts.owner_employee_id, set when a teammate claims) when there is
  // one, else the business owner. Resolution keys on a phone var first,
  // then a name var (unique display-name match), and always falls back to
  // the owner, a forwarded message is never dropped.
  "notify_lead_owner",
  "http_call",
  "sleep",
  "wait_for_reply",
  // Batch-flow outbound AI call: dial a var-held number, run a scripted AI
  // persona, optionally live-transfer, and park until the call's outcome
  // lands. Runs on the async worker (NOT a voice-channel step), the call
  // itself is placed through the same origination edge function as
  // outbound_call, with identical budget metering.
  "place_ai_call",
  // Arm a short-lived "expect a live-transfer call" window: while armed, an
  // inbound call that matches NO per-caller voice routing bridges straight to
  // the configured number instead of the AI (telnyx-voice-inbound consumes the
  // window). Built for referral services (e.g. Clever) whose concierges call
  // from a rotating number pool right after an SMS cue is confirmed.
  "arm_voice_transfer",
  // Brief the AI that is ON a call right now: replace what it already knows so
  // details the flow just extracted reach a conversation in progress. Pairs
  // with voice_ai_intake.answerFirst, where the AI answers within seconds of a
  // partner's alert and the portal read only finishes a minute later.
  "voice_brief",
  // Park until the AI's live call ends, then continue with whatever the AI got
  // out of the person. The other half of voice_brief: that one pushes INTO the
  // call, this one waits for it and pulls the captured details back out.
  "wait_for_call",
  "branch",
  "goal",
  "math",
  // Search the calendars this business reads and save "yes" when the
  // person already has an upcoming event. A "yes" skips later outreach.
  "check_calendar",
  "route_to_team",
  // Offer the owner a live bridge to a new lead: text "Reply 1 and I'll call
  // you, then connect {first}", and on "1" call the owner from the business
  // number, then the lead, and bridge the two. A timeout continues the flow.
  "warm_call",
  // One step that re-parks itself through a saved schedule (texts and emails
  // until the person replies, opts out, or the schedule ends).
  "follow_up_cadence",
  "browse_action",
  "recall_url",
  "upsert_customer",
  // Add a row to one of the business's custom tables, from a flow run.
  "add_table_row",
  "update_contact",
  "classify",
  "generate_image",
  "share_document",
  "run_agent",
  // Voice-channel steps (real-time call routing, executed by the Telnyx voice
  // webhook state machine; NOT the async ai-flow-worker). Only valid under a
  // `voice` trigger; see VOICE_STEP_TYPES and validateVoiceFlow.
  "ring_handoff",
  "voice_ai_intake",
  "voice_transfer",
  // Outbound origination: place a call and let the AI talk to the callee on
  // answer. Runs on the real-time call path (the origination edge function),
  // never the batch worker; only valid under an outbound voice trigger.
  "outbound_call"
] as const;

/**
 * The subset of step types that run on the real-time voice path (Telnyx call
 * control) instead of the async batch worker. A `voice` trigger uses ONLY these;
 * every other trigger uses ONLY the non-voice steps. Enforced in
 * validateDefinitionSemantics so the two execution models never mix in one flow.
 */
export const VOICE_STEP_TYPES = [
  "ring_handoff",
  "voice_ai_intake",
  "voice_transfer",
  "outbound_call"
] as const;

/** Keys available as `{{agent.x}}` inside a route_to_team step's templates. */
export const AGENT_SCOPE_KEYS = ["name", "phone"] as const;

/** Keys available as `{{offer.x}}` inside a route_to_team step's templates. */
export const OFFER_SCOPE_KEYS = ["deadline"] as const;

/**
 * Vars the ENGINE itself maintains (not produced by any step). Always in scope:
 *   - `actions_taken`: the worker appends a human description of each outbound
 *     contact (SMS / email / routing), so a later step; e.g. a browse_action
 *     timeline note; can template "what did this flow actually do".
 *   - `claimed_agent`: set by `route_to_team` to the claiming teammate's name
 *     (or "none" on owner-fallback / no claim), so LATER steps can gate on
 *     `when: { var: "claimed_agent", notEquals: "none" }` to run only after a
 *     teammate accepted the lead. "none" BEFORE any route_to_team runs too:
 *     the worker seeds the sentinel at run start (ai-flow-worker seeds it
 *     when undefined) precisely so that gate stays closed, since an absent
 *     var would trim to "" and spuriously satisfy `notEquals: "none"`. So
 *     "none" means "nobody has claimed", never "routing already happened":
 *     a flow cannot tell the two apart from this var, and no consumer needs
 *     to, they all treat empty and "none" the same.
 *   - `claimed_agent_phone`: the claiming teammate's E.164 phone (or "none",
 *     same lifecycle as `claimed_agent`), so a LATER `wait_for_reply` can
 *     park on the CLAIMER's next text (e.g. "that lead's number is
 *     disconnected"), not just on the lead's.
 *   - `claimed_agent_eta_minutes`: the ETA a claimer stated ("1, 20 min" →
 *     "20"), parsed to whole minutes; "0" when they claimed with a bare "1"
 *     or the ETA wasn't a parseable duration. Feed it through a `math` step
 *     to size a follow-up wait (e.g. ETA + 60).
 *   - `group_lead_phone`: on a group-text trigger, the lead's E.164 number,
 *     the one thread participant who is neither the alert's sender nor any of
 *     the business's own numbers (e.g. the seller in a referral service's
 *     intro thread, whose number appears nowhere in the message text). Only
 *     seeded when a `from_matches` trigger condition PINS the sender to a
 *     declared identity, without the pin the sender could be the lead
 *     themselves and the roster remainder would be the service. Empty for
 *     non-group triggers, unpinned senders, or when the roster leaves 0 or
 *     2+ candidates (never guess who the lead is).
 */
export const ENGINE_PROVIDED_VARS = [
  "actions_taken",
  /**
   * The owner's own words when they answered an approval gate with free
   * text instead of a digit ("shorter, drop the second paragraph").
   * Empty on a plain approve. A modify-capable gate rewinds to an
   * earlier step, and that step reads this to redo its work.
   */
  "approval_note",
  "claimed_agent",
  "claimed_agent_phone",
  "claimed_agent_eta_minutes",
  "group_lead_phone",
  /**
   * The contact's known language ("en" / "es", empty when unknown), so a flow
   * can send the right copy WITHOUT the owner having to say which language the
   * lead speaks. Seeded at run start from the triggering sender when there is
   * one, and refreshed by every `upsert_customer` step for the contact it just
   * keyed (which is when an intake flow first learns the lead's number).
   */
  "contact_language",
  /**
   * Per-guest calendar runs (`perGuest: true`). One run per guest, so these
   * hold that guest. On every other run, including a calendar event that is
   * not fanned out, `guest_phone` is the sentinel "none" and the email/name
   * are empty. A step texts when `guest_phone` is not "none" and emails
   * `guest_email` when it is.
   */
  "guest_email",
  "guest_name",
  "guest_phone",
  /**
   * First name taken from a calendar event title ("Connect - Jane Smith"
   * yields Jane), falling back to the guest's display name. "" when neither
   * names a person, so a greeting collapses cleanly.
   */
  "client_first_name",
  // HomeLight Referral (Amy, 2026-12-08): the worker seeds the lead's whole
  // name (from the contact email subject, else the portal's "First L." label)
  // so the still-unclaimed owner notice can print first and last name. Set by
  // the engine, not by any step, so a template may reference it.
  "lead_full_name"
] as const;

/** The UI action kinds a browse_action step may perform. */
export const BROWSE_ACTION_KINDS = [
  "click_text",
  "click_selector",
  "fill_selector",
  "fill_placeholder",
  // Repeatedly click an element matching `target`'s visible text until it is
  // no longer present (bounded). Zero matches is success, not a failure; for
  // multi-step wizards whose "Next" button count varies between leads.
  "click_text_while_present",
  // Click by ARIA role (`target`) + accessible name (`valueTemplate`), for
  // widgets that aren't plain text buttons (e.g. a calendar day cell).
  "click_role",
  // Choose an option in a native <select>: `target` is the select's CSS
  // selector, `valueTemplate` is the option value/label.
  "select_option"
] as const;

/** browse_action kinds whose `valueTemplate` is required (name / option value). */
export const BROWSE_ACTION_KINDS_REQUIRING_VALUE = ["click_role", "select_option"] as const;

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** Variable identifiers (saveAs, field names, urlVar): snake/camel, bounded. */
export const VAR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

/**
 * Trigger-scope keys templates may reference. url/windowText/from are set on
 * every channel (see evaluateSmsTrigger); to/participants are SMS-only and
 * event_id/event_title/starts_at/ends_at/calendar are calendar-only, the
 * engine renders absent keys as "", so cross-channel references degrade
 * instead of failing.
 */
export const TRIGGER_SCOPE_KEYS = [
  "url",
  "windowText",
  // Meta lead flows: the Page the lead came from. leadgen-inbox sets both
  // (flowData), and the Meta webhook sets page_id / instagram_account_id
  // plus page_name, so {{trigger.page_name}} reads plainly in a template.
  "page_id",
  "page_name",
  "instagram_account_id",
  // The newest email message only (subject plus body), without the
  // prior-thread context block or the reply markers: the text trigger
  // conditions test against, and the text a step should template when it
  // must not see thread history.
  "newestText",
  "from",
  "to",
  // Email channels (email / tenant_email). These were emitted by the trigger
  // scopes from the start but never listed here, so a flow that templated the
  // subject it already had was rejected at authoring for referencing an
  // "unknown trigger field", which is why the HQ inbox-triage flow paid a
  // model call to re-extract a subject sitting in scope verbatim, and got an
  // empty string back. `subject` is the verbatim subject line; `message_id`
  // the provider message id (also email_organize's messageIdTemplate default);
  // `thread_id` the conversation id every reply shares (connected mailboxes
  // only, absent elsewhere); `email_log_id` the email_log row on the
  // tenant-mailbox path; `received_at` an ISO timestamp; `connection_id` the
  // watched mailbox's connection row.
  "subject",
  "message_id",
  "thread_id",
  // The RFC Message-Id, what In-Reply-To and References carry. Listed here
  // for the same reason as the keys above it: emitting a field at run time
  // without allowlisting it means any flow that templates it is rejected at
  // authoring for referencing an "unknown trigger field".
  "message_ref",
  // Who else was on the message, so a step can tell whether the person it is
  // about to address will actually receive it.
  "cc",
  // "yes"/"no": have we already sent on this conversation.
  "thread_has_our_reply",
  // Compact prior-thread context (relationship line plus recent messages on
  // the same thread), emitted by emailTriggerScope when the poller found any.
  "thread_context",
  // A calendar invite's start, rendered in the business timezone
  // ("Invite: Tue Nov 24, 9:00 AM MST"), emitted by emailTriggerScope when
  // the mail is an invite and the business zone is known. Omitted otherwise,
  // so a flow templating it renders nothing for ordinary mail. Nov 20 2026:
  // the triage text copied the invite's GMT+8 wall time.
  "invite_start_local",
  // The prospect an introducer put on To/Cc, split so a send step can use
  // them: `to` takes one address, `cc` takes the rest.
  "others_to",
  "others_cc",
  "email_log_id",
  "received_at",
  "connection_id",
  "participants",
  "event_id",
  "event_title",
  "starts_at",
  "ends_at",
  // Calendar reminder clocks, filled at send time (not stored on the run).
  // call_when is the full phrase ("in about 80 minutes, at 10:30 AM").
  // starts_at_local is the clock alone. event_timezone is the zone the
  // calendar event carried, when it sent one.
  "call_when",
  "starts_at_local",
  "event_timezone",
  "calendar",
  // Per-guest calendar runs only (`perGuest: true`). One run per guest.
  // Absent on a one-run-per-event calendar trigger; the matching vars are
  // seeded empty / "none" so a phone-vs-email branch stays closed.
  "guest_email",
  "guest_name",
  "guest_phone",
  // First name parsed from the event title, else the guest display name.
  // "" when the title is only "Connect" and the attendee has no real name.
  "client_first_name",
  // First image attached to the triggering message: an inbound MMS photo
  // (Telnyx media URL) or an inbound tenant-mailbox email attachment
  // (`email-attachments:<path>` ref). "" on every other channel, used by
  // generate_image's inputImageTemplate to edit the sender's photo.
  "image",
  // First DOCUMENT attachment (PDF / txt / markdown / csv) on an inbound
  // tenant-mailbox email, as an `email-attachments:<path>` ref ("" on every
  // other channel), the default source of a doc_extract step. document_name
  // is its display filename for templates/notifications.
  "document",
  "document_name",
  // Email channels: the comma-separated attachment filenames and their
  // count, what document-receipt confirmations name back to the sender.
  // "" / 0 on the email scopes when there are none, absent elsewhere.
  "attachments",
  "attachment_count",
  // Contact-event channels (contact_created / tag_changed / owner_assigned;
  // see contactEventTriggerScope): the contact's identity, the changed tag,
  // the owner's name, and a free-text `note` the event source may attach
  // (the needs-human escalation passes the customer's last message). "" on
  // every other channel.
  "contact_name",
  "contact_email",
  "tag",
  "change",
  "owner_name",
  "note"
] as const;

/**
 * Top-level keys of the `{{now.*}}` scope the worker injects each run (relative
 * dates in the business timezone; see engine.buildNowScope). Nested parts like
 * `now.tomorrow.weekday` are not enumerated; the validator only checks the
 * first scope segment.
 */
export const NOW_SCOPE_KEYS = ["today", "tomorrow", "in7Days", "afternoonTime"] as const;

const varName = z
  .string()
  .regex(VAR_NAME_PATTERN, "must start with a letter and use letters/digits/underscore");

/**
 * One page phrase for a browse step's already-done markers (skipWhenText /
 * continueWhenText). A single string keeps today's meaning (one phrase, 1 to
 * 200 chars). An array holds 1 to 5 phrases, each 1 to 200 chars; an empty
 * array and any empty or whitespace-only phrase are rejected, so a blank
 * phrase can never match every page. The classifier trims phrases before
 * matching, so a padded phrase still fires.
 */
const markerPhraseSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((s) => s.trim().length > 0, { message: "marker phrase must not be blank" });
const markerTextSchema = z.union([
  z.string().min(1).max(200),
  z.array(markerPhraseSchema).min(1).max(5)
]);

/**
 * A dynamic contact reference: a saved person whose phone is resolved LIVE at
 * run time (see ContactRef in _shared/ai_flows/types). `id` is a uuid row key in
 * ai_flow_team_members (employee) or contacts (contact). `label` is an
 * editor-only display hint captured when the ref was picked. Used as an
 * alternative to a hardcoded number on every recipient/dial field; the
 * "exactly one source" rules live in validateDefinitionSemantics (a
 * discriminatedUnion member can't hold a refine).
 */
const contactRefSchema = z.object({
  source: z.enum(["employee", "contact"]),
  id: z.string().uuid(),
  label: z.string().min(1).max(120).optional()
});

const conditionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("contains"),
    value: z.string().min(1).max(500),
    caseInsensitive: z.boolean().optional()
  }),
  z.object({
    type: z.literal("regex"),
    value: z.string().min(1).max(500),
    caseInsensitive: z.boolean().optional()
  }),
  z.object({ type: z.literal("has_url") }),
  z.object({
    type: z.literal("from_matches"),
    // Exactly one of value / ref (enforced in validateDefinitionSemantics).
    // With `ref`, the sender matches when it contains any of the referenced
    // person's live identity values (phone + merge aliases + email).
    value: z.string().min(1).max(100).optional(),
    ref: contactRefSchema.optional(),
    caseInsensitive: z.boolean().optional()
  }),
  z.object({
    type: z.literal("field_equals"),
    // Picker-only: the flow editor Page picker writes this, the generic
    // condition dropdown (TRIGGER_CONDITION_TYPES) never offers it. Only
    // the two id fields a Meta webhook event carries as a flattened
    // `field: value` line, so a flow can be pinned to one connected Page
    // without typing a raw id. Evaluated as an exact line match (see
    // evaluateTriggerConditions and the Deno twin in engine.ts).
    field: z.enum(["page_id", "instagram_account_id"]),
    value: z.string().min(1).max(200)
  })
]);

/** 24h wall-clock "HH:MM" (quiet-hour boundaries, schedule times). */
const hhmm = z
  .string()
  .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'must be a 24h time like "21:00"');

/** IANA zone name; validity is enforced at runtime (helpers fail open). */
const timezone = z.string().min(1).max(60);

/** E.164 phone (voice routing): leading "+", country digit, 6-15 more digits. */
const e164 = z
  .string()
  .regex(/^\+[1-9]\d{6,15}$/, 'must be an E.164 number like "+14155551234"');

const smsTriggerSchema = z.object({
  channel: z.literal("sms"),
  correlationWindowMinutes: z.number().int().min(0).max(1440).optional(),
  conditions: z.array(conditionSchema).max(20)
});

/** Manual-only: never starts automatically, only via the "Run now" button. */
const manualTriggerSchema = z.object({ channel: z.literal("manual") });

/**
 * Clock trigger. Exactly one mode: daily (`time` + `timezone`, optional
 * `daysOfWeek` 0=Sun..6=Sat) or interval (`everyMinutes` >= 15). The worker's
 * cron sweep enqueues each occurrence exactly once (dedupe_key).
 */
const scheduleTriggerSchema = z
  .object({
    channel: z.literal("schedule"),
    timezone: timezone.optional(),
    time: hhmm.optional(),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
    everyMinutes: z.number().int().min(15).max(10080).optional()
  })
  .superRefine((t, ctx) => {
    const interval = t.everyMinutes !== undefined;
    const dailyFields = t.time !== undefined || t.timezone !== undefined || t.daysOfWeek !== undefined;
    if (interval && dailyFields) {
      ctx.addIssue({
        code: "custom",
        message: "use either a daily time or everyMinutes, not both"
      });
    } else if (!interval && (t.time === undefined || t.timezone === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "daily mode needs both time and timezone (or set everyMinutes)"
      });
    }
  });

/**
 * Inbound-email trigger: poll the owner's connected mailbox (the same
 * connections the send_email "From" dropdown offers) and match conditions
 * over subject + body (`from_matches` tests the sender address).
 */
const emailTriggerSchema = z.object({
  channel: z.literal("email"),
  connectionId: z.string().uuid(),
  conditions: z.array(conditionSchema).max(20)
});

/**
 * Inbound trigger on the AI coworker's OWN dedicated mailbox
 * (`<tenant>@<platform domain>`). Unlike the `email` channel this is push-based
 * (Cloudflare Email Routing -> /api/email/inbound) and needs NO `connectionId`:
 * the mailbox is implicit per business. Same condition semantics over subject +
 * body, `from_matches` tests the sender.
 */
const tenantEmailTriggerSchema = z.object({
  channel: z.literal("tenant_email"),
  conditions: z.array(conditionSchema).max(20)
});

/**
 * Inbound-webhook trigger: an authenticated POST to the public API
 * (`/api/public/v1/flow-events`, bearer = the tenant's `nck_` API key) fires
 * every enabled webhook flow whose conditions match. Push-based like
 * `tenant_email`; the endpoint flattens the JSON event payload into
 * windowText so conditions / extract_text / templates work unchanged. This is
 * the substrate for external lead sources (e.g. Meta Lead Ads via a
 * Zapier/Make bridge). `from_matches` tests the caller-supplied `source`
 * label (e.g. "facebook_lead_ads").
 */
const webhookTriggerSchema = z.object({
  channel: z.literal("webhook"),
  conditions: z.array(conditionSchema).max(20)
});

/**
 * Calendar-event trigger: the app polls a connected calendar and fires when
 * an event is created (`on: "event_created"`) or is about to start (`on:
 * "event_start"`, `leadMinutes` before the start). `calendar` picks which
 * calendar(s) to watch: the account's primary, the shared team calendar,
 * or both (default). `connectionId` (optional workspace connection
 * row id) pins the account; omitted keeps the automatic resolver, one
 * preferred account per business. `perGuest` runs the flow once per guest
 * (not the organizer, not the business's own accounts) with guest_email /
 * guest_name / guest_phone. Conditions run over the event text (title +
 * description + location + attendees); `from_matches` tests the organizer
 * email.
 */
const calendarTriggerSchema = z
  .object({
    channel: z.literal("calendar"),
    calendar: z.enum(["primary", "shared", "both"]).optional(),
    /**
     * Workspace connection ROW id (`workspace_oauth_connections.id`) of the
     * Google/Microsoft account to watch. Omitted: the automatic account.
     */
    connectionId: z.string().uuid().optional(),
    /**
     * One run per qualifying guest. Omitted / false: one run per event.
     */
    perGuest: z.boolean().optional(),
    on: z.enum(["event_created", "event_start", "event_end", "event_canceled"]),
    // min 1: the due window is [start - leadMinutes, start), so a zero lead
    // would be an empty window that can never fire.
    leadMinutes: z.number().int().min(1).max(1440).optional(),
    // event_end only: run this long AFTER the event's actual end time (0 /
    // omitted = right when it ends). Anchored to the event's real end, so a
    // 30-minute and a 2-hour appointment both follow up correctly, no
    // guessed sleep needed.
    followMinutes: z.number().int().min(0).max(1440).optional(),
    conditions: z.array(conditionSchema).max(20)
  })
  .superRefine((t, ctx) => {
    if (t.on === "event_start" && t.leadMinutes === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "event_start mode needs leadMinutes (how long before the event to run)"
      });
    } else if (t.on !== "event_start" && t.leadMinutes !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "leadMinutes only applies to event_start mode"
      });
    }
    if (t.on !== "event_end" && t.followMinutes !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "followMinutes only applies to event_end mode"
      });
    }
  });

/**
 * Inbound-voice trigger: a call FROM `fromE164` to one of the business's voice
 * numbers fires this flow. Unlike every other channel this does NOT enqueue an
 * ai_flow_run; the Telnyx voice webhook (telnyx-voice-inbound) resolves the
 * matching enabled voice flow in real time and drives the call-control state
 * machine directly from its compiled steps. The flow row exists purely so the
 * routing is authored/visible/CRUD-able in the AiFlows UI like any other flow.
 */
const voiceTriggerSchema = z
  .object({
    channel: z.literal("voice"),
    // Inbound flows: a call FROM `fromE164` fires the flow (resolved by
    // telnyx-voice-inbound). Inbound needs exactly one of fromE164 / fromRef,
    // outbound neither; enforced by direction in validateVoiceFlow.
    fromE164: e164.optional(),
    // Dynamic caller match: the flow fires when the caller is one of the
    // referenced saved person's LIVE numbers (employee phone, or contact
    // number + merge aliases), resolved by the voice webhook at call time.
    fromRef: contactRefSchema.optional(),
    // "outbound" marks an owner-placed call flow whose single `outbound_call` step
    // is run on demand by the origination edge function (not by an inbound caller
    // and not by the batch worker). Omitted ⇒ inbound, preserving existing rows.
    direction: z.literal("outbound").optional(),
    // Optional auto-dial schedule (OUTBOUND only). Same daily/interval shape as
    // the `schedule` channel: the ai-flow-worker sweep places the call on each
    // due occurrence (exactly-once via the voice_outbound_dial_log ledger).
    // Omitted ⇒ manual-only ("Place call" button).
    timezone: timezone.optional(),
    time: hhmm.optional(),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
    everyMinutes: z.number().int().min(15).max(10080).optional()
  })
  .superRefine((t, ctx) => {
    const interval = t.everyMinutes !== undefined;
    const dailyFields =
      t.time !== undefined || t.timezone !== undefined || t.daysOfWeek !== undefined;
    const hasSchedule = interval || dailyFields;
    if (!hasSchedule) return;
    if (t.direction !== "outbound") {
      ctx.addIssue({ code: "custom", message: "Only outbound voice flows can be scheduled." });
      return;
    }
    // Same exclusivity as scheduleTriggerSchema: exactly one mode.
    if (interval && dailyFields) {
      ctx.addIssue({ code: "custom", message: "use either a daily time or everyMinutes, not both" });
    } else if (!interval && (t.time === undefined || t.timezone === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "daily mode needs both time and timezone (or set everyMinutes)"
      });
    }
  });

/**
 * Contact-event trigger: a NEW contact landed on the Contacts page (created
 * from the dashboard, a CSV/lead import, or a flow's upsert_customer step).
 * Conditions run over a "key: value" text of the contact's fields;
 * `from_matches` tests the contact's phone.
 */
const contactCreatedTriggerSchema = z.object({
  channel: z.literal("contact_created"),
  conditions: z.array(conditionSchema).max(20)
});

/**
 * Contact-event trigger: a tag was added to / removed from a contact
 * (dashboard edits and update_contact flow steps both fire it). `tag`
 * narrows to one tag (case-insensitive); omitted matches any. `change`
 * defaults to "added". The flow whose own update_contact step wrote the tag
 * never retriggers itself (loop guard).
 */
const tagChangedTriggerSchema = z.object({
  channel: z.literal("tag_changed"),
  tag: z.string().min(1).max(40).optional(),
  change: z.enum(["added", "removed"]).optional(),
  conditions: z.array(conditionSchema).max(20)
});

/**
 * Contact-event trigger: a roster member became the contact's owner (a
 * route_to_team claim auto-assigned it, or a manual assignment on the
 * contact page).
 */
const ownerAssignedTriggerSchema = z.object({
  channel: z.literal("owner_assigned"),
  conditions: z.array(conditionSchema).max(20)
});

/**
 * Birthday trigger: fires once per year per contact whose stored birthday is
 * today, at/after local `time` (default 09:00) in `timezone` (default: the
 * business timezone). Swept by the worker's cron tick.
 */
const birthdayTriggerSchema = z.object({
  channel: z.literal("birthday"),
  time: hhmm.optional(),
  timezone: timezone.optional(),
  conditions: z.array(conditionSchema).max(20)
});

/**
 * Inbound call ended: the voice bridge saved a completed inbound AI
 * transcript. This is a batch trigger (it enqueues ai_flow_runs), unlike
 * `voice`, which compiles inline and never creates a run. Conditions read
 * the call's event text (name, phone, email, tags, duration). Omitted
 * `reenrollAfterDays` means 60. `options.allowReentry: false` is forever
 * and ignores the window.
 */
const inboundCallCompletedTriggerSchema = z.object({
  channel: z.literal("inbound_call_completed"),
  conditions: z.array(conditionSchema).max(20),
  reenrollAfterDays: z.number().int().min(1).max(3650).optional()
});

const triggerSchema = z.discriminatedUnion("channel", [
  smsTriggerSchema,
  manualTriggerSchema,
  scheduleTriggerSchema,
  emailTriggerSchema,
  tenantEmailTriggerSchema,
  webhookTriggerSchema,
  calendarTriggerSchema,
  contactCreatedTriggerSchema,
  tagChangedTriggerSchema,
  ownerAssignedTriggerSchema,
  birthdayTriggerSchema,
  inboundCallCompletedTriggerSchema,
  voiceTriggerSchema
]);

/**
 * Most fields ONE extraction step may read.
 *
 * What the bound is actually for: every extraction step (`extract_text`,
 * `browse_extract`, `email_extract`, `doc_extract`, `browse_action.fields`) is
 * a SINGLE Gemini call that must answer every field in one JSON object, and
 * that call already carries the role-disambiguation rules and the
 * prompt-injection guard. Accuracy degrades with breadth, not with prompt size
 * (a field line is capped at 300 chars, so even a full step is a few KB against
 * a 12,000-char content budget). So this is an accuracy guardrail, plus a bound
 * on what a runaway AI-drafted flow can ask for.
 *
 * It is NOT a ceiling on how many vars a flow can extract: nothing limits a
 * flow to one extraction step, and each step is a fresh call. A flow needing
 * more than this should chain a SECOND extraction step (better accuracy per
 * call, at the cost of one more metered Gemini call per run) rather than have
 * this raised again.
 *
 * History: this was 15 from the original engine (#114, Jun 8 2026), an
 * arbitrary sanity bound that every later extraction step copied by hand.
 * Raised to 20 in Jul 2026 when a real flow (New Lead Intake) hit it with 15
 * legitimate fields. Raising is always backward compatible (it is an upper
 * bound on jsonb definitions, so every stored flow still fits); LOWERING would
 * invalidate live flows, so check the fleet first.
 */
export const MAX_EXTRACT_FIELDS = 20;

const extractFieldSchema = z.object({
  name: varName,
  description: z.string().max(300).optional()
});

/**
 * A browse_extract link capture: find the first `<a>` on the page whose visible
 * text contains `matchText` and save its resolved href as `{{vars.<name>}}`
 * (empty string if no match). Used to grab a button's destination URL; e.g.
 * HomeLight's "Call me to claim referral" link; which plain text extraction
 * loses.
 */
const extractLinkSchema = z.object({
  name: varName,
  matchText: z.string().min(1).max(200)
});

/**
 * Optional credentialed-browse config. `integrationLabel` names a stored custom
 * integration whose credentials the render service uses to log in before reading
 * the page (so a flow can read a login-gated lead). The selector overrides are
 * for non-standard login forms; sensible email/password defaults apply otherwise.
 */
const browseAuthSchema = z.object({
  integrationLabel: z.string().min(1).max(80),
  login: z
    .object({
      usernameSelector: z.string().min(1).max(300).optional(),
      passwordSelector: z.string().min(1).max(300).optional(),
      submitSelector: z.string().min(1).max(300).optional()
    })
    .optional()
});

/**
 * A browse step's fixed page URL: a literal http(s) URL that may carry
 * {{vars.*}} / {{now.*}} templates in its path or query, rendered at plan
 * time. The origin must be literal (a url that is only a template is what
 * urlVar is for), and a url with no template must parse as an absolute URL.
 * The resolved URL still passes the worker's normalizeBrowseUrl SSRF check
 * before anything is fetched, exactly like a urlVar value.
 */
const browseUrlSchema = z
  .string()
  .min(1)
  .max(2000)
  .refine(
    (url) => {
      const scheme = /^https?:\/\//i.exec(url);
      if (!scheme) return false;
      // The authority (host, optional port/userinfo) is everything up to the
      // first path/query/fragment delimiter, and it must be literal: a
      // template there would let a var pick the origin this step's stored
      // credentials are sent to. Templates may only fill what follows.
      const rest = url.slice(scheme[0].length);
      const authorityEnd = rest.search(/[/?#]/);
      const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
      if (!authority || authority.includes("{{")) return false;
      try {
        // Parse with path/query/fragment templates stubbed out, so a broken
        // literal origin (bad host, out-of-range port) is rejected at author
        // time exactly like a template-free url.
        new URL(url.replace(/\{\{[^}]*\}\}/g, "x"));
        return true;
      } catch {
        return false;
      }
    },
    { message: "url must be an absolute http(s) URL (templates may fill its path or query)" }
  );

const stepId = z.string().min(1).max(60);

/**
 * A named screenshot a browse step publishes (`screenshotName`) and a later
 * send/offer step attaches by name. Snake-case-ish identifier, bounded so it
 * stays a label, never prose.
 */
const screenshotNameSchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/, "screenshot names are letters, digits, _ or -, starting with a letter");

/**
 * Which named screenshots a send/offer step attaches: 1 to 3 names in
 * attach order (unique), or "all" for every published shot in capture
 * order (worker caps at 3). Absent keeps the legacy latest-only behavior
 * behind `attachScreenshot: true`.
 */
const attachScreenshotsSchema = z.union([
  z.literal("all"),
  z
    .array(screenshotNameSchema)
    .min(1)
    .max(3)
    .refine((names) => new Set(names).size === names.length, {
      message: "attachScreenshots names must be unique"
    })
]);

/**
 * Lead-contact quiet hours on a send_sms step: never text inside
 * [noSendAfter, resumeAt) local time; the run defers to resumeAt and texts
 * then; when the flow extracted a lead email into `emailFallbackVar` the same
 * body is also emailed immediately.
 */
const sendSmsQuietHoursSchema = z.object({
  timezone,
  lockTimezone: z.boolean().optional(),
  noSendAfter: hhmm,
  resumeAt: hhmm,
  emailFallbackVar: varName.optional(),
  emailSubject: z.string().min(1).max(300).optional(),
  emailFromConnectionId: z.string().uuid().optional()
});

/**
 * After-hours agent-offer window on a route_to_team step: offers inside
 * [quietStart, quietEnd) still send immediately but their claim deadline is
 * quietEnd + graceMinutes (the countdown starts in the morning).
 */
const routeOfferWindowSchema = z.object({
  timezone,
  quietStart: hhmm,
  quietEnd: hhmm,
  graceMinutes: z.number().int().min(0).max(720).optional()
});

const VALUE_REQUIRING_KINDS = new Set<string>(BROWSE_ACTION_KINDS_REQUIRING_VALUE);

const browseActionItemSchema = z
  .object({
    kind: z.enum(BROWSE_ACTION_KINDS),
    target: z.string().min(1).max(300),
    valueTemplate: z.string().max(2000).optional(),
    // Skip this action (instead of failing the page) when its target is not
    // on the page. For controls a portal renders only on SOME records:
    // Clever's "How would you classify this customer?" select appears on a
    // subset of update modals and is REQUIRED there, so a sweep that never
    // answers it times out on Submit for those cards, while a sweep that
    // always answers it fails every card that lacks the control. Restricted
    // to select_option: a select is either in the DOM or it is not, while
    // "optional click_text" would let hydration lag silently skip real
    // buttons (the exact class of bug CLICK_TEXT_APPEAR_MS exists to stop).
    optional: z.boolean().optional(),
    // Tried, in order, when `target` is not on the page. A CSS selector
    // (it starts with `[`, `.`, or `#`) is clicked directly. Anything else
    // is another visible-text target. HomeLight's claim button is the case:
    // the visible label moves, and the stable control is
    // [data-test="submit-claim-referral"]. The primary target still waits
    // out the appear window first, so a late button is not skipped.
    alternateTargets: z.array(z.string().min(1).max(300)).max(4).optional(),
    // click_text_while_present only. Wait this long for the target to become
    // clickable before the loop. A page that already shows untilText skips
    // the clicks. Absent keeps a missing label as an immediate success.
    appearWithinMs: z.number().int().min(1).max(60000).optional(),
    untilText: z.string().min(1).max(200).optional()
  })
  .refine(
    (a) => !VALUE_REQUIRING_KINDS.has(a.kind) || (a.valueTemplate ?? "").length > 0,
    { message: "this action kind needs a value (the option to choose or the name to click)" }
  )
  .refine((a) => a.optional !== true || a.kind === "select_option", {
    message: 'only a select_option action can be optional (a missing select is unambiguous; a missing button is usually just late)'
  });

/**
 * Optional per-step guard. The step only runs when the condition holds against a
 * var produced by an EARLIER step; otherwise the worker skips it. Exactly one of
 * `equals`/`contains`/`notEquals`/`blank` must be set, so two gated steps give simple
 * branching (e.g. a buyer vs. seller `send_sms`, or `equals none` vs.
 * `notEquals none` for an exhaustive either/or). `blank` is the missing-value
 * matcher: extract_text writes "" when a field is absent, `equals` cannot be
 * empty, and "" does not equal the sentinel "none". MUST be part of the schema so
 * the dashboard editor's save round-trips it instead of zod stripping it.
 */
const whenSchema = z
  .object({
    var: varName,
    equals: z.string().min(1).max(200).optional(),
    contains: z.string().min(1).max(200).optional(),
    notEquals: z.string().min(1).max(200).optional(),
    blank: z.literal(true).optional(),
    caseInsensitive: z.boolean().optional()
  })
  .refine(
    (w) =>
      [w.equals, w.contains, w.notEquals, w.blank].filter((v) => v !== undefined).length === 1,
    { message: "set exactly one of equals/contains/notEquals/blank" }
  );

/**
 * The external milestones a `goal` step can watch for (GHL-style Goal
 * Events). Mirrors GoalEventKind in _shared/ai_flows/types.ts.
 */
export const GOAL_EVENT_KINDS = ["replied", "appointment_booked", "tag_added", "claimed"] as const;
export type GoalEventKind = (typeof GOAL_EVENT_KINDS)[number];

/** Max watched milestones on one goal step. */
export const MAX_GOAL_EVENTS = 4;

/**
 * The operations a `math` step supports. Mirrors the runtime union in
 * _shared/ai_flows/types.ts.
 */
export const MATH_OPERATIONS = [
  "add",
  "subtract",
  "multiply",
  "divide",
  "round",
  // "yes" when left < right, "no" otherwise (numeric). Exists so a threshold
  // gate can be ARITHMETIC instead of a second LLM judgment that can
  // contradict the number it was judged from: a $613K lead was extracted as
  // price "$613K" and price_band "over_1m" in the same call, which kept it
  // from the team, from the AI call, and from the unclaimed takeover at once.
  "less_than",
  "date_add_minutes",
  "date_diff_days"
] as const;
export type MathOperation = (typeof MATH_OPERATIONS)[number];

/** Max named arms on one branch step (plus the implicit else path). */
export const MAX_BRANCH_ARMS = 4;
/** Max branch nesting depth (a branch at depth 3 may not contain another). */
export const MAX_BRANCH_DEPTH = 3;
/** Max steps a definition may hold in total (trunk + every arm + every else). */
export const MAX_TOTAL_STEPS = 150;

/**
 * Flow-level time window: communication steps (send_sms / send_email /
 * notify_owner / route_to_team) only execute while the local time in
 * `timezone` is inside [start, end) on an allowed day; outside it the run
 * defers to the next open slot (same earliest_claim_at machinery as send_sms
 * quiet hours, which still apply on top per step).
 */
const timeWindowShape = {
  timezone,
  start: hhmm,
  end: hhmm,
  daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional()
};

const flowTimeWindowSchema = z
  .object(timeWindowShape)
  .refine((w) => w.start !== w.end, {
    message: "the time window can't start and end at the same time"
  });

/**
 * One entry of a CallWindow `windows` list: a half-open [start, end) range
 * on its own days of the week (0 = Sunday through 6 = Saturday; absent
 * means every day). Same rules as the single window: start and end are
 * "HH:MM", and a zero-length entry is rejected.
 */
const callWindowEntrySchema = z
  .object({
    start: hhmm,
    end: hhmm,
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional()
  })
  .refine((w) => w.start !== w.end, {
    message: "the calling window can't start and end at the same time"
  });

/** Max entries in a CallWindow `windows` list (two per day of the week). */
const MAX_CALL_WINDOW_ENTRIES = 14;

/**
 * Per-step calling window on a `place_ai_call` step. Same fields as the
 * flow-level window, plus the one thing that window cannot express: what to do
 * OUTSIDE it.
 *
 * The flow-level window always defers, which parks the WHOLE run. On a lead
 * flow that is wrong: a lead arriving at 22:40 would have its intro text, its
 * owner email, and its team offer held until morning just because the call
 * cannot go out. `outside: "skip"` resolves the call to the not-placed
 * sentinel and lets every later step run on time, which is what a retry rung
 * in a first-contact ladder needs.
 *
 * Defaults to "defer" so a curated template or another tenant keeps the
 * conservative behavior; only a step that explicitly opts into "skip" trades
 * the call away to keep the rest of the run moving.
 *
 * Optional `windows` is a list of windows, each with its own days and
 * [start, end) range. When present it IS the allowed set: the single
 * start/end/daysOfWeek above are ignored by the runtime. The legacy pair
 * still rides along (first touch reads it, and older surfaces render it).
 */
const callWindowSchema = z
  .object({
    ...timeWindowShape,
    outside: z.enum(["defer", "skip"]).optional(),
    windows: z.array(callWindowEntrySchema).min(1).max(MAX_CALL_WINDOW_ENTRIES).optional()
  })
  .refine((w) => w.start !== w.end, {
    message: "the calling window can't start and end at the same time"
  });

/**
 * Every step type EXCEPT `branch`, as a plain members tuple. The branch step
 * is appended separately below because it references the full step union
 * recursively (its arms/else contain steps), which needs an explicitly-typed
 * lazy indirection to keep TypeScript's inference non-circular.
 */
const nonBranchStepMembers = [
  z.object({ id: stepId, type: z.literal("extract_url"), saveAs: varName, when: whenSchema.optional() }),
  z
    .object({
      id: stepId,
      type: z.literal("browse_extract"),
      // The page to open: a fixed url, a urlVar an earlier step produced, or
      // both (urlVar wins when set, url is the fallback). At least one is
      // required (refined below). A url-only step needs no earlier URL
      // producer, which is what lets a schedule-triggered sweep open a fixed
      // portal page.
      url: browseUrlSchema.optional(),
      urlVar: varName.optional(),
      // Either pull structured text fields, capture link hrefs by button text,
      // or both; but the step must do at least one (refined below).
      fields: z.array(extractFieldSchema).min(1).max(MAX_EXTRACT_FIELDS).optional(),
      extractLinks: z.array(extractLinkSchema).min(1).max(10).optional(),
      auth: browseAuthSchema.optional(),
      screenshot: z.boolean().optional(),
      // Publish the shot under a name for a later attachScreenshots list.
      // Implies screenshot. See the FlowStep doc in types.ts.
      screenshotName: screenshotNameSchema.optional(),
      // A failure of this browser step records a skip and the run
      // continues (portal login/layout hiccup must not stop the offer).
      continueOnFailure: z.boolean().optional(),
      // Backfill only (same semantic as email_extract.fillOnlyEmpty): write a
      // field only when its var is still empty/"none", so an earlier read's
      // values win. Required for RE-READING a page that releases its details
      // late: a second pass that still shows a blank card would otherwise wipe
      // whatever the first pass (or the call) had already established.
      fillOnlyEmpty: z.boolean().optional(),
      // Terminal-state guard (mirrors browse_action.skipWhenText): when the
      // fetched page contains this marker text (case-insensitive) there is
      // nothing to read (e.g. a lead another agent already claimed shows a
      // banner instead of the contact card), so the run ENDS gracefully; the
      // step is recorded "skipped" and the run finishes as done; instead of
      // extracting empty fields and failing downstream.
      skipWhenText: markerTextSchema.optional(),
      // Already-satisfied guard (mirrors browse_action.continueWhenText): the
      // page carries this marker, so there is nothing worth reading HERE, but
      // the rest of the run still matters. Step recorded "skipped", run CARRIES
      // ON, and the AI extraction is skipped entirely rather than spending the
      // budget on a page that can only yield empty fields.
      // This is the shape a RETRY LADDER needs: a rung that re-reads a page
      // whose details have not landed yet ("details pending") should fall
      // through to the next rung, not end the run. Ending it is what
      // skipWhenText is for. skipWhenText is evaluated FIRST and wins when both
      // markers match.
      continueWhenText: markerTextSchema.optional(),
      // Page text overwrites the model's answer. A swallowed portal click can
      // leave the original button on the page while the model reports the
      // success phrase from its own prompt (HomeLight, Ron G., 2026-09-23:
      // "Call me to claim referral" still visible, model said "Call me again").
      // Matched case-insensitively against visible text and raw HTML, after
      // extraction, so the page wins.
      forceWhenText: z
        .array(
          z.object({
            contains: z.string().min(1).max(200),
            set: z
              .record(varName, z.string().min(1).max(200))
              .refine((o) => Object.keys(o).length >= 1 && Object.keys(o).length <= 8, {
                message: "forceWhenText set must carry 1..8 vars"
              })
          })
        )
        .min(1)
        .max(4)
        .optional(),
      // Blank-parse guard: when EVERY named field is blank (or "none") after the
      // extraction is merged into the run vars, the step fails and the owner and
      // team are paged with the lead link, instead of the flow working a lead
      // with no name, phone, email or address. Each name must be one of this
      // step's `fields` (validateDefinitionSemantics).
      failWhenBlank: z.array(varName).min(1).max(10).optional(),
      when: whenSchema.optional()
    })
    .refine((s) => (s.fields?.length ?? 0) > 0 || (s.extractLinks?.length ?? 0) > 0, {
      message: "browse_extract needs at least one of fields or extractLinks"
    })
    .refine((s) => s.url !== undefined || s.urlVar !== undefined, {
      message: "browse_extract needs a url or a urlVar"
    }),
  // Browser-free sibling of browse_extract: pull the same structured fields out
  // of the inbound message text ({{trigger.windowText}}) instead of a fetched
  // page. No urlVar/auth/screenshot; the worker runs the SAME Gemini
  // extraction on the trigger text. Produces {{vars.<field>}} like browse_extract.
  z.object({
    id: stepId,
    type: z.literal("extract_text"),
    fields: z.array(extractFieldSchema).min(1).max(MAX_EXTRACT_FIELDS),
    when: whenSchema.optional()
  }),
  // Read a recent message from a connected mailbox (the same Gmail/Outlook
  // connections the email trigger + send_email "From" dropdown use) and run the
  // SAME Gemini extraction over it as extract_text; for pulling lead details out
  // of an alert email mid-flow (e.g. HomeLight's "Client Details" email as a
  // fallback when the portal contact card is delayed). The worker finds the most
  // recent inbox message whose sender contains `fromContains` AND whose text
  // contains EVERY rendered `matchTemplates` term (so e.g. first name AND city
  // both must appear; this disambiguates two leads who share a first name within
  // the window), within `lookbackMinutes`. With `fillOnlyEmpty`, a field is
  // written only when its var is currently empty/"none"; so an earlier
  // browse_extract's values win and the email merely backfills the gaps. Produces
  // {{vars.<field>}} like extract_text.
  z.object({
    id: stepId,
    type: z.literal("email_extract"),
    connectionId: z.string().uuid(),
    fromContains: z.string().min(1).max(200).optional(),
    // Each entry is a template rendered then required (case-insensitive substring)
    // in the email; ALL must match. More terms = tighter lead disambiguation.
    matchTemplates: z.array(z.string().min(1).max(200)).min(1).max(5).optional(),
    lookbackMinutes: z.number().int().min(1).max(1440).optional(),
    fields: z.array(extractFieldSchema).min(1).max(MAX_EXTRACT_FIELDS),
    fillOnlyEmpty: z.boolean().optional(),
    // A mailbox or extraction failure records a skip and the run continues.
    // The HomeLight reads that sit before the team offer set this, so a down
    // mailbox does not dead-letter the lead. A clean no-match already
    // continues either way.
    continueOnFailure: z.boolean().optional(),
    // What to write when NO mailbox message matches at all. Without this the
    // step writes NOTHING on a no-match ({found:false}), which is invisible to
    // downstream gates: a retry rung gated on `status equals "missing"` never
    // fires because the status var does not exist (Amy's HomeLight reveal
    // ladder sat inert exactly this way, 2026-08-16). Keys count as produced
    // vars; values are written only where the var is still empty, so a real
    // extracted value from an earlier read is never clobbered by a later
    // no-match.
    noMatchVars: z
      .record(varName, z.string().min(1).max(80))
      .refine((o) => Object.keys(o).length >= 1 && Object.keys(o).length <= MAX_EXTRACT_FIELDS, {
        message: `noMatchVars must carry 1..${MAX_EXTRACT_FIELDS} entries`
      })
      .optional(),
    // Optional whole-word subject guard: when set, the worker only extracts
    // from a message whose subject names this first name as a whole word
    // anywhere in it (subjectNamesFirstName); a message that fails the test
    // is reported as a miss with skipped_subject, before any extraction,
    // merge, or follow-up. The HomeLight contact retry sets this and
    // requires the "Contact information for" prefix, so a newer "Contact
    // information for Josephine King" email never overwrites Joseph's
    // contact. A HomeLight contact-detail read gets the same default from
    // the planner even when the step omits this field. A New Referral alert
    // parse (it also extracts price, timeframe, or summary) omits it and
    // keeps today's match.
    subjectFirstName: z.string().min(1).max(200).optional(),
    when: whenSchema.optional()
  }),
  // Read typed fields out of a DOCUMENT, the triggering email's PDF/text
  // attachment ({{trigger.document}}, the plan-time default when
  // sourceTemplate is omitted), via Gemini's native PDF understanding.
  // Produces {{vars.<field>}} like extract_text; a trigger with no document
  // SKIPS the step gracefully (all-text emails must not fail the flow).
  // `fileAs` additionally files the source into Business Documents (condensed
  // through the same ingest pipeline as dashboard uploads) so it becomes
  // retrievable via business_knowledge_lookup and shareable via
  // share_document. This is the insurance back-office primitive: "when the
  // renewal notice arrives, read premium/deductible off the PDF and file it".
  z.object({
    id: stepId,
    type: z.literal("doc_extract"),
    // Template resolving to a document ref (an `email-attachments:<path>`
    // or `business-docs:<documentId>` value). Omitted = {{trigger.document}}.
    sourceTemplate: z.string().min(1).max(300).optional(),
    fields: z.array(extractFieldSchema).min(1).max(MAX_EXTRACT_FIELDS),
    fileAs: z
      .object({
        titleTemplate: z.string().min(1).max(200),
        // Who the filed document is retrievable by (default staff, filed
        // back-office paperwork must not leak into customer-facing answers).
        audience: z.enum(["clients", "staff", "both"]).optional(),
        // ── Record sinks (all optional): make the filed copy a structured
        // contact RECORD, not just a library document. ──
        // Link to the contact whose phone this var holds, an earlier
        // step's var OR one of THIS step's own extracted fields (the
        // document itself often carries the customer's number). Scope rule
        // enforced in validateDefinitionSemantics.
        contactPhoneVar: varName.optional(),
        // Stamp the extracted fields onto record_fields (carrier, premium,
        // deductible, ..., whatever the step extracts).
        recordFieldsFromExtraction: z.boolean().optional(),
        // Parse this extracted field (must be one of the step's own field
        // names) as the record's renewal_date, feeding the renewal sweep +
        // escalation ladder.
        renewalDateField: varName.optional()
      })
      .optional(),
    when: whenSchema.optional()
  }),
  z.object({
    id: stepId,
    type: z.literal("send_sms"),
    // Optional when `replyToGroup` or `toAgentName` supplies the recipient
    // instead of a templated address. Exactly one recipient source is required;
    // the "set exactly one of to / toAgentName / replyToGroup" rule is enforced
    // in validateDefinitionSemantics (a discriminatedUnion can't hold a refine).
    to: z.string().min(1).max(200).optional(),
    body: z.string().min(1).max(1600),
    quietHours: sendSmsQuietHoursSchema.optional(),
    /**
     * business_locations row this send belongs to (e.g. the clinic the
     * lead booked at). Its zone sits between the contact and the business
     * when quiet hours resolve; absent means no location clock. No
     * contacts.location_id column is implied by this field.
     */
    locationId: z.string().uuid().optional(),
    /**
     * Reply into the inbound group MMS thread: the worker sends ONE group MMS
     * to every trigger participant except our own business number, ignoring
     * `to`. Only meaningful for SMS-triggered flows where the inbound was a
     * group message.
     */
    replyToGroup: z.boolean().optional(),
    /**
     * Attach the image URL held in this var (produced by an earlier
     * generate_image step) so the text goes out as MMS. An empty/unset var at
     * run time degrades to a plain text send, an image hiccup must not block
     * the message.
     */
    mediaUrlVar: varName.optional(),
    /**
     * Attach the latest browse screenshot (an earlier step with
     * `screenshot: true`) as MMS. The worker signs the private object.
     * An international recipient still gets the text; the image is dropped.
     * Distinct from mediaUrlVar, which skips the whole send internationally.
     */
    attachScreenshot: z.boolean().optional(),
    // Named screenshots (1-3, or "all") instead of only the latest.
    // Presence implies attaching and wins over attachScreenshot.
    attachScreenshots: attachScreenshotsSchema.optional(),
    /**
     * Send to a single named roster member (ai_flow_team_members) instead of a
     * templated address; the worker resolves their current phone at run time,
     * so the number stays correct as the roster changes. When set, the body may
     * reference {{agent.name}}/{{agent.phone}} (the resolved member).
     */
    toAgentName: z.string().min(1).max(120).optional(),
    /**
     * DYNAMIC teammate recipient: the name of an earlier-produced var whose
     * VALUE the worker resolves against the ACTIVE roster at run time, then
     * sends exactly like `toAgentName`. This is how a post-claim hand-off
     * addresses whoever claimed the lead ({{vars.claimed_agent}}) without
     * hard-coding a name: the counterpart of route_to_team's agentNameVar.
     * Prefer it over `to: "{{vars.claimed_agent_phone}}"`, which reads as lead
     * outreach in the definition even though the worker now recognizes a roster
     * number either way. Mutually exclusive with the other recipient sources.
     * Structural (a var NAME, not a person's name), so unlike `toAgentName` it
     * survives library scrubbing untouched.
     */
    toAgentNameVar: varName.optional(),
    // Dynamic recipient: resolve a saved employee/contact's current phone at run
    // time. Mutually exclusive with to/toAgentName/replyToGroup (enforced in
    // validateDefinitionSemantics alongside the other recipient sources).
    toRef: contactRefSchema.optional(),
    /**
     * Explicit owner-facing flag: this text goes to the owner (or another
     * internal number the owner tables do not know, e.g. a hardcoded alert
     * number in the flow), so the opt-out footer is skipped. See the
     * send_sms step type: the footer is skipped ONLY for recipients
     * positively known to be internal, so a plain `to` to any other number
     * keeps the footer. Never set on a lead text.
     */
    ownerFacing: z.boolean().optional(),
    when: whenSchema.optional()
  }),
  z.object({
    id: stepId,
    // WhatsApp outbound to a contact or teammate. Delivery routes through
    // the central helper: free-form text when the recipient's 24h service
    // window is open, the approved utility template otherwise (Meta bills
    // the tenant per template message; not-yet-approved templates skip
    // with an honest note). Requires a connected WhatsApp integration.
    type: z.literal("send_whatsapp"),
    // Exactly one of to / toAgentName / toAgentNameVar / toRef (same rule as
    // send_sms, enforced in validateDefinitionSemantics).
    to: z.string().min(1).max(200).optional(),
    body: z.string().min(1).max(1600),
    toAgentName: z.string().min(1).max(120).optional(),
    /** Dynamic teammate recipient; see send_sms toAgentNameVar. */
    toAgentNameVar: varName.optional(),
    toRef: contactRefSchema.optional(),
    when: whenSchema.optional()
  }),
  z.object({
    id: stepId,
    // Answer the Instagram comment that triggered this flow. `public` posts
    // a reply on the comment thread where everyone reading the post sees it;
    // `private` sends Meta's "private reply" straight to the commenter's
    // Instagram inbox. Meta caps private replies at ONE per comment, inside
    // 7 days of the comment (during the broadcast only, for a Live), so a
    // refusal there is a skip, never a retry.
    type: z.literal("reply_to_comment"),
    replyMode: z.enum(["public", "private"]),
    body: z.string().min(1).max(2200),
    /**
     * Which comment to answer. Defaults to the one that triggered the run
     * ({{trigger.comment_id}}); override only to answer a different comment
     * an earlier step found.
     */
    commentId: z.string().min(1).max(300).optional(),
    when: whenSchema.optional()
  }),
  z.object({
    id: stepId,
    type: z.literal("send_email"),
    to: z.string().min(3).max(320),
    // cc/bcc are optional extra recipients. Bounded like `to` (not strict
    // .email()) so they can carry a {{vars.x}} template; capped so a flow
    // can't blast an unbounded recipient list. Empty entries dropped at render.
    cc: z.array(z.string().min(3).max(320)).max(10).optional(),
    bcc: z.array(z.string().min(3).max(320)).max(10).optional(),
    subject: z.string().min(1).max(300),
    body: z.string().min(1).max(8000),
    attachScreenshot: z.boolean().optional(),
    attachScreenshots: attachScreenshotsSchema.optional(),
    /**
     * Template resolving to a `business-docs:<documentId>` ref to attach to
     * the send, a picked library document, or a run_agent-generated one via
     * `business-docs:{{vars.<saveAs>_document_id}}`. A blank rendered ref
     * sends without an attachment (mirrors document-less run_agent skips);
     * a ref that resolves to a missing/oversized document fails the step
     * loudly. Resend-path only, like attachScreenshot.
     */
    attachDocumentTemplate: z.string().min(1).max(300).optional(),
    /**
     * Send this as a REPLY on an existing conversation instead of starting a
     * new one. Template resolving to an `email_log` row id, normally
     * `{{trigger.email_log_id}}`: the worker loads that row's provider thread
     * id and RFC Message-Id and threads the send against them.
     *
     * Without it every assistant email opens a fresh conversation, which is
     * why an answered sales email used to land beside the original rather
     * than inside it. A blank rendered id sends unthreaded rather than
     * failing, matching how the other optional templates here degrade.
     */
    replyToEmailLogId: z.string().min(1).max(300).optional(),
    /**
     * Reply-all is the default on a threaded send: an introduction puts the
     * PROSPECT on To while the introducer sits in From, so answering only From
     * reaches the person who did the favour and never the lead. Set false to
     * thread WITHOUT mirroring, which is what a flow writing separate,
     * tailored notes to each party needs.
     */
    replyAll: z.boolean().optional(),
    /**
     * Sign the email with the branded platform signature (logo, founder,
     * phone), sending it as multipart so the draft still reads as plain text
     * where HTML will not render.
     *
     * Platform mail only. The block carries New Coworker's own identity, so
     * the send path honours it for the platform's business and ignores it for
     * everyone else rather than trusting the flag.
     */
    brandedSignature: z.boolean().optional(),
    fromConnectionId: z.string().uuid().optional(),
    when: whenSchema.optional()
  }),
  // Organize the triggering email (or a templated message id): apply labels,
  // move to a folder, archive, and/or mark read/unread. Connected mailbox
  // writes go through the workspace connection (Gmail modify / Graph move); AI-mailbox writes
  // update email_log. Pair with classify → branch for inbox triage.
  z
    .object({
      id: stepId,
      type: z.literal("email_organize"),
      /** Defaults to {{trigger.message_id}} when omitted. */
      messageIdTemplate: z.string().min(1).max(300).optional(),
      /**
       * Connected mailbox (workspace_oauth_connections.id). Omit for
       * tenant_email (AI mailbox) organization.
       */
      connectionId: z.string().uuid().optional(),
      markRead: z.boolean().optional(),
      markUnread: z.boolean().optional(),
      archive: z.boolean().optional(),
      unarchive: z.boolean().optional(),
      /**
       * Move to the provider's trash. Recoverable (Gmail keeps it 30 days),
       * which is why there is no hard-delete counterpart: a classifier
       * deciding what to bin must always be undoable.
       */
      trash: z.boolean().optional(),
      /**
       * Star / unstar. Brian stars every payment receipt by hand, so the
       * triage flow does it for him and they stay findable with `is:starred`.
       */
      star: z.boolean().optional(),
      unstar: z.boolean().optional(),
      addLabels: z.array(z.string().min(1).max(120)).max(20).optional(),
      removeLabels: z.array(z.string().min(1).max(120)).max(20).optional(),
      /** Folder display name (Gmail user label / Outlook folder / AI folder). */
      moveToFolder: z.string().min(1).max(120).optional(),
      /**
       * A 1-10 relative importance score for this message, DISPLAY ONLY: it
       * sorts the dashboard Emails page and nothing else reads it.
       *
       * A TEMPLATE string rather than a number, because the value comes from an
       * earlier step ("{{vars.email_importance}}"), the same shape as
       * messageIdTemplate above. Rendering can produce anything a model felt
       * like emitting, so the leading integer is taken and clamped to 1-10, and
       * text with no leading integer stores null ("never scored") rather than
       * failing the step.
       *
       * Deliberately NOT a routing input. Models cluster and drift on
       * unanchored numeric scales, which is fine for ordering a list and not
       * fine for deciding whether to page someone; that decision belongs to a
       * `classify` step whose categories are prose a human can edit.
       */
      importanceTemplate: z.string().min(1).max(300).optional(),
      when: whenSchema.optional()
    })
    .superRefine((step, ctx) => {
      const hasAction =
        step.markRead === true ||
        step.markUnread === true ||
        step.archive === true ||
        step.trash === true ||
        step.star === true ||
        step.unstar === true ||
        step.unarchive === true ||
        (step.addLabels?.length ?? 0) > 0 ||
        (step.removeLabels?.length ?? 0) > 0 ||
        Boolean(step.moveToFolder) ||
        Boolean(step.importanceTemplate);
      if (!hasAction) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "email_organize needs at least one action (mark read, archive, labels, move, or importance)"
        });
      }
      if (step.markRead && step.markUnread) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "email_organize cannot mark read and unread at once"
        });
      }
      if (step.archive && step.unarchive) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "email_organize cannot archive and unarchive at once"
        });
      }
    }),
  z.object({
    id: stepId,
    /**
     * Share a business document with the lead: mint an expiring tokenized
     * link for `documentId` and deliver it via SMS or email. The runtime
     * re-checks the document is ready, client-audience, and not expired,
     * a stale price sheet is never sent even if the flow was authored while
     * it was fresh. `{{share_url}}` in messageTemplate marks where the link
     * goes; without it the link is appended. `saveAs` exposes the link to
     * later steps.
     */
    type: z.literal("share_document"),
    /** business_documents row id (picked in the builder / bound by AI-assist). */
    documentId: z.string().uuid(),
    /** Editor display hint captured when the document was picked. */
    documentTitle: z.string().min(1).max(200).optional(),
    /** Recipient template: phone for via "sms", email address for via "email". */
    to: z.string().min(1).max(320),
    /** Delivery channel; defaults to "sms". */
    via: z.enum(["sms", "email"]).optional(),
    /** Message sent with the link; {{share_url}} marks placement. */
    messageTemplate: z.string().min(1).max(1600).optional(),
    /** Save the minted link into {{vars.<saveAs>}} for later steps. */
    saveAs: varName.optional(),
    when: whenSchema.optional()
  }),
  z.object({
    id: stepId,
    type: z.literal("approval_gate"),
    prompt: z.string().min(1).max(500),
    /**
     * Let the owner answer with free text instead of only a digit, and rewind
     * to `redraftStepId` with what they said.
     *
     * The gate's options are numbered ("1 approve, 2 skip, 3 cancel"), which
     * cannot express how an owner actually answers. Real example, from the
     * session that produced this feature: "yes but shortened, and don't track
     * link clicks for owner/employees" is a pick AND a modification. Without
     * this, that text falls past the gate entirely and lands in the owner's
     * operator turn, which has no idea a run is parked.
     *
     * `redraftStepId` must name a step in the same flow (validated below), or
     * the rewind would park the run forever.
     */
    /**
     * How many steps directly after this gate the approval covers. Default 1.
     *
     * "Skip" and a cooling gate both advance PAST the guarded step without
     * running it, and that advance was hard-coded to one. A gate followed by
     * two sends therefore skipped the first and ran the second, which for the
     * HQ sales arm meant an unapproved email to a stranger.
     */
    guardsNextSteps: z.number().int().min(1).max(5).optional(),
    allowModify: z.object({ redraftStepId: stepId }).optional(),
    /**
     * Same per-key suppression `notify_owner` has, because parking this gate
     * TEXTS the owner and is therefore a page like any other. Without it, a
     * flow that moved its alerting from notify_owner to a gate silently loses
     * the one-ping-per-thread guarantee: a second message on a conversation
     * the owner is already deciding about would text them again.
     */
    cooldown: z
      .object({
        key: z.string().min(1).max(200),
        minutes: z.number().int().min(1).max(10080)
      })
      .optional(),
    when: whenSchema.optional()
  }),
  z.object({
    id: stepId,
    type: z.literal("notify_owner"),
    message: z.string().min(1).max(1000),
    /**
     * Collapse repeat alerts that share a key into one text per window. The
     * key is templated: `{{trigger.thread_id}}` is one text per email
     * conversation instead of one per reply (the HQ team-inbox case, where an
     * intro and its "Re:" produced two identical-looking alerts minutes
     * apart). A key that renders empty disables the cooldown for that run, so
     * a mailbox with no conversation id keeps today's per-message behavior
     * rather than collapsing onto a shared empty key.
     */
    cooldown: z
      .object({
        key: z.string().min(1).max(200),
        // One minute floor (anything shorter is the Telnyx idempotency key's
        // job) up to one week, matching the drip/offer bounds elsewhere.
        minutes: z.number().int().min(1).max(10080)
      })
      .optional(),
    when: whenSchema.optional()
  }),
  // Text whoever the lead BELONGS to (e.g. forward a realtor.com reply relay):
  // the contact's owning employee when one is on record, else the business
  // owner. phoneVar (preferred) / nameVar locate the contact; both optional,
  // with neither resolvable the message still reaches the business owner.
  z.object({
    id: stepId,
    type: z.literal("notify_lead_owner"),
    message: z.string().min(1).max(1000),
    phoneVar: varName.optional(),
    nameVar: varName.optional(),
    /**
     * Who hears it when the lead has NO owner.
     *
     * Default (absent) is "owner": text the business owner, which is what this
     * step has always done. "team" instead alerts every active roster member
     * who can be team-broadcast, which excludes anyone whose row says
     * team_broadcast_enabled is false (on Amy's account that is Amy herself,
     * deliberately: an unowned lead needs a teammate to pick it up, and the
     * owner is the backstop rather than the audience).
     *
     * This is an ALERT, not an offer: nobody is asked to reply, no deadline
     * runs, and the flow does not wait. `route_to_team` with broadcastAll is
     * the offer-shaped alternative and a different thing.
     */
    unownedFallback: z.enum(["owner", "team"]).optional(),
    /**
     * Narrow a "team" alert to members carrying this tag
     * (ai_flow_team_members.tags), rendered as a template so it can come from
     * the lead itself: "{{vars.route_lead_type}}" sends a buyer alert to
     * whoever is tagged buyer.
     *
     * Matching is case-insensitive, and a filter that matches NOBODY falls
     * back to the whole eligible audience. Tags are free text with nothing
     * validating them, so a typo must cost noise rather than silence.
     */
    teamTagTemplate: z.string().min(1).max(200).optional(),
    /**
     * Attach the latest browse screenshot as MMS on the contact-owner text,
     * the team alert (`unownedFallback: "team"`), and the business-owner
     * fallback. International, alpha-sender, and email fallbacks stay text-only.
     */
    attachScreenshot: z.boolean().optional(),
    attachScreenshots: attachScreenshotsSchema.optional(),
    when: whenSchema.optional()
  }),
  z.object({
    id: stepId,
    type: z.literal("http_call"),
    label: z.string().min(1).max(80),
    method: z.enum(HTTP_METHODS).optional(),
    path: z.string().max(500).optional(),
    bodyTemplate: z.string().max(4000).optional(),
    saveAs: varName.optional(),
    when: whenSchema.optional()
  }),
  // Pause the run then continue. Exactly one mode (enforced in
  // validateDefinitionSemantics, a discriminatedUnion member can't hold a
  // superRefine): relative minutes, a next local wall-clock time, an ISO
  // date/datetime rendered from a template ("wake on {{vars.renewal_date}}"),
  // or a template datetime plus a signed offset ("2 hours before the
  // appointment": relativeToTemplate {{trigger.starts_at}}, offsetMinutes
  // -120). 43200 min = 30 days, generous, but bounded so a typo can't park
  // a run for years.
  z.object({
    id: stepId,
    type: z.literal("sleep"),
    minutes: z.number().int().min(1).max(43200).optional(),
    untilTime: hhmm.optional(),
    timezone: timezone.optional(),
    untilDateTemplate: z.string().min(1).max(300).optional(),
    relativeToTemplate: z.string().min(1).max(300).optional(),
    offsetMinutes: z.number().int().min(-43200).max(43200).optional(),
    when: whenSchema.optional()
  }),
  // Arithmetic on numbers and dates: left <operation> right → {{vars.saveAs}},
  // usable by later when/branch conditions (lead scoring, "renewal within 30
  // days"). Unparseable operands (or divide-by-zero) save the sentinel
  // "not_a_number" instead of failing the run.
  z.object({
    id: stepId,
    type: z.literal("math"),
    operation: z.enum(MATH_OPERATIONS),
    left: z.string().min(1).max(300),
    right: z.string().min(1).max(300).optional(),
    saveAs: varName,
    when: whenSchema.optional()
  }),
  // Search every calendar the business reads. "yes" means an upcoming
  // event matches the rendered email, phone, or name. The worker then
  // skips later lead-facing sends the same way a pre-send booking hit does.
  z.object({
    id: stepId,
    type: z.literal("check_calendar"),
    emailTemplate: z.string().min(1).max(300).optional(),
    phoneTemplate: z.string().min(1).max(300).optional(),
    nameTemplate: z.string().min(1).max(300).optional(),
    days: z.number().int().min(1).max(60).optional(),
    saveAs: varName,
    when: whenSchema.optional()
  }),
  // Park the run until the phone in phoneVar texts back (reply lands in
  // {{vars.<saveAs>}}, default reply_text) or timeoutMinutes elapses
  // ({{vars.<saveAs>}} = "no_reply" → the no-reply branch; a named sentinel
  // because when-conditions require non-empty values). The captured reply
  // skips remaining no_reply nudges. The coworker still answers unless the
  // flow set options.suppressDefaultReply (it will send the next customer
  // text itself).
  z.object({
    id: stepId,
    type: z.literal("wait_for_reply"),
    phoneVar: varName,
    saveAs: varName.optional(),
    timeoutMinutes: z.number().int().min(1).max(43200).optional(),
    // Dynamic timeout: a template rendering to whole minutes (e.g.
    // "{{vars.report_wait_minutes}}" produced by a math step). When it
    // renders to a positive number it wins; otherwise (empty, not_a_number)
    // the step falls back to timeoutMinutes / the 1440 default. Clamped to
    // the same 1..43200 range at run time.
    timeoutMinutesTemplate: z.string().min(1).max(300).optional(),
    when: whenSchema.optional()
  }),
  // One parked step that wakes for each touch on the business follow-up
  // schedule. "stored" (the default) reads business_configs. "inline" carries
  // the schedule on the step, for tests and generated flows.
  z.object({
    id: stepId,
    type: z.literal("follow_up_cadence"),
    source: z.enum(["stored", "inline"]).optional(),
    phoneVar: varName.optional(),
    emailVar: varName.optional(),
    nameVar: varName.optional(),
    cadence: z.unknown().optional(),
    when: whenSchema.optional()
  }),
  // Batch-flow outbound AI call: dial the phone in `toVar`, run the rendered
  // `personaTemplate` script on answer, then PARK the run (status
  // awaiting_call, same machinery as wait_for_reply) until the call ends. The
  // outcome lands in {{vars.<saveAs>}} (default "call_outcome"): transferred /
  // answered / no_answer / not_placed / failed, so later steps gate the next
  // follow-up attempt on it. With `transfer` configured, the AI texts the
  // transfer target the rendered preSmsTemplate pre-alert and warm-transfers
  // the live call to them once the callee confirms it's a good time. Budget is
  // enforced exactly like every outbound AI call (pre-dial probe +
  // authoritative post-dial reserve); a budget refusal defers and retries.
  // Cross-field rules (exactly one notify source; transfer needs exactly one
  // target) live in validateDefinitionSemantics.
  z.object({
    id: stepId,
    type: z.literal("place_ai_call"),
    /** Var holding the callee's phone (same scope rule as wait_for_reply.phoneVar). */
    toVar: varName,
    /**
     * Greeting/script template the AI opens the call with.
     *
     * 16000, not 2000: a real booking script (objections, privacy, voicemail)
     * does not fit in a greeting. The voice session is the only place that
     * script runs, so clipping it here meant the call could not follow it.
     */
    personaTemplate: z.string().min(1).max(16000),
    /**
     * What the AI already knows about the person (templated), injected into
     * the call prompt with a never-re-ask rule, so the AI doesn't ask for
     * details the flow already extracted.
     */
    contextTemplate: z.string().min(1).max(2000).optional(),
    /**
     * What to say when a machine picks up.
     *
     * Without this the AI hangs up the moment answering-machine detection
     * returns a verdict (which is what shipped with AMD in #1214: talking to a
     * recording wastes minutes, and half a conversation into a voicemail is
     * worse than none). With it, the worker waits for the outgoing greeting to
     * finish, speaks this once, and hangs up.
     *
     * Set it and the step's outcome reason becomes `voicemail_left` instead of
     * `voicemail_no_message`; the coarse outcome stays `no_answer` either way,
     * so a retry ladder written before voicemails existed keeps working.
     *
     * Keep it short and self-contained: nobody can ask it a question, it has
     * no turn-taking, and a long message gets cut off by the recording limit.
     */
    voicemailTemplate: z.string().min(1).max(600).optional(),
    /**
     * Short clause appended to the owner's call summary when this outbound
     * call reaches voicemail, which is the summary this product sends when
     * nobody live answered. Example: "and sent text" turns the outcome line
     * into "Outcome: reached voicemail, left the scripted message, and sent
     * text." The same clause is added when the message was not left, or is
     * still being left: those are no live answer too.
     *
     * The summary is sent at hangup, before any later step texts the lead, so
     * the clause is written as if that text follows. It is templated like the
     * other step text. It never goes to the AI (that is what contextTemplate
     * is for, and it is the wrong place). Absent leaves the summary unchanged
     * and does not send a second owner text. A ring-out never produces this
     * summary, because the bridge never attaches, so the clause cannot appear
     * there either.
     *
     * 1-200 characters. Keep that cap equal to the clip in
     * supabase/functions/_shared/voice_outbound.ts and vps/voice-bridge/src/intake.ts.
     */
    noAnswerSummaryNote: z.string().min(1).max(200).optional(),
    // Post-call summary recipient: exactly one of notifyE164 / notifyRef /
    // notifyOwner.
    notifyE164: e164.optional(),
    notifyRef: contactRefSchema.optional(),
    /**
     * Send the post-call summary to the business OWNER through the same
     * notification path `notify_owner` uses. Tenant-neutral (no phone or row
     * id baked in), which is what lets a curated starter template ship a call
     * step at all. Only the literal `true` is accepted: absence IS the off
     * state.
     */
    notifyOwner: z.literal(true).optional(),
    /**
     * Send the post-call summary and outcome texts to whoever the reach
     * ladder rings FIRST on this call (the resolved, post-rotation first
     * target). The fourth exactly-one summary recipient; requires
     * reachTeammate, because without a ladder there is no first target.
     * Only the literal `true` is accepted: absence IS the off state.
     */
    notifyFirstReachTarget: z.literal(true).optional(),
    /**
     * Copy the post-call summary to the contact's assigned agent
     * (contacts.owner_employee_id), when one is assigned, available, and
     * not already the primary recipient. A COPY, not a fifth notify
     * source: the exactly-one rule still counts only notifyE164 /
     * notifyRef / notifyOwner / notifyFirstReachTarget, and the owner
     * still always gets the summary. Only the literal `true` is accepted:
     * absence IS the off state.
     */
    copySummaryToAssignedAgent: z.literal(true).optional(),
    /**
     * Copy the post-call summary to one saved teammate too. A COPY like
     * copySummaryToAssignedAgent (the exactly-one rule ignores it), and
     * mutually exclusive with it: the call session has one copy slot.
     */
    alsoNotifyRef: contactRefSchema.optional(),
    transfer: z
      .object({
        // Exactly one of toE164 / toRef (validateDefinitionSemantics).
        toE164: e164.optional(),
        toRef: contactRefSchema.optional(),
        /** Pre-alert SMS texted to the transfer target as the transfer starts. */
        preSmsTemplate: z.string().min(1).max(1600).optional()
      })
      .optional(),
    /**
     * Second-leg warm transfer with a fallback ladder: the AI keeps the
     * callee talking on the A leg while it dials each teammate in order on
     * a SEPARATE B leg, so the callee never hears ringback and the AI is
     * still there to explain when nobody picks up. `transfer` (above) is
     * the classic single-target handoff that transfers the callee's own
     * leg; exactly one of the two may be set (validateDefinitionSemantics).
     * Targets are saved-roster refs only, never bare numbers: the ladder's
     * order is about WHO, and a number literal goes stale silently.
     */
    reachTeammate: z
      .object({
        /** Teammates to try, in order (e.g. Dave, then Amy). */
        refs: z.array(contactRefSchema).min(1).max(3),
        /** How long each teammate's phone rings before the next. Default 20. */
        ringSeconds: z.number().int().min(5).max(45).optional(),
        /** Pre-alert SMS texted to each target as their phone starts ringing. */
        preSmsTemplate: z.string().min(1).max(1600).optional(),
        /**
         * Round-robin the FIRST N refs: at dial time the worker reorders
         * only refs[0..N) among themselves, least-recently-rung-first
         * (ai_flow_team_members.last_reach_first_at), so two teammates take
         * turns ringing first while everyone past N keeps their authored
         * position (the last resort stays last). Rotated refs must be
         * employees, since the cursor lives on the roster row.
         */
        rotateFirst: z.number().int().min(2).max(3).optional(),
        /**
         * Ring the dialed contact's assigned agent FIRST, then the authored
         * refs: at dial time the worker rings the assigned agent first; if
         * they are already in refs they move to the front (dropping the
         * later copy), otherwise the worker prepends the contact's owning
         * employee (contacts.owner_employee_id, ACTIVE roster row with a
         * phone) to the ladder. With the flag on the ladder can be up to 4 rungs
         * (the assigned agent plus up to 3 authored refs), and the total
         * wait is rungs times ringSeconds, since each rung rings for
         * ringSeconds before the next one starts. Only the literal `true`
         * is accepted: absence IS the off state, and a contact with no
         * assigned agent leaves the ladder unchanged.
         */
        reachAssignedAgentFirst: z.literal(true).optional()
      })
      .optional(),
    /** Optional lead fields the AI captures during the call. */
    captureFields: z.array(z.string().min(1).max(60)).min(1).max(15).optional(),
    /**
     * Calling window for THIS step (see callWindowSchema). Absent means dial
     * whenever the step is reached, which is what a first-contact attempt
     * wants; a retry rung sets it so a redial cannot land overnight.
     */
    callWindow: callWindowSchema.optional(),
    /**
     * business_locations row this call belongs to. Its zone sits between
     * the contact and the business when the call window resolves.
     */
    locationId: z.string().uuid().optional(),
    /**
     * How long to hold the run parked waiting for this call's outcome, in
     * minutes. Only the LOST-WEBHOOK backstop is being tuned here: a call that
     * ends normally resumes the run on hangup, and a transferred one resumes
     * the moment the bridge connects. Lower it when a later step is
     * time-sensitive (a team offer waiting behind the call), since this is the
     * worst case that offer can be delayed by. Default 45.
     */
    waitMinutes: z.number().int().min(5).max(45).optional(),
    /** Outcome var name. Default "call_outcome". */
    saveAs: varName.optional(),
    when: whenSchema.optional()
  }),
  // Arm a short-lived "expect a live-transfer call" window: the worker upserts
  // the business's voice_expected_transfers row, and while it is unexpired and
  // unconsumed, telnyx-voice-inbound bridges any inbound call that matched NO
  // per-caller voice routing straight to the target (no AI conversation), then
  // consumes the window, one arming transfers exactly one call. Built for
  // referral services (e.g. Clever) whose concierges call from a rotating
  // number pool minutes after an SMS cue is confirmed. Exactly one of
  // toE164 / toRef (enforced in validateDefinitionSemantics).
  z.object({
    id: stepId,
    type: z.literal("arm_voice_transfer"),
    /** Destination the expected call is bridged to. */
    toE164: e164.optional(),
    /** Dynamic target: a saved employee/contact resolved at execution time. */
    toRef: contactRefSchema.optional(),
    /** How long the window stays armed. Default 20 minutes. */
    windowMinutes: z.number().int().min(1).max(120).optional(),
    /** Optional short greeting spoken to the caller before the bridge. */
    whisper: z.string().min(1).max(300).optional(),
    when: whenSchema.optional()
  }),
  // Brief the AI that is on a live call RIGHT NOW with what this run just
  // learned. Written onto the caller's in-progress AI session, which the voice
  // bridge polls: the model is told mid-conversation and acknowledges the
  // details rather than making the customer repeat them. A no-op (recorded,
  // never failed) when no call from `fromE164` is live: the flow usually runs
  // without one.
  z.object({
    id: stepId,
    type: z.literal("voice_brief"),
    /** The partner/customer line whose live call is briefed. */
    fromE164: e164,
    /** What the AI should now know. Rendered against run vars. */
    noteTemplate: z.string().min(1).max(1600),
    /** Only brief a call that started within this window. Default 30. */
    withinMinutes: z.number().int().min(1).max(120).optional(),
    when: whenSchema.optional()
  }),
  // Park until the AI's live call from `fromE164` hangs up, then continue with
  // whatever the AI captured on it (name/phone/address land in
  // {{vars.<capturePrefix><field>}}). Built for a referral partner that
  // withholds the customer's number until after the call, where the person on
  // the line is the only source for it and the follow-up cannot run until the
  // conversation is over.
  //
  // Not a park when nothing is live: an ENDED session inside the window still
  // hydrates (the call finished before the flow got here), and no session at
  // all just continues. `{{vars.<saveAs>}}` says which happened.
  z.object({
    id: stepId,
    type: z.literal("wait_for_call"),
    /** The partner line whose AI call this run waits on. */
    fromE164: e164,
    /** Only wait on a call that started within this window. Default 30. */
    withinMinutes: z.number().int().min(1).max(120).optional(),
    /** Give up after this long and continue with "no_call". Default 60. */
    timeoutMinutes: z.number().int().min(1).max(1440).optional(),
    /**
     * How long to wait for the call to START, when none is live yet.
     *
     * Default 0, which is the historical behavior: the step only ever attached
     * to a call that was ALREADY live at the instant it ran, so with no session
     * it returned "no_call" in zero seconds and `timeoutMinutes` (which is the
     * ceiling on waiting for a live call to END) never came into play.
     *
     * Keep this SHORT. Every minute here is a minute before the steps after it
     * run, so on a lead flow it delays telling the claimer they own the lead. A
     * partner that live-transfers does so within a minute or two of the alert
     * or not at all.
     */
    awaitStartMinutes: z.number().int().min(0).max(60).optional(),
    /**
     * Outcome var, always one of exactly two values: "answered" or "no_call"
     * (a timeout counts as no_call). Default "call_outcome".
     */
    saveAs: varName.optional(),
    /**
     * Namespace for the captured fields so they cannot collide with what the
     * portal produced: the AI's spoken phone lands in `<prefix>phone`, which the
     * flow can then compare against the partner's own value. Default "call_".
     */
    capturePrefix: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,20}$/)
      .optional(),
    /**
     * Also copy a captured field into the flow's own var, but ONLY when that var
     * is still empty (the email_extract.fillOnlyEmpty rule). The prefixed copies
     * above are for showing the team what the person said; this is for the one
     * var that has to drive a send: the contact record and the customer's intro
     * text need a single number, and the partner may never supply one.
     */
    backfill: z
      .array(
        z.object({
          /** Captured field name, e.g. "phone" (unprefixed). */
          from: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/),
          /** Flow var to fill when empty, e.g. "lead_phone". */
          to: varName
        })
      )
      .min(1)
      .max(10)
      .optional(),
    when: whenSchema.optional()
  }),
  // GHL-style Goal Event checkpoint: when a watched external milestone lands
  // for the run's lead (replied / appointment booked / tag added / claimed),
  // the run fast-forwards to this step and everything in between is skipped
  // (goal_jump), including a pending wait and a later send. "Skip if tagged
  // Signed up or booked" is one trunk goal AFTER those steps, watching
  // appointment_booked plus tag_added "Signed up" and tag_added "Booked".
  // Trunk-only and tag-required-for-tag_added are enforced in
  // validateDefinitionSemantics.
  z.object({
    id: stepId,
    type: z.literal("goal"),
    label: z.string().min(1).max(120),
    events: z
      .array(
        z.object({
          kind: z.enum(GOAL_EVENT_KINDS),
          tag: z.string().min(1).max(40).optional()
        })
      )
      .min(1)
      .max(MAX_GOAL_EVENTS),
    when: whenSchema.optional()
  }),
  z.object({
    id: stepId,
    type: z.literal("route_to_team"),
    offerTemplate: z.string().min(1).max(1600),
    responseMinutes: z.number().int().min(1).max(1440).optional(),
    ownerFallbackTemplate: z.string().min(1).max(1600),
    claimedNotifyTemplate: z.string().min(1).max(1600).optional(),
    // Email copy of the claim outcome, sent at CLAIM FINALIZATION (worker),
    // so it also covers LATE claims ("1" up to 24h after the window lapsed)
    // and "86" releases, which never replay post-route steps and therefore
    // can never be reported by a flow-authored send_email step. Bounded like
    // send_email.to (not strict .email()) so it can carry a {{vars.x}}
    // template; the planner validates the rendered address and degrades to
    // SMS-only when it is undeliverable.
    claimedNotifyEmail: z.string().min(3).max(320).optional(),
    agentName: z.string().min(1).max(120).optional(),
    // DYNAMIC pin: the name of an earlier-produced var whose VALUE (e.g. an
    // extracted "I want Gabby to have this" answer) is resolved against the
    // ACTIVE roster at execution time (exact full name, exact first name,
    // then unique case-insensitive prefix). Empty/"none" means un-pinned:
    // the step routes exactly as if no pin were set. A non-empty value that
    // matches nobody falls through to the owner fallback, never to an
    // unintended teammate. Mutually exclusive with agentName/agentRef/
    // agentNames/broadcastAll (validateDefinitionSemantics). Structural (a
    // var NAME, not prose), so it survives library scrubbing where static
    // agentName pins are dropped.
    agentNameVar: varName.optional(),
    // Pin the offer to a saved roster member by reference (employee source only;
    // mutually exclusive with agentName; enforced in validateDefinitionSemantics).
    agentRef: contactRefSchema.optional(),
    // BROADCAST mode: offer the lead to ALL of these roster members at once,
    // sharing one claim deadline, first "1" wins, a "2" retires just that
    // teammate, and when everyone passed (or the deadline lapsed) the lead
    // falls back to the owner. Mutually exclusive with agentName/agentRef
    // (validateDefinitionSemantics); duplicates rejected there too.
    agentNames: z.array(z.string().min(1).max(120)).min(2).max(10).optional(),
    // BROADCAST-ALL mode: offer EVERY active, available roster member at
    // once, the roster is resolved at EXECUTION time so the offer set never
    // desyncs as employees change (the worker caps the fan-out at the same
    // 10 recipients agentNames allows, rotation order). Mutually exclusive
    // with agentName/agentRef/agentNames (validateDefinitionSemantics).
    // Only the literal `true` is accepted: absence IS the off state.
    broadcastAll: z.literal(true).optional(),
    /**
     * Narrow a whole-roster offer (broadcastAll or unpinned rotation) to
     * members carrying this tag (ai_flow_team_members.tags), rendered as a
     * template so it can come from the lead itself: "{{vars.lead_type}}"
     * offers a seller lead only to the teammates who cover sellers.
     *
     * Same fail-safe as the `notify_lead_owner` team alert
     * (`_shared/team_broadcast.ts`): matching is case-insensitive, and a tag
     * that matches NOBODY offers the whole available roster rather than
     * nobody. Tags are free text with nothing validating them, so a typo must
     * cost noise rather than a lead that is offered to no one.
     *
     * Unpinned rotation also INFERS the type when this is omitted, from the
     * run vars and stored contact/run facts. A pin or named `agentNames` list
     * cannot carry this field: the author already said exactly who to offer.
     */
    teamTagTemplate: z.string().min(1).max(200).optional(),
    offerWindow: routeOfferWindowSchema.optional(),
    /**
     * business_locations row this offer belongs to. Its zone sits between
     * the team member and the business when the offer window resolves.
     */
    locationId: z.string().uuid().optional(),
    attachScreenshot: z.boolean().optional(),
    // Named screenshots per offer instead of only the latest. The
    // keep-for-owner text does not inherit this (see
    // ownerDirectAttachScreenshots).
    attachScreenshots: attachScreenshotsSchema.optional(),
    // Offer reply digits are universal, not per-flow options: "1" claims (live
    // or late; "1, <eta>" adds a timeframe), "2" passes ("2, <reason>" adds
    // why), "86" retroactively unclaims. The old claimTimeframeOption /
    // lateClaimOption fields were removed after every stored flow was migrated
    // off them (scripts/oneshot/simplify-claim-options.ts).
    //
    // First to claim (ON by default; set false to opt out): while the offer is
    // live with one teammate, any teammate it was offered EARLIER can still
    // take it with a bare "1", the lead needs a call right away, so whoever
    // can do it first wins. Only a bare "1" yanks; "1, <eta>" from outside the
    // sender's own window never preempts the active countdown.
    firstToClaim: z.boolean().optional(),
    // Keep-for-owner rule: when ownerDirectWhen matches on first entry (e.g.
    // price_band equals over_1m for $1M+ leads), the lead is NEVER offered to
    // the team, the owner is texted ownerDirectTemplate instead and
    // claimed_agent is set to "none" so claim-gated later steps skip. The two
    // fields are both-or-neither (validateDefinitionSemantics).
    ownerDirectWhen: whenSchema.optional(),
    ownerDirectTemplate: z.string().min(1).max(1600).optional(),
    // Keep-for-owner nudges: after the ownerDirect alert, the run parks and
    // the owner gets an ALL-CAPS reminder at 10 minutes and a final one at
    // 30 minutes unless they reply "1" (which acks and stops the nudges).
    // Only meaningful alongside ownerDirectWhen (validateDefinitionSemantics).
    ownerDirectNudges: z.boolean().optional(),
    // Opt-in named screenshots on the keep-for-owner text only. Absent
    // keeps it text-only. Only meaningful alongside ownerDirectWhen
    // (validateDefinitionSemantics).
    ownerDirectAttachScreenshots: attachScreenshotsSchema.optional(),
    // Owner-first routing for repeat leads: when the lead's contact already
    // has an owning employee, offer them first, then the normal cascade.
    preferContactOwner: z.boolean().optional(),
    // Reminder ladder before the owner inherits an unclaimed lead. Without
    // it, a lapsed offer goes to the owner immediately. With it, the SAME
    // offerees are nudged `rounds` more times, `intervalMinutes` apart, and
    // the owner fallback fires one interval after the last round. The team is
    // who should work the lead; the owner is the backstop, not the second
    // rung. Reminder copy is generated (compact by design: re-sending a
    // 1,500-character lead blob three more times would quadruple the
    // messaging cost of an unclaimed lead), with `detailsTemplate` carrying
    // whatever context the flow wants repeated.
    unclaimedReminders: z
      .object({
        rounds: z.number().int().min(1).max(5),
        intervalMinutes: z.number().int().min(5).max(240),
        detailsTemplate: z.string().min(1).max(600).optional()
      })
      .optional(),
    // Include what the LEAD has already said (their inbound texts, and their
    // own words from recent calls read live off the transcript turns) in the
    // team-facing messages: a short excerpt on each offer, and a fuller one
    // texted to whoever claims it. Without this a teammate sees structured
    // fields and a status label like "spoke with them", never the ask the AI
    // already agreed to on their behalf. Off by default: each excerpt costs
    // SMS segments on every offer, so it is a per-step decision.
    shareContactHistory: z.boolean().optional(),
    when: whenSchema.optional()
  }),
  z.object({
    id: stepId,
    type: z.literal("warm_call"),
    /** Var holding the lead's phone. No number: the step records no_phone and continues. */
    phoneVar: varName,
    /** Var holding the lead's name. Used for the offer and the missed-call text. */
    nameVar: varName.optional(),
    /**
     * Owner offer SMS, without the [AiFlow] prefix the send path adds.
     * Blank uses "Reply 1 and I'll call you, then connect {first}."
     */
    offerTemplate: z.string().min(1).max(1600).optional(),
    /** Minutes the owner has to reply "1". Default 5. */
    responseMinutes: z.number().int().min(1).max(1440).optional(),
    /** Outcome var. Default warm_call_outcome. Companion `<saveAs>_continue` is always produced. */
    saveAs: varName.optional(),
    when: whenSchema.optional()
  }),
  z
    .object({
      id: stepId,
      type: z.literal("browse_action"),
      // The page to open: a fixed url, a urlVar an earlier step produced, or
      // both (urlVar wins when set, url is the fallback). At least one is
      // required (refined below). A url-only step needs no earlier URL
      // producer, which is what lets a schedule-triggered sweep open a fixed
      // portal page.
      url: browseUrlSchema.optional(),
      urlVar: varName.optional(),
      auth: browseAuthSchema.optional(),
      actions: z.array(browseActionItemSchema).min(1).max(15),
      // Optional same-pass extraction: pull these fields from the page text AFTER
      // the actions run (e.g. accept a lead then read its name/phone/email in one
      // credentialed session). Produces {{vars.<field>}} like browse_extract.
      fields: z.array(extractFieldSchema).min(1).max(MAX_EXTRACT_FIELDS).optional(),
      screenshot: z.boolean().optional(),
      // Publish the shot under a name for a later attachScreenshots list.
      // Implies screenshot; incompatible with forEachLink like screenshot.
      screenshotName: screenshotNameSchema.optional(),
      // A failure of this browser step records a skip and the run continues.
      continueOnFailure: z.boolean().optional(),
      // Persist this step's final URL keyed by the (normalized) phone in this var,
      // so a later run for the same person can recall it via a recall_url step.
      rememberUrlKeyedByVar: varName.optional(),
      // Loop-over-list: a CSS selector for link rows on the landing page. The render
      // service visits each match's href and runs `actions` on every one. Per-item,
      // so it's incompatible with fields/screenshot/rememberUrlKeyedByVar (enforced
      // in validateDefinitionSemantics).
      forEachLink: z.string().min(1).max(200).optional(),
      // Restrict the forEachLink loop to rows whose text contains one of the names
      // in this earlier-produced var (split on commas/newlines/semicolons). Only
      // valid alongside forEachLink (enforced in validateDefinitionSemantics).
      forEachLinkMatchVar: varName.optional(),
      // Restrict the forEachLink loop to rows whose row/container text
      // contains one of these static marker phrases (any one match counts).
      // This is how a sweep points at a mixed-state list (Clever's CRM page
      // lists every active deal) and acts only on rows marked as awaiting an
      // update, whatever their due date, instead of a due-date tab that
      // hides deals due more than a week out. Only valid alongside
      // forEachLink (enforced in validateDefinitionSemantics).
      forEachLinkMatchText: z
        .array(z.string().trim().min(2).max(80))
        .min(1)
        .max(5)
        .optional(),
      // Pre-loop actions for a forEachLink sweep: run once on the landing page,
      // after it settles and before the list is collected (e.g. click_text
      // "This week" to reveal the tab holding the rows). Only valid alongside
      // forEachLink (enforced in validateDefinitionSemantics).
      forEachSetupActions: z.array(browseActionItemSchema).min(1).max(15).optional(),
      // Terminal-state guard: when an action fails AND the page contains this
      // marker text (case-insensitive), the goal is already met (e.g. a lead
      // another agent already claimed) so the run ENDS gracefully; the step is
      // recorded "skipped" and the run finishes as done; instead of failing.
      skipWhenText: markerTextSchema.optional(),
      // Already-satisfied guard. Same trigger as skipWhenText (an action failed
      // and the failure page carries this marker) but the OPPOSITE conclusion
      // about the rest of the run:
      //   skipWhenText     "there is nothing left to do ANYWHERE" -> run ends
      //   continueWhenText "THIS STEP's goal is met, later steps still matter"
      //                    -> step recorded "skipped", run CARRIES ON
      // The distinction is not academic. A lead-accept step whose wizard finished
      // but whose last click timed out has already accepted the lead: ending the
      // run there loses the filing, the owner email and the teammate hand-off for
      // a lead we now own (Amy / Clever, Aug 4 2026). Pointing this at a fragment
      // of the post-accept confirmation also makes such a step idempotent, so the
      // flow can be safely re-run for the same lead.
      // skipWhenText is evaluated FIRST and wins when both markers match.
      continueWhenText: markerTextSchema.optional(),
      // Soft-fail: when an action fails with "no matching control on the page"
      // AFTER the render service's appear wait, skip this step and keep the rest
      // of the run going. Distinct from continueWhenText, which needs a success
      // phrase on the failure page. HomeLight's post-claim "Call me again" is
      // the case: the overlay / a broken page / a copy change leaves no button
      // and no "We're calling you", and dead-lettering there drops seller intro
      // and the late ladder. Not the same as optional click_text: that would
      // skip before waiting, which is the hydration-lag bug CLICK_TEXT_APPEAR_MS
      // exists to stop. This flag is consulted only after that wait, and only
      // for the missing-control error (other failures stay loud).
      continueWhenMissingControl: z.boolean().optional(),
      // Optional var written as "missing" when continueWhenMissingControl fires,
      // so a later when can skip the follow-up wait or text the owner. Only
      // valid alongside the flag (validateDefinitionSemantics).
      missingControlSaveAs: varName.optional(),
      // Postcondition: after every action completed, the page's VISIBLE text must
      // show this marker (case-insensitive) within the render service's expect
      // window, or the step fails exactly like an action failure (failure shots,
      // then skipWhenText/continueWhenText classification). Exists because a
      // dispatched click is not an applied click: on 2026-08-16 Amy's HomeLight
      // claim button was really clicked (actionsCompleted: 1) and HomeLight's
      // backend never registered the claim; the page state ("We're calling you
      // at") is the only honest signal the action DID something. Incompatible
      // with forEachLink (no single after-page in a loop; enforced in
      // validateDefinitionSemantics).
      expectText: z.string().min(1).max(200).optional(),
      // Blank-parse guard: when EVERY named field is blank (or "none") after the
      // extraction is merged into the run vars, the step fails and the owner and
      // team are paged with the lead link, instead of the flow working a lead
      // with no name, phone, email or address. Each name must be one of this
      // step's `fields` (validateDefinitionSemantics).
      failWhenBlank: z.array(varName).min(1).max(10).optional(),
      when: whenSchema.optional()
    })
    .refine((s) => s.url !== undefined || s.urlVar !== undefined, {
      message: "browse_action needs a url or a urlVar"
    }),
  // Recall a URL a PRIOR run persisted (browse_action.rememberUrlKeyedByVar) for
  // the same person into {{vars.<saveAs>}}. Keys come from the inbound group
  // participants and/or vars naming phone numbers. Saves "" on a miss.
  z.object({
    id: stepId,
    type: z.literal("recall_url"),
    keyFromTrigger: z.literal("participants").optional(),
    keyVars: z.array(varName).max(10).optional(),
    saveAs: varName,
    when: whenSchema.optional()
  }),
  // Create/enrich a customer profile from vars an earlier step produced: the
  // phone (phoneVar) keys the record; name/email fill it in. Lets an extracting
  // flow build the contact even when it never texts the lead. No templates.
  z.object({
    id: stepId,
    type: z.literal("upsert_customer"),
    phoneVar: varName,
    nameVar: varName.optional(),
    emailVar: varName.optional(),
    /**
     * Var holding the lead's language ("en" / "es"; anything else is ignored),
     * e.g. an extract_text field for "she speaks Spanish". Stored as a
     * DETECTED language, never an owner override, so the lead's own replies
     * can still correct a wrong guess. Either way the step refreshes
     * {{vars.contact_language}} with the contact's effective language.
     */
    languageVar: varName.optional(),
    when: whenSchema.optional()
  }),
  // Add a row to one of the business's custom tables. `values` maps a column
  // (by its field id, or the label the author saw in the table picker) to a
  // template rendered at plan time. `upsertKeyField` names the column that
  // identifies the row on redelivery: when set, a redelivery updates the row
  // the first attempt wrote instead of inserting a duplicate. `contactPhoneVar`
  // names a var holding the lead's phone; on a contact-linked table the row is
  // linked to that contact. `saveAs` writes the new (or updated) row id into a
  // var for later steps. The "at least one mapped column" and "upsert key must
  // name a mapped column" rules live in validateDefinitionSemantics, not a
  // .refine() here (zod v4 has no .min() on z.record, and a refine would wrap
  // the member so the step-field parity test's shape introspection breaks).
  z.object({
    id: stepId,
    type: z.literal("add_table_row"),
    tableId: z.string().uuid(),
    tableName: z.string().min(1).max(200).optional(),
    values: z.record(z.string(), z.string().min(1).max(2000)),
    upsertKeyField: z.string().min(1).max(200).optional(),
    contactPhoneVar: varName.optional(),
    saveAs: varName.optional(),
    when: whenSchema.optional()
  }),
  // Generate an AI image from a prompt template and save a signed URL to the
  // stored image as {{vars.<saveAs>}}, consumable by a later send_sms
  // (mediaUrlVar → MMS) or embedded in a send_email body. Metered into the
  // shared AI budget at the flat per-image price; hard-refused when the
  // budget is exhausted. AiFlow runs are exempt from the conversational
  // 3-per-session limit (flows are owner-authored and explicitly enabled).
  z.object({
    id: stepId,
    type: z.literal("generate_image"),
    promptTemplate: z.string().min(1).max(2000),
    /**
     * Optional source image to EDIT instead of generating from scratch:
     * a template resolving to {{trigger.image}} (the photo attached to the
     * triggering MMS/email) or an earlier step's image var. Renders empty →
     * the step generates from scratch; renders to an unusable reference →
     * the step fails (silently ignoring the owner's source image would be
     * worse). The worker only fetches platform-controlled sources (own
     * storage buckets + Telnyx media CDN), never arbitrary URLs.
     */
    inputImageTemplate: z.string().min(1).max(500).optional(),
    saveAs: varName,
    when: whenSchema.optional()
  }),
  // Run a saved Agent (a reusable instruction set from /dashboard/agents)
  // against flow content: either the rendered `input` template (text) or a
  // DOCUMENT (`documentTemplate`, an email-attachments:<path> /
  // business-docs:<id> ref, default {{trigger.document}}) is handed to the
  // agent's instructions on central Gemini and the produced artifact lands
  // in {{vars.<saveAs>}} for later steps (send_email body, notify_owner,
  // extract_text, ...). Exactly one of input/documentTemplate (enforced in
  // validateDefinitionSemantics). `saveDocument` additionally files the
  // artifact into Business Documents (staff-only audience, an automated
  // run must never widen output to customer channels). Metered into the
  // shared AI budget. The write-time validator (validateRunAgentSteps)
  // checks the agent exists and is enabled; the runtime re-checks at
  // execution.
  z.object({
    id: stepId,
    type: z.literal("run_agent"),
    /** business_agents row id (picked in the builder / bound by AI-assist). */
    agentId: z.string().uuid(),
    /** Editor display hint captured when the agent was picked. */
    agentName: z.string().min(1).max(120).optional(),
    /** Template rendered into the agent's input (e.g. "{{trigger.windowText}}"). */
    input: z.string().min(1).max(8000).optional(),
    /**
     * Template resolving to a document ref the agent runs on instead of
     * text, usually {{trigger.document}} (the triggering email's PDF/text
     * attachment); a trigger with no document SKIPS the step gracefully.
     */
    documentTemplate: z.string().min(1).max(300).optional(),
    /** File the artifact into Business Documents (title template). */
    saveDocument: z
      .object({
        titleTemplate: z.string().min(1).max(200)
      })
      .optional(),
    /** The artifact lands in {{vars.<saveAs>}}. */
    saveAs: varName,
    when: whenSchema.optional()
  }),
  // Classify a message into exactly one author-defined category (or the
  // reserved "unclear" fallback) so branches fork on MEANING. Values are
  // var-name-shaped tokens so when/branch conditions match them exactly;
  // "unclear" is reserved for the fallback and can't be an authored value
  // (enforced in validateDefinitionSemantics).
  z.object({
    id: stepId,
    type: z.literal("classify"),
    textVar: varName.optional(),
    question: z.string().min(1).max(300).optional(),
    categories: z
      .array(
        z.object({
          value: varName,
          description: z.string().min(1).max(200).optional()
        })
      )
      .min(2)
      .max(12),
    saveAs: varName,
    when: whenSchema.optional()
  }),
  // Maintain the contact's lead-state tags from a flow: removals apply before
  // additions ("removeTags New Lead, addTags Contacted" = one status change).
  // At least one of addTags/removeTags is required (validateDefinitionSemantics,
  // a discriminatedUnion member can't hold a refine). Tag strings mirror the
  // dashboard limits (40 chars, 25 per list).
  z.object({
    id: stepId,
    type: z.literal("update_contact"),
    phoneVar: varName,
    // Fallback identity when the lead has no usable phone: the var holding
    // their email. The contact is keyed by that address, which is the only way
    // an email-only lead can carry a tag (and so the only way a tag-triggered
    // cadence reaches them). Ignored when phoneVar resolves to a number.
    emailVar: varName.optional(),
    addTags: z.array(z.string().min(1).max(40)).min(1).max(25).optional(),
    removeTags: z.array(z.string().min(1).max(40)).min(1).max(25).optional(),
    // Context for whatever the tag change sets in motion: rendered and carried
    // as the tag_changed event's `note:` line ({{trigger.note}} in the
    // triggered flow). This is how a tagger explains ITSELF to the flow the
    // tag starts, e.g. "auto_first_contact: the AI already called and texted"
    // lets a follow-up cadence skip the immediate call a manual tag warrants.
    noteTemplate: z.string().min(1).max(300).optional(),
    when: whenSchema.optional()
  }),
  // ── Voice steps (real-time call routing; see VOICE_STEP_TYPES) ──
  // Ring a human and wait for them to answer. The voice webhook warm-transfers
  // the live caller to `toE164` and rings for `ringSeconds`; on no-answer it
  // advances to the next ring_handoff, then the voice_ai_intake (if any). Order
  // in `steps` is the ring order.
  z.object({
    id: stepId,
    type: z.literal("ring_handoff"),
    // Exactly one of toE164 / toRef supplies the number to ring (enforced in
    // validateVoiceFlow; a discriminatedUnion member can't hold a refine).
    toE164: e164.optional(),
    // Dynamic dial target: a saved employee/contact whose CURRENT number is
    // resolved just before the voice flow compiles (resolve-before-compile).
    toRef: contactRefSchema.optional(),
    ringSeconds: z.number().int().min(5).max(120).optional(),
    when: whenSchema.optional()
  }),
  // AI takeover after every ring_handoff missed: a human presses 1 to hand the
  // live caller to the AI worker, which captures the lead and texts a summary
  // (+ transcript) to `notifyE164`. At most one per flow, and it must come AFTER
  // the ring_handoff steps (enforced in validateVoiceFlow).
  //
  // With `answerFirst` the order INVERTS at runtime: the AI answers the call
  // itself and the ring_handoff steps above become the fallback for when it
  // cannot (no voice budget, unhealthy bridge, refused DTMF). Built for partner
  // lines that call the moment a lead lands, where a referral is won by
  // accepting on the call rather than by a human picking up.
  z.object({
    id: stepId,
    type: z.literal("voice_ai_intake"),
    // Exactly one of notifyE164 / notifyRef (enforced in validateVoiceFlow).
    notifyE164: e164.optional(),
    // Dynamic summary recipient (saved employee/contact, resolved live).
    notifyRef: contactRefSchema.optional(),
    // SECOND recipient of the same post-call summary (e.g. the lead details go
    // to the agent working it and a copy to the owner). At most one source, and
    // never required: the primary notify covers the historical single-recipient
    // behavior. Enforced in validateVoiceFlow.
    alsoNotifyE164: e164.optional(),
    alsoNotifyRef: contactRefSchema.optional(),
    persona: z.string().min(1).max(500).optional(),
    captureFields: z.array(z.string().min(1).max(60)).min(1).max(15).optional(),
    // AI-first: answer immediately instead of ringing humans, who become the
    // fallback. Only the literal `true` is accepted: absence IS the off state.
    answerFirst: z.literal(true).optional(),
    // IVR accept sequence pressed after answering, in order: each digit is sent
    // `afterSeconds` after the previous action, so an announcement can finish
    // before the press lands. Only meaningful with answerFirst.
    acceptDigits: z
      .array(
        z.object({
          digit: z.string().regex(/^[0-9*#]$/, 'must be a single DTMF digit (0-9, * or #)'),
          afterSeconds: z.number().int().min(0).max(8).optional()
        })
      )
      .min(1)
      .max(5)
      .optional(),
    // Pause between the last accept digit and attaching the AI media, so a
    // partner that dials the customer after acceptance has time to connect them
    // (otherwise the AI greets hold music). Only meaningful with answerFirst.
    mediaStartSeconds: z.number().int().min(0).max(8).optional(),
    // Press the accept digit WHEN THE RECORDING ASKS, instead of on a timer.
    // Media attaches immediately so the AI hears the announcement, it stays
    // silent until it is asked to accept, and it presses `digit` through the
    // bridge's press_digits tool. `fallbackSeconds` is the backstop blind press
    // for a cue it never recognizes.
    //
    // This moves the press out of the answer webhook entirely, so it is exempt
    // from AI_FIRST_MAX_DELAY_SECONDS and cannot be combined with the timed
    // acceptDigits/mediaStartSeconds sequence. Only meaningful with answerFirst.
    acceptOnPrompt: z
      .object({
        digit: z.string().regex(/^[0-9*#]$/, "must be a single DTMF digit (0-9, * or #)"),
        fallbackSeconds: z.number().int().min(3).max(60).optional()
      })
      .optional(),
    // Text identifying the partner's alert SMS (e.g. "HomeLight Referral"): the
    // newest inbound text containing it becomes the AI's pre-call brief. The
    // alert arrives from a different number than the call and only seconds
    // earlier, so this is the only lead detail available when the AI picks up.
    // Only meaningful with answerFirst.
    briefFromSmsContaining: z.string().min(2).max(200).optional(),
    // AI-first warm forward: while the AI holds the caller, the bridge dials
    // each teammate IN ORDER on a fresh B leg and bridges the first who
    // genuinely answers (the place_ai_call reach ladder). Nobody answers =>
    // the AI keeps screening and the summary goes out as usual. Saved-roster
    // refs only, never bare numbers. Only meaningful with answerFirst.
    reachTeammate: z
      .object({
        refs: z.array(contactRefSchema).min(1).max(3),
        ringSeconds: z.number().int().min(5).max(45).optional()
      })
      .optional(),
    when: whenSchema.optional()
  }),
  // Live transfer (e.g. a known partner line that should connect straight to
  // a person, bypassing the AI). The caller is rung through the same
  // ring ladder as ring_handoff: ordered targets, each with its own ring
  // window (default 20s), premium AMD, and a next-target path, so a carrier
  // voicemail pickup never reads as a human answer. Optional `whisper` is
  // spoken to the caller before the first ring. A voice_transfer flow has
  // exactly one step and no ring_handoff/voice_ai_intake (enforced in
  // validateVoiceFlow).
  z.object({
    id: stepId,
    type: z.literal("voice_transfer"),
    // Exactly one of toE164 / toRef, OR a non-empty targets list (enforced in
    // validateVoiceFlow; a single target and a list never mix).
    toE164: e164.optional(),
    // Dynamic transfer target (saved employee/contact, resolved live).
    toRef: contactRefSchema.optional(),
    // Ordered ring ladder: each target is rung in order until one answers.
    // A target carries exactly one of toE164 / toRef, plus an optional
    // per-target ringSeconds (default 20).
    targets: z
      .array(
        z.object({
          toE164: e164.optional(),
          toRef: contactRefSchema.optional(),
          ringSeconds: z.number().int().min(5).max(120).optional()
        })
      )
      .optional(),
    // Ring window for the single-target form (default 20).
    ringSeconds: z.number().int().min(5).max(120).optional(),
    whisper: z.string().min(1).max(300).optional(),
    // Missed-callback at the end of the ladder (spoken "we will call you
    // right back" + a missed text to every target). Default-on; set false
    // to opt a step out.
    missedCallback: z.boolean().optional(),
    when: whenSchema.optional()
  }),
  // Outbound origination: place a call and, when the callee answers, let the AI
  // bridge talk to them (mirrors voice_ai_intake but on a dialed-out leg). The
  // origination edge function reserves voice budget BEFORE the AI media attaches
  // (so an over-budget account can't place AI calls) and texts the captured
  // summary + transcript to `notifyE164`. `toE164` is the default callee; the
  // "Place call" entry point may override it per call. Only valid as the single
  // step of an outbound voice flow (enforced in validateVoiceFlow).
  z.object({
    id: stepId,
    type: z.literal("outbound_call"),
    // Default callee: at most one of toE164 / toRef (both optional; the
    // "Place call" entry point may supply the callee per call).
    toE164: e164.optional(),
    toRef: contactRefSchema.optional(),
    // Exactly one of notifyE164 / notifyRef (enforced in validateVoiceFlow).
    notifyE164: e164.optional(),
    notifyRef: contactRefSchema.optional(),
    persona: z.string().min(1).max(500).optional(),
    captureFields: z.array(z.string().min(1).max(60)).min(1).max(15).optional(),
    when: whenSchema.optional()
  })
] as const;

/** The non-branch step union, everything the flat (pre-branch) engine ran. */
const nonBranchStepSchema = z.discriminatedUnion("type", [...nonBranchStepMembers]);

export type StepCondition = z.infer<typeof whenSchema>;
type NonBranchStep = z.infer<typeof nonBranchStepSchema>;

/**
 * Branch types are declared BY HAND (mirroring the runtime types in
 * supabase/functions/_shared/ai_flows/types.ts) because they reference the
 * full step union recursively, TypeScript cannot infer a type that circularly
 * references itself through zod's generics, so the schema below is checked
 * against these declarations via the annotated lazy indirection instead.
 */
export type BranchArm = {
  /** Stable id (unique within the branch step) recorded as the chosen arm. */
  id: string;
  /** Display label, e.g. "Auto" / "Home" / "They replied". */
  label: string;
  /** Same shape as a per-step `when` guard, evaluated against run vars. */
  condition: StepCondition;
  steps: FlowStep[];
};

/**
 * Multi-way branch (GHL-style If/Else): arms are evaluated top to bottom
 * against run vars, the FIRST match wins, and no match runs the `else` steps.
 * Nesting/total-step caps and arm-id uniqueness live in
 * validateDefinitionSemantics (they need the whole tree). A `when` guard on
 * the branch itself skips the WHOLE branch (choice never recorded, so every
 * arm and the else are skipped as branch_not_taken).
 */
export type BranchStep = {
  id: string;
  type: "branch";
  question: string;
  branches: BranchArm[];
  else: FlowStep[];
  when?: StepCondition;
};

export type FlowStep = NonBranchStep | BranchStep;

/** Lazy, explicitly-typed recursion point: a nested step list inside a branch. */
const nestedStepListSchema: z.ZodType<FlowStep[]> = z.lazy(() => z.array(stepSchema).max(30));

const branchArmSchema: z.ZodType<BranchArm> = z.object({
  id: stepId,
  label: z.string().min(1).max(80),
  condition: whenSchema,
  steps: nestedStepListSchema
});

const branchStepSchema = z.object({
  id: stepId,
  type: z.literal("branch"),
  question: z.string().min(1).max(200),
  branches: z.array(branchArmSchema).min(1).max(MAX_BRANCH_ARMS),
  else: nestedStepListSchema,
  when: whenSchema.optional()
});

const stepSchema: z.ZodType<FlowStep> = z.discriminatedUnion("type", [
  ...nonBranchStepMembers,
  branchStepSchema
]);

export const aiFlowDefinitionSchema = z.object({
  version: z.literal(1),
  trigger: triggerSchema,
  // Additional triggers (OR semantics): the flow starts when ANY of
  // [trigger, ...triggers] fires. Capped at 4 extras (5 total). Voice is
  // excluded from the set (single-trigger; enforced in semantics).
  triggers: z.array(triggerSchema).max(4).optional(),
  // Raised 25 -> 30 on 2026-08-07: the fleet reached the old cap for real
  // (HomeLight Referral sits at exactly 25 trunk steps, and adding the
  // seller call ladder to ReferralExchange Lead needs 26). Still a sanity
  // cap, not a promise: keep flows as small as their job allows.
  steps: z.array(stepSchema).min(1).max(30),
  timeWindow: flowTimeWindowSchema.optional(),
  // Drip pacing for bulk enqueues: consecutive runs start at least
  // intervalMinutes apart (earliest_claim_at stagger at enqueue time).
  drip: z
    .object({
      intervalMinutes: z.number().int().min(1).max(1440)
    })
    .optional(),
  options: z
    .object({
      // When true, an inbound SMS that fires this flow, or that a parked
      // wait_for_reply of this flow captures, does not also get the coworker
      // reply. Leave off on a silence-nudge cadence so a lead who texts back
      // is handed to the coworker.
      suppressDefaultReply: z.boolean().optional(),
      // Per-flow opt-in: capture a screenshot on every browse step (and a
      // before/at-failure pair when a browse_action breaks) for the run
      // "investigate" view. Default off so most flows pay no extra latency.
      captureStepScreenshots: z.boolean().optional(),
      // off: no extra captures. screens: the per-step screenshot above.
      // max: a before and after shot plus page source for every browser
      // action. Only a verified platform admin can set max. The server
      // stamps debugMaxUntil and the worker stops max captures after it.
      debugLevel: z.enum(["off", "screens", "max"]).optional(),
      debugMaxUntil: z.string().max(40).optional(),
      // GHL "stop on response": an inbound SMS from the lead cancels their
      // pending runs of this flow (the run whose wait_for_reply consumed the
      // reply is exempt). Default off.
      stopOnResponse: z.boolean().optional(),
      // GHL "pause on response": an inbound SMS or email from the lead
      // pauses their pending runs of this flow for `days` days, then the
      // sequence resumes at the next pending step (no resends, no restart).
      // A reply during the pause extends it. Only signup/conversion (a goal
      // jump), STOP/opt-out, or DNC ends the sequence. Never combine with
      // stopOnResponse or with a goal step watching "replied". Default off.
      pauseOnResponse: z
        .object({
          days: z.number().int().min(1).max(30)
        })
        .optional(),
      // GHL "allow re-entry": explicitly false blocks enrolling a contact
      // who already has a run of this flow. Default (undefined) = allowed.
      allowReentry: z.boolean().optional(),
      /**
       * Booking precheck opt-out: when EXPLICITLY false, the worker skips
       * the pre-send booking check entirely for this flow, no precheck
       * call, no jump to the appointment_booked goal, no already_booked
       * skip. Default (undefined/true) = the check runs, today's behavior.
       * Set false for flows whose audience is already booked on purpose,
       * a Black Friday send to current clients, where the booking is the
       * reason they are in the flow, not a reason to skip them.
       */
      skipIfBooked: z.boolean().optional(),
      /**
       * Booking link click check before mark Inactive: when EXPLICITLY
       * false, the worker skips the recent booking link check entirely
       * for this flow, a lead who tapped a booking link is still tagged
       * Inactive and still gets the cold lead alert. Default
       * (undefined/true) = the check runs: a tracked booking link tap
       * in the last 3 days skips the Inactive tag, alerts the owner
       * that the lead opened the calendar but did not book, and sends
       * the lead the booking link once more. Set false for flows whose
       * Inactive tag is load-bearing for a downstream system that must
       * see every non-reply, even an engaged one.
       */
      checkBookingLinkBeforeInactive: z.boolean().optional(),
      // Post-extraction lead dedupe: when true, a run whose extracted lead
      // identity (vars.lead_phone / vars.lead_email, contact-expanded) plus
      // property (vars.lead_address, when both runs have one) matches an
      // earlier non-failed run of this flow is canceled BEFORE its first
      // communication step. Complements allowReentry, which keys on the
      // trigger SENDER and can't see relay texts (e.g. realtor.com's
      // notifications arrive with an empty/shared sender). Default off.
      dedupeLeadRuns: z.boolean().optional(),
      /**
       * Dedupe on the value of ONE extracted var instead of the lead's person
       * keys, for sources that identify a lead before they hand over a phone
       * or email.
       *
       * `dedupeLeadRuns` alone cannot help there: it bails when the run has
       * neither phone nor email, and a flow that reads those from a portal
       * page reaches its first comm step before it has them. HomeLight is the
       * case (Aug 11 2026): the same alert text arrived twice as two inbound
       * events six seconds apart, both runs texted the same teammate, and both
       * parked waiting on a reply. Its referral link is unique per lead and is
       * extracted at step 0, which makes it the identity the person keys are
       * not yet able to be.
       *
       * A match on this var is DECISIVE (no address comparison): the same
       * referral link is the same referral. Needs dedupeLeadRuns to be on.
       */
      dedupeLeadRunsByVar: varName.optional(),
      /**
       * Dedupe on several extracted vars together, inside a window. HomeLight
       * sends the same referral as several hmlt.co links (Gail D., Sep 24
       * 2026, four links). The link var cannot see that they are one lead.
       * First name + price + city can. A match cancels the later run before
       * its first text. Needs the vars to be filled before that text, which
       * the alert extract does. Failed and canceled runs do not count.
       */
      dedupeLeadRunsByFields: z.array(varName).min(1).max(4).optional(),
      /** How far back a dedupeLeadRunsByFields match looks. Default 12 hours. */
      dedupeLeadRunsWindowMinutes: z.number().int().min(1).max(10080).optional(),
      /**
       * When true, a team offer, a lead intro, and any other outward text
       * whose body already went out for this referral (this run or an
       * earlier one inside the dedupe window) is skipped. A resume of the
       * step that sent it is not a second send.
       */
      idempotentLeadMessages: z.boolean().optional(),
      /**
       * When true, a dead-lettered run pages the owner with the lead details
       * captured so far, even when the trigger is an SMS alert (the generic
       * failure page only covers email and webhook, and it is opt-in).
       * HomeLight run 51ffe613 failed on the claim click and nobody was told.
       */
      alertOnRunFailure: z.boolean().optional(),
      // Owner opt-in for the texting coworker's start_aiflow_for_contact
      // tool: when true, the SMS model may enroll the CURRENT texter into
      // this flow. Default off, the customer-facing surface stays barred
      // from every flow the owner has not explicitly flagged.
      agentInvocable: z.boolean().optional(),
      // Voice warm-handoff flows only: frame every alert text this flow
      // sends (the missed/answered warm-transfer notices and the AI intake
      // summary) in a row of asterisks, the same framing the $1M+
      // keep-for-owner alert uses, so a live transfer stands out from
      // routine texts. Message bodies are unchanged. Default off.
      starAlerts: z.boolean().optional(),
      // Leave this flow OUT of the daily/weekly digest email: its runs are not
      // listed, and they do not count toward the digest's event total or the
      // "did anything happen" send gate.
      //
      // For a flow that runs on a schedule or polls a mailbox, one line per run
      // is not a summary, it is the whole email. HQ's "Team inbox triage" flow
      // polls Gmail all day, so the Aug 17 2026 daily summary was 17 identical
      // "Team inbox triage (HQ), done" lines with the one real call and the one
      // real new customer buried under them.
      //
      // Deliberately NOT the same control as digest_customer_facing_only
      // (notification_preferences), which decides whether the digest SENDS at
      // all on a quiet day. This decides what a digest that does send contains,
      // per flow, so one chatty flow can be silenced without also silencing the
      // flows the owner does want reported. Default off: a flow is reported
      // unless its owner says otherwise.
      hideFromDigest: z.boolean().optional(),
      // Start the run the MOMENT the triggering message arrives, instead of
      // waiting for the worker's next tick (up to about a minute of dead time).
      // The inbound webhook kicks the worker in the background after queueing;
      // the tick stays the retry net, so a failed kick only costs the latency it
      // was trying to save.
      //
      // Default off deliberately: a kick per inbound message is a real
      // invocation cost, and a minute is invisible to almost every flow. Turn it
      // on for a lead source that withdraws the lead if nobody responds fast
      // (HomeLight pulls a warm transfer back within a couple of minutes).
      startImmediately: z.boolean().optional()
    })
    .optional()
});

export type TriggerCondition = z.infer<typeof conditionSchema>;
export type FlowTrigger = z.infer<typeof triggerSchema>;
export type FlowTimeWindow = z.infer<typeof flowTimeWindowSchema>;
/** Per-step calling window on a place_ai_call step (see callWindowSchema). */
export type CallWindow = z.infer<typeof callWindowSchema>;
export type AiFlowDefinition = z.infer<typeof aiFlowDefinitionSchema>;

/** The trigger channels the builder offers. */
export const TRIGGER_CHANNELS = [
  "sms",
  "manual",
  "schedule",
  "email",
  "tenant_email",
  "webhook",
  "calendar",
  "contact_created",
  "tag_changed",
  "owner_assigned",
  "birthday",
  "inbound_call_completed",
  "voice"
] as const;

export class AiFlowValidationError extends Error {
  constructor(
    message: string,
    public readonly issues: string[]
  ) {
    super(message);
    this.name = "AiFlowValidationError";
  }
}

const TEMPLATE_REF_RE = /\{\{\s*([\w.]+)\s*\}\}/g;

/**
 * The literal token a share_document messageTemplate uses to place the
 * minted link. NOT a scope reference, the worker substitutes it after
 * template rendering, so the scope checker strips it first (and the
 * runtime planner shares this regex).
 */
export const SHARE_URL_TOKEN_RE = /\{\{\s*share_url\s*\}\}/g;

/** Parse `{{scope.key}}` references out of a template string. */
export function collectTemplateRefs(text: string): { scope: string; key: string }[] {
  const refs: { scope: string; key: string }[] = [];
  let m: RegExpExecArray | null;
  TEMPLATE_REF_RE.lastIndex = 0;
  while ((m = TEMPLATE_REF_RE.exec(text)) !== null) {
    const parts = m[1].split(".");
    if (parts.length >= 2) refs.push({ scope: parts[0], key: parts[1] });
    else refs.push({ scope: parts[0], key: "" });
  }
  return refs;
}

/** The template-bearing strings of a step (where `{{vars.x}}` can appear). */
function templateStringsForStep(step: FlowStep): string[] {
  switch (step.type) {
    case "send_sms":
      return [step.to ?? "", step.body, step.quietHours?.emailSubject ?? ""];
    case "send_whatsapp":
      return [step.to ?? "", step.body];
    case "reply_to_comment":
      return [step.commentId ?? "", step.body];
    case "send_email":
      return [
        step.to,
        ...(step.cc ?? []),
        ...(step.bcc ?? []),
        step.subject,
        step.body,
        step.attachDocumentTemplate ?? ""
      ];
    case "email_organize":
      // importanceTemplate is listed so {{vars.x}} inside it is checked against
      // the vars earlier steps actually produce. A score referencing a var that
      // never gets set would otherwise author cleanly and silently store null,
      // which is the exact failure {{trigger.message_ref}} once shipped.
      return [
        step.messageIdTemplate ?? "",
        ...(step.addLabels ?? []),
        ...(step.removeLabels ?? []),
        step.moveToFolder ?? "",
        step.importanceTemplate ?? ""
      ];
    // The {{share_url}} placement token is substituted by the worker after
    // rendering (it is not a scope reference), so strip it before the
    // scope check; everything else in the message is a normal template.
    case "share_document":
      return [step.to, (step.messageTemplate ?? "").replace(SHARE_URL_TOKEN_RE, "")];
    case "notify_owner":
      return [step.message, step.cooldown?.key ?? ""];
    case "approval_gate":
      return [step.prompt, step.cooldown?.key ?? ""];
    case "notify_lead_owner":
      return [step.message, step.teamTagTemplate ?? ""];
    case "http_call":
      return [step.path ?? "", step.bodyTemplate ?? ""];
    case "warm_call":
      return [step.offerTemplate ?? ""];
    case "route_to_team":
      return [
        step.offerTemplate,
        step.ownerFallbackTemplate,
        step.claimedNotifyTemplate ?? "",
        step.claimedNotifyEmail ?? "",
        step.ownerDirectTemplate ?? "",
        // The reminder ladder's details line is an ordinary outbound template
        // and needs the same scope check as the offer it repeats. It was
        // omitted when unclaimedReminders landed, so a var no step produces
        // rendered as a bare label ("Address:") on every nudge, three times
        // per recipient per unclaimed lead, with nothing to catch it at
        // author time.
        step.unclaimedReminders?.detailsTemplate ?? "",
        step.teamTagTemplate ?? ""
      ];
    case "browse_action":
      // A target is rendered by the runtime exactly when it carries braces
      // (see planStep), so a templated target needs the same scope check as a
      // valueTemplate: a var no step produces would otherwise surface as a
      // runtime "rendered empty" failure instead of an authoring error.
      // forEachSetupActions get the same treatment: planStep renders them
      // via renderBrowseActionItems, so an undefined {{vars.*}} in a setup
      // action's target/valueTemplate must fail at author time, not at
      // runtime when the loop's pre-loop actions run.
      return [
        // A fixed url may carry {{vars.*}} / {{now.*}} in its path or query;
        // it renders at plan time, so its refs need the same scope check.
        step.url ?? "",
        ...step.actions.flatMap((a) => [
          a.valueTemplate ?? "",
          a.target.includes("{{") ? a.target : ""
        ]),
        ...(step.forEachSetupActions ?? []).flatMap((a) => [
          a.valueTemplate ?? "",
          a.target.includes("{{") ? a.target : ""
        ])
      ];
    case "email_extract":
      return step.matchTemplates ?? [];
    // The document source and the filing title are ordinary templates (the
    // source usually references {{trigger.document}}).
    case "doc_extract":
      return [step.sourceTemplate ?? "", step.fileAs?.titleTemplate ?? ""];
    // math operands and sleep's date templates reference vars/trigger fields,
    // so they get the same scope checking as any other template.
    case "math":
      return [step.left, step.right ?? ""];
    case "check_calendar":
      return [step.emailTemplate ?? "", step.phoneTemplate ?? "", step.nameTemplate ?? ""];
    case "sleep":
      return [step.untilDateTemplate ?? "", step.relativeToTemplate ?? ""];
    case "generate_image":
      return [step.promptTemplate, step.inputImageTemplate ?? ""];
    case "run_agent":
      return [step.input ?? "", step.documentTemplate ?? "", step.saveDocument?.titleTemplate ?? ""];
    // The call script, known-details note, voicemail message, and both
    // pre-alert flavours all render against run vars.
    case "place_ai_call":
      return [
        step.personaTemplate,
        step.contextTemplate ?? "",
        step.voicemailTemplate ?? "",
        // The owner-summary clause is ordinary step text. A var no step
        // produces would otherwise land in the owner's text as a bare token.
        step.noAnswerSummaryNote ?? "",
        step.transfer?.preSmsTemplate ?? "",
        // The reach ladder's pre-alert was missing here, so alone among this
        // step's templates its vars were never scope-checked: a typo rendered
        // as a bare label on the text that tells a teammate their phone is
        // about to ring. Same omission as unclaimedReminders.detailsTemplate.
        step.reachTeammate?.preSmsTemplate ?? ""
      ];
    // wait_for_reply's dynamic timeout template references vars (e.g. a math
    // step's output), so it gets the same scope checking as any other template.
    case "wait_for_reply":
      return [step.timeoutMinutesTemplate ?? ""];
    case "follow_up_cadence": {
      const cadence = step.cadence;
      if (step.source !== "inline" || !cadence || typeof cadence !== "object") return [];
      const row = cadence as {
        openingEmail?: { subject?: string; body?: string } | null;
        touches?: Array<{ smsBody?: string; emailSubject?: string; emailBody?: string }>;
        nurture?: {
          messages?: Array<{ smsBody?: string; emailSubject?: string; emailBody?: string }>;
        };
      };
      const out: string[] = [];
      if (row.openingEmail) {
        out.push(row.openingEmail.subject ?? "", row.openingEmail.body ?? "");
      }
      for (const touch of row.touches ?? []) {
        out.push(touch.smsBody ?? "", touch.emailSubject ?? "", touch.emailBody ?? "");
      }
      for (const message of row.nurture?.messages ?? []) {
        out.push(message.smsBody ?? "", message.emailSubject ?? "", message.emailBody ?? "");
      }
      return out;
    }
    // The mid-call brief is built from what earlier steps extracted.
    case "voice_brief":
      return [step.noteTemplate];
    // update_contact: tags are literal and phoneVar is a var NAME, but the
    // event note is a template.
    case "update_contact":
      return [step.noteTemplate ?? ""];
    // add_table_row: every mapped value is a template; tableId/tableName/
    // upsertKeyField/contactPhoneVar are ids and var NAMES, not templates.
    case "add_table_row":
      return Object.values(step.values);
    // A fixed url may carry {{vars.*}} / {{now.*}} in its path or query; it
    // renders at plan time, so its refs need the same scope check.
    case "browse_extract":
      return [step.url ?? ""];
    // wait_for_call carries a literal partner E.164 and var NAMES, no templates.
    case "wait_for_call":
    case "extract_url":
    case "extract_text":
    case "recall_url":
    case "upsert_customer":
    // classify carries var NAMES, category tokens, and a plain-text question.
    case "classify":
    // goal carries a display label and literal event kinds/tags, no templates.
    case "goal":
    // branch: the question/labels are display copy and the conditions are
    // var-name references (scope-checked in validateDefinitionSemantics), so
    // there is nothing to template-check on the step itself. Nested arm steps
    // are walked separately.
    case "branch":
    // arm_voice_transfer carries literal numbers/refs and a whisper string,
    // no templates.
    case "arm_voice_transfer":
    // Voice steps carry no `{{vars.x}}` templates (phone numbers + a persona
    // string captured live), so there is nothing to scope-check here.
    case "ring_handoff":
    case "voice_ai_intake":
    case "voice_transfer":
    case "outbound_call":
      return [];
  }
}

const TRIGGER_KEYS = new Set<string>(TRIGGER_SCOPE_KEYS);
const AGENT_KEYS = new Set<string>(AGENT_SCOPE_KEYS);
const OFFER_KEYS = new Set<string>(OFFER_SCOPE_KEYS);
/**
 * Fields a `wait_for_call` step publishes under its capturePrefix. The live set
 * is whatever the voice flow's captureFields asked the AI to collect, which is
 * authored in a SEPARATE flow, so authoring validates against the standard
 * intake fields. A field the AI captures outside this list still lands in vars
 * at run time; it just cannot be referenced by a template that has to validate.
 */
export const WAIT_FOR_CALL_CAPTURED_FIELDS = [
  "name",
  "phone",
  "email",
  "address",
  "timeframe",
  "notes"
] as const;

const ENGINE_VARS = new Set<string>(ENGINE_PROVIDED_VARS);
const NOW_KEYS = new Set<string>(NOW_SCOPE_KEYS);
const VOICE_STEPS = new Set<string>(VOICE_STEP_TYPES);

/**
 * Cross-step invariants for a `voice`-triggered flow (real-time call routing).
 * Voice flows have no vars/templates, so they get their own rules instead of the
 * scope checks below:
 *   - every step must be a voice step (ring_handoff/voice_ai_intake/voice_transfer);
 *   - a flow is EITHER a voice_transfer ladder (exactly one voice_transfer,
 *     nothing else) OR a handoff chain (>= 1 ring_handoff, then an OPTIONAL
 *     single trailing voice_ai_intake); the two shapes never mix;
 *   - voice_ai_intake must be the LAST step and needs a preceding ring_handoff
 *     (the product always rings a human before the AI takes over).
 * Returns human-readable issues (step-id uniqueness is checked by the caller).
 */
export function validateVoiceFlow(def: AiFlowDefinition): string[] {
  const issues: string[] = [];
  const steps = def.steps;
  const nonVoice = steps.filter((s) => !VOICE_STEPS.has(s.type));
  for (const s of nonVoice) {
    issues.push(
      `Step "${s.id}" is a "${s.type}" step but this is a voice flow; voice flows use only ring_handoff, voice_ai_intake, voice_transfer, or outbound_call.`
    );
  }
  // If any non-voice step slipped in, the shape rules below would be misleading.
  if (nonVoice.length > 0) return issues;

  // Per-step number sources: each dial/notify target is EITHER a hardcoded
  // E.164 OR a dynamic contact reference (resolved live just before the call
  // routes), never both and never neither; a step with no resolvable number
  // would strand the caller. Checked before the shape rules (which have early
  // returns) so every step gets a source check regardless of flow shape.
  for (const s of steps) {
    if (s.type === "voice_transfer") {
      // A transfer step is EITHER one number (toE164 / toRef) OR an ordered
      // targets list; each target carries exactly one source of its own.
      if (Array.isArray(s.targets)) {
        if (s.toE164 || s.toRef) {
          issues.push(`Step "${s.id}" sets both toE164 and targets; use only one.`);
        } else {
          if (s.targets.length === 0) {
            issues.push(
              `Step "${s.id}" has no number to ring; set toE164 or pick a saved contact (toRef).`
            );
          }
          s.targets.forEach((t, i) => {
            const targetSources = [Boolean(t.toE164), Boolean(t.toRef)].filter(Boolean).length;
            if (targetSources === 0) {
              issues.push(
                `Step "${s.id}" target ${i + 1} has no number to ring; set toE164 or pick a saved contact (toRef).`
              );
            } else if (targetSources > 1) {
              issues.push(
                `Step "${s.id}" target ${i + 1} sets both toE164 and toRef; use only one.`
              );
            }
          });
        }
        continue;
      }
      const sources = [Boolean(s.toE164), Boolean(s.toRef)].filter(Boolean).length;
      if (sources !== 1) {
        issues.push(
          sources === 0
            ? `Step "${s.id}" has no number to ring; set toE164 or pick a saved contact (toRef).`
            : `Step "${s.id}" sets both toE164 and toRef; use only one.`
        );
      }
      continue;
    }
    if (s.type === "ring_handoff") {
      const sources = [Boolean(s.toE164), Boolean(s.toRef)].filter(Boolean).length;
      if (sources !== 1) {
        issues.push(
          sources === 0
            ? `Step "${s.id}" has no number to ring; set toE164 or pick a saved contact (toRef).`
            : `Step "${s.id}" sets both toE164 and toRef; use only one.`
        );
      }
    }
    if (s.type === "voice_ai_intake" || s.type === "outbound_call") {
      const notifySources = [Boolean(s.notifyE164), Boolean(s.notifyRef)].filter(Boolean).length;
      if (notifySources !== 1) {
        issues.push(
          notifySources === 0
            ? `Step "${s.id}" has nowhere to send the call summary; set notifyE164 or pick a saved contact (notifyRef).`
            : `Step "${s.id}" sets both notifyE164 and notifyRef; use only one.`
        );
      }
      // outbound_call's default callee is optional (the "Place call" entry may
      // supply it per call) but still at most ONE source.
      if (s.type === "outbound_call" && s.toE164 && s.toRef) {
        issues.push(`Step "${s.id}" sets both toE164 and toRef; use only one.`);
      }
    }
    if (s.type === "voice_ai_intake") {
      // The optional SECOND summary recipient: at most one source.
      if (s.alsoNotifyE164 && s.alsoNotifyRef) {
        issues.push(
          `Step "${s.id}" sets both alsoNotifyE164 and alsoNotifyRef; use only one.`
        );
      }
      // The accept sequence, media pause, and pre-call brief only mean
      // something when the AI answers the call itself; on the takeover path a
      // human already accepted and the flow has long since run.
      if (s.reachTeammate && !s.answerFirst) {
        issues.push(
          `Step "${s.id}" sets reachTeammate without answerFirst; the AI can only warm-forward a call it answered itself.`
        );
      }
      if (
        !s.answerFirst &&
        (s.acceptDigits ||
          s.mediaStartSeconds !== undefined ||
          s.briefFromSmsContaining ||
          s.acceptOnPrompt)
      ) {
        issues.push(
          `Step "${s.id}" configures AI-first answering (accept digits / media pause / pre-call brief) without answerFirst; set answerFirst or remove them.`
        );
      }
      // Pressing on cue and pressing on a timer are two different owners of the
      // same digit (the bridge vs the answer webhook). Allowing both would press
      // twice, and the second press would land on whatever the partner's menu
      // moved on to.
      if (s.acceptOnPrompt && (s.acceptDigits || s.mediaStartSeconds !== undefined)) {
        issues.push(
          `Step "${s.id}" sets acceptOnPrompt alongside acceptDigits/mediaStartSeconds; pressing on cue replaces the timed sequence, so use one or the other.`
        );
      }
      // The whole sequence runs inside ONE Telnyx webhook, so its delays are
      // bounded: a longer wait would risk the webhook timing out and Telnyx
      // retrying a call the AI has already answered. Counted the way the engine
      // spends it, defaults included, so a flow cannot save cleanly and then
      // have its configured pauses silently clamped at run time.
      // acceptOnPrompt exempt: the webhook answers and attaches media with no
      // waiting at all, and the press happens later on the bridge's own clock.
      if (s.answerFirst && !s.acceptOnPrompt) {
        // Partner live transfer (warm-forward reachTeammate or a partner
        // alert brief): a live customer is already connected, so with no
        // authored acceptDigits the engine presses nothing and attaches
        // media immediately. Count exactly that, or a partner flow with a
        // longer authored media pause would be rejected for a default
        // press it never makes. Ordinary AI-first inbound (neither signal)
        // still costs the default press + media pause.
        const partnerLiveTransfer = Boolean(s.reachTeammate || s.briefFromSmsContaining);
        const total =
          partnerLiveTransfer && s.acceptDigits === undefined
            ? aiFirstDelaySeconds([], s.mediaStartSeconds ?? 0)
            : aiFirstDelaySeconds(
                // No acceptDigits at all still costs the default press.
                s.acceptDigits === undefined
                  ? [undefined]
                  : s.acceptDigits.map((d) => d.afterSeconds),
                s.mediaStartSeconds
              );
        if (total > AI_FIRST_MAX_DELAY_SECONDS) {
          issues.push(
            `Step "${s.id}" waits ${total}s before the AI speaks; keep the accept digits plus mediaStartSeconds at or under ${AI_FIRST_MAX_DELAY_SECONDS}s (it all runs inside one webhook).`
          );
        }
      }
    }
  }

  const trigger = def.trigger as Extract<FlowTrigger, { channel: "voice" }>;
  const outboundCalls = steps.filter((s) => s.type === "outbound_call");

  // Outbound origination flow: triggered on demand (the "Place call" entry), not
  // by an inbound caller. Exactly one outbound_call step, nothing else.
  if (trigger.direction === "outbound") {
    if (steps.length !== 1 || outboundCalls.length !== 1) {
      issues.push(
        "An outbound voice flow must contain exactly one outbound_call step (and no inbound voice steps)."
      );
    }
    return issues;
  }

  // Inbound voice flow. outbound_call is outbound-only; and an inbound flow needs
  // a caller number to match against.
  if (outboundCalls.length > 0) {
    issues.push(
      'outbound_call is only valid in an outbound voice flow (set the trigger direction to "outbound").'
    );
    return issues;
  }
  if (!trigger.fromE164 && !trigger.fromRef) {
    issues.push(
      "An inbound voice flow needs a caller; set fromE164 or pick a saved contact (fromRef) on its trigger."
    );
  } else if (trigger.fromE164 && trigger.fromRef) {
    issues.push("The trigger sets both fromE164 and fromRef; use only one.");
  }

  const transfers = steps.filter((s) => s.type === "voice_transfer");
  const rings = steps.filter((s) => s.type === "ring_handoff");
  const intakes = steps.filter((s) => s.type === "voice_ai_intake");

  if (transfers.length > 0) {
    // Transfer-ladder flow: it must be the ONLY step.
    if (steps.length !== 1) {
      issues.push(
        "A voice_transfer flow rings its targets in order; it must be the only step (no ring_handoff/voice_ai_intake)."
      );
    }
    return issues;
  }

  // Otherwise it's a handoff chain: at least one ring_handoff.
  if (rings.length === 0) {
    issues.push(
      "A voice flow needs at least one ring_handoff (or a single voice_transfer)."
    );
  }
  if (intakes.length > 1) {
    issues.push("A voice flow can have at most one voice_ai_intake.");
  }
  if (intakes.length === 1) {
    const last = steps[steps.length - 1];
    if (last.type !== "voice_ai_intake") {
      issues.push(
        "voice_ai_intake must be the last step; it only takes over after every ring_handoff missed."
      );
    }
    if (rings.length === 0) {
      issues.push("voice_ai_intake needs a preceding ring_handoff (ring a human first).");
    }
  }
  return issues;
}

/**
 * Cross-step invariants zod cannot express:
 *   - step ids are unique;
 *   - every `{{vars.x}}` a step references was produced by an EARLIER step;
 *   - every `{{trigger.x}}` references a real trigger-scope key;
 *   - a browse step's `urlVar` (when set) is in scope (produced earlier);
 *   - any other template scope is unknown → error.
 * Returns a (possibly empty) list of human-readable issues.
 */
export function validateDefinitionSemantics(def: AiFlowDefinition): string[] {
  const issues: string[] = [];
  const seenIds = new Set<string>();
  /** approval_gate id -> its allowModify rewind target, checked after the walk. */
  const redraftTargets: Array<[string, string]> = [];

  // A from_matches trigger condition needs EXACTLY ONE sender source: a
  // literal `value` or a saved-contact `ref` (the discriminatedUnion member
  // can't hold a refine). Applies to every condition-bearing channel, across
  // the whole trigger set.
  const allTriggers = [def.trigger, ...(def.triggers ?? [])];
  for (const trig of allTriggers) {
    const trigConditions = (trig as { conditions?: TriggerCondition[] }).conditions ?? [];
    for (const c of trigConditions) {
      if (c.type !== "from_matches") continue;
      if (!c.value && !c.ref) {
        issues.push(
          'A "from matches" condition needs a sender; enter text or pick a saved contact.'
        );
      } else if (c.value && c.ref) {
        issues.push(
          'A "from matches" condition sets both a text value and a saved contact; use only one.'
        );
      }
    }
  }

  // Voice stays single-trigger: it runs on the real-time call path (the
  // telnyx-voice-inbound webhook), not the batch worker, so it can neither
  // join an OR set nor carry one.
  if (def.triggers && def.triggers.length > 0) {
    if (def.trigger.channel === "voice" || def.triggers.some((t) => t.channel === "voice")) {
      issues.push(
        "A voice flow uses exactly one trigger; remove the additional triggers (voice runs on the live call path)."
      );
    }
  }

  // Pause and stop are two answers to the same reply; a flow must pick one.
  if (def.options?.stopOnResponse === true && def.options?.pauseOnResponse !== undefined) {
    issues.push(
      "This flow both stops and pauses when the contact replies; pick one: stop on response, or pause on response."
    );
  }

  // Voice flows run on the real-time call path and have no vars/templates; they
  // get their own shape rules. We still enforce step-id uniqueness here so the
  // editor's per-step errors stay consistent across channels.
  if (def.trigger.channel === "voice") {
    for (const step of def.steps) {
      if (seenIds.has(step.id)) issues.push(`Duplicate step id "${step.id}".`);
      seenIds.add(step.id);
    }
    issues.push(...validateVoiceFlow(def));
    return issues;
  }

  const vars = new Set<string>();
  // True once an earlier browse step (browse_extract or browse_action) has
  // `screenshot: true`; the prerequisite for any later step's attachScreenshot.
  let screenshotCaptured = false;
  // Names earlier browse steps publish via screenshotName, for validating
  // attachScreenshots lists (a typo'd name would silently attach nothing).
  const screenshotNames = new Set<string>();
  // Every step in the tree (trunk + every branch arm + every else), for the
  // definition-wide total cap.
  let totalSteps = 0;

  // Walk one step, then (for a branch) its arms and else, the same
  // depth-first order the worker flattens to, so "an EARLIER step" means the
  // same thing at author time and run time. Var registration is deliberately
  // PERMISSIVE across arms: a var produced inside one arm is legal for any
  // later step (at run time an untaken arm's var resolves to "" and the
  // consuming step degrades/skips, same as any missing extraction).
  const visitStep = (step: FlowStep, depth: number): void => {
    totalSteps += 1;
    if (seenIds.has(step.id)) {
      issues.push(`Duplicate step id "${step.id}".`);
    }
    seenIds.add(step.id);

    if (step.type === "approval_gate" && step.allowModify) {
      redraftTargets.push([step.id, step.allowModify.redraftStepId]);
    }

    // A voice step under a non-voice trigger can never execute (the batch
    // worker has no handler for it); reject rather than silently no-op.
    if (VOICE_STEPS.has(step.type)) {
      issues.push(
        `Step "${step.id}" is a voice step ("${step.type}") but the trigger is "${def.trigger.channel}"; voice steps need a voice trigger.`
      );
    }

    if (step.type === "branch") {
      if (depth >= MAX_BRANCH_DEPTH) {
        issues.push(
          `Step "${step.id}" nests branches more than ${MAX_BRANCH_DEPTH} levels deep; flatten the flow instead.`
        );
      }
      const armIds = new Set<string>();
      for (const arm of step.branches) {
        if (armIds.has(arm.id) || arm.id === "else") {
          issues.push(
            arm.id === "else"
              ? `Step "${step.id}" names a branch "else", which is reserved for the none-matched path.`
              : `Step "${step.id}" has two branches with the id "${arm.id}".`
          );
        }
        armIds.add(arm.id);
        // Same scope rule as a `when` guard: the arm condition may only test a
        // var an EARLIER step produced.
        if (!vars.has(arm.condition.var) && !ENGINE_VARS.has(arm.condition.var)) {
          issues.push(
            `Step "${step.id}" branch "${arm.label}" tests {{vars.${arm.condition.var}}} which no earlier step produces.`
          );
        }
      }
      if (step.when && !vars.has(step.when.var) && !ENGINE_VARS.has(step.when.var)) {
        issues.push(
          `Step "${step.id}" has a "when" condition on {{vars.${step.when.var}}} which no earlier step produces.`
        );
      }
      for (const arm of step.branches) walkSteps(arm.steps, depth + 1);
      walkSteps(step.else, depth + 1);
      return;
    }

    for (const tpl of templateStringsForStep(step)) {
      for (const ref of collectTemplateRefs(tpl)) {
        if (ref.scope === "trigger") {
          if (!TRIGGER_KEYS.has(ref.key)) {
            issues.push(`Step "${step.id}" references unknown trigger field "${ref.key}".`);
          }
        } else if (ref.scope === "vars") {
          if (!vars.has(ref.key) && !ENGINE_VARS.has(ref.key)) {
            issues.push(
              `Step "${step.id}" uses {{vars.${ref.key}}} before any step produces it.`
            );
          }
        } else if (ref.scope === "agent") {
          // {{agent.name}}/{{agent.phone}} is the resolved team member, known at
          // run time inside a route_to_team step (the offered agent) or a
          // send_sms { toAgentName | toAgentNameVar } step (the named recipient).
          const hasAgent =
            step.type === "route_to_team" ||
            ((step.type === "send_sms" || step.type === "send_whatsapp") &&
              (Boolean(step.toAgentName) ||
                Boolean(step.toAgentNameVar) ||
                step.toRef?.source === "employee"));
          if (!hasAgent) {
            issues.push(
              `Step "${step.id}" uses {{agent.${ref.key}}} but only a route_to_team or send_sms toAgentName step has an agent.`
            );
          } else if (!AGENT_KEYS.has(ref.key)) {
            issues.push(`Step "${step.id}" references unknown agent field "${ref.key}".`);
          }
        } else if (ref.scope === "offer") {
          // {{offer.deadline}} is the resolved claim deadline, only known when a
          // route_to_team step sends an offer.
          if (step.type !== "route_to_team") {
            issues.push(
              `Step "${step.id}" uses {{offer.${ref.key}}} but only a route_to_team step has an offer.`
            );
          } else if (!OFFER_KEYS.has(ref.key)) {
            issues.push(`Step "${step.id}" references unknown offer field "${ref.key}".`);
          }
        } else if (ref.scope === "now") {
          // {{now.today.*}} / {{now.tomorrow.*}} / {{now.afternoonTime}},
          // relative dates the worker injects each run. Only the first segment
          // is validated; the date parts under today/tomorrow are open.
          if (!NOW_KEYS.has(ref.key)) {
            issues.push(`Step "${step.id}" references unknown date field "now.${ref.key}".`);
          }
        } else {
          issues.push(`Step "${step.id}" uses unknown template scope "${ref.scope}".`);
        }
      }
    }

    if (
      (step.type === "browse_extract" || step.type === "browse_action") &&
      step.urlVar &&
      !vars.has(step.urlVar)
    ) {
      issues.push(`Step "${step.id}" browses urlVar "${step.urlVar}" which no earlier step produces.`);
    }

    // browse_action.forEachLink loops the actions over many list rows, so the
    // single-page features (same-pass extraction, one screenshot, remembering one
    // URL) don't apply; reject the combination rather than silently ignore it.
    if (step.type === "browse_action" && step.forEachLink) {
      if (step.fields && step.fields.length > 0) {
        issues.push(
          `Step "${step.id}" can't combine forEachLink with fields; extraction has no single page in a loop.`
        );
      }
      if (step.screenshot) {
        issues.push(`Step "${step.id}" can't combine forEachLink with screenshot.`);
      }
      if (step.screenshotName) {
        issues.push(`Step "${step.id}" can't combine forEachLink with screenshotName.`);
      }
      if (step.rememberUrlKeyedByVar) {
        issues.push(`Step "${step.id}" can't combine forEachLink with rememberUrlKeyedByVar.`);
      }
      if (step.expectText) {
        issues.push(
          `Step "${step.id}" can't combine forEachLink with expectText; a loop has no single after-page to hold to the expectation.`
        );
      }
      if (step.continueWhenMissingControl) {
        issues.push(
          `Step "${step.id}" can't combine forEachLink with continueWhenMissingControl; a loop has no single failure page to classify.`
        );
      }
    }

    if (
      (step.type === "browse_extract" || step.type === "browse_action") &&
      step.failWhenBlank
    ) {
      const fieldNames = new Set((step.fields ?? []).map((f) => f.name));
      for (const name of step.failWhenBlank) {
        if (!fieldNames.has(name)) {
          issues.push(
            `Step "${step.id}" sets failWhenBlank on "${name}", which is not one of its fields.`
          );
        }
      }
    }

    if (step.type === "browse_action" && step.missingControlSaveAs && !step.continueWhenMissingControl) {
      issues.push(
        `Step "${step.id}" sets missingControlSaveAs without continueWhenMissingControl.`
      );
    }

    // forEachLinkMatchVar narrows a forEachLink loop to rows naming one of the
    // values in an EARLIER-produced var. It's meaningless without forEachLink,
    // and (like urlVar) the var must already be in scope.
    if (step.type === "browse_action" && step.forEachLinkMatchVar) {
      if (!step.forEachLink) {
        issues.push(
          `Step "${step.id}" sets forEachLinkMatchVar but has no forEachLink to filter.`
        );
      }
      if (!vars.has(step.forEachLinkMatchVar) && !ENGINE_VARS.has(step.forEachLinkMatchVar)) {
        issues.push(
          `Step "${step.id}" filters its forEachLink by {{vars.${step.forEachLinkMatchVar}}} which no earlier step produces.`
        );
      }
    }

    // forEachLinkMatchText narrows a forEachLink loop to rows carrying one
    // of the marker phrases. Meaningless without forEachLink.
    if (step.type === "browse_action" && step.forEachLinkMatchText) {
      if (!step.forEachLink) {
        issues.push(
          `Step "${step.id}" sets forEachLinkMatchText but has no forEachLink to filter.`
        );
      }
    }

    // forEachSetupActions runs once on the landing page before the loop's list
    // is collected. It's meaningless without forEachLink.
    if (step.type === "browse_action" && step.forEachSetupActions) {
      if (!step.forEachLink) {
        issues.push(
          `Step "${step.id}" sets forEachSetupActions but has no forEachLink to prepare.`
        );
      }
    }

    // browse_action.rememberUrlKeyedByVar persists the final URL under a phone
    // value from an EARLIER step OR a field THIS step extracts in the same pass
    // (e.g. accept a lead, read its phone, remember the page by that phone).
    if (step.type === "browse_action" && step.rememberUrlKeyedByVar) {
      const ownFields = new Set((step.fields ?? []).map((f) => f.name));
      if (
        !vars.has(step.rememberUrlKeyedByVar) &&
        !ENGINE_VARS.has(step.rememberUrlKeyedByVar) &&
        !ownFields.has(step.rememberUrlKeyedByVar)
      ) {
        issues.push(
          `Step "${step.id}" remembers its URL keyed by {{vars.${step.rememberUrlKeyedByVar}}} which no earlier step or its own extraction produces.`
        );
      }
    }

    // recall_url.keyVars name phone-holding vars an EARLIER step produced, and
    // it must have SOME key source (participants and/or keyVars) to look up.
    if (step.type === "recall_url") {
      for (const kv of step.keyVars ?? []) {
        if (!vars.has(kv) && !ENGINE_VARS.has(kv)) {
          issues.push(
            `Step "${step.id}" recalls a URL keyed by {{vars.${kv}}} which no earlier step produces.`
          );
        }
      }
      if (step.keyFromTrigger === undefined && (step.keyVars?.length ?? 0) === 0) {
        issues.push(
          `Step "${step.id}" recalls a URL but has no key source; set keyFromTrigger or keyVars.`
        );
      }
      if (step.keyFromTrigger === "participants" && def.trigger.channel !== "sms") {
        issues.push(
          `Step "${step.id}" recalls by group participants, which only works on an SMS-triggered flow.`
        );
      }
    }

    // sleep: exactly one wait mode, relative minutes, untilTime (+ its
    // timezone), an untilDate template, or a relativeTo template (+ its
    // offset). Mixing modes (or half a mode) would silently pick one at run
    // time, so reject at author time instead.
    if (step.type === "sleep") {
      const relative = step.minutes !== undefined;
      const daily = step.untilTime !== undefined || step.timezone !== undefined;
      const untilDate = step.untilDateTemplate !== undefined;
      const relativeTo =
        step.relativeToTemplate !== undefined || step.offsetMinutes !== undefined;
      const modes = [relative, daily, untilDate, relativeTo].filter(Boolean).length;
      if (modes > 1) {
        issues.push(
          `Step "${step.id}" mixes wait modes; use exactly one of minutes, untilTime, untilDateTemplate, or relativeToTemplate.`
        );
      } else if (modes === 0) {
        issues.push(
          `Step "${step.id}" needs a wait: set minutes, untilTime + timezone, untilDateTemplate, or relativeToTemplate + offsetMinutes.`
        );
      } else if (daily && (step.untilTime === undefined || step.timezone === undefined)) {
        issues.push(`Step "${step.id}" needs both untilTime and timezone for a time-of-day wait.`);
      } else if (relativeTo && step.relativeToTemplate === undefined) {
        issues.push(
          `Step "${step.id}" sets offsetMinutes but no relativeToTemplate to offset from.`
        );
      } else if (relativeTo && step.offsetMinutes === undefined) {
        issues.push(
          `Step "${step.id}" needs offsetMinutes with relativeToTemplate (negative = before it).`
        );
      }
    }

    // math: every operation except `round` needs its right operand.
    if (step.type === "math") {
      if (step.operation === "round" && step.right !== undefined) {
        issues.push(`Step "${step.id}" rounds its left value; remove the unused right operand.`);
      }
      if (step.operation !== "round" && step.right === undefined) {
        issues.push(
          `Step "${step.id}" needs a right operand for "${step.operation}".`
        );
      }
    }

    // check_calendar: a lookup with no email, phone, or name cannot match
    // anyone, so reject it at author time instead of saving "no" forever.
    if (step.type === "check_calendar") {
      const templates = [step.emailTemplate, step.phoneTemplate, step.nameTemplate].filter(
        (template) => typeof template === "string" && template.trim().length > 0
      );
      if (templates.length === 0) {
        issues.push(
          `Step "${step.id}" needs an email, phone, or name to look up on the calendar.`
        );
      }
    }

    if (step.type === "follow_up_cadence") {
      if (!step.phoneVar && !step.emailVar) {
        issues.push(
          `Step "${step.id}" needs a phone variable or an email variable so it knows who to contact.`
        );
      }
      for (const [field, varRef] of [
        ["phoneVar", step.phoneVar],
        ["emailVar", step.emailVar],
        ["nameVar", step.nameVar]
      ] as const) {
        if (varRef && !vars.has(varRef) && !ENGINE_VARS.has(varRef)) {
          issues.push(
            `Step "${step.id}" ${field} references {{vars.${varRef}}} which no earlier step produces.`
          );
        }
      }
      if ((step.source ?? "stored") === "stored") {
        if (step.cadence !== undefined) {
          issues.push(
            `Step "${step.id}" reads the schedule saved on the business; remove the copy pasted into the step.`
          );
        }
      } else {
        const problems = cadenceProblems(step.cadence);
        for (const problem of problems) {
          issues.push(`Step "${step.id}" schedule: ${problem}`);
        }
        // Contradiction guard: nurture pauses on a reply instead of
        // ending, so a flow that stops on response would cancel the very
        // run the nurture series is parked on. A stored schedule cannot be
        // checked here (it lives on the business, not the definition), so
        // this covers the inline schedule the author can see.
        if (
          step.cadence !== undefined &&
          typeof step.cadence === "object" &&
          (step.cadence as { mode?: unknown }).mode === "nurture" &&
          def.options?.stopOnResponse === true
        ) {
          issues.push(
            `Step "${step.id}" runs a nurture series, but this flow is set to stop when the contact replies; nurture pauses on a reply instead, so turn off "stop on response" or drop nurture mode.`
          );
        }
      }
    }

    // wait_for_reply watches the phone an EARLIER step produced (same scope
    // rule as upsert_customer.phoneVar).
    if (
      step.type === "wait_for_reply" &&
      !vars.has(step.phoneVar) &&
      !ENGINE_VARS.has(step.phoneVar)
    ) {
      issues.push(
        `Step "${step.id}" waits for a reply from {{vars.${step.phoneVar}}} which no earlier step produces.`
      );
    }

    // warm_call reads the lead phone (required) and name (optional) from
    // vars an EARLIER step produced. Same scope rule as wait_for_reply.
    if (step.type === "warm_call") {
      if (!vars.has(step.phoneVar) && !ENGINE_VARS.has(step.phoneVar)) {
        issues.push(
          `Step "${step.id}" calls the lead at {{vars.${step.phoneVar}}} which no earlier step produces.`
        );
      }
      if (step.nameVar && !vars.has(step.nameVar) && !ENGINE_VARS.has(step.nameVar)) {
        issues.push(
          `Step "${step.id}" nameVar references {{vars.${step.nameVar}}} which no earlier step produces.`
        );
      }
    }

    // notify_lead_owner locates the contact via vars an EARLIER step produced.
    if (step.type === "notify_lead_owner") {
      for (const [field, varRef] of [
        ["phoneVar", step.phoneVar],
        ["nameVar", step.nameVar]
      ] as const) {
        if (varRef && !vars.has(varRef) && !ENGINE_VARS.has(varRef)) {
          issues.push(
            `Step "${step.id}" ${field} references {{vars.${varRef}}} which no earlier step produces.`
          );
        }
      }
    }

    // place_ai_call: the callee var must exist (same scope rule as
    // wait_for_reply.phoneVar); the post-call summary needs exactly one
    // recipient source; a transfer needs exactly one target source.
    if (step.type === "place_ai_call") {
      if (!vars.has(step.toVar) && !ENGINE_VARS.has(step.toVar)) {
        issues.push(
          `Step "${step.id}" calls {{vars.${step.toVar}}} which no earlier step produces.`
        );
      }
      const notifySources = [
        Boolean(step.notifyE164),
        Boolean(step.notifyRef),
        Boolean(step.notifyOwner),
        Boolean(step.notifyFirstReachTarget)
      ].filter(Boolean).length;
      if (notifySources !== 1) {
        issues.push(
          notifySources === 0
            ? `Step "${step.id}" has nowhere to send the call summary; set notifyOwner, notifyE164, notifyFirstReachTarget, or pick a saved contact (notifyRef).`
            : `Step "${step.id}" sets more than one call-summary recipient; use exactly one of notifyOwner / notifyE164 / notifyRef / notifyFirstReachTarget.`
        );
      }
      if (step.alsoNotifyRef && step.copySummaryToAssignedAgent) {
        issues.push(
          `Step "${step.id}" sets both alsoNotifyRef and copySummaryToAssignedAgent; a call summary has one copy recipient, so use only one.`
        );
      }
      if (step.notifyFirstReachTarget && !step.reachTeammate) {
        issues.push(
          `Step "${step.id}" sets notifyFirstReachTarget with no reachTeammate ladder; there is no first target without one.`
        );
      }
      if (step.reachTeammate?.rotateFirst !== undefined) {
        if (step.reachTeammate.rotateFirst > step.reachTeammate.refs.length) {
          issues.push(
            `Step "${step.id}" rotates the first ${step.reachTeammate.rotateFirst} reach targets but the ladder only has ${step.reachTeammate.refs.length}.`
          );
        }
        for (const ref of step.reachTeammate.refs.slice(0, step.reachTeammate.rotateFirst)) {
          if (ref.source !== "employee") {
            issues.push(
              `Step "${step.id}" rotates a reach target that is not a roster employee; the rotation cursor lives on the roster row.`
            );
            break;
          }
        }
      }
      if (step.transfer) {
        const targets = [Boolean(step.transfer.toE164), Boolean(step.transfer.toRef)].filter(
          Boolean
        ).length;
        if (targets !== 1) {
          issues.push(
            targets === 0
              ? `Step "${step.id}" configures a live transfer with no target; set transfer.toE164 or pick a saved contact (transfer.toRef).`
              : `Step "${step.id}" sets both transfer.toE164 and transfer.toRef; use only one.`
          );
        }
      }
      // The two handoff styles are different call topologies (transfer moves
      // the callee's leg; reachTeammate dials a second leg and bridges), so a
      // step carrying both would be ambiguous about which one the AI's
      // transfer tool performs.
      if (step.transfer && step.reachTeammate) {
        issues.push(
          `Step "${step.id}" sets both transfer and reachTeammate; use one handoff style per call step.`
        );
      }
    }

    // arm_voice_transfer: the expected call needs exactly one target source.
    if (step.type === "arm_voice_transfer") {
      const targets = [Boolean(step.toE164), Boolean(step.toRef)].filter(Boolean).length;
      if (targets !== 1) {
        issues.push(
          targets === 0
            ? `Step "${step.id}" arms a transfer window with no target; set toE164 or pick a saved contact (toRef).`
            : `Step "${step.id}" sets both toE164 and toRef; use only one.`
        );
      }
    }

    // classify: the text var (when set) must exist, category values must be
    // unique, and "unclear" is reserved for the nothing-fits fallback.
    if (step.type === "classify") {
      if (step.textVar && !vars.has(step.textVar) && !ENGINE_VARS.has(step.textVar)) {
        issues.push(
          `Step "${step.id}" classifies {{vars.${step.textVar}}} which no earlier step produces.`
        );
      }
      const seenValues = new Set<string>();
      for (const c of step.categories) {
        const key = c.value.toLowerCase();
        if (key === "unclear") {
          issues.push(
            `Step "${step.id}" uses the reserved category "unclear" (it's the automatic nothing-fits fallback); pick another value.`
          );
        }
        if (seenValues.has(key)) {
          issues.push(`Step "${step.id}" lists the category "${c.value}" more than once.`);
        }
        seenValues.add(key);
      }
    }

    // goal: trunk-only (a jump onto an unevaluated branch path would be
    // unsafe), and each watched event must be fully specified, tag_added
    // needs its tag, and a tag on any other kind is a config mistake.
    if (step.type === "goal") {
      if (depth > 0) {
        issues.push(
          `Step "${step.id}" is a goal checkpoint inside a branch; goals must sit on the main path.`
        );
      }
      for (const ev of step.events) {
        if (ev.kind === "tag_added" && !(ev.tag ?? "").trim()) {
          issues.push(
            `Step "${step.id}" watches for a tag being added but names no tag; set the tag.`
          );
        }
        if (ev.kind !== "tag_added" && ev.tag !== undefined) {
          issues.push(
            `Step "${step.id}" sets a tag on a "${ev.kind}" goal event; tags only apply to "tag_added".`
          );
        }
        // Contradiction guard: a "replied" goal wants the run to CONTINUE at
        // the checkpoint when the lead replies, while stopOnResponse wants
        // that same reply to CANCEL the run. Refuse the combination so the
        // runtime never has to pick one silently.
        if (ev.kind === "replied" && def.options?.stopOnResponse === true) {
          issues.push(
            `Step "${step.id}" watches for a reply, but this flow is set to stop when the contact replies; turn off "stop on response" or remove the replied goal.`
          );
        }
        // Same contradiction for pauseOnResponse: the reply pauses the run,
        // it cannot also jump it to the checkpoint.
        if (ev.kind === "replied" && def.options?.pauseOnResponse !== undefined) {
          issues.push(
            `Step "${step.id}" watches for a reply, but this flow is set to pause when the contact replies; turn off "pause on response" or remove the replied goal.`
          );
        }
        // Same contradiction for nurture mode: the reply pauses the series,
        // it cannot also jump it to the checkpoint. Only the inline
        // schedule is visible here; a stored nurture schedule is the
        // author's responsibility.
        if (
          ev.kind === "replied" &&
          def.steps.some(
            (s) =>
              s.type === "follow_up_cadence" &&
              (s.source ?? "stored") === "inline" &&
              s.cadence !== undefined &&
              typeof s.cadence === "object" &&
              (s.cadence as { mode?: unknown }).mode === "nurture"
          )
        ) {
          issues.push(
            `Step "${step.id}" watches for a reply, but this flow runs a nurture series that pauses when the contact replies; turn off nurture mode or remove the replied goal.`
          );
        }
      }
    }

    // update_contact: the phone var must exist, and the step must actually
    // change something (at least one of addTags/removeTags, the union member
    // can't hold that refine).
    if (step.type === "update_contact") {
      if (!vars.has(step.phoneVar) && !ENGINE_VARS.has(step.phoneVar)) {
        issues.push(
          `Step "${step.id}" updates a contact using {{vars.${step.phoneVar}}} which no earlier step produces.`
        );
      }
      if (step.emailVar && !vars.has(step.emailVar) && !ENGINE_VARS.has(step.emailVar)) {
        issues.push(
          `Step "${step.id}" updates a contact using emailVar {{vars.${step.emailVar}}} which no earlier step produces.`
        );
      }
      if (!step.addTags && !step.removeTags) {
        issues.push(
          `Step "${step.id}" updates a contact but changes nothing; set addTags and/or removeTags.`
        );
      }
    }

    // upsert_customer keys/fills the customer from vars an EARLIER step
    // produced (the phone is required; name/email are optional fills).
    if (step.type === "upsert_customer") {
      const refs: Array<[string, string | undefined]> = [
        ["phoneVar", step.phoneVar],
        ["nameVar", step.nameVar],
        ["emailVar", step.emailVar],
        ["languageVar", step.languageVar]
      ];
      for (const [label, v] of refs) {
        if (v && !vars.has(v) && !ENGINE_VARS.has(v)) {
          issues.push(
            `Step "${step.id}" upserts a customer using ${label} {{vars.${v}}} which no earlier step produces.`
          );
        }
      }
    }

    // add_table_row: at least one mapped column (zod's .min(1) on the record
    // only guards the authoring shape, and the union member can't hold the
    // cross-field refine), the upsert key must name a mapped column, and the
    // contact phone var must exist.
    if (step.type === "add_table_row") {
      if (Object.keys(step.values).length === 0) {
        issues.push(
          `Step "${step.id}" adds a table row but maps no columns in values; add at least one column.`
        );
      }
      if (step.upsertKeyField && !Object.prototype.hasOwnProperty.call(step.values, step.upsertKeyField)) {
        issues.push(
          `Step "${step.id}" upserts on column "${step.upsertKeyField}" which is not one of its mapped columns.`
        );
      }
      if (
        step.contactPhoneVar &&
        !vars.has(step.contactPhoneVar) &&
        !ENGINE_VARS.has(step.contactPhoneVar)
      ) {
        issues.push(
          `Step "${step.id}" adds a table row using contactPhoneVar {{vars.${step.contactPhoneVar}}} which no earlier step produces.`
        );
      }
    }

    // The owner-mailbox send path is plain text (connected Gmail/Outlook);
    // attachments (screenshot or document) only exist on the AI coworker's
    // own Resend path.
    if (
      step.type === "send_email" &&
      (step.attachScreenshot || step.attachScreenshots || step.attachDocumentTemplate) &&
      step.fromConnectionId
    ) {
      issues.push(
        `Step "${step.id}" attaches a file but sends from a connected mailbox; attachments are only supported when sending from your AI coworker's email.`
      );
    }

    // A send_sms needs EXACTLY ONE recipient source: a templated `to`, a named
    // roster member (`toAgentName`), a var-resolved roster member
    // (`toAgentNameVar`), or `replyToGroup` (reply into the inbound group
    // thread). replyToGroup only makes sense for an SMS-triggered flow that can
    // carry participants.
    if (step.type === "send_sms") {
      // `to` is either absent or (by schema) a non-empty string, so a truthy
      // `to` means a recipient is configured. `toRef` is a fifth source (a
      // saved employee/contact resolved to a number at run time).
      const sources = [
        Boolean(step.to),
        Boolean(step.toAgentName),
        Boolean(step.toAgentNameVar),
        Boolean(step.replyToGroup),
        Boolean(step.toRef)
      ];
      const count = sources.filter(Boolean).length;
      if (count === 0) {
        issues.push(
          `Step "${step.id}" sends a text but has no recipient; set "to", "toAgentName", "toAgentNameVar", "toRef", or turn on replyToGroup.`
        );
      } else if (count > 1) {
        issues.push(
          `Step "${step.id}" sets more than one recipient; use only one of "to", "toAgentName", "toAgentNameVar", "toRef", or replyToGroup.`
        );
      }
      if (step.replyToGroup && def.trigger.channel !== "sms") {
        issues.push(
          `Step "${step.id}" replies to a group thread, which only works on an SMS-triggered flow.`
        );
      }
    }

    // A send_whatsapp needs EXACTLY ONE recipient source (same rule as
    // send_sms, minus replyToGroup, WhatsApp has no group-MMS reply path).
    if (step.type === "send_whatsapp") {
      const waSources = [
        Boolean(step.to),
        Boolean(step.toAgentName),
        Boolean(step.toAgentNameVar),
        Boolean(step.toRef)
      ];
      const waCount = waSources.filter(Boolean).length;
      if (waCount === 0) {
        issues.push(
          `Step "${step.id}" sends a WhatsApp message but has no recipient; set "to", "toAgentName", "toAgentNameVar", or "toRef".`
        );
      } else if (waCount > 1) {
        issues.push(
          `Step "${step.id}" sets more than one recipient; use only one of "to", "toAgentName", "toAgentNameVar", or "toRef".`
        );
      }
    }

    // The dynamic teammate recipient reads a var an EARLIER step must produce
    // (same scope rule as route_to_team's agentNameVar and wait_for_reply's
    // phoneVar). `claimed_agent` is an ENGINE_VARS entry, so the common
    // post-claim hand-off passes without an explicit producer step.
    if (
      (step.type === "send_sms" || step.type === "send_whatsapp") &&
      step.toAgentNameVar &&
      !vars.has(step.toAgentNameVar) &&
      !ENGINE_VARS.has(step.toAgentNameVar)
    ) {
      issues.push(
        `Step "${step.id}" picks its teammate from {{vars.${step.toAgentNameVar}}} which no earlier step produces.`
      );
    }

    // A run_agent needs EXACTLY ONE input source: rendered text (`input`)
    // or a document ref (`documentTemplate`). Enforced here because a
    // discriminatedUnion member can't hold a refine.
    if (step.type === "run_agent") {
      if (!step.input && !step.documentTemplate) {
        issues.push(
          `Step "${step.id}" runs an agent but has nothing to run it on; set "input" (text) or "documentTemplate" (a document).`
        );
      } else if (step.input && step.documentTemplate) {
        issues.push(
          `Step "${step.id}" sets both "input" and "documentTemplate"; use only one.`
        );
      }
    }

    // doc_extract record sinks: the contact phone may come from an earlier
    // step's var OR from one of THIS step's own extracted fields (the
    // document often carries the customer's number, extraction precedes
    // filing at runtime). The renewal date is extraction-only.
    if (step.type === "doc_extract" && step.fileAs) {
      const ownFields = new Set(step.fields.map((f) => f.name));
      if (
        step.fileAs.contactPhoneVar &&
        !vars.has(step.fileAs.contactPhoneVar) &&
        !ENGINE_VARS.has(step.fileAs.contactPhoneVar) &&
        !ownFields.has(step.fileAs.contactPhoneVar)
      ) {
        issues.push(
          `Step "${step.id}" links the filed document to {{vars.${step.fileAs.contactPhoneVar}}}, which no earlier step or extracted field produces.`
        );
      }
      if (step.fileAs.renewalDateField && !ownFields.has(step.fileAs.renewalDateField)) {
        issues.push(
          `Step "${step.id}" reads the renewal date from "${step.fileAs.renewalDateField}", which is not one of the step's extracted fields.`
        );
      }
    }

    // The MMS attachment reads the image URL from a var an EARLIER
    // generate_image step must have produced (same scope rule as urlVar).
    if (
      step.type === "send_sms" &&
      step.mediaUrlVar &&
      !vars.has(step.mediaUrlVar) &&
      !ENGINE_VARS.has(step.mediaUrlVar)
    ) {
      issues.push(
        `Step "${step.id}" attaches an image from {{vars.${step.mediaUrlVar}}} which no earlier step produces.`
      );
    }

    // The quiet-hours email fallback reads the lead email from a var an
    // EARLIER step must have produced (same scope rule as urlVar / when).
    if (
      step.type === "send_sms" &&
      step.quietHours?.emailFallbackVar &&
      !vars.has(step.quietHours.emailFallbackVar) &&
      !ENGINE_VARS.has(step.quietHours.emailFallbackVar)
    ) {
      issues.push(
        `Step "${step.id}" falls back to {{vars.${step.quietHours.emailFallbackVar}}} after hours, which no earlier step produces.`
      );
    }

    // attachScreenshot needs a screenshot: an EARLIER browse step with
    // `screenshot: true` (which is what stores the image the worker attaches).
    // attachScreenshots needs the named shots: every listed name must be
    // published by an earlier browse step's screenshotName, and "all" needs
    // at least one earlier capture. The route keep-for-owner opt-in
    // (ownerDirectAttachScreenshots) is checked the same way.
    if (
      step.type === "send_email" ||
      step.type === "route_to_team" ||
      step.type === "send_sms" ||
      step.type === "notify_lead_owner"
    ) {
      const attachLists: Array<[string, string[] | "all" | undefined]> = [
        ["attachScreenshots", step.attachScreenshots],
        ...(step.type === "route_to_team"
          ? [["ownerDirectAttachScreenshots", step.ownerDirectAttachScreenshots] as [
              string,
              string[] | "all" | undefined
            ]]
          : [])
      ];
      if (step.attachScreenshot && !screenshotCaptured) {
        issues.push(
          `Step "${step.id}" attaches a screenshot but no earlier browse step captures one.`
        );
      }
      for (const [field, attach] of attachLists) {
        if (attach === undefined) continue;
        if (attach === "all") {
          if (!screenshotCaptured) {
            issues.push(
              `Step "${step.id}" attaches all screenshots (${field}) but no earlier browse step captures one.`
            );
          }
        } else {
          for (const name of attach) {
            if (!screenshotNames.has(name)) {
              issues.push(
                `Step "${step.id}" attaches screenshot "${name}" (${field}) but no earlier browse step publishes it with screenshotName.`
              );
            }
          }
        }
      }
    }

    // route_to_team pins an offer to ONE roster member: by name (agentName) or by
    // a saved reference (agentRef). Use at most one, and a ref must be an EMPLOYEE
    //; a contact is not on the roster and could never claim the offer.
    if (step.type === "route_to_team") {
      if (step.agentName && step.agentRef) {
        issues.push(
          `Step "${step.id}" pins to both agentName and agentRef; use only one.`
        );
      }
      if (step.agentRef && step.agentRef.source !== "employee") {
        issues.push(
          `Step "${step.id}" routes to a contact, but route_to_team can only pin a team member; use an employee reference.`
        );
      }
      // Broadcast mode is exclusive with the single-agent pins: mixing them
      // would leave the worker with two contradictory offer sets.
      if (step.agentNames && (step.agentName || step.agentRef)) {
        issues.push(
          `Step "${step.id}" sets agentNames alongside agentName/agentRef; broadcast and single-agent pinning are mutually exclusive.`
        );
      }
      // broadcastAll resolves its own offer set (the whole active roster) at
      // execution time, any pinned recipient option alongside it would
      // leave the worker with two contradictory offer sets.
      if (step.broadcastAll && (step.agentName || step.agentRef || step.agentNames)) {
        issues.push(
          `Step "${step.id}" sets broadcastAll alongside agentName/agentRef/agentNames; broadcastAll offers the whole active roster and is mutually exclusive with pinned recipients.`
        );
      }
      // The tag filter narrows a whole-roster rotation or broadcastAll
      // fan-out. Against an explicitly NAMED list or pin it is a
      // contradiction: the author already said exactly who to offer, and
      // silently dropping some of those names by tag is the kind of
      // surprise a fail-safe cannot rescue.
      if (
        step.teamTagTemplate &&
        (step.agentName || step.agentRef || step.agentNames || step.agentNameVar)
      ) {
        issues.push(
          `Step "${step.id}" sets teamTagTemplate on a pinned or named-list route; the tag filter narrows a whole-roster rotation or broadcast and cannot be combined with pinned recipients.`
        );
      }
      // The dynamic pin decides pinned-vs-not at execution time from the
      // var's value, so any static pin or broadcast alongside it would give
      // the worker two contradictory answers.
      if (
        step.agentNameVar &&
        (step.agentName || step.agentRef || step.agentNames || step.broadcastAll)
      ) {
        issues.push(
          `Step "${step.id}" sets agentNameVar alongside another pin/broadcast option; the dynamic pin is mutually exclusive with agentName/agentRef/agentNames/broadcastAll.`
        );
      }
      // The dynamic pin reads a var an EARLIER step must produce (same scope
      // rule as wait_for_reply.phoneVar).
      if (
        step.agentNameVar &&
        !vars.has(step.agentNameVar) &&
        !ENGINE_VARS.has(step.agentNameVar)
      ) {
        issues.push(
          `Step "${step.id}" pins via {{vars.${step.agentNameVar}}} which no earlier step produces.`
        );
      }
      // Duplicate names in one broadcast would double-text a teammate and
      // corrupt the per-recipient offer state.
      if (step.agentNames) {
        const seen = new Set<string>();
        for (const name of step.agentNames) {
          const key = name.trim().toLowerCase();
          if (seen.has(key)) {
            issues.push(
              `Step "${step.id}" lists "${name}" more than once in agentNames.`
            );
            break;
          }
          seen.add(key);
        }
      }
      // The keep-for-owner rule is a pair: a condition without the owner SMS
      // (or vice versa) would silently do nothing, so reject half a rule.
      if (Boolean(step.ownerDirectWhen) !== Boolean(step.ownerDirectTemplate)) {
        issues.push(
          `Step "${step.id}" must set ownerDirectWhen and ownerDirectTemplate together (the keep-for-owner rule needs both the condition and the owner SMS).`
        );
      }
      // Same scope rule as `when`: the condition may only reference a var an
      // EARLIER step produced.
      if (
        step.ownerDirectWhen &&
        !vars.has(step.ownerDirectWhen.var) &&
        !ENGINE_VARS.has(step.ownerDirectWhen.var)
      ) {
        issues.push(
          `Step "${step.id}" has an ownerDirectWhen condition on {{vars.${step.ownerDirectWhen.var}}} which no earlier step produces.`
        );
      }
      // Owner-direct media only exists on the keep-for-owner path.
      if (step.ownerDirectAttachScreenshots && !step.ownerDirectWhen) {
        issues.push(
          `Step "${step.id}" sets ownerDirectAttachScreenshots without ownerDirectWhen (it only applies to the keep-for-owner alert).`
        );
      }
      // Nudges only exist on the keep-for-owner path.
      if (step.ownerDirectNudges && !step.ownerDirectWhen) {
        issues.push(
          `Step "${step.id}" sets ownerDirectNudges without ownerDirectWhen (nudges only apply to the keep-for-owner alert).`
        );
      }
    }

    // A `when` guard may only reference a var an EARLIER step produced (same
    // scope rule as urlVar/templates; checked before this step's own vars are
    // registered below).
    if (step.when && !vars.has(step.when.var) && !ENGINE_VARS.has(step.when.var)) {
      issues.push(
        `Step "${step.id}" has a "when" condition on {{vars.${step.when.var}}} which no earlier step produces.`
      );
    }

    // Register the vars this step produces (visible to LATER steps only).
    if (step.type === "extract_url") {
      vars.add(step.saveAs);
    } else if (step.type === "browse_extract") {
      for (const f of step.fields ?? []) vars.add(f.name);
      for (const l of step.extractLinks ?? []) vars.add(l.name);
      for (const rule of step.forceWhenText ?? []) {
        for (const key of Object.keys(rule.set)) vars.add(key);
      }
      if (step.screenshot || step.screenshotName) screenshotCaptured = true;
      if (step.screenshotName) screenshotNames.add(step.screenshotName);
    } else if (step.type === "extract_text") {
      for (const f of step.fields) vars.add(f.name);
    } else if (step.type === "email_extract") {
      for (const f of step.fields) vars.add(f.name);
      // A no-match writes these instead of the fields, so they are produced
      // vars in exactly the same sense (and usually the same names).
      for (const k of Object.keys(step.noMatchVars ?? {})) vars.add(k);
    } else if (step.type === "doc_extract") {
      for (const f of step.fields) vars.add(f.name);
    } else if (step.type === "browse_action") {
      // Same-pass extraction registers its produced vars for LATER steps, just
      // like browse_extract.
      for (const f of step.fields ?? []) vars.add(f.name);
      if (step.missingControlSaveAs) vars.add(step.missingControlSaveAs);
      // A forEachLink sweep publishes its measured outcome when it ends:
      // `<id>_updated` (items whose sequence completed, across every chained
      // pass) and `<id>_left` (items still listed when the loop stopped), so
      // a later step can alert on what the sweep actually delivered instead
      // of re-deriving it from assumptions about the cap.
      if (step.forEachLink) for (const v of forEachOutcomeVars(step.id)) vars.add(v);
      if (step.screenshot || step.screenshotName) screenshotCaptured = true;
      if (step.screenshotName) screenshotNames.add(step.screenshotName);
    } else if (step.type === "http_call" && step.saveAs) {
      vars.add(step.saveAs);
    } else if (step.type === "recall_url") {
      vars.add(step.saveAs);
    } else if (step.type === "wait_for_reply") {
      // The reply text ("" on timeout) becomes a var for later `when` branches.
      vars.add(step.saveAs ?? "reply_text");
    } else if (step.type === "place_ai_call") {
      // The call outcome (transferred/answered/no_answer/not_placed/failed)
      // becomes a var for later `when` branches, alongside the two companion
      // vars every call also produces (see callOutcomeCompanionVars).
      const outcomeVar = step.saveAs ?? "call_outcome";
      vars.add(outcomeVar);
      for (const v of callOutcomeCompanionVars(outcomeVar)) vars.add(v);
    } else if (step.type === "warm_call") {
      for (const v of warmCallProducedVars(step.saveAs)) vars.add(v);
    } else if (step.type === "wait_for_call") {
      const outcomeVar = step.saveAs ?? "call_outcome";
      vars.add(outcomeVar);
      // Same two companions place_ai_call publishes, because the RUN produces
      // them here too: this step shares the awaiting_call park and the timeout
      // sweep, so its "no_call" outcome reaches callOutcomeLabel and lands as
      // {{vars.<saveAs>_label}} ("no call came in"). Registering them only for
      // the dialing step meant a flow that templated that phrase failed to
      // save while the var existed at run time (Amy Laidlaw's HomeLight run
      // 5ac0ee1b carried both).
      for (const v of callOutcomeCompanionVars(outcomeVar)) vars.add(v);
      // What the AI captured on the call. The exact set depends on the voice
      // flow's captureFields, which lives in a DIFFERENT flow and cannot be read
      // from here, so the standard intake fields are registered: an unregistered
      // one would fail authoring for a var the run really does produce.
      for (const f of WAIT_FOR_CALL_CAPTURED_FIELDS) {
        vars.add(`${step.capturePrefix ?? "call_"}${f}`);
      }
      // A backfill target is only ever FILLED here, never created from nothing,
      // but registering it keeps a flow valid whose canonical var has no other
      // producer (a referral the partner never released anything for).
      for (const b of step.backfill ?? []) vars.add(b.to);
    } else if (step.type === "classify") {
      vars.add(step.saveAs);
    } else if (step.type === "generate_image") {
      vars.add(step.saveAs);
    } else if (step.type === "math") {
      vars.add(step.saveAs);
    } else if (step.type === "check_calendar") {
      vars.add(step.saveAs);
    } else if (step.type === "share_document" && step.saveAs) {
      vars.add(step.saveAs);
    } else if (step.type === "add_table_row" && step.saveAs) {
      vars.add(step.saveAs);
    } else if (step.type === "run_agent") {
      vars.add(step.saveAs);
      // Filing exposes the filed document's id/title to later templates.
      if (step.saveDocument) {
        vars.add(`${step.saveAs}_document_id`);
        vars.add(`${step.saveAs}_document_title`);
      }
    }
  };

  const walkSteps = (steps: FlowStep[], depth: number): void => {
    for (const step of steps) visitStep(step, depth);
  };

  walkSteps(def.steps, 0);

  // approval_gate.allowModify.redraftStepId must name a real step. Checked
  // AFTER the walk against the full id set, not during it: the normal shape
  // is draft-then-gate (a backward reference), but a branch can legitimately
  // put the gate ahead of its redraft target, and a rewind to a step that
  // does not exist would park the run with nothing able to resume it.
  for (const [gateId, target] of redraftTargets) {
    if (!seenIds.has(target)) {
      issues.push(
        `Step "${gateId}" can be modified back to step "${target}", which this flow does not contain.`
      );
    }
  }

  if (totalSteps > MAX_TOTAL_STEPS) {
    issues.push(
      `This flow has ${totalSteps} steps in total (including branch paths); the limit is ${MAX_TOTAL_STEPS}.`
    );
  }

  return issues;
}

/**
 * Parse + fully validate an AiFlow definition. Throws `AiFlowValidationError`
 * with a flat issue list on any shape or semantic failure; returns the typed
 * definition on success.
 */
export function parseAiFlowDefinition(input: unknown): AiFlowDefinition {
  const parsed = aiFlowDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (i) => `${i.path.join(".") || "(root)"}: ${i.message}`
    );
    throw new AiFlowValidationError("Invalid AiFlow definition", issues);
  }
  const semanticIssues = validateDefinitionSemantics(parsed.data);
  if (semanticIssues.length > 0) {
    throw new AiFlowValidationError("Invalid AiFlow definition", semanticIssues);
  }
  return parsed.data;
}

// ── Best-effort salvage (AI-assist authoring) ────────────────────────────────

/** What salvageFlowDefinition returns: a VALID definition + what was changed. */
export type SalvagedFlow = { definition: AiFlowDefinition; warnings: string[] };

const STEP_ISSUE_RE = /Step "([^"]+)"/;

/**
 * Targeted mend for a step-scoped semantic issue: strip the one broken knob
 * and keep the step where that is safe, or return null to have the step
 * dropped. The mends only ever REMOVE configuration, a mended step does
 * strictly less than the AI asked for, never something different.
 */
function mendStepForIssue(step: Record<string, unknown>, issue: string): boolean {
  // A screenshot attachment with no earlier capture (or an unsupported
  // sender): the send itself is still what the owner wants, just without
  // the attachment.
  const attachField = /\((attachScreenshots|ownerDirectAttachScreenshots)\)/.exec(issue)?.[1];
  if (attachField && /attaches (?:all screenshots|screenshot ")/.test(issue)) {
    delete step[attachField];
    return true;
  }
  if (/attaches a screenshot/.test(issue)) {
    delete step.attachScreenshot;
    return true;
  }
  // Owner-direct media without the keep-for-owner rule: drop only that
  // opt-in, keep the route and any offer screenshots.
  if (/ownerDirectAttachScreenshots without/.test(issue)) {
    delete step.ownerDirectAttachScreenshots;
    return true;
  }
  if (/can't combine forEachLink with screenshotName/.test(issue)) {
    delete step.screenshotName;
    return true;
  }
  // sleep mixing wait modes: keep the relative wait when present (it's
  // self-contained), else the time-of-day pair; the date-anchored modes are
  // dropped either way (their templates may reference broken vars).
  if (/mixes wait modes/.test(issue)) {
    if (step.minutes !== undefined) {
      delete step.untilTime;
      delete step.timezone;
    }
    delete step.untilDateTemplate;
    delete step.relativeToTemplate;
    delete step.offsetMinutes;
    return true;
  }
  // Double pin: agentName is the AI-authorable one; refs come from the editor.
  if (/pins to both agentName and agentRef/.test(issue)) {
    delete step.agentRef;
    return true;
  }
  // Half a keep-for-owner rule: drop the half-configured pair.
  if (/ownerDirectWhen and ownerDirectTemplate together/.test(issue)) {
    delete step.ownerDirectWhen;
    delete step.ownerDirectTemplate;
    return true;
  }
  // An MMS attachment var no earlier step produces: the text itself is still
  // what the owner wants, send it without the image.
  if (/attaches an image from/.test(issue)) {
    delete step.mediaUrlVar;
    return true;
  }
  // A browse step whose urlVar no earlier step produces but which also
  // carries a fixed url: strip the optional urlVar and keep the step
  // browsing the fixed page. A urlVar-only step has nothing to fall back
  // to, so it is dropped.
  if (/browses urlVar/.test(issue) && typeof step.url === "string" && step.url) {
    delete step.urlVar;
    return true;
  }
  // A generate_image whose source-image template references an unproduced
  // var: keep the generation, drop the edit source, only when the bad var
  // is confined to inputImageTemplate (a broken promptTemplate still drops
  // the step; an image prompt without its subject would be nonsense).
  const badVar = /uses \{\{vars\.(\w+)\}\} before/.exec(issue)?.[1];
  if (
    badVar &&
    typeof step.inputImageTemplate === "string" &&
    step.inputImageTemplate.includes(`vars.${badVar}`) &&
    !(typeof step.promptTemplate === "string" && step.promptTemplate.includes(`vars.${badVar}`))
  ) {
    delete step.inputImageTemplate;
    return true;
  }
  // Multiple SMS recipients: keep the strongest single source.
  if (/sets more than one recipient/.test(issue)) {
    if (step.to) {
      delete step.toAgentName;
      delete step.toAgentNameVar;
      delete step.toRef;
      delete step.replyToGroup;
    } else if (step.toAgentName) {
      delete step.toAgentNameVar;
      delete step.toRef;
      delete step.replyToGroup;
    } else if (step.toAgentNameVar) {
      delete step.toRef;
      delete step.replyToGroup;
    } else {
      delete step.toRef;
    }
    return true;
  }
  return false;
}

function salvagedDebugOptions(
  raw: Record<string, unknown>
): { debugLevel?: "off" | "screens" | "max"; debugMaxUntil?: string } {
  const level = raw.debugLevel;
  const debugLevel = level === "off" || level === "screens" ? level : undefined;
  return {
    ...(debugLevel ? { debugLevel } : {})
  };
}

/**
 * Best-effort salvage of an AI-authored definition that failed validation.
 *
 * Instead of bouncing the owner with an error, keep everything that IS valid
 * and mechanically repair or remove what is not, returning a definition that
 * passes `parseAiFlowDefinition` plus a plain-English list of what changed.
 * The result loads into the builder (new AI drafts start DISABLED there), so
 * the owner reviews the salvaged flow rather than retyping their description.
 *
 * Salvage only ever SUBTRACTS: invalid steps/triggers/knobs are removed, and
 * an ununderstandable trigger falls back to Run-now, nothing is invented
 * beyond the placeholder step required when no step survives.
 *
 * Returns null when there is nothing usable at all (not an object, or the
 * salvage loop can't converge), the caller then surfaces the plain error.
 */
export function salvageFlowDefinition(candidate: unknown): SalvagedFlow | null {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const raw = candidate as Record<string, unknown>;
  const warnings: string[] = [];

  // Trigger: keep it when valid; otherwise fall back to Run-now.
  let trigger: FlowTrigger;
  const trigParse = triggerSchema.safeParse(raw.trigger);
  if (trigParse.success) {
    trigger = trigParse.data;
  } else {
    trigger = { channel: "manual" };
    warnings.push(
      'The trigger could not be understood, so this flow starts from the Run-now button for now, pick the right "Starts when" in the editor.'
    );
  }

  // Extra triggers (OR set): keep the valid non-voice ones, up to the cap.
  let triggers: FlowTrigger[] | undefined;
  if (Array.isArray(raw.triggers)) {
    const kept: FlowTrigger[] = [];
    let dropped = 0;
    for (const t of raw.triggers) {
      const p = triggerSchema.safeParse(t);
      if (p.success && p.data.channel !== "voice" && kept.length < 4) kept.push(p.data);
      else dropped += 1;
    }
    if (dropped > 0) warnings.push(`Removed ${dropped} additional trigger(s) that couldn't be used.`);
    if (kept.length > 0) triggers = kept;
  }

  // Pre-mend from_matches conditions across the trigger set: the exactly-one
  // sender rule is semantic (zod passes both-or-neither), and a malformed
  // condition would otherwise force the manual-trigger fallback below.
  for (const trig of [trigger, ...(triggers ?? [])]) {
    const conds = (trig as { conditions?: TriggerCondition[] }).conditions;
    if (!Array.isArray(conds)) continue;
    const kept = conds.filter(
      (c) => c.type !== "from_matches" || (!c.value !== !c.ref)
    );
    if (kept.length !== conds.length) {
      warnings.push('Removed a "from matches" condition that had no usable sender.');
      (trig as { conditions?: TriggerCondition[] }).conditions = kept;
    }
  }

  // Steps: mint/dedupe ids, then keep each step that parses (retrying once
  // without its `when` guard, a malformed guard is a common single fault).
  const seenIds = new Set<string>();
  const steps: FlowStep[] = [];
  const rawSteps = Array.isArray(raw.steps) ? raw.steps.slice(0, 25) : [];
  if (Array.isArray(raw.steps) && raw.steps.length > 25) {
    warnings.push(
      `Removed ${raw.steps.length - 25} step(s) past the 25-step limit (kept the first 25).`
    );
  }
  for (let i = 0; i < rawSteps.length; i++) {
    const s = rawSteps[i];
    if (!s || typeof s !== "object") {
      warnings.push(`Removed step ${i + 1}: it wasn't a usable step at all.`);
      continue;
    }
    const step = { ...(s as Record<string, unknown>) };
    let id = typeof step.id === "string" && step.id.trim() ? step.id.trim().slice(0, 60) : `s${i + 1}`;
    while (seenIds.has(id)) id = `${id.slice(0, 55)}_${i + 1}`;
    step.id = id;
    let parsed = stepSchema.safeParse(step);
    if (!parsed.success && step.when !== undefined) {
      const { when: _when, ...rest } = step;
      parsed = stepSchema.safeParse(rest);
      if (parsed.success) {
        warnings.push(`Removed a broken run-condition from step ${i + 1} ("${String(step.type)}").`);
      }
    }
    if (!parsed.success) {
      warnings.push(
        `Removed step ${i + 1}${typeof step.type === "string" ? ` ("${step.type}")` : ""}: it was missing required details.`
      );
      continue;
    }
    seenIds.add(id);
    steps.push(parsed.data);
  }

  const options =
    raw.options && typeof raw.options === "object" && !Array.isArray(raw.options)
      ? {
          suppressDefaultReply:
            (raw.options as Record<string, unknown>).suppressDefaultReply === true || undefined,
          captureStepScreenshots:
            (raw.options as Record<string, unknown>).captureStepScreenshots === true || undefined,
          starAlerts:
            (raw.options as Record<string, unknown>).starAlerts === true || undefined,
          skipIfBooked:
            (raw.options as Record<string, unknown>).skipIfBooked === false
              ? false
              : undefined,
          checkBookingLinkBeforeInactive:
            (raw.options as Record<string, unknown>).checkBookingLinkBeforeInactive ===
            false
              ? false
              : undefined,
          // An owner's digest preference has to survive a repair. Salvage runs
          // on an EDIT of a live flow too, so dropping it here would silently
          // un-mute a flow the owner muted, and the next daily summary would be
          // the noise they turned off.
          ...salvagedDebugOptions(raw.options as Record<string, unknown>),
          hideFromDigest:
            (raw.options as Record<string, unknown>).hideFromDigest === true || undefined
        }
      : undefined;

  // Semantic repair loop: mend or remove the step each issue names; a
  // non-step (trigger/voice-shape) issue forces the Run-now fallback once.
  let triggerReset = trigParse.success === false;
  for (let guard = 0; guard < 60; guard++) {
    if (steps.length === 0) {
      // A voice flow can only hold voice steps, so the notify-me placeholder
      // below would be rejected (and re-injected) forever, a voice trigger
      // with no surviving call steps falls back to Run-now first.
      if (trigger.channel === "voice") {
        trigger = { channel: "manual" };
        triggers = undefined;
        triggerReset = true;
        warnings.push(
          "The voice flow had no usable call steps left, so it starts from the Run-now button for now."
        );
      }
      steps.push({
        id: "s1",
        type: "notify_owner",
        message:
          "Your automation ran. (The AI draft needed manual attention, open this flow in the editor to finish it.)"
      });
      warnings.push(
        "No usable steps survived, so a simple notify-me step was added as a starting point."
      );
    }
    const def: AiFlowDefinition = {
      version: 1,
      trigger,
      ...(triggers && triggers.length > 0 ? { triggers } : {}),
      steps,
      ...(options ? { options } : {})
    };
    const issues = validateDefinitionSemantics(def);
    if (issues.length === 0) {
      // Belt-and-braces zod re-parse: strips any keys the mends left behind
      // so the result is exactly what parseAiFlowDefinition would accept.
      const finalParse = aiFlowDefinitionSchema.safeParse(def);
      /* c8 ignore next -- zod + semantics both passed above; defensive only */
      if (!finalParse.success) return null;
      return { definition: finalParse.data, warnings };
    }
    const issue = issues[0];
    const stepMatch = STEP_ISSUE_RE.exec(issue);
    if (stepMatch) {
      const idx = steps.findIndex((s) => s.id === stepMatch[1]);
      /* c8 ignore next 2 -- semantics always name a present step; defensive only */
      if (idx === -1) return null;
      const mutable = steps[idx] as unknown as Record<string, unknown>;
      if (mendStepForIssue(mutable, issue)) {
        warnings.push(`Adjusted step ${idx + 1} ("${steps[idx].type}"): ${issue}`);
      } else {
        warnings.push(`Removed step ${idx + 1} ("${steps[idx].type}"): ${issue}`);
        steps.splice(idx, 1);
      }
      continue;
    }
    // Trigger-level / voice-shape issue: fall back to Run-now once (which also
    // invalidates any voice steps, the loop then removes them), then give up.
    // (Under a manual trigger no non-step issues remain, so the second-reset
    // bail is defensive.)
    /* c8 ignore next */
    if (triggerReset) return null;
    triggerReset = true;
    trigger = { channel: "manual" };
    triggers = undefined;
    warnings.push(
      `The trigger setup couldn't be repaired (${issue}), the flow starts from the Run-now button for now.`
    );
  }
  /* c8 ignore next 2 -- the loop always converges (every pass removes something) */
  return null;
}

/** A short, human summary of a definition for list/run UIs. */
export function summarizeDefinition(def: AiFlowDefinition): string {
  const t = def.trigger;
  let trigPart: string;
  switch (t.channel) {
    case "sms":
      trigPart =
        t.conditions.length === 0
          ? "When any inbound SMS"
          : `When SMS matching ${t.conditions.length} condition(s)`;
      break;
    case "manual":
      trigPart = "On demand";
      break;
    case "schedule":
      trigPart =
        t.everyMinutes !== undefined
          ? `Every ${formatDurationMinutes(t.everyMinutes)}`
          : `Daily at ${t.time} (${t.timezone})`;
      break;
    case "email":
      trigPart =
        t.conditions.length === 0
          ? "When any inbound email"
          : `When email matching ${t.conditions.length} condition(s)`;
      break;
    case "tenant_email":
      trigPart =
        t.conditions.length === 0
          ? "When the AI mailbox receives any email"
          : `When AI mailbox email matches ${t.conditions.length} condition(s)`;
      break;
    case "webhook":
      trigPart =
        t.conditions.length === 0
          ? "When any webhook event arrives"
          : `When a webhook event matches ${t.conditions.length} condition(s)`;
      break;
    case "calendar": {
      const what =
        t.on === "event_start"
          ? `${formatDurationMinutes(t.leadMinutes ?? 0)} before a calendar event starts`
          : t.on === "event_end"
            ? t.followMinutes !== undefined && t.followMinutes > 0
              ? `${formatDurationMinutes(t.followMinutes)} after a calendar event ends`
              : "When a calendar event ends"
            : t.on === "event_canceled"
              ? "When a calendar event is canceled"
              : "When a calendar event is created";
      trigPart =
        t.conditions.length === 0
          ? what
          : `${what} (matching ${t.conditions.length} condition(s))`;
      break;
    }
    case "contact_created":
      trigPart =
        t.conditions.length === 0
          ? "When a contact is created"
          : `When a contact is created (matching ${t.conditions.length} condition(s))`;
      break;
    case "tag_changed":
      trigPart = `When the tag ${t.tag ? `"${t.tag}" ` : ""}is ${t.change ?? "added"}`;
      break;
    case "owner_assigned":
      trigPart = "When a contact is assigned an owner";
      break;
    case "birthday":
      trigPart = `On a contact's birthday (at ${t.time ?? "09:00"})`;
      break;
    case "inbound_call_completed":
      trigPart =
        t.conditions.length === 0
          ? "When an inbound call ends"
          : `When an inbound call ends (matching ${t.conditions.length} condition(s))`;
      break;
    case "voice":
      trigPart =
        t.direction === "outbound"
          ? "When you place an outbound call"
          : `When a call comes in from ${t.fromE164 ?? t.fromRef?.label ?? "a saved contact"}`;
      break;
  }
  // Additional OR triggers get a compact count; the primary keeps its prose.
  const extra = def.triggers?.length ?? 0;
  if (extra > 0) trigPart += ` (or ${extra} other trigger${extra === 1 ? "" : "s"})`;
  const stepTypes = def.steps.map((s) => s.type).join(" -> ");
  return `${trigPart}: ${stepTypes}`;
}
