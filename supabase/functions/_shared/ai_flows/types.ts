/**
 * AiFlows shared type definitions (the JSONB `definition` shape stored on
 * `ai_flows.definition`).
 *
 * This is the single canonical description of an automation. The Deno engine
 * (engine.ts, consumed by the ai-flow-worker + telnyx-sms-inbound trigger hook)
 * imports these types; the Next.js authoring side mirrors them with a zod
 * schema in src/lib/ai-flows/schema.ts (kept in sync deliberately, the same way
 * the Deno chat_spend_cap mirrors the Node chat-worker fuse).
 *
 * Pure type-only module: no runtime statements, so it contributes nothing to
 * coverage.
 */

export const AI_FLOW_DEFINITION_VERSION = 1 as const;

/** A single trigger condition. All conditions on a trigger are AND-ed. */
export type TriggerCondition =
  | { type: "contains"; value: string; caseInsensitive?: boolean }
  | { type: "regex"; value: string; caseInsensitive?: boolean }
  | { type: "has_url" }
  // Exactly one of value / ref (validated at author time). With `ref`, the
  // sender matches when it contains ANY of the referenced person's LIVE
  // identity values (phone + aliases + email, resolved by the trigger hook
  // via resolveFromMatchesRefValues just before evaluation).
  | { type: "from_matches"; value?: string; ref?: ContactRef; caseInsensitive?: boolean }
  // Picker-only (the flow editor Page picker writes this; the generic
  // condition dropdown never offers it). Exact equality on one of the two
  // id fields a Meta webhook event carries as a flattened `field: value`
  // line. Kept in sync with the zod conditionSchema in
  // src/lib/ai-flows/schema.ts.
  | { type: "field_equals"; field: "page_id" | "instagram_account_id"; value: string };

/**
 * Inbound-SMS trigger. Conditions are evaluated against a CORRELATION WINDOW:
 * the inbound message plus the recent prior messages from the same sender
 * within `correlationWindowMinutes`, so a lead that arrives as "text" then
 * "link" in two separate SMS still matches.
 */
export type SmsTrigger = {
  channel: "sms";
  /** Look back this many minutes of the sender's messages. Default 10. */
  correlationWindowMinutes?: number;
  /** AND-ed conditions; empty means "match every inbound SMS". */
  conditions: TriggerCondition[];
};

/**
 * Manual-only trigger: the flow never starts on its own, the owner starts it
 * from the dashboard "Run now" button (optionally with input text that
 * populates {{trigger.windowText}} / {{trigger.url}}). Any flow, regardless
 * of channel, can ALSO be run manually; this channel just opts out of every
 * automatic start.
 */
export type ManualTrigger = {
  channel: "manual";
};

/**
 * Clock trigger: the worker's cron tick enqueues a run when the schedule is
 * due. Exactly one mode:
 *   - daily: `time` ("HH:MM") in `timezone`, optionally limited to
 *     `daysOfWeek` (0=Sunday..6=Saturday);
 *   - interval: `everyMinutes` (>= 15).
 * Exactly-once per occurrence via ai_flow_runs.dedupe_key, so a tick that
 * fires late or twice never double-enqueues.
 */
export type ScheduleTrigger = {
  channel: "schedule";
  /** IANA zone for `time` (required in daily mode). */
  timezone?: string;
  /** Daily wall-clock time, 24h "HH:MM". */
  time?: string;
  /** Days `time` applies (0=Sun..6=Sat). Default: every day. */
  daysOfWeek?: number[];
  /** Interval mode: run every N minutes (>= 15). */
  everyMinutes?: number;
};

/**
 * Inbound-email trigger: the app polls the owner's connected mailbox
 * (workspace_oauth_connections.id, direct Gmail/Outlook) for recent
 * messages and evaluates the same condition set over subject + body text
 * (`from_matches` tests the sender address). Trigger scope: windowText =
 * subject + body, url = first link in it, from = sender address.
 */
export type EmailTrigger = {
  channel: "email";
  /** Mailbox to watch (workspace_oauth_connections.id). */
  connectionId: string;
  /** AND-ed conditions; empty means "match every inbound email". */
  conditions: TriggerCondition[];
};

/**
 * Inbound trigger on the AI coworker's OWN dedicated mailbox
 * (`<tenant>@<platform domain>`). Push-based (Cloudflare Email Routing ->
 * /api/email/inbound enqueues the run) so there is NO connectionId, the
 * mailbox is implicit per business. Same condition semantics as EmailTrigger.
 */
export type TenantEmailTrigger = {
  channel: "tenant_email";
  /** AND-ed conditions; empty means "match every inbound email". */
  conditions: TriggerCondition[];
};

/**
 * Inbound-webhook trigger: an authenticated POST to the public API
 * (`/api/public/v1/flow-events`, bearer = the tenant's `nck_` key) enqueues a
 * run for every enabled webhook flow whose conditions match. Push-based like
 * TenantEmailTrigger, the endpoint flattens the event payload into
 * windowText, so extract_text and templating work unchanged. This is how
 * external lead sources (e.g. Meta Lead Ads via a Zapier/Make bridge) start a
 * flow without a phone/email/browser trigger.
 */
export type WebhookTrigger = {
  channel: "webhook";
  /** AND-ed conditions; empty means "match every event". */
  conditions: TriggerCondition[];
};

/**
 * Calendar-event trigger: the app polls a connected calendar via
 * /api/internal/aiflow-calendar-poll, kicked each worker tick. Fires when an
 * event is created (`on: "event_created"`) or `leadMinutes` before an event's
 * start (`on: "event_start"`). `calendar` scopes which calendar(s) are
 * watched: the account's primary, the shared team calendar, or both
 * (default). `connectionId` pins one workspace account; omitted keeps the
 * automatic resolver. `perGuest` enqueues one run per guest. Trigger scope:
 * windowText = title + description + location + attendees, from = organizer
 * email, plus guest_email / guest_name / guest_phone on a per-guest run.
 * Exactly-once per event (or per guest, or per occurrence in event_start
 * mode) via ai_flow_runs.dedupe_key.
 */
export type CalendarTrigger = {
  channel: "calendar";
  /** Which calendar(s) to watch. Default "both". */
  calendar?: "primary" | "shared" | "both";
  /**
   * Workspace connection row id to watch. Omitted: the automatic account.
   */
  connectionId?: string;
  /** One run per guest. Omitted / false: one run per event. */
  perGuest?: boolean;
  /** event_canceled fires when a watched event is cancelled/deleted. */
  on: "event_created" | "event_start" | "event_end" | "event_canceled";
  /** event_start only: run this many minutes before the event starts. */
  leadMinutes?: number;
  /**
   * event_end only: run this many minutes AFTER the event's actual end time
   * (0 / omitted = right when it ends). Anchored to the event's real end, so
   * follow-ups track the appointment's true length.
   */
  followMinutes?: number;
  /** AND-ed conditions; empty means "match every event". */
  conditions: TriggerCondition[];
};

/**
 * Inbound-voice trigger: a call FROM `fromE164` to a business voice number fires
 * this flow. Unlike every other channel it does NOT enqueue an ai_flow_run, the
 * Telnyx voice webhook resolves the matching enabled voice flow in real time and
 * drives the call-control state machine from its compiled steps. The async
 * worker never claims a voice flow (the cron/sms/email enqueue paths skip them).
 */
export type VoiceTrigger = {
  channel: "voice";
  /**
   * E.164 caller id that fires inbound routing (e.g. a partner's transfer line).
   * Inbound flows need exactly one of fromE164 / fromRef; omitted for outbound
   * (direction === "outbound").
   */
  fromE164?: string;
  /**
   * Dynamic caller match: the flow fires when the caller's number is one of the
   * referenced person's LIVE numbers (employee phone, or contact number +
   * merge aliases), resolved by the voice webhook at call time.
   */
  fromRef?: ContactRef;
  /**
   * "outbound" marks an owner-placed call flow (a single outbound_call step) run
   * by the origination edge function. Omitted ⇒ inbound.
   */
  direction?: "outbound";
  /**
   * Optional auto-dial schedule (OUTBOUND only), same daily/interval shape as
   * ScheduleTrigger. When set, the ai-flow-worker sweep places the call on each
   * due occurrence (exactly-once via voice_outbound_dial_log). Omitted ⇒ manual.
   */
  timezone?: string;
  time?: string;
  daysOfWeek?: number[];
  everyMinutes?: number;
};

/**
 * Contact-event trigger: a NEW contact landed on the Contacts page (created
 * from the dashboard, a CSV/lead import, or a flow's upsert_customer step).
 * Push-based: the write sites call enqueueContactEventRuns (see
 * _shared/ai_flows/contact_events.ts). Conditions evaluate over a "key:
 * value" text of the contact's fields; `from` is the contact's phone.
 */
export type ContactCreatedTrigger = {
  channel: "contact_created";
  conditions: TriggerCondition[];
};

/**
 * Contact-event trigger: a tag was added to / removed from a contact,
 * dashboard edits and update_contact flow steps both fire it. `tag` narrows
 * to one tag (case-insensitive); omitted matches any tag. `change` defaults
 * to "added". Loop-guarded: the flow whose own update_contact step wrote the
 * tag never retriggers itself.
 */
export type TagChangedTrigger = {
  channel: "tag_changed";
  tag?: string;
  change?: "added" | "removed";
  conditions: TriggerCondition[];
};

/**
 * Contact-event trigger: a roster member became the contact's owner (a
 * route_to_team claim auto-assigned it, or a manual assignment from the
 * contact page).
 */
export type OwnerAssignedTrigger = {
  channel: "owner_assigned";
  conditions: TriggerCondition[];
};

/**
 * Birthday trigger: fires once per year per contact whose stored birthday
 * (contacts.birthday) is today in `timezone` (default: the business
 * timezone), at/after local `time` (default 09:00). Swept by the worker's
 * cron tick; exactly-once via dedupe key `bday:<contactId>:<year>`.
 */
export type BirthdayTrigger = {
  channel: "birthday";
  /** Local send time, 24h "HH:MM". Default "09:00". */
  time?: string;
  /** IANA zone for `time`. Default: the business timezone. */
  timezone?: string;
  conditions: TriggerCondition[];
};

/**
 * Inbound call ended. The voice bridge posts after it saves a completed
 * inbound transcript, and the app enqueues one run per matching flow.
 * Distinct from `voice`, which drives the live call and writes no run row.
 * Omitted `reenrollAfterDays` means 60. `options.allowReentry: false`
 * means never again, and the day window is ignored.
 */
export type InboundCallCompletedTrigger = {
  channel: "inbound_call_completed";
  conditions: TriggerCondition[];
  reenrollAfterDays?: number;
};

export type FlowTrigger =
  | SmsTrigger
  | ManualTrigger
  | ScheduleTrigger
  | EmailTrigger
  | TenantEmailTrigger
  | WebhookTrigger
  | CalendarTrigger
  | ContactCreatedTrigger
  | TagChangedTrigger
  | OwnerAssignedTrigger
  | BirthdayTrigger
  | InboundCallCompletedTrigger
  | VoiceTrigger;

export type ExtractField = {
  name: string;
  description?: string;
};

/**
 * A browse_extract link capture: the worker finds the first `<a>` whose visible
 * text contains `matchText` and saves its resolved href as `{{vars.<name>}}`
 * (empty string if not found). Captures a button's destination URL that plain
 * text extraction drops (e.g. HomeLight's "Call me to claim referral" link).
 */
export type ExtractLink = {
  name: string;
  matchText: string;
};

/**
 * Optional credentialed-browse config for a `browse_extract` step. When set, the
 * worker routes the fetch through the headless render service, which logs in with
 * the named custom integration's stored credentials before reading the page. This
 * is what lets a flow read a login-gated lead page (e.g. a ReferralExchange match
 * behind the agent's account). Requires the per-tenant render service
 * (AIFLOW_RENDER_URL_TEMPLATE), a static fetch cannot perform a login. The
 * render service only READS the page; it never clicks accept/confirm-style actions.
 */
export type BrowseAuth = {
  /** Custom-integration label whose stored credentials are used to log in. */
  integrationLabel: string;
  /** Optional CSS selector overrides; defaults suit a standard email/password form. */
  login?: {
    usernameSelector?: string;
    passwordSelector?: string;
    submitSelector?: string;
  };
};

/**
 * Optional per-step guard. When present, the step only runs if the condition
 * holds against the current run vars (a var produced by an EARLIER step);
 * otherwise the worker SKIPS the step (records "skipped") and continues. Two
 * gated steps give simple branching (e.g. a buyer vs. seller `send_sms`) without
 * nested control flow. Exactly one of `equals`/`contains`/`notEquals`/`blank`
 * is set; matching is case-insensitive unless `caseInsensitive` is false.
 */
export type StepCondition = {
  /** Name of a var produced by an earlier step (e.g. "lead_type"). */
  var: string;
  /** Whole-value (case-insensitive) equality. */
  equals?: string;
  /** Substring match. */
  contains?: string;
  /** Whole-value (case-insensitive) inequality, the inverse of `equals`. */
  notEquals?: string;
  /**
   * True when the var is missing or whitespace-only. Not the same as
   * `equals: "none"`: extract_text writes "" for an absent field, and a
   * phone-shaped field is the one that gets rewritten to the sentinel "none".
   */
  blank?: true;
  /** Default true. Set false for case-sensitive matching. */
  caseInsensitive?: boolean;
};

/**
 * Quiet hours for a `send_sms` step that texts the LEAD. Inside the
 * [noSendAfter, resumeAt) local window the worker never sends the SMS: the
 * whole run defers until `resumeAt` via ai_flow_runs.earliest_claim_at (and
 * then texts). When `emailFallbackVar` names a var holding a lead email, the
 * same body is additionally emailed right away, the lead hears back
 * overnight AND still gets the morning text.
 */
export type SendSmsQuietHours = {
  /**
   * IANA zone, e.g. "America/Phoenix". Blank or "recipient" resolves at run
   * time against the recipient clock (contact, then location, then business);
   * see resolveTimezone in _shared/timezone.ts.
   */
  timezone: string;
  /**
   * Opt-in author lock: when true, the literal timezone above wins over a
   * known contact zone, the old behavior. Default off. A step literal is
   * otherwise the location-level default, below the contact. No existing
   * flow sets this.
   */
  lockTimezone?: boolean;
  /** Last sendable local time, 24h "HH:MM" (e.g. "22:00"). */
  noSendAfter: string;
  /** Local time texting resumes, 24h "HH:MM" (e.g. "08:30"). */
  resumeAt: string;
  /** Var holding the lead's email; when non-empty the worker emails immediately while the text waits for morning. */
  emailFallbackVar?: string;
  /** Subject template for the fallback email. Default "Following up on your inquiry". */
  emailSubject?: string;
  /** Send the fallback email from this connected owner mailbox (workspace_oauth_connections.id). */
  emailFromConnectionId?: string;
};

/**
 * Quiet hours for a `route_to_team` step's agent offers. The offer SMS still
 * goes out immediately, but inside the [quietStart, quietEnd) local window the
 * claim deadline becomes quietEnd + graceMinutes (countdown starts in the
 * morning) instead of now + responseMinutes. Offer templates may render the
 * resolved deadline via `{{offer.deadline}}`.
 */
export type RouteOfferWindow = {
  /**
   * IANA zone, e.g. "America/Phoenix". Blank or "recipient" resolves at run
   * time against the staff clock (team member, then location, then business);
   * see resolveTimezone in _shared/timezone.ts.
   */
  timezone: string;
  /** Window start, 24h "HH:MM" (e.g. "21:00"). */
  quietStart: string;
  /** Window end / morning resume, 24h "HH:MM" (e.g. "08:30"). */
  quietEnd: string;
  /** Countdown minutes granted after quietEnd. Default 10. */
  graceMinutes?: number;
};

/**
 * One arm of a `branch` step: a labeled condition plus the steps that run when
 * it is the FIRST arm whose condition matches. Arms are evaluated top to
 * bottom; no match → the branch's `else` steps run.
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
 * Flow-level time window: communication steps (send_sms / send_email /
 * notify_owner / route_to_team) may only execute while the local time in
 * `timezone` is inside [start, end) on an allowed day; outside it the run
 * defers via earliest_claim_at until the next open slot (identical mechanics
 * to send_sms quiet hours, which still apply on top per step).
 */
export type FlowTimeWindow = {
  /**
   * IANA zone the window is defined in. Blank or "recipient" resolves at run
   * time against the recipient clock (contact, then location, then business);
   * see resolveTimezone in _shared/timezone.ts.
   */
  timezone: string;
  /** Window opens, 24h "HH:MM" (e.g. "09:00"). */
  start: string;
  /** Window closes, 24h "HH:MM" (e.g. "17:00"). */
  end: string;
  /** Days the window is open (0=Sun..6=Sat). Default: every day. */
  daysOfWeek?: number[];
};

/**
 * A dynamic reference to a saved person whose phone number is resolved LIVE at
 * run time, instead of a hardcoded number. `source` selects the table:
 *   - "employee": ai_flow_team_members (roster) → {name, phone_e164}
 *   - "contact":  contacts (unified directory)  → {display_name, customer_e164}
 * `id` is that row's primary key. `label` is an editor-only display hint (the
 * name captured when the ref was picked); the worker always re-reads the live
 * row, so a rename / renumber / contact-merge after authoring is reflected
 * automatically (a stale hardcoded number would not be).
 */
export type ContactRef = {
  source: "employee" | "contact";
  id: string;
  label?: string;
};

/**
 * One UI action a `browse_action` step performs on the (optionally logged-in)
 * page, in order. `valueTemplate` is rendered against run vars before the
 * action runs (only meaningful for fill kinds).
 */
export type BrowseActionItem = {
  kind:
    | "click_text"
    | "click_selector"
    | "fill_selector"
    | "fill_placeholder"
    | "click_text_while_present"
    // Click by ARIA role + accessible name: `target` is the role (e.g. "option",
    // "button"), `valueTemplate` renders the name (e.g. a calendar day cell's
    // "Choose Thursday, June 18th, 2026"). For widgets that aren't plain buttons.
    | "click_role"
    // Choose an <option> in a native <select>: `target` is the select's CSS
    // selector, `valueTemplate` renders the option value/label (e.g. "No").
    | "select_option";
  /** Visible text / placeholder, a CSS selector (_selector / select_option), or an ARIA role (click_role). */
  target: string;
  /** Fill/select/role-name value template, e.g. "AI assistant: {{vars.actions_taken}}". */
  valueTemplate?: string;
  // Skip (instead of fail) when the target is not on the page. Authoring
  // restricts this to select_option: some portals render a REQUIRED select on
  // only a subset of records (Clever's "How would you classify this
  // customer?"), so a fixed action list can serve both card shapes.
  optional?: boolean;
  /**
   * Tried in order when `target` is not on the page. A value that starts
   * with `[`, `.`, or `#` is a CSS selector. Anything else is visible text.
   * The primary target still uses the full appear wait.
   */
  alternateTargets?: string[];
  /**
   * click_text_while_present only. Wait up to this many milliseconds for the
   * target to become clickable before the loop. 0 or absent keeps the old
   * behavior: a missing label is an immediate zero-click success.
   */
  appearWithinMs?: number;
  /**
   * click_text_while_present only. If the page already shows this text, skip
   * the clicks. Used so a finished claim is not asked to press Continue.
   */
  untilText?: string;
};

/**
 * The external milestones a `goal` step can watch for (GHL-style Goal Events):
 *   - replied:             the lead texted back (any inbound SMS from them);
 *   - appointment_booked:  a calendar booking landed for the lead;
 *   - tag_added:           the named tag was added to the lead's contact;
 *   - claimed:             a teammate claimed the lead via route_to_team.
 */
export type GoalEventKind = "replied" | "appointment_booked" | "tag_added" | "claimed";

/** One watched milestone on a `goal` step. `tag` is set for tag_added only. */
export type GoalEvent = {
  kind: GoalEventKind;
  tag?: string;
};

/**
 * Live-transfer config on a `place_ai_call` step: when the callee confirms
 * it's a good time to talk, the AI texts the transfer target the pre-alert
 * (rendered `preSmsTemplate`) and warm-transfers the live call to them.
 * Exactly one of toE164 / toRef (validated at author time).
 */
/**
 * Per-step calling window on a `place_ai_call` step.
 *
 * Same shape as the flow-level `timeWindow`, plus the thing that window
 * cannot express: what to do OUTSIDE it. The flow-level window always defers,
 * which parks the WHOLE run, so on a lead flow a 22:40 arrival would have its
 * intro text, owner email, and team offer all held until morning just because
 * the call cannot go out. `outside: "skip"` resolves the call to the
 * not-placed sentinel and lets every later step run on time.
 *
 * Absent `outside` means "defer", so anything that does not explicitly opt in
 * keeps the conservative behavior.
 */
export type CallWindow = {
  /**
   * IANA zone, e.g. "America/Phoenix". Blank or "recipient" resolves at run
   * time against the recipient clock (contact, then location, then business);
   * see resolveTimezone in _shared/timezone.ts.
   */
  timezone: string;
  start: string;
  end: string;
  daysOfWeek?: number[];
  outside?: "defer" | "skip";
  /**
   * Optional list of windows, each with its own days and [start, end) range.
   * When present it IS the allowed set: the single start/end/daysOfWeek
   * above are ignored by timeWindowDecision. The legacy pair still rides
   * along (first touch reads the list when present, and older surfaces
   * render the pair), so authors should set it to the window they want
   * first touch to respect when no list is present.
   */
  windows?: CallWindowEntry[];
};

/**
 * One entry of a CallWindow `windows` list: a half-open [start, end) range
 * on its own days of the week (0 = Sunday through 6 = Saturday; absent
 * means every day). Same rules as the single window: start and end are
 * "HH:MM", the range is half-open, and a zero-length or malformed entry
 * is skipped (a list with no valid entry fails open, like a malformed
 * single window).
 */
export type CallWindowEntry = {
  start: string;
  end: string;
  daysOfWeek?: number[];
};

export type PlaceCallTransfer = {
  toE164?: string;
  /** Dynamic transfer target (usually an employee) resolved at run time. */
  toRef?: ContactRef;
  /**
   * Pre-alert SMS template texted to the transfer target the moment the AI
   * initiates the transfer ("LIVE TRANSFER incoming, pick up!"). Rendered
   * against run vars when the call is placed.
   */
  preSmsTemplate?: string;
};

/**
 * Which published screenshots a send/offer step attaches: a list of
 * `screenshotName`s in attach order (max 3, schema-enforced), or "all" for
 * every named shot in capture order (capped at 3). Absent means the legacy
 * behavior: `attachScreenshot: true` attaches only the latest shot.
 */
export type AttachScreenshots = string[] | "all";

export type FlowStep =
  | { id: string; type: "extract_url"; saveAs: string; when?: StepCondition }
  | {
      id: string;
      type: "browse_extract";
      /**
       * Fixed page URL (literal http(s), may carry {{vars.*}} / {{now.*}}
       * templates rendered at plan time). At least one of url/urlVar is set
       * (authoring schema); urlVar wins when it resolves non-empty, url is
       * the fallback. A url-only step needs no earlier URL producer, so a
       * schedule-triggered flow can open a fixed portal page.
       */
      url?: string;
      /** Var holding the page URL, produced by an earlier step. */
      urlVar?: string;
      /** Structured text fields (Gemini extraction). Optional when only capturing links. */
      fields?: ExtractField[];
      /**
       * Capture link hrefs by their visible button text (parsed from the page
       * HTML). At least one of `fields`/`extractLinks` is present.
       */
      extractLinks?: ExtractLink[];
      auth?: BrowseAuth;
      /**
       * When true, the render service also captures a screenshot of the page.
       * The worker uploads it to private storage; later steps attach it via
       * `route_to_team.attachScreenshot` (MMS), `send_sms.attachScreenshot`,
       * `notify_lead_owner.attachScreenshot`, or `send_email.attachScreenshot`.
       * Requires the render service, a static fetch cannot screenshot.
       */
      screenshot?: boolean;
      /**
       * Publish this step's screenshot under a name (e.g. "lead_info") so a
       * later send/offer step can attach several named shots in order via
       * `attachScreenshots`. Implies `screenshot: true` (the shot is also
       * the latest `screenshot_path`, so a plain `attachScreenshot` step
       * still gets it). A failed capture clears the name.
       */
      screenshotName?: string;
      /**
       * When true, a failure of this browser step (login, page layout,
       * render/extraction fault) records a skip and the run continues, so
       * a portal hiccup cannot stop the lead text or team offer behind it.
       * Default off: the failure fails/retries the run as today. A skipped
       * screenshot step simply means later texts go out without that shot.
       */
      continueOnFailure?: boolean;
      /**
       * Backfill only (same semantic as email_extract.fillOnlyEmpty): write a
       * field only when its var is still empty/"none". Required for RE-READING a
       * page that releases its details late, where a second pass showing a blank
       * card must not wipe what the first pass already established.
       */
      fillOnlyEmpty?: boolean;
      /**
       * Terminal-state guard (mirrors browse_action.skipWhenText): when the
       * fetched page contains this marker text (case-insensitive substring of
       * the page text/source), there is nothing to read, e.g. a lead another
       * agent already claimed shows an "already been claimed" banner instead of
       * the contact card. The run then ENDS gracefully, the step is recorded
       * "skipped" and the run finishes as done, instead of extracting empty
       * fields and failing a downstream step. Either one phrase or an array
       * of 1 to 5 phrases; any one match counts.
       */
      skipWhenText?: string | string[];
      /**
       * Already-satisfied guard (mirrors browse_action.continueWhenText): the
       * page carries this marker, so there is nothing worth reading HERE, but
       * the rest of the run still matters. The step is recorded "skipped", the
       * AI extraction is skipped entirely (no budget spent on a page that can
       * only yield empty fields), and the run CARRIES ON.
       * This is the shape a retry ladder needs: a rung that re-reads a page
       * whose details have not landed yet ("details pending") should fall
       * through to the next rung rather than end the run, which is what
       * skipWhenText would do. skipWhenText is checked FIRST and wins when both
       * markers match. Either one phrase or an array of 1 to 5 phrases; any
       * one match counts.
       */
      continueWhenText?: string | string[];
      /**
       * Page text overwrites the model's answer after extraction. Each rule
       * is a case-insensitive substring of the visible text or raw HTML; on a
       * match, `set` is written even when the model said something else.
       */
      forceWhenText?: Array<{ contains: string; set: Record<string, string> }>;
      /**
       * Blank-parse guard. Names fields of this step; when EVERY one of them
       * is blank (or "none") once the extraction has been merged into the run
       * vars, the step fails instead of letting the rest of the flow work a
       * lead with no name, phone, email or address. The owner and team are
       * paged with the lead link (alertClaimFailure) so a person works it by
       * hand. Exists because a portal redesign (Clever, Dec 2026) left the
       * page without the contact card and the flow went on to text "NOBODY
       * claimed the unreachable Clever lead" with every field empty, an alert
       * that looked like a real lead. Each name must be one of this step's
       * `fields` (enforced in validateDefinitionSemantics).
       */
      failWhenBlank?: string[];
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Browser-free extraction: run the SAME Gemini structured extraction as
       * browse_extract, but over the inbound message text
       * ({{trigger.windowText}}) instead of a fetched page. Produces
       * {{vars.<field>}} for each field. No URL/auth/screenshot, use when the
       * triggering message already contains the lead details.
       */
      type: "extract_text";
      fields: ExtractField[];
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Read a recent message from a connected mailbox (workspace_oauth_connections.id
       * direct Gmail/Outlook, the same connections the email trigger uses) and
       * run the SAME Gemini extraction as extract_text over it. The worker calls
       * back into the app (/api/internal/aiflow-email-fetch, which holds the
       * mailbox tokens) to find the most recent inbox message whose sender contains
       * `fromContains` AND whose text contains EVERY rendered `matchTemplates`
       * term, within `lookbackMinutes`. Used to backfill lead details from an alert
       * email when a portal/browse extraction was delayed or empty. Produces
       * {{vars.<field>}}.
       */
      type: "email_extract";
      /** Mailbox to read (workspace_oauth_connections.id). */
      connectionId: string;
      /** Only consider mail whose sender address contains this (case-insensitive). */
      fromContains?: string;
      /**
       * Templates the message text must ALL contain to be THIS lead's email (e.g.
       * ["{{vars.lead_first_name}}", "{{vars.city}}"]). All required → tighter
       * disambiguation when leads share a first name.
       */
      matchTemplates?: string[];
      /** How far back to look. Default 60. */
      lookbackMinutes?: number;
      fields: ExtractField[];
      /** When true, a field is written only if its var is currently empty/"none" (backfill, never clobber). */
      fillOnlyEmpty?: boolean;
      /**
       * When true, a mailbox or extraction failure records a skip and the run
       * continues. Set on a read that sits before an offer, so a down mailbox
       * does not dead-letter the lead. A clean no-match already continues.
       */
      continueOnFailure?: boolean;
      /**
       * Written when NO mailbox message matches at all. Without this a no-match
       * writes NOTHING, which downstream `equals "missing"` gates cannot see
       * (the var does not exist). Applied only where the var is still empty,
       * so an earlier read's real value is never clobbered by a later no-match.
       */
      noMatchVars?: Record<string, string>;
      /**
       * Optional whole-word subject guard (a template, rendered at plan
       * time): the first name the fetched message's subject must name as a
       * whole word anywhere in it. When set and the subject fails the test,
       * the worker returns { found: false, skipped_subject } before any
       * extraction, merge, or follow-up. A HomeLight contact-detail read
       * (sender homelight.com, extracts a phone, email, or street, and does
       * not also parse price, timeframe, or summary) defaults this to the
       * lead's first name and also requires the "Contact information for"
       * prefix. Omit it on any other step to keep today's behavior.
       */
      subjectFirstName?: string;
      when?: StepCondition;
    }
  | {
      /**
       * Read typed fields out of a DOCUMENT, the triggering email's PDF/text
       * attachment ({{trigger.document}}, the plan-time default), via the
       * platform's Gemini document pipeline (the worker proxies to
       * /api/internal/aiflow-doc-extract). Produces {{vars.<field>}}; a
       * trigger carrying no document SKIPS the step. `fileAs` additionally
       * files the source into Business Documents (knowledge + share_document
       * ready).
       */
      id: string;
      type: "doc_extract";
      /** Template resolving to a document ref. Omitted = {{trigger.document}}. */
      sourceTemplate?: string;
      fields: ExtractField[];
      /**
       * Filing options. The record sinks (contactPhoneVar /
       * recordFieldsFromExtraction / renewalDateField) turn the filed copy
       * into a structured contact record, see the schema comments.
       */
      fileAs?: {
        titleTemplate: string;
        audience?: "clients" | "staff" | "both";
        contactPhoneVar?: string;
        recordFieldsFromExtraction?: boolean;
        renewalDateField?: string;
      };
      when?: StepCondition;
    }
  | {
      id: string;
      type: "send_sms";
      /** Recipient (templatable). Optional when `replyToGroup`/`toAgentName` supplies recipients. */
      to?: string;
      body: string;
      /** Lead-contact quiet hours; see SendSmsQuietHours. */
      quietHours?: SendSmsQuietHours;
      /**
       * business_locations row this send belongs to (e.g. the clinic the
       * lead booked at). Its zone sits between the contact and the business
       * when quiet hours resolve; absent means no location clock. No
       * contacts.location_id column is implied by this field.
       */
      locationId?: string;
      /**
       * Reply into the inbound group MMS thread: the worker sends ONE group MMS
       * to every trigger participant except our own business number, ignoring
       * `to`. SMS-triggered flows only.
       */
      replyToGroup?: boolean;
      /**
       * Send to a single named roster member; the worker resolves their phone at
       * run time and exposes {{agent.*}} to the body. Mutually exclusive with
       * `to`/`replyToGroup`.
       */
      toAgentName?: string;
      /**
       * DYNAMIC teammate recipient: var name whose VALUE the worker resolves
       * against the active roster at run time, then sends exactly like
       * `toAgentName`. Empty/"none" skips the step; an unresolved non-empty
       * value fails it. Mutually exclusive with the other recipient sources.
       */
      toAgentNameVar?: string;
      /**
       * Dynamic recipient: resolve a saved employee/contact's CURRENT phone at
       * run time (see ContactRef). Mutually exclusive with to/toAgentName/
       * toAgentNameVar/replyToGroup. An employee ref is treated like
       * `toAgentName` (internal teammate text: {{agent.*}} in scope, no
       * quiet-hours deferral, not filed as a lead); a contact ref is a normal
       * 1:1 lead recipient.
       */
      toRef?: ContactRef;
      /**
       * Explicit owner-facing flag: this text goes to the owner (or another
       * internal number the owner tables do not know, e.g. a hardcoded alert
       * number in the flow), so the opt-out footer is skipped. The footer
       * rule is inverted: it is skipped ONLY for recipients positively
       * known to be internal (this flag, the owner tables, or the roster),
       * so a plain `to` to any other number keeps the footer, including a
       * non-lead consumer number. Setting this on a lead text would be a
       * compliance hole; the flag is for owner alerts sent down the
       * send_sms path, never for outreach.
       */
      ownerFacing?: boolean;
      /**
       * Attach the image URL held in this var (an earlier generate_image
       * step's saveAs) so the text goes out as MMS. An empty/unset var at run
       * time degrades to a plain text send.
       */
      mediaUrlVar?: string;
      /**
       * Attach the run's latest browse screenshot (`screenshot_path` in
       * private storage, signed to a short-lived URL) as MMS. A missing shot
       * sends the text alone. An international recipient cannot take MMS, so
       * the text still goes out and the image is dropped. Distinct from
       * `mediaUrlVar`, which skips the whole send internationally.
       */
      attachScreenshot?: boolean;
      /**
       * Attach several named screenshots (see AttachScreenshots) as MMS
       * instead of only the latest. Presence implies attaching; when both
       * this and `attachScreenshot` are set, this list wins. Names whose
       * browse step failed/skipped are absent, the text still goes out.
       * International recipients get the text with the images dropped.
       */
      attachScreenshots?: AttachScreenshots;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * WhatsApp outbound to a contact or teammate, recipient semantics
       * mirror send_sms (minus replyToGroup/MMS). Delivery is delegated to
       * the platform's internal whatsapp-send endpoint (24h-window aware:
       * free-form text inside, approved utility template outside).
       */
      type: "send_whatsapp";
      to?: string;
      body: string;
      toAgentName?: string;
      /** Dynamic teammate recipient; see send_sms toAgentNameVar. */
      toAgentNameVar?: string;
      toRef?: ContactRef;
      when?: StepCondition;
    }
  | {
      /**
       * Answer the Instagram comment that triggered this flow. `public`
       * posts on the comment thread (POST /{comment_id}/replies); `private`
       * sends Meta's private reply into the commenter's Instagram inbox
       * (POST /{page_id}/messages with recipient {comment_id}).
       *
       * The worker cannot call Graph itself, so it goes through the
       * platform's internal comment-reply endpoint, same
       * arrangement as send_whatsapp.
       *
       * Meta caps private replies at ONE per comment inside a 7-day window
       * (during the broadcast only, for a Live), so a refusal is reported
       * as a skip, never retried.
       */
      id: string;
      type: "reply_to_comment";
      replyMode: "public" | "private";
      /** Reply text template. */
      body: string;
      /** Comment to answer; defaults to the one that triggered the run. */
      commentId?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      type: "send_email";
      /** Recipient address (templatable, e.g. a fixed owner address). */
      to: string;
      /** Optional cc recipients (templatable; empty entries dropped at render). */
      cc?: string[];
      /** Optional bcc recipients (templatable; empty entries dropped at render). */
      bcc?: string[];
      /** Subject template, e.g. "{{vars.lead_name}} BS RE". */
      subject: string;
      /** Plain-text body template. */
      body: string;
      /**
       * Attach the screenshot captured by an earlier `browse_extract` with
       * `screenshot: true`. Silently sends without an attachment when no
       * screenshot was captured. Platform (Resend) sends only, not combinable
       * with `fromConnectionId` (the owner-mailbox path is plain text).
       */
      attachScreenshot?: boolean;
      /**
       * Attach several named screenshots (see AttachScreenshots) instead of
       * only the latest. Presence implies attaching; when both this and
       * `attachScreenshot` are set, this list wins. Platform (Resend) sends
       * only, like attachScreenshot.
       */
      attachScreenshots?: AttachScreenshots;
      /**
       * Template resolving to a `business-docs:<documentId>` ref to attach,
       * a picked library document or a run_agent-generated one via
       * `business-docs:{{vars.<saveAs>_document_id}}`. A blank-rendered ref
       * sends without the attachment; a non-blank ref that can't resolve
       * fails the step loudly. Platform (Resend) sends only, like
       * attachScreenshot.
       */
      attachDocumentTemplate?: string;
      /**
       * Send as a REPLY on an existing conversation rather than opening a new
       * one. Template resolving to an `email_log` row id (normally
       * `{{trigger.email_log_id}}`); the worker loads that row's provider
       * thread id and RFC Message-Id and threads the send against them. A
       * blank render sends unthreaded rather than failing.
       */
      replyToEmailLogId?: string;
      /**
       * Reply-all is the default on a threaded send. False threads WITHOUT
       * mirroring the original's recipients, for a flow that writes separate,
       * tailored notes to each party instead of one message to everyone.
       */
      replyAll?: boolean;
      /**
       * Sign with the branded platform signature (logo, founder, phone), as a
       * multipart send. Platform mail only; the send path enforces that.
       */
      brandedSignature?: boolean;
      /**
       * Send from the owner's connected mailbox (workspace_oauth_connections.id,
       * direct Gmail/Outlook) instead of the platform Resend sender. The
       * worker calls back into the app's /api/aiflows/send-owner-email, which
       * verifies the connection belongs to this business.
       */
      fromConnectionId?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Organize a triggering email: label / move / archive / mark read in a
       * connected mailbox or the AI coworker's email_log. The worker
       * POSTs to /api/aiflows/organize-email.
       */
      type: "email_organize";
      messageIdTemplate?: string;
      connectionId?: string;
      markRead?: boolean;
      markUnread?: boolean;
      archive?: boolean;
      unarchive?: boolean;
      /**
       * Star the message (Gmail star / Outlook follow-up flag). Brian stars
       * every payment receipt and invoice by hand (Anthropic, Vercel,
       * Supabase, Telnyx, Google Payments, Resend), so the flow does the same
       * and they stay findable with `is:starred`. Connected mailboxes only:
       * the AI mailbox has no star concept, and the organize call says so
       * rather than reporting a success it did not perform.
       */
      star?: boolean;
      unstar?: boolean;
      /**
       * Move the message to the provider's trash (Gmail Bin / Outlook Deleted
       * Items), or soft-delete the AI mailbox row. Recoverable: Gmail keeps a
       * trashed message for 30 days, so this is not a permanent delete and
       * there is deliberately no hard-delete action.
       *
       * Runs LAST, after any labelling, so a message can be filed and binned
       * in one step and still be findable by label in the bin.
       */
      trash?: boolean;
      addLabels?: string[];
      removeLabels?: string[];
      moveToFolder?: string;
      /**
       * Template producing a 1-10 relative importance score for this message,
       * e.g. "{{vars.email_importance}}". DISPLAY ONLY: it sorts the dashboard
       * Emails page and nothing in the engine, the alerting path, or the digest
       * may branch on it. Model scores on an unanchored scale are reproducible
       * enough to order a list and not to decide whether to page an owner.
       */
      importanceTemplate?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Share a business document with the lead: mint an expiring tokenized
       * link (business_document_shares) for `documentId` and deliver it via
       * SMS or email. The worker re-checks at execution that the document is
       * ready, client-audience, and NOT expired, the AiFlow-side half of
       * the document-expiration guarantee (an expired doc fails the step
       * loudly, never silently sends a stale link).
       */
      type: "share_document";
      /** business_documents row id. */
      documentId: string;
      /** Editor display hint captured when the document was picked. */
      documentTitle?: string;
      /** Recipient template: phone for via "sms", email for via "email". */
      to: string;
      /** Delivery channel; defaults to "sms". */
      via?: "sms" | "email";
      /**
       * Message sent with the link; the literal `{{share_url}}` token marks
       * where the minted link goes (substituted by the worker AFTER var
       * rendering). Without the token the link is appended.
       */
      messageTemplate?: string;
      /** Save the minted link into {{vars.<saveAs>}} for later steps. */
      saveAs?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Run a saved Agent (business_agents, a reusable AI instruction set
       * the owner authored on /dashboard/agents) against flow content:
       * either the rendered `input` template (text) or a DOCUMENT
       * (`documentTemplate`, an email-attachments:<path> / business-docs:
       * <id> ref, usually {{trigger.document}}) is transformed per the
       * agent's instructions on central Gemini (via the platform's
       * gateway-guarded run-agent endpoint) and the artifact lands in
       * {{vars.<saveAs>}}. Exactly one of input/documentTemplate.
       * `saveDocument` files the artifact into Business Documents
       * (staff-only). The endpoint re-checks the agent exists + is enabled
       * at execution.
       */
      type: "run_agent";
      /** business_agents row id. */
      agentId: string;
      /** Editor display hint captured when the agent was picked. */
      agentName?: string;
      /** Template rendered into the agent's input (text mode). */
      input?: string;
      /** Template resolving to a document ref (document mode). */
      documentTemplate?: string;
      /** File the artifact into Business Documents (title template). */
      saveDocument?: { titleTemplate: string };
      /** The artifact lands in {{vars.<saveAs>}}. */
      saveAs: string;
      when?: StepCondition;
    }
  | {
      id: string;
      type: "approval_gate";
      prompt: string;
      /**
       * Accept a free-text answer as well as a digit, rewinding to
       * `redraftStepId` with what the owner said. The numbered options cannot
       * express a pick PLUS a change ("yes but shorter, drop the pricing
       * line"), which is how an owner actually answers; without this such a
       * reply falls past the gate into the operator turn, which does not know
       * a run is parked. The target is validated to exist at authoring time.
       */
      /**
       * How many steps directly after this gate the approval covers
       * (default 1). A gate guarding two sends must say 2, or "skip" runs the
       * second one unapproved.
       */
      guardsNextSteps?: number;
      allowModify?: { redraftStepId: string };
      /**
       * Per-key page suppression, identical to notify_owner's. Parking this
       * gate texts the owner, so a flow that alerts THROUGH a gate needs the
       * same one-ping-per-thread guarantee a notify step has.
       */
      cooldown?: { key: string; minutes: number };
      when?: StepCondition;
    }
  | {
      id: string;
      type: "notify_owner";
      message: string;
      /**
       * Suppress repeat alerts that share a key. The key is TEMPLATED, so
       * "{{trigger.thread_id}}" collapses every reply on one email thread to a
       * single text per window, and "{{vars.lead_phone}}" would do the same
       * per lead. A key that renders empty means no cooldown at all (the step
       * behaves exactly as it did before this option existed), so a provider
       * that exposes no thread id degrades to per-message alerts rather than
       * collapsing everything onto one shared empty key.
       *
       * The window is stamped only when a text actually goes out, so a thread
       * whose first message did not match the notify step's `when` still
       * alerts on the later reply that does.
       */
      cooldown?: { key: string; minutes: number };
      when?: StepCondition;
    }
  // Text whoever the lead BELONGS to: the contact's owning employee
  // (contacts.owner_employee_id, set when a teammate claims) when one is on
  // record, else the business owner. phoneVar (preferred) / nameVar locate
  // the contact; unresolvable → business owner (a forward is never dropped).
  | {
      id: string;
      type: "notify_lead_owner";
      message: string;
      phoneVar?: string;
      nameVar?: string;
      /**
       * Who hears it when the lead has NO owner. Absent or "owner" texts the
       * business owner (the historical behavior); "team" alerts every active
       * roster member who can be team-broadcast. An alert, not an offer:
       * nobody replies and the flow does not wait.
       */
      unownedFallback?: "owner" | "team";
      /**
       * Narrow a "team" alert to members carrying this tag, templated so it
       * can come from the lead ("{{vars.route_lead_type}}"). Case-insensitive,
       * and a filter matching NOBODY falls back to the whole audience.
       */
      teamTagTemplate?: string;
      /**
       * Attach the run's latest browse screenshot as MMS on whichever text
       * actually goes out: the contact's owner, the team alert
       * (`unownedFallback: "team"`), and the business-owner fallback.
       * International, alpha-sender, and email fallbacks stay text-only.
       */
      attachScreenshot?: boolean;
      /**
       * Attach several named screenshots (see AttachScreenshots) instead of
       * only the latest, on whichever text goes out. Presence implies
       * attaching; when both are set, this list wins.
       */
      attachScreenshots?: AttachScreenshots;
      when?: StepCondition;
    }
  | {
      id: string;
      type: "route_to_team";
      /**
       * SMS sent to the chosen team agent. Templated against run vars plus the
       * resolved agent (`{{agent.name}}`) and `{{offer.deadline}}`. Should tell
       * them to reply 1 to claim or 2 to reject within `responseMinutes`, or it
       * goes to the next agent.
       */
      offerTemplate: string;
      /** Minutes an agent has to claim before the offer escalates. Default 10. */
      responseMinutes?: number;
      /** SMS sent to the owner when every agent has rejected / timed out. */
      ownerFallbackTemplate: string;
      /** Optional SMS sent to the owner once an agent claims the lead. */
      claimedNotifyTemplate?: string;
      /**
       * Optional EMAIL copy of the claim outcome (templated address, e.g. the
       * team inbox). Unlike a post-route send_email step, this fires at CLAIM
       * FINALIZATION, so it covers late claims (a "1" up to 24h after the
       * offer lapsed, which never replays post-route steps) and "86" releases.
       * Subject marks late claims explicitly; body reuses
       * claimedNotifyTemplate when present, else a plain claim line.
       */
      claimedNotifyEmail?: string;
      /**
       * Pin the offer to the single roster member with this name (e.g. all
       * seller leads go straight to one agent). Falls back to the owner when
       * that member is missing/opted out, never silently to someone else.
       */
      agentName?: string;
      /**
       * DYNAMIC pin: the name of an earlier-produced var whose VALUE is
       * resolved against the ACTIVE roster at execution time (exact full
       * name, exact first name, then unique case-insensitive prefix, so an
       * extracted "Gabby" resolves "Gabrielle"). Empty/"none" = un-pinned
       * (the step routes exactly as if no pin were set); a non-empty value
       * matching nobody falls through to the owner fallback, never silently
       * to a different teammate. Mutually exclusive with agentName/agentRef/
       * agentNames/broadcastAll.
       */
      agentNameVar?: string;
      /**
       * Pin the offer to a saved roster member by reference (resolved to their
       * CURRENT name at run time, then routed exactly like `agentName`). Employee
       * source only (a contact is not on the roster). Mutually exclusive with
       * agentName. An unresolved ref falls through to the owner fallback, never
       * silently to a different teammate.
       */
      agentRef?: ContactRef;
      /**
       * BROADCAST mode: offer the lead to ALL of these roster members at the
       * same time, sharing one claim deadline, first "1" wins, a "2" retires
       * just that teammate, everyone passing (or the deadline lapsing) falls
       * back to the owner. The list IS the offer set: broadcast never
       * escalates into rotation. Mutually exclusive with agentName/agentRef.
       */
      agentNames?: string[];
      /**
       * BROADCAST-ALL mode: offer EVERY active, available roster member at
       * once, resolved at EXECUTION time (never desyncs as the roster
       * changes), capped by the worker at the same 10 recipients agentNames
       * allows (rotation order; members beyond the cap are covered by the
       * owner fallback). Same claim semantics as agentNames. Mutually
       * exclusive with agentName/agentRef/agentNames.
       */
      broadcastAll?: boolean;
      /**
       * Narrow a whole-roster offer (broadcastAll or unpinned rotation) to
       * members carrying this tag, rendered as a template so it can come
       * from the lead ("{{vars.lead_type}}"). Same fail-safe as the
       * notify_lead_owner team alert. Rejected by the schema on a pinned
       * or named-list route.
       */
      teamTagTemplate?: string;
      /** After-hours claim-deadline extension; see RouteOfferWindow. */
      offerWindow?: RouteOfferWindow;
      /**
       * business_locations row this offer belongs to. Its zone sits between
       * the team member and the business when the offer window resolves.
       */
      locationId?: string;
      /**
       * Attach the screenshot captured by an earlier `browse_extract` with
       * `screenshot: true` to each agent offer as MMS media. Silently offers
       * without media when no screenshot was captured.
       */
      attachScreenshot?: boolean;
      /**
       * Attach several named screenshots (see AttachScreenshots) to each
       * agent offer as MMS media instead of only the latest. Presence
       * implies attaching; when both are set, this list wins. The
       * keep-for-owner (ownerDirect) text does NOT inherit this: it stays
       * text-only unless `ownerDirectAttachScreenshots` opts in.
       */
      attachScreenshots?: AttachScreenshots;
      /**
       * First to claim (ON when undefined; false opts out): while the offer is
       * live with one teammate, any teammate offered EARLIER can take it with
       * a bare "1". "1, <eta>" never preempts an active countdown.
       */
      firstToClaim?: boolean;
      /**
       * Keep-for-owner rule: when this condition matches on FIRST entry (e.g.
       * `{ var: "price_band", equals: "over_1m" }` for $1M+ leads), the step
       * offers NOBODY, it texts the owner `ownerDirectTemplate` instead and
       * sets claimed_agent="none" so claim-gated later steps skip. Evaluated
       * only before any offer goes out; a resumed run (claim/pass/timeout)
       * never re-branches.
       */
      ownerDirectWhen?: StepCondition;
      /** Owner SMS for the keep-for-owner branch. Required with ownerDirectWhen. */
      ownerDirectTemplate?: string;
      /**
       * Keep-for-owner nudges: after the ownerDirect alert the run parks
       * (awaiting_agent on the owner's forward number) and the owner gets an
       * ALL-CAPS reminder at 10 minutes and a final one at 30 minutes,
       * unless they reply "1" (ack, stops the nudges). claimed_agent stays
       * "none" throughout; the owner's "1" is an acknowledgement, never a
       * claim. Only meaningful alongside ownerDirectWhen.
       */
      ownerDirectNudges?: boolean;
      /**
       * Opt-in media for the keep-for-owner text: attach these named
       * screenshots (see AttachScreenshots) to the ownerDirect SMS. Absent
       * keeps that text text-only exactly as today, even when the offers
       * carry screenshots via `attachScreenshots`. Only meaningful
       * alongside ownerDirectWhen; recipients are unchanged. The 10/30
       * minute nudges stay text-only reminders.
       */
      ownerDirectAttachScreenshots?: AttachScreenshots;
      /**
       * Owner-first routing for repeat leads: when the lead's contact row
       * (matched by the inbound phone) already has an owning employee
       * (contacts.owner_employee_id, assigned by an earlier claim or manually),
       * offer that member FIRST; the normal cascade follows if they pass or
       * time out. Brand-new/unowned leads flow through claiming unchanged.
       */
      preferContactOwner?: boolean;
      /**
       * Reminder ladder before the owner inherits an unclaimed lead. Absent
       * means the historical behavior: a lapsed offer goes straight to the
       * owner. Present means the SAME offerees are nudged `rounds` more
       * times, `intervalMinutes` apart (quiet hours respected), and the owner
       * fallback fires one interval after the final round. `detailsTemplate`
       * is the compact context repeated in each reminder; reminders never
       * re-send the full offer body.
       */
      unclaimedReminders?: {
        rounds: number;
        intervalMinutes: number;
        detailsTemplate?: string;
      };
      /**
       * Include the LEAD's own words (inbound texts + their side of recent
       * calls) in team-facing messages: a short excerpt appended to each
       * offer, and a fuller one texted to whoever claims the lead. Absent
       * means the historical behavior, where a teammate never sees anything
       * the lead actually said.
       */
      shareContactHistory?: boolean;
      when?: StepCondition;
    }
  | {
      id: string;
      type: "warm_call";
      /** Var holding the lead's phone. */
      phoneVar: string;
      /** Var holding the lead's name, for the offer and the missed-call text. */
      nameVar?: string;
      /**
       * Owner offer SMS. Absent: "Reply 1 and I'll call you, then connect {first}."
       * The [AiFlow] prefix is added by the owner-send path, not this template.
       */
      offerTemplate?: string;
      /** Minutes the owner has to reply "1". Default 5. */
      responseMinutes?: number;
      /** Outcome var. Default warm_call_outcome. Also produces `<saveAs>_continue`. */
      saveAs?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      type: "browse_action";
      /**
       * Fixed page URL (literal http(s), may carry {{vars.*}} / {{now.*}}
       * templates rendered at plan time). At least one of url/urlVar is set
       * (authoring schema); urlVar wins when it resolves non-empty, url is
       * the fallback. A url-only step needs no earlier URL producer, so a
       * schedule-triggered flow can open a fixed portal page.
       */
      url?: string;
      /** Var holding the page URL (usually the same lead URL a browse used). */
      urlVar?: string;
      /** Credentialed session config (required for login-gated pages). */
      auth?: BrowseAuth;
      /** UI actions performed in order; the FIRST failure fails the step. */
      actions: BrowseActionItem[];
      /**
       * Optional structured fields to extract from the page text AFTER the
       * actions run (same Gemini extraction as browse_extract), so one
       * credentialed pass can accept a lead AND capture its details. Produces
       * {{vars.<field>}} for each field. Omit to only perform the actions.
       */
      fields?: ExtractField[];
      /** Capture a screenshot AFTER the actions complete (audit trail). */
      screenshot?: boolean;
      /**
       * Publish this step's screenshot under a name (e.g. "houses") so a
       * later send/offer step can attach several named shots in order via
       * `attachScreenshots`. Implies `screenshot: true`. Incompatible with
       * forEachLink, like screenshot. A failed capture clears the name.
       */
      screenshotName?: string;
      /**
       * When true, a failure of this browser step (login, page layout,
       * render fault) records a skip and the run continues, so a portal
       * hiccup cannot stop the lead text or team offer behind it. Default
       * off. skipWhenText/continueWhenText verdicts still win. A skipped
       * screenshot step simply means later texts go out without that shot.
       */
      continueOnFailure?: boolean;
      /**
       * Persist this step's final URL keyed by the (normalized) phone value held
       * in this var, so a LATER flow run triggered by the same person can recall
       * the same page via a `recall_url` step. Skipped when the var is empty or
       * not a phone number.
       */
      rememberUrlKeyedByVar?: string;
      /**
       * Loop-over-list: a CSS selector for link rows on the landing page. The
       * render service collects each match's href and runs `actions` on every
       * one in turn (e.g. apply a status update to every "Needs Action" lead).
       * Incompatible with fields/screenshot/rememberUrlKeyedByVar (per-item, not
       * one page).
       */
      forEachLink?: string;
      /**
       * Restrict a `forEachLink` loop to rows whose visible text contains one of
       * the names in this var (produced by an earlier step, e.g. an extract_text
       * list of lead names). Only meaningful with `forEachLink`; the var's value
       * is split on commas/newlines/semicolons into a match list, and a row is
       * acted on only when its text contains one of those names (case-insensitive).
       */
      forEachLinkMatchVar?: string;
      /**
       * Restrict a `forEachLink` loop to rows whose row/container text
       * contains one of these static marker phrases (any one match counts,
       * case-insensitive). For mixed-state lists (every active deal, only
       * some awaiting an update) where no due-date tab shows the whole
       * backlog. Only meaningful with `forEachLink`.
       */
      forEachLinkMatchText?: string[];
      /**
       * Pre-loop actions for a `forEachLink` sweep: run once on the landing
       * page after it settles and before the list is collected (e.g. open the
       * tab holding the rows). Only meaningful with `forEachLink`.
       */
      forEachSetupActions?: BrowseActionItem[];
      /**
       * Terminal-state guard: when a UI action fails AND the loaded page contains
       * this marker text (case-insensitive substring of the page source), the
       * automation's goal is already met (e.g. a lead another agent already
       * claimed, so there's no "Accept" button). The run then ENDS gracefully,
       * the step is recorded "skipped" and the run finishes as done, instead of
       * dead-lettering as a failure. Use for pages whose action can be a legitimate
       * no-op (e.g. Clever's "this referral opportunity has already been claimed").
       * Either one phrase or an array of 1 to 5 phrases; any one match counts.
       */
      skipWhenText?: string | string[];
      /**
       * Already-satisfied guard. Same trigger as skipWhenText (an action failed
       * and the failure page carries this marker) but the OPPOSITE verdict on
       * the rest of the run: the step is recorded "skipped" and the run CARRIES
       * ON, because only THIS STEP's goal is met.
       * The case it exists for: an accept wizard that finished, leaving the lead
       * accepted, while its last click timed out on a button that had gone
       * inert. Ending the run there (what skipWhenText does) loses the filing,
       * the owner email and the teammate hand-off for a lead we now own.
       * Pointing this at a fragment of the post-action confirmation also makes
       * the step idempotent, so the flow can be safely re-run for the same lead.
       * skipWhenText is checked FIRST and wins when both markers match.
       * Either one phrase or an array of 1 to 5 phrases; any one match counts.
       */
      continueWhenText?: string | string[];
      /**
       * Soft-fail: when an action fails with "no matching control on the page"
       * AFTER the appear wait, skip this step and keep the rest of the run
       * going. Distinct from continueWhenText (needs a success phrase on the
       * failure page). Consulted only after CLICK_TEXT_APPEAR_MS, and only for
       * that missing-control error. skipWhenText / continueWhenText still win
       * when the failure page matches them.
       */
      continueWhenMissingControl?: boolean;
      /**
       * Optional var written as "missing" when continueWhenMissingControl
       * fires, so a later when can skip the follow-up wait or text the owner.
       */
      missingControlSaveAs?: string;
      /**
       * Postcondition: after every action completed, the page's VISIBLE text
       * must show this marker (case-insensitive) within the render service's
       * expect window, or the step fails exactly like an action failure and
       * the markers above classify the failure page. A dispatched click is
       * not an applied click on a hydrating SPA (Amy's HomeLight claim,
       * 2026-08-16). Incompatible with forEachLink.
       */
      expectText?: string;
      /**
       * Blank-parse guard. Names fields of this step; when EVERY one of them
       * is blank (or "none") once the extraction has been merged into the run
       * vars, the step fails instead of letting the rest of the flow work a
       * lead with no name, phone, email or address. The owner and team are
       * paged with the lead link (alertClaimFailure) so a person works it by
       * hand. Exists because a portal redesign (Clever, Dec 2026) left the
       * page without the contact card and the flow went on to text "NOBODY
       * claimed the unreachable Clever lead" with every field empty, an alert
       * that looked like a real lead. Each name must be one of this step's
       * `fields` (enforced in validateDefinitionSemantics).
       */
      failWhenBlank?: string[];
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Create or enrich a customer profile keyed by an extracted phone var, so a
       * flow that LEARNS a lead's details (e.g. a credentialed browse_extract of
       * an accepted lead page) can file/fill the contact even when it never texts
       * them. `phoneVar` holds the lead's phone (E.164 or a North-American
       * number); `nameVar`/`emailVar` name vars an EARLIER step produced. Fill
       * behavior mirrors the SMS lead profile: the display name is set via the
       * alias-aware RPC, the email is filled only when empty, and a known
       * business contact (saved as an "other contact") is never recorded.
       */
      type: "upsert_customer";
      phoneVar: string;
      nameVar?: string;
      /**
       * The lead's email. Linked to the contact when `phoneVar` resolves to a
       * number, and used as the contact's IDENTITY when it does not: a lead
       * with an address and no number is filed as `email:<addr>` instead of
       * being skipped.
       */
      emailVar?: string;
      /**
       * Var holding the person's language ("en"/"es"; anything else ignored).
       * Stored as a DETECTED language so their own replies can still correct
       * it, and the step refreshes {{vars.contact_language}} either way.
       */
      languageVar?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Add a row to one of the business's custom tables, from a flow run.
       * `values` maps a column (by its field id, or the label the author saw
       * in the table picker) to a template rendered at plan time, so the row
       * can carry lead name, phone, email, page_id, page_name and any other
       * flow variable. `upsertKeyField` names the column that identifies the
       * row on redelivery: when set, a redelivery updates the row the first
       * attempt wrote instead of inserting a duplicate. `contactPhoneVar`
       * names a var holding the lead's phone; on a contact-linked table the
       * row is linked to that contact, and the step fails when the contact
       * does not exist yet for this business. `saveAs` writes the new (or
       * updated) row id into a var for later steps.
       */
      type: "add_table_row";
      tableId: string;
      tableName?: string;
      values: Record<string, string>;
      upsertKeyField?: string;
      contactPhoneVar?: string;
      saveAs?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Decisive conversation routing: classify a message into EXACTLY ONE of
       * the author's categories so a `branch` step can fork on meaning instead
       * of brittle substring matches. Reads the text in `textVar` (typically a
       * wait_for_reply's saveAs) or, when omitted, the triggering message
       * ({{trigger.windowText}}). The chosen category VALUE lands in
       * {{vars.<saveAs>}}; when the text is empty or nothing fits, the
       * reserved fallback "unclear" lands instead, so branches always have a
       * decidable value. Classification runs on the same spend-gated Gemini
       * extraction path as extract_text.
       */
      type: "classify";
      /** Var holding the text to classify; omitted = the triggering message. */
      textVar?: string;
      /** Optional context for the model, e.g. "The lead was asked why they are shopping." */
      question?: string;
      /** 2-12 categories; `value` is the token branches match on. */
      categories: { value: string; description?: string }[];
      saveAs: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Update the contact's TAGS (the dashboard's lead-state labels, "New
       * Lead", "Engaged", "Appointment Scheduled", ...) from a flow, so
       * automations can maintain the contact lifecycle without manual
       * bookkeeping. `phoneVar` identifies the contact (E.164 or a loose NANP
       * number, matched alias-aware); removals apply before additions so a
       * status transition is `removeTags: ["New Lead"], addTags: ["Contacted"]`
       * in one step. An unusable phone or a missing contact row SKIPS with a
       * note (a lead-data gap is not a flow bug). Tags are normalized like the
       * dashboard write path (trim, case-insensitive de-dup, 25-tag cap).
       */
      type: "update_contact";
      phoneVar: string;
      /**
       * Fallback identity for a lead with no usable phone: the var holding
       * their email address. The contact is then keyed by that address
       * (`email:<addr>`), which is the only way an email-only lead can carry a
       * tag at all, and therefore the only way a tag-triggered cadence can
       * reach them. Ignored whenever `phoneVar` resolves to a real number.
       */
      emailVar?: string;
      addTags?: string[];
      removeTags?: string[];
      /**
       * Rendered into the tag_changed event's `note:` line ({{trigger.note}}
       * in whatever flow the tag starts): how a tagger explains itself to the
       * flow it triggers, e.g. an automated first-contact ladder marking its
       * tag so the follow-up cadence skips the immediate call a manual tag
       * warrants.
       */
      noteTemplate?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Generate an AI image from the rendered prompt template and save a
       * signed URL to the stored image into {{vars.<saveAs>}}, consumable by
       * a later send_sms (mediaUrlVar → MMS) or embedded in a send_email
       * body. Runs on the spend-gated Gemini path (flat per-image price into
       * the shared AI budget; hard-refused when the budget is exhausted).
       * AiFlow runs are exempt from the conversational per-session image
       * limit, flows are owner-authored and explicitly enabled.
       */
      type: "generate_image";
      promptTemplate: string;
      /**
       * Optional source image to EDIT: a template resolving to
       * {{trigger.image}} (photo attached to the triggering MMS/email) or an
       * earlier step's image var. Empty render → generate from scratch;
       * unusable reference → the step fails. The worker only fetches
       * platform-controlled sources (own buckets + Telnyx media CDN).
       */
      inputImageTemplate?: string;
      saveAs: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Recall a URL a PRIOR flow run persisted (via browse_action
       * `rememberUrlKeyedByVar`) for the same person, into {{vars.<saveAs>}}.
       * Keys are gathered from the inbound group thread participants
       * (`keyFromTrigger: "participants"`) and/or vars naming phone numbers
       * (`keyVars`). Saves "" when nothing matches, guard the consuming step
       * with a `when` so it skips on a miss.
       */
      type: "recall_url";
      keyFromTrigger?: "participants";
      keyVars?: string[];
      saveAs: string;
      when?: StepCondition;
    }
  | {
      id: string;
      type: "http_call";
      label: string;
      method?: string;
      path?: string;
      bodyTemplate?: string;
      saveAs?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Multi-way branch (GHL-style If/Else): arms are evaluated top to bottom
       * against run vars and the FIRST match wins; no match → the `else` steps
       * run. Executed by recording the chosen arm id into the engine var
       * `__branch_<id>`; the flattened steps of untaken arms are then skipped
       * (recorded "skipped" with reason branch_not_taken) exactly like a
       * when_unmet skip. Nesting is capped at 3 levels at author time.
       */
      type: "branch";
      /** Display label, e.g. "What insurance type?". */
      question: string;
      /** 1-4 arms, first match wins. */
      branches: BranchArm[];
      /** "None matched" path (may be empty). */
      else: FlowStep[];
      /**
       * Optional guard on the WHOLE branch: unmet → the branch step skips, its
       * choice var is never recorded, and every arm/else step skips as
       * branch_not_taken.
       */
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Pause the run, then continue with the NEXT step. Exactly one mode:
       *   - minutes: relative wait (1..43200 = 30 days);
       *   - untilTime ("HH:MM") + timezone: wait until the next occurrence of
       *     that local wall-clock time;
       *   - untilDateTemplate: a template rendering to an ISO date/datetime
       *     (e.g. "{{vars.renewal_date}}"), wake then (a past/unparseable
       *     render fails OPEN: the step skips with a note);
       *   - relativeToTemplate + offsetMinutes: a template rendering to an
       *     ISO datetime plus a signed offset, negative = BEFORE it (the
       *     GHL "2 hours before the appointment" wait).
       * Implemented as an earliest_claim_at deferral (same machinery as SMS
       * quiet hours): nothing is sent, no attempt is burned, and the worker
       * re-claims the run when the time arrives. A context marker
       * (`__slept_<id>`) makes the step a no-op on re-entry so it never
       * re-defers.
       */
      type: "sleep";
      minutes?: number;
      untilTime?: string;
      /**
       * Zone the untilTime wall clock is read in. Blank or "recipient"
       * resolves at run time against the recipient clock (contact, then
       * location, then business); see resolveTimezone in _shared/timezone.ts.
       */
      timezone?: string;
      untilDateTemplate?: string;
      relativeToTemplate?: string;
      offsetMinutes?: number;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Arithmetic on numbers and dates: compute `left <operation> right`
       * and save the result into {{vars.<saveAs>}}, usable by later `when`
       * guards and branch conditions (lead scoring, "renewal within 30
       * days"). left/right are templates rendered against the run scope.
       * Number ops parse loose numerics ("$1,200" → 1200); date ops parse
       * ISO datetimes. An unparseable operand (or divide-by-zero) saves the
       * sentinel "not_a_number" instead of failing the run, a data gap is
       * not a flow bug, and branches can test for it.
       */
      type: "math";
      operation:
        | "add"
        | "subtract"
        | "multiply"
        | "divide"
        | "round"
        // "yes" when left < right, "no" otherwise, a deterministic threshold
        // gate (price bands), so the comparison is arithmetic rather than a
        // second LLM judgment that can contradict the extracted number.
        | "less_than"
        // left = ISO datetime, right = minutes → ISO datetime.
        | "date_add_minutes"
        // Whole days from left (ISO) to right (ISO); negative when right is earlier.
        | "date_diff_days";
      left: string;
      /** Unused by `round`. */
      right?: string;
      saveAs: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Look this person up on every calendar the business reads, for the
       * next `days` (default 14). Saves "yes" into {{vars.<saveAs>}} when an
       * upcoming event matches the rendered email, phone, or name, and "no"
       * otherwise. A "yes" also stamps the pre-send booking gate, so later
       * texts, emails, and AI calls are skipped. At least one template is
       * required. A search that fails saves "no".
       */
      type: "check_calendar";
      emailTemplate?: string;
      phoneTemplate?: string;
      nameTemplate?: string;
      /** 1 to 60. Omitted means 14. */
      days?: number;
      saveAs: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * GHL-style Goal Event checkpoint. Reached inline it is a no-op marker;
       * its power is the JUMP: when a watched external event (reply, booking,
       * tag, claim) lands for the run's lead while the run is queued/deferred
       * or parked awaiting a reply, the run fast-forwards straight to this
       * step, every step in between is recorded "skipped" (goal_jump). This
       * is "stop nurturing people who already converted": follow-up sends
       * between here and the current step never fire once the goal is hit.
       * Trunk-only (never inside a branch arm; enforced at author time) so a
       * jump can never land on an unevaluated branch path.
       */
      type: "goal";
      /** Display label, e.g. "Booked an appointment". */
      label: string;
      /** Watched milestones (any match jumps). 1-4 entries. */
      events: GoalEvent[];
      /** Inline guard only (a jump ignores it): unmet → the checkpoint skips. */
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Park the run until the phone number held in `phoneVar` texts back (or
       * `timeoutMinutes` elapses). The inbound webhook resumes the run with
       * the reply text in {{vars.<saveAs>}}. Remaining `no_reply` nudges then
       * skip. The default coworker still answers unless the flow set
       * `options.suppressDefaultReply` (it will send its own next customer
       * text). On timeout the sweep resumes with
       * {{vars.<saveAs>}} = "no_reply" so later steps branch with
       * `when: { var: saveAs, equals/notEquals "no_reply" }`. An unusable
       * phone in phoneVar resolves immediately to "no_reply", a lead-data
       * gap is not a flow bug.
       */
      type: "wait_for_reply";
      phoneVar: string;
      /** Var that receives the reply text. Default "reply_text". */
      saveAs?: string;
      /** How long to wait before the no-reply branch. Default 1440 (24h), max 43200 (30 days). */
      timeoutMinutes?: number;
      /**
       * Dynamic timeout: a template rendering to whole minutes (e.g.
       * "{{vars.report_wait_minutes}}" from a math step). A positive render
       * wins; anything else (empty, "not_a_number") falls back to
       * timeoutMinutes. Clamped to 1..43200 like the static field.
       */
      timeoutMinutesTemplate?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * BATCH-flow outbound AI call (the bridge between the run engine and the
       * real-time voice path): place a call to the phone number held in
       * `toVar`, let the AI bridge run the rendered `personaTemplate` script
       * on answer, then PARK the run (status `awaiting_call`, same machinery
       * as wait_for_reply) until the call ends. The call outcome lands in
       * {{vars.<saveAs>}} for later when/branch gating:
       *   - "transferred": the AI live-transferred the callee (see `transfer`);
       *   - "answered":    the callee answered and the AI ran, no transfer;
       *   - "no_answer":   the call rang out / was never answered (also the
       *                    timeout-sweep sentinel for a lost webhook);
       *   - "not_placed":  the callee phone was missing/unusable (lead-data
       *                    gap, skip, not a failure) or origination refused
       *                    before dialing;
       *   - "failed":      origination failed after validation.
       * Budget is enforced exactly like every outbound AI call (pre-dial probe
       * + authoritative post-dial reserve in telnyx-voice-originate); a budget
       * refusal defers the run and retries later instead of burning the step.
       */
      type: "place_ai_call";
      /** Var holding the callee's phone (same scope rule as wait_for_reply.phoneVar). */
      toVar: string;
      /** Greeting/script template the AI opens the call with (var-templated). */
      personaTemplate: string;
      /**
       * What the AI already KNOWS about the person (var-templated, e.g.
       * "Name: {{vars.lead_name}}. Property: {{vars.lead_address}}."). Injected
       * into the call's system prompt with a never-re-ask rule, without it
       * the AI asks for details the flow already extracted ("why are you
       * asking my name if you already have it?", live test Jul 15 2026).
       */
      contextTemplate?: string;
      /**
       * What to say when a machine picks up (var-templated). Absent means hang
       * up on the answering-machine verdict, which is what shipped with AMD in
       * #1214 and stays the default: a message nobody wrote is worse than none.
       * Present, and the worker waits for the outgoing greeting to finish,
       * speaks this once, and resolves the step with reason `voicemail_left`.
       */
      voicemailTemplate?: string;
      /**
       * Short clause appended to the owner's call summary when the outbound
       * call reached voicemail (nobody live answered), for example
       * "and sent text". Templated like the other step text. It is not injected
       * into the call prompt. Absent leaves that summary unchanged.
       */
      noAnswerSummaryNote?: string;
      /**
       * Post-call summary recipient: exactly one of notifyE164 / notifyRef /
       * notifyOwner. `notifyOwner` texts the business owner's configured alert
       * number, the tenant-neutral option a shared template can carry.
       */
      notifyE164?: string;
      notifyRef?: ContactRef;
      notifyOwner?: true;
      /** Summary goes to the resolved FIRST reach-ladder target of this call. */
      notifyFirstReachTarget?: true;
      /**
       * Copy the post-call summary to the contact's assigned agent
       * (contacts.owner_employee_id). A copy, not a fifth notify source:
       * the exactly-one rule ignores it, and the owner still always gets
       * the summary. The worker resolves the number at plan time.
       */
      copySummaryToAssignedAgent?: true;
      /**
       * Copy the post-call summary to one saved teammate as well as the
       * primary recipient (a second summary recipient, like
       * voice_ai_intake.alsoNotifyRef). A COPY, not a notify source: the
       * exactly-one rule ignores it. Mutually exclusive with
       * copySummaryToAssignedAgent (both use the session's one copy slot).
       * Resolved by the worker at plan time; an unresolvable ref drops the
       * copy and the call still places.
       */
      alsoNotifyRef?: ContactRef;
      /** Optional live-transfer config (pre-alert SMS + warm transfer). */
      transfer?: PlaceCallTransfer;
      /**
       * Second-leg warm transfer with a fallback ladder: the AI dials each
       * teammate IN ORDER on a separate B leg while the callee keeps talking
       * to it, bridging the first who answers. Mutually exclusive with
       * `transfer` (validated at author time). Refs only, never bare numbers.
       */
      reachTeammate?: {
        refs: ContactRef[];
        /** Seconds each target rings before the next is tried. Default 20. */
        ringSeconds?: number;
        /** Pre-alert SMS texted to each target as their phone starts ringing. */
        preSmsTemplate?: string;
        /** Round-robin the first N refs by last_reach_first_at (see schema). */
        rotateFirst?: number;
        /**
         * Ring the dialed contact's assigned agent first: at dial time the
         * worker rings the assigned agent first; if they are already in
         * refs they move to the front (dropping the later copy), otherwise
         * the worker prepends the contact's owning employee
         * (contacts.owner_employee_id, ACTIVE roster row with a phone) to
         * the ladder. Absence IS the off state; a contact with no assigned agent
         * leaves the ladder unchanged.
         */
        reachAssignedAgentFirst?: true;
      };
      /** Optional lead fields the AI captures during the call. */
      captureFields?: string[];
      /** Per-step calling window (see CallWindow). Absent = dial any time. */
      callWindow?: CallWindow;
      /**
       * business_locations row this call belongs to. Its zone sits between
       * the contact and the business when the call window resolves.
       */
      locationId?: string;
      /**
       * Minutes to hold the run parked waiting for this call's outcome. Tunes
       * only the LOST-WEBHOOK backstop: a normal hangup resumes the run right
       * away and a transfer resumes it the moment the bridge connects. Lower
       * it when a later step is time-sensitive, since this is the worst case
       * that step can be delayed by. Default 45.
       */
      waitMinutes?: number;
      /** Outcome var name. Default "call_outcome". */
      saveAs?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Arm a short-lived "expect a live-transfer call" window: the worker
       * upserts the business's voice_expected_transfers row, and while it is
       * unexpired and unconsumed, telnyx-voice-inbound bridges any inbound
       * call that matched NO per-caller voice routing straight to the target
       * (no AI conversation), then consumes the window, one arming transfers
       * exactly one call. Built for referral services (e.g. Clever) whose
       * concierges call from a rotating number pool minutes after an SMS cue
       * is confirmed. A BATCH step (runs on the async worker), not a voice
       * step, it typically sits in an SMS-triggered flow.
       */
      type: "arm_voice_transfer";
      /** Exactly one of toE164 / toRef (validated at author time). */
      toE164?: string;
      /** Dynamic target: a saved employee/contact resolved at execution time. */
      toRef?: ContactRef;
      /** How long the window stays armed. Default 20 minutes. */
      windowMinutes?: number;
      /** Optional short greeting spoken to the caller before the bridge. */
      whisper?: string;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Brief the AI that is on a live call RIGHT NOW with what this run just
       * learned (voice_set_call_brief replaces the session's context_note; the
       * on-box bridge polls it and tells the model mid-conversation). Pairs with
       * voice_ai_intake.answerFirst, where the AI answers within seconds of a
       * partner's alert while the portal read only finishes a minute later.
       *
       * A BATCH step like arm_voice_transfer, and a recorded NO-OP when no call
       * from `fromE164` is live: most runs have no call to brief.
       */
      type: "voice_brief";
      /** The partner/customer line whose live call is briefed. */
      fromE164: string;
      /** What the AI should now know; rendered against run vars. */
      noteTemplate: string;
      /** Only brief a call that started within this window. Default 30. */
      withinMinutes?: number;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Park until the AI's live call from `fromE164` hangs up, then continue
       * with what the AI captured on it. The other half of voice_brief: that one
       * pushes details INTO a live call, this one waits for the call and pulls
       * the captured details back out (the partner withholds the customer's
       * number until after the call, so the conversation is often the only
       * source for it).
       *
       * Parks like place_ai_call (status `awaiting_call`, resumed through the
       * session's flow_run link). An ENDED session inside the window hydrates
       * without parking, and no session at all just continues.
       */
      type: "wait_for_call";
      /** The partner line whose AI call this run waits on. */
      fromE164: string;
      /** Only wait on a call that started within this window. Default 30. */
      withinMinutes?: number;
      /** Give up after this long and continue with "no_call". Default 60. */
      timeoutMinutes?: number;
      /**
       * How long to wait for the call to START when none is live yet. Default
       * 0 (the historical behavior: attach to a live call or return "no_call"
       * immediately). Keep it short, it delays every step after this one.
       */
      awaitStartMinutes?: number;
      /** Outcome var: answered / no_call. Default "call_outcome". */
      saveAs?: string;
      /** Namespace for the captured fields. Default "call_". */
      capturePrefix?: string;
      /**
       * Also copy a captured field into the flow's own var when that var is
       * still empty, so one var can drive the sends even if the partner never
       * supplied a value.
       */
      backfill?: Array<{ from: string; to: string }>;
      when?: StepCondition;
    }
  // ── Voice steps (real-time call routing; executed by the Telnyx voice webhook
  // state machine, NOT the async ai-flow-worker). Only valid under a VoiceTrigger. ──
  | {
      id: string;
      /**
       * Ring a human and warm-transfer the live caller to them for `ringSeconds`
       * (default 20). On no-answer the voice webhook advances to the next
       * ring_handoff, then the voice_ai_intake (if any). Step order = ring order.
       */
      type: "ring_handoff";
      /** Exactly one of toE164 / toRef (validated at author time). */
      toE164?: string;
      /** Dynamic dial target resolved live just before compile; see ContactRef. */
      toRef?: ContactRef;
      ringSeconds?: number;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * AI takeover after every ring_handoff missed: a human presses 1 to hand
       * the live caller to the AI worker, which captures the lead and texts a
       * summary (+ transcript) to `notifyE164`. At most one per flow; must be the
       * last step and preceded by a ring_handoff.
       */
      type: "voice_ai_intake";
      /** Exactly one of notifyE164 / notifyRef (validated at author time). */
      notifyE164?: string;
      /** Dynamic summary recipient resolved live just before compile. */
      notifyRef?: ContactRef;
      /** Optional SECOND recipient of the same summary (at most one source). */
      alsoNotifyE164?: string;
      alsoNotifyRef?: ContactRef;
      persona?: string;
      captureFields?: string[];
      /**
       * AI-first: the AI answers the call itself and the ring_handoff steps
       * above become the fallback for when it cannot (no voice budget,
       * unhealthy bridge, refused DTMF). Built for partner lines that call the
       * moment a lead lands, where the referral is won by accepting ON the call.
       */
      answerFirst?: true;
      /** IVR accept digits pressed after answering, in order. answerFirst only. */
      acceptDigits?: Array<{ digit: string; afterSeconds?: number }>;
      /** Pause between the last digit and attaching the AI media. answerFirst only. */
      mediaStartSeconds?: number;
      /**
       * Press the accept digit when the recording ASKS for it rather than on a
       * timer: media attaches immediately, the AI listens, and the bridge's
       * press_digits tool sends the digit. Replaces acceptDigits/
       * mediaStartSeconds. answerFirst only.
       */
      acceptOnPrompt?: { digit: string; fallbackSeconds?: number };
      /**
       * Text identifying the partner's alert SMS; the newest inbound text
       * containing it becomes the AI's pre-call brief. answerFirst only.
       */
      briefFromSmsContaining?: string;
      /**
       * AI-first warm forward: while the AI holds the caller on the line it
       * dials each teammate IN ORDER on a separate B leg (the same
       * reach_teammate ladder place_ai_call uses) and bridges the first who
       * genuinely answers. When nobody does, the AI stays on, screens the
       * caller, and the summary goes to notify/alsoNotify as usual.
       * answerFirst only. Refs only, never bare numbers.
       */
      reachTeammate?: {
        refs: ContactRef[];
        /** Seconds each teammate rings before the next. Default 20. */
        ringSeconds?: number;
      };
      /**
       * Runtime only, never authored: the ladder resolveVoiceContactRefs
       * resolved from `reachTeammate.refs` (roster name + live number), in
       * order. compileVoiceFlow turns it into the session's reach_targets.
       */
      reachResolved?: Array<{ name: string; e164: string }>;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Live transfer: ring the targets in order through the warm-handoff
       * ladder (per-target ring window, premium AMD, next-target advance),
       * optionally speaking `whisper` first. A voice_transfer flow has
       * exactly one step (no ring_handoff/voice_ai_intake). The single-target
       * form (toE164 / toRef, optional ringSeconds) stays backward
       * compatible; `targets` carries the ordered ladder.
       */
      type: "voice_transfer";
      /** Exactly one of toE164 / toRef, unless `targets` is set (validated at author time). */
      toE164?: string;
      /** Dynamic transfer target resolved live just before compile. */
      toRef?: ContactRef;
      /** Ordered ladder targets; exactly one of toE164 / toRef per target. */
      targets?: Array<{ toE164?: string; toRef?: ContactRef; ringSeconds?: number }>;
      /** Ring window (seconds) for the single-target form; default 20. */
      ringSeconds?: number;
      whisper?: string;
      /**
       * Missed-callback at the end of the ladder (spoken callback message +
       * missed text to every target). Default-on; false opts the step out.
       */
      missedCallback?: boolean;
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Outbound origination: place a call to `toE164` (or an entry-supplied
       * number) and let the AI bridge talk to the callee on answer. Budget is
       * reserved before the AI media attaches; the captured summary + transcript
       * text to `notifyE164`. The single step of an outbound voice flow.
       */
      type: "outbound_call";
      /** Default callee: at most one of toE164 / toRef (entry may override). */
      toE164?: string;
      toRef?: ContactRef;
      /** Exactly one of notifyE164 / notifyRef (validated at author time). */
      notifyE164?: string;
      /** Dynamic summary recipient resolved live just before compile. */
      notifyRef?: ContactRef;
      persona?: string;
      captureFields?: string[];
      when?: StepCondition;
    }
  | {
      id: string;
      /**
       * Park and wake again for each touch on the business follow-up
       * schedule. Stops when the lead replies, opts out, or the schedule
       * ends. "stored" (the default) reads business_configs. "inline" carries
       * the schedule on the step. A schedule with mode "nurture" repeats
       * its message pool until a stop condition instead of ending.
       */
      type: "follow_up_cadence";
      source?: "stored" | "inline";
      phoneVar?: string;
      emailVar?: string;
      nameVar?: string;
      cadence?: unknown;
      when?: StepCondition;
    };

export type FlowStepType = FlowStep["type"];

export type AiFlowOptions = {
  /**
   * When true, an inbound SMS that fires this flow, or that a parked
   * wait_for_reply of this flow captures, does NOT also get the normal
   * Coworker AI reply (e.g. a ReferralExchange lead-source number we only
   * want to act on, or a classify-then-ack sequence that will text the
   * lead itself). A silence-nudge cadence should leave this off so a lead
   * who texts back is handed to the coworker.
   */
  suppressDefaultReply?: boolean;
  /**
   * When true, every browse step captures a screenshot, and a browse_action
   * that fails captures a before-actions + at-failure pair, stored for the
   * dashboard run "investigate" view. Default off so flows that don't need it
   * pay no extra capture latency/storage.
   */
  captureStepScreenshots?: boolean;
  /**
   * Browser debug capture. `screens` matches captureStepScreenshots. `max`
   * stores a before and after shot plus page source for every browser
   * action until `debugMaxUntil`. Only a verified platform admin can set
   * `max`. Absent means the legacy boolean decides.
   */
  debugLevel?: "off" | "screens" | "max";
  /** ISO time after which `max` is no longer honored. */
  debugMaxUntil?: string;
  /**
   * GHL "stop on response" / FUB "pause on reply": when true, an inbound SMS
   * from the lead CANCELS their pending runs of this flow (queued /
   * awaiting_reply / awaiting_call, never the human-parked states) instead
   * of letting the remaining follow-ups fire at someone who already answered.
   * The one run whose wait_for_reply consumed that exact reply is exempt,
   * it processes the reply through its authored branch logic. Applied by
   * telnyx-sms-inbound via response_stop.ts. Default off.
   */
  stopOnResponse?: boolean;
  /**
   * GHL "pause on response": when set, an inbound SMS or email from the
   * lead PAUSES their pending runs of this flow for `days` days instead of
   * canceling them: the run is parked until the pause ends (a reply during
   * the pause extends it), then the follow-up cadence resumes at the next
   * pending step. Only a signup/conversion goal (or STOP/opt-out) ends the
   * sequence. Applied by telnyx-sms-inbound and the email inbound path via
   * response_stop.ts, and honored by the follow-up cadence step. Never
   * combined with stopOnResponse or a "replied" goal (rejected at save).
   * Default off.
   */
  pauseOnResponse?: { days: number };
  /**
   * GHL "allow re-entry": when EXPLICITLY false, a contact who already has a
   * run of this flow (any status, test runs excluded) is not enrolled again.
   * Enforced best-effort at the lead-keyed enqueue sites (inbound SMS
   * trigger eval, contact events, the Node enqueueAiFlowRun); enqueues with
   * no lead identity (e.g. webhook payloads before extraction) are governed
   * by their own dedupe keys instead. Default (undefined/true) = re-entry
   * allowed, today's behavior.
   */
  allowReentry?: boolean;
  /**
   * Booking precheck opt-out: when EXPLICITLY false, the worker skips the
   * pre-send booking check for this flow entirely, no precheck call, no
   * jump to the appointment_booked goal, no already_booked skip. Default
   * (undefined/true) = the check runs, today's behavior. For flows whose
   * audience is already booked on purpose, a Black Friday send to current
   * clients, where the booking is the reason they are in the flow.
   */
  skipIfBooked?: boolean;
  /**
   * Booking link click check opt-out: when EXPLICITLY false, the worker
   * skips the booking-link-click check before a flow marks a lead Inactive,
   * so a lead who tapped a tracked booking link is marked Inactive as
   * today, with no rerouted alert and no extra booking link text. Default
   * (undefined/true) = the check runs, the behavior every existing flow
   * already has once this ships.
   */
  checkBookingLinkBeforeInactive?: boolean;
  /**
   * Post-extraction lead dedupe: when true, the worker cancels a run before
   * its FIRST communication step if the extracted lead identity
   * (vars.lead_phone / vars.lead_email, contact-expanded), plus the
   * property (vars.lead_address) when both runs carry one, matches an
   * earlier non-failed, non-test run of the SAME flow. Complements
   * allowReentry (sender-keyed, enqueue-time), which cannot see lead-source
   * relay texts that arrive with an empty or shared sender (realtor.com's
   * "New inquiry"/"Repeat inquiry" notifications). Fails open on lookup
   * errors. Default off.
   */
  dedupeLeadRuns?: boolean;
  /**
   * Cancel a later run when these extracted vars match an earlier non-failed
   * run of this flow inside `dedupeLeadRunsWindowMinutes` (default 12 hours).
   * HomeLight's several hmlt.co links for one referral are the case: the
   * link is not the identity, first name + price + city is.
   */
  dedupeLeadRunsByFields?: string[];
  /** Lookback for `dedupeLeadRunsByFields`. Default 12 hours when the fields are set. */
  dedupeLeadRunsWindowMinutes?: number;
  /**
   * Skip a team or lead message whose slot was already sent for this
   * referral, in this run or an earlier one inside the dedupe window.
   * Resuming the step that sent it does not count as a second send.
   */
  idempotentLeadMessages?: boolean;
  /**
   * Page the owner, with the lead details captured so far, when a run
   * dead-letters. Covers SMS-triggered lead alerts, which the opt-in
   * generic failure page does not.
   */
  alertOnRunFailure?: boolean;
  /**
   * When true, the TEXTING coworker may enroll the customer it is currently
   * texting with into this flow (the start_aiflow_for_contact tool). This is
   * the per-flow owner opt-in behind that tool's gate, the customer-facing
   * model can never see or start a flow without it. Default off: nothing
   * changes for existing flows, and the SMS surface stays barred from every
   * other automation.
   */
  agentInvocable?: boolean;
  /**
   * Voice warm-handoff flows only: frame every alert text this flow sends
   * (the missed/answered warm-transfer notices from telnyx-voice-call-end and
   * the AI intake summary from the voice bridge) in a row of asterisks, the
   * same framing the $1M+ keep-for-owner alert uses, so a live transfer is
   * unmissable among routine texts. Bodies are unchanged; only the frame is
   * added. Carried onto the compiled HandoffContext (`star_alerts`) at chain
   * start so both senders read it off the session row. Default off.
   */
  starAlerts?: boolean;
  /**
   * Leave this flow out of the daily/weekly digest email: notifications-digest
   * excludes its runs from the query, so they are neither listed nor counted
   * toward the event total or the "did anything happen" send gate.
   *
   * For a polling or scheduled flow, one line per run is not a summary, it is
   * the whole email: HQ's Gmail triage put 17 identical "Team inbox triage
   * (HQ), done" lines into the Aug 17 2026 daily summary and buried the one
   * real call under them.
   *
   * Distinct from `digest_customer_facing_only` on notification_preferences,
   * which decides whether the digest sends AT ALL on a quiet day. This one
   * decides what a digest that does send contains, per flow. Default off.
   */
  hideFromDigest?: boolean;
  /**
   * Start the run the MOMENT the triggering message arrives: the inbound
   * webhook kicks the worker in the background right after queueing, instead of
   * leaving the run to the next tick (up to about a minute later). The tick is
   * still the retry net, so a failed kick costs only the latency it was trying
   * to save. Default off, a kick per inbound message is a real invocation cost
   * and a minute is invisible to almost every flow.
   */
  startImmediately?: boolean;
};

/**
 * Flow-level drip pacing (GHL "Drip"): consecutive enqueues for this flow
 * are spaced `intervalMinutes` apart via earliest_claim_at, so a bulk
 * enrollment (lead-backlog import, webhook burst) trickles through the send
 * steps instead of bursting. Applied at enqueue time by the Node-side
 * enqueueAiFlowRun (the bulk paths); a single inbound SMS is never "bulk"
 * and keeps firing immediately.
 */
export type FlowDrip = {
  /** Minutes between consecutive run starts (1..1440). */
  intervalMinutes: number;
};

export type AiFlowDefinition = {
  version: typeof AI_FLOW_DEFINITION_VERSION;
  trigger: FlowTrigger;
  /**
   * Additional triggers (OR semantics): the flow starts when ANY trigger in
   * [trigger, ...triggers] fires. Capped at 4 extras (5 total). Voice flows
   * stay single-trigger (they run on the real-time call path, not the batch
   * worker), enforced at write time by validateDefinitionSemantics.
   */
  triggers?: FlowTrigger[];
  steps: FlowStep[];
  /** Flow-level business-hours gate on communication steps. */
  timeWindow?: FlowTimeWindow;
  /** Flow-level drip pacing for bulk enqueues. */
  drip?: FlowDrip;
  options?: AiFlowOptions;
};

/** A message in the correlation window the trigger evaluates over. */
export type CorrelationMessage = {
  text: string;
  from: string;
  /** Epoch milliseconds the message was received. */
  atMs: number;
};

export type TriggerContext = {
  /** Most-recent-last messages from the same sender (incl. the current one). */
  messages: CorrelationMessage[];
  /** Evaluation time (epoch ms). Defaults to Date.now() in the evaluator. */
  nowMs?: number;
};

export type TriggerResult = {
  matched: boolean;
  /** Combined text of the in-window messages (newest last). Conditions use this. */
  windowText: string;
  /** Newest URL in the window, if any. */
  url: string | null;
  /**
   * The message that started this run: the one that carries `url`, plus the
   * text half of a text-then-link pair. Older alerts in the window are not
   * included. Empty when the window is empty.
   */
  messageText: string;
};
