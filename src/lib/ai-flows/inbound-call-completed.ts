/**
 * Enroll call-end follow-up when an inbound AI call's transcript is saved.
 *
 * The capture tool only opens the contact_created door, and only for a
 * contact it just created. This is the other door. It runs after the voice
 * bridge marks the transcript completed. The two doors share a phone and a
 * window, so a caller the capture tool already enrolled is not texted again.
 *
 * Exclusions fail closed: a read we could not finish is not a green light.
 * The contact row and the Voice Capture tag are written for every
 * non-excluded inbound call, including short ones that do not enroll.
 */

import { checkSmsOptOut } from "@/lib/sms/opt-outs";
import { coerceOwnerPhoneToE164 } from "@/lib/phone/e164";
import { ensureCapturedContact } from "@/lib/customer-memory/capture-contact";
import { MAX_CONTACT_TAGS, normalizeContactTags } from "@/lib/customer-memory/types";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { recordAgreedCallback } from "@/lib/ai-flows/agreed-callback";
import { evaluateTriggerConditions } from "@/lib/ai-flows/trigger-eval";
import {
  assessInboundCallFollowup,
  callDurationSeconds,
  flowWatchesVoiceCapture,
  inboundCallDedupeKey,
  inboundCallTriggerScope,
  priorRunBlocksReenroll,
  reenrollWindowMs,
  silentInboundCallSummary,
  VOICE_CAPTURE_TAG,
  type InboundCallExclusions,
  type InboundCallFacts
} from "@/lib/ai-flows/inbound-call-eligibility";
import { isPlaceholderLeadName } from "../../../supabase/functions/_shared/ai_flows/engine";
import { partnerStaffSelfId } from "../../../supabase/functions/_shared/conversation_guards";
import { tagsHaveDncTag } from "../../../supabase/functions/_shared/do_not_contact";
import { isTestModeTrigger } from "../../../supabase/functions/_shared/ai_flows/test_mode";
import {
  resolveFromMatchesRefValues,
  type ContactRefSupabase
} from "../../../supabase/functions/_shared/ai_flows/contact_ref";
import type { TriggerCondition } from "@/lib/ai-flows/schema";
import {
  brandBookingUrl,
  resolveCallBrandScope
} from "@/lib/voice-tools/call-brand";
import { parseBrandConfig } from "@/lib/brand-config";

// Structural client, same idea as the contact-event enqueue.
type AnyClient = any;

const FLOW_PAGE = 1000;
// Existence pages, not a newest-N slice. A full page of test runs is not
// "no blocker": keep going. Past this many pages of only test runs, stop
// and do not enroll. The unit test builds full pages of this size.
const PRIOR_PAGE = 100;
const MAX_PRIOR_PAGES = 20;

export type InboundCallCompletedResult = {
  action: "enrolled" | "alerted" | "skipped";
  reason: string;
  enqueued: number;
};

type TranscriptRow = {
  id?: string;
  call_control_id?: string | null;
  direction?: string | null;
  status?: string | null;
  call_kind?: string | null;
  caller_e164?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
};

type ContactSnap = {
  id: string;
  tags: string[];
  displayName: string | null;
  email: string | null;
};

type FlowRow = {
  id: string;
  enabled?: boolean;
  deleted_at?: string | null;
  definition?: {
    trigger?: { channel?: unknown; conditions?: unknown; reenrollAfterDays?: unknown };
    triggers?: Array<{ channel?: unknown; conditions?: unknown; reenrollAfterDays?: unknown }>;
    options?: { allowReentry?: unknown };
  } | null;
};

type PriorRun = {
  flow_id?: string;
  created_at?: string;
  context?: { trigger?: Record<string, unknown> } | null;
};

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function skipped(reason: string): InboundCallCompletedResult {
  return { action: "skipped", reason, enqueued: 0 };
}

function realName(raw: string | null | undefined): string | null {
  const name = raw?.trim() ?? "";
  if (!name || isPlaceholderLeadName(name)) return null;
  return name;
}

function inboundTriggers(def: FlowRow["definition"]): Array<{
  conditions: TriggerCondition[];
  reenrollAfterDays: unknown;
}> {
  const list = [def?.trigger, ...(def?.triggers ?? [])];
  const out: Array<{ conditions: TriggerCondition[]; reenrollAfterDays: unknown }> = [];
  for (const trig of list) {
    if (!trig || trig.channel !== "inbound_call_completed") continue;
    out.push({
      conditions: Array.isArray(trig.conditions) ? (trig.conditions as TriggerCondition[]) : [],
      reenrollAfterDays: trig.reenrollAfterDays
    });
  }
  return out;
}

async function loadTranscript(
  db: AnyClient,
  businessId: string,
  transcriptId: string
): Promise<TranscriptRow | null> {
  // Central on purpose. The bridge writes this row to central and then
  // posts here. The journal has not replayed, so a box read comes back
  // empty and the caller never enrolls. The row is seconds old, inside
  // the purge keep floor.
  const { data, error } = await db
    .from("voice_call_transcripts")
    .select("id, call_control_id, direction, status, call_kind, caller_e164, started_at, ended_at")
    .eq("id", transcriptId)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as TranscriptRow | null) ?? null;
}

/**
 * Both sides of the transcript in one read: the caller's turns drive the
 * follow-up facts, the AI's turns feed the agreed-callback hook. One
 * query, not two, so the hook never costs a second read (and the
 * scripted-query tests keep their exact counts). A row's role decides its
 * side; a non-string body reads as empty, same as the old caller-only
 * load. A row with no role, or any role but assistant, is a caller turn.
 * Rows carry turn_index (monotonic per transcript), so the pairing is
 * transcript order, not insertion luck: precedingCaller[i] is the caller
 * turn immediately before assistant turn i, or "" when the AI spoke
 * first. A bare "tomorrow ... works" is gated on that one turn only, so
 * a "call" mentioned earlier in the call cannot turn a showing
 * agreement into a callback. Rows without turn_index (older reads) keep
 * their returned order.
 */
async function loadTranscriptTurns(
  db: AnyClient,
  transcriptId: string
): Promise<{ caller: string[]; assistant: string[]; precedingCaller: string[] }> {
  const { data, error } = await db
    .from("voice_call_transcript_turns")
    .select("content, role, turn_index")
    .eq("transcript_id", transcriptId)
    .order("turn_index", { ascending: true });
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as Array<{
    content?: string | null;
    role?: string | null;
    turn_index?: unknown;
  }>;
  const ordered =
    rows.every((row) => typeof row.turn_index === "number")
      ? [...rows].sort((a, b) => (a.turn_index as number) - (b.turn_index as number))
      : rows;
  const caller: string[] = [];
  const assistant: string[] = [];
  const precedingCaller: string[] = [];
  let lastCaller = "";
  for (const row of ordered) {
    const content = typeof row.content === "string" ? row.content : "";
    if (row.role === "assistant") {
      assistant.push(content);
      precedingCaller.push(lastCaller);
    } else {
      caller.push(content);
      lastCaller = content;
    }
  }
  return { caller, assistant, precedingCaller };
}

function phoneList(rows: Array<Record<string, unknown>>, key: string): Array<string | null> {
  return rows.map((row) => (typeof row[key] === "string" ? (row[key] as string) : null));
}

async function listRows(
  db: AnyClient,
  table: string,
  columns: string,
  filters: Array<(q: AnyClient) => AnyClient>
): Promise<Array<Record<string, unknown>>> {
  let q = db.from(table).select(columns);
  for (const filter of filters) q = filter(q);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as Array<Record<string, unknown>>;
}

/**
 * Every exclusion source, in a fixed order. A thrown read becomes
 * checkFailed. Callers that already failed a structural check never get here.
 */
async function loadExclusions(
  db: AnyClient,
  businessId: string,
  phone: string
): Promise<{
  exclusions: InboundCallExclusions;
  contact: ContactSnap | null;
  brandConfigRaw: unknown;
}> {
  const none: InboundCallExclusions = {
    staff: false,
    businessNumber: false,
    otherTenantOwner: false,
    outreachProspect: false,
    optedOut: false,
    doNotContact: false,
    neverAutoFollowUp: false,
    checkFailed: false
  };
  const caller = coerceOwnerPhoneToE164(phone) ?? phone;

  const biz = await db
    .from("businesses")
    .select("phone, brand_config")
    .eq("id", businessId)
    .maybeSingle();
  if (biz.error) throw new Error(biz.error.message);
  const settings = await db
    .from("business_telnyx_settings")
    .select("forward_to_e164, telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  if (settings.error) throw new Error(settings.error.message);
  const prefs = await db
    .from("notification_preferences")
    .select("phone_number")
    .eq("business_id", businessId)
    .maybeSingle();
  if (prefs.error) throw new Error(prefs.error.message);
  const team = await listRows(db, "ai_flow_team_members", "phone_e164", [
    (q) => q.eq("business_id", businessId),
    (q) => q.eq("active", true)
  ]);
  const routes = await listRows(db, "telnyx_voice_routes", "to_e164", [
    (q) => q.eq("business_id", businessId)
  ]);

  const bizRow = (biz.data ?? {}) as { phone?: string | null; brand_config?: unknown };
  const settingsRow = (settings.data ?? {}) as {
    forward_to_e164?: string | null;
    telnyx_sms_from_e164?: string | null;
  };
  const prefsRow = (prefs.data ?? {}) as { phone_number?: string | null };
  const staff = new Set(
    [
      bizRow.phone,
      settingsRow.forward_to_e164,
      prefsRow.phone_number,
      ...phoneList(team, "phone_e164")
    ]
      .map((n) => coerceOwnerPhoneToE164(n ?? ""))
      .filter((n): n is string => Boolean(n))
  );
  const dids = new Set(
    [settingsRow.telnyx_sms_from_e164, ...phoneList(routes, "to_e164")]
      .map((n) => coerceOwnerPhoneToE164(n ?? ""))
      .filter((n): n is string => Boolean(n))
  );
  none.staff = staff.has(caller);
  none.businessNumber = dids.has(caller);

  const otherBiz = await listRows(db, "businesses", "id", [
    (q) => q.eq("phone", phone),
    (q) => q.neq("id", businessId),
    (q) => q.limit(1)
  ]);
  const otherPrefs = await listRows(db, "notification_preferences", "business_id", [
    (q) => q.eq("phone_number", phone),
    (q) => q.neq("business_id", businessId),
    (q) => q.limit(1)
  ]);
  none.otherTenantOwner = otherBiz.length > 0 || otherPrefs.length > 0;

  const last10 = phone.replace(/\D/g, "").slice(-10);
  const prospects = await listRows(db, "outreach_prospects", "id", [
    (q) => q.eq("business_id", businessId),
    (q) => q.or(`phone.eq.${phone},phone.eq.${last10},phone.ilike.%${last10}`),
    (q) => q.limit(1)
  ]);
  none.outreachProspect = prospects.length > 0;

  const contactRes = await db
    .from("contacts")
    .select("id, do_not_contact, never_auto_follow_up, tags, display_name, email")
    .eq("business_id", businessId)
    .eq("customer_e164", phone)
    .maybeSingle();
  if (contactRes.error) throw new Error(contactRes.error.message);
  const contactRow = contactRes.data as {
    id?: string;
    do_not_contact?: boolean | null;
    never_auto_follow_up?: boolean | null;
    tags?: string[] | null;
    display_name?: string | null;
    email?: string | null;
  } | null;
  none.doNotContact =
    contactRow?.do_not_contact === true || tagsHaveDncTag(contactRow?.tags ?? []);
  none.neverAutoFollowUp = contactRow?.never_auto_follow_up === true;

  const opt = await checkSmsOptOut(businessId, phone, db);
  if (!opt.ok) {
    none.checkFailed = true;
  } else {
    none.optedOut = opt.optedOut;
  }

  const contact: ContactSnap | null =
    contactRow?.id
      ? {
          id: contactRow.id,
          tags: Array.isArray(contactRow.tags) ? contactRow.tags : [],
          displayName: typeof contactRow.display_name === "string" ? contactRow.display_name : null,
          email: typeof contactRow.email === "string" ? contactRow.email : null
        }
      : null;
  return { exclusions: none, contact, brandConfigRaw: bizRow.brand_config ?? null };
}

async function loadFlows(db: AnyClient, businessId: string): Promise<FlowRow[] | null> {
  const rows: FlowRow[] = [];
  for (let offset = 0; ; offset += FLOW_PAGE) {
    const { data, error } = await db
      .from("ai_flows")
      .select("id, enabled, deleted_at, definition")
      .eq("business_id", businessId)
      .or(
        "definition->trigger->>channel.eq.inbound_call_completed,definition->trigger->>channel.eq.contact_created,definition->triggers.not.is.null"
      )
      .order("id", { ascending: true })
      .range(offset, offset + FLOW_PAGE - 1);
    if (error) {
      console.error("inbound-call-completed: flow lookup", error.message);
      if (rows.length === 0) return null;
      break;
    }
    const batch = (data ?? []) as FlowRow[];
    rows.push(...batch);
    if (batch.length < FLOW_PAGE) break;
  }
  return rows;
}

/**
 * Flow ids in `flowIds` that already have a real run for this phone inside
 * the window. `null` means the read failed or a long stretch of test runs
 * hid the answer: the caller must not enroll.
 *
 * Test runs are skipped in process. A SQL `neq` on `test_mode` would also
 * drop rows where the key is null, which is every live run.
 */
async function blockedFlowIds(
  db: AnyClient,
  businessId: string,
  phone: string,
  flowIds: string[],
  windowMs: number | null,
  nowMs: number
): Promise<Set<string> | null> {
  const wanted = new Set(flowIds);
  const blocked = new Set<string>();
  for (let page = 0; page < MAX_PRIOR_PAGES; page++) {
    let q = db
      .from("ai_flow_runs")
      .select("flow_id, created_at, context")
      .eq("business_id", businessId)
      .eq("context->trigger->>from", phone)
      .in("flow_id", [...wanted])
      .order("created_at", { ascending: false });
    if (windowMs !== null) {
      q = q.gte("created_at", new Date(nowMs - windowMs).toISOString());
    }
    const { data, error } = await q.range(page * PRIOR_PAGE, page * PRIOR_PAGE + PRIOR_PAGE - 1);
    if (error) {
      console.error("inbound-call-completed: prior runs", error.message);
      return null;
    }
    const batch = (data ?? []) as PriorRun[];
    for (const run of batch) {
      if (isTestModeTrigger(run.context?.trigger)) continue;
      const id = typeof run.flow_id === "string" ? run.flow_id : "";
      if (!wanted.has(id)) continue;
      const created = Date.parse(run.created_at ?? "");
      if (!priorRunBlocksReenroll(created, nowMs, windowMs)) continue;
      blocked.add(id);
    }
    if (blocked.size === wanted.size) return blocked;
    if (batch.length < PRIOR_PAGE) return blocked;
  }
  console.error("inbound-call-completed: prior runs still look like test runs");
  return null;
}

async function appendVoiceCaptureTag(
  db: AnyClient,
  businessId: string,
  phone: string,
  tags: string[]
): Promise<void> {
  const normalized = normalizeContactTags(tags);
  if (normalized.some((tag) => tag.toLowerCase() === VOICE_CAPTURE_TAG.toLowerCase())) return;
  if (normalized.length >= MAX_CONTACT_TAGS) return;
  const { error } = await db
    .from("contacts")
    .update({
      tags: [...normalized, VOICE_CAPTURE_TAG],
      updated_at: new Date().toISOString()
    })
    .eq("business_id", businessId)
    .eq("customer_e164", phone);
  if (error) console.error("inbound-call-completed: voice capture tag", error.message);
}

async function alertOwnerOnce(
  db: AnyClient,
  businessId: string,
  transcriptId: string,
  phone: string,
  durationSeconds: number
): Promise<InboundCallCompletedResult> {
  const { data, error } = await db
    .from("notifications")
    .select("id")
    .eq("business_id", businessId)
    .eq("kind", "silent_inbound_call")
    .filter("payload->>transcriptId", "eq", transcriptId)
    .limit(1)
    .maybeSingle();
  if (error) return skipped("alert_check_failed");
  if (data) return skipped("already_alerted");
  try {
    await dispatchUrgentNotification({
      businessId,
      kind: "silent_inbound_call",
      summary: silentInboundCallSummary(phone, durationSeconds),
      payload: { transcriptId, callerPhone: phone, durationSeconds: Math.round(durationSeconds) },
      ctaPath: `/dashboard/calls/${transcriptId}`,
      ctaLabel: "Open call"
    });
  } catch (err) {
    console.error("inbound-call-completed: silent alert", errText(err));
    return skipped("alert_failed");
  }
  return { action: "alerted", reason: "silent_call", enqueued: 0 };
}

export async function handleInboundCallCompleted(
  db: AnyClient,
  input: { businessId: string; transcriptId: string; nowMs?: number }
): Promise<InboundCallCompletedResult> {
  const nowMs = input.nowMs ?? Date.now();
  let transcript: TranscriptRow | null;
  try {
    transcript = await loadTranscript(db, input.businessId, input.transcriptId);
  } catch (err) {
    console.error("inbound-call-completed: transcript", errText(err));
    return skipped("transcript_unreadable");
  }
  if (!transcript) return skipped("transcript_missing");

  const phone = (transcript.caller_e164 ?? "").trim();
  const kind = transcript.call_kind ?? "ai";
  if (transcript.status !== "completed" || transcript.direction !== "inbound" || kind !== "ai") {
    return skipped("not_inbound_completed");
  }
  if (!phone.startsWith("+")) return skipped("no_caller_phone");

  let turns: string[];
  let aiTurns: string[] = [];
  let precedingCaller: string[] = [];
  try {
    const loaded = await loadTranscriptTurns(db, input.transcriptId);
    turns = loaded.caller;
    aiTurns = loaded.assistant;
    precedingCaller = loaded.precedingCaller;
  } catch (err) {
    console.error("inbound-call-completed: turns", errText(err));
    return skipped("turns_unreadable");
  }

  // Partner staff ("I'm with clever") are not a new lead and do not enroll.
  if (partnerStaffSelfId(turns.join("\n"))) {
    return skipped("partner_staff");
  }

  const facts: InboundCallFacts = {
    direction: transcript.direction,
    status: transcript.status,
    callKind: transcript.call_kind ?? null,
    durationSeconds: transcript.started_at
      ? callDurationSeconds(transcript.started_at, transcript.ended_at ?? null)
      : null,
    callerTurns: turns,
    callerE164: phone
  };

  let exclusions: InboundCallExclusions;
  let contact: ContactSnap | null;
  let brandConfigRaw: unknown = null;
  try {
    const loaded = await loadExclusions(db, input.businessId, phone);
    exclusions = loaded.exclusions;
    contact = loaded.contact;
    brandConfigRaw = loaded.brandConfigRaw;
  } catch (err) {
    console.error("inbound-call-completed: exclusions", errText(err));
    return skipped("exclusion_check_failed");
  }

  const decision = assessInboundCallFollowup(facts, exclusions);
  if (
    decision.action === "skip" &&
    decision.reason !== "not_eligible" &&
    decision.reason !== "unknown_duration"
  ) {
    return skipped(decision.reason);
  }

  // Contact first, then the prior-run check. A brand-new row fires
  // contact_created inside ensureCapturedContact, and that run has to exist
  // before we decide the call-end door is clear.
  try {
    await ensureCapturedContact(
      input.businessId,
      {
        e164: phone,
        channel: "voice",
        name: realName(contact?.displayName)
      },
      db
    );
  } catch (err) {
    console.error("inbound-call-completed: ensure contact", errText(err));
  }

  let fresh: ContactSnap | null = null;
  try {
    const again = await db
      .from("contacts")
      .select("id, tags, display_name, email")
      .eq("business_id", input.businessId)
      .eq("customer_e164", phone)
      .maybeSingle();
    if (again.error) throw new Error(again.error.message);
    const row = again.data as {
      id?: string;
      tags?: string[] | null;
      display_name?: string | null;
      email?: string | null;
    } | null;
    if (row?.id) {
      fresh = {
        id: row.id,
        tags: Array.isArray(row.tags) ? row.tags : [],
        displayName: typeof row.display_name === "string" ? row.display_name : null,
        email: typeof row.email === "string" ? row.email : null
      };
      await appendVoiceCaptureTag(db, input.businessId, phone, fresh.tags);
    }
  } catch (err) {
    console.error("inbound-call-completed: contact reread", errText(err));
    if (decision.action === "enroll") return skipped("contact_unreadable");
  }

  // A callback the AI agreed to is a dated to-do, whatever the follow-up
  // decision is: enroll, alert-owner, and the fall-through skips all
  // reach here with a contact. Best-effort; a failure here never blocks
  // the call-end flow. Early skips (staff, opted out) return before the
  // re-read and never reach this hook, which is correct: those callers
  // get no callback task.
  if (fresh) {
    // The recorder never throws by contract (it returns a result for
    // every failure), so no try/catch here: a callback agreement must
    // never break the call-end follow-up.
    await recordAgreedCallback(db, {
      businessId: input.businessId,
      contactId: fresh.id,
      contactE164: phone,
      contactName: realName(fresh.displayName),
      aiTexts: aiTurns,
      // Only the caller turn immediately before each AI turn gates a
      // bare "tomorrow ... works": the whole call over-gates it.
      leadTextsForTurn: (index) => {
        const prev = precedingCaller[index];
        return prev ? [prev] : [];
      },
      source: "call",
      sourceId: input.transcriptId,
      now: new Date(nowMs)
    });
  }

  if (decision.action === "alert_owner") {
    return alertOwnerOnce(
      db,
      input.businessId,
      input.transcriptId,
      phone,
      facts.durationSeconds as number
    );
  }
  if (decision.action !== "enroll") return skipped(decision.reason);
  if (!fresh) return skipped("no_contact");

  const name = realName(fresh.displayName);
  // Per-conversation brand separation: the follow-up flow's customer
  // text names the call's brand and links its booking page. The scope
  // read is best-effort (the helper never throws); inactive tenants
  // and unresolved calls keep the trigger scope byte-identical.
  // The exclusions read already carried brand_config, so an inactive
  // tenant pays no extra query here at all.
  const brandScope = parseBrandConfig(brandConfigRaw)
    ? await resolveCallBrandScope(
        {
          businessId: input.businessId,
          callControlId: transcript.call_control_id ?? null,
          callerE164: phone,
          direction: "inbound"
        },
        db
      )
    : null;
  const brandIdentity = brandScope?.identity ?? null;
  const brandLink =
    brandIdentity && brandScope
      ? await brandBookingUrl(input.businessId, brandScope, db)
      : null;
  const scope = inboundCallTriggerScope({
    e164: phone,
    name,
    email: fresh.email,
    tags: normalizeContactTags(
      fresh.tags.some((tag) => tag.toLowerCase() === VOICE_CAPTURE_TAG.toLowerCase())
        ? fresh.tags
        : [...fresh.tags, VOICE_CAPTURE_TAG]
    ),
    durationSeconds: facts.durationSeconds as number
  });
  if (brandIdentity) {
    scope.brand = brandIdentity.key;
    scope.brand_name = brandIdentity.displayName;
    scope.business_name = brandIdentity.displayName;
    if (brandLink) scope.booking_url = brandLink;
    scope.windowText = `${String(scope.windowText)}\nbrand: ${brandIdentity.displayName}\nbusiness_name: ${brandIdentity.displayName}${brandLink ? `\nbooking_url: ${brandLink}` : ""}`;
  }

  const flows = await loadFlows(db, input.businessId);
  if (!flows) return skipped("flows_unreadable");
  // Turned-off and deleted rows stay in the page so a Voice Capture flow
  // that no longer sends still counts as a prior text. Both columns are
  // selected: a missing `enabled` is not false, and a missing `deleted_at`
  // is not a timestamp, so leaving either off would enroll a flow the
  // owner had already stopped. Candidates themselves must be enabled and
  // not deleted.
  const candidates = flows.filter(
    (row) =>
      row.enabled !== false &&
      row.deleted_at == null &&
      inboundTriggers(row.definition).length > 0
  );
  if (candidates.length === 0) return skipped("no_flow");

  const captureIds = flows
    .filter((row) => flowWatchesVoiceCapture(row.definition))
    .map((row) => row.id);
  const blockedIds = new Set<string>();
  const groups = new Map<string, { windowMs: number | null; ids: string[] }>();
  for (const row of candidates) {
    const windowMs = reenrollWindowMs(
      inboundTriggers(row.definition)[0]?.reenrollAfterDays,
      row.definition?.options?.allowReentry
    );
    const key = windowMs === null ? "forever" : String(windowMs);
    const group = groups.get(key) ?? { windowMs, ids: [] };
    group.ids.push(row.id);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const same = await blockedFlowIds(
      db,
      input.businessId,
      phone,
      group.ids,
      group.windowMs,
      nowMs
    );
    if (!same) return skipped("prior_runs_unreadable");
    for (const id of same) blockedIds.add(id);
    const external = captureIds.filter((id) => !group.ids.includes(id));
    const internalHit = captureIds.some((id) => same.has(id));
    if (internalHit) {
      for (const id of group.ids) blockedIds.add(id);
    } else if (external.length > 0 && group.ids.some((id) => !blockedIds.has(id))) {
      const cap = await blockedFlowIds(
        db,
        input.businessId,
        phone,
        external,
        group.windowMs,
        nowMs
      );
      if (!cap) return skipped("prior_runs_unreadable");
      if (cap.size > 0) {
        for (const id of group.ids) blockedIds.add(id);
      }
    }
  }

  let enqueued = 0;
  let blocked = 0;
  let unmatched = 0;
  let dupes = 0;
  let refFailed = 0;
  for (const row of candidates) {
    const trigs = inboundTriggers(row.definition);
    if (blockedIds.has(row.id)) {
      blocked += 1;
      continue;
    }

    let matched = false;
    let failedRef = false;
    for (const trig of trigs) {
      try {
        const refValues = await resolveFromMatchesRefValues(
          db as ContactRefSupabase,
          input.businessId,
          trig.conditions
        );
        if (
          evaluateTriggerConditions(
            trig.conditions,
            String(scope.windowText),
            phone,
            refValues
          )
        ) {
          matched = true;
          break;
        }
      } catch (err) {
        console.error("inbound-call-completed: trigger ref", errText(err));
        failedRef = true;
      }
    }
    if (!matched) {
      if (failedRef) refFailed += 1;
      else unmatched += 1;
      continue;
    }

    const { error: runErr } = await db.from("ai_flow_runs").insert({
      flow_id: row.id,
      business_id: input.businessId,
      status: "queued",
      context: { trigger: scope },
      current_step: 0,
      dedupe_key: inboundCallDedupeKey(phone, input.transcriptId)
    });
    if (runErr && (runErr as { code?: string }).code === "23505") {
      dupes += 1;
      continue;
    }
    if (runErr) {
      console.error("inbound-call-completed: run insert", (runErr as { message?: string }).message);
      continue;
    }
    enqueued += 1;
  }

  if (enqueued > 0) return { action: "enrolled", reason: "enrolled", enqueued };
  if (dupes > 0) return skipped("already_enrolled");
  if (blocked > 0 && unmatched === 0 && refFailed === 0) return skipped("reenroll_window");
  if (refFailed > 0 && unmatched === 0) return skipped("ref_unresolved");
  return skipped("no_match");
}
