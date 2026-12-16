/**
 * Bind an inbound SMS reply to the prompt it answers.
 *
 * A bare "1" used to approve the newest awaiting_approval run, even when
 * the owner was answering a warm-call offer or the gate had been parked
 * for days (Oct 19: a contact-form gate from Oct 8 sent an email). SMS
 * approvals now expire (default 24 hours) and only match when their prompt
 * is the latest thing asked of that owner. A parked wait_for_reply uses
 * the same expiry and latest-prompt checks so an old cadence cannot
 * swallow a later text.
 *
 * Pure except lookupLatestReplyPromptAtMs, which the SMS webhook calls.
 * The worker stamps prompted_at and expires_at when it parks a gate.
 *
 * A bare "1" can also be a lead claim. The claim consumes the digit only
 * when its offer text is strictly newer than the eligible approval prompt.
 * Sibling wait_for_reply rows do not count as newer prompts on the
 * wait-resume path, so one text still resumes every open wait.
 */

export const APPROVAL_SMS_TTL_MS = 24 * 60 * 60 * 1000;

/** Finite epoch ms, or a parseable timestamp string. Anything else is null. */
export function timeOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Stamps written onto context.approval when the worker parks a gate. */
export function approvalParkStamps(nowMs: number): { prompted_at: string; expires_at: string } {
  return {
    prompted_at: new Date(nowMs).toISOString(),
    expires_at: new Date(nowMs + APPROVAL_SMS_TTL_MS).toISOString()
  };
}

/**
 * An SMS digit may approve this gate. Missing expires_at falls back to
 * the park time plus 24 hours so an in-flight gate survives a deploy.
 * A newer prompt to the same owner (strictly later) blocks the match.
 * latestPromptAtMs null means no newer prompt was found.
 */
export function approvalSmsEligible(args: {
  expiresAt: unknown;
  promptedAt: unknown;
  parkedAt: unknown;
  latestPromptAtMs: number | null;
  nowMs: number;
}): boolean {
  const parked = timeOf(args.parkedAt);
  const prompted = timeOf(args.promptedAt) ?? parked;
  const expires = timeOf(args.expiresAt) ?? (parked != null ? parked + APPROVAL_SMS_TTL_MS : null);
  if (prompted == null || expires == null) return false;
  if (args.nowMs >= expires) return false;
  if (args.latestPromptAtMs != null && args.latestPromptAtMs > prompted) return false;
  return true;
}

/**
 * A parked wait_for_reply may still consume this sender's text.
 * A passed respond_by_at is closed. A wait with no deadline closes 24
 * hours after it parked. A wait with neither timestamp stays open (legacy
 * rows and fixtures). A strictly newer prompt to this sender also closes it.
 */
export function replyWaitStillOpen(args: {
  respondByAt: unknown;
  promptedAt: unknown;
  parkedAt: unknown;
  latestPromptAtMs: number | null;
  nowMs: number;
}): boolean {
  const respondBy = timeOf(args.respondByAt);
  if (respondBy != null && args.nowMs >= respondBy) return false;
  const parked = timeOf(args.parkedAt);
  if (respondBy == null && parked != null && args.nowMs - parked > APPROVAL_SMS_TTL_MS) return false;
  const prompted = timeOf(args.promptedAt) ?? parked;
  if (prompted != null && args.latestPromptAtMs != null && args.latestPromptAtMs > prompted) {
    return false;
  }
  return true;
}

function channelFor(type: string): string {
  if (type === "send_email") return "email";
  if (type === "send_sms") return "text";
  if (type === "send_whatsapp") return "WhatsApp";
  return "message";
}

/** Owner-facing name of the action a gate is holding, e.g. "email to Eli (contact form)". */
export function approvalActionLabel(args: {
  flowName: string;
  leadName: string;
  guardedTypes: readonly string[];
}): string {
  const channel = channelFor(args.guardedTypes[0] ?? "");
  const who = args.leadName.trim() || "the contact";
  const core = `${channel} to ${who}`;
  const flow = args.flowName.trim();
  return flow ? `${core} (${flow})` : core;
}

/**
 * Confirmation after an SMS or Slack decision. A stored action label names
 * the send. An empty label keeps the original sentence so older gates,
 * and Slack threads that never stored one, read the same as before.
 */
export function approvalDecisionAck(decision: string, actionLabel: string): string {
  const action = actionLabel.trim();
  if (decision === "approve") {
    return action ? `Approved: ${action}` : "Approved, sending it now.";
  }
  if (decision === "bypass_quiet_hours") {
    return action
      ? `Approved: ${action}, and I'll skip quiet hours for the rest of this workflow.`
      : "Approved, sending now, and I'll skip quiet hours for the rest of this workflow.";
  }
  if (decision === "skip") {
    return action
      ? `Skipped: ${action}. The rest of the workflow continues.`
      : "Skipped, I won't send that, but the rest of the workflow continues.";
  }
  if (decision === "deny") {
    return action ? `Canceled: ${action}` : "Canceled, I stopped the whole workflow.";
  }
  return "That request was already handled, no change made.";
}

/**
 * Owner text after a warm-call "1". The dial is still ahead of this text
 * (and may have to wait out a busy line), so it does not promise "now".
 */
export function warmCallClaimAck(leadLabel: string): string {
  const who = leadLabel.trim() || "this lead";
  return `Claimed ${who}, calling you shortly.`;
}

export type ApprovalSmsRun = {
  id: string;
  updated_at?: string | null;
  context: Record<string, unknown> | null;
};

function approvalRecord(context: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  const approval = context?.approval;
  if (!approval || typeof approval !== "object" || Array.isArray(approval)) return null;
  return approval as Record<string, unknown>;
}

/**
 * First still-eligible approval, newest first. Rows with no approval
 * object still use the park-time fallback so a legacy gate inside 24
 * hours can be answered.
 */
export function pickApprovalSmsRun(
  rows: readonly ApprovalSmsRun[],
  latestPromptAtMs: number | null,
  nowMs: number
): ApprovalSmsRun | null {
  for (const row of rows) {
    const approval = approvalRecord(row.context);
    if (
      approvalSmsEligible({
        expiresAt: approval?.expires_at,
        promptedAt: approval?.prompted_at,
        parkedAt: row.updated_at,
        latestPromptAtMs,
        nowMs
      })
    ) {
      return row;
    }
  }
  return null;
}

/** When the approval prompt was sent. prompted_at wins over the park time. */
export function approvalPromptAtMs(row: {
  updated_at?: unknown;
  context: Record<string, unknown> | null;
}): number | null {
  const approval = approvalRecord(row.context);
  return timeOf(approval?.prompted_at) ?? timeOf(row.updated_at);
}

/**
 * When the offer text this reply would answer was sent.
 * last_offer_sms_at_ms is the clock. A mine re-ack or an owner-direct ack
 * falls back to updated_at, which is the clock those buckets already use.
 * A live or late match with no offer stamp returns null.
 */
export function offerReplyPromptAtMs(args: {
  lastOfferSmsAtMs: unknown;
  updatedAt: unknown;
  kind: string;
}): number | null {
  const sent = timeOf(args.lastOfferSmsAtMs);
  if (sent != null) return sent;
  if (args.kind === "mine" || args.kind === "owner_ack") return timeOf(args.updatedAt);
  return null;
}

/**
 * The claim should step aside and let the approval digit run.
 * The claim wins only when its offer text is strictly newer. An equal
 * clock yields. A missing approval clock never yields. A missing offer
 * clock yields only when missingOfferClockYields is set (late, mine, and
 * owner-direct acks). A live countdown leaves it false so a missing stamp
 * does not drop the claim.
 */
export function claimYieldsToNewerApproval(args: {
  offerPromptAtMs: number | null;
  approvalPromptAtMs: number | null;
  missingOfferClockYields: boolean;
}): boolean {
  if (args.approvalPromptAtMs == null) return false;
  if (args.offerPromptAtMs == null) return args.missingOfferClockYields;
  return args.offerPromptAtMs <= args.approvalPromptAtMs;
}

/**
 * A bare "1" that could mean more than one lead should step aside for an
 * approval. Yields only when every known offer text is not strictly newer
 * than the approval. A null clock in the list is a lapsed lead with no
 * stamp and does not block the yield. unknownOfferClock means a pending
 * alert, booking, or live offer could not be timed, or a read failed:
 * the ask stays, because that surface may be the newer prompt.
 */
export function ambiguousOffersYieldToApproval(args: {
  offerPromptAtMs: readonly (number | null)[];
  unknownOfferClock: boolean;
  approvalPromptAtMs: number | null;
}): boolean {
  if (args.unknownOfferClock) return false;
  let newest: number | null = null;
  for (const at of args.offerPromptAtMs) {
    if (at == null) continue;
    if (newest == null || at > newest) newest = at;
  }
  return claimYieldsToNewerApproval({
    offerPromptAtMs: newest,
    approvalPromptAtMs: args.approvalPromptAtMs,
    missingOfferClockYields: true
  });
}

export type ReplyPromptRun = {
  status?: string;
  updated_at?: string | null;
  context?: {
    approval?: { prompted_at?: unknown } | null;
    routing?: {
      offered?: unknown;
      offered_all?: unknown;
      offered_log?: unknown;
      last_offer_sms_at_ms?: unknown;
    } | null;
    waiting_reply?: { from?: unknown; prompted_at?: unknown } | null;
  } | null;
};

function includesSender(value: unknown, sender: string): boolean {
  return Array.isArray(value) && value.includes(sender);
}

function consider(best: number | null, value: unknown): number | null {
  const ms = timeOf(value);
  if (ms == null) return best;
  return best == null || ms > best ? ms : best;
}

/**
 * Newest prompt this sender was actually sent. Owner approvals and the
 * owner-reply relay count only when the sender is the owner: a lead's
 * text must not be blocked by an approval the lead never received.
 * updated_at is the prompt clock only for a legacy awaiting_approval row
 * that never stored prompted_at. Later Slack writes bump updated_at and
 * must not look like a new prompt once prompted_at exists.
 * countWaitingReplies defaults to true so an approval still sees a newer
 * wait as a prompt. Wait resume passes false: sibling waits must not
 * block each other. Offers and owner approvals still close an old wait.
 */
export function maxReplyPromptAtMs(args: {
  runs: readonly ReplyPromptRun[];
  sender: string;
  ownerPromptAt?: readonly unknown[];
  countOwnerPrompts: boolean;
  countWaitingReplies?: boolean;
  /**
   * When false, sibling approval stamps do not count. The owner-reply
   * prompt table still does, so an answered relay keeps an older gate closed.
   * Defaults to counting the stamps.
   */
  countApprovalStamps?: boolean;
}): number | null {
  let best: number | null = null;
  for (const run of args.runs) {
    const routing = run.context?.routing;
    if (routing && typeof routing === "object") {
      const offered =
        routing.offered === args.sender ||
        includesSender(routing.offered_all, args.sender) ||
        includesSender(routing.offered_log, args.sender);
      if (offered) best = consider(best, routing.last_offer_sms_at_ms);
    }
    if (args.countWaitingReplies !== false) {
      const waiting = run.context?.waiting_reply;
      if (waiting && typeof waiting === "object" && waiting.from === args.sender) {
        const asked = waiting.prompted_at != null ? waiting.prompted_at : run.updated_at;
        best = consider(best, asked);
      }
    }
    if (!args.countOwnerPrompts) continue;
    if (args.countApprovalStamps !== false) {
      const approval = run.context?.approval;
      if (approval && typeof approval === "object" && !Array.isArray(approval) && approval.prompted_at != null) {
        best = consider(best, approval.prompted_at);
      } else if (run.status === "awaiting_approval") {
        best = consider(best, run.updated_at);
      }
    }
  }
  if (args.countOwnerPrompts) {
    for (const at of args.ownerPromptAt ?? []) best = consider(best, at);
  }
  return best;
}

// Structural client: edge runtime and test fakes both fit.
// deno-lint-ignore no-explicit-any
type AnyClient = any;

/**
 * Latest prompt time for this sender, or ok:false when a read failed.
 * Callers fail closed on approvals (do not approve) and fail open on
 * waits (expiry still applies, the latest-prompt check is skipped).
 * The second run query is the backstop when a busy tenant's newest 100
 * rows no longer include the offer.
 */
export async function lookupLatestReplyPromptAtMs(
  supabase: AnyClient,
  businessId: string,
  sender: string,
  opts: { countOwnerPrompts: boolean; countWaitingReplies?: boolean; countApprovalStamps?: boolean }
): Promise<{ ok: true; atMs: number | null } | { ok: false }> {
  try {
    const recent = await supabase
      .from("ai_flow_runs")
      .select("id, status, updated_at, context")
      .eq("business_id", businessId)
      .order("updated_at", { ascending: false })
      .limit(100);
    if (recent.error) {
      console.error("reply prompt lookup", recent.error);
      return { ok: false };
    }
    const stamped = await supabase
      .from("ai_flow_runs")
      .select("id, status, updated_at, context")
      .eq("business_id", businessId)
      .not("context->routing->>last_offer_sms_at_ms", "is", null)
      .order("updated_at", { ascending: false })
      .limit(30);
    if (stamped.error) {
      console.error("reply prompt offer lookup", stamped.error);
      return { ok: false };
    }
    const ownerPromptAt: unknown[] = [];
    if (opts.countOwnerPrompts) {
      const prompt = await supabase
        .from("sms_owner_reply_prompts")
        .select("created_at")
        .eq("business_id", businessId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (prompt.error) {
        console.error("reply prompt owner lookup", prompt.error);
        return { ok: false };
      }
      const row = prompt.data as { created_at?: unknown } | null;
      if (row && row.created_at != null) ownerPromptAt.push(row.created_at);
    }
    const runs = [
      ...((recent.data ?? []) as ReplyPromptRun[]),
      ...((stamped.data ?? []) as ReplyPromptRun[])
    ];
    return {
      ok: true,
      atMs: maxReplyPromptAtMs({
        runs,
        sender,
        ownerPromptAt,
        countOwnerPrompts: opts.countOwnerPrompts,
        countWaitingReplies: opts.countWaitingReplies !== false,
        countApprovalStamps: opts.countApprovalStamps
      })
    };
  } catch (e) {
    console.error("reply prompt lookup threw", e);
    return { ok: false };
  }
}
