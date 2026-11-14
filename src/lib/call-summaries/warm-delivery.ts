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

// Structural client: the summarizer's service client and the unit-test fake.
type Db = any;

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
