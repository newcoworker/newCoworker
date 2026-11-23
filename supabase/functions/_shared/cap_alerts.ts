/**
 * Once-per-period urgent owner alerts (SMS monthly cap, shared Gemini spend
 * cap, the 80% chat-spend warning, missed-call spikes).
 *
 * Before this existed, a business hitting either cap got pure silence: an
 * inbound texter received nothing (outbound block) and chat replies quietly
 * degraded to the local model. The first cap hit per period now sends one
 * urgent owner notification through the existing `notifications` Edge
 * function (the same direct-POST contract vps/scripts/heartbeat.sh uses).
 *
 * Once-per-period dedupe lives in Postgres (`mark_usage_cap_alert`, unique on
 * business + cap kind + period key) so concurrent workers can't double-send.
 *
 * Dependency-free (caller injects the supabase client + fetch) so this is
 * unit-tested from vitest under the shared 100% coverage gate.
 */

export type CapAlertKind =
  | "sms_monthly"
  | "chat_spend"
  | "chat_spend_warning"
  | "missed_call_spike";

type DbResult = { data: unknown; error: { message: string } | null };

export interface CapAlertSupabase {
  // PromiseLike (not Promise) so supabase-js's thenable PostgrestFilterBuilder
  // satisfies the interface structurally.
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<DbResult>;
}

export function capAlertTaskType(kind: CapAlertKind): string {
  if (kind === "sms_monthly") return "sms_cap_reached";
  if (kind === "chat_spend") return "chat_spend_cap_reached";
  if (kind === "chat_spend_warning") return "chat_spend_cap_warning";
  return "missed_call_spike";
}

/**
 * Once-per-period key for the SMS monthly cap (YYYY-MM-DD).
 *
 * Pass the `window_start` the metering RPC returned. The text quota window is
 * anchored to the tenant's Stripe period start, not the calendar month, so
 * deriving the key here from `now` would put the alert guard in a different
 * window than the meter that tripped it: a tenant would be re-alerted on the
 * 1st while still inside one window, and silenced through the real reset on
 * their anniversary.
 *
 * Falls back to the UTC month start when no window is supplied, which covers
 * the deploy gap where new function code runs briefly against the previous
 * RPC (its result carries no `window_start`) and any caller that never got a
 * reserve result back.
 */
export function smsCapPeriodKey(
  windowStart?: string | null,
  now: Date = new Date()
): string {
  const trimmed = typeof windowStart === "string" ? windowStart.slice(0, 10) : "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    .toISOString()
    .slice(0, 10);
}

export type CapAlertResult = "sent" | "already_alerted" | "mark_failed" | "post_failed";

/**
 * Extra fields carried in the alert record's log_payload (alongside
 * period_key). `surface` names the surface that detected the cap
 * ("sms", "dashboard_chat", ...). `over_cap_behavior` is the tenant's
 * over-cap choice at detection time; the notifications receiver branches
 * its copy on it (paused vs local-model replies). The index signature
 * keeps older callers' arbitrary fields working.
 */
export type CapAlertPayload = {
  surface?: string;
  over_cap_behavior?: "local" | "pause";
  [key: string]: unknown;
};

/**
 * Stable Telnyx idempotency key for one window's cap-alert SMS, derived
 * from the same (business, period) the delivery claim keys on. A redelivery
 * after a timeout replays with this key, so Telnyx dedupes it even if the
 * first send actually went through and the claim was released on the
 * ambiguous failure. Never put a random UUID here: the key must be
 * identical across retries of the same delivery.
 */
export function smsCapAlertIdempotencyKey(businessId: string, periodKey: string): string {
  return `ncw-cap-alert-sms-${businessId}-${periodKey}`;
}

export type ClaimSmsCapAlertDeliveryResult =
  | "claimed"
  | "already_delivered"
  | "claim_failed";

/**
 * Atomically claim this window's cap-alert delivery in the notifications
 * receiver (PO review, PR #2206). The old receiver only SELECTed the
 * usage_cap_alerts guard row, so a replayed webhook or two concurrent
 * deliveries both sent the alert text.
 *
 * The `claim_sms_cap_alert_delivery` RPC inserts the delivery row only
 * when the once-per-window guard row exists (spoof protection, same check
 * the SELECT used to do) and returns true exactly once per
 * (business, kind, period). The caller sends only on "claimed", skips the
 * SMS on "already_delivered", and skips (fail closed, never spends a text
 * on a ledger outage) on "claim_failed". Never throws.
 */
export async function claimSmsCapAlertDelivery(
  supabase: CapAlertSupabase,
  opts: {
    businessId: string;
    kind: CapAlertKind;
    periodKey: string;
    recordId?: string;
  }
): Promise<ClaimSmsCapAlertDeliveryResult> {
  try {
    const { data, error } = await supabase.rpc("claim_sms_cap_alert_delivery", {
      p_business_id: opts.businessId,
      p_cap_kind: opts.kind,
      p_period_key: opts.periodKey,
      p_notification_record_id: opts.recordId ?? null
    });
    if (error) {
      console.error("cap_alert claim failed", opts.kind, error.message);
      return "claim_failed";
    }
    return data === true ? "claimed" : "already_delivered";
  } catch (err) {
    console.error(
      "cap_alert claim failed",
      opts.kind,
      err instanceof Error ? err.message : String(err)
    );
    return "claim_failed";
  }
}

/**
 * Release a delivery claim after the Telnyx send failed (rejection or
 * transport error), so a later redelivery of the same alert can claim and
 * send instead of the owner staying silent for the window. A successful
 * send never calls this. Never throws; a failed release only logs.
 */
export async function unclaimSmsCapAlertDelivery(
  supabase: CapAlertSupabase,
  opts: {
    businessId: string;
    kind: CapAlertKind;
    periodKey: string;
  }
): Promise<void> {
  try {
    const { error } = await supabase.rpc("unclaim_sms_cap_alert_delivery", {
      p_business_id: opts.businessId,
      p_cap_kind: opts.kind,
      p_period_key: opts.periodKey
    });
    if (error) console.error("cap_alert unclaim failed", opts.kind, error.message);
  } catch (err) {
    console.error(
      "cap_alert unclaim failed",
      opts.kind,
      err instanceof Error ? err.message : String(err)
    );
  }
}

/**
 * Send the urgent cap alert if this is the FIRST hit for (business, kind,
 * period). Never throws, alerting must never fail the send/turn that
 * discovered the cap.
 *
 * The mark RPC atomically claims the once-per-period guard BEFORE the post
 * (so concurrent workers can't double-send); if the post then fails, the
 * claim is ROLLED BACK so the next cap hit retries instead of the owner
 * silently never hearing about the cap for the whole period.
 */
export async function sendCapAlertOnce(
  supabase: CapAlertSupabase,
  opts: {
    businessId: string;
    kind: CapAlertKind;
    periodKey: string;
    /** `${SUPABASE_URL}/functions/v1/notifications` */
    notifyUrl: string;
    bearer: string;
    payload?: CapAlertPayload;
    fetchFn?: typeof fetch;
  }
): Promise<CapAlertResult> {
  const unmark = async () => {
    try {
      const { error } = await supabase.rpc("unmark_usage_cap_alert", {
        p_business_id: opts.businessId,
        p_cap_kind: opts.kind,
        p_period_key: opts.periodKey
      });
      if (error) console.error("cap_alert unmark failed", opts.kind, error.message);
    } catch (err) {
      console.error(
        "cap_alert unmark failed",
        opts.kind,
        err instanceof Error ? err.message : String(err)
      );
    }
  };
  let marked = false;
  try {
    const { data, error } = await supabase.rpc("mark_usage_cap_alert", {
      p_business_id: opts.businessId,
      p_cap_kind: opts.kind,
      p_period_key: opts.periodKey
    });
    if (error) {
      console.error("cap_alert mark failed", opts.kind, error.message);
      return "mark_failed";
    }
    if (data !== true) return "already_alerted";
    marked = true;

    const doFetch = opts.fetchFn ?? fetch;
    const res = await doFetch(opts.notifyUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${opts.bearer}`
      },
      body: JSON.stringify({
        type: "INSERT",
        table: "coworker_logs",
        record: {
          id: crypto.randomUUID(),
          business_id: opts.businessId,
          task_type: capAlertTaskType(opts.kind),
          status: "urgent_alert",
          log_payload: { period_key: opts.periodKey, ...(opts.payload ?? {}) },
          created_at: new Date().toISOString()
        }
      })
    });
    if (!res.ok) {
      console.error("cap_alert post failed", opts.kind, res.status);
      await unmark();
      return "post_failed";
    }
    return "sent";
  } catch (err) {
    console.error("cap_alert unexpected", opts.kind, err instanceof Error ? err.message : String(err));
    if (marked) await unmark();
    return "post_failed";
  }
}
