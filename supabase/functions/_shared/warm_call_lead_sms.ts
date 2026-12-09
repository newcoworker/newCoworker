/**
 * Personal text to a lead after a warm call they did not answer.
 *
 * Ring-out (nobody picked up, no voicemail to rewrite) sends a short
 * "just tried you" note. A voicemail waits until the call summary exists,
 * then rewrites that summary into a first-person text from the owner.
 * Neither body carries a booking link: the flow's own send_sms is the
 * one link, and it is gated on warm_call_outcome_continue, independent
 * of whether this note landed.
 *
 * The send is the normal outbound path: opt-out, do-not-contact, quiet
 * hours (defer into scheduled_sms, never drop), tracked-link shortening
 * (then any URL is stripped so this note cannot become a second link),
 * the monthly SMS cap, Telnyx, and an sms_outbound_log row with source
 * ai_flow. call.hangup and call.ended both reach the ring-out branch, so
 * voice_claim_warm_lead_followup is the exactly-once guard. The Telnyx
 * Idempotency-Key is the backstop.
 */
import { smsQuietDecision } from "./ai_flows/quiet_hours.ts";
import {
  prepareSmsBody,
  isRecipientOptedOut
} from "./ai_flows/compliance.ts";
import { guardLeadOutboundSms } from "./sms_outbound_guard.ts";
import {
  acceptWarmCallLeadFollowUp,
  resolveWarmCallOwnerFirst,
  stripWarmCallLeadUrls,
  warmCallFollowUpIdempotencyKey,
  warmCallLeadFollowUpPrompt,
  warmCallMissedLeadText,
  warmCallQuietHoursFromDefinition,
  warmCallSummaryHasSubstance,
  warmFollowUpLanded
} from "./ai_flows/warm_call.ts";
import { isContactDoNotContact } from "./do_not_contact.ts";
import { resolveRcsAgentId } from "./channel_settings.ts";
import {
  deleteShortLinks,
  resolveSmsShorteningSettings,
  shortenSmsBodyUrls
} from "./sms_short_links.ts";
import { smsDestinationCountry, smsDestinationMultiplier } from "./sms_destination_rates.ts";
import { smsTextUnits } from "./sms_text_units.ts";
import { telnyxSendSms } from "./telnyx_sms_compliance.ts";

type Row = { data: unknown; error: { message: string } | null };

// deno-lint-ignore no-explicit-any
type Db = any;

export type WarmLeadSmsStatus = "sent" | "queued" | "skipped" | "failed";

export type WarmLeadSmsResult = {
  status: WarmLeadSmsStatus;
  reason?: string;
};

export type WarmLeadFollowUpArgs = {
  businessId: string;
  /** Session row the exactly-once claim is stored on. The owner leg. */
  callControlId: string;
  runId: string;
  leadE164: string;
  leadFirst: string;
  ownerE164: string;
  storedOwnerFirst: string;
  fallbackBusinessName: string;
  /**
   * Call summary of the voicemail leg. Null on a pure ring-out: there is
   * nothing to rewrite, so the short generic note goes out.
   */
  summary?: string | null;
  apiKey: string;
  /** Override for tests. Defaults to Date.now(). */
  nowMs?: number;
  /** App origin for tracked short links. A missing origin leaves URLs alone, then they are stripped. */
  baseUrl?: string | null;
  fetchImpl?: typeof fetch;
  /** Model rewrite. When it throws or is rejected, the generic note is sent. */
  rewrite?: (prompt: string) => Promise<string>;
};

const CLAIM_RPC = "voice_claim_warm_lead_followup";
const RELEASE_RPC = "voice_release_warm_lead_followup";

function messageId(body: string): string | null {
  try {
    const id = (JSON.parse(body) as { data?: { id?: unknown } }).data?.id;
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

async function releaseClaim(db: Db, callControlId: string): Promise<void> {
  try {
    const { error } = await db.rpc(RELEASE_RPC, { p_call_control_id: callControlId });
    if (error) console.error("warm lead follow-up: release claim failed", error.message);
  } catch (err) {
    console.error("warm lead follow-up: release claim threw", err);
  }
}

async function releaseSlot(
  db: Db,
  businessId: string,
  units: number,
  bonus: boolean,
  chargeId?: string | null
): Promise<void> {
  try {
    const { error } = await db.rpc("release_sms_outbound_slot", {
      p_business_id: businessId,
      p_refund_bonus: bonus,
      p_text_units: units,
      ...(chargeId ? { p_charge_id: chargeId } : {})
    });
    if (error) console.error("warm lead follow-up: release slot failed", error.message);
  } catch (err) {
    console.error("warm lead follow-up: release slot threw", err);
  }
}

/** Roster first, then the owner profile, then a stored first name that is not the business's first word. */
export async function loadWarmCallOwnerIdentity(
  db: Db,
  args: {
    businessId: string;
    ownerE164: string;
    storedFirst: string;
    fallbackBusinessName: string;
  }
): Promise<{ ownerFirst: string; businessName: string }> {
  let ownerName = "";
  let businessName = args.fallbackBusinessName.trim();
  let rosterName = "";
  try {
    const biz = await db
      .from("businesses")
      .select("name, owner_name")
      .eq("id", args.businessId)
      .maybeSingle();
    if (!biz.error && biz.data && typeof biz.data === "object") {
      const row = biz.data as { name?: string | null; owner_name?: string | null };
      if ((row.name ?? "").trim()) businessName = String(row.name).trim();
      ownerName = (row.owner_name ?? "").trim();
    }
  } catch (err) {
    console.error("warm lead follow-up: business name lookup threw", err);
  }
  const phone = args.ownerE164.trim();
  if (phone) {
    try {
      const member = await db
        .from("ai_flow_team_members")
        .select("name")
        .eq("business_id", args.businessId)
        .eq("active", true)
        .eq("phone_e164", phone)
        .limit(1)
        .maybeSingle();
      if (!member.error && member.data && typeof member.data === "object") {
        rosterName = ((member.data as { name?: string | null }).name ?? "").trim();
      }
    } catch (err) {
      console.error("warm lead follow-up: roster name lookup threw", err);
    }
  }
  return {
    businessName,
    ownerFirst: resolveWarmCallOwnerFirst({
      rosterName,
      ownerName,
      businessName,
      storedFirst: args.storedFirst
    })
  };
}

async function composeBody(args: WarmLeadFollowUpArgs, ownerFirst: string, businessName: string): Promise<string> {
  const generic = warmCallMissedLeadText({
    leadFirst: args.leadFirst,
    ownerFirst,
    businessName
  });
  const summary = (args.summary ?? "").trim();
  if (!warmCallSummaryHasSubstance(summary) || !args.rewrite) return generic;
  try {
    const raw = await args.rewrite(
      warmCallLeadFollowUpPrompt({
        summary,
        leadFirst: args.leadFirst.trim(),
        ownerFirst,
        businessName
      })
    );
    const accepted = acceptWarmCallLeadFollowUp(raw);
    if (accepted) return accepted;
    console.warn("warm lead follow-up: rewrite rejected, using the generic note");
    return generic;
  } catch (err) {
    console.error("warm lead follow-up: rewrite failed", err);
    return generic;
  }
}

async function quietHoursForRun(
  db: Db,
  runId: string,
  nowMs: number
): Promise<{ allowed: true } | { allowed: false; resumeAtMs: number }> {
  const id = runId.trim();
  if (!id) return { allowed: true };
  try {
    const run = await db.from("ai_flow_runs").select("flow_id").eq("id", id).maybeSingle();
    if (run.error || !run.data || typeof run.data !== "object") return { allowed: true };
    const flowId = ((run.data as { flow_id?: string | null }).flow_id ?? "").trim();
    if (!flowId) return { allowed: true };
    const flow = await db.from("ai_flows").select("definition").eq("id", flowId).maybeSingle();
    if (flow.error || !flow.data || typeof flow.data !== "object") return { allowed: true };
    const quiet = warmCallQuietHoursFromDefinition(
      (flow.data as { definition?: unknown }).definition
    );
    if (!quiet) return { allowed: true };
    return smsQuietDecision(nowMs, quiet);
  } catch (err) {
    console.error("warm lead follow-up: quiet hours lookup threw", err);
    return { allowed: true };
  }
}

async function flowIdForRun(db: Db, runId: string): Promise<string | null> {
  const id = runId.trim();
  if (!id) return null;
  try {
    const run = await db.from("ai_flow_runs").select("flow_id").eq("id", id).maybeSingle();
    if (run.error || !run.data || typeof run.data !== "object") return null;
    const flowId = ((run.data as { flow_id?: string | null }).flow_id ?? "").trim();
    return flowId || null;
  } catch (err) {
    console.error("warm lead follow-up: flow id lookup threw", err);
    return null;
  }
}

/**
 * Send or queue the personal follow-up. IO failures return a result.
 * Callers still wrap the call: a programming error must not 500 the webhook.
 */
export async function sendWarmCallLeadFollowUp(
  db: Db,
  args: WarmLeadFollowUpArgs
): Promise<WarmLeadSmsResult> {
  const businessId = args.businessId.trim();
  const callControlId = args.callControlId.trim();
  const leadE164 = args.leadE164.trim();
  if (!businessId) return { status: "skipped", reason: "no_business" };
  if (!callControlId) return { status: "skipped", reason: "no_leg" };
  if (!/^\+\d{7,15}$/.test(leadE164)) return { status: "skipped", reason: "no_lead" };
  if (!args.apiKey.trim()) return { status: "skipped", reason: "no_api_key" };

  let settings: Row;
  try {
    settings = await db
      .from("business_telnyx_settings")
      .select("telnyx_messaging_profile_id, telnyx_sms_from_e164")
      .eq("business_id", businessId)
      .maybeSingle();
  } catch (err) {
    console.error("warm lead follow-up: settings lookup threw", err);
    return { status: "failed", reason: "settings_error" };
  }
  if (settings.error || !settings.data || typeof settings.data !== "object") {
    return { status: "skipped", reason: "no_messaging" };
  }
  const row = settings.data as {
    telnyx_messaging_profile_id?: string | null;
    telnyx_sms_from_e164?: string | null;
  };
  const profile = (row.telnyx_messaging_profile_id ?? "").trim();
  const fromE164 = (row.telnyx_sms_from_e164 ?? "").trim();
  if (!profile) return { status: "skipped", reason: "no_messaging" };
  if (fromE164 && fromE164 === leadE164) return { status: "skipped", reason: "self_number" };

  let claim: Row;
  try {
    claim = await db.rpc(CLAIM_RPC, { p_call_control_id: callControlId });
  } catch (err) {
    console.error("warm lead follow-up: claim threw", err);
    return { status: "failed", reason: "claim_failed" };
  }
  if (claim.error) {
    console.error("warm lead follow-up: claim failed", claim.error.message);
    return { status: "failed", reason: "claim_failed" };
  }
  if (claim.data !== true) return { status: "skipped", reason: "already_claimed" };

  try {
    if (await isRecipientOptedOut(db, businessId, leadE164)) {
      return { status: "skipped", reason: "opt_out" };
    }
  } catch (err) {
    console.error("warm lead follow-up: opt-out lookup failed", err);
    await releaseClaim(db, callControlId);
    return { status: "failed", reason: "opt_out_lookup_failed" };
  }

  try {
    if (await isContactDoNotContact(db, businessId, leadE164)) {
      return { status: "skipped", reason: "do_not_contact" };
    }
  } catch (err) {
    console.error("warm lead follow-up: do-not-contact lookup failed", err);
    await releaseClaim(db, callControlId);
    return { status: "failed", reason: "do_not_contact_lookup_failed" };
  }

  const identity = await loadWarmCallOwnerIdentity(db, {
    businessId,
    ownerE164: args.ownerE164,
    storedFirst: args.storedOwnerFirst,
    fallbackBusinessName: args.fallbackBusinessName
  });
  const personal = stripWarmCallLeadUrls(
    await composeBody(args, identity.ownerFirst, identity.businessName)
  );
  const guarded = await guardLeadOutboundSms(db, {
    businessId,
    toE164: leadE164,
    body: personal
  });
  // composeBody already swaps a cut-off rewrite for the generic note, so this
  // refusal is a backstop for a body that check cannot see.
  /* c8 ignore start */
  if (!guarded.ok) {
    // Only a cut-off body or a call claim can refuse here: the guard is
    // called without hasUpcomingBooking, so the presence check never runs
    // on this path.
    console.warn(
      guarded.reason === "call_claim"
        ? "warm lead follow-up: text claimed a call with no backing and was not sent"
        : "warm lead follow-up: text looks cut off and was not sent",
      guarded.reason
    );
    await releaseClaim(db, callControlId);
    return { status: "skipped", reason: `incomplete_sms:${guarded.reason}` };
  }
  /* c8 ignore stop */
  // The footer decision already happened. prepareSmsBody must not append it again.
  const text = prepareSmsBody(guarded.text);

  const nowMs = args.nowMs ?? Date.now();
  const quiet = await quietHoursForRun(db, args.runId, nowMs);
  if (!quiet.allowed) {
    let queued: Row;
    try {
      queued = await db.from("scheduled_sms").insert({
        business_id: businessId,
        to_e164: leadE164,
        body: text,
        send_at: new Date(quiet.resumeAtMs).toISOString(),
        created_by: "warm_call_followup"
      });
    } catch (err) {
      console.error("warm lead follow-up: quiet-hours queue threw", err);
      await releaseClaim(db, callControlId);
      return { status: "failed", reason: "queue_failed" };
    }
    if (queued.error) {
      console.error("warm lead follow-up: quiet-hours queue failed", queued.error.message);
      await releaseClaim(db, callControlId);
      return { status: "failed", reason: "queue_failed" };
    }
    return { status: "queued", reason: "quiet_hours" };
  }

  // URLs were stripped above, so this mint is a no-op for the personal
  // note. It stays on the path so a body that still contains a link is
  // tracked the same way as any other lead text, then removed: this note
  // is not allowed to carry one.
  const warmSmsShortening = await resolveSmsShorteningSettings(db, businessId);
  const shortened = await shortenSmsBodyUrls(db, {
    businessId,
    text,
    source: "ai_flow",
    baseUrl: args.baseUrl,
    toE164: leadE164,
    runId: args.runId.trim() || null,
    shorteningEnabled: warmSmsShortening.shorteningEnabled,
    neverShortenDomains: warmSmsShortening.neverShortenDomains
  });
  // A link that shortening minted does not belong in this note. Drop the
  // rows and the URL. An empty list is a no-op.
  await deleteShortLinks(db, shortened.links);
  const outboundBody = prepareSmsBody(stripWarmCallLeadUrls(shortened.text));

  const units =
    smsTextUnits(outboundBody) * smsDestinationMultiplier(smsDestinationCountry(leadE164));
  let reserve: Row;
  try {
    reserve = await db.rpc("try_reserve_sms_outbound_slot", {
      p_business_id: businessId,
      p_text_units: units,
      p_destination_e164: leadE164
    });
  } catch (err) {
    console.error("warm lead follow-up: reserve threw", err);
    await releaseClaim(db, callControlId);
    return { status: "failed", reason: "sms_reserve_failed" };
  }
  if (reserve.error) {
    console.error("warm lead follow-up: reserve failed", reserve.error.message);
    await releaseClaim(db, callControlId);
    return { status: "failed", reason: "sms_reserve_failed" };
  }
  const slot = reserve.data as {
    ok?: boolean;
    reason?: string;
    source?: string;
    charge_id?: string | null;
  } | null;
  if (!slot?.ok) {
    return { status: "skipped", reason: `sms_cap:${slot?.reason ?? "monthly_sms_limit"}` };
  }

  let rcsAgentId: string | null = null;
  try {
    rcsAgentId = await resolveRcsAgentId(db, businessId);
  } catch (err) {
    console.error("warm lead follow-up: rcs lookup threw", err);
  }

  let sent: { ok: boolean; status: number; body: string; channel: "sms" | "rcs" };
  try {
    sent = await telnyxSendSms({
      apiKey: args.apiKey,
      messagingProfileId: profile,
      ...(fromE164 ? { fromE164 } : {}),
      toE164: leadE164,
      text: outboundBody,
      idempotencyKey: warmCallFollowUpIdempotencyKey(args.runId),
      rcsAgentId,
      fetchImpl: args.fetchImpl
    });
  } catch (err) {
    console.error("warm lead follow-up: telnyx threw", err);
    await releaseSlot(db, businessId, units, slot.source === "bonus" || slot.source === "split", slot.charge_id);
    await releaseClaim(db, callControlId);
    await deleteShortLinks(db, shortened.links);
    return { status: "failed", reason: "telnyx_error" };
  }
  if (!warmFollowUpLanded(sent)) {
    console.error("warm lead follow-up: telnyx rejected", sent.status);
    await releaseSlot(db, businessId, units, slot.source === "bonus" || slot.source === "split", slot.charge_id);
    await releaseClaim(db, callControlId);
    await deleteShortLinks(db, shortened.links);
    return { status: "failed", reason: `telnyx_${sent.status}` };
  }

  const flowId = await flowIdForRun(db, args.runId);
  try {
    const logged = await db
      .from("sms_outbound_log")
      .insert({
        business_id: businessId,
        to_e164: leadE164,
        from_e164: fromE164 || null,
        body: outboundBody,
        source: "ai_flow",
        run_id: args.runId.trim() || null,
        flow_id: flowId,
        telnyx_message_id: messageId(sent.body),
        channel: sent.channel
      })
      .select("id")
      .single();
    if (logged.error) {
      console.error("warm lead follow-up: history insert failed", logged.error.message);
    }
  } catch (err) {
    console.error("warm lead follow-up: history insert threw", err);
  }
  return { status: "sent" };
}
