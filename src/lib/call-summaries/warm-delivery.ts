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
import {
  WARM_CALL_SUMMARY_INSTRUCTION,
  readWarmCallSession,
  warmCallOwnerSummaryText,
  warmCallSummaryIdempotencyKey,
  warmCallSummaryNote,
  type WarmCallSession
} from "../../../supabase/functions/_shared/ai_flows/warm_call";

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

async function loadWarmSession(db: Db, callControlId: string): Promise<WarmCallSession | null> {
  const { data, error } = await db
    .from("voice_handoff_sessions")
    .select("context")
    .eq("call_control_id", callControlId)
    .maybeSingle();
  if (error || !data) return null;
  return readWarmCallSession((data as { context?: unknown }).context);
}

async function sendWarmOwnerSummarySms(
  db: Db,
  businessId: string,
  toE164: string,
  text: string,
  idempotencyKey: string
): Promise<void> {
  const config = await getTelnyxMessagingForBusiness(businessId, db);
  await sendTelnyxSms(config, toE164, text, {
    idempotencyKey,
    meterBusinessId: businessId,
    meterMode: "operational"
  });
}

export async function deliverWarmCallSummary(args: {
  db: Db;
  businessId: string;
  transcriptId: string;
  callControlId: string;
  summary: string;
  send?: (to: string, text: string, idempotencyKey: string) => Promise<void>;
}): Promise<void> {
  if (!args.callControlId.trim()) return;
  let session: WarmCallSession | null = null;
  try {
    session = await loadWarmSession(args.db, args.callControlId);
  } catch (e) {
    logger.warn("warm call summary: session read failed", {
      error: e instanceof Error ? e.message : String(e)
    });
    return;
  }
  if (!session) return;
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

  if (!sms || !session.owner_e164.startsWith("+")) return;
  const send = args.send ?? sendWarmOwnerSummarySms.bind(null, args.db, args.businessId);
  try {
    await send(session.owner_e164, sms, warmCallSummaryIdempotencyKey(args.transcriptId));
  } catch (e) {
    logger.warn("warm call summary: owner text failed", {
      error: e instanceof Error ? e.message : String(e)
    });
  }
}
