import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { smsTextUnits } from "@/lib/sms/segment-info";
import { smsDestinationCountry, smsDestinationMultiplier } from "@/lib/sms/destination-rates";
import {
  isInternationalSmsDestination,
  internationalGatewayFrom,
  INTERNATIONAL_MMS_ERROR
} from "@/lib/telnyx/international-gateway";
import { intlAlphaProfileId } from "@/lib/telnyx/alpha-sender";
import { sendCapAlertOnce, smsCapPeriodKey } from "../../../supabase/functions/_shared/cap_alerts";
import { notificationsWebhookBearer } from "@/lib/notifications/webhook-bearer";
import { retrySmsReserveAfterAutoReload } from "../../../supabase/functions/_shared/sms_cap_recovery";
import { toTelnyxIdempotencyKey } from "../../../supabase/functions/_shared/telnyx_idempotency_key";

export type TelnyxMessagingConfig = {
  apiKey: string;
  messagingProfileId: string;
  fromE164?: string;
  /**
   * Tenant's approved Telnyx RCS agent id. Set only by
   * `getTelnyxMessagingForBusiness(..., { resolveRcs: true })` when the tenant
   * is RCS-eligible (enterprise tier + rcs_enabled + agent approved).
   * When present, `sendTelnyxSms` goes RCS-first with automatic SMS fallback.
   */
  rcsAgentId?: string | null;
};

/**
 * Tiers entitled to the RCS channel (mirror of _shared/channel_settings.ts).
 *
 * Enterprise-only (decided Jul 18 2026 after testing-phase findings): an RCS
 * inbound carries only the agent id, no recipient DID, so a shared agent
 * cannot route replies for more than one tenant, and the agent's verified
 * brand replaces the tenant's own identity on the handset. Tenant RCS
 * therefore requires a dedicated per-tenant agent (own Google verification,
 * own Telnyx carrier fees), sold as an Enterprise line item.
 */
export function rcsTierAllowed(tier: string | null | undefined): boolean {
  return tier === "enterprise";
}

export function readTelnyxMessagingConfig(
  env: Record<string, string | undefined> = process.env
): TelnyxMessagingConfig {
  const apiKey = env.TELNYX_API_KEY;
  const messagingProfileId = env.TELNYX_MESSAGING_PROFILE_ID;
  if (!apiKey || !messagingProfileId) {
    throw new Error("Missing Telnyx messaging configuration (TELNYX_API_KEY, TELNYX_MESSAGING_PROFILE_ID)");
  }
  return {
    apiKey,
    messagingProfileId,
    fromE164: env.TELNYX_SMS_FROM_E164
  };
}

/**
 * Merge platform Telnyx credentials with per-business messaging profile / from-number when set (§1).
 *
 * Pass `opts.resolveRcs: true` for CUSTOMER-FACING sends (dashboard composer,
 * assistant tool-calls, voice follow-up SMS) to also resolve the tenant's RCS
 * channel eligibility. Platform-operational sends (owner alerts, provisioning
 * notifications) omit it and stay plain SMS. The RCS gate is a three-way AND,
 * tier allows ∧ rcs_enabled ∧ agent id set, and any lookup error resolves to
 * no-RCS (fail-safe: SMS always works).
 */
export async function getTelnyxMessagingForBusiness(
  businessId: string | null | undefined,
  client?: Awaited<ReturnType<typeof createSupabaseServiceClient>>,
  opts?: { resolveRcs?: boolean }
): Promise<TelnyxMessagingConfig> {
  const base = readTelnyxMessagingConfig();
  if (!businessId) return base;
  const db = client ?? (await createSupabaseServiceClient());
  const { data } = await db
    .from("business_telnyx_settings")
    .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  const profile = data?.telnyx_messaging_profile_id as string | null | undefined;
  const from = data?.telnyx_sms_from_e164 as string | null | undefined;
  const config: TelnyxMessagingConfig = {
    apiKey: base.apiKey,
    messagingProfileId: profile && profile.length > 0 ? profile : base.messagingProfileId,
    fromE164: from && from.length > 0 ? from : base.fromE164
  };
  if (opts?.resolveRcs) {
    config.rcsAgentId = await resolveRcsAgentIdForBusiness(db, businessId);
  }
  return config;
}

/**
 * Resolve the tenant's RCS agent id, or null when sends must stay plain SMS.
 * Node-side mirror of supabase/functions/_shared/channel_settings.ts.
 */
export async function resolveRcsAgentIdForBusiness(
  db: Awaited<ReturnType<typeof createSupabaseServiceClient>>,
  businessId: string
): Promise<string | null> {
  const { data: biz, error: bizErr } = await db
    .from("businesses")
    .select("tier")
    .eq("id", businessId)
    .maybeSingle();
  if (bizErr || !rcsTierAllowed((biz as { tier?: string | null } | null)?.tier)) return null;

  const { data, error } = await db
    .from("business_channel_settings")
    .select("rcs_agent_id, rcs_enabled")
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) return null;
  const row = data as { rcs_agent_id?: string | null; rcs_enabled?: boolean } | null;
  if (!row?.rcs_enabled) return null;
  const agentId = (row.rcs_agent_id ?? "").trim();
  return agentId.length > 0 ? agentId : null;
}

/**
 * Whether composer sends for this business will actually go RCS-first.
 * Mirrors the exact precondition in `sendTelnyxSms`, an approved agent id
 * AND a concrete from-number for the SMS fallback, so UI hints (channel
 * badge, segment warnings) never claim RCS while sends fall through to plain
 * SMS. Any config/lookup error resolves to false (plain-SMS hints are the
 * safe default).
 */
export async function rcsChannelActiveForBusiness(
  db: Awaited<ReturnType<typeof createSupabaseServiceClient>>,
  businessId: string
): Promise<boolean> {
  try {
    const cfg = await getTelnyxMessagingForBusiness(businessId, db, { resolveRcs: true });
    return Boolean((cfg.rcsAgentId ?? "").trim() && cfg.fromE164);
  } catch {
    return false;
  }
}

export type SendTelnyxSmsOptions = {
  fetchImpl?: typeof fetch;
  /** Telnyx supports Idempotency-Key for at-most-once sends (§10). Encoded to `[A-Za-z0-9_-]{1,255}` at send time so colon-separated logical keys cannot 400/10015. */
  idempotencyKey?: string;
  /**
   * When set, meters this send against the business's monthly pool of text
   * units before calling Telnyx: one unit per carrier part for SMS (GSM-7
   * 160/153 chars, UCS-2 70/67), flat 2.2 for MMS. If the HTTP request
   * fails after metering, the same units are released so quota is not
   * consumed.
   *
   * NOTHING is exempt from metering (Jul 14 2026 policy), the difference
   * between traffic classes is only what happens AT the cap, via
   * `meterMode`.
   */
  meterBusinessId?: string;
  /**
   * How the cap applies to the metered send (requires `meterBusinessId`):
   *
   *   - "reserve" (default), customer-facing traffic: row-locked reserve
   *     via try_reserve_sms_outbound_slot; over-cap sends are REFUSED
   *     (throws "Monthly SMS limit reached").
   *   - "operational", owner/platform/compliance traffic (alerts,
   *     provisioning notices, teammate acks): counts via
   *     meter_sms_operational_send, plan slot, bonus spill, or explicit
   *     overage, but is never refused and never throttled. The cap alert
   *     must outrun the cap it reports, and STOP/HELP/START replies are
   *     legally required.
   */
  meterMode?: "reserve" | "operational";
  /**
   * Per-business outbound throttle (application-level MPS cap, §16). Call sms_outbound_
   * rate_check before the send. Defaults to 10 messages / second per business (aligns
   * with Telnyx long-code throughput). Set to 0 to disable. Only consulted when
   * meterBusinessId is set (platform-operational messages bypass throttling).
   */
  throttleMaxPerSecond?: number;
  /**
   * Publicly fetchable media URLs to attach (MMS). When set, the send skips
   * the RCS-first branch (RCS rich media is not wired) and goes out as plain
   * MMS via `/v2/messages` `media_urls`. An MMS meters as a flat 2.2 text
   * units (MMS_TEXT_UNITS): Telnyx bills the whole MMS as one message
   * regardless of media size, at ~2.2x the blended per-part SMS cost.
   */
  mediaUrls?: string[];
  /**
   * Per-message channel override. `"sms"` skips the RCS-first branch even
   * when the tenant's config carries an approved agent id, so the message
   * goes out as plain SMS from the tenant's own number (composer "send as
   * SMS" toggle). Metering is identical on both channels.
   */
  forceChannel?: "sms";
};

type TelnyxMessageResponse = { data?: { id?: string } };

export type SendTelnyxSmsResult = {
  /** Telnyx message id. */
  id: string;
  /**
   * Channel the accepted send went out on: "rcs" = RCS-first with Telnyx-side
   * SMS fallback; "sms" = plain SMS (including when an RCS API rejection made
   * us re-send plain). Persist this on message logs so threads can badge it.
   */
  channel: "sms" | "rcs";
  /** Set when this send reserved a usage_meter_charges row. */
  chargeId?: string;
};

type ReserveSlotResult = {
  ok?: boolean;
  reason?: string;
  source?: string;
  /** Quota window the RPC decided in; keys the once-per-window cap alert. */
  window_start?: string | null;
  /** usage_meter_charges id. Release refunds this row, not a guessed pack. */
  charge_id?: string | null;
};

const DEFAULT_THROTTLE_MAX_PER_SECOND = 10;

/** Maps try_reserve_sms_outbound_slot JSON to a user-facing error (tests assert stable reasons). */
export function reserveSlotFailureMessage(result: ReserveSlotResult | null): string {
  const r = result?.reason;
  if (r === "monthly_sms_limit") return "Monthly SMS limit reached";
  if (r === "no_business") return "Business not found";
  if (r === "throttled") return "SMS throughput throttled (please retry in a moment)";
  if (r === "destination_blocked") return "Texting this destination is not supported";
  if (r === "destination_unknown") return "Unrecognized destination country for this number";
  if (r === "destination_velocity")
    return "Too many texts to this country in the last hour (limit resets shortly)";
  if (r && r.length > 0) return `SMS quota blocked: ${r}`;
  return "SMS quota blocked";
}

/**
 * Send a customer message via Telnyx Messaging API v2.
 *
 * When `config.rcsAgentId` is set (tenant is RCS-eligible) AND the config has
 * a concrete from-number for the SMS fallback, the message goes out RCS-first
 * (`POST /v2/messages/rcs`: verified-brand sender, read receipts on
 * Android/iOS 18+) with Telnyx-side automatic SMS fallback to non-RCS
 * handsets. If the RCS endpoint itself rejects the request (agent revoked,
 * destination not RCS-routable, etc.) we re-send as plain SMS in the same
 * call so the customer never loses a message to channel plumbing. Metering
 * (`try_reserve_sms_outbound_slot`) is identical on both channels, one
 * monthly pool regardless of channel, per the plan.
 *
 * @returns Telnyx message id + the channel that accepted the send
 */
export async function sendTelnyxSms(
  config: TelnyxMessagingConfig,
  toE164: string,
  text: string,
  options?: SendTelnyxSmsOptions
): Promise<SendTelnyxSmsResult> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  let meterClient: Awaited<ReturnType<typeof createSupabaseServiceClient>> | undefined;
  let reservedSlot = false;
  let reservedFromBonus = false;
  let reservedChargeId: string | null = null;
  // Set the moment Telnyx ACCEPTS a request (2xx). From then on a charge
  // may exist, so the units are never refunded (refund policy: only
  // provable non-charges are released).
  let telnyxAccepted = false;
  const businessId = options?.meterBusinessId;
  const meterMode = options?.meterMode ?? "reserve";
  // Billable units this send costs against the monthly cap: one per carrier
  // part for SMS, flat 2.2 for MMS. Computed on the exact body Telnyx bills
  // and reused verbatim by the release below so a failed send refunds what
  // the reserve charged.
  //
  // RCS-first sends deliberately charge the SMS-fallback bound: even after
  // the RCS API accepts, Telnyx decides PER HANDSET whether each delivery
  // goes out as RCS or as the multi-part SMS fallback, so the delivered
  // channel is unknowable at reserve time. Charging the fallback bound is
  // conservative and consistent; in practice RCS is enterprise-only
  // (rcsTierAllowed), where smsPerMonth is Infinity unless a deal sets an
  // explicit enterprise_limits override.
  //
  // International destinations multiply the units by their cost ratio over
  // the blended US per-part rate (destination-rates.ts): a Danish message
  // costs ~18x, so it consumes ~18x the allowance. That is the whole
  // support-every-country model: no separate caps, the cap just charges
  // what the destination costs.
  const destinationCountry = smsDestinationCountry(toE164);
  const isInternational = isInternationalSmsDestination(destinationCountry);
  const mediaCount = (options?.mediaUrls ?? []).filter((u) => u.length > 0).length;

  // International + media is refused BEFORE any metering: the P2P gateway
  // cannot carry MMS and the tenant's A2P number cannot reach the
  // destination. Refusing up front costs the tenant zero units and never
  // touches Telnyx, per the refund policy (only provable non-charges are
  // free; this send provably never happens).
  if (isInternational && mediaCount > 0) {
    throw new Error(INTERNATIONAL_MMS_ERROR);
  }

  // A send on the alpha-sender profile must carry NO from-number at all:
  // the profile's registered alphanumeric identity IS the sender, and any
  // phone-number `from` (the tenant's, or the gateway substitution below)
  // would override it at Telnyx. Enforced here at the seam so every
  // caller is protected, not just the ones that remembered to clear
  // `fromE164` (Bugbot on PR #1229: gateway + alpha env both set would
  // have stamped the P2P number over the alpha identity).
  const alphaProfile = intlAlphaProfileId();
  const isAlphaProfileSend = alphaProfile !== null && config.messagingProfileId === alphaProfile;
  // International sends substitute the dedicated P2P gateway as the visible
  // from-number (tenant A2P long codes cannot originate international).
  // With no gateway configured, behavior is unchanged: the send keeps the
  // tenant number and fails at Telnyx as before, so env rollout order is
  // safe. Metering below stays keyed to the TENANT either way.
  const gatewayFrom = isInternational && !isAlphaProfileSend ? internationalGatewayFrom() : null;
  const effectiveFrom = isAlphaProfileSend ? undefined : (gatewayFrom ?? config.fromE164);

  const textUnits =
    smsTextUnits(text, { mediaCount }) * smsDestinationMultiplier(destinationCountry);

  if (businessId && meterMode === "operational") {
    // Owner/platform/compliance traffic: ALWAYS counted, never refused and
    // never throttled (the cap alert must outrun the cap it reports).
    // Metering failures log-and-continue for the same reason.
    meterClient = await createSupabaseServiceClient();
    const { data: res, error } = await meterClient.rpc("meter_sms_operational_send", {
      p_business_id: businessId,
      p_text_units: textUnits
    });
    if (error) {
      console.warn("sendTelnyxSms: operational meter failed (send continues)", error.message);
    } else {
      const counted = res as { counted?: boolean; source?: string; charge_id?: unknown } | null;
      if (counted?.counted === true) {
        reservedSlot = true;
        reservedFromBonus = counted.source === "bonus" || counted.source === "split";
        reservedChargeId = typeof counted.charge_id === "string" ? counted.charge_id : null;
      }
    }
  } else if (businessId) {
    meterClient = await createSupabaseServiceClient();

    // Throughput throttle first: refuses fast when a runaway notification loop would
    // otherwise burn through the monthly reserve before we learn anything is wrong.
    const throttleMax = options?.throttleMaxPerSecond ?? DEFAULT_THROTTLE_MAX_PER_SECOND;
    if (throttleMax > 0) {
      const { data: tRaw, error: tErr } = await meterClient.rpc("sms_outbound_rate_check", {
        p_business_id: businessId,
        p_max_per_window: throttleMax,
        p_window_seconds: 1
      });
      if (tErr) {
        // Fail open on throttle-check DB errors: quota reservation below still enforces
        // the monthly cap, and a throttle outage is strictly preferable to dropping
        // legitimate customer traffic. Surface in logs for operators.
        console.warn("sendTelnyxSms: sms_outbound_rate_check failed (fail-open)", tErr.message);
      } else {
        const tRes = tRaw as ReserveSlotResult | null;
        if (tRes && tRes.ok === false) {
          throw new Error(reserveSlotFailureMessage(tRes));
        }
      }
    }

    const { data: res, error } = await meterClient.rpc("try_reserve_sms_outbound_slot", {
      p_business_id: businessId,
      p_text_units: textUnits,
      // Destination gate: SQL refuses denylisted/unknown-country/velocity-
      // capped destinations atomically with the reserve, records the
      // per-country history, and writes the first-new-country operator
      // alert into system_logs itself.
      p_destination_e164: toE164
    });
    if (error) {
      throw new Error(`sendTelnyxSms: quota reserve failed: ${error.message}`);
    }
    let gate = res as ReserveSlotResult | null;
    if (!gate?.ok && gate?.reason === "monthly_sms_limit") {
      // A pack purchase in the same second should unblock this send. Alerting
      // here would tell the owner texting is paused and spend the only
      // warning for the billing window.
      const recovered = await retrySmsReserveAfterAutoReload({
        businessId,
        textUnits,
        destinationE164: toE164,
        rpc: (fn, args) => meterClient!.rpc(fn, args),
        appUrl: process.env.NEXT_PUBLIC_APP_URL ?? "",
        bearer: process.env.INTERNAL_CRON_SECRET ?? "",
        fetchFn: fetchImpl
      });
      if (recovered?.ok) gate = recovered;
    }
    if (!gate?.ok) {
      if (gate?.reason === "monthly_sms_limit") {
        // One urgent owner alert per month when the cap first blocks a send,
        // so the owner learns about it before customers report silence.
        await sendCapAlertOnce(meterClient, {
          businessId,
          kind: "sms_monthly",
          periodKey: smsCapPeriodKey(gate?.window_start),
          notifyUrl: `${process.env.NEXT_PUBLIC_SUPABASE_URL ?? ""}/functions/v1/notifications`,
          bearer: notificationsWebhookBearer(),
          payload: { surface: "app_send_sms" },
          fetchFn: fetchImpl
        });
      }
      throw new Error(reserveSlotFailureMessage(gate));
    }
    reservedSlot = true;
    reservedFromBonus = gate.source === "bonus" || gate.source === "split";
    reservedChargeId = typeof gate.charge_id === "string" ? gate.charge_id : null;
  }

  const releaseIfNeeded = async (): Promise<void> => {
    if (!reservedSlot || !businessId || !meterClient) return;
    if (telnyxAccepted) {
      // Telnyx took the request; refunding here could hand back units for a
      // message that was (or will be) delivered and billed.
      console.error(
        "sendTelnyxSms: keeping metered units after Telnyx accepted (charge may exist)"
      );
      return;
    }
    const { error: relErr } = await meterClient.rpc("release_sms_outbound_slot", {
      p_business_id: businessId,
      // Bonus-sourced reserves consumed purchased texts; refund them to the grant.
      p_refund_bonus: reservedFromBonus,
      // Refund exactly what the reserve charged (same computed units).
      p_text_units: textUnits,
      ...(reservedChargeId ? { p_charge_id: reservedChargeId } : {})
    });
    if (relErr) {
      // Leave reservedSlot=true so any retry on this path (or an upstream wrapper calling
      // releaseIfNeeded again) re-attempts the release. Silently flipping it to false on
      // error would strand the monthly-quota slot on the `businesses` row in the DB with
      // no client-side retry path, a long-lived quota leak until manual reconciliation.
      console.error("sendTelnyxSms: release_sms_outbound_slot failed (will keep slot flagged)", relErr.message);
      return;
    }
    reservedSlot = false;
  };

  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json"
    };
    const idempotencyKey = toTelnyxIdempotencyKey(options?.idempotencyKey);
    if (idempotencyKey) {
      headers["Idempotency-Key"] = idempotencyKey;
    }

    const mediaUrls = (options?.mediaUrls ?? []).filter((u) => u.length > 0);

    const rcsAgentId = (config.rcsAgentId ?? "").trim();
    // Media sends bypass RCS-first: the RCS payload here only carries text,
    // so an image would be silently dropped on the rich channel. Plain MMS
    // delivers it everywhere. forceChannel: "sms" is the caller's explicit
    // per-message opt-out (composer toggle).
    if (
      options?.forceChannel !== "sms" &&
      !isInternational &&
      mediaUrls.length === 0 &&
      rcsAgentId &&
      config.fromE164
    ) {
      const rcsRes = await fetchImpl("https://api.telnyx.com/v2/messages/rcs", {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent_id: rcsAgentId,
          to: toE164,
          messaging_profile_id: config.messagingProfileId,
          type: "RCS",
          agent_message: { content_message: { text } },
          // Telnyx delivers this as plain SMS from the tenant's existing
          // number when the handset/carrier has no RCS (3072-char cap).
          sms_fallback: { from: config.fromE164, text: text.slice(0, 3072) }
        })
      });
      if (rcsRes.ok) {
        const json = (await rcsRes.json()) as TelnyxMessageResponse;
        const id = json.data?.id;
        if (id) {
          return reservedChargeId ? { id, channel: "rcs", chargeId: reservedChargeId } : { id, channel: "rcs" };
        }
        // 2xx without a message id: Telnyx did not durably create the message
        // (nothing to track or reconcile). Treat it like a rejection and
        // deliver over plain SMS, same behavior as the inbound worker.
        console.warn("sendTelnyxSms: RCS 2xx with no message id, falling back to SMS");
      } else {
        // RCS API rejection (agent revoked, destination not routable, …): fall
        // through to plain SMS so channel plumbing never drops a customer
        // message. Warn so operators see misconfigured agents.
        const errText = await rcsRes.text();
        console.warn(
          `sendTelnyxSms: RCS send rejected (${rcsRes.status}), falling back to SMS: ${errText.slice(0, 300)}`
        );
      }
    }

    const body: Record<string, string | string[]> = {
      to: toE164,
      text,
      messaging_profile_id: config.messagingProfileId
    };
    if (effectiveFrom) {
      body.from = effectiveFrom;
    }
    if (mediaUrls.length > 0) {
      body.media_urls = mediaUrls;
    }

    const res = await fetchImpl("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Telnyx SMS error: ${res.status} ${errText.slice(0, 500)}`);
    }

    // Refund policy: units come back ONLY when Telnyx provably did not
    // charge (a rejection before acceptance). The 2xx is the acceptance
    // boundary, so the flag is set BEFORE body parsing: a JSON parse throw
    // after a 2xx must also keep the units (Bugbot).
    telnyxAccepted = true;

    const json = (await res.json()) as TelnyxMessageResponse;
    const id = json.data?.id;
    if (!id) {
      // A 2xx without an id means Telnyx ACCEPTED the request, so a charge
      // may exist; keep the units and surface the anomaly loudly instead of
      // refunding a possibly delivered message.
      console.error(
        "sendTelnyxSms: 2xx without message id; keeping metered units (charge may exist)"
      );
      throw new Error("Telnyx SMS: missing message id in response");
    }

    return reservedChargeId ? { id, channel: "sms", chargeId: reservedChargeId } : { id, channel: "sms" };
  } catch (err) {
    await releaseIfNeeded();
    throw err;
  }
}
