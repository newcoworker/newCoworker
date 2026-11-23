#!/usr/bin/env tsx
/**
 * One-shot: re-run the steps a flow skipped with `already_booked`, for named
 * contacts (or run ids) only.
 *
 * WHY THIS EXISTS. The booking precheck skips lead-facing sends to anyone
 * with an upcoming appointment. That is right for booking outreach, and
 * wrong for a send whose audience is already booked on purpose: BA Fitness
 * Black Friday sends to current clients were skipped because those clients
 * have coaching calls booked. The flow option `options.skipIfBooked: false`
 * stops future skips; this script recovers the sends that already skipped.
 *
 * HOW IT WORKS. For each named contact (or run id), it finds the flow's runs
 * whose steps were recorded skipped with `already_booked` and inserts ONE
 * new queued ai_flow_runs row per original run AND step. The new run clones
 * the original run's trigger and vars only, stamps the recovery marker vars
 * (__skip_if_booked_recovery = "1", __skip_if_booked_recovery_steps = "2",
 * __skip_if_booked_recovery_step_ids = '{"2":"s_first"}'), and starts at
 * step 0. One step per recovery run: replaying several skipped sends in a
 * single run would put them back to back with none of the waits, branches,
 * or pacing the original flow had between them. The worker sends ONLY the
 * listed step and records every other step skipped as
 * recovery_not_included, so a notify_owner or post-goal step the original
 * run already fired is never replayed. The recovery run executes through
 * the NORMAL worker path, so the flow's send window, quiet hours, opt-out /
 * DNC / unsubscribe checks, and sender number are all enforced at send time
 * exactly as for any run. The dry-run pre-screens SMS opt-out (sms_is_opted_out
 * RPC), DNC (contacts.do_not_contact), phone-unreachable (SMS steps,
 * contacts.phone_unreachable_at), and marketing-unsubscribe (email steps,
 * contacts.marketing_unsubscribed_at) and prints who would be held, so the
 * admin sees it before anything is created. It also prints the actual
 * resolved sender identity (the tenant Telnyx number or the platform env
 * fallback, and the tenant mailbox from-address for email steps), resolved
 * with the same shared logic the worker uses, so the admin sees the number
 * and address the sends will actually come from. An email step with
 * fromConnectionId sends as the owner instead: the dry run prints which
 * provider connection it goes out as and verifies that connection exists
 * for the business.
 *
 * ONE STEP PER RUN PER APPLY. By default an apply replays at most ONE step
 * of each original run: the worker claims each recovery run within a minute
 * of its insert, so replaying several of one run's skipped sends in one
 * apply would text the contact back to back. The refused steps are
 * reported, and the admin replays the next one as a separate apply (the
 * per-step dedupe key makes that safe), or passes --allow-multi-step to
 * take the old behavior of planning every skipped step at once.
 *
 * PACING. --not-before <ISO> stamps earliest_claim_at on every created
 * recovery run, so the worker cannot claim any of them before that time
 * (claim_ai_flow_runs skips a queued run until its earliest_claim_at, and
 * clears it on claim; the same mechanism drip pacing and quiet hours use).
 * --spread-minutes N staggers the claim times evenly across the batch, so
 * N recovery runs do not all become claimable at once. Neither flag means
 * claimable immediately, as before. The script never sleeps: the database
 * enforces the pacing.
 *
 * INBOUND-REPLY GUARD. Before replaying any step after the first one this
 * apply replays for an original run, the script checks whether the contact
 * replied (sms_inbound_jobs, their number or a merged alias, after the
 * original run started). A contact who already replied is not replayed
 * further: the first step still goes out (it is the send they missed), but
 * later steps are held and reported, because a reply changes the picture
 * and follow-ups that presume silence would be wrong. A failed reply
 * lookup holds the step fail-closed, never a clean pass. Email replies
 * have no queryable store, so the guard covers text replies only; the
 * worker still enforces opt-out and DNC at send time.
 *
 * RE-ENTRY. The insert goes straight into ai_flow_runs, never through an
 * enqueue function, so the re-entry block (options.allowReentry === false)
 * is never consulted. That bypass covers ONLY the named contacts, because
 * no other run is created. The script never changes the flow's options.
 *
 * WHICH RUNS QUALIFY. Finished runs (done/failed) qualify, and so do
 * queued and awaiting_* runs, the state the real runs are actually in: a
 * parked original is recovered only for steps below its current_step, so a
 * step the original has not executed yet is never replayed ahead of it, and
 * the original run itself is left untouched, still parked where it was. A
 * running run and a canceled run are never recovered.
 *
 * IDEMPOTENCY. Per (original run, step index): the dedupe key is
 * skipifbooked-recovery:<runId>:<idx>, so step 2 can replay now and step 4
 * hours later as a separate apply without being refused, while a second
 * apply of the same step sends nothing. A duplicate-key error on insert is
 * treated as already_recovered, not a failure.
 *
 * STEP IDENTITY. The planner refuses a step whose current definition type
 * differs from the recorded step row, and records the step id per index on
 * the recovery run, so the worker refuses the replay if the flow was edited
 * after planning. A recovery run with a missing or bad step list sends
 * nothing (fail closed), never the whole flow.
 *
 * AUDIT. Every created recovery run gets a per-business system_logs event
 * (skip_if_booked_recovery_run_created), and every --apply writes an
 * applied_oneshots ledger row in a finally, so a partial failure still
 * leaves a record of what was created and what failed.
 *
 * SAFE BY REFUSAL: refuses when the flow id is missing or disabled, when
 * neither --contact nor --run-id is given, when a --step-index is not a
 * non-negative integer, when --not-before is not an ISO date or
 * --spread-minutes is not a non-negative number, and when a named run id
 * belongs to another flow. Only finished or parked runs are recovered, never
 * a running run, and never one the owner canceled. Dry-run is the default;
 * --apply writes. NEVER run against production; this is an admin-only
 * recovery path for a named flow and named contacts.
 *
 * Usage:
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --contact +15551234567 --contact jane@example.com
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --run-id <uuid> --dry-run
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --run-id <uuid> --step-index 2 --step-index 4 --apply
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --contact +15551234567 --apply
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --contact +15551234567 --allow-multi-step --apply
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --contact +15551234567 --not-before 2026-11-27T09:00:00-07:00 --spread-minutes 30 --apply
 *
 * Exit codes: 0 planned / applied / dry-run, 1 Supabase error or a partial
 * apply failure, 2 refused (bad env, missing flow, disabled flow, no
 * selector, bad --step-index, bad --not-before, bad --spread-minutes, or no
 * recoverable run).
 */
import { pathToFileURL } from "node:url";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { flattenSteps } from "../../supabase/functions/_shared/ai_flows/branching";
import type { FlowStep } from "../../supabase/functions/_shared/ai_flows/types";
import {
  describeOwnerMailboxConnection,
  describeSmsSender,
  describeTenantMailbox,
  resolveOwnerMailboxConnection,
  resolveSmsSender,
  resolveTenantMailboxAddress,
  type OwnerMailboxConnectionRow
} from "../../supabase/functions/_shared/ai_flows/sender_identity";
import {
  buildRecoveryRunInsert,
  describeRecoveryContact,
  describeRecoveryStep,
  planSkipIfBookedRecovery,
  RECOVERY_DEDUPE_KEY_PREFIX,
  recoveryDedupeKey,
  skipStepKey,
  type RecoveryPlan,
  type RecoverySkipped,
  type RecoverySourceRun,
  type RecoveryStepRow
} from "../../src/lib/ai-flows/skip-if-booked-recovery";
import { recordOneshotApplied } from "./_ledger";

/**
 * Run states that are never recovered: still executing, or owner-canceled.
 * Queued and awaiting_* runs ARE recovered when every recovered step sits
 * below their current_step (the planner enforces it).
 */
const NEVER_RECOVERABLE_STATUSES = ["running", "canceled"];

const SMS_STEP_TYPES = new Set(["send_sms", "send_whatsapp"]);
const EMAIL_STEP_TYPES = new Set(["send_email"]);

/**
 * The skipped-step read, extracted so tests can drive it with a stub
 * client: the planner only ever needs already_booked rows, but the raw
 * query used to pull every skipped row for up to --limit runs. Each
 * recovery run adds a recovery_not_included row per step and branch skips
 * add more, so PostgREST's row cap was easy to hit and real
 * already_booked steps dropped out of planning without any warning.
 * The read now filters server-side to result->>skipped = 'already_booked',
 * batches the run_id list so the .in() URL stays short, and pages the
 * rows with .range() so nothing is silently truncated. If the row cap is
 * hit, the caller prints a loud warning and plans only what was fetched.
 * The pages read in a deterministic total order (run_id, step_index, id):
 * without an ORDER BY, Postgres may return a different row order on each
 * page query, so pages can skip or repeat rows. (run_id, step_index) is
 * unique per the ai_flow_run_steps_run_step_idx unique index, so id is a
 * belt-and-braces tiebreak that keeps the order total if that ever changes.
 */
export const RECOVERY_STEP_ROWS_PAGE_SIZE = 1000;
/** Safety valve on the total already_booked rows fetched in one run. */
export const RECOVERY_STEP_ROWS_CAP = 10000;
/** Run ids per .in() query, so the URL stays short even at --limit 200. */
export const RECOVERY_STEP_RUN_BATCH_SIZE = 100;

export async function fetchAlreadyBookedStepRows(
  db: SupabaseClient,
  runIds: string[]
): Promise<{ rows: RecoveryStepRow[]; capped: boolean }> {
  const rows: RecoveryStepRow[] = [];
  for (let b = 0; b < runIds.length; b += RECOVERY_STEP_RUN_BATCH_SIZE) {
    const batch = runIds.slice(b, b + RECOVERY_STEP_RUN_BATCH_SIZE);
    let from = 0;
    for (;;) {
      const { data, error } = await db
        .from("ai_flow_run_steps")
        .select("run_id,step_index,step_type,status,result,created_at")
        .in("run_id", batch)
        .eq("status", "skipped")
        .eq("result->>skipped", "already_booked")
        .order("run_id")
        .order("step_index")
        .order("id")
        .range(from, from + RECOVERY_STEP_ROWS_PAGE_SIZE - 1);
      if (error) throw new Error(`Step read failed: ${error.message}`);
      const page = (data ?? []) as RecoveryStepRow[];
      rows.push(...page);
      if (rows.length >= RECOVERY_STEP_ROWS_CAP) return { rows, capped: true };
      if (page.length < RECOVERY_STEP_ROWS_PAGE_SIZE) break;
      from += RECOVERY_STEP_ROWS_PAGE_SIZE;
    }
  }
  return { rows, capped: false };
}

/** Run ids are uuids; the same pattern the admin surfaces use. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Split --run-id values into the uuids Postgres can look up and the ones it
 * cannot. A malformed value in the .in("id", ...) query makes Postgres
 * reject the whole lookup, aborting the script before any valid run is
 * processed. Bad values are reported by the planner as run_not_found (they
 * never reach the run fetch, so the planner finds nothing for them) while
 * the valid ones keep processing. The planner gets the original list, so
 * the reporting stays in one place.
 */
export function splitValidRunIds(runIds: string[]): { valid: string[]; invalid: string[] } {
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const id of runIds) {
    if (UUID_RE.test(id)) valid.push(id);
    else invalid.push(id);
  }
  return { valid, invalid };
}

/**
 * Parse the pacing flags. --not-before must be an ISO date the worker
 * cannot claim before; --spread-minutes must be a non-negative number of
 * minutes to stagger the batch across. Either flag may be given alone.
 * Refuses (exit 2) on a bad value, like a bad --step-index.
 */
export function parsePacingArgs(argv: string[]): {
  notBeforeMs?: number;
  spreadMinutes?: number;
} {
  const notBeforeRaw = argValue(argv, "not-before", "");
  const spreadRaw = argValue(argv, "spread-minutes", "");
  let notBeforeMs: number | undefined;
  if (notBeforeRaw) {
    notBeforeMs = Date.parse(notBeforeRaw);
    if (!Number.isFinite(notBeforeMs)) {
      throw new CliExit(2, `--not-before must be an ISO date, got "${notBeforeRaw}".`);
    }
  }
  let spreadMinutes: number | undefined;
  if (spreadRaw) {
    spreadMinutes = Number(spreadRaw);
    if (!Number.isFinite(spreadMinutes) || spreadMinutes < 0) {
      throw new CliExit(2, `--spread-minutes must be a non-negative number, got "${spreadRaw}".`);
    }
  }
  return { notBeforeMs, spreadMinutes };
}

/**
 * Claim times for one apply's recovery runs, in plan order. The claim RPC
 * skips a queued run until its earliest_claim_at, so these times pace the
 * sends without the script sleeping: the first run is claimable at the
 * base time (the --not-before time, or now when it is past or absent) and
 * the rest spread evenly across --spread-minutes. Null means no pacing:
 * the run is claimable immediately, as before. A past --not-before behaves
 * like now; a spread with a single plan has nothing to spread.
 */
export function recoveryClaimTimes(
  count: number,
  opts: { nowMs: number; notBeforeMs?: number; spreadMinutes?: number }
): (string | null)[] {
  if (count <= 0) return [];
  const hasPacing =
    opts.notBeforeMs !== undefined || (opts.spreadMinutes !== undefined && opts.spreadMinutes > 0);
  if (!hasPacing) return Array.from({ length: count }, () => null);
  const baseMs =
    opts.notBeforeMs !== undefined ? Math.max(opts.notBeforeMs, opts.nowMs) : opts.nowMs;
  const spreadMs = (opts.spreadMinutes ?? 0) * 60_000;
  const stepMs = count > 1 ? spreadMs / (count - 1) : 0;
  return Array.from({ length: count }, (_, i) => new Date(baseMs + i * stepMs).toISOString());
}

/**
 * The latest inbound text reply from one phone after a moment, or null
 * when there is none. The numbers checked are the plan phone plus any
 * merged aliases on the contact row (the same fan-out the booking goal
 * uses): a reply from an alias number is the same person's reply. Only
 * sms_inbound_jobs is read: it is the central inbound store, and email
 * replies have no queryable table. Owner-soft-deleted rows never count.
 * Throws on a read failure so the caller can hold the step fail-closed.
 */
export async function fetchInboundReplyAt(
  db: SupabaseClient,
  businessId: string,
  phone: string,
  sinceIso: string
): Promise<string | null> {
  const numbers = new Set<string>([phone]);
  const { data: contactData, error: contactsErr } = await db
    .from("contacts")
    .select("customer_e164,alias_e164s")
    .eq("business_id", businessId)
    .or(`customer_e164.eq.${phone},alias_e164s.cs.{${phone}}`)
    .limit(3);
  if (contactsErr) throw new Error(`Contact number read failed: ${contactsErr.message}`);
  for (const row of (contactData ?? []) as Array<{
    customer_e164?: string | null;
    alias_e164s?: string[] | null;
  }>) {
    if (row.customer_e164) numbers.add(row.customer_e164);
    for (const alias of row.alias_e164s ?? []) numbers.add(alias);
  }
  const { data, error } = await db
    .from("sms_inbound_jobs")
    .select("created_at")
    .eq("business_id", businessId)
    .in("customer_e164", [...numbers])
    .gt("created_at", sinceIso)
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw new Error(`Inbound reply read failed: ${error.message}`);
  const row = (data ?? [])[0] as { created_at?: string | null } | undefined;
  return typeof row?.created_at === "string" && row.created_at.length > 0 ? row.created_at : null;
}

export type InboundReplyHeld = {
  plan: RecoveryPlan;
  /** ISO time of the latest inbound reply after the run started, null when the lookup failed. */
  replyAt: string | null;
  /** True when the reply lookup itself failed; the step is held fail-closed. */
  checkFailed: boolean;
  error?: string;
};

/**
 * The inbound-reply guard: after the first step this apply replays for an
 * original run, a contact who replied to that run after it started is not
 * replayed further. The first step still goes out (it is the send they
 * missed); later steps are held, because a reply changes the picture and
 * follow-ups that presume silence would be wrong. Plans keep their order;
 * the first plan per original run always replays. A contact with no phone
 * has no text-reply signal to check, so their later steps replay (email
 * replies have no queryable store). A failed lookup holds the step
 * fail-closed, never a clean pass. Memoized per phone and run start, so
 * one contact's later steps cost one lookup.
 */
export async function applyInboundReplyGuard(
  db: SupabaseClient,
  businessId: string,
  plans: RecoveryPlan[],
  runCreatedAt: Map<string, string>
): Promise<{ plans: RecoveryPlan[]; held: InboundReplyHeld[] }> {
  const kept: RecoveryPlan[] = [];
  const held: InboundReplyHeld[] = [];
  const seenForRun = new Set<string>();
  const replyCache = new Map<string, string | null>();
  for (const plan of plans) {
    if (!seenForRun.has(plan.originalRunId)) {
      seenForRun.add(plan.originalRunId);
      kept.push(plan);
      continue;
    }
    if (!plan.contact.phone) {
      kept.push(plan);
      continue;
    }
    const since = runCreatedAt.get(plan.originalRunId);
    if (!since) {
      held.push({
        plan,
        replyAt: null,
        checkFailed: true,
        error: "original run has no recorded start time"
      });
      continue;
    }
    const cacheKey = `${plan.contact.phone}|${since}`;
    try {
      let replyAt: string | null;
      if (replyCache.has(cacheKey)) {
        replyAt = replyCache.get(cacheKey) ?? null;
      } else {
        replyAt = await fetchInboundReplyAt(db, businessId, plan.contact.phone, since);
        replyCache.set(cacheKey, replyAt);
      }
      if (replyAt) {
        held.push({ plan, replyAt, checkFailed: false });
      } else {
        kept.push(plan);
      }
    } catch (e) {
      held.push({
        plan,
        replyAt: null,
        checkFailed: true,
        error: e instanceof Error ? e.message : String(e)
      });
    }
  }
  return { plans: kept, held };
}

/**
 * The definition that was live for one flow at one moment: the earliest
 * ai_flow_definition_versions row with replaced_at after that moment,
 * which holds the definition as it was before the edit that replaced it.
 * Null means no edit has happened since (or the flow has no history), so
 * the definition live then is the current one. The snapshot trigger writes
 * a version row on every definition or name change (migration
 * 20260822182135), so this is exact for any skip row written after that
 * migration landed.
 */
export async function fetchDefinitionLiveAt(
  db: SupabaseClient,
  businessId: string,
  flowId: string,
  atIso: string
): Promise<Record<string, unknown> | null> {
  const { data, error } = await db
    .from("ai_flow_definition_versions")
    .select("definition")
    .eq("business_id", businessId)
    .eq("flow_id", flowId)
    .gt("replaced_at", atIso)
    .order("replaced_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(1);
  if (error) throw new Error(`Definition version read failed: ${error.message}`);
  const row = (data ?? [])[0] as { definition?: unknown } | undefined;
  if (!row || typeof row.definition !== "object" || row.definition === null) return null;
  return row.definition as Record<string, unknown>;
}

/**
 * The step the definition live when each already_booked row was written
 * carried at that row's index, keyed by skipStepKey(runId, stepIndex) for
 * the planner. One version lookup per distinct skip time (the cache), and
 * rows with no recorded time get no entry, so the planner falls back to
 * the type check alone for them. When no version row follows the skip,
 * the current definition was live then, so the entry comes from it. When
 * the live-then definition has no step at the index, the entry is null
 * and the planner holds the step.
 */
export async function buildStepsAtSkipTime(
  db: SupabaseClient,
  businessId: string,
  flowId: string,
  stepRows: RecoveryStepRow[],
  currentSteps: Array<{ id: string; type: string } | null>
): Promise<Map<string, { id: string; type: string } | null>> {
  const byTime = new Map<string, Record<string, unknown> | null>();
  const out = new Map<string, { id: string; type: string } | null>();
  for (const row of stepRows) {
    const at = row.created_at;
    if (typeof at !== "string" || at.length === 0) continue;
    if (!byTime.has(at)) {
      byTime.set(at, await fetchDefinitionLiveAt(db, businessId, flowId, at));
    }
    const liveAt = byTime.get(at);
    if (liveAt === null || liveAt === undefined) {
      const current = currentSteps[row.step_index] ?? null;
      out.set(
        skipStepKey(row.run_id, row.step_index),
        current ? { id: current.id, type: current.type } : null
      );
      continue;
    }
    const flat = flattenSteps(
      (Array.isArray(liveAt.steps) ? liveAt.steps : []) as unknown as FlowStep[]
    );
    const entry = flat[row.step_index];
    out.set(
      skipStepKey(row.run_id, row.step_index),
      entry ? { id: entry.step.id, type: entry.step.type } : null
    );
  }
  return out;
}

export type ContactScreenRow = {
  do_not_contact?: boolean | null;
  marketing_unsubscribed_at?: string | null;
  phone_unreachable_at?: string | null;
};

/**
 * Pre-screen one recovery plan: SMS opt-out, DNC, phone-unreachable (SMS
 * steps), and marketing-unsubscribe (email steps). Returns the HOLD
 * reasons; empty means the screen ran clean. Advisory only, the worker
 * re-checks at send time; the dry run prints who would be held.
 *
 * Fail closed: supabase-js returns query and RPC failures in `error`,
 * not as throws, so a returned error is checked on every read. A failed
 * check HOLDS the plan, never a clean pass: the admin sees the HOLD line
 * instead of a clean dry run, and the worker enforces the same check at
 * send time.
 */
export async function screenRecoveryPlan(
  db: SupabaseClient,
  businessId: string,
  plan: RecoveryPlan
): Promise<string[]> {
  const blocked: string[] = [];
  const phone = plan.contact.phone;
  const email = plan.contact.email;
  const isSms = SMS_STEP_TYPES.has(plan.step.type);
  const isEmail = EMAIL_STEP_TYPES.has(plan.step.type);
  let contactRows: ContactScreenRow[] = [];
  if (phone) {
    if (isSms) {
      try {
        const { data: optedOut, error: rpcErr } = await db.rpc("sms_is_opted_out", {
          p_business_id: businessId,
          p_sender_e164: phone
        });
        if (rpcErr) {
          blocked.push(
            `SMS opt-out check failed (${rpcErr.message}); held, worker will fail closed at send`
          );
        } else if (optedOut === true) {
          blocked.push("SMS opted out (STOP or owner spam)");
        }
      } catch (e) {
        blocked.push(
          `SMS opt-out check failed (${e instanceof Error ? e.message : String(e)}); held, worker will fail closed at send`
        );
      }
    }
    try {
      const { data: contactData, error: contactsErr } = await db
        .from("contacts")
        .select("do_not_contact,marketing_unsubscribed_at,phone_unreachable_at")
        .eq("business_id", businessId)
        .or(`customer_e164.eq.${phone},alias_e164s.cs.{${phone}}`)
        .limit(3);
      if (contactsErr) {
        blocked.push(
          `Contact lookup failed (${contactsErr.message}); held, worker will fail closed at send`
        );
      } else {
        contactRows = contactRows.concat((contactData ?? []) as ContactScreenRow[]);
      }
    } catch (e) {
      blocked.push(
        `Contact lookup failed (${e instanceof Error ? e.message : String(e)}); held, worker will fail closed at send`
      );
    }
  }
  if (email && isEmail) {
    try {
      const { data: contactData, error: contactsErr } = await db
        .from("contacts")
        .select("do_not_contact,marketing_unsubscribed_at,phone_unreachable_at")
        .eq("business_id", businessId)
        .eq("email", email.toLowerCase())
        .limit(3);
      if (contactsErr) {
        blocked.push(
          `Contact lookup failed (${contactsErr.message}); held, worker will fail closed at send`
        );
      } else {
        contactRows = contactRows.concat((contactData ?? []) as ContactScreenRow[]);
      }
    } catch (e) {
      blocked.push(
        `Contact lookup failed (${e instanceof Error ? e.message : String(e)}); held, worker will fail closed at send`
      );
    }
  }
  if (contactRows.some((r) => r.do_not_contact === true)) {
    blocked.push("do not contact flag is set");
  }
  if (isSms) {
    const unreachable = contactRows.find(
      (r) => typeof r.phone_unreachable_at === "string" && r.phone_unreachable_at.length > 0
    )?.phone_unreachable_at;
    if (unreachable) blocked.push(`phone unreachable since ${unreachable}`);
  }
  if (isEmail) {
    const unsubscribed = contactRows.find(
      (r) => typeof r.marketing_unsubscribed_at === "string" && r.marketing_unsubscribed_at.length > 0
    )?.marketing_unsubscribed_at;
    if (unsubscribed) blocked.push(`marketing unsubscribed since ${unsubscribed}`);
  }
  return blocked;
}

/** Refusal / failure exit, thrown so main() stays callable from tests. */
class CliExit extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function requireEnv(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback ?? "";
  if (!value) {
    throw new CliExit(2, `Missing ${name}`);
  }
  return value;
}

function argValues(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === `--${name}` && argv[i + 1]) out.push(argv[i + 1]);
  }
  return out;
}

function argValue(argv: string[], name: string, fallback: string): string {
  const values = argValues(argv, name);
  return values.length > 0 ? values[0] : fallback;
}

/**
 * Best-effort audit row for one created recovery run. A failed insert is
 * logged, never fatal: the recovery run already exists, and a missing audit
 * row must not make the apply look failed.
 */
async function recordRecoverySystemLog(
  db: SupabaseClient,
  args: {
    businessId: string;
    recoveryRunId: string;
    originalRunId: string;
    flowId: string;
    stepIndex: number;
    stepId: string;
  }
): Promise<void> {
  try {
    const { error } = await db.from("system_logs").insert({
      business_id: args.businessId,
      source: "aiflow",
      level: "info",
      event: "skip_if_booked_recovery_run_created",
      message: `Recovery run ${args.recoveryRunId} created for original run ${args.originalRunId} (step ${args.stepIndex})`,
      payload: {
        recovery_run_id: args.recoveryRunId,
        original_run_id: args.originalRunId,
        flow_id: args.flowId,
        step_index: args.stepIndex,
        step_id: args.stepId
      }
    });
    if (error) {
      console.error(`system_logs insert failed (non-fatal): ${error.message}`);
    }
  } catch (e) {
    console.error(
      `system_logs insert threw (non-fatal): ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export async function main(argv: string[] = process.argv): Promise<number> {
  try {
    return await run(argv);
  } catch (e) {
    if (e instanceof CliExit) {
      console.error(e.message);
      return e.code;
    }
    console.error(e);
    return 1;
  }
}

async function run(argv: string[]): Promise<number> {
  const apply = argv.includes("--apply");
  const allowMultiStep = argv.includes("--allow-multi-step");
  const pacing = parsePacingArgs(argv);
  const flowId = argValue(argv, "flow-id", "");
  const contacts = argValues(argv, "contact");
  const runIds = argValues(argv, "run-id");
  const stepIndexArgs = argValues(argv, "step-index");
  const limit = Number(argValue(argv, "limit", "200"));
  if (!flowId) {
    console.error("--flow-id <uuid> is required.");
    return 2;
  }
  if (contacts.length === 0 && runIds.length === 0) {
    console.error("Give at least one --contact <phone|email|name> or --run-id <uuid>.");
    return 2;
  }
  if (!Number.isFinite(limit) || limit < 1) {
    console.error("--limit must be a positive number");
    return 2;
  }
  const stepIndexes: number[] = [];
  for (const raw of stepIndexArgs) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) {
      console.error(`--step-index must be a non-negative integer, got "${raw}".`);
      return 2;
    }
    if (!stepIndexes.includes(n)) stepIndexes.push(n);
  }
  stepIndexes.sort((a, b) => a - b);

  const db = createClient(
    requireEnv("NEXT_PUBLIC_SUPABASE_URL", process.env.SUPABASE_URL),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { persistSession: false } }
  );

  const { data: flowRow, error: flowErr } = await db
    .from("ai_flows")
    .select("id,business_id,name,enabled,definition")
    .eq("id", flowId)
    .maybeSingle();
  if (flowErr) {
    console.error(`Flow read failed: ${flowErr.message}`);
    return 1;
  }
  const flow = flowRow as {
    id: string;
    business_id: string;
    name: string;
    enabled: boolean;
    definition: { steps?: unknown[]; timeWindow?: Record<string, unknown> } | null;
  } | null;
  if (!flow) {
    console.error(`No flow with id ${flowId}.`);
    return 2;
  }
  if (!flow.enabled) {
    console.error(`"${flow.name}" (${flow.id}) is DISABLED; enable it before recovering.`);
    return 2;
  }
  const businessId = flow.business_id;

  // Sender identity, resolved with the same logic the worker uses (shared
  // resolver, so the dry run can never print a number the sends will not
  // come from): the tenant's Telnyx number wins, then the platform env
  // fallback. businesses.phone is NOT a sender; the worker never sends
  // from it, so it is not read here at all.
  const { data: telnyxRow } = await db
    .from("business_telnyx_settings")
    .select("telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const smsSender = resolveSmsSender({
    tenantFromE164:
      (telnyxRow as { telnyx_sms_from_e164?: string | null } | null)?.telnyx_sms_from_e164 ??
      null,
    envFromE164: process.env.TELNYX_SMS_FROM_E164 ?? ""
  });
  // Email from-address, resolved the same way the worker resolves it (the
  // tenant's own AI mailbox; read-only here, the worker creates the default
  // mailbox row on first send, the script never inserts).
  const { data: bizRow } = await db
    .from("businesses")
    .select("name")
    .eq("id", businessId)
    .maybeSingle();
  const { data: mailboxRow } = await db
    .from("tenant_mailboxes")
    .select("local_part")
    .eq("business_id", businessId)
    .maybeSingle();
  const emailFrom = resolveTenantMailboxAddress({
    localPart:
      (mailboxRow as { local_part?: string | null } | null)?.local_part ?? null,
    businessId,
    businessName: (bizRow as { name?: string | null } | null)?.name ?? null,
    domain: process.env.TENANT_EMAIL_DOMAIN ?? ""
  });

  const { data: runRows, error: runsErr } = await db
    .from("ai_flow_runs")
    .select("id,flow_id,business_id,status,current_step,context,dedupe_key,created_at")
    .eq("flow_id", flowId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (runsErr) {
    console.error(`Run read failed: ${runsErr.message}`);
    return 1;
  }
  const allRuns = (runRows ?? []) as Array<RecoverySourceRun & { created_at?: string }>;
  if (allRuns.length >= limit) {
    console.log(`Warning: scanned the ${limit} most recent runs only; re-run with --limit to widen.`);
    if (contacts.length > 0) {
      console.log(
        `Warning: the --contact scan hit the --limit of ${limit}; a matching run older than the ${limit} most recent runs will not be found. Name it with --run-id instead.`
      );
    }
  }
  // Named --run-id selectors resolve by direct lookup, ignoring --limit:
  // recovery runs are inserted into the same flow, so every apply pushes
  // older originals further out of the window. A named run outside the
  // most recent --limit runs must still be found. The lookup is by id
  // only, with no flow filter, so a run in another flow still reaches the
  // planner and is reported as not_in_flow (not run_not_found). Only
  // well-formed uuids reach the query: a malformed value makes Postgres
  // reject the whole lookup, so those are left for the planner to report
  // as run_not_found while the valid ones keep processing.
  const { valid: validRunIds } = splitValidRunIds(runIds);
  const namedRuns: Array<RecoverySourceRun & { created_at?: string }> = [];
  if (validRunIds.length > 0) {
    const { data: namedRows, error: namedErr } = await db
      .from("ai_flow_runs")
      .select("id,flow_id,business_id,status,current_step,context,dedupe_key,created_at")
      .in("id", validRunIds);
    if (namedErr) {
      console.error(`Named run read failed: ${namedErr.message}`);
      return 1;
    }
    for (const row of (namedRows ?? []) as Array<RecoverySourceRun & { created_at?: string }>) {
      namedRuns.push(row);
    }
  }
  // Merge the named runs into the scan window, deduped by id, so the
  // planner resolves them and their step rows are fetched below.
  const runs: Array<RecoverySourceRun & { created_at?: string }> = [
    ...allRuns,
    ...namedRuns.filter((r) => !allRuns.some((a) => a.id === r.id))
  ];
  const neverRecoverable = allRuns.filter((r) => NEVER_RECOVERABLE_STATUSES.includes(r.status));
  if (neverRecoverable.length > 0) {
    console.log(
      `Note: ${neverRecoverable.length} run(s) still ${neverRecoverable.map((r) => r.status).join(", ")}; those are never recovered.`
    );
  }
  // All runs go to the planner; it reports non-recoverable ones (still
  // running, canceled) as skipped instead of silently ignoring them.
  // (runs already holds the limit scan merged with the named runs above.)

  // Per-step idempotency: a recovery run covers the step its dedupe key
  // names, so a later apply replays only the steps with no key yet. The
  // keys come from the dedupe_key column itself, the same column the
  // unique (flow_id, dedupe_key) index enforces, so the planner and the
  // index cannot disagree about which steps already have a recovery run.
  // A canceled recovery run whose claim was freed (key null, markers
  // stripped) leaves no key behind, so its step is planned again.
  const alreadyRecoveredKeys = new Set<string>();
  for (const r of allRuns) {
    const key = r.dedupe_key;
    if (typeof key === "string" && key.startsWith(RECOVERY_DEDUPE_KEY_PREFIX)) {
      alreadyRecoveredKeys.add(key);
    }
  }
  // A named run outside the --limit window may already have a recovery
  // run that is also outside the window, so its key is not in the scan.
  // Read the named runs' existing recovery keys directly by dedupe_key
  // prefix, so a re-apply does not duplicate them. Only well-formed uuids
  // are read; a malformed --run-id has no recovery key to find.
  for (const runId of validRunIds) {
    const { data: keyRows, error: keyErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key")
      .eq("flow_id", flowId)
      .like("dedupe_key", `${RECOVERY_DEDUPE_KEY_PREFIX}${runId}:%`);
    if (keyErr) {
      console.error(`Recovery key read failed for ${runId}: ${keyErr.message}`);
      return 1;
    }
    for (const row of (keyRows ?? []) as Array<{ dedupe_key: string | null }>) {
      if (typeof row.dedupe_key === "string") alreadyRecoveredKeys.add(row.dedupe_key);
    }
  }

  const runIdsToScan = runs.map((r) => r.id);
  let stepRows: RecoveryStepRow[] = [];
  if (runIdsToScan.length > 0) {
    try {
      const fetched = await fetchAlreadyBookedStepRows(db, runIdsToScan);
      stepRows = fetched.rows;
      if (fetched.capped) {
        console.error(
          `WARNING: hit the ${RECOVERY_STEP_ROWS_CAP}-row cap reading already_booked steps; ` +
            `some already_booked steps may NOT have been planned. Narrow the scan with --run-id, --contact, or a smaller --limit and re-run.`
        );
      }
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      return 1;
    }
  }
  const stepRowsByRunId = new Map<string, RecoveryStepRow[]>();
  for (const row of stepRows) {
    const list = stepRowsByRunId.get(row.run_id) ?? [];
    list.push(row);
    stepRowsByRunId.set(row.run_id, list);
  }

  const flatSteps = Array.isArray(flow.definition?.steps)
    ? flattenSteps(flow.definition.steps as FlowStep[])
    : [];
  const currentSteps = flatSteps.map(({ step, branchPath }) => ({
    id: step.id,
    type: step.type,
    branchPath
  }));
  const stepPreview = (_flowId: string, stepIndex: number, _stepType: string): string =>
    describeRecoveryStep((flatSteps[stepIndex]?.step ?? null) as Record<string, unknown> | null);

  // Index-shift guard: the step id that sat at each booked row's index
  // when the skip was written, from the definition live then. A same-type
  // insert above the step shifts the index, and the planner holds it
  // instead of planning the wrong step. A version-read failure aborts
  // the run rather than silently planning without the guard.
  let stepsAtSkipTime: Map<string, { id: string; type: string } | null>;
  try {
    stepsAtSkipTime = await buildStepsAtSkipTime(db, businessId, flowId, stepRows, currentSteps);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  const { plans: plannedPlans, skipped: plannedSkipped, unmatchedSelectors } =
    planSkipIfBookedRecovery({
      flowId,
      runs,
      stepRowsByRunId,
      runIds,
      contacts,
      alreadyRecoveredKeys,
      stepIndexes,
      allowMultiStep,
      currentSteps,
      stepsAtSkipTime,
      stepPreview
    });
  let plans = plannedPlans;
  const skipped: RecoverySkipped[] = [...plannedSkipped];

  // Inbound-reply guard, before the pre-screen and the print: after the
  // first step this apply replays for a run, a contact who replied to the
  // original run after it started is not replayed further. Held steps are
  // reported as skipped, with a detail line naming the reply time (or the
  // lookup failure) below.
  const runCreatedAt = new Map<string, string>();
  for (const r of runs) {
    if (typeof r.created_at === "string" && r.created_at.length > 0) {
      runCreatedAt.set(r.id, r.created_at);
    }
  }
  const guarded = await applyInboundReplyGuard(db, businessId, plans, runCreatedAt);
  plans = guarded.plans;
  const replyHeld = guarded.held;
  for (const held of replyHeld) {
    skipped.push({
      runId: held.plan.originalRunId,
      reason: held.checkFailed ? "reply_check_failed" : "inbound_reply_after_run_start",
      stepIndex: held.plan.step.index
    });
  }

  // Pacing: claim times in plan order, so the first recovery run is
  // claimable at the base time and the rest spread evenly across
  // --spread-minutes. Null means claimable immediately, as before.
  const claimTimes = recoveryClaimTimes(plans.length, {
    nowMs: Date.now(),
    notBeforeMs: pacing.notBeforeMs,
    spreadMinutes: pacing.spreadMinutes
  });

  // Pre-screen: SMS opt-out, DNC, phone-unreachable (SMS steps), and
  // marketing-unsubscribe (email steps), per plan contact. Advisory only,
  // the worker re-checks at send time; the dry-run prints who would be held.
  const blockedByPlanKey = new Map<string, string[]>();
  for (const plan of plans) {
    const blocked = await screenRecoveryPlan(db, businessId, plan);
    if (blocked.length > 0) {
      blockedByPlanKey.set(recoveryDedupeKey(plan.originalRunId, plan.step.index), blocked);
    }
  }

  console.log(`Flow "${flow.name}" (${flow.id}), business ${businessId}`);
  console.log(describeSmsSender(smsSender));
  const emailPlans = plans.filter((p) => EMAIL_STEP_TYPES.has(p.step.type));
  if (emailPlans.length > 0) {
    const ownerPlans = emailPlans.filter((p) => {
      const step = flatSteps[p.step.index]?.step as { fromConnectionId?: unknown } | undefined;
      return typeof step?.fromConnectionId === "string" && step.fromConnectionId.length > 0;
    });
    if (ownerPlans.length < emailPlans.length) {
      console.log(describeTenantMailbox(emailFrom));
    }
    if (ownerPlans.length > 0) {
      // A step with fromConnectionId sends as the owner through the
      // connected Gmail/Outlook, not from the tenant mailbox. Verify each
      // connection exists for this business with the same resolution the
      // worker's send-owner-email path makes. A lookup failure warns
      // loudly instead of printing a sender that may not exist; the worker
      // fails the send at send time if the connection is bad.
      let connections: OwnerMailboxConnectionRow[] = [];
      let connectionsErr: string | null = null;
      try {
        const { data, error } = await db
          .from("workspace_oauth_connections")
          .select("id,provider_config_key,transport,is_active")
          .eq("business_id", businessId);
        if (error) connectionsErr = error.message;
        else connections = (data ?? []) as OwnerMailboxConnectionRow[];
      } catch (e) {
        connectionsErr = e instanceof Error ? e.message : String(e);
      }
      for (const plan of ownerPlans) {
        const step = flatSteps[plan.step.index]?.step as { fromConnectionId?: string } | undefined;
        const connectionId = step?.fromConnectionId ?? "";
        if (connectionsErr) {
          console.log(
            `WARNING: could not verify owner-mailbox connection ${connectionId} for email step ${plan.stepId} (${connectionsErr}); the worker will fail the send if it is missing.`
          );
        } else {
          console.log(
            describeOwnerMailboxConnection(
              resolveOwnerMailboxConnection(connections, connectionId),
              plan.stepId
            )
          );
        }
      }
    }
  }
  const timeWindow = flow.definition?.timeWindow;
  if (timeWindow) {
    console.log(`Send window on the flow: ${JSON.stringify(timeWindow)}; the worker defers recovered sends outside it.`);
  } else {
    console.log("No send window on the flow; quiet hours still apply per step at send time.");
  }
  console.log("Email unsubscribe is checked by the worker at send time.");
  console.log("");
  if (stepIndexes.length > 0) {
    console.log(`Selected step indexes: ${stepIndexes.join(", ")} (only these steps are recovered, one recovery run per step).`);
  } else if (allowMultiStep) {
    console.log("Recovering every already_booked step, one recovery run per step.");
  } else {
    console.log("Recovering the first already_booked step of each run (one step per run per apply; --allow-multi-step replays more).");
  }

  if (unmatchedSelectors.length > 0) {
    console.log(`No run found for: ${unmatchedSelectors.join(", ")}`);
  }
  for (const s of skipped) {
    console.log(`Skipped run ${s.runId}${s.stepIndex !== undefined ? ` step ${s.stepIndex}` : ""}: ${s.reason}.`);
  }
  for (const held of replyHeld) {
    if (held.checkFailed) {
      console.log(
        `Held run ${held.plan.originalRunId} step ${held.plan.step.index}: the inbound-reply check failed (${held.error}); not replayed.`
      );
    } else {
      console.log(
        `Held run ${held.plan.originalRunId} step ${held.plan.step.index}: ${describeRecoveryContact(held.plan.contact)} replied at ${held.replyAt}; not replayed.`
      );
    }
  }
  if (skipped.some((s) => s.reason === "multi_step_refused")) {
    console.log(
      "One step per run per apply: re-run with --allow-multi-step to replay more than one step of the same run in one apply, or apply the next step separately."
    );
  }
  if (plans.length === 0) {
    console.log("Nothing to recover.");
    if (skipped.length === 0 && unmatchedSelectors.length === 0) return 2;
    return 0;
  }
  for (const [planIndex, plan] of plans.entries()) {
    console.log(`Contact ${describeRecoveryContact(plan.contact)} (original run ${plan.originalRunId}):`);
    const claimAt = claimTimes[planIndex];
    console.log(
      `  step ${plan.step.index} (${plan.stepId}): ${plan.step.preview}` +
        (claimAt ? ` (claimable after ${claimAt})` : "")
    );
    const blocked = blockedByPlanKey.get(recoveryDedupeKey(plan.originalRunId, plan.step.index));
    if (blocked) {
      console.log(`  HELD at send time by the worker: ${blocked.join("; ")}`);
    }
  }

  if (!apply) {
    console.log("\n[dry-run] Nothing written. Re-run with --apply to create the recovery runs.");
    return 0;
  }

  const created: string[] = [];
  const applyFailures: Array<{ original_run_id: string; step_index: number; message: string }> = [];
  const alreadyRecovered: Array<{ original_run_id: string; step_index: number }> = [];
  let applyExit = 0;
  try {
    for (const [planIndex, plan] of plans.entries()) {
      const original = runs.find((r) => r.id === plan.originalRunId);
      if (!original) continue;
      const claimAt = claimTimes[planIndex];
      const insert = buildRecoveryRunInsert(
        plan,
        original,
        claimAt ? { earliestClaimAt: claimAt } : undefined
      );
      const { data: createdRows, error: insErr } = await db
        .from("ai_flow_runs")
        .insert(insert)
        .select("id");
      if (insErr) {
        // A duplicate dedupe key means a recovery run for this step already
        // exists (a previous apply the scan missed, or a race): that step is
        // already recovered, not a failure, so keep going.
        if ((insErr as { code?: string }).code === "23505") {
          alreadyRecovered.push({ original_run_id: plan.originalRunId, step_index: plan.step.index });
          console.log(
            `Already recovered: original run ${plan.originalRunId} step ${plan.step.index} (dedupe key exists).`
          );
          continue;
        }
        applyFailures.push({
          original_run_id: plan.originalRunId,
          step_index: plan.step.index,
          message: insErr.message
        });
        console.error(
          `Insert failed for original run ${plan.originalRunId} step ${plan.step.index}: ${insErr.message}`
        );
        applyExit = 1;
        continue;
      }
      if ((createdRows ?? []).length !== 1) {
        applyFailures.push({
          original_run_id: plan.originalRunId,
          step_index: plan.step.index,
          message: "no row returned"
        });
        console.error(
          `Insert failed for original run ${plan.originalRunId} step ${plan.step.index}: no row returned`
        );
        applyExit = 1;
        continue;
      }
      const recoveryRunId = (createdRows as Array<{ id: string }>)[0].id;
      created.push(recoveryRunId);
      console.log(
        `Created recovery run ${recoveryRunId} for original run ${plan.originalRunId} step ${plan.step.index}.` +
          (claimAt ? ` (claimable after ${claimAt})` : "")
      );
      await recordRecoverySystemLog(db, {
        businessId,
        recoveryRunId,
        originalRunId: plan.originalRunId,
        flowId,
        stepIndex: plan.step.index,
        stepId: plan.stepId
      });
    }
  } finally {
    // The ledger row covers partial failures too: what was created, what
    // was already recovered, and what failed are all in the details.
    try {
      await recordOneshotApplied(db, {
        scriptPath: argv[1] ?? "rerun-skipifbooked-skipped.ts",
        businessId,
        details: {
          flow_id: flowId,
          flow_name: flow.name,
          created_runs: created,
          original_runs: plans.map((p) => p.originalRunId),
          recovered_steps: plans.map((p) => ({
            original_run_id: p.originalRunId,
            step_index: p.step.index
          })),
          skipped,
          unmatched_selectors: unmatchedSelectors,
          already_recovered: alreadyRecovered,
          failures: applyFailures
        }
      });
    } catch (e) {
      console.error(
        `applied_oneshots ledger insert failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }
  console.log(`\nCreated ${created.length} recovery run(s). The worker claims them within a minute.`);
  if (applyFailures.length > 0) {
    console.error(`${applyFailures.length} recovery run(s) failed to create; see above.`);
  }
  return applyExit;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
