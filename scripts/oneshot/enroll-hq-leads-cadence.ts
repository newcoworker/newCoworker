/**
 * enroll-hq-leads-cadence.ts
 *
 * Park existing HQ leads on the live "Meta lead follow-up" flow at the
 * trunk `s_cadence` step (PR #2104), so that step does every later send.
 * Nothing in this script inserts a text or an email, and the run does not
 * replay the owner notify, the warm call, or the opening questionnaire.
 *
 * Each row is status queued, current_step is the flattened index of
 * s_cadence (14 on the live definition), vars.__resume_step_id is
 * s_cadence, and earliest_claim_at is the staggered Monday start. The
 * stored schedule's first touch is 180 minutes after the step first runs,
 * so touch 0 lands about 3 hours after that start. A 07:00 America/Phoenix
 * claim is before quiet hours resume at 08:00: the step records the anchor
 * on that wake and the text is still claim + 3 hours.
 *
 * warm_call_outcome_continue is left unset. The step's notEquals "no"
 * gate treats a missing var as "", which is not "no", so the step runs.
 * lead_first_name is the contact's first word, or "there" when the contact
 * has no name. A lead with no usable email is still enrolled: the cadence
 * sends the text copy of an email touch and still waits out the text gap.
 *
 * Guards, re-checked immediately before each insert: no contact, already
 * enrolled under this dedupe key, any live run for the phone, SMS opt-out,
 * do-not-contact, a Booked / Signed up / Won tag, or an inbound SMS or
 * email after the last outbound. Skips are printed. Re-apply is a no-op.
 *
 * Dry-run by default. CI does not run this. Do not pass --apply until the
 * dry-run list is the one you want.
 *
 *   npx tsx scripts/oneshot/enroll-hq-leads-cadence.ts
 *   npx tsx scripts/oneshot/enroll-hq-leads-cadence.ts --apply
 *
 * The seven phones are this one backfill. Names and emails are read from
 * contacts at run time. --business must be HQ when it is passed.
 */
import { pathToFileURL } from "node:url";

import { loadEnv } from "../../debug/_shared.ts";
import { HQ_BUSINESS_ID } from "../../src/lib/vps/shared-hardware.ts";
import { flattenSteps } from "../../supabase/functions/_shared/ai_flows/branching.ts";
import { evaluateStepCondition } from "../../supabase/functions/_shared/ai_flows/engine.ts";
import {
  cadenceProblems,
  decideFollowUp,
  emptyCadenceState,
  parseLeadFollowUpCadence,
  usableEmail,
  type CadenceFacts,
  type CadenceRuntimeState,
  type LeadFollowUpCadence
} from "../../supabase/functions/_shared/follow_up_cadence.ts";
import { recordOneshotApplied } from "./_ledger.ts";

export { HQ_BUSINESS_ID };

export const META_LEAD_FLOW_ID = "9686a395-fc10-48da-a201-436983ee0650";
export const CADENCE_STEP_ID = "s_cadence";
export const EXPECTED_CADENCE_INDEX = 14;
export const TOUCH_ZERO_DELAY_MINUTES = 180;
export const DEDUPE_PREFIX = "cadence-backfill:";
export const PHOENIX = "America/Phoenix";
export const STOP_TAGS = ["Booked", "Signed up", "Won"] as const;

/** Non-terminal ai_flow_runs statuses. A parked cadence is `queued`. */
export const LIVE_RUN_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "awaiting_agent",
  "awaiting_reply",
  "awaiting_call"
] as const;

/**
 * Monday 2026-10-26, America/Phoenix, one lead every 20 minutes from 07:00.
 * Arizona does not observe daylight saving, so these instants are UTC-7.
 */
export const ROSTER: readonly { e164: string }[] = [
  { e164: "+19125609269" },
  { e164: "+19546924478" },
  { e164: "+16179536184" },
  { e164: "+19187585902" },
  { e164: "+18052082488" },
  { e164: "+19282438044" },
  { e164: "+13203097096" }
];

const FIRST_SLOT_MINUTES = 7 * 60;
const SLOT_GAP_MINUTES = 20;

export function claimInstantMs(slotIndex: number): number {
  const minutes = FIRST_SLOT_MINUTES + slotIndex * SLOT_GAP_MINUTES;
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return Date.UTC(2026, 9, 26, hour + 7, minute, 0, 0);
}

export function dedupeKey(e164: string): string {
  return `${DEDUPE_PREFIX}${e164}`;
}

export function formatPhoenix(ms: number): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: PHOENIX,
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short"
  }).format(new Date(ms));
}

/** First word of a real name. Blank and the extract sentinel "none" become "there". */
export function leadFirstName(displayName: string | null | undefined): string {
  const full = usableLeadName(displayName);
  if (!full) return "there";
  const first = full.split(/\s+/)[0]?.replace(/[{}]/g, "") ?? "";
  if (!first || first.toLowerCase() === "none") return "there";
  return first;
}

export function usableLeadName(displayName: string | null | undefined): string {
  const trimmed = (displayName ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "none") return "";
  return trimmed;
}

export function enrollmentEmail(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  return usableEmail(trimmed) ? trimmed : "";
}

export function enrollmentVars(lead: {
  e164: string;
  displayName: string | null;
  email: string | null;
}): Record<string, string> {
  const leadName = usableLeadName(lead.displayName);
  return {
    lead_first_name: leadFirstName(lead.displayName),
    lead_name: leadName,
    lead_phone: lead.e164,
    lead_email: enrollmentEmail(lead.email),
    __resume_step_id: CADENCE_STEP_ID
  };
}

export function blockingTag(tags: readonly string[] | null | undefined): string | null {
  for (const tag of tags ?? []) {
    const hit = STOP_TAGS.find((stop) => stop.toLowerCase() === tag.trim().toLowerCase());
    if (hit) return hit;
  }
  return null;
}

export function repliedSinceLastOutbound(inboundMs: number | null, outboundMs: number | null): boolean {
  if (inboundMs === null) return false;
  if (outboundMs === null) return true;
  return inboundMs > outboundMs;
}

export function latestMs(values: Array<string | null | undefined>): number | null {
  let best: number | null = null;
  for (const value of values) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) continue;
    if (best === null || ms > best) best = ms;
  }
  return best;
}

export function headerHasEmail(header: string | null | undefined, want: string): boolean {
  if (!header) return false;
  const wantKey = want.trim().toLowerCase();
  if (!wantKey) return false;
  if (header.trim().toLowerCase() === wantKey) return true;
  const found: string[] = header.toLowerCase().match(/[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/g) ?? [];
  return found.includes(wantKey);
}

export type LiveRunHit = {
  id: string;
  status: string;
  flowId: string;
  flowName: string | null;
};

export function guardReason(facts: {
  contactFound: boolean;
  alreadyEnrolled: { id: string; status: string } | null;
  liveRun: LiveRunHit | null;
  optedOut: boolean;
  doNotContact: boolean;
  tags: readonly string[] | null;
  lastInboundMs: number | null;
  lastOutboundMs: number | null;
}): string | null {
  if (!facts.contactFound) return "no contact row";
  if (facts.alreadyEnrolled) {
    return `already enrolled as run ${facts.alreadyEnrolled.id} (${facts.alreadyEnrolled.status})`;
  }
  if (facts.liveRun) {
    const where = facts.liveRun.flowName ?? facts.liveRun.flowId;
    return `live run ${facts.liveRun.id} is ${facts.liveRun.status} on ${where}`;
  }
  if (facts.optedOut) return "opted out";
  if (facts.doNotContact) return "do not contact";
  const tag = blockingTag(facts.tags);
  if (tag) return `tagged ${tag}`;
  if (repliedSinceLastOutbound(facts.lastInboundMs, facts.lastOutboundMs)) {
    return "inbound reply after the last outbound";
  }
  return null;
}

type WhenGate = { var?: string; notEquals?: string };

export function cadenceGatePassesWhenUnset(when: WhenGate | null | undefined): boolean {
  if (!when || when.var !== "warm_call_outcome_continue" || when.notEquals !== "no") return false;
  return evaluateStepCondition({ var: when.var, notEquals: when.notEquals }, { vars: {} });
}

export function locateCadenceStep(steps: unknown): { ok: true; index: number } | { ok: false; reason: string } {
  const flat = flattenSteps(steps as Parameters<typeof flattenSteps>[0]);
  const matches = flat.flatMap((entry, index) => (entry.step.id === CADENCE_STEP_ID ? [{ entry, index }] : []));
  if (matches.length !== 1) {
    return { ok: false, reason: `expected one ${CADENCE_STEP_ID} step, found ${matches.length}` };
  }
  const { entry, index } = matches[0];
  if (entry.step.type !== "follow_up_cadence") {
    return { ok: false, reason: `${CADENCE_STEP_ID} is ${entry.step.type}, not follow_up_cadence` };
  }
  if (entry.branchPath.length !== 0) {
    return {
      ok: false,
      reason: `${CADENCE_STEP_ID} is inside a branch, so a run parked there would skip it`
    };
  }
  if (index !== EXPECTED_CADENCE_INDEX) {
    return {
      ok: false,
      reason: `${CADENCE_STEP_ID} is at flattened index ${index}, expected ${EXPECTED_CADENCE_INDEX}`
    };
  }
  const when = (entry.step as { when?: WhenGate }).when;
  if (!cadenceGatePassesWhenUnset(when)) {
    return {
      ok: false,
      reason: "warm_call_outcome_continue notEquals no does not pass when the var is unset"
    };
  }
  return { ok: true, index };
}

export function scheduleReadyForBackfill(
  raw: unknown
): { ok: true; cadence: LeadFollowUpCadence } | { ok: false; reason: string } {
  const cadence = parseLeadFollowUpCadence(raw);
  if (!cadence) {
    const problems = cadenceProblems(raw);
    return { ok: false, reason: problems.join("; ") || "stored schedule is not usable" };
  }
  if (cadence.preset !== "decay_until_stop") {
    return { ok: false, reason: `stored preset is ${cadence.preset}, expected decay_until_stop` };
  }
  if (cadence.smsAtAnchor !== true) {
    return { ok: false, reason: "smsAtAnchor is off, so the step would not treat the opening text as already sent" };
  }
  const first = cadence.touches[0];
  if (!first || first.delayMinutes !== TOUCH_ZERO_DELAY_MINUTES || first.channel !== "sms") {
    return { ok: false, reason: "touch 0 is not a text at 180 minutes" };
  }
  const quiet = cadence.quietHours;
  if (quiet.timezone !== PHOENIX || quiet.resumeAt !== "08:00" || quiet.noSendAfter !== "20:00") {
    return {
      ok: false,
      reason: `quiet hours are ${quiet.resumeAt}-${quiet.noSendAfter} ${quiet.timezone}`
    };
  }
  return { ok: true, cadence };
}

function factsAt(nowMs: number, leadName: string, hasEmail: boolean): CadenceFacts {
  return {
    nowMs,
    hasPhone: true,
    hasEmail,
    connected: false,
    humanReplied: false,
    optedOut: false,
    leadName
  };
}

export function walkToFirstSend(
  cadence: LeadFollowUpCadence,
  startMs: number,
  leadName: string,
  hasEmail: boolean
): { ok: true; atMs: number; body: string } | { ok: false; reason: string } {
  let state: CadenceRuntimeState = emptyCadenceState();
  let now = startMs;
  for (let i = 0; i < 6; i += 1) {
    const decision = decideFollowUp({ cadence, state, facts: factsAt(now, leadName, hasEmail) });
    if (decision.action === "send_sms") {
      if (i === 0) return { ok: false, reason: "the cadence would text at the claim instant" };
      return { ok: true, atMs: now, body: decision.body };
    }
    if (decision.action === "send_email") return { ok: false, reason: "the first touch sent email" };
    if (decision.action === "done") {
      return { ok: false, reason: `cadence finished before touch 0 (${decision.reason})` };
    }
    if (decision.resumeAtMs <= now) return { ok: false, reason: "deferral did not move forward" };
    state = decision.state;
    now = decision.resumeAtMs;
  }
  return { ok: false, reason: "touch 0 was not reached" };
}

export function greetingProblems(body: string, name: string): string | null {
  if (body.includes("Hi there there")) return "greeting doubled the fallback name";
  if (!body.startsWith(`Hi ${name},`)) return `greeting is not "Hi ${name},"`;
  if (body.includes("{{")) return "greeting left a template token";
  if (/\bnone\b/i.test(body)) return "greeting contains none";
  if (body.includes("\u2014") || body.includes("\u2013")) return "greeting contains a dash the house style forbids";
  if (!body.includes("Reply STOP to opt out.")) return "text is missing the STOP line";
  if (!body.includes("Brian")) return "text does not name Brian";
  return null;
}

export function phoneOnlyEmailTouchSubstitutes(
  cadence: LeadFollowUpCadence
): { ok: true } | { ok: false; reason: string } {
  const emailAt = cadence.touches.findIndex((touch) => touch.channel === "email");
  if (emailAt < 0) return { ok: false, reason: "schedule has no email touch" };
  // 10:00 America/Phoenix, inside 08:00-20:00, so the gap check is what decides.
  const anchor = Date.parse("2026-10-01T17:00:00.000Z");
  const due = anchor + cadence.touches[emailAt].delayMinutes * 60_000;
  const base: CadenceRuntimeState = {
    index: emailAt,
    anchorMs: anchor,
    openingEmailSent: false,
    smsCount: 1,
    lastEmailMs: null,
    lastSmsMs: due - 60 * 60_000
  };
  const held = decideFollowUp({
    cadence,
    state: base,
    facts: factsAt(due, "there", false)
  });
  if (held.action !== "defer" || held.reason !== "gap") {
    return { ok: false, reason: `a text inside the gap was ${held.action}` };
  }
  const sent = decideFollowUp({
    cadence,
    state: { ...base, lastSmsMs: due - 21 * 60 * 60_000 },
    facts: factsAt(due, "there", false)
  });
  if (sent.action !== "send_sms") {
    return { ok: false, reason: `an email touch with no address was ${sent.action}` };
  }
  if (!sent.body.includes("Reply STOP to opt out.") || /say stop/i.test(sent.body)) {
    return { ok: false, reason: "the substituted text did not use the text copy" };
  }
  const greeted = greetingProblems(sent.body, "there");
  if (greeted) return { ok: false, reason: greeted };
  return { ok: true };
}

export function proveBackfillCadence(
  cadence: LeadFollowUpCadence,
  startMs: number
): { ok: true; touch0Ms: number } | { ok: false; reason: string } {
  const unnamed = walkToFirstSend(cadence, startMs, "there", false);
  if (!unnamed.ok) return unnamed;
  const greeting = greetingProblems(unnamed.body, "there");
  if (greeting) return { ok: false, reason: greeting };
  if (unnamed.atMs !== startMs + TOUCH_ZERO_DELAY_MINUTES * 60_000) {
    return { ok: false, reason: "touch 0 is not 3 hours after the claim" };
  }
  const named = walkToFirstSend(cadence, startMs, "Wanda", true);
  if (!named.ok) return named;
  const namedGreeting = greetingProblems(named.body, "Wanda");
  if (namedGreeting) return { ok: false, reason: namedGreeting };
  const substituted = phoneOnlyEmailTouchSubstitutes(cadence);
  if (!substituted.ok) return substituted;
  return { ok: true, touch0Ms: unnamed.atMs };
}

type ContactRow = {
  customer_e164: string;
  display_name: string | null;
  email: string | null;
  tags: string[] | null;
  do_not_contact: boolean | null;
};

type RunRef = { id: string; status: string; flow_id: string };

type Db = {
  from: (table: string) => {
    select: (columns: string) => Query;
  };
  rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;
};

type Query = PromiseLike<{ data: unknown; error: { message: string } | null }> & {
  eq: (column: string, value: unknown) => Query;
  in: (column: string, values: readonly string[]) => Query;
  is: (column: string, value: null) => Query;
  not: (column: string, op: string, value: null) => Query;
  ilike: (column: string, pattern: string) => Query;
  contains: (column: string, value: string[]) => Query;
  filter: (column: string, op: string, value: string) => Query;
  order: (column: string, options: { ascending: boolean }) => Query;
  limit: (n: number) => Query;
  maybeSingle: () => Promise<{ data: unknown; error: { message: string } | null }>;
};

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index !== -1 ? process.argv[index + 1] : undefined;
}

function fail(message: string): never {
  console.error(`[oneshot] ${message}`);
  process.exit(1);
}

async function rowsOf(query: Query, label: string): Promise<Record<string, unknown>[]> {
  const { data, error } = await query;
  if (error) fail(`${label}: ${error.message}`);
  return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
}

async function main(): Promise<void> {
  loadEnv();
  const apply = process.argv.includes("--apply");
  const businessId = argValue("--business") ?? HQ_BUSINESS_ID;
  if (businessId !== HQ_BUSINESS_ID) {
    fail("this script only enrolls the HQ business. Omit --business, or pass the HQ id.");
  }
  const phones = new Set(ROSTER.map((lead) => lead.e164));
  if (phones.size !== ROSTER.length) fail("roster phones are not unique");

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url || !key) fail("missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");

  const { createClient } = await import("@supabase/supabase-js");
  const db = createClient(url, key, { auth: { persistSession: false } }) as unknown as Db;

  const { data: business, error: businessError } = await db
    .from("businesses")
    .select("data_residency_mode")
    .eq("id", businessId)
    .maybeSingle();
  if (businessError) fail(`business read: ${businessError.message}`);
  const mode = (business as { data_residency_mode?: string | null } | null)?.data_residency_mode ?? "supabase";
  if (mode === "vps") {
    fail("HQ residency is vps, so a central SMS and email read would miss rows. Refusing.");
  }

  const { data: flow, error: flowError } = await db
    .from("ai_flows")
    .select("id, name, enabled, business_id, definition")
    .eq("id", META_LEAD_FLOW_ID)
    .maybeSingle();
  if (flowError) fail(`flow read: ${flowError.message}`);
  const flowRow = flow as {
    id: string;
    name: string;
    enabled: boolean;
    business_id: string;
    definition: { steps?: unknown };
  } | null;
  if (!flowRow || flowRow.business_id !== businessId) {
    fail("the Meta lead flow row is missing or is not HQ's");
  }
  if (flowRow.name !== "Meta lead follow-up") fail(`flow name is "${flowRow.name}", expected Meta lead follow-up`);
  if (!flowRow.enabled) fail("Meta lead follow-up is disabled. Refusing to enqueue.");
  const located = locateCadenceStep(flowRow.definition?.steps ?? []);
  if (!located.ok) fail(located.reason);

  const { data: config, error: configError } = await db
    .from("business_configs")
    .select("lead_follow_up_cadence")
    .eq("business_id", businessId)
    .maybeSingle();
  if (configError) fail(`schedule read: ${configError.message}`);
  const ready = scheduleReadyForBackfill(
    (config as { lead_follow_up_cadence?: unknown } | null)?.lead_follow_up_cadence
  );
  if (!ready.ok) fail(ready.reason);
  const proved = proveBackfillCadence(ready.cadence, claimInstantMs(0));
  if (!proved.ok) fail(proved.reason);

  console.log(
    `[oneshot] ${flowRow.name} ${flowRow.id}: ${CADENCE_STEP_ID} flattened index ${located.index} ` +
      `(expected ${EXPECTED_CADENCE_INDEX}), on the trunk. ` +
      `warm_call_outcome_continue notEquals "no" passes when unset.`
  );
  console.log(
    `[oneshot] stored schedule ${ready.cadence.preset}, ${ready.cadence.touches.length} touches, ` +
      `touch 0 is a text at ${TOUCH_ZERO_DELAY_MINUTES} minutes, ` +
      `quiet hours ${ready.cadence.quietHours.resumeAt}-${ready.cadence.quietHours.noSendAfter} ${PHOENIX}. ` +
      `A nameless phone-only lead greets "Hi there," at claim + 3 hours, and an email touch becomes a text after the gap.`
  );

  const plans: Array<{
    e164: string;
    label: string;
    vars: Record<string, string>;
    claimMs: number;
  }> = [];
  const skips: Array<{ label: string; reason: string }> = [];

  for (let slot = 0; slot < ROSTER.length; slot += 1) {
    const e164 = ROSTER[slot].e164;
    const facts = await loadLeadFacts(db, businessId, e164);
    const reason = guardReason(facts.guard);
    const label = facts.guard.contactFound
      ? leadLabel(usableLeadName(facts.displayName), e164)
      : e164;
    if (reason) {
      skips.push({ label, reason });
      continue;
    }
    plans.push({
      e164,
      label,
      vars: enrollmentVars({ e164, displayName: facts.displayName, email: facts.email }),
      claimMs: claimInstantMs(slot)
    });
  }

  for (const skip of skips) console.log(`[oneshot] skip   ${skip.label}: ${skip.reason}`);
  for (const plan of plans) {
    const emailNote = plan.vars.lead_email
      ? "email on file"
      : "no email, cadence substitutes text and still waits out the gap";
    console.log(
      `[oneshot] enroll ${plan.label}: claim ${formatPhoenix(plan.claimMs)}, ` +
        `touch 0 ~${formatPhoenix(plan.claimMs + TOUCH_ZERO_DELAY_MINUTES * 60_000)}, ` +
        `${emailNote}, first name "${plan.vars.lead_first_name}", ` +
        `dedupe ${dedupeKey(plan.e164)}, current_step ${located.index}`
    );
  }

  if (!apply) {
    console.log(
      `[oneshot] dry run complete (${plans.length} run(s) would be created, ${skips.length} skipped). ` +
        `Re-run with --apply to write. This script does not insert texts or emails.`
    );
    return;
  }
  if (plans.length === 0) {
    console.log("[oneshot] nothing to enroll.");
    return;
  }

  const created: Array<{ e164: string; runId: string; claimMs: number }> = [];
  for (const plan of plans) {
    const again = await loadLeadFacts(db, businessId, plan.e164);
    const reason = guardReason(again.guard);
    if (reason) {
      console.log(`[oneshot] skip   ${plan.label}: ${reason} (re-checked at apply)`);
      skips.push({ label: plan.label, reason });
      continue;
    }
    const vars = enrollmentVars({
      e164: plan.e164,
      displayName: again.displayName,
      email: again.email
    });
    if ("warm_call_outcome_continue" in vars) fail("refusing to write warm_call_outcome_continue");
    const { data: inserted, error: insertError } = await (
      db.from("ai_flow_runs") as unknown as {
        insert: (row: Record<string, unknown>) => {
          select: (columns: string) => {
            single: () => Promise<{ data: unknown; error: { message: string; code?: string } | null }>;
          };
        };
      }
    )
      .insert({
        flow_id: flowRow.id,
        business_id: businessId,
        status: "queued",
        context: {
          trigger: { channel: "webhook", source: "cadence-backfill", from: plan.e164 },
          vars
        },
        current_step: located.index,
        dedupe_key: dedupeKey(plan.e164),
        earliest_claim_at: new Date(plan.claimMs).toISOString()
      })
      .select("id, status, current_step, dedupe_key, earliest_claim_at")
      .single();
    if (insertError) {
      if (insertError.code === "23505") {
        console.log(`[oneshot] skip   ${plan.label}: already enrolled (unique dedupe key)`);
        continue;
      }
      fail(`insert failed for ${plan.label}: ${insertError.message}`);
    }
    const row = inserted as {
      id: string;
      status: string;
      current_step: number;
      dedupe_key: string;
      earliest_claim_at: string;
    } | null;
    if (!row) fail(`insert for ${plan.label} returned no row`);
    if (row.status !== "queued" || row.current_step !== located.index || row.dedupe_key !== dedupeKey(plan.e164)) {
      fail(`readback for run ${row.id} did not match the queued cadence row`);
    }
    if (Date.parse(row.earliest_claim_at) !== plan.claimMs) {
      fail(`readback for run ${row.id} claim time is ${row.earliest_claim_at}`);
    }
    console.log(`[oneshot] wrote  ${plan.label} -> run ${row.id}`);
    created.push({ e164: plan.e164, runId: row.id, claimMs: plan.claimMs });
  }

  if (created.length === 0) {
    console.log("[oneshot] nothing new to record.");
    return;
  }
  await recordOneshotApplied(db as never, {
    scriptPath: process.argv[1] ?? "enroll-hq-leads-cadence.ts",
    businessId,
    details: {
      flowId: flowRow.id,
      stepId: CADENCE_STEP_ID,
      stepIndex: located.index,
      enrolled: created.length,
      skipped: skips.length
    }
  });
  console.log(`[oneshot] applied ${created.length} run(s).`);
}

function leadLabel(name: string, e164: string): string {
  return name ? `${name} ${e164}` : e164;
}

async function loadLeadFacts(
  db: Db,
  businessId: string,
  e164: string
): Promise<{
  displayName: string | null;
  email: string | null;
  guard: Parameters<typeof guardReason>[0];
}> {
  const contact = await findContact(db, businessId, e164);
  if (!contact) {
    return {
      displayName: null,
      email: null,
      guard: {
        contactFound: false,
        alreadyEnrolled: null,
        liveRun: null,
        optedOut: false,
        doNotContact: false,
        tags: null,
        lastInboundMs: null,
        lastOutboundMs: null
      }
    };
  }

  const enrolled = await findEnrolled(db, e164);
  const live = await findLiveRun(db, businessId, e164, enrolled?.id ?? null);
  const optedOut = await isOptedOut(db, businessId, e164);
  const inboundMs = await latestInboundMs(db, businessId, e164, enrollmentEmail(contact.email));
  const outboundMs = await latestOutboundMs(db, businessId, e164, enrollmentEmail(contact.email));

  return {
    displayName: contact.display_name,
    email: contact.email,
    guard: {
      contactFound: true,
      alreadyEnrolled: enrolled,
      liveRun: live,
      optedOut,
      doNotContact: contact.do_not_contact === true,
      tags: contact.tags,
      lastInboundMs: inboundMs,
      lastOutboundMs: outboundMs
    }
  };
}

async function findContact(db: Db, businessId: string, e164: string): Promise<ContactRow | null> {
  const { data: primary, error: primaryError } = await db
    .from("contacts")
    .select("customer_e164, display_name, email, tags, do_not_contact")
    .eq("business_id", businessId)
    .eq("customer_e164", e164)
    .maybeSingle();
  if (primaryError) fail(`contact read: ${primaryError.message}`);
  if (primary) return primary as ContactRow;

  const aliasRows = await rowsOf(
    db
      .from("contacts")
      .select("customer_e164, display_name, email, tags, do_not_contact")
      .eq("business_id", businessId)
      .contains("alias_e164s", [e164])
      .limit(5),
    "contact alias read"
  );
  if (aliasRows.length === 0) return null;
  const flagged = aliasRows.find((row) => row.do_not_contact === true);
  return (flagged ?? aliasRows[0]) as unknown as ContactRow;
}

async function findEnrolled(db: Db, e164: string): Promise<{ id: string; status: string } | null> {
  const { data, error } = await db
    .from("ai_flow_runs")
    .select("id, status")
    .eq("flow_id", META_LEAD_FLOW_ID)
    .eq("dedupe_key", dedupeKey(e164))
    .maybeSingle();
  if (error) fail(`dedupe read: ${error.message}`);
  if (!data) return null;
  const row = data as { id: string; status: string };
  return { id: row.id, status: row.status };
}

async function findLiveRun(
  db: Db,
  businessId: string,
  e164: string,
  ignoreId: string | null
): Promise<LiveRunHit | null> {
  const byPhone = await rowsOf(
    db
      .from("ai_flow_runs")
      .select("id, status, flow_id")
      .eq("business_id", businessId)
      .in("status", LIVE_RUN_STATUSES)
      .filter("context->vars->>lead_phone", "eq", e164)
      .limit(5),
    "live run read"
  );
  const byFrom = await rowsOf(
    db
      .from("ai_flow_runs")
      .select("id, status, flow_id")
      .eq("business_id", businessId)
      .in("status", LIVE_RUN_STATUSES)
      .filter("context->trigger->>from", "eq", e164)
      .limit(5),
    "live trigger read"
  );
  const seen = new Set<string>();
  const hits: RunRef[] = [];
  for (const row of [...byPhone, ...byFrom]) {
    const hit = row as unknown as RunRef;
    if (!hit.id || seen.has(hit.id) || hit.id === ignoreId) continue;
    seen.add(hit.id);
    hits.push(hit);
  }
  const first = hits[0];
  if (!first) return null;
  const names = await rowsOf(
    db.from("ai_flows").select("id, name").eq("id", first.flow_id).limit(1),
    "live flow name"
  );
  const flowName = typeof names[0]?.name === "string" ? names[0].name : null;
  return { id: first.id, status: first.status, flowId: first.flow_id, flowName };
}

async function isOptedOut(db: Db, businessId: string, e164: string): Promise<boolean> {
  const { data, error } = await db.rpc("sms_is_opted_out", {
    p_business_id: businessId,
    p_sender_e164: e164
  });
  if (error) fail(`opt-out read: ${error.message}`);
  return data === true;
}

async function latestInboundMs(db: Db, businessId: string, e164: string, email: string): Promise<number | null> {
  const sms = await rowsOf(
    db
      .from("sms_inbound_jobs")
      .select("created_at")
      .eq("business_id", businessId)
      .eq("customer_e164", e164)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(1),
    "inbound sms read"
  );
  const emailMs = email ? await latestEmailMs(db, businessId, email, "inbound", ["from_email"]) : null;
  return latestMs([sms[0]?.created_at as string | undefined, emailMs]);
}

async function latestOutboundMs(db: Db, businessId: string, e164: string, email: string): Promise<number | null> {
  const sms = await rowsOf(
    db
      .from("sms_outbound_log")
      .select("created_at")
      .eq("business_id", businessId)
      .eq("to_e164", e164)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(1),
    "outbound sms read"
  );
  const replies = await rowsOf(
    db
      .from("sms_inbound_jobs")
      .select("updated_at, assistant_reply_text")
      .eq("business_id", businessId)
      .eq("customer_e164", e164)
      .is("deleted_at", null)
      .not("assistant_reply_text", "is", null)
      .order("updated_at", { ascending: false })
      .limit(5),
    "assistant reply read"
  );
  const replyAt = replies.find((row) => typeof row.assistant_reply_text === "string" && row.assistant_reply_text.trim())
    ?.updated_at as string | undefined;
  const emailMs = email
    ? await latestEmailMs(db, businessId, email, "outbound", ["to_email", "cc_email", "bcc_email"])
    : null;
  return latestMs([sms[0]?.created_at as string | undefined, replyAt, emailMs]);
}

async function latestEmailMs(
  db: Db,
  businessId: string,
  email: string,
  direction: "inbound" | "outbound",
  columns: Array<"from_email" | "to_email" | "cc_email" | "bcc_email">
): Promise<string | null> {
  let best: string | null = null;
  for (const column of columns) {
    const found = await rowsOf(
      db
        .from("email_log")
        .select(`created_at, ${column}`)
        .eq("business_id", businessId)
        .eq("direction", direction)
        .is("deleted_at", null)
        .ilike(column, `%${email}%`)
        .order("created_at", { ascending: false })
        .limit(20),
      `email ${direction} read`
    );
    for (const row of found) {
      const header = row[column];
      if (typeof header !== "string" || !headerHasEmail(header, email)) continue;
      const created = row.created_at;
      if (typeof created !== "string") continue;
      if (!best || Date.parse(created) > Date.parse(best)) best = created;
      break;
    }
  }
  return best;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
