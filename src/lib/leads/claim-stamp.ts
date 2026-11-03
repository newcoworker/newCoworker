/**
 * THE claim-timestamp convention, dashboard side.
 *
 * A lead claim can land four ways: a teammate's "1" consumed by the SMS
 * webhook and finalized by the worker, the worker's auto-assign and
 * owner-assign hard assignments, a "1" against an unowned-lead ALERT
 * (unowned_lead_alerts row, which carries its own claimed_at column), and,
 * soon, a Claim button on the dashboard. The first three stamp WHEN the
 * claim happened at the moment they stamp WHO: the worker writes
 * `context.routing.claimed_at_ms` (epoch ms, defined in
 * supabase/functions/_shared/ai_flows/routing.ts) next to `claimed_by`, and
 * the alert path writes its row's `claimed_at`. Employee-performance
 * analytics read run rows, so the run-side stamp lives in the routing
 * context JSON precisely where those reads already happen, no schema churn.
 *
 * This module is the dashboard's writer for that convention:
 * `stampLeadClaimOnRun` finds the lead's newest routed run and stamps
 * claimed_by / claimed_name / claimed_at_ms there, so a dashboard claim
 * shows up in the same analytics as a texted "1".
 *
 * Scope, stated plainly: this is BOOKKEEPING ONLY. It does not assign
 * contact ownership, does not resume or finalize the run, and sends nobody
 * a notification; the caller (the claim API route) owns those. It also
 * never throws: losing the analytics stamp must not fail a claim that
 * already changed ownership, so every failure path degrades to
 * `{ stamped: false }` with a console.error.
 *
 * Naming trap, worth one line: `ai_flow_runs.claimed_at` (the COLUMN) is the
 * worker's queue lease and has nothing to do with lead claims. The lead
 * claim's timestamp is `context.routing.claimed_at_ms`.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { isLeadE164, taskLeadPhone } from "@/lib/ai-flows/tasks";
import {
  parseRouting,
  routingOfContext,
  type OfferRouting
} from "../../../supabase/functions/_shared/ai_flows/routing";
import { proseClaimBlockedBySettledFallback } from "../../../supabase/functions/_shared/ai_flows/owner_fallback_ack";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Newest candidate runs scanned for the lead (PostgREST cap respected). */
export const CLAIM_STAMP_RUN_SCAN_LIMIT = 20;

/**
 * Pure: the routing object with the claim recorded, a shallow copy (the
 * source is never mutated, matching the webhook's parse-mutate-persist
 * pattern). Also the single place the field set "a claim" means is written
 * down for src/lib callers: who, their roster name when known, and when.
 */
export function stampRoutingClaim(
  routing: OfferRouting,
  claim: { claimedByE164: string; claimedByName?: string | null; atMs: number }
): OfferRouting {
  const next: OfferRouting = { ...routing };
  next.claimed_by = claim.claimedByE164;
  if (claim.claimedByName?.trim()) next.claimed_name = claim.claimedByName.trim();
  next.claimed_at_ms = claim.atMs;
  return next;
}

export type LeadClaimStampResult = {
  /** True when the run row now carries this claim (including "already did"). */
  stamped: boolean;
  /** The run the stamp targeted, null when no routed run matched the lead. */
  runId: string | null;
};

type CandidateRow = {
  id: string;
  context: Record<string, unknown> | null;
  revision: number;
  status?: string;
  updated_at?: string;
};

/**
 * Stamp a dashboard-made claim onto the lead's routed run, so analytics see
 * it exactly like a texted "1".
 *
 * The NEWEST run whose lead is `leadE164` and whose context carries a
 * routing object decides the outcome:
 *   - unclaimed: stamp claimed_by / claimed_name / claimed_at_ms
 *     (revision-CAS write, first writer wins; a lost race is reported, not
 *     retried, because the winner already recorded a truthful claim),
 *   - already claimed by THIS teammate: report stamped without moving the
 *     clock (an existing claimed_at_ms is somebody's real claim moment); a
 *     legacy self-claim missing the stamp gets one, dated now,
 *   - already claimed by somebody else: report un-stamped, the caller's
 *     ownership gate is what refuses the claim itself.
 *
 * No routed run at all is normal (the lead may never have been routed) and
 * reports `{ stamped: false, runId: null }`.
 */
export async function stampLeadClaimOnRun(
  db: SupabaseClient | undefined,
  args: {
    businessId: string;
    leadE164: string;
    claimedByE164: string;
    claimedByName?: string | null;
    nowMs?: number;
  }
): Promise<LeadClaimStampResult> {
  const lead = args.leadE164.trim();
  const claimer = args.claimedByE164.trim();
  if (!isLeadE164(lead) || !isLeadE164(claimer)) {
    return { stamped: false, runId: null };
  }
  try {
    const client = db ?? (await createSupabaseServiceClient());
    // E.164 values are strictly `+digits` (validated above), so they are safe
    // inside the PostgREST or() filter string, same reasoning as the tasks
    // route's contact lookup. The two JSON paths are the two places
    // taskLeadPhone reads.
    const { data, error } = await client
      .from("ai_flow_runs")
      .select("id, context, revision")
      .eq("business_id", args.businessId)
      .not("context->routing", "is", null)
      .or(`context->vars->>lead_phone.eq.${lead},context->trigger->>from.eq.${lead}`)
      .order("updated_at", { ascending: false })
      .limit(CLAIM_STAMP_RUN_SCAN_LIMIT);
    if (error) {
      console.error("stampLeadClaimOnRun read", error);
      return { stamped: false, runId: null };
    }
    // The or() above matches trigger.from even when an extracted lead_phone
    // names somebody ELSE (ownership never binds to the sender), so re-derive
    // the lead the way every reader does and keep only true matches.
    const candidate = ((data ?? []) as CandidateRow[]).find(
      (row) =>
        row.context !== null &&
        taskLeadPhone(row.context) === lead &&
        routingOfContext(row.context) !== null
    );
    if (!candidate) return { stamped: false, runId: null };
    // Non-null by the find predicate above.
    const context = candidate.context as Record<string, unknown>;

    const routing = parseRouting(context.routing);
    if (routing.claimed_by && routing.claimed_by !== claimer) {
      return { stamped: false, runId: candidate.id };
    }
    if (routing.claimed_by === claimer && typeof routing.claimed_at_ms === "number") {
      return { stamped: true, runId: candidate.id };
    }

    const nextContext = {
      ...context,
      routing: stampRoutingClaim(routing, {
        claimedByE164: claimer,
        claimedByName: args.claimedByName,
        atMs: args.nowMs ?? Date.now()
      })
    };
    // Revision-CAS, the runs table's concurrency gate (trigger-bumped on
    // every update): if the webhook or worker wrote between our read and
    // this write, zero rows match and their claim stands.
    const { data: written, error: writeError } = await client
      .from("ai_flow_runs")
      .update({ context: nextContext, updated_at: new Date().toISOString() })
      .eq("id", candidate.id)
      .eq("business_id", args.businessId)
      .eq("revision", candidate.revision)
      .select("id");
    if (writeError) {
      console.error("stampLeadClaimOnRun write", writeError);
      return { stamped: false, runId: candidate.id };
    }
    return { stamped: (written ?? []).length > 0, runId: candidate.id };
  } catch (e) {
    console.error("stampLeadClaimOnRun threw", e);
    return { stamped: false, runId: null };
  }
}

/** Run statuses after which the worker will never act on the run again. */
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(["done", "failed", "canceled"]);

/**
 * How long a fallback settlement still constrains prose claims. Mirrors
 * the stale-offer window the SMS webhook honors for late "1" replies
 * (LATE_CLAIM_WINDOW_MS in telnyx-sms-inbound) and the warm-call 24-hour
 * claim window: inside it, a settlement may still be finalized or acked,
 * so it blocks; past it, the settlement is history.
 */
const LEAD_RUN_SETTLEMENT_FRESH_MS = 24 * 60 * 60 * 1000;

/**
 * True when an owner's "1" after owner fallback already settled this lead's
 * still-live run for somebody else. The contact write must not run. A
 * read failure does not block the claim, and neither does a settlement
 * whose cycle is over: a terminal run whose settlement is past the
 * stale-offer window is history, and the contact ownership gate owns
 * later claims for that lead. step_index alone cannot carry this: the
 * worker also deletes it on warm-call and owner-direct paths, and the
 * fallback ack stamps claimed_by without restoring it.
 */
export async function leadRunBlocksProseClaim(
  db: SupabaseClient | undefined,
  args: {
    businessId: string;
    leadE164: string;
    assigneeE164: string;
    /** Test seam; production defaults to now. */
    nowMs?: number;
  }
): Promise<{ blocked: boolean; ownerName: string | null }> {
  const open = { blocked: false, ownerName: null as string | null };
  const lead = args.leadE164.trim();
  const assignee = args.assigneeE164.trim();
  if (!isLeadE164(lead) || !isLeadE164(assignee)) return open;
  try {
    const client = db ?? (await createSupabaseServiceClient());
    const { data, error } = await client
      .from("ai_flow_runs")
      .select("id, status, updated_at, context")
      .eq("business_id", args.businessId)
      .not("context->routing", "is", null)
      .or(`context->vars->>lead_phone.eq.${lead},context->trigger->>from.eq.${lead}`)
      .order("updated_at", { ascending: false })
      .limit(CLAIM_STAMP_RUN_SCAN_LIMIT);
    if (error) return open;
    const candidate = ((data ?? []) as CandidateRow[]).find(
      (row) => row.context !== null && taskLeadPhone(row.context) === lead
    );
    if (!candidate?.context) return open;
    const routing = routingOfContext(candidate.context);
    if (!routing || !proseClaimBlockedBySettledFallback(routing, assignee)) return open;
    // Live while the run itself is not terminal, or while the settlement
    // is fresh enough that a finalization or stale-offer ack may still be
    // in flight. A terminal run past the window is history. An unknown
    // status fails closed: it keeps blocking, so a row the query could
    // not describe never silently unblocks a live settlement.
    const terminal = TERMINAL_RUN_STATUSES.has(candidate.status ?? "");
    const claimedAt = routing.claimed_at_ms;
    let settledAt: number | null = null;
    if (typeof claimedAt === "number" && Number.isFinite(claimedAt)) {
      settledAt = claimedAt;
    } else if (typeof candidate.updated_at === "string") {
      const parsed = Date.parse(candidate.updated_at);
      if (Number.isFinite(parsed)) settledAt = parsed;
    }
    const nowMs = args.nowMs ?? Date.now();
    const fresh =
      settledAt !== null && nowMs - settledAt <= LEAD_RUN_SETTLEMENT_FRESH_MS;
    if (terminal && !fresh) return open;
    const name = (routing.claimed_name ?? "").trim();
    return { blocked: true, ownerName: name || null };
  } catch {
    return open;
  }
}
