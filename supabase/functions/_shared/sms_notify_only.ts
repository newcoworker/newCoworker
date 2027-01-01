/**
 * Business-wide notify-only SMS mode.
 *
 * Some tenants (KYP Ads, James Lee) want inbound customer texts to page
 * the owner and never earn a default AI reply, no matter what the text
 * says. The previous shape for that ask was an AiFlow with
 * `options.suppressDefaultReply`, which only suppresses when a trigger
 * MATCHES the inbound text: a text outside the trigger conditions fell
 * through to the Rowboat coworker and got an AI reply the owner had
 * explicitly turned off.
 *
 * This mode is a deterministic per-business setting
 * (`business_channel_settings.sms_notify_only_enabled`), read directly,
 * never derived from trigger matching. When it is on, every customer
 * inbound path that can produce a default reply is gated before the
 * reply:
 *
 *   - default_rowboat: the normal coworker turn;
 *   - wait_for_reply_resumed: a parked flow consumed the text but did
 *     not own the conversational turn;
 *   - coalesced_burst: several bubbles joined into one turn;
 *   - backstop_reopen: a suppressed row the webhook or worker reopened
 *     for a normal reply;
 *   - safe_mode: Safe Mode deferred the forward to the worker;
 *   - fallback_requeue: a fallback claim closed the row suppressed and
 *     the worker would hand it back for a reply.
 *
 * What notify-only does NOT touch:
 *   - staff and owner texts (internal assistant, claim replies, owner
 *     assignment and relay stay exactly as they are);
 *   - scheduled outbound traffic (reminders, cadence nudges after a
 *     pause, flow-authored sends): the flow itself is kept, only the
 *     default inbound reply is suppressed;
 *   - compliance replies (STOP/HELP/START and explicit-stop
 *     confirmations), which carrier rules require;
 *   - other businesses (the setting defaults off).
 *
 * The owner is paged once through the existing customer-reply alert
 * (per-job dedupe, per-contact coalescing), forced on for notify-only
 * businesses so the mode never depends on a second toggle. A Safe Mode
 * forward that already put the text on the owner's phone is that page;
 * no second alert fires for it.
 *
 * Read failures are reported, never guessed: the webhook stamps the
 * job suppressed only on a clean enabled read and otherwise leaves the
 * decision to the worker, and the worker requeues (bounded) rather
 * than replying while the mode is unknown.
 */

// Minimal structural client (the _shared convention).
// deno-lint-ignore no-explicit-any
type AnyClient = any;

/** Customer inbound paths that can produce a default AI reply. */
export const SMS_NOTIFY_ONLY_PATHS = [
  "default_rowboat",
  "wait_for_reply_resumed",
  "coalesced_burst",
  "backstop_reopen",
  "safe_mode",
  "fallback_requeue"
] as const;

export type SmsNotifyOnlyPath = (typeof SMS_NOTIFY_ONLY_PATHS)[number];

export type SmsNotifyOnlyResolution = {
  enabled: boolean;
  /** True when the setting could not be read; enabled is then false. */
  readFailed: boolean;
};

/** Read the per-business notify-only setting. Never throws. */
export async function resolveSmsNotifyOnly(
  supabase: AnyClient,
  businessId: string
): Promise<SmsNotifyOnlyResolution> {
  try {
    const { data, error } = await supabase
      .from("business_channel_settings")
      .select("sms_notify_only_enabled")
      .eq("business_id", businessId)
      .maybeSingle();
    if (error) {
      console.error("sms_notify_only settings read", error);
      return { enabled: false, readFailed: true };
    }
    const row = data as { sms_notify_only_enabled?: unknown } | null;
    return { enabled: row?.sms_notify_only_enabled === true, readFailed: false };
  } catch (e) {
    console.error("sms_notify_only settings read", e);
    return { enabled: false, readFailed: true };
  }
}

export type SmsNotifyOnlyDecision = {
  suppressCustomerReply: boolean;
  notifyOwner: boolean;
  reason: "notify_only" | "not_notify_only" | "staff";
};

/**
 * The gate decision for one inbound job. Staff jobs are never gated;
 * a notify-only business suppresses the customer reply and notifies
 * the owner on every customer path; everyone else replies normally.
 */
export function decideSmsNotifyOnlyInbound(args: {
  enabled: boolean;
  staffKind: string | null | undefined;
  path: SmsNotifyOnlyPath;
}): SmsNotifyOnlyDecision {
  if (args.staffKind) {
    return { suppressCustomerReply: false, notifyOwner: false, reason: "staff" };
  }
  if (!args.enabled) {
    return { suppressCustomerReply: false, notifyOwner: false, reason: "not_notify_only" };
  }
  return { suppressCustomerReply: true, notifyOwner: true, reason: "notify_only" };
}
