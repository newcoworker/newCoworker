/**
 * Backstop for flow-suppressed inbound SMS: never silently swallow a
 * customer or lead text with zero reply and zero team alert.
 *
 * When a suppressing AiFlow owns the turn, the webhook records the owning
 * run ids on the job (suppressing_run_ids) and stamps the decision final.
 * The owning run is then responsible for replying to the lead or notifying
 * or routing the team. Runs fail, park, or get canceled, and before this
 * sweep that text simply vanished. A run that completes normally is
 * handled even when it sends nothing, once no owning run is still
 * active or parked: a designed early end or skip has already decided
 * there is nothing to reply to or route, but a still-active sibling
 * owner may yet act or fail, so it keeps the wait below first.
 *
 * The sms-inbound-worker runs this sweep on every tick. For each suppressed
 * job past the grace window it checks the evidence:
 *
 *   - an sms_outbound_log row from an owning run to the lead (lead replied);
 *   - an sms_outbound_log row from an owning run to anyone else, an agent
 *     offer or owner notify (team routed);
 *   - an outbound email_log row from an owning run, sent after this text
 *     arrived, addressed to the owner or a team member, or carrying a
 *     phone number from this text in its subject or body preview (the
 *     Accept flow that works a referral by AI calls and emails the owner
 *     the lead summary sends no SMS of its own, so SMS-only evidence
 *     paged the owner about a lead that was already worked);
 *   - a voice owner-summary system_logs row for a call tied to an owning
 *     run (the session's flow_run link or a step result's
 *     call_control_id): the summary texts carry a null run_id, so the
 *     call is the tie, and a summary for some other call never counts;
 *   - an owning run with status done (normal completion, including a
 *     designed early end or skip with no send), counted only when no
 *     owning run is still active or parked;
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

/** system_logs event the voice bridge writes after a summary SMS lands. */
export const VOICE_OWNER_SUMMARY_SENT_EVENT = "voice_owner_summary_sent";

/** system_logs event for a summary SMS that failed over to email/push. */
export const VOICE_OWNER_SUMMARY_FAILED_EVENT = "voice_owner_summary_failed";

/** One email_log row, mapped by the worker; nulls where the row is bare. */
export type SuppressedSmsEmailEvidenceRow = {
  businessId: string | null;
  direction: string | null;
  toEmail: string | null;
  ccEmail: string | null;
  subject: string | null;
  bodyPreview: string | null;
  runId: string | null;
  createdAt: string | null;
  deletedAt: string | null;
};

/** One system_logs row that may record a delivered voice owner summary. */
export type SuppressedSmsVoiceSummaryEvidenceRow = {
  businessId: string | null;
  event: string | null;
  payload: unknown;
  createdAt: string | null;
};

/**
 * Last-10-digit phone keys named by this text: the sender plus every
 * phone-shaped number in the body (a partner referral text carries the
 * lead's number while the sender is the partner's relay line). These are
 * the content tie for email evidence, so an owning run's later email
 * about unrelated work, with none of these numbers in it and no owner or
 * team recipient, never counts as this lead being handled.
 */
function suppressedSmsLeadPhoneKeys(candidate: SuppressedSmsCandidate): Set<string> {
  const keys = new Set<string>();
  const add = (raw: string) => {
    const digits = raw.replace(/\D/g, "");
    if (digits.length >= 10) keys.add(digits.slice(-10));
  };
  if (candidate.customerE164) add(candidate.customerE164);
  const phoneLike =
    /(?<!\d)(?:\+?1[\s().-]*)?(?:\(?\d{3}\)?[\s.-]*)\d{3}[\s.-]*\d{4}(?!\d)/g;
  for (const match of candidate.inboundText.matchAll(phoneLike)) add(match[0]);
  return keys;
}

function emailRecipients(row: SuppressedSmsEmailEvidenceRow): string[] {
  return [row.toEmail, row.ccEmail]
    .flatMap((value) => (value ?? "").split(/[,;]/))
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);
}

/**
 * Whether an owning run already emailed the team about this lead. The
 * row must be this business's, outbound, stamped with an owning run,
 * sent at or after the inbound text, and not deleted; and it must reach
 * the owner or a team member (teamEmails, supplied by the worker from
 * businesses.owner_email plus non-revoked business_members) or carry
 * one of this text's phone numbers in subject or body preview, which is
 * how a lead summary emailed to an agent outside the member roster
 * still ties to this lead. An email to anyone else with no number from
 * this text is unrelated work and does not count. The worker filters
 * the query the same way; this re-check keeps the rule in one tested
 * place regardless of which residency arm read the rows.
 */
export function suppressedSmsEmailTeamEvidence(
  candidate: SuppressedSmsCandidate,
  rows: readonly SuppressedSmsEmailEvidenceRow[],
  teamEmails: readonly string[]
): boolean {
  const runIds = new Set(candidate.suppressingRunIds ?? []);
  if (runIds.size === 0) return false;
  const team = new Set(
    teamEmails.map((email) => email.trim().toLowerCase()).filter((email) => email.length > 0)
  );
  const phoneKeys = suppressedSmsLeadPhoneKeys(candidate);
  const inboundMs = Date.parse(candidate.createdAt);
  return rows.some((row) => {
    if (row.businessId !== candidate.businessId) return false;
    if (row.direction !== "outbound") return false;
    if (!row.runId || !runIds.has(row.runId)) return false;
    if (row.deletedAt) return false;
    const sentMs = row.createdAt ? Date.parse(row.createdAt) : Number.NaN;
    if (!Number.isFinite(sentMs) || !Number.isFinite(inboundMs) || sentMs < inboundMs) {
      return false;
    }
    if (emailRecipients(row).some((recipient) => team.has(recipient))) return true;
    const contentDigits = `${row.subject ?? ""}\n${row.bodyPreview ?? ""}`.replace(/\D/g, "");
    return [...phoneKeys].some((key) => contentDigits.includes(key));
  });
}

/**
 * Call control ids an owning run recorded on its step results (the
 * pause_call pending record). A completed step overwrites its result, so
 * this is the second source behind the session flow_run link, never the
 * only one. Blank and non-string values are dropped, duplicates folded.
 */
export function suppressedSmsCallControlIdsFromStepResults(
  results: readonly unknown[]
): string[] {
  const ids = new Set<string>();
  for (const result of results) {
    if (!result || typeof result !== "object") continue;
    const id = (result as Record<string, unknown>).call_control_id;
    if (typeof id === "string" && id.trim().length > 0) ids.add(id.trim());
  }
  return [...ids];
}

/**
 * Step-result call ids that are safe to count as this candidate's:
 * only ids no OTHER run has claimed. Two runs racing on the same
 * unlinked finished partner call can both record its id before either
 * step result lands, and a session flow_run-linked to a run outside
 * the owning set is another referral's call however it got recorded
 * here. A contested id counts for NEITHER candidate, so both leads
 * alert past grace: a possible second page beats silencing a lead
 * whose team notice was really about someone else. This is the
 * backstop-side half of the wait_for_call ownership guard; it needs
 * no atomic claim because the failure direction is alerting.
 * Session-sourced ids (flow_run link already equals an owning run)
 * do not pass through here.
 */
export function suppressedSmsUncontestedStepCallControlIds(opts: {
  stepCallControlIds: readonly string[];
  owningRunIds: readonly string[];
  stepClaims: readonly { callControlId: string; runId: string | null }[];
  sessionOwners: readonly { callControlId: string; ownerRunId: string | null }[];
}): string[] {
  const owning = new Set(opts.owningRunIds);
  const contested = new Set<string>();
  for (const claim of opts.stepClaims) {
    // A claim row that cannot be attributed to an owning run (another
    // run, or a missing run id) contests the call.
    if (claim.runId === null || !owning.has(claim.runId)) {
      contested.add(claim.callControlId);
    }
  }
  for (const session of opts.sessionOwners) {
    if (session.ownerRunId !== null && !owning.has(session.ownerRunId)) {
      contested.add(session.callControlId);
    }
  }
  const ids: string[] = [];
  for (const raw of opts.stepCallControlIds) {
    const id = raw.trim();
    if (id.length === 0 || contested.has(id) || ids.includes(id)) continue;
    ids.push(id);
  }
  return ids;
}

/**
 * Whether a voice owner summary already reached the team for a call an
 * owning run placed or waited on. The summary SMS itself is logged with
 * a null run_id, so the tie is the call: callControlIds must come from
 * the owning runs' session flow_run links or step results, and only a
 * summary row naming one of those calls, for this business, at or after
 * the inbound text counts. A sent row counts outright; a failed row
 * counts only when its email/push fallback was delivered, mirroring the
 * bridge's own already-handled rule (a failed summary whose fallback
 * also failed means the team got nothing). A summary for any other
 * call, however recent, is unrelated work and never counts.
 */
export function suppressedSmsVoiceSummaryTeamEvidence(
  candidate: SuppressedSmsCandidate,
  callControlIds: readonly string[],
  rows: readonly SuppressedSmsVoiceSummaryEvidenceRow[]
): boolean {
  const calls = new Set(
    callControlIds.map((id) => id.trim()).filter((id) => id.length > 0)
  );
  if (calls.size === 0) return false;
  const inboundMs = Date.parse(candidate.createdAt);
  return rows.some((row) => {
    if (row.businessId !== candidate.businessId) return false;
    const sentMs = row.createdAt ? Date.parse(row.createdAt) : Number.NaN;
    if (!Number.isFinite(sentMs) || !Number.isFinite(inboundMs) || sentMs < inboundMs) {
      return false;
    }
    const payload =
      row.payload && typeof row.payload === "object"
        ? (row.payload as Record<string, unknown>)
        : {};
    const callId = payload.call_control_id;
    if (typeof callId !== "string" || !calls.has(callId)) return false;
    if (row.event === VOICE_OWNER_SUMMARY_SENT_EVENT) return true;
    if (row.event !== VOICE_OWNER_SUMMARY_FAILED_EVENT) return false;
    return payload.fallback === "sent" || payload.fallback === "already_sent";
  });
}

export type SuppressedSmsBackstopDecision = {
  action: "wait" | "handled" | "alert";
  reason:
    | "lead_replied"
    | "team_alerted"
    | "run_completed"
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

  const runActive = evidence.runs.some((run) =>
    SMS_SUPPRESSED_BACKSTOP_ACTIVE_RUN_STATUSES.has(run.status)
  );
  // A completed owner counts as handled only once no owning run is
  // still active or parked. While a sibling may still reply, route,
  // or fail, it keeps the grace and run_active wait below, so the
  // done sibling cannot claim the marker and silence a later alert.
  if (!runActive && evidence.runs.some((run) => run.status === "done")) {
    return { action: "handled", reason: "run_completed" };
  }

  const anchorMs = Date.parse(candidate.replyDecisionFinalAt ?? candidate.createdAt);
  const ageMs = nowMs - anchorMs;
  if (ageMs < SMS_SUPPRESSED_BACKSTOP_GRACE_MS) return { action: "wait", reason: "grace" };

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
