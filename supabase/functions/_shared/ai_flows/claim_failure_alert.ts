/**
 * A partner-lead claim step that does not succeed (HomeLight run 51ffe613:
 * the claim click returned HTTP 404 and the button was gone) dead-letters
 * the run before the flow's own notify steps. Tell the owner and the team
 * to claim the lead by hand, with the lead's details and the portal link.
 *
 * The audience is the team-broadcast roster for the lead's tag, plus the
 * account owner, then `flowAlertRecipients`. Someone on time off is skipped.
 * The owner still gets it when they are the only person left, or when the
 * roster could not be read.
 */
import { flowAlertRecipients, loadRosterAvailability, type RosterPhoneRow } from "./roster_availability.ts";
import type { LocalClock } from "./engine.ts";
import { selectBroadcastTeam } from "../team_broadcast.ts";
import { systemLog } from "../system_log.ts";
import { ownerFacingFailureDetail } from "./owner_failure_text.ts";

export const CLAIM_BY_HAND_TASK_TYPE = "aiflow_claim_by_hand";

// deno-lint-ignore no-explicit-any
export type ClaimAlertDb = {
  from(table: string): any;
};

export type ClaimAlertInput = {
  businessId: string;
  runId: string;
  flowId: string;
  trigger: Record<string, unknown> | null | undefined;
  vars: Record<string, unknown> | null | undefined;
  testMode?: boolean;
  now?: Date;
  sendSms?: (to: string, text: string) => Promise<{ ok: boolean }>;
  /**
   * Set when the run died on a step that is not itself the claim click.
   * The owner still gets the lead details. The first sentence says the
   * run failed instead of telling them to claim by hand.
   */
  reason?: string;
};

/**
 * HomeLight claim steps are named claim_click / claim_text / claim_retry /
 * claim_again. Clever's accept step is named accept, or its click target is
 * the word Accept. A portal navigation click ("Referrals") is not a claim,
 * and a browse_extract that only reads the page is not one either.
 */
export function isPartnerLeadClaimStep(step: {
  id?: string | null;
  type?: string | null;
  actions?: ReadonlyArray<{ target?: string | null }> | null;
}): boolean {
  if (step.type !== "browse_action") return false;
  const id = (step.id ?? "").trim();
  if (/^(claim([_-]|$)|accept$)/i.test(id)) return true;
  for (const action of step.actions ?? []) {
    const target = typeof action.target === "string" ? action.target.trim() : "";
    if (/claim/i.test(target)) return true;
    if (target.toLowerCase() === "accept") return true;
  }
  return false;
}

function readField(
  vars: Record<string, unknown> | null | undefined,
  keys: readonly string[]
): string {
  for (const key of keys) {
    const value = vars?.[key];
    const text = typeof value === "string" ? value.trim() : "";
    if (text && text.toLowerCase() !== "none") return text;
  }
  return "";
}

function firstHttps(value: unknown): string {
  if (typeof value !== "string") return "";
  const match = value.match(/https:\/\/\S+/);
  return match ? match[0] : "";
}

function portalLink(
  vars: Record<string, unknown> | null | undefined,
  trigger: Record<string, unknown> | null | undefined
): string {
  const fromVars = readField(vars, ["leadUrl", "lead_url", "page_url", "portal_url"]);
  if (fromVars) return fromVars;
  const url = trigger && typeof trigger.url === "string" ? trigger.url.trim() : "";
  if (url) return url;
  return firstHttps(trigger?.windowText);
}

/** The sentence the owner sees. No em dash. Blank and "none" are omitted. */
export function claimByHandMessage(
  vars: Record<string, unknown> | null | undefined,
  trigger: Record<string, unknown> | null | undefined,
  reason?: string
): string {
  const name = readField(vars, ["lead_name", "lead_first_name", "invitee_name"]);
  const leadType = readField(vars, ["lead_type"]);
  const city = readField(vars, ["city"]);
  const price = readField(vars, ["price"]);
  const phone = readField(vars, ["lead_phone", "invitee_phone"]);
  const email = readField(vars, ["lead_email", "invitee_email"]);
  const address = readField(vars, ["lead_address"]);
  const who = name || "this lead";
  const place = [leadType, city ? `in ${city}` : ""].filter(Boolean).join(" ");
  const priceBit = price ? `(~${price})` : "";
  const detail = [place, priceBit].filter(Boolean).join(" ");
  const contact = [phone, email].filter(Boolean).join(", ");
  const supplied = (reason ?? "").trim();
  const why = ownerFacingFailureDetail(reason).slice(0, 120);
  let line = supplied ? `A referral run failed: ${who}` : `Claim this lead by hand: ${who}`;
  if (detail) line += `, ${detail}`;
  if (contact) line += `. ${contact}`;
  line += ".";
  if (why) line += ` ${why}`;
  if (address) line += `\nAddress: ${address}`;
  const link = portalLink(vars, trigger);
  if (link) line += `\nPortal: ${link}`;
  return line;
}

/**
 * Team-broadcast phones for this lead type, plus the account owner, then
 * the shared availability filter. The owner is added even when
 * team_broadcast_enabled is false: that flag keeps them out of ordinary
 * team noise, and a failed claim is the moment they are the backstop.
 */
export function claimAlertAudience(args: {
  roster: readonly (RosterPhoneRow & { tags?: string[] | null })[];
  offIds: ReadonlySet<string>;
  clock: LocalClock;
  ownerE164: string | null;
  leadTag?: string | null;
}): { recipients: string[]; ownerKeptDespiteTimeOff: boolean; fellBackToOwner: boolean } {
  const phones = selectBroadcastTeam(args.roster, args.leadTag).map((member) => member.phone);
  const owner = (args.ownerE164 ?? "").trim();
  if (owner) phones.push(owner);
  return flowAlertRecipients({
    roster: args.roster,
    offIds: args.offIds,
    clock: args.clock,
    ownerE164: owner || null,
    recipients: phones
  });
}

async function readOwnerE164(db: ClaimAlertDb, businessId: string): Promise<string | null> {
  const result = await db
    .from("business_telnyx_settings")
    .select("forward_to_e164")
    .eq("business_id", businessId)
    .maybeSingle();
  if (result.error) throw new Error(result.error.message);
  const data = result.data as { forward_to_e164?: unknown } | null;
  const raw = data && typeof data.forward_to_e164 === "string" ? data.forward_to_e164.trim() : "";
  return raw || null;
}

/**
 * Log the failure, write a dashboard notification, and text whoever can
 * act. Never throws: a dead alert must not hide the failed run.
 *
 * "alerted" means a person can see it: the dashboard row landed, or at
 * least one text was accepted. A missing messaging profile is not a
 * failure by itself, because the dashboard row is the page. "failed"
 * means neither landed (or the audience could not be resolved at all),
 * so the caller can still send the generic opt-in failure page.
 */
export async function sendClaimByHandAlert(
  db: ClaimAlertDb,
  input: ClaimAlertInput
): Promise<"alerted" | "skipped_test" | "failed"> {
  if (input.testMode) return "skipped_test";
  const message = claimByHandMessage(input.vars, input.trigger, input.reason);
  let audience: { recipients: string[]; ownerKeptDespiteTimeOff: boolean; fellBackToOwner: boolean };
  try {
    const availability = await loadRosterAvailability(
      db,
      input.businessId,
      input.now ?? new Date()
    );
    audience = claimAlertAudience({
      roster: availability.roster,
      offIds: availability.offIds,
      clock: availability.clock,
      ownerE164: availability.ownerE164,
      leadTag: readField(input.vars, ["lead_type"])
    });
  } catch (err) {
    console.error("claim_by_hand availability", err);
    try {
      const owner = await readOwnerE164(db, input.businessId);
      audience = {
        recipients: owner ? [owner] : [],
        ownerKeptDespiteTimeOff: false,
        fellBackToOwner: Boolean(owner)
      };
    } catch (readErr) {
      console.error("claim_by_hand owner lookup", readErr);
      return "failed";
    }
  }

  await systemLog(db, {
    businessId: input.businessId,
    source: "aiflow",
    level: "error",
    event: "ai_flow_claim_by_hand",
    message,
    payload: {
      run_id: input.runId,
      flow_id: input.flowId,
      recipients: audience.recipients,
      owner_kept_despite_time_off: audience.ownerKeptDespiteTimeOff,
      fell_back_to_owner: audience.fellBackToOwner,
      // Operators only. The SMS and the dashboard summary stay on `message`.
      ...(input.reason ? { error: input.reason } : {})
    }
  });

  let dashboardOk = false;
  try {
    const inserted = await db.from("notifications").insert({
      id: crypto.randomUUID(),
      business_id: input.businessId,
      delivery_channel: "dashboard",
      status: "sent",
      kind: "urgent_alert",
      summary: message,
      payload: {
        taskType: CLAIM_BY_HAND_TASK_TYPE,
        runId: input.runId,
        flowId: input.flowId,
        summary: message
      }
    });
    if (inserted.error) console.error("claim_by_hand notification", inserted.error.message);
    else dashboardOk = true;
  } catch (err) {
    console.error("claim_by_hand notification", err);
  }

  let smsOk = false;
  const text = `[AiFlow] ${message}`;
  if (input.sendSms) {
    for (const to of audience.recipients) {
      try {
        const sent = await input.sendSms(to, text);
        if (sent.ok) smsOk = true;
      } catch (err) {
        console.error("claim_by_hand sms", to, err);
      }
    }
  }
  return dashboardOk || smsOk ? "alerted" : "failed";
}
