/**
 * Operational-SMS metering (owner alerts, teammate acks, Safe-Mode
 * forwards, compliance auto-replies, provisioning notices).
 *
 * Policy (Jul 14 2026): NOTHING is exempt from the tenant's monthly SMS
 * metering. These sends were historically invisible to the quota ledger;
 * now every one counts via the `meter_sms_operational_send` RPC, plan
 * slot, bonus-text spill, or explicit overage, while remaining sends that
 * are never REFUSED (STOP/HELP/START replies are legally required, and
 * the cap alert itself must outrun the cap it reports).
 *
 * Policy (Nov 6 2026, SMS quota hard-stop): that never-refused carve-out
 * now applies ONLY to the single once-per-window `sms_cap_reached` alert
 * and the legally mandated STOP / HELP / START replies. Every other
 * operational send goes through `sendQuotaReservedSms`, which reserves a
 * slot via `try_reserve_sms_outbound_slot` and is REFUSED at the monthly
 * cap (after one auto-reload retry), firing the once-per-window cap alert
 * on the first refusal. Callers fall back to email / dashboard instead of
 * sending a text the tenant has not paid for.
 *
 * Both helpers are deliberately fire-safe: a metering failure logs and
 * returns instead of throwing, because blocking a compliance reply on a
 * ledger hiccup would invert the priority order.
 */

import { telnyxSendSms } from "./telnyx_sms_compliance.ts";
import { smsTextUnits } from "./sms_text_units.ts";
import { sendCapAlertOnce, smsCapPeriodKey } from "./cap_alerts.ts";
import {
  retrySmsReserveAfterAutoReload,
  type SmsReserve
} from "./sms_cap_recovery.ts";
import {
  smsDestinationCountry,
  smsDestinationMultiplier
} from "./sms_destination_rates.ts";

function denoEnv(name: string): string {
  const deno = (globalThis as { Deno?: { env?: { get?: (key: string) => string | undefined } } })
    .Deno;
  const env = deno?.env;
  if (!env || typeof env.get !== "function") return "";
  return (env.get(name) ?? "").trim();
}

type RpcResult = { data: unknown; error: { message: string } | null };

export interface OperationalMeterSupabase {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcResult>;
}

export type OperationalMeterOutcome = {
  counted: boolean;
  /** 'plan' | 'bonus' | 'overage' | 'split' when counted; error/reason detail otherwise. */
  detail: string;
  /** Units the meter charged; a matching release must refund the same. */
  textUnits: number;
  /** Charge row to refund. Absent when the meter did not commit one. */
  chargeId?: string;
};

/**
 * Count one operational send against the tenant's pool, charging its
 * billable text units (one per carrier part for SMS, flat 2.2 for MMS).
 * Never throws, never refuses; the returned outcome is for
 * logging/telemetry and the matching release.
 */
export async function meterOperationalSms(
  supabase: OperationalMeterSupabase,
  businessId: string,
  textUnits = 1
): Promise<OperationalMeterOutcome> {
  try {
    const { data, error } = await supabase.rpc("meter_sms_operational_send", {
      p_business_id: businessId,
      p_text_units: textUnits
    });
    if (error) {
      console.warn(`meterOperationalSms(${businessId}): ${error.message}`);
      return { counted: false, detail: `rpc_error:${error.message}`, textUnits };
    }
    const row = data as { counted?: boolean; source?: string; reason?: string; charge_id?: unknown } | null;
    if (row?.counted === true) {
      const chargeId = typeof row.charge_id === "string" ? row.charge_id : "";
      return {
        counted: true,
        detail: row.source ?? "plan",
        textUnits,
        ...(chargeId ? { chargeId } : {})
      };
    }
    return { counted: false, detail: row?.reason ?? "not_counted", textUnits };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`meterOperationalSms(${businessId}): ${message}`);
    return { counted: false, detail: `error:${message}`, textUnits };
  }
}

/**
 * Give counted units back after a send that never left Telnyx (network
 * error / non-2xx). Reuses release_sms_outbound_slot with the units the
 * meter charged, refunding the bonus texts when the meter consumed them.
 * Best-effort like the meter itself.
 */
export async function releaseOperationalSms(
  supabase: OperationalMeterSupabase,
  businessId: string,
  outcome: OperationalMeterOutcome
): Promise<void> {
  if (!outcome.counted) return;
  try {
    const { error } = await supabase.rpc("release_sms_outbound_slot", {
      p_business_id: businessId,
      p_refund_bonus: outcome.detail === "bonus" || outcome.detail === "split",
      p_text_units: outcome.textUnits,
      ...(outcome.chargeId ? { p_charge_id: outcome.chargeId } : {})
    });
    if (error) {
      console.warn(`releaseOperationalSms(${businessId}): ${error.message}`);
    }
  } catch (err) {
    console.warn(
      `releaseOperationalSms(${businessId}): ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Metered wrapper for OPERATIONAL Edge sends (owner alerts, teammate acks,
 * Safe-Mode forwards, STOP/HELP/START compliance replies, provisioning
 * notices): count → send → release-on-failure. The send itself is never
 * blocked by the meter (count-only mode has no refusal path), so the
 * calling code's behavior is unchanged except that the tenant's ledger now
 * sees the traffic. `businessId` may be null for sends that could not be
 * routed to a tenant (e.g. a keyword reply on an unmapped DID), those
 * have no pool to meter against and send as before.
 *
 * Since the Nov 6 2026 hard-stop this wrapper is ONLY for the single
 * once-per-window `sms_cap_reached` delivery and the legally mandated
 * STOP / HELP / START replies (plus unmapped-DID compliance replies).
 * Every other operational send must use `sendQuotaReservedSms` below.
 */
export async function sendOperationalSms(
  supabase: OperationalMeterSupabase,
  businessId: string | null,
  params: Parameters<typeof telnyxSendSms>[0]
): Promise<Awaited<ReturnType<typeof telnyxSendSms>>> {
  const outcome = businessId
    ? await meterOperationalSms(
        supabase,
        businessId,
        smsTextUnits(params.text, { mediaCount: params.mediaUrls?.length ?? 0 })
      )
    : { counted: false, detail: "no_business", textUnits: 0 };
  let send: Awaited<ReturnType<typeof telnyxSendSms>>;
  try {
    send = await telnyxSendSms(params);
  } catch (err) {
    // Transport-level throw (network error): nothing left Telnyx, so give
    // the counted slot back before surfacing the error to the caller.
    if (businessId) {
      await releaseOperationalSms(supabase, businessId, outcome);
    }
    throw err;
  }
  if (!send.ok && businessId) {
    await releaseOperationalSms(supabase, businessId, outcome);
  }
  return send;
}

export type QuotaReservedSmsResult = Awaited<ReturnType<typeof telnyxSendSms>> & {
  /** True when the monthly SMS cap refused the send (after auto-reload retry). */
  capped: boolean;
  /** Reserve reason when the send never happened (monthly_sms_limit, ...). */
  reason?: string;
};

export type QuotaReservedSmsOptions = {
  /** `${SUPABASE_URL}/functions/v1/notifications`; defaults to Deno env. */
  notifyUrl?: string;
  /** Service-role key (or notifications webhook token); defaults to Deno env. */
  bearer?: string;
  /** Surface label stamped on the once-per-window cap alert payload. */
  surface?: string;
  /** Platform app URL for the auto-reload attempt; defaults to Deno env. */
  appUrl?: string;
  /** Cron bearer for the auto-reload attempt; defaults to Deno env. */
  cronBearer?: string;
  /** Fetch for the auto-reload + cap-alert posts (Telnyx uses params.fetchImpl). */
  fetchFn?: typeof fetch;
};

/**
 * Quota-reserved wrapper for NON-COMPLIANCE operational Edge sends (owner
 * alerts, teammate acks, Safe-Mode forwards, provisioning notices): reserve
 * a slot via `try_reserve_sms_outbound_slot` BEFORE Telnyx, retry once
 * after a synchronous auto-reload, and REFUSE at the monthly cap.
 *
 * On the first `monthly_sms_limit` refusal in a billing window this fires
 * the once-per-window `sms_cap_reached` alert (deduped by
 * `mark_usage_cap_alert`) so the owner learns texting is paused, and
 * returns `{ ok: false, capped: true, reason: "monthly_sms_limit" }`
 * WITHOUT sending. Callers must fall back to email / dashboard on
 * `capped` and must never retry the SMS in the same window.
 *
 * A reserve RPC failure refuses too (`capped: false`, reason
 * `sms_reserve_failed`): a ledger outage must not become an unmetered
 * send. A transport throw from Telnyx still rethrows after releasing the
 * reserved slot, matching `sendOperationalSms`.
 */
export async function sendQuotaReservedSms(
  supabase: OperationalMeterSupabase,
  businessId: string | null,
  params: Parameters<typeof telnyxSendSms>[0],
  opts: QuotaReservedSmsOptions = {}
): Promise<QuotaReservedSmsResult> {
  if (!businessId) {
    const send = await telnyxSendSms(params);
    return { ...send, capped: false };
  }
  const to = Array.isArray(params.toE164) ? (params.toE164[0] ?? "") : params.toE164;
  const units =
    smsTextUnits(params.text, { mediaCount: params.mediaUrls?.length ?? 0 }) *
    smsDestinationMultiplier(smsDestinationCountry(to));
  let reserve: SmsReserve | null;
  try {
    const { data, error } = await supabase.rpc("try_reserve_sms_outbound_slot", {
      p_business_id: businessId,
      p_text_units: units,
      p_destination_e164: to
    });
    if (error) {
      console.error(`sendQuotaReservedSms(${businessId}): reserve failed: ${error.message}`);
      return {
        ok: false,
        status: 0,
        body: "",
        channel: "sms",
        capped: false,
        reason: "sms_reserve_failed"
      };
    }
    reserve = (data ?? null) as SmsReserve | null;
  } catch (err) {
    console.error(
      `sendQuotaReservedSms(${businessId}): reserve threw: ${err instanceof Error ? err.message : String(err)}`
    );
    return {
      ok: false,
      status: 0,
      body: "",
      channel: "sms",
      capped: false,
      reason: "sms_reserve_failed"
    };
  }
  if (!reserve?.ok && reserve?.reason === "monthly_sms_limit") {
    const recovered = await retrySmsReserveAfterAutoReload({
      businessId,
      textUnits: units,
      destinationE164: to,
      rpc: (fn, args) => supabase.rpc(fn, args),
      appUrl: opts.appUrl,
      bearer: opts.cronBearer,
      fetchFn: opts.fetchFn
    });
    if (recovered?.ok) reserve = recovered;
  }
  if (!reserve?.ok) {
    if (reserve?.reason === "monthly_sms_limit") {
      const supabaseUrl = denoEnv("SUPABASE_URL");
      const notifyUrl =
        opts.notifyUrl ??
        (supabaseUrl ? `${supabaseUrl.replace(/\/$/, "")}/functions/v1/notifications` : "");
      const bearer = opts.bearer ?? denoEnv("SUPABASE_SERVICE_ROLE_KEY");
      if (notifyUrl && bearer) {
        await sendCapAlertOnce(supabase, {
          businessId,
          kind: "sms_monthly",
          periodKey: smsCapPeriodKey(reserve?.window_start),
          notifyUrl,
          bearer,
          payload: { surface: opts.surface ?? "operational_sms" },
          fetchFn: opts.fetchFn
        });
      } else {
        console.warn(`sendQuotaReservedSms(${businessId}): cap alert skipped (no notify URL/bearer)`);
      }
      return {
        ok: false,
        status: 0,
        body: "",
        channel: "sms",
        capped: true,
        reason: "monthly_sms_limit"
      };
    }
    return {
      ok: false,
      status: 0,
      body: "",
      channel: "sms",
      capped: false,
      reason: reserve?.reason ?? "sms_reserve_failed"
    };
  }
  // The release refunds this charge. A blank id is left off the call.
  const chargeId = typeof reserve.charge_id === "string" ? reserve.charge_id : "";
  const outcome: OperationalMeterOutcome = {
    counted: true,
    detail: reserve.source ?? "plan",
    textUnits: units,
    ...(chargeId ? { chargeId } : {})
  };
  let send: Awaited<ReturnType<typeof telnyxSendSms>>;
  try {
    send = await telnyxSendSms(params);
  } catch (err) {
    await releaseOperationalSms(supabase, businessId, outcome);
    throw err;
  }
  if (!send.ok) {
    await releaseOperationalSms(supabase, businessId, outcome);
  }
  return { ...send, capped: false };
}
