/**
 * Apply a do-not-contact decision and tell the owner.
 *
 * Voice calls arrive with the transcript text already loaded by the edge
 * sweep (that read stays inside the purge keep window). Inbound SMS and
 * STOP keywords arrive with the message text. This module classifies when
 * it has to, sets the flag, cancels follow-ups, and notifies.
 *
 * A conversation the contact starts is still answered: nothing here
 * suppresses the coworker reply or writes the carrier STOP list.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { logger } from "@/lib/logger";
import type { AppLocale } from "@/i18n/routing";
import { buildDoNotContactAlert } from "@/lib/email/templates/do-not-contact-alert";
import { classifyDoNotContact } from "@/lib/do-not-contact/classify";
import {
  DO_NOT_CONTACT_KIND,
  applyDoNotContact,
  clipQuote,
  type ApplyDoNotContactResult,
  type DoNotContactClient,
  type DoNotContactSource
} from "../../../supabase/functions/_shared/do_not_contact";

export type ReviewDoNotContactInput = {
  source: DoNotContactSource;
  businessId: string;
  phoneE164: string;
  text: string;
  sourceId: string;
};

export type ReviewDoNotContactResult = {
  flagged: boolean;
  /** The sweep may stop retrying this call. SMS is always terminal. */
  terminal: boolean;
  reason: string;
};

type ReviewDeps = {
  client?: DoNotContactClient;
  classify?: typeof classifyDoNotContact;
  apply?: typeof applyDoNotContact;
  notify?: typeof notifyDoNotContactOwner;
};

async function notifyDoNotContactOwner(input: {
  businessId: string;
  phoneE164: string;
  displayName: string | null;
  quote: string;
  stoppedFlowNames: string[];
  source: DoNotContactSource;
  sourceId: string;
}): Promise<void> {
  const named = input.displayName?.trim();
  const name = named ? named : input.phoneE164;
  const copyFor = (locale?: AppLocale) =>
    buildDoNotContactAlert({
      contactName: name,
      phone: input.phoneE164,
      quote: input.quote,
      stoppedFlowNames: input.stoppedFlowNames,
      locale
    });
  const base = copyFor("en");
  await dispatchUrgentNotification({
    businessId: input.businessId,
    kind: DO_NOT_CONTACT_KIND,
    summary: base.summaryLine,
    smsBody: base.smsBody,
    ctaPath: base.ctaPath,
    contactE164: input.phoneE164,
    leadLabel: named ? named : null,
    emailTemplate: (locale) => {
      const localized = copyFor(locale);
      return {
        subject: localized.subject,
        heading: localized.heading,
        body: localized.body,
        ctaLabel: localized.ctaLabel,
        ctaPath: localized.ctaPath
      };
    },
    payload: {
      quote: input.quote,
      stopped_flows: input.stoppedFlowNames,
      contact_e164: input.phoneE164,
      about_e164: input.phoneE164,
      source: input.source,
      source_id: input.sourceId
    }
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Classify (unless this is a STOP keyword) and remove the contact from
 * follow-up outreach. `terminal: false` means a voice call should be
 * retried: the model or the flag write failed and a later pass might work.
 */
export async function reviewDoNotContact(
  input: ReviewDoNotContactInput,
  deps: ReviewDeps = {}
): Promise<ReviewDoNotContactResult> {
  const classify = deps.classify ?? classifyDoNotContact;
  const applyFn = deps.apply ?? applyDoNotContact;
  const notify = deps.notify ?? notifyDoNotContactOwner;
  const voice = input.source === "voice_call";

  let quote: string;
  let reason: string;
  if (input.source === "sms_stop") {
    quote = clipQuote(input.text) || "STOP";
    reason = "texted STOP";
  } else {
    const classified = await classify({ text: input.text, businessId: input.businessId });
    if (!classified.ok) {
      const terminal = classified.reason === "empty" || !voice;
      return { flagged: false, terminal, reason: classified.reason };
    }
    if (!classified.decision.doNotContact) {
      return { flagged: false, terminal: true, reason: "not_a_match" };
    }
    quote = classified.decision.quote;
    reason = "asked not to be contacted";
  }

  const client = deps.client ?? (await createSupabaseServiceClient());
  let applied: ApplyDoNotContactResult;
  try {
    applied = await applyFn(client, {
      businessId: input.businessId,
      phoneE164: input.phoneE164,
      source: input.source,
      sourceId: input.sourceId,
      quote,
      reason
    });
  } catch (err) {
    logger.warn("do-not-contact apply failed", {
      businessId: input.businessId,
      error: errorText(err)
    });
    return { flagged: false, terminal: !voice, reason: "apply_failed" };
  }
  if (!applied.ok) {
    const terminal = applied.reason === "bad_phone" || !voice;
    return { flagged: false, terminal, reason: applied.reason };
  }

  if (!applied.already) {
    try {
      await notify({
        businessId: input.businessId,
        phoneE164: applied.phoneE164,
        displayName: applied.displayName,
        quote: clipQuote(quote),
        stoppedFlowNames: applied.stoppedFlowNames,
        source: input.source,
        sourceId: input.sourceId
      });
    } catch (err) {
      logger.warn("do-not-contact notify failed", {
        businessId: input.businessId,
        error: errorText(err)
      });
    }
  }

  return {
    flagged: true,
    terminal: true,
    reason: applied.already ? "already_flagged" : "flagged"
  };
}
