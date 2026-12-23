/**
 * Backstop for flow-suppressed inbound SMS: never silently swallow a
 * customer or lead text with zero reply and zero team alert.
 *
 * When a suppressing AiFlow owns the turn, the webhook records the owning
 * run ids on the job (suppressing_run_ids) and stamps the decision final.
 * The owning run is then responsible for replying to the lead or notifying
 * or routing the team. Runs fail, park, get canceled, or finish without a
 * send step, and before this sweep that text simply vanished.
 *
 * The sms-inbound-worker runs this sweep on every tick. For each suppressed
 * job past the grace window it checks the evidence:
 *
 *   - an sms_outbound_log row from an owning run to the lead (lead replied);
 *   - an sms_outbound_log row from an owning run to anyone else, an agent
 *     offer or owner notify (team routed);
 *   - a delivered notifications row stamped with this job id (team
 *     alerted, including a prior backstop alert). A notification stamped
 *     only with an owning run id does not count: a reused run can notify
 *     about other work after this text arrived.
 *
 * Evidence means handled: stamp suppressed_backstop_at and move on, an
 * intentional suppression that already replied or alerted is unaffected.
 * No evidence while an owning run is still nonterminal means wait, up to
 * the max wait: a queued or parked run may still act. A run parked for a
 * scheduled retry or sleep (status queued, earliest_claim_at in the
 * future, often hours out for quiet hours) is handling the text, so the
 * max wait runs from the later of the suppress decision and the latest
 * scheduled resume of an owning run: the run gets a full handling
 * window after it wakes, and a long park never pages the owner early.
 * The claim that wakes it clears earliest_claim_at, so the window runs
 * from park_resume_at, the durable copy of the scheduled resume a
 * trigger stamps when the park is set and nothing clears afterwards.
 * claimed_at and updated_at deliberately do not anchor anything:
 * ordinary row writes and repeated re-claims refresh both, so a stuck
 * run could postpone its timeout alert indefinitely. Only a new
 * scheduled park moves the boundary, and a stuck run still times out
 * one max wait after its last scheduled resume.
 * A waiting row is
 * stamped with a recheck time and leaves the candidate window until then,
 * so the oldest waiting rows cannot starve newer suppressed texts out of
 * the bounded sweep. No evidence after that (terminal, missing, or
 * timed-out runs, or no owner recorded at all on a fallback-closed row)
 * means alert the team with the lead's message.
 * A team alert is chosen over releasing a default coworker reply: a late
 * automated reply can double-text if the flow acts after all, while a
 * human with the lead's exact words can always decide.
 *
 * The marker is claimed before the alert so concurrent sweeps cannot both
 * page. A failed alert releases the claim, so the next sweep retries.
 * Telemetry sms_suppressed_unhandled_backstop records every alert sent.
 *
 * IO is injected (the _shared convention): the worker owns the queries,
 * residency routing, and the notifications POST, this module owns the
 * decision and the sweep order, so both are unit-tested at 100%.
 */

/** Grace after the suppress decision before the sweep judges a row. */
export const SMS_SUPPRESSED_BACKSTOP_GRACE_MS = 15 * 60_000;

/** Longest a nonterminal owning run can hold off the team alert, measured
 * from the latest of the suppress decision and its scheduled resume. */
export const SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS = 60 * 60_000;

/** How often a row waiting on an active owning run is re-examined. */
export const SMS_SUPPRESSED_BACKSTOP_RECHECK_MS = 5 * 60_000;

/** coworker_logs-shaped task_type routed through the notifications function. */
export const SMS_SUPPRESSED_BACKSTOP_TASK_TYPE = "sms_suppressed_unhandled";

/** Telemetry event recorded for every backstop team alert sent. */
export const SMS_SUPPRESSED_BACKSTOP_TELEMETRY = "sms_suppressed_unhandled_backstop";

/** Run statuses that may still reply or route, so the sweep waits. */
export const SMS_SUPPRESSED_BACKSTOP_ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "awaiting_approval",
  "awaiting_agent",
  "awaiting_reply",
  "awaiting_call"
]);

export type SuppressedSmsCandidate = {
  id: string;
  businessId: string;
  customerE164: string | null;
  /** The lead's inbound text, carried into the team alert. */
  inboundText: string;
  createdAt: string;
  replyDecisionFinalAt: string | null;
  /**
   * Owning runs. Null means suppression was not a flow decision; such a
   * row is only a candidate when the decision never went final (the
   * 60 second fallback claim closed it suppressed).
   */
  suppressingRunIds: string[] | null;
  status: string;
  lastError: string | null;
  /**
   * False on a row closed suppressed after the webhook had already
   * unsuppressed it (the decision said reply, the close said suppressed).
   * That residue is a candidate even with a final decision and no owner.
   */
  suppressReply: boolean;
};

export type SuppressedSmsRunEvidence = {
  status: string;
  /**
   * Scheduled resume (ai_flow_runs.earliest_claim_at) for a queued run
   * parked by sleep, quiet hours, or a scheduled retry. Null when the
   * run is claimable now or the schedule is unknown.
   */
  earliestClaimAt: string | null;
  /**
   * Durable scheduled-resume boundary (ai_flow_runs.park_resume_at): a
   * trigger copies earliest_claim_at here when a park sets it, and the
   * claim that wakes the run does not clear it. This, not claimed_at
   * or updated_at, anchors the post-wake handling window, so repeated
   * writes or re-claims on a stuck run cannot move the deadline. Null
   * when the run was never parked for a scheduled resume.
   */
  parkResumeAt?: string | null;
};

export type SuppressedSmsEvidence = {
  /** An owning run sent an SMS to the lead after this text arrived. */
  leadReplied: boolean;
  /** The team was notified or routed for this text or an owning run. */
  teamAlerted: boolean;
  /** Owning runs that still exist, with their scheduled resumes. */
  runs: readonly SuppressedSmsRunEvidence[];
};

export type SuppressedSmsBackstopDecision = {
  action: "wait" | "handled" | "alert";
  reason:
    | "lead_replied"
    | "team_alerted"
    | "grace"
    | "run_active"
    | "run_terminal"
    | "run_active_timeout"
    | "no_owner_recorded";
};

/**
 * Whether a row is the sweep's business at all: a flow-suppressed job the
 * worker closed (done, suppressed_by_ai_flow) or has not claimed yet
 * (pending), where either a flow decision recorded its owners or the
 * decision never went final. Terminal-by-design suppressions (Safe Mode,
 * duplicate, explicit stop: final decision, no owner array, suppress_reply
 * still true) are excluded. A closed row whose suppress_reply is false is
 * unsuppress-race residue (the webhook decided reply, the worker still
 * closed it suppressed) and is always a candidate: nobody owns that text.
 */
export function isSuppressedBackstopCandidate(candidate: SuppressedSmsCandidate): boolean {
  const closedSuppressed =
    candidate.status === "done" && candidate.lastError === "suppressed_by_ai_flow";
  if (!closedSuppressed && candidate.status !== "pending") return false;
  if (closedSuppressed && !candidate.suppressReply) return true;
  return candidate.suppressingRunIds !== null || candidate.replyDecisionFinalAt === null;
}

/**
 * When a nonterminal owning run stops holding off the team alert: the max
 * wait after the latest of the suppress decision and each nonterminal
 * owning run's scheduled resumes. A future scheduled resume (sleep or
 * quiet-hours park) therefore waits without alerting, and the run
 * still gets a full handling window once it wakes: park_resume_at
 * survives the claim clearing earliest_claim_at and any later
 * awaiting_* park, so neither transition drops the deadline back to
 * decision plus max wait and pages the owner right after a long park.
 * Only queued runs carry a live schedule that counts, and only a park
 * stamps park_resume_at: error retries re-queue with no future
 * earliest_claim_at and stay under the plain max wait. claimed_at and
 * updated_at never count, so repeated writes or re-claims on a stuck
 * run cannot push the deadline forward; the timeout fires one max
 * wait after its last scheduled resume. A terminal run never extends
 * anything. Unparseable run anchors are
 * ignored; an unparseable decision anchor yields NaN, which never waits:
 * silence is the failure this sweep exists to prevent.
 */
function suppressedSmsBackstopActiveDeadlineMs(
  candidate: SuppressedSmsCandidate,
  evidence: SuppressedSmsEvidence
): number {
  let baseMs = Date.parse(candidate.replyDecisionFinalAt ?? candidate.createdAt);
  for (const run of evidence.runs) {
    if (!SMS_SUPPRESSED_BACKSTOP_ACTIVE_RUN_STATUSES.has(run.status)) continue;
    const anchors = [
      run.status === "queued" ? run.earliestClaimAt : null,
      run.parkResumeAt
    ];
    for (const anchor of anchors) {
      if (!anchor) continue;
      const anchorMs = Date.parse(anchor);
      if (Number.isFinite(anchorMs) && anchorMs > baseMs) baseMs = anchorMs;
    }
  }
  return baseMs + SMS_SUPPRESSED_BACKSTOP_MAX_WAIT_MS;
}

/**
 * When a waiting row should re-enter the candidate window. Grace waits
 * recheck the moment grace ends; active-run waits poll on the recheck
 * interval, capped at the active deadline so the timeout alert is never
 * delayed past it. The deadline may sit past decision plus max wait when
 * a run is parked for a scheduled resume; the periodic poll still bounds
 * each wait, so parked rows cannot starve newer suppressed texts. Only
 * called for wait decisions, whose anchor always parses (an unparseable
 * anchor ages as infinity and alerts instead).
 */
export function suppressedSmsBackstopRecheckAtMs(
  candidate: SuppressedSmsCandidate,
  decision: SuppressedSmsBackstopDecision,
  evidence: SuppressedSmsEvidence,
  nowMs: number
): number {
  const anchorMs = Date.parse(candidate.replyDecisionFinalAt ?? candidate.createdAt);
  if (decision.reason === "grace") return anchorMs + SMS_SUPPRESSED_BACKSTOP_GRACE_MS;
  return Math.min(
    nowMs + SMS_SUPPRESSED_BACKSTOP_RECHECK_MS,
    suppressedSmsBackstopActiveDeadlineMs(candidate, evidence)
  );
}

/**
 * Pure decision for one candidate. Age is measured from the decision stamp
 * when there is one, else from insert (a fallback-closed row). An
 * unparseable stamp ages as infinity, which alerts: silence is the failure
 * this sweep exists to prevent, a stray alert is not.
 */
export function decideSuppressedSmsBackstop(
  candidate: SuppressedSmsCandidate,
  evidence: SuppressedSmsEvidence,
  nowMs: number
): SuppressedSmsBackstopDecision {
  if (evidence.leadReplied) return { action: "handled", reason: "lead_replied" };
  if (evidence.teamAlerted) return { action: "handled", reason: "team_alerted" };

  const anchorMs = Date.parse(candidate.replyDecisionFinalAt ?? candidate.createdAt);
  const ageMs = nowMs - anchorMs;
  if (ageMs < SMS_SUPPRESSED_BACKSTOP_GRACE_MS) return { action: "wait", reason: "grace" };

  const runActive = evidence.runs.some((run) =>
    SMS_SUPPRESSED_BACKSTOP_ACTIVE_RUN_STATUSES.has(run.status)
  );
  if (runActive && nowMs < suppressedSmsBackstopActiveDeadlineMs(candidate, evidence)) {
    return { action: "wait", reason: "run_active" };
  }
  if (runActive) return { action: "alert", reason: "run_active_timeout" };
  if (!candidate.suppressingRunIds || candidate.suppressingRunIds.length === 0) {
    return { action: "alert", reason: "no_owner_recorded" };
  }
  return { action: "alert", reason: "run_terminal" };
}

export type SuppressedSmsBackstopDeps = {
  listCandidates: () => Promise<SuppressedSmsCandidate[]>;
  loadEvidence: (candidate: SuppressedSmsCandidate) => Promise<SuppressedSmsEvidence>;
  /**
   * Stamp suppressed_backstop_at if it is still null. True when this sweep
   * won the claim, false when another sweep already handled the row.
   */
  claimMarker: (candidate: SuppressedSmsCandidate, claimedAtIso: string) => Promise<boolean>;
  /** Undo a marker claim after a failed alert, so the next sweep retries. */
  releaseMarker: (candidate: SuppressedSmsCandidate, claimedAtIso: string) => Promise<void>;
  /**
   * Stamp the recheck time on a waiting row so it leaves the bounded
   * candidate window until then and cannot starve newer rows.
   */
  markWaiting: (candidate: SuppressedSmsCandidate, recheckAtIso: string) => Promise<void>;
  /** Page the team with the lead's message. True only when delivered. */
  sendTeamAlert: (
    candidate: SuppressedSmsCandidate,
    decision: SuppressedSmsBackstopDecision
  ) => Promise<boolean>;
  recordTelemetry: (eventType: string, payload: Record<string, unknown>) => Promise<void>;
  nowMs?: number;
};

export type SuppressedSmsBackstopSummary = {
  checked: number;
  handled: number;
  alerted: number;
  waiting: number;
  skipped: number;
  failed: number;
};

/**
 * One sweep pass. Never throws: a listing failure is a failed pass, and a
 * per-row failure (evidence, marker, alert) never stops the rows behind
 * it or the worker tick that called the sweep.
 */
export async function sweepSuppressedSmsBackstop(
  deps: SuppressedSmsBackstopDeps
): Promise<SuppressedSmsBackstopSummary> {
  const summary: SuppressedSmsBackstopSummary = {
    checked: 0,
    handled: 0,
    alerted: 0,
    waiting: 0,
    skipped: 0,
    failed: 0
  };
  const nowMs = deps.nowMs ?? Date.now();

  let candidates: SuppressedSmsCandidate[];
  try {
    candidates = await deps.listCandidates();
  } catch (e) {
    console.error("sms suppressed backstop list", e);
    summary.failed += 1;
    return summary;
  }

  for (const candidate of candidates) {
    summary.checked += 1;
    if (!isSuppressedBackstopCandidate(candidate)) {
      summary.skipped += 1;
      continue;
    }

    let evidence: SuppressedSmsEvidence;
    try {
      evidence = await deps.loadEvidence(candidate);
    } catch (e) {
      // Unknown evidence alerts rather than swallows. The decision still
      // honors the grace window, so a transient read failure right after
      // suppression does not page anyone.
      console.error("sms suppressed backstop evidence", candidate.id, e);
      evidence = { leadReplied: false, teamAlerted: false, runs: [] };
    }

    const decision = decideSuppressedSmsBackstop(candidate, evidence, nowMs);
    if (decision.action === "wait") {
      summary.waiting += 1;
      try {
        await deps.markWaiting(
          candidate,
          new Date(suppressedSmsBackstopRecheckAtMs(candidate, decision, evidence, nowMs)).toISOString()
        );
      } catch (e) {
        // The row stays in the window and is re-examined next sweep, the
        // pre-recheck behavior. Counted, never fatal to the rows behind it.
        console.error("sms suppressed backstop recheck stamp", candidate.id, e);
        summary.failed += 1;
      }
      continue;
    }

    const claimedAtIso = new Date(nowMs).toISOString();
    let claimed: boolean;
    try {
      claimed = await deps.claimMarker(candidate, claimedAtIso);
    } catch (e) {
      console.error("sms suppressed backstop marker claim", candidate.id, e);
      summary.failed += 1;
      continue;
    }
    if (!claimed) {
      summary.skipped += 1;
      continue;
    }

    if (decision.action === "handled") {
      summary.handled += 1;
      continue;
    }

    let delivered = false;
    try {
      delivered = await deps.sendTeamAlert(candidate, decision);
    } catch (e) {
      console.error("sms suppressed backstop alert", candidate.id, e);
    }
    if (!delivered) {
      try {
        await deps.releaseMarker(candidate, claimedAtIso);
      } catch (e) {
        console.error("sms suppressed backstop marker release", candidate.id, e);
      }
      summary.failed += 1;
      continue;
    }

    summary.alerted += 1;
    await deps.recordTelemetry(SMS_SUPPRESSED_BACKSTOP_TELEMETRY, {
      business_id: candidate.businessId,
      job_id: candidate.id,
      customer_e164: candidate.customerE164,
      suppressing_run_ids: candidate.suppressingRunIds ?? [],
      reason: decision.reason
    });
  }

  return summary;
}
