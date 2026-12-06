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
 * enforces the pacing. Pacing flags are REFUSED on a drip flow (exit 2):
 * a future-stamped recovery run becomes the flow's drip anchor and the
 * next re-pace pulls it back to now, so the flags cannot pace a drip flow.
 * Apply a drip flow's steps without pacing flags, one apply at a time.
 *
 * OUT-OF-BAND DUPLICATE GUARD. Before planning any step, including
 * the run's first send, the script checks whether the contact was
 * already messaged on the same channel since the original skip, from
 * any source: texts read sms_outbound_log for the phone and its aliases,
 * emails read outbound email_log rows to the address. The original
 * run's own sends and any earlier recovery's sends are excluded, so a
 * step-1 recovery send never holds a step-4 apply; a hand-sent text
 * through the MCP (which logs with a null run_id) is always seen. The
 * check is by contact, not just by phone: it also covers the numbers of
 * every contact in the business that shares the target's email
 * (case-insensitive, including email:<addr> placeholder contacts), so a
 * hand-sent text to a sibling number holds the step as
 * already_sent_out_of_band. Separately, when the plan's number has no
 * send or receive history at all but a sibling contact with the same
 * email does, the step is held as possible_wrong_number: the number may
 * be a mistyped import. A step whose contact was already messaged is
 * held as already_sent_out_of_band unless --allow-duplicate is passed,
 * or the plan is named by a repeatable --allow-duplicate-for
 * <runId>:<stepIndex>, which releases only that plan. A failed outbound
 * read holds the step fail-closed. Calls and comments have no outbound
 * message log and are never held by this guard. A VPS business is
 * refused outright (exit 2) right after the flow read that identifies
 * its business, before any planning read: once a tenant reaches VPS
 * mode, sms_outbound_log rows are purged from central, so a hand-sent
 * text to a VPS tenant would not be seen by this guard.
 *
 * INBOUND-REPLY GUARD. A step is replayed unguarded only when it is the
 * run's first already-booked send: the first plan for that run in this
 * apply, with no earlier recovery run for the run, and its index equal to
 * the run's lowest already-booked send. Every other step is guarded, and
 * the guard reaches across applies: a step planned alone in a later apply
 * is guarded when an earlier apply already recovered another step of the
 * same run, or when its index sits above the run's lowest already-booked
 * send. A guarded step is held when the contact replied after the original
 * run started, by text (sms_inbound_jobs, their number or a merged alias,
 * or the number of another contact in the business with the same email)
 * or by email (email_log, direction inbound, their address, after the run
 * started). A failed reply lookup holds the step fail-closed, never a clean
 * pass. A contact who replied is not replayed further: the first send
 * still goes out (it is the send they missed), but later steps are held,
 * because a reply changes the picture and follow-ups that presume silence
 * would be wrong. A step is blind when the original run, or an earlier
 * recovery of it, sent an owner-mailbox email to the contact before
 * this step, whatever type this step is: the reply lands in the owner's
 * mailbox and is never logged, so the guard checks that mailbox on the
 * step's own connection (the email-fetch Gmail and Outlook readers,
 * filtered to the contact's address, after the run started). A reply
 * there holds the step; a provider error holds it fail-closed; a missing
 * connection holds it as email_reply_not_visible unless
 * --allow-email-blind is passed. The worker still
 * enforces opt-out and DNC at send time.
 *
 * APPLY TIME. The reply guard and the pre-screen run fresh on every
 * invocation, at apply time: what they see is the contact's state at the
 * moment this apply runs, not at the first dry run. A dry run that clears
 * a step does not promise the apply will clear it, a reply, opt-out, or
 * unsubscribe that lands in between holds it. For a multi-day schedule,
 * apply each step at its own time (a timed apply per step, e.g. a
 * scheduled run with --not-before on a non-drip flow, or a manual apply
 * on the day) so every step is checked against the contact's state on its
 * own day, instead of recovering every step in one apply up front.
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
 * --spread-minutes is not a non-negative number, when --not-before or
 * --spread-minutes is given on a drip flow, when a named run id
 * belongs to another flow, and when the business stores its data on its
 * VPS (data_residency_mode = 'vps'): the central reads this script makes
 * (ai_flows, contacts, email_log, sms_outbound_log) do not see VPS data,
 * so the script refuses with exit 2 right after the flow read that
 * identifies the business, rather than planning blind. Only finished or parked runs are recovered, never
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
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --contact jane@example.com --allow-email-blind --apply
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --contact +15551234567 --allow-duplicate --apply
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --run-id <uuid> --allow-duplicate-for <runId>:<stepIndex> --allow-duplicate-for <runId>:<stepIndex> --apply
 *
 * Exit codes: 0 planned / applied / dry-run, 1 Supabase error or a partial
 * apply failure, 2 refused (bad env, missing flow, disabled flow, no
 * selector, bad --step-index, bad --not-before, bad --spread-minutes, bad
 * --allow-duplicate-for, VPS business, or no recoverable run).
 */
import { pathToFileURL } from "node:url";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { flattenSteps } from "../../supabase/functions/_shared/ai_flows/branching";
import type { FlowStep } from "../../supabase/functions/_shared/ai_flows/types";
import { SKIP_IF_BOOKED_RECOVERY_FOR_VAR } from "../../supabase/functions/_shared/ai_flows/skip_if_booked";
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
 * Parse the targeted duplicate override: --allow-duplicate-for
 * <runId>:<stepIndex>, repeatable. Each value names exactly one plan;
 * the guard releases only those plans, everything else stays held. A
 * malformed value refuses with exit 2, like a bad --step-index.
 */
export function parseAllowDuplicateFor(argv: string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of argValues(argv, "allow-duplicate-for")) {
    const colon = raw.lastIndexOf(":");
    const runId = colon > 0 ? raw.slice(0, colon) : "";
    const step = colon > 0 ? raw.slice(colon + 1) : "";
    if (!runId || !/^\d+$/.test(step)) {
      throw new CliExit(
        2,
        `--allow-duplicate-for must be <runId>:<stepIndex>, got "${raw}".`
      );
    }
    out.add(`${runId}:${Number(step)}`);
  }
  return out;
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
 * Refuse pacing flags on a drip flow: a future-stamped recovery run
 * becomes the flow's drip anchor (drip_pacing.ts), and the next re-pace
 * pulls it back to now, so --not-before / --spread-minutes cannot pace a
 * drip flow. Returns the refusal message, or null when the flags are
 * allowed. The migration route (excluding recovery runs from the anchor
 * SQL) is NOT taken here; that needs a separate decision. A spread of 0
 * paces nothing, so it is allowed.
 */
export function dripPacingRefusal(
  drip: { intervalMinutes?: unknown } | null | undefined,
  pacing: { notBeforeMs?: number; spreadMinutes?: number }
): string | null {
  const interval =
    drip && typeof drip.intervalMinutes === "number" ? drip.intervalMinutes : null;
  if (interval === null || interval < 1) return null;
  const hasPacing =
    pacing.notBeforeMs !== undefined ||
    (pacing.spreadMinutes !== undefined && pacing.spreadMinutes > 0);
  if (!hasPacing) return null;
  return (
    `Flow has drip pacing (${interval} minute interval); --not-before and --spread-minutes ` +
    `are refused on a drip flow: a future-stamped recovery run becomes the drip anchor and ` +
    `re-pace pulls it back to now. Apply without pacing flags, one apply at a time.`
  );
}

/**
 * Refuse a business that stores its data on its VPS: ai_flows, contacts,
 * email_log and sms_outbound_log all live on the box, so the central reads
 * this script makes would plan blind (a hand-sent text to a VPS tenant is
 * invisible in central). Returns the refusal message, or null when the
 * business is in supabase mode (or the mode is unset, which also means
 * supabase). Throws on a read failure so the caller aborts instead of
 * planning blind.
 */
export async function refuseVpsBusiness(
  db: SupabaseClient,
  businessId: string
): Promise<string | null> {
  const { data, error } = await db
    .from("businesses")
    .select("data_residency_mode")
    .eq("id", businessId)
    .maybeSingle();
  if (error) throw new Error(`Business read failed: ${error.message}`);
  const mode = (data as { data_residency_mode?: string | null } | null)?.data_residency_mode ?? "supabase";
  if (mode !== "vps") return null;
  return (
    `Business ${businessId} stores its data on its VPS (data_residency_mode = 'vps'); ` +
    `the central reads this script makes (ai_flows, contacts, email_log, sms_outbound_log) ` +
    `do not see VPS data, so this script refuses to run for it. Run the recovery on the VPS instead.`
  );
}

/**
 * Escape `\`, `%`, and `_` so a literal value can be used as an anchored
 * ILIKE pattern (Postgres LIKE escape is backslash). Mirrors
 * src/lib/residency/read.ts escapeLikeLiteral; the script cannot import
 * that module without pulling its server deps.
 */
function escapeLikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/**
 * Quote a value for an `or()` filter. Mirrors
 * src/lib/dashboard/keyset.ts quoteFilterLiteral; the script cannot
 * import that module without pulling its server deps. `.` and `:` split
 * the filter grammar, and a timestamp is full of both. Double quotes make
 * the whole token one literal. `"` and `\` inside the value are
 * backslash-escaped, which is what the filter grammar requires.
 */
function quoteFilterLiteral(value: string): string {
  return `"${value.replace(/["\\]/g, "\\$&")}"`;
}

/**
 * The address a stored from_email carries: the bracketed part of a
 * display-name value ("Jane Doe <jane@example.com>"), or the whole value
 * when there are no brackets. Lowercased for the exact-match re-check.
 */
function extractBracketedAddress(value: string): string {
  const match = /<([^<>]+)>/.exec(value);
  return (match ? match[1] : value).trim().toLowerCase();
}

/**
 * The latest inbound email from one address after a moment, or null when
 * there is none. Case-insensitive match on from_email (the stored value
 * keeps its original casing, and may carry a display name like
 * "Jane Doe <jane@example.com>"): the query ORs an escaped exact ILIKE
 * with an escaped ILIKE for the bracketed form (`%<addr>`), and the
 * exact-match re-check extracts the bracketed address first. The two
 * layers (LIKE escape, then filter-grammar quote) are the same ones
 * listPriorEmailLogForThreadAndSender uses. Only email_log is read:
 * inbound mail the platform never saw (an owner-mailbox reply) is
 * invisible here, the caller decides what that blindness means. Throws
 * on a read failure so the caller can hold the step fail-closed.
 */
export async function fetchInboundEmailAt(
  db: SupabaseClient,
  businessId: string,
  email: string,
  sinceIso: string
): Promise<string | null> {
  const addr = email.trim();
  const wanted = addr.toLowerCase();
  const exactPattern = escapeLikeLiteral(addr);
  const bracketPattern = `%<${escapeLikeLiteral(addr)}>`;
  const { data, error } = await db
    .from("email_log")
    .select("created_at,from_email")
    .eq("business_id", businessId)
    .eq("direction", "inbound")
    .or(
      [
        `from_email.ilike.${quoteFilterLiteral(exactPattern)}`,
        `from_email.ilike.${quoteFilterLiteral(bracketPattern)}`
      ].join(",")
    )
    .gt("created_at", sinceIso)
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw new Error(`Inbound email read failed: ${error.message}`);
  const row = (data ?? [])[0] as
    | { created_at?: string | null; from_email?: string | null }
    | undefined;
  if (!row || typeof row.created_at !== "string" || row.created_at.length === 0) return null;
  // Belt-and-braces exact match: the escaped ILIKEs are already literal,
  // but a reply from someone else's address must never hold a step.
  if (typeof row.from_email !== "string" || extractBracketedAddress(row.from_email) !== wanted)
    return null;
  return row.created_at;
}

/**
 * The latest outbound text to one phone since a moment, or null when
 * there is none. The numbers checked are the plan phone plus any merged
 * aliases on the contact row (the same fan-out fetchInboundReplyAt uses):
 * a hand-sent text to an alias number is the same contact's text. Only
 * sms_outbound_log is read: it is the central outbound store for text,
 * and the MCP send_sms tool logs there with source "mcp" and a null
 * run_id, so hand-sent texts are visible. Rows from the runs in
 * excludeRunIds (the original run and any earlier recovery of it) are
 * excluded server-side: those are the run's own sends, not out-of-band
 * ones. Rows with a null run_id are never excluded, so a manual text is
 * always seen. Deleted rows never count. Throws on a read failure so the
 * caller can hold the step fail-closed.
 */
export async function fetchOutboundTextAt(
  db: SupabaseClient,
  businessId: string,
  phone: string,
  sinceIso: string,
  excludeRunIds: string[] = []
): Promise<{ createdAt: string; source: string; body: string; toE164?: string } | null> {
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
  let query = db
    .from("sms_outbound_log")
    .select("created_at,source,body,run_id,to_e164")
    .eq("business_id", businessId)
    .in("to_e164", [...numbers])
    .gt("created_at", sinceIso)
    .is("deleted_at", null);
  if (excludeRunIds.length > 0) {
    // A null run_id is a manual send, never the run's own: keep it.
    query = query.or(`run_id.is.null,run_id.not.in.(${excludeRunIds.join(",")})`);
  }
  const { data, error } = await query.order("created_at", { ascending: false }).limit(1);
  if (error) throw new Error(`Outbound text read failed: ${error.message}`);
  const row = (data ?? [])[0] as
    | { created_at?: string | null; source?: string | null; body?: string | null; to_e164?: string | null }
    | undefined;
  if (!row || typeof row.created_at !== "string" || row.created_at.length === 0) return null;
  return {
    createdAt: row.created_at,
    source: row.source ?? "",
    body: row.body ?? "",
    ...(typeof row.to_e164 === "string" && row.to_e164.length > 0
      ? { toE164: row.to_e164 }
      : {})
  };
}

/** One contacts row as the sibling lookup reads it. */
export type SiblingContactRow = {
  customer_e164?: string | null;
  alias_e164s?: string[] | null;
  email?: string | null;
};

/**
 * The contacts rows sharing one email address, case-insensitively,
 * including email:<addr> placeholder contacts. The exact-email check is
 * belt-and-braces: the escaped ILIKE is already literal, but a row for
 * another address must never contribute its numbers. Throws on a read
 * failure so the caller can hold the step fail-closed.
 */
async function fetchSiblingContactRows(
  db: SupabaseClient,
  businessId: string,
  email: string
): Promise<SiblingContactRow[]> {
  const wanted = email.trim().toLowerCase();
  if (!wanted) return [];
  const { data, error } = await db
    .from("contacts")
    .select("customer_e164,alias_e164s,email")
    .eq("business_id", businessId)
    .ilike("email", escapeLikeLiteral(email.trim()))
    .limit(10);
  if (error) throw new Error(`Sibling contact read failed: ${error.message}`);
  return ((data ?? []) as SiblingContactRow[]).filter(
    (row) => typeof row.email === "string" && row.email.toLowerCase() === wanted
  );
}

/**
 * The phone numbers of every other contact in the business that shares one
 * email address, case-insensitively, including email:<addr> placeholder
 * contacts (their customer_e164 is the placeholder, so only E.164 values
 * are returned). The duplicate guard and the inbound SMS check use this to
 * cover a contact's sibling numbers: a hand-sent text to the sibling's
 * number, or a reply from it, is the same person's message. The caller's
 * own number is the plan phone, so it is excluded here; aliases of the
 * plan's own contact are found by the caller's phone lookup instead.
 * Throws on a read failure so the caller can hold the step fail-closed.
 */
export async function fetchSiblingContactPhones(
  db: SupabaseClient,
  businessId: string,
  email: string,
  excludePhone?: string
): Promise<string[]> {
  const rows = await fetchSiblingContactRows(db, businessId, email);
  const phones = new Set<string>();
  for (const row of rows) {
    for (const n of [row.customer_e164, ...(row.alias_e164s ?? [])]) {
      if (typeof n !== "string" || !/^\+[0-9]{7,15}$/.test(n)) continue;
      if (n === excludePhone) continue;
      phones.add(n);
    }
  }
  return [...phones];
}

/**
 * The latest outbound email to one address since a moment, or null when
 * there is none. The address match is a case-insensitive exact match
 * (the same escaped-ILIKE-plus-JS-check pattern fetchInboundEmailAt
 * uses). Rows from the runs in excludeRunIds are excluded the same way
 * as fetchOutboundTextAt. The preview is the first 40 characters of the
 * body preview, falling back to the subject. Deleted rows never count.
 * Throws on a read failure so the caller can hold the step fail-closed.
 */
export async function fetchOutboundEmailAt(
  db: SupabaseClient,
  businessId: string,
  email: string,
  sinceIso: string,
  excludeRunIds: string[] = []
): Promise<{ createdAt: string; source: string; preview: string } | null> {
  const wanted = email.trim().toLowerCase();
  let query = db
    .from("email_log")
    .select("created_at,source,body_preview,subject,to_email")
    .eq("business_id", businessId)
    .eq("direction", "outbound")
    .ilike("to_email", escapeLikeLiteral(email.trim()))
    .gt("created_at", sinceIso)
    .is("deleted_at", null);
  if (excludeRunIds.length > 0) {
    // A null run_id is a manual send, never the run's own: keep it.
    query = query.or(`run_id.is.null,run_id.not.in.(${excludeRunIds.join(",")})`);
  }
  const { data, error } = await query.order("created_at", { ascending: false }).limit(1);
  if (error) throw new Error(`Outbound email read failed: ${error.message}`);
  const row = (data ?? [])[0] as
    | {
        created_at?: string | null;
        source?: string | null;
        body_preview?: string | null;
        subject?: string | null;
        to_email?: string | null;
      }
    | undefined;
  if (!row || typeof row.created_at !== "string" || row.created_at.length === 0) return null;
  // Belt-and-braces exact match: the escaped ILIKE is already literal,
  // but an outbound mail to someone else's address must never hold a step.
  if (typeof row.to_email !== "string" || row.to_email.toLowerCase() !== wanted) return null;
  const text = (row.body_preview ?? "").length > 0 ? (row.body_preview ?? "") : (row.subject ?? "");
  return { createdAt: row.created_at, source: row.source ?? "", preview: text.slice(0, 40) };
}

/**
 * The step rows for the given runs and step indexes, with their status.
 * Used to tell whether the original run already sent a step: a row with
 * status done sent, and a pending row counts as sent too (fail-closed:
 * a pending row may be a post-send deferral, and only a failed or
 * skipped row certainly never sent). Throws on a read failure so the
 * caller aborts instead of planning blind.
 */
export async function fetchSentStepRows(
  db: SupabaseClient,
  runIds: string[],
  stepIndexes: number[]
): Promise<Array<{ run_id: string; step_index: number; status: string }>> {
  const { data, error } = await db
    .from("ai_flow_run_steps")
    .select("run_id,step_index,status")
    .in("run_id", runIds)
    .in("step_index", stepIndexes);
  if (error) throw new Error(`Step read failed: ${error.message}`);
  return (data ?? []) as Array<{ run_id: string; step_index: number; status: string }>;
}

/**
 * True when a flat step sends email as the owner (fromConnectionId),
 * through the connected Gmail/Outlook, instead of from the tenant
 * mailbox. Replies to those sends land in the owner's mailbox and are
 * never logged, so the reply guard cannot see them.
 */
function stepSendsAsOwner(step: unknown): boolean {
  const s = step as { fromConnectionId?: unknown } | undefined;
  return typeof s?.fromConnectionId === "string" && s.fromConnectionId.length > 0;
}

/**
 * The latest inbound text reply from one phone after a moment, or null
 * when there is none. The numbers checked are the plan phone plus any
 * merged aliases on the contact row (the same fan-out the booking goal
 * uses): a reply from an alias number is the same person's reply. Only
 * sms_inbound_jobs is read: it is the central inbound store for text.
 * Email replies are checked separately (fetchInboundEmailAt, email_log).
 * Owner-soft-deleted rows never count.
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
  /** ISO time of the latest inbound reply after the run started, null when the lookup failed or the hold is blindness. */
  replyAt: string | null;
  /** True when the reply lookup itself failed; the step is held fail-closed. */
  checkFailed: boolean;
  error?: string;
  /** True when the hold is because email replies cannot be seen at all (owner-mailbox send, the owner's mailbox could not be read). */
  emailBlind?: boolean;
};

export type OutOfBandDuplicateHeld = {
  plan: RecoveryPlan;
  /** ISO time of the out-of-band send, null when the lookup failed. For a possible_wrong_number hold it is the sibling's reply time. */
  sentAt: string | null;
  /** Source of the out-of-band send (the sms_outbound_log / email_log source), "" when the lookup failed or the hold is a wrong-number hold. */
  source: string;
  /** First 40 characters of the out-of-band message, "" when the lookup failed or the hold is a wrong-number hold. */
  preview: string;
  /** True when the outbound read itself failed; the step is held fail-closed. */
  checkFailed: boolean;
  error?: string;
  /** "already_sent_out_of_band" (default) or "possible_wrong_number". */
  reason?: "already_sent_out_of_band" | "possible_wrong_number";
  /** The sibling number whose send or reply held the step, when the hold is about a sibling contact. */
  siblingPhone?: string;
};

/** Lower bound for an all-history read: the wrong-number check looks at every send and reply, not just those after the skip. */
const ALL_HISTORY_SINCE = "1970-01-01T00:00:00.000Z";

/**
 * Recovery run ids excluded from the out-of-band duplicate guard, per
 * original run id. In-window recovery runs come from the scanned runs'
 * marker vars; a recovery run outside the scan window is not in `runs`,
 * so its id only reaches the map through `recoveryRunIdsByOriginal`, the
 * ids the named-run recovery-key read found. Without those ids the
 * recovery run's own send reads as an out-of-band duplicate and holds the
 * original's next step.
 */
export function buildExcludeRunIdsByOriginal(
  runs: RecoverySourceRun[],
  recoveryRunIdsByOriginal: Map<string, Set<string>> = new Map()
): Map<string, Set<string>> {
  const excludeRunIdsByOriginal = new Map<string, Set<string>>();
  for (const r of runs) {
    const vars = (r.context as { vars?: Record<string, unknown> } | undefined)?.vars;
    const originalId = vars?.[SKIP_IF_BOOKED_RECOVERY_FOR_VAR];
    if (typeof originalId === "string" && originalId.length > 0) {
      const set = excludeRunIdsByOriginal.get(originalId) ?? new Set<string>();
      set.add(r.id);
      excludeRunIdsByOriginal.set(originalId, set);
    }
  }
  for (const [originalId, ids] of recoveryRunIdsByOriginal) {
    const set = excludeRunIdsByOriginal.get(originalId) ?? new Set<string>();
    for (const id of ids) set.add(id);
    excludeRunIdsByOriginal.set(originalId, set);
  }
  return excludeRunIdsByOriginal;
}

/**
 * The out-of-band duplicate guard: before planning any step, including
 * the run's first send, check whether the contact was already messaged
 * on the same channel since the original skip, from any source (a
 * hand-sent MCP text, an owner text, another flow), excluding the
 * original run's own sends and any earlier recovery's sends. Texts read
 * sms_outbound_log for the phone and its aliases; emails read outbound
 * email_log rows to the address. The check is by contact, not just by
 * phone: a text to any sibling number (another contact in the business
 * with the same email) holds the step too. Separately, when the plan's
 * number has no send or receive history at all but a sibling contact
 * with the same email does, the step is held as possible_wrong_number.
 * A step whose contact was already messaged is held as
 * already_sent_out_of_band unless the admin passes --allow-duplicate, or
 * names the plan with a repeatable --allow-duplicate-for
 * <runId>:<stepIndex>, which releases only that plan. A failed outbound
 * read holds the step fail-closed. Other step types (calls, comments)
 * have no outbound message log, so they are never held by this guard.
 * Memoized per run, channel, contact and skip time, so one contact's
 * steps cost one lookup per channel; sibling numbers are memoized per
 * email, and the wrong-number history checks per phone over all history.
 */
export async function applyOutOfBandDuplicateGuard(
  db: SupabaseClient,
  businessId: string,
  plans: RecoveryPlan[],
  opts: {
    /** Skip-row created_at per plan key "<originalRunId>:<stepIndex>": the window starts at the original skip. */
    skipCreatedAt: Map<string, string>;
    /** Original run created_at per run id, the fallback window start when a skip row has no time. */
    runCreatedAt: Map<string, string>;
    /** Recovery run ids per original run id: the scanned runs' marker vars, plus the named-run recovery-key read's ids for recovery runs outside the scan window. */
    excludeRunIdsByOriginal: Map<string, Set<string>>;
    /** Plan out-of-band duplicates anyway. */
    allowDuplicate?: boolean;
    /** Plan keys "<originalRunId>:<stepIndex>" released from the guard, one plan at a time; the global --allow-duplicate still releases everything. */
    allowDuplicateFor?: Set<string>;
  }
): Promise<{ plans: RecoveryPlan[]; held: OutOfBandDuplicateHeld[] }> {
  if (opts.allowDuplicate) return { plans, held: [] };
  const kept: RecoveryPlan[] = [];
  const held: OutOfBandDuplicateHeld[] = [];
  const textCache = new Map<string, { createdAt: string; source: string; body: string; toE164?: string } | null>();
  const emailCache = new Map<string, { createdAt: string; source: string; preview: string } | null>();
  const siblingCache = new Map<string, SiblingContactRow[]>();
  const inboundCache = new Map<string, string | null>();
  const allowDuplicateFor = opts.allowDuplicateFor ?? new Set<string>();
  for (const plan of plans) {
    const isText = SMS_STEP_TYPES.has(plan.step.type);
    const isEmail = EMAIL_STEP_TYPES.has(plan.step.type);
    if (!isText && !isEmail) {
      kept.push(plan);
      continue;
    }
    // A targeted override releases only this plan; every other plan is
    // still guarded, and the global --allow-duplicate still releases all.
    if (allowDuplicateFor.has(inboundReplyGuardPlanKey(plan.originalRunId, plan.step.index))) {
      kept.push(plan);
      continue;
    }
    const key = inboundReplyGuardPlanKey(plan.originalRunId, plan.step.index);
    const since = opts.skipCreatedAt.get(key) ?? opts.runCreatedAt.get(plan.originalRunId);
    if (!since) {
      held.push({
        plan,
        sentAt: null,
        source: "",
        preview: "",
        checkFailed: true,
        error: "original run has no recorded start time"
      });
      continue;
    }
    const exclude = new Set<string>([plan.originalRunId]);
    for (const id of opts.excludeRunIdsByOriginal.get(plan.originalRunId) ?? []) exclude.add(id);
    const excludeList = [...exclude];
    try {
      if (isText && plan.contact.phone) {
        const cacheKey = `${plan.originalRunId}|${plan.contact.phone}|${since}`;
        let sent: { createdAt: string; source: string; body: string; toE164?: string } | null;
        if (textCache.has(cacheKey)) {
          sent = textCache.get(cacheKey) ?? null;
        } else {
          sent = await fetchOutboundTextAt(db, businessId, plan.contact.phone, since, excludeList);
          textCache.set(cacheKey, sent);
        }
        if (sent) {
          held.push({
            plan,
            sentAt: sent.createdAt,
            source: sent.source,
            preview: sent.body.slice(0, 40),
            checkFailed: false
          });
          continue;
        }
        // By contact, not just by phone: a text to a sibling number (any
        // contact in the business with the same email) is the same
        // contact already messaged. The sibling's number is named in the
        // hold, so the admin can see which number got the text.
        const siblings = await siblingPhonesForPlan(db, businessId, plan, siblingCache);
        let siblingHeld = false;
        for (const siblingPhone of siblings) {
          const siblingCacheKey = `${plan.originalRunId}|${siblingPhone}|${since}`;
          let siblingSent: { createdAt: string; source: string; body: string; toE164?: string } | null;
          if (textCache.has(siblingCacheKey)) {
            siblingSent = textCache.get(siblingCacheKey) ?? null;
          } else {
            siblingSent = await fetchOutboundTextAt(db, businessId, siblingPhone, since, excludeList);
            textCache.set(siblingCacheKey, siblingSent);
          }
          if (siblingSent) {
            held.push({
              plan,
              sentAt: siblingSent.createdAt,
              source: siblingSent.source,
              preview: siblingSent.body.slice(0, 40),
              checkFailed: false,
              siblingPhone: siblingSent.toE164 ?? siblingPhone
            });
            siblingHeld = true;
            break;
          }
        }
        if (siblingHeld) continue;
        if (siblings.length > 0) {
          // Possible wrong number: the plan's number has no send or
          // receive history at all, but a sibling contact with the same
          // email does. The number may be a mistyped import; hold it
          // rather than texting a number nobody has ever used. Both
          // sides read all history, not just since the skip: the real
          // case is the right number's last reply weeks earlier, while
          // the plan's number was never used at all.
          const planOutboundKey = `${plan.originalRunId}|${plan.contact.phone}|${ALL_HISTORY_SINCE}`;
          let planOutbound: { createdAt: string; source: string; body: string; toE164?: string } | null;
          if (textCache.has(planOutboundKey)) {
            planOutbound = textCache.get(planOutboundKey) ?? null;
          } else {
            planOutbound = await fetchOutboundTextAt(db, businessId, plan.contact.phone, ALL_HISTORY_SINCE, excludeList);
            textCache.set(planOutboundKey, planOutbound);
          }
          const planInboundKey = `${plan.contact.phone}|${ALL_HISTORY_SINCE}`;
          let planInbound: string | null;
          if (inboundCache.has(planInboundKey)) {
            planInbound = inboundCache.get(planInboundKey) ?? null;
          } else {
            planInbound = await fetchInboundReplyAt(db, businessId, plan.contact.phone, ALL_HISTORY_SINCE);
            inboundCache.set(planInboundKey, planInbound);
          }
          if (!planOutbound && !planInbound) {
            for (const siblingPhone of siblings) {
              const siblingInboundKey = `${siblingPhone}|${ALL_HISTORY_SINCE}`;
              let siblingInbound: string | null;
              if (inboundCache.has(siblingInboundKey)) {
                siblingInbound = inboundCache.get(siblingInboundKey) ?? null;
              } else {
                siblingInbound = await fetchInboundReplyAt(db, businessId, siblingPhone, ALL_HISTORY_SINCE);
                inboundCache.set(siblingInboundKey, siblingInbound);
              }
              if (siblingInbound) {
                held.push({
                  plan,
                  sentAt: siblingInbound,
                  source: "",
                  preview: "",
                  checkFailed: false,
                  reason: "possible_wrong_number",
                  siblingPhone
                });
                siblingHeld = true;
                break;
              }
            }
            if (siblingHeld) continue;
          }
        }
      }
      if (isEmail && plan.contact.email) {
        const cacheKey = `${plan.originalRunId}|${plan.contact.email.toLowerCase()}|${since}`;
        let sent: { createdAt: string; source: string; preview: string } | null;
        if (emailCache.has(cacheKey)) {
          sent = emailCache.get(cacheKey) ?? null;
        } else {
          sent = await fetchOutboundEmailAt(db, businessId, plan.contact.email, since, excludeList);
          emailCache.set(cacheKey, sent);
        }
        if (sent) {
          held.push({
            plan,
            sentAt: sent.createdAt,
            source: sent.source,
            preview: sent.preview,
            checkFailed: false
          });
          continue;
        }
      }
      kept.push(plan);
    } catch (e) {
      held.push({
        plan,
        sentAt: null,
        source: "",
        preview: "",
        checkFailed: true,
        error: e instanceof Error ? e.message : String(e)
      });
    }
  }
  return { plans: kept, held };
}

/**
 * Sibling numbers for one plan's contact. The unfiltered per-email rows
 * are memoized per email, and each call filters out the plan's own phone
 * and its aliases: caching the filtered list would hand a later plan with
 * the same email a list that omits the first plan's number and can include
 * its own. Empty when the plan has no email.
 */
export async function siblingPhonesForPlan(
  db: SupabaseClient,
  businessId: string,
  plan: RecoveryPlan,
  cache: Map<string, SiblingContactRow[]>
): Promise<string[]> {
  const email = plan.contact.email.trim().toLowerCase();
  if (!email) return [];
  let rows = cache.get(email);
  if (rows === undefined) {
    rows = await fetchSiblingContactRows(db, businessId, plan.contact.email);
    cache.set(email, rows);
  }
  // The plan's own numbers: its phone plus every number on the contact row
  // that owns that phone, the row whose customer number is the plan phone
  // or whose aliases contain it. Everything else sharing the email is a
  // sibling of this plan.
  const own = new Set<string>([plan.contact.phone]);
  for (const row of rows) {
    const aliases = row.alias_e164s ?? [];
    if (row.customer_e164 === plan.contact.phone || aliases.includes(plan.contact.phone)) {
      if (row.customer_e164) own.add(row.customer_e164);
      for (const alias of aliases) own.add(alias);
    }
  }
  const phones = new Set<string>();
  for (const row of rows) {
    for (const n of [row.customer_e164, ...(row.alias_e164s ?? [])]) {
      if (typeof n !== "string" || !/^\+[0-9]{7,15}$/.test(n)) continue;
      if (own.has(n)) continue;
      phones.add(n);
    }
  }
  return [...phones];
}

/** Result of checking one owner's mailbox for a reply from one sender. */
export type ConnectionReplyCheck =
  | { found: true; receivedAt?: string }
  | { found: false }
  | { missing: true };

/** Check one owner's mailbox for a reply from one sender after a moment. Throws on a provider read error. */
export type FetchConnectionReply = (args: {
  db: SupabaseClient;
  businessId: string;
  connectionId: string;
  fromEmail: string;
  sinceIso: string;
}) => Promise<ConnectionReplyCheck>;

/**
 * The default per-connection reply check: reuse the email-fetch Gmail
 * and Outlook readers on the step's own connection, filtered to the
 * contact's address, after the run started. The import is dynamic so
 * unit tests that inject a mock never load email-fetch and its Next.js
 * graph. Only a missing connection or a non-email connection maps to
 * { missing: true }; a token or proxy failure (email_not_connected)
 * throws and is held, even with --allow-email-blind, because the mailbox
 * may hold a reply the script cannot see. An inconclusive scan (the
 * 25-message cap was hit with no match) also throws: the reply status
 * is unknown, never a clean miss. The reader scans at most 25 messages
 * after the run started, so a reply buried under more than 25 newer
 * messages in a busy mailbox can be missed; the text and email log
 * checks still catch visible replies.
 */
export async function fetchConnectionReply(args: {
  db: SupabaseClient;
  businessId: string;
  connectionId: string;
  fromEmail: string;
  sinceIso: string;
}): Promise<ConnectionReplyCheck> {
  const sinceMs = Date.parse(args.sinceIso);
  const lookbackMinutes = Number.isFinite(sinceMs)
    ? Math.max(1, Math.ceil((Date.now() - sinceMs) / 60_000))
    : 60;
  let result;
  try {
    const { findMatchingInboundEmail } = await import("../../src/lib/ai-flows/email-fetch");
    result = await findMatchingInboundEmail(
      {
        businessId: args.businessId,
        connectionId: args.connectionId,
        fromContains: args.fromEmail,
        bodyContains: [],
        lookbackMinutes
      },
      args.db,
      // Oneshot-only opt-ins: the worker's email_extract step uses the
      // defaults, so a live tenant flow is unaffected.
      { allFolders: true, providerSenderFilter: true, failOnMessageError: true }
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message === "connection_not_found" || message === "not_email_connection") {
      return { missing: true };
    }
    throw e;
  }
  if (!result.found) {
    if (result.unknown) {
      throw new Error(
        "mailbox reply check inconclusive: the 25-message scan reached its cap without a match, so a reply may be buried under newer mail"
      );
    }
    return { found: false };
  }
  return { found: true, ...(result.receivedAt ? { receivedAt: result.receivedAt } : {}) };
}

/**
 * Blind sources per plan, by run: a plan is blind when an earlier-index
 * owner-mailbox email step already sent for its run, either in the
 * original run (its step row is done, or pending, which counts as sent
 * fail-closed) or in an earlier recovery (its dedupe key exists). The
 * plan's own step type does not matter: a text step after an
 * owner-mailbox email is blind too, because the reply to that email is
 * invisible. A step planned in this same apply is not a source: it has
 * not sent yet, so no reply to it can exist. Returns the plan key to
 * the fromConnectionId(s) that make it blind.
 */
export function blindSourcesForPlans(
  plans: RecoveryPlan[],
  ownerEmailSteps: Array<{ index: number; connectionId: string }>,
  sentKeys: Set<string>,
  alreadyRecoveredKeys: Set<string>
): Map<string, string[]> {
  const blind = new Map<string, string[]>();
  for (const plan of plans) {
    const sources: string[] = [];
    for (const { index, connectionId } of ownerEmailSteps) {
      if (index >= plan.step.index) continue;
      if (
        alreadyRecoveredKeys.has(recoveryDedupeKey(plan.originalRunId, index)) ||
        sentKeys.has(`${plan.originalRunId}:${index}`)
      ) {
        sources.push(connectionId);
      }
    }
    const unique = [...new Set(sources)];
    if (unique.length > 0) {
      blind.set(inboundReplyGuardPlanKey(plan.originalRunId, plan.step.index), unique);
    }
  }
  return blind;
}

/**
 * Cross-apply state the guard needs so a step planned alone in a later
 * apply is still guarded. The script passes all of it; the defaults
 * degrade to the prior per-apply behavior (first plan per run unguarded,
 * no prior recovery, no blind steps) for callers that cannot know the
 * booked history.
 */
export type InboundReplyGuardOptions = {
  /** Dedupe keys of steps that already have a recovery run. A run with any key is a re-apply, so even its first planned step is guarded. */
  alreadyRecoveredKeys?: Set<string>;
  /** Lowest already-booked step index per original run. A plan is the run's first send only when its index equals this. */
  lowestBookedIndexByRun?: Map<string, number>;
  /** Plan keys "<originalRunId>:<stepIndex>" to the fromConnectionId(s) of the owner-mailbox emails that make the plan blind. A plan is blind when the original run, or an earlier recovery of it, sent an owner-mailbox email to the contact before this step. */
  blindSourcesByPlanKey?: Map<string, string[]>;
  /** Apply blind owner-mailbox email steps anyway, accepting that replies are unseen. A found reply still holds the step. */
  allowEmailBlind?: boolean;
  /** Per-connection mailbox check; defaults to fetchConnectionReply (the email-fetch readers on the step's own connection). */
  fetchConnectionReply?: FetchConnectionReply;
};

/** Plan key for the blind-email set: the original run and the step index. */
export function inboundReplyGuardPlanKey(originalRunId: string, stepIndex: number): string {
  return `${originalRunId}:${stepIndex}`;
}

/**
 * The inbound-reply guard: a step is replayed unguarded only when it is
 * the run's first already-booked send (first plan for the run in this
 * apply, no earlier recovery run for the run, and its index equal to the
 * run's lowest already-booked send). Every other step is guarded, across
 * applies: a contact who replied after the original run started, by text
 * (sms_inbound_jobs) or by email (email_log), is not replayed further.
 * The first send still goes out (it is the send they missed); later steps
 * are held, because a reply changes the picture and follow-ups that
 * presume silence would be wrong. A failed lookup holds the step
 * fail-closed, never a clean pass. A blind step (the run, or an earlier
 * recovery of it, sent an owner-mailbox email to the contact before this
 * step) is checked against the owner's own mailbox on that connection:
 * a reply there holds the step, a provider error holds it fail-closed,
 * and a missing connection holds it as email_reply_not_visible unless
 * --allow-email-blind is passed. A blind step whose contact has no email
 * cannot be checked at all and is held the same way. When the mailbox
 * check finds no reply, the step still goes through the text and email
 * log checks. Memoized per phone/email and run start, so one contact's
 * later steps cost one lookup per channel. Returns whether any plan's
 * mailbox could not be read, so the caller can warn about it.
 */
export async function applyInboundReplyGuard(
  db: SupabaseClient,
  businessId: string,
  plans: RecoveryPlan[],
  runCreatedAt: Map<string, string>,
  opts: InboundReplyGuardOptions = {}
): Promise<{ plans: RecoveryPlan[]; held: InboundReplyHeld[]; emailBlind: boolean }> {
  const kept: RecoveryPlan[] = [];
  const held: InboundReplyHeld[] = [];
  const seenForRun = new Set<string>();
  const replyCache = new Map<string, string | null>();
  const emailCache = new Map<string, string | null>();

  // Runs with a prior recovery run: every recovery run carries the marker
  // var __skip_if_booked_recovery_for naming the original, and its dedupe
  // key is skipifbooked-recovery:<runId>:<idx>, so any key for the run
  // proves a re-apply. A freed recovery run (key null, markers stripped)
  // leaves no key behind, so its step plans again, as before.
  const runsWithPriorRecovery = new Set<string>();
  for (const key of opts.alreadyRecoveredKeys ?? []) {
    if (!key.startsWith(RECOVERY_DEDUPE_KEY_PREFIX)) continue;
    const rest = key.slice(RECOVERY_DEDUPE_KEY_PREFIX.length);
    const runId = rest.slice(0, rest.lastIndexOf(":"));
    if (runId) runsWithPriorRecovery.add(runId);
  }

  // Owner-mailbox blindness, per plan: the blind sources are the
  // fromConnectionId(s) of the owner-mailbox emails the run (or an
  // earlier recovery of it) sent to the contact before this step. Each
  // blind plan is checked against its owner's mailbox on those
  // connections, memoized per connection, email and run start, so one
  // contact's later steps cost one mailbox read per connection.
  const blindSources = opts.blindSourcesByPlanKey ?? new Map<string, string[]>();
  const fetchReply = opts.fetchConnectionReply ?? fetchConnectionReply;
  const connectionReplyCache = new Map<string, ConnectionReplyCheck>();
  let emailBlind = false;
  // Sibling numbers per email, memoized: a reply from a sibling number
  // (another contact in the business with the same email) is the same
  // contact replying, so it holds a guarded step too.
  const siblingCache = new Map<string, SiblingContactRow[]>();

  for (const plan of plans) {
    const isFirstInApply = !seenForRun.has(plan.originalRunId);
    if (isFirstInApply) seenForRun.add(plan.originalRunId);
    const lowest = opts.lowestBookedIndexByRun?.get(plan.originalRunId);
    const isFirstSend =
      isFirstInApply &&
      !runsWithPriorRecovery.has(plan.originalRunId) &&
      (lowest === undefined || plan.step.index === lowest);
    if (isFirstSend) {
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
    try {
      // Blind to email replies: the run (or an earlier recovery of it)
      // sent an owner-mailbox email to the contact before this step, so
      // a reply would land in the owner's mailbox, never in email_log.
      // Check each blind source connection for a reply from the contact.
      // A match holds the step; a provider error throws and is held
      // fail-closed below; a missing connection (or no email to check)
      // holds the step as email_reply_not_visible unless the override
      // flag is passed.
      const sources = blindSources.get(inboundReplyGuardPlanKey(plan.originalRunId, plan.step.index));
      if (sources && sources.length > 0) {
        if (!plan.contact.email) {
          emailBlind = true;
          if (!opts.allowEmailBlind) {
            held.push({ plan, replyAt: null, checkFailed: false, emailBlind: true });
            continue;
          }
        } else {
          let foundReplyAt: string | null = null;
          let connectionMissing = false;
          for (const connectionId of sources) {
            const cacheKey = `${connectionId}|${plan.contact.email.toLowerCase()}|${since}`;
            let check: ConnectionReplyCheck;
            if (connectionReplyCache.has(cacheKey)) {
              check = connectionReplyCache.get(cacheKey) as ConnectionReplyCheck;
            } else {
              check = await fetchReply({
                db,
                businessId,
                connectionId,
                fromEmail: plan.contact.email,
                sinceIso: since
              });
              connectionReplyCache.set(cacheKey, check);
            }
            if ("missing" in check) {
              connectionMissing = true;
            } else if (check.found) {
              // A found reply without a timestamp still holds the step;
              // the run start is the earliest it could have arrived.
              const at = check.receivedAt ?? since;
              if (!foundReplyAt || at > foundReplyAt) foundReplyAt = at;
            }
          }
          if (foundReplyAt) {
            held.push({ plan, replyAt: foundReplyAt, checkFailed: false });
            continue;
          }
          if (connectionMissing) {
            emailBlind = true;
            if (!opts.allowEmailBlind) {
              held.push({ plan, replyAt: null, checkFailed: false, emailBlind: true });
              continue;
            }
          }
        }
      }
      if (plan.contact.phone) {
        const cacheKey = `${plan.contact.phone}|${since}`;
        let replyAt: string | null;
        if (replyCache.has(cacheKey)) {
          replyAt = replyCache.get(cacheKey) ?? null;
        } else {
          replyAt = await fetchInboundReplyAt(db, businessId, plan.contact.phone, since);
          replyCache.set(cacheKey, replyAt);
        }
        if (replyAt) {
          held.push({ plan, replyAt, checkFailed: false });
          continue;
        }
        // A reply from a sibling number is the same contact replying:
        // check every contact in the business with the same email.
        const siblings = await siblingPhonesForPlan(db, businessId, plan, siblingCache);
        let siblingReplied = false;
        for (const siblingPhone of siblings) {
          const siblingCacheKey = `${siblingPhone}|${since}`;
          let siblingReply: string | null;
          if (replyCache.has(siblingCacheKey)) {
            siblingReply = replyCache.get(siblingCacheKey) ?? null;
          } else {
            siblingReply = await fetchInboundReplyAt(db, businessId, siblingPhone, since);
            replyCache.set(siblingCacheKey, siblingReply);
          }
          if (siblingReply) {
            held.push({ plan, replyAt: siblingReply, checkFailed: false });
            siblingReplied = true;
            break;
          }
        }
        if (siblingReplied) continue;
      }
      if (plan.contact.email) {
        const emailKey = `${plan.contact.email.toLowerCase()}|${since}`;
        let replyAt: string | null;
        if (emailCache.has(emailKey)) {
          replyAt = emailCache.get(emailKey) ?? null;
        } else {
          replyAt = await fetchInboundEmailAt(db, businessId, plan.contact.email, since);
          emailCache.set(emailKey, replyAt);
        }
        if (replyAt) {
          held.push({ plan, replyAt, checkFailed: false });
          continue;
        }
      }
      kept.push(plan);
    } catch (e) {
      held.push({
        plan,
        replyAt: null,
        checkFailed: true,
        error: e instanceof Error ? e.message : String(e)
      });
    }
  }
  return { plans: kept, held, emailBlind };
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
  const allowEmailBlind = argv.includes("--allow-email-blind");
  const allowDuplicate = argv.includes("--allow-duplicate");
  const allowDuplicateFor = parseAllowDuplicateFor(argv);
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
    definition: {
      steps?: unknown[];
      timeWindow?: Record<string, unknown>;
      drip?: { intervalMinutes?: unknown } | null;
    } | null;
  } | null;
  if (!flow) {
    console.error(`No flow with id ${flowId}.`);
    return 2;
  }
  if (!flow.enabled) {
    console.error(`"${flow.name}" (${flow.id}) is DISABLED; enable it before recovering.`);
    return 2;
  }
  const dripRefusal = dripPacingRefusal(flow.definition?.drip ?? null, pacing);
  if (dripRefusal) {
    console.error(dripRefusal);
    return 2;
  }
  const businessId = flow.business_id;

  // A VPS business is refused right after the flow read that identifies
  // it, before any planning read: once a tenant reaches VPS mode,
  // contacts, email_log and sms_outbound_log move to the box, so the
  // central reads below would plan blind. The refusal cannot run before
  // the flow read: businessId comes from the flow row.
  let vpsRefusal: string | null;
  try {
    vpsRefusal = await refuseVpsBusiness(db, businessId);
  } catch (e) {
    console.error(`Business read failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  if (vpsRefusal) {
    console.error(vpsRefusal);
    return 2;
  }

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
  // are read; a malformed --run-id has no recovery key to find. The same
  // read collects those recovery runs' ids: they are outside the window,
  // so their marker vars never reach the exclusion map below, and without
  // their ids their own send would hold the next step as an out-of-band
  // duplicate.
  const recoveryRunIdsByOriginal = new Map<string, Set<string>>();
  for (const runId of validRunIds) {
    const { data: keyRows, error: keyErr } = await db
      .from("ai_flow_runs")
      .select("id,dedupe_key")
      .eq("flow_id", flowId)
      .like("dedupe_key", `${RECOVERY_DEDUPE_KEY_PREFIX}${runId}:%`);
    if (keyErr) {
      console.error(`Recovery key read failed for ${runId}: ${keyErr.message}`);
      return 1;
    }
    for (const row of (keyRows ?? []) as Array<{ id: string; dedupe_key: string | null }>) {
      if (typeof row.dedupe_key === "string") alreadyRecoveredKeys.add(row.dedupe_key);
      if (typeof row.id === "string") {
        const set = recoveryRunIdsByOriginal.get(runId) ?? new Set<string>();
        set.add(row.id);
        recoveryRunIdsByOriginal.set(runId, set);
      }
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
  // Lowest already-booked step index per run: the guard treats a plan as
  // the run's first send only when its index equals this, so a later step
  // planned alone in a re-apply is still guarded.
  const lowestBookedIndexByRun = new Map<string, number>();
  for (const [runId, rows] of stepRowsByRunId) {
    let lowest = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      if (row.step_index < lowest) lowest = row.step_index;
    }
    if (Number.isFinite(lowest)) lowestBookedIndexByRun.set(runId, lowest);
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

  // Out-of-band duplicate guard, then the inbound-reply guard, before
  // the pre-screen and the print. The duplicate guard runs first: a
  // contact already messaged on the same channel since the original skip
  // is not messaged again, even for the run's first send. The reply
  // guard then holds later steps when the contact replied after the
  // original run started. Held steps are reported as skipped, with a
  // detail line naming the send time, the reply time, the lookup
  // failure, or the blindness below.
  const runCreatedAt = new Map<string, string>();
  for (const r of runs) {
    if (typeof r.created_at === "string" && r.created_at.length > 0) {
      runCreatedAt.set(r.id, r.created_at);
    }
  }
  const skipCreatedAt = new Map<string, string>();
  for (const row of stepRows) {
    if (typeof row.created_at === "string" && row.created_at.length > 0) {
      skipCreatedAt.set(inboundReplyGuardPlanKey(row.run_id, row.step_index), row.created_at);
    }
  }
  const excludeRunIdsByOriginal = buildExcludeRunIdsByOriginal(runs, recoveryRunIdsByOriginal);
  // Blind by run: a plan is blind when an earlier-index owner-mailbox
  // email step already sent for its run, in the original run or an
  // earlier recovery, whatever type this step is.
  const ownerEmailSteps = flatSteps
    .map((f, index) => ({ index, step: f.step }))
    .filter(({ step }) => step.type === "send_email" && stepSendsAsOwner(step))
    .map(({ index, step }) => ({
      index,
      connectionId: (step as { fromConnectionId?: string }).fromConnectionId ?? ""
    }))
    .filter(({ connectionId }) => connectionId.length > 0);
  let blindSourcesByPlanKey = new Map<string, string[]>();
  if (ownerEmailSteps.length > 0 && plans.length > 0) {
    let sentRows: Array<{ run_id: string; step_index: number; status: string }>;
    try {
      sentRows = await fetchSentStepRows(
        db,
        [...new Set(plans.map((p) => p.originalRunId))],
        ownerEmailSteps.map((s) => s.index)
      );
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      return 1;
    }
    const sentKeys = new Set<string>();
    for (const row of sentRows) {
      if (row.status === "done" || row.status === "pending") {
        sentKeys.add(`${row.run_id}:${row.step_index}`);
      }
    }
    blindSourcesByPlanKey = blindSourcesForPlans(plans, ownerEmailSteps, sentKeys, alreadyRecoveredKeys);
  }
  const duplicated = await applyOutOfBandDuplicateGuard(db, businessId, plans, {
    skipCreatedAt,
    runCreatedAt,
    excludeRunIdsByOriginal,
    allowDuplicate,
    allowDuplicateFor
  });
  plans = duplicated.plans;
  const duplicateHeld = duplicated.held;
  for (const held of duplicateHeld) {
    skipped.push({
      runId: held.plan.originalRunId,
      reason: held.checkFailed
        ? "reply_check_failed"
        : held.reason === "possible_wrong_number"
          ? "possible_wrong_number"
          : "already_sent_out_of_band",
      stepIndex: held.plan.step.index
    });
  }
  const guarded = await applyInboundReplyGuard(db, businessId, plans, runCreatedAt, {
    alreadyRecoveredKeys,
    lowestBookedIndexByRun,
    blindSourcesByPlanKey,
    allowEmailBlind
  });
  plans = guarded.plans;
  const replyHeld = guarded.held;
  for (const held of replyHeld) {
    skipped.push({
      runId: held.plan.originalRunId,
      reason: held.checkFailed
        ? "reply_check_failed"
        : held.emailBlind
          ? "email_reply_not_visible"
          : "inbound_reply_after_run_start",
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
    const ownerPlans = emailPlans.filter((p) =>
      stepSendsAsOwner(flatSteps[p.step.index]?.step)
    );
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
  for (const held of duplicateHeld) {
    if (held.checkFailed) {
      console.log(
        `Held run ${held.plan.originalRunId} step ${held.plan.step.index}: the outbound-duplicate check failed (${held.error}); not replayed.`
      );
    } else if (held.reason === "possible_wrong_number") {
      console.log(
        `Held run ${held.plan.originalRunId} step ${held.plan.step.index}: possible wrong number: the plan's number has no send or receive history, but sibling contact ${held.siblingPhone} (same email) replied at ${held.sentAt}; not replayed.`
      );
    } else {
      console.log(
        `Held run ${held.plan.originalRunId} step ${held.plan.step.index}: already sent out of band at ${held.sentAt} via ${held.source} ("${held.preview}")${held.siblingPhone ? ` to sibling ${held.siblingPhone}` : ""}; not replayed unless --allow-duplicate is passed.`
      );
    }
  }
  for (const held of replyHeld) {
    if (held.emailBlind) {
      console.log(
        `Held run ${held.plan.originalRunId} step ${held.plan.step.index}: email replies are not visible (the owner's mailbox could not be read); not replayed unless --allow-email-blind is passed.`
      );
    } else if (held.checkFailed) {
      console.log(
        `Held run ${held.plan.originalRunId} step ${held.plan.step.index}: the inbound-reply check failed (${held.error}); not replayed.`
      );
    } else {
      console.log(
        `Held run ${held.plan.originalRunId} step ${held.plan.step.index}: ${describeRecoveryContact(held.plan.contact)} replied at ${held.replyAt}; not replayed.`
      );
    }
  }
  if (guarded.emailBlind) {
    console.log(
      "WARNING: email replies are not visible for this business (an owner-mailbox connection could not be read); later steps are held unless --allow-email-blind is passed."
    );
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
