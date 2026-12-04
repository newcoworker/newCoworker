/**
 * Scheduled SMS dispatch (Standard/Enterprise perk, tier relaunch).
 *
 * Owners queue texts for a future send time from the dashboard
 * (`/api/dashboard/messages/schedule`); the scheduled-sms-sweep Edge cron
 * calls processDueScheduledSms every minute to dispatch what's due.
 *
 * Per-row gate chain (each failure marks THAT row and moves on, one bad row
 * must never wedge the batch):
 *   1. tier still allows (standard/enterprise, a downgrade between
 *      scheduling and dispatch voids the perk; a held MCP text is a
 *      deferral of a send the owner already asked for, not the perk, so
 *      created_by='mcp' still dispatches on Starter)
 *   2. CTIA opt-out (sms_is_opted_out) → canceled, not failed
 *   3. Telnyx messaging configured for the tenant
 *   4. monthly SMS cap (try_reserve_sms_outbound_slot, owner-scheduled
 *      sends are customer-facing and metered like any other outbound)
 *   5. Telnyx send (idempotency key scheduled_sms:<id> is encoded to the
 *      Telnyx-allowed charset at the shared client, so a colon in the
 *      logical key cannot 400; stale-claim retries stay safe)
 *
 * Dependency-injected (structural supabase type + fetchFn) so this is
 * unit-tested from vitest under the shared 100% coverage gate, mirroring
 * missed_call_autotext.ts / cap_alerts.ts.
 */

import { telnyxSendSms } from "./telnyx_sms_compliance.ts";
import { gsmSafeSmsText } from "./ai_flows/compliance.ts";
import { resolveSmsSender } from "./ai_flows/sender_identity.ts";
import { guardLeadOutboundSms } from "./sms_outbound_guard.ts";
import { guardBookingClaimText } from "./booking_claim_guard.ts";
import { resolveRcsAgentId } from "./channel_settings.ts";
import { sendCapAlertOnce, smsCapPeriodKey } from "./cap_alerts.ts";
import { retrySmsReserveAfterAutoReload } from "./sms_cap_recovery.ts";
import { smsTextUnits } from "./sms_text_units.ts";
import { smsDestinationCountry, smsDestinationMultiplier } from "./sms_destination_rates.ts";
import { isContactDoNotContact } from "./do_not_contact.ts";
import {
  isContactPhoneUnreachable,
  PHONE_UNREACHABLE_SKIP_REASON
} from "./phone_unreachable.ts";

type Row = { data: unknown; error: { message: string } | null };

export interface ScheduledSmsSupabase {
  from(table: string): {
    select(columns: string): {
      eq(column: string, value: string): {
        maybeSingle(): PromiseLike<Row>;
      };
    };
    update(values: Record<string, unknown>): {
      eq(column: string, value: string): PromiseLike<Row>;
    };
    insert(values: Record<string, unknown>): PromiseLike<Row>;
  };
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<Row>;
}

export type ScheduledSmsRow = {
  id: string;
  business_id: string;
  to_e164: string;
  body: string;
  /**
   * Who queued it: 'owner' (dashboard "Send later"), 'sms_coworker'
   * (the schedule_text tool), 'warm_call_followup' (a missed warm call
   * deferred for quiet hours), or 'mcp' (a held MCP text deferred until
   * quiet hours end). Decides whether the body is encoding-normalized
   * on the way out, see `dispatchBody`, and whether a Starter tenant
   * still dispatches it, see `scheduledSmsTierAllowed`.
   */
  created_by?: string | null;
};

export type ScheduledSmsOutcome = {
  id: string;
  status: "sent" | "canceled" | "failed";
  /** Machine-readable detail; unset on "sent". */
  detail?: string;
};

/**
 * The body to actually put on the wire.
 *
 * A body the TEXTING COWORKER queued is model output, and the model reaches
 * for characters that are not in GSM-7: curly apostrophes, em dashes, and
 * above all the U+202F that `Intl.DateTimeFormat` puts before AM/PM in every
 * formatted clock time, which a reminder text quotes by definition. One of
 * them re-encodes the whole message as UCS-2 and cuts the per-segment budget
 * from 153 characters to 67, doubling what the send costs against the tenant's
 * monthly allowance while looking identical. So it gets the same
 * `gsmSafeSmsText` pass every AiFlow send has always had. A held MCP text
 * is model-written too, so it gets the same pass.
 *
 * A body the OWNER typed into the dashboard composer is left exactly as
 * written. Their composer warns them about encoding as they type
 * (SmsSegmentHint in "verbatim" mode) and quietly rewriting someone's own
 * words is a different thing from cleaning up the model's.
 */
export function dispatchBody(row: ScheduledSmsRow): string {
  return row.created_by === "sms_coworker" ||
    row.created_by === "warm_call_followup" ||
    row.created_by === "mcp"
    ? gsmSafeSmsText(row.body)
    : row.body;
}

/**
 * Tiers entitled to scheduled + template SMS.
 *
 * A held MCP text is a deferral of a send the owner already asked for, not
 * the Standard queue-for-later perk, so a created_by='mcp' row still
 * dispatches on Starter. Every other creator still fails there.
 */
export function scheduledSmsTierAllowed(
  tier: string | null | undefined,
  createdBy?: string | null
): boolean {
  if (tier === "standard" || tier === "enterprise") return true;
  return createdBy === "mcp" && tier === "starter";
}

/** Claim batch size per sweep run (the RPC clamps to 1..100 anyway). */
export const SCHEDULED_SMS_BATCH_SIZE = 25;

export async function processDueScheduledSms(
  supabase: ScheduledSmsSupabase,
  opts: {
    telnyxApiKey: string;
    /** Env fallbacks (TELNYX_MESSAGING_PROFILE_ID / TELNYX_SMS_FROM_E164). */
    defaultMessagingProfileId: string;
    defaultFromE164: string;
    /** `${SUPABASE_URL}/functions/v1/notifications` + cron bearer for the
     * once-per-period SMS cap alert. Omit to skip alerting. */
    notifyUrl?: string;
    notifyBearer?: string;
    /**
     * Next app origin and cron bearer for a synchronous SMS pack purchase
     * when the cap blocks this send. Omit to read them from the Deno env
     * (the sweep does). Unit tests omit both, so a cap hit still alerts.
     */
    platformUrl?: string;
    cronBearer?: string;
    /**
     * Scope the claim to one tenant. The per-tenant VPS worker passes its
     * own BUSINESS_ID (fixed at deploy time) so it never touches another
     * tenant's rows. Omit it and the claim spans all businesses: the
     * central sweep passes nothing during migration.
     */
    businessId?: string;
    batchSize?: number;
    fetchFn?: typeof fetch;
  }
): Promise<{ claimed: number; outcomes: ScheduledSmsOutcome[] }> {
  const { data: claimedRaw, error: claimErr } = await supabase.rpc("claim_due_scheduled_sms", {
    p_limit: opts.batchSize ?? SCHEDULED_SMS_BATCH_SIZE,
    ...(opts.businessId ? { p_business_id: opts.businessId } : {})
  });
  if (claimErr) throw new Error(`claim_due_scheduled_sms: ${claimErr.message}`);
  const rows = (Array.isArray(claimedRaw) ? claimedRaw : []) as ScheduledSmsRow[];

  const outcomes: ScheduledSmsOutcome[] = [];
  for (const row of rows) {
    outcomes.push(await dispatchOne(supabase, row, opts));
  }
  return { claimed: rows.length, outcomes };
}

async function markRow(
  supabase: ScheduledSmsSupabase,
  id: string,
  values: Record<string, unknown>
): Promise<void> {
  try {
    const { error } = await supabase.from("scheduled_sms").update(values).eq("id", id);
    if (error) console.error("scheduled_sms mark failed", id, error.message);
  } catch (err) {
    // A row left in 'sending' is reclaimed by the sweep after 10 minutes and
    // the Telnyx idempotency key dedupes the retry, so swallowing is safe.
    console.error("scheduled_sms mark threw", id, err instanceof Error ? err.message : String(err));
  }
}

async function dispatchOne(
  supabase: ScheduledSmsSupabase,
  row: ScheduledSmsRow,
  opts: Parameters<typeof processDueScheduledSms>[1]
): Promise<ScheduledSmsOutcome> {
  const fail = async (detail: string): Promise<ScheduledSmsOutcome> => {
    await markRow(supabase, row.id, { status: "failed", error: detail });
    return { id: row.id, status: "failed", detail };
  };
  try {
    // Stale-claim retry guard: the outbound-log row (unique on
    // scheduled_sms_id) is the durable "Telnyx accepted this" marker, written
    // before the queue row flips to 'sent'. If a previous attempt delivered
    // but the sent-mark failed, short-circuit here, never reserve a second
    // metered slot or double-post the thread entry.
    const { data: priorLog } = await supabase
      .from("sms_outbound_log")
      .select("telnyx_message_id")
      .eq("scheduled_sms_id", row.id)
      .maybeSingle();
    if (priorLog) {
      const priorMid =
        (priorLog as { telnyx_message_id?: string | null }).telnyx_message_id ?? null;
      await markRow(supabase, row.id, {
        status: "sent",
        sent_at: new Date().toISOString(),
        telnyx_message_id: priorMid,
        error: null
      });
      return { id: row.id, status: "sent" };
    }

    const { data: bizData, error: bizErr } = await supabase
      .from("businesses")
      .select("tier")
      .eq("id", row.business_id)
      .maybeSingle();
    if (bizErr) return await fail(`business_lookup:${bizErr.message}`);
    const tier = (bizData as { tier?: string | null } | null)?.tier ?? null;
    if (!scheduledSmsTierAllowed(tier, row.created_by)) return await fail("tier_not_allowed");

    // Opt-out is a recipient decision, not a system fault → canceled. A
    // lookup error fails toward NOT sending (scheduled texts are
    // marketing-adjacent; never risk texting an opted-out number).
    const { data: optedRaw, error: optErr } = await supabase.rpc("sms_is_opted_out", {
      p_business_id: row.business_id,
      p_sender_e164: row.to_e164
    });
    if (optErr) return await fail(`opt_out_lookup:${optErr.message}`);
    if (optedRaw === true) {
      await markRow(supabase, row.id, { status: "canceled", error: "recipient_opted_out" });
      return { id: row.id, status: "canceled", detail: "recipient_opted_out" };
    }

    // Asked not to be contacted (a call or a plain-language text). Same
    // posture as opt-out: cancel the row, and a lookup error fails closed.
    try {
      if (await isContactDoNotContact(supabase, row.business_id, row.to_e164)) {
        await markRow(supabase, row.id, { status: "canceled", error: "do_not_contact" });
        return { id: row.id, status: "canceled", detail: "do_not_contact" };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return await fail(`do_not_contact_lookup:${message}`);
    }

    // Flagged unreachable after a wrong-person call (or a dead carrier
    // number): the number does not reach the contact, so a scheduled text
    // to it is canceled, never sent. Same posture as do-not-contact above
    // it, and a lookup error fails closed the same way.
    try {
      if (await isContactPhoneUnreachable(supabase, row.business_id, row.to_e164)) {
        await markRow(supabase, row.id, {
          status: "canceled",
          error: PHONE_UNREACHABLE_SKIP_REASON
        });
        return { id: row.id, status: "canceled", detail: PHONE_UNREACHABLE_SKIP_REASON };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return await fail(`phone_unreachable_lookup:${message}`);
    }

    const { data: tsetData } = await supabase
      .from("business_telnyx_settings")
      .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
      .eq("business_id", row.business_id)
      .maybeSingle();
    const tset = tsetData as
      | { telnyx_messaging_profile_id?: string | null; telnyx_sms_from_e164?: string | null }
      | null;
    const messagingProfileId =
      (tset?.telnyx_messaging_profile_id ?? "").length > 0
        ? String(tset?.telnyx_messaging_profile_id)
        : opts.defaultMessagingProfileId;
    // Same shared resolver the ai-flow-worker and the recovery script use,
    // so the number this path sends from cannot drift from the one the
    // dry run prints.
    const fromE164 =
      resolveSmsSender({
        tenantFromE164: tset?.telnyx_sms_from_e164 ?? null,
        envFromE164: opts.defaultFromE164
      }).from ?? "";
    if (!opts.telnyxApiKey || !messagingProfileId) return await fail("no_messaging");

    // Metered on the normalized body so the units charged describe the bytes
    // that go on the wire, not the ones the model happened to type.
    // Owner-typed rows stay verbatim. Model-written rows get the shared
    // once-per-thread footer, and a cut-off sentence is not sent.
    let outboundBody = dispatchBody(row);
    if (row.created_by === "sms_coworker" || row.created_by === "warm_call_followup") {
      const guarded = await guardLeadOutboundSms(supabase, {
        businessId: row.business_id,
        toE164: row.to_e164,
        body: outboundBody
      });
      if (!guarded.ok) {
        console.warn("scheduled sms looks cut off and was not sent", row.id, guarded.reason);
        return await fail(`incomplete_sms:${guarded.reason}`);
      }
      outboundBody = guarded.text;
    }
    // Booking confirmations only after a confirmed booking (NCPO brief,
    // Brian Dec 4 audit pt1418u): an owner-scheduled or held MCP text
    // stating a booked time is checked against live bookings for this
    // contact and time, and rewritten to neutral wording with a team
    // alert when no booking backs it. Runs before metering so the
    // reserved units match the body that goes out. Only when the platform
    // URL is configured; without it there is no route to check against,
    // and the row sends as scheduled. A text that states no booking never
    // calls the route.
    if (opts.platformUrl && opts.cronBearer) {
      try {
        const claimed = await guardBookingClaimText({
          businessId: row.business_id,
          body: outboundBody,
          customerText: "",
          customerPhone: row.to_e164,
          timezone: null,
          platformBaseUrl: opts.platformUrl,
          bearer: opts.cronBearer,
          path: "scheduled_sms",
          ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {})
        });
        if (claimed.rewritten) {
          console.warn("scheduled sms booking claim rewritten", {
            row_id: row.id,
            reason: claimed.reason
          });
        }
        outboundBody = claimed.body;
        // The guard catches its own fetch and parse failures and returns a
        // fallback, so this only fires if the guard itself throws before its
        // try block, which the truthy platform check above rules out for
        // configured callers.
        /* v8 ignore start */
      } catch (err) {
        console.error("scheduled sms booking claim guard failed", row.id, err);
      }
        /* v8 ignore stop */
    }
    const scheduledUnits =
      smsTextUnits(outboundBody) * smsDestinationMultiplier(smsDestinationCountry(row.to_e164));
    const { data: reserveRaw, error: reserveErr } = await supabase.rpc(
      "try_reserve_sms_outbound_slot",
      { p_business_id: row.business_id, p_text_units: scheduledUnits, p_destination_e164: row.to_e164 }
    );
    if (reserveErr) return await fail(`sms_reserve:${reserveErr.message}`);
    let reserve = reserveRaw as {
      ok?: boolean;
      reason?: string;
      source?: string;
      window_start?: string | null;
      charge_id?: string | null;
    } | null;
    if (!reserve?.ok && (reserve?.reason ?? "monthly_sms_limit") === "monthly_sms_limit") {
      const recovered = await retrySmsReserveAfterAutoReload({
        businessId: row.business_id,
        textUnits: scheduledUnits,
        destinationE164: row.to_e164,
        rpc: (fn, args) => supabase.rpc(fn, args),
        appUrl: opts.platformUrl,
        bearer: opts.cronBearer,
        ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {})
      });
      if (recovered?.ok) reserve = recovered;
    }
    if (!reserve?.ok) {
      const reason = reserve?.reason ?? "monthly_sms_limit";
      if (reason === "monthly_sms_limit" && opts.notifyUrl && opts.notifyBearer) {
        await sendCapAlertOnce(supabase, {
          businessId: row.business_id,
          kind: "sms_monthly",
          periodKey: smsCapPeriodKey(reserve?.window_start),
          notifyUrl: opts.notifyUrl,
          bearer: opts.notifyBearer,
          payload: { trigger: "scheduled_sms" },
          ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {})
        });
      }
      return await fail(`sms_cap:${reason}`);
    }

    const release = async () => {
      const { error } = await supabase.rpc("release_sms_outbound_slot", {
        p_business_id: row.business_id,
        p_refund_bonus: reserve.source === "bonus" || reserve.source === "split",
        p_text_units: scheduledUnits,
        ...(typeof reserve.charge_id === "string" ? { p_charge_id: reserve.charge_id } : {})
      });
      if (error) console.error("release_sms_outbound_slot", row.id, error.message);
    };

    let send: Awaited<ReturnType<typeof telnyxSendSms>>;
    try {
      send = await telnyxSendSms({
        apiKey: opts.telnyxApiKey,
        messagingProfileId,
        ...(fromE164 ? { fromE164 } : {}),
        toE164: row.to_e164,
        text: outboundBody,
        // Stale-claim retries (sweep died mid-dispatch) reuse this key, so
        // Telnyx dedupes instead of double-texting the customer.
        idempotencyKey: `scheduled_sms:${row.id}`,
        rcsAgentId: await resolveRcsAgentId(supabase, row.business_id, tier),
        ...(opts.fetchFn ? { fetchImpl: opts.fetchFn } : {})
      });
    } catch (sendErr) {
      await release();
      return await fail(sendErr instanceof Error ? sendErr.message : String(sendErr));
    }
    if (!send.ok) {
      await release();
      return await fail(`telnyx_${send.status}`);
    }

    let messageId: string | null = null;
    try {
      messageId = (JSON.parse(send.body) as { data?: { id?: string } })?.data?.id ?? null;
    } catch {
      messageId = null;
    }

    // The log row doubles as the idempotency marker (see the stale-claim
    // guard above); its unique scheduled_sms_id index makes a racing retry's
    // duplicate insert a no-op. A failed insert must not mark the (already
    // delivered) send as failed, worst case the narrow marker gap means one
    // extra reserved slot on reclaim, with Telnyx's idempotency key still
    // preventing a duplicate text.
    const { error: logErr } = await supabase.from("sms_outbound_log").insert({
      business_id: row.business_id,
      to_e164: row.to_e164,
      from_e164: fromE164 || null,
      body: outboundBody,
      // A held MCP dispatch logs the same source family as the immediate
      // MCP path (which logs `mcp` / `mcp_chatgpt`); the row carries no
      // OAuth client name, so it is plain `mcp`. Anything else is an
      // owner-scheduled send (TQYI).
      source: row.created_by === "mcp" ? "mcp" : "owner_scheduled",
      run_id: null,
      flow_id: null,
      telnyx_message_id: messageId,
      channel: send.channel,
      scheduled_sms_id: row.id
    });
    if (logErr) console.error("scheduled_sms outbound log failed", row.id, logErr.message);

    await markRow(supabase, row.id, {
      status: "sent",
      sent_at: new Date().toISOString(),
      telnyx_message_id: messageId,
      error: null
    });
    return { id: row.id, status: "sent" };
  } catch (err) {
    return await fail(err instanceof Error ? err.message : String(err));
  }
}
