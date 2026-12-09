/**
 * After a warm-call transcript is summarized: file the summary on the
 * contact and text it to the owner. The summary row is already saved;
 * a failure here is logged and does not un-summarize the call.
 */

import { createContactNote } from "@/lib/notes/db";
import {
  getTelnyxMessagingForBusiness,
  sendTelnyxSms
} from "@/lib/telnyx/messaging";
import { logger } from "@/lib/logger";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import {
  GeminiEmptyError,
  geminiGenerateTextDetailed
} from "@/lib/gemini-generate-content";
import {
  WARM_CALL_LEAD_REWRITE_MAX_OUTPUT_TOKENS,
  WARM_CALL_LEAD_REWRITE_THINKING_LEVEL,
  WARM_CALL_SUMMARY_INSTRUCTION,
  readWarmCallSession,
  warmCallOwnerSummaryText,
  warmCallSummaryIdempotencyKey,
  warmCallSummaryNote,
  type WarmCallSession
} from "../../../supabase/functions/_shared/ai_flows/warm_call";
import { smsBodyIncompleteReason } from "../../../supabase/functions/_shared/sms_outbound_guard";
import { sendWarmCallLeadFollowUp } from "../../../supabase/functions/_shared/warm_call_lead_sms";
import { NO_EM_DASH_PROMPT_LINE } from "../../../supabase/functions/_shared/sms_prompt_lines";

// Structural client: the summarizer's service client and the unit-test fake.
type Db = any;

/**
 * AI-first claim callback: the caller was a transfer partner's automated
 * claim line (e.g. HomeLight), not the lead. The default instruction reads
 * the caller as the lead, which produced "Joseph K called to sell a home"
 * for a call where the seller never spoke. This instruction frames the
 * summary around the partner claiming the referral instead.
 */
const CLAIM_CALL_SUMMARY_INSTRUCTION = `You summarize one phone call between a business's AI phone assistant and a transfer partner's automated claim line.

The caller was the partner's claim system, not the lead. The partner called to offer or claim a referral for a lead: the AI answered the partner's automated call and the partner read the referral details. This is a robot call. Never describe it as a live transfer, a missed handoff, or a voicemail, even when a recorded greeting or "not available" prompt is heard late in the call, and never say the claim was confirmed: a phone call cannot show that, only the partner's portal can. Say the partner's automated line called about the referral and what the AI said or did. Do not describe the lead as the caller and do not say the lead called. Name the partner when the transcript states it.

Return STRICT JSON: {"summary": string, "sentiment": "positive"|"neutral"|"negative"|"mixed"}.

summary: 1-3 plain sentences (max ~600 characters) a busy owner can skim: which partner called, which lead the referral was for, and any follow-up still owed. No preamble, no speculation beyond the transcript.

Every descriptive word must be traceable to something the caller actually said. Do not add attributes nobody stated. When the caller was vague, stay vague. When they contradicted an earlier statement, follow the later one. If you cannot point to the line that supports a detail, leave the detail out.

sentiment: the CALLER's overall mood. An automated claim line has no mood, so "neutral" unless the transcript shows otherwise.

${NO_EM_DASH_PROMPT_LINE}`;

/**
 * Wording a partner robot call summary must never carry. The prompt asks
 * the model not to, and this guard enforces it: the model still wrote
 * "resulting in a voicemail message" for a HomeLight robot call (Amy
 * Laidlaw Real Estate, Dec 8 2026).
 */
const CLAIM_CALL_FORBIDDEN_WORDING =
  /\b(?:voice\s?mail|live[- ]transfers?|warm[- ]transfers?|missed (?:the )?(?:warm )?(?:hand-?off|transfer)|claim (?:was |is |has been )?confirmed|confirmed (?:the|a|our) claim)\b/i;

export const CLAIM_CALL_SAFE_SUMMARY =
  "The partner's automated line called about a referral. This was a robot call, not a live transfer, and nobody on the call confirmed the claim.";

/** The summary to persist for a partner robot call: the model's, unless it used forbidden wording. */
export function claimCallSummaryOrSafe(summary: string): string {
  return CLAIM_CALL_FORBIDDEN_WORDING.test(summary) ? CLAIM_CALL_SAFE_SUMMARY : summary;
}

/**
 * Whether the session captured any lead field: the bridge persists the
 * accumulated `capture_lead` fields under `ai_takeover.captured` at call
 * end, and only when at least one non-empty field was captured. A
 * non-empty value means the AI talked to the seller, not just the
 * partner's claim prompt, so the session is a live transfer, not a
 * partner claim line. Blank or non-string values are not captured fields.
 * This is the same rule the owner SMS path applies in
 * `resolveOwnerSummaryClaimCall`, so the two cannot disagree.
 */
function hasCapturedLeadFields(captured: unknown): boolean {
  if (captured === null || typeof captured !== "object") return false;
  return Object.values(captured).some((v) => typeof v === "string" && v.trim() !== "");
}

export async function claimSummaryInstructionFor(
  db: Db,
  callControlId: string
): Promise<string | null> {
  const { data, error } = await db
    .from("voice_handoff_sessions")
    .select("context")
    .eq("call_control_id", callControlId)
    .maybeSingle();
  if (error || !data) return null;
  const context = (data as { context?: unknown }).context;
  if (typeof context !== "object" || context === null) return null;
  const ai = (context as { ai_takeover?: unknown }).ai_takeover;
  if (typeof ai !== "object" || ai === null) return null;
  const gate = (ai as { ivr_gate?: unknown }).ivr_gate;
  const note = (ai as { context_note?: unknown }).context_note;
  const label = (ai as { brief_sms_contains?: unknown }).brief_sms_contains;
  const captured = (ai as { captured?: unknown }).captured;
  // A claim callback is an AI-first session: either the ivr_gate
  // press-digit path was configured, or the flow briefed the AI for a
  // claim on this partner line (the live context note names a claim AND
  // the takeover carries the partner's routing label). A note naming a
  // claim alone is not enough: a real lead calling to file an insurance
  // claim names a claim too.
  const gateArmed = gate !== undefined && gate !== null;
  const briefedForClaim = typeof note === "string" && /\bclaim\b/i.test(note);
  const hasRoutingLabel = typeof label === "string" && label.trim() !== "";
  if (hasCapturedLeadFields(captured)) return null;
  if (!gateArmed && !(briefedForClaim && hasRoutingLabel)) return null;
  return CLAIM_CALL_SUMMARY_INSTRUCTION;
}

export async function warmSummaryInstructionFor(
  db: Db,
  callControlId: string
): Promise<string | null> {
  if (!callControlId.trim()) return null;
  try {
    const { data, error } = await db
      .from("voice_handoff_sessions")
      .select("context")
      .eq("call_control_id", callControlId)
      .maybeSingle();
    if (error || !data) return null;
    const session = readWarmCallSession((data as { context?: unknown }).context);
    return session ? WARM_CALL_SUMMARY_INSTRUCTION : null;
  } catch (e) {
    logger.warn("warm call summary: session lookup failed", {
      callControlId,
      error: e instanceof Error ? e.message : String(e)
    });
    return null;
  }
}

async function loadWarmSession(
  db: Db,
  callControlId: string
): Promise<{ session: WarmCallSession; context: Record<string, unknown> } | null> {
  const { data, error } = await db
    .from("voice_handoff_sessions")
    .select("context")
    .eq("call_control_id", callControlId)
    .maybeSingle();
  if (error || !data) return null;
  const context = (data as { context?: unknown }).context;
  const session = readWarmCallSession(context);
  if (!session) return null;
  return { session, context: context as Record<string, unknown> };
}

async function sendWarmOwnerSummarySms(
  db: Db,
  businessId: string,
  toE164: string,
  text: string,
  idempotencyKey: string
): Promise<void> {
  const config = await getTelnyxMessagingForBusiness(businessId, db);
  // Quota-reserved (Nov 6 2026 hard-stop): refused at the monthly cap; the
  // caller logs the refusal and the summary note is already on the contact.
  await sendTelnyxSms(config, toE164, text, {
    idempotencyKey,
    meterBusinessId: businessId
  });
}

export async function deliverWarmCallSummary(args: {
  db: Db;
  businessId: string;
  transcriptId: string;
  callControlId: string;
  summary: string;
  send?: (to: string, text: string, idempotencyKey: string) => Promise<void>;
  generate?: typeof geminiGenerateTextDetailed;
  meter?: typeof meterGeminiSpendForBusiness;
}): Promise<void> {
  if (!args.callControlId.trim()) return;
  let loaded: { session: WarmCallSession; context: Record<string, unknown> } | null = null;
  try {
    loaded = await loadWarmSession(args.db, args.callControlId);
  } catch (e) {
    logger.warn("warm call summary: session read failed", {
      error: e instanceof Error ? e.message : String(e)
    });
    return;
  }
  if (!loaded) return;
  const session = loaded.session;
  const note = warmCallSummaryNote(args.summary, session.lead_first);
  const sms = warmCallOwnerSummaryText(args.summary);

  if (note && session.lead_e164.startsWith("+")) {
    try {
      const { data, error } = await args.db
        .from("contacts")
        .select("id")
        .eq("business_id", args.businessId)
        .eq("customer_e164", session.lead_e164)
        .maybeSingle();
      if (error) throw new Error(error.message);
      const contactId = (data as { id?: string } | null)?.id ?? "";
      if (contactId) {
        await createContactNote(
          {
            business_id: args.businessId,
            contact_id: contactId,
            author_user_id: null,
            author_label: "Warm call",
            body: note
          },
          args.db
        );
      }
    } catch (e) {
      logger.warn("warm call summary: contact note failed", {
        error: e instanceof Error ? e.message : String(e)
      });
    }
  }

  if (sms && session.owner_e164.startsWith("+")) {
    const send = args.send ?? sendWarmOwnerSummarySms.bind(null, args.db, args.businessId);
    try {
      await send(session.owner_e164, sms, warmCallSummaryIdempotencyKey(args.transcriptId));
    } catch (e) {
      logger.warn("warm call summary: owner text failed", {
        error: e instanceof Error ? e.message : String(e)
      });
    }
  }

  if (loaded.context.warm_lead_followup !== "pending_summary") return;
  const generate = args.generate ?? geminiGenerateTextDetailed;
  const meter = args.meter ?? meterGeminiSpendForBusiness;
  try {
    await sendWarmCallLeadFollowUp(args.db, {
      businessId: args.businessId,
      callControlId: args.callControlId,
      runId: session.flow_run.run_id,
      leadE164: session.lead_e164,
      leadFirst: session.lead_first,
      ownerE164: session.owner_e164,
      storedOwnerFirst: session.owner_first,
      fallbackBusinessName: session.business_name,
      summary: args.summary,
      // Telnyx credential only. The Gemini key stays inside rewrite.
      apiKey: process.env.TELNYX_API_KEY ?? "",
      rewrite: async (prompt) => {
        const apiKey = process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY ?? "";
        if (!apiKey) throw new Error("no_api_key");
        const configured = process.env.GEMINI_CALL_SUMMARY_MODEL?.trim();
        const model = configured?.length ? configured : "gemini-3.5-flash-lite";
        const systemInstruction = "Follow the instructions in the user message exactly.";
        const generateOnce = async () => {
          try {
            const res = await generate({
              apiKey,
              model,
              systemInstruction,
              userText: prompt,
              temperature: 0.2,
              // Minimal thinking: a 400-token cap with thinkingLevel "low"
              // spent the budget on hidden reasoning and cut the SMS
              // mid-sentence (HQ, Nov 8 and Nov 11 2026, 396 of 400 tokens).
              maxOutputTokens: WARM_CALL_LEAD_REWRITE_MAX_OUTPUT_TOKENS,
              thinkingLevel: WARM_CALL_LEAD_REWRITE_THINKING_LEVEL
            });
            await meter({
              businessId: args.businessId,
              model,
              surface: "warm_call_lead_followup",
              usage: res.usage,
              inputChars: systemInstruction.length + prompt.length,
              outputChars: res.text.length,
              client: args.db
            });
            return res;
          } catch (err) {
            if (err instanceof GeminiEmptyError) {
              await meter({
                businessId: args.businessId,
                model,
                surface: "warm_call_lead_followup",
                usage: err.usage,
                inputChars: systemInstruction.length + prompt.length,
                outputChars: 0,
                client: args.db
              });
            }
            throw err;
          }
        };
        const cutOff = (res: { text: string; finishReason?: string | null }) => {
          const finish = (res.finishReason ?? "").toUpperCase();
          return finish === "MAX_TOKENS" || finish === "LENGTH" || smsBodyIncompleteReason(res.text) !== null;
        };
        let res = await generateOnce();
        if (cutOff(res)) {
          logger.warn("warm call lead follow-up rewrite was cut off, trying once more", {
            businessId: args.businessId,
            finishReason: res.finishReason ?? null
          });
          res = await generateOnce();
        }
        if (cutOff(res)) {
          logger.warn("warm call lead follow-up rewrite was still cut off, using the generic note", {
            businessId: args.businessId,
            finishReason: res.finishReason ?? null
          });
          throw new Error("incomplete_sms");
        }
        return res.text;
      }
    });
  } catch (e) {
    logger.warn("warm call summary: lead follow-up failed", {
      error: e instanceof Error ? e.message : String(e)
    });
  }
}
