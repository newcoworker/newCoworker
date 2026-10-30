/**
 * Priority lane classification for newly enqueued ai_flow_runs.
 *
 * The single rule for which runs earn is_urgent=true. Every enqueue path
 * (the Node enqueueAiFlowRun funnel, the Telnyx SMS webhook, contact
 * events, and the central worker's schedule and birthday sweeps) calls
 * this helper instead of deciding on its own, so the lane cannot drift
 * into a different rule per call site. A caller that knows its runs are
 * bulk work (the lead-backlog import) passes an explicit isUrgent=false
 * override at the enqueue call instead of changing this rule.
 *
 * Urgent (time sensitive, a customer or a live event is waiting):
 *   - inbound customer messages: email and tenant_email triggers, SMS
 *     (the Telnyx webhook passes channelHint "sms" because its trigger
 *     carries no channel key), and social DMs over the webhook channel
 *     (instagram_dm, facebook_messenger, whatsapp);
 *   - new or live lead follow-ups: new-lead triggers (contact_created),
 *     Meta lead ads (facebook_lead_ads), HomeLight leads (homelight),
 *     and contact form submissions (contact_form);
 *   - booking or appointment related runs: calendar triggers and Acuity
 *     appointment webhooks (acuity);
 *   - live inbound interactions: inbound_call_completed follow-ups, for
 *     a customer who just called.
 *
 * Not urgent (batch or scheduled work, even when the underlying event
 * looks like a message):
 *   - campaign and bulk enrollments, scheduled drips (schedule,
 *     birthday), re-engagement batches, manual and agent enrollments
 *     (manual), tag and owner changes (tag_changed, owner_assigned),
 *     public social comments (instagram_comment, facebook_comment:
 *     engagement, not a direct message conversation), and generic
 *     bridge webhooks from unknown sources (a caller-supplied label
 *     alone cannot prove a lead arrived);
 *   - backfill and replay batches (the backfill_skip_existing marker):
 *     reprocessing old messages is batch recovery, not a live reply,
 *     even when the original message was inbound;
 *   - test runs (the test_mode marker): never take the lane.
 *
 * Unknown channels and unknown webhook sources default to false. A run
 * that is not provably time sensitive waits in the normal lane rather
 * than crowding out runs that are.
 */

export type AiFlowRunTriggerLike = Record<string, unknown>;

/** Webhook `from` labels (source labels) that earn the priority lane. */
const URGENT_WEBHOOK_SOURCES: ReadonlySet<string> = new Set([
  "facebook_lead_ads",
  "homelight",
  "instagram_dm",
  "facebook_messenger",
  "whatsapp",
  "acuity",
  "contact_form",
]);

/** Trigger channels that earn the priority lane outright. */
const URGENT_CHANNELS: ReadonlySet<string> = new Set([
  "email",
  "tenant_email",
  "sms",
  "inbound_call_completed",
  "calendar",
  "contact_created",
]);

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * True when a run enqueued with this trigger belongs in the priority
 * lane. channelHint covers enqueue sites whose trigger carries no
 * channel key (the Telnyx SMS webhook); it is only used when the
 * trigger itself names no channel.
 */
export function isUrgentAiFlowTrigger(
  trigger: AiFlowRunTriggerLike | null | undefined,
  opts?: { channelHint?: string }
): boolean {
  if (!trigger || typeof trigger !== "object") return false;
  if (trigger["backfill_skip_existing"] !== undefined) return false;
  if (trigger["test_mode"] === true) return false;
  const channel = asText(trigger["channel"]) || asText(opts?.channelHint);
  if (channel === "webhook") {
    return URGENT_WEBHOOK_SOURCES.has(asText(trigger["from"]).toLowerCase());
  }
  return URGENT_CHANNELS.has(channel);
}
