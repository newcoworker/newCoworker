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
import { classifyInboundIntent } from "@/lib/inbound-intent/classify";
import {
  DO_NOT_CONTACT_KIND,
  INBOUND_INTENT_REVIEW_KIND,
  applyDoNotContact,
  clipQuote,
  type ApplyDoNotContactResult,
  type DoNotContactClient,
  type DoNotContactSource
} from "../../../supabase/functions/_shared/do_not_contact";
import {
  decideInboundIntent,
  fastPathInboundIntent,
  mentionsHumanPreference,
  needsReviewOwnerAlert,
  notNowOwnerAlert,
  wantsHumanOwnerAlert
} from "../../../supabase/functions/_shared/inbound_intent";

export type ReviewDoNotContactInput = {
  source: DoNotContactSource;
  businessId: string;
  phoneE164: string;
  text: string;
  sourceId: string;
  /**
   * A deterministic spoken opt-out the edge sweep already matched on the
   * caller's own words (matchSpokenOptOut). Voice only: when set, the
   * model is skipped and the flag is applied with this quote. A spoken
   * quote on any other source is ignored and the normal classification
   * runs.
   */
  spokenQuote?: string;
};

export type ReviewDoNotContactResult = {
  flagged: boolean;
  /**
   * The sweep may stop retrying this call. True only for settled outcomes
   * (empty text, bad phone, not a match, flagged): a model or flag-write
   * failure is retryable on every source, SMS included. SMS used to be
   * terminal here, so a transient failure on a texted stop was never
   * retried and the contact kept getting messaged (Susan Nelson, Nov 4).
   */
  terminal: boolean;
  reason: string;
};

type ReviewDeps = {
  client?: DoNotContactClient;
  classify?: typeof classifyDoNotContact;
  classifyIntent?: typeof classifyInboundIntent;
  apply?: typeof applyDoNotContact;
  notify?: typeof notifyDoNotContactOwner;
  notifyIntent?: typeof notifyInboundIntentOwner;
};

type NotifyInboundIntentOwnerInput = {
  businessId: string;
  phoneE164: string;
  quote: string;
  intent: "wants_human" | "not_now" | "needs_review";
  summary: string;
  source: DoNotContactSource;
  sourceId: string;
};

/**
 * Owner alert for an inbound intent that is not an opt out. The copy never
 * says the contact asked not to be contacted: a wants_human text is the
 * opposite, and a needs_review text is unsettled. The contact is not
 * flagged and AI replies stay paused only for this turn; the owner decides
 * the follow up. The alert is addressed by phone: the review step never
 * knows the contact's name, so there is no display name to carry here.
 */
async function notifyInboundIntentOwner(input: NotifyInboundIntentOwnerInput): Promise<void> {
  await dispatchUrgentNotification({
    businessId: input.businessId,
    kind: INBOUND_INTENT_REVIEW_KIND,
    summary: input.summary,
    smsBody: input.summary,
    emailSubject: input.summary,
    emailBody: input.summary,
    contactE164: input.phoneE164,
    leadLabel: null,
    payload: {
      quote: input.quote,
      intent: input.intent,
      contact_name: null,
      contact_e164: input.phoneE164,
      about_e164: input.phoneE164,
      source: input.source,
      source_id: input.sourceId
    }
  });
}

function intentAlertSummary(args: {
  intent: "wants_human" | "not_now" | "needs_review";
  name: string;
  quote: string;
}): string {
  if (args.intent === "wants_human") return wantsHumanOwnerAlert(args);
  if (args.intent === "not_now") return notNowOwnerAlert(args);
  return needsReviewOwnerAlert(args);
}

async function notifyDoNotContactOwner(input: {
  businessId: string;
  phoneE164: string;
  displayName: string | null;
  quote: string;
  stoppedFlowNames: string[];
  strippedTags: string[];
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
      stripped_tags: input.strippedTags,
      contact_name: named ?? null,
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

/** Flag-write attempts including the first. A write is a fast database call. */
const REVIEW_APPLY_ATTEMPTS = 3;

/**
 * Classify (unless this is a STOP keyword) and remove the contact from
 * follow-up outreach. `terminal: false` means the caller should retry: the
 * model or the flag write failed and a later pass might work. That is true
 * for SMS as well as voice: a transient failure on a texted stop used to
 * be terminal, so nothing ever retried it.
 *
 * The apply step gets a bounded in-process retry (a flag write is a fast
 * database call, so three attempts cost milliseconds). The classify step
 * does not: one model call can already take the route's whole budget, so
 * its retry is the caller re-posting the review, which terminal: false
 * asks for.
 */
export async function reviewDoNotContact(
  input: ReviewDoNotContactInput,
  deps: ReviewDeps = {}
): Promise<ReviewDoNotContactResult> {
  const classify = deps.classify ?? classifyDoNotContact;
  const classifyIntent = deps.classifyIntent ?? classifyInboundIntent;
  const applyFn = deps.apply ?? applyDoNotContact;
  const notify = deps.notify ?? notifyDoNotContactOwner;
  const notifyIntent = deps.notifyIntent ?? notifyInboundIntentOwner;

  const intentAlert = async (args: {
    intent: "wants_human" | "not_now" | "needs_review";
    quote: string;
  }): Promise<void> => {
    try {
      await notifyIntent({
        businessId: input.businessId,
        phoneE164: input.phoneE164,
        quote: args.quote,
        intent: args.intent,
        summary: intentAlertSummary({
          intent: args.intent,
          name: input.phoneE164,
          quote: args.quote
        }),
        source: input.source,
        sourceId: input.sourceId
      });
    } catch (err) {
      logger.warn("inbound intent notify failed", {
        businessId: input.businessId,
        error: errorText(err)
      });
    }
  };

  let quote: string;
  let reason: string;
  if (input.source === "voice_call" && input.spokenQuote?.trim()) {
    // Deterministic spoken opt-out, already matched on the edge: no model
    // call. The flag is applied and the owner notified exactly as on the
    // model path below.
    quote = clipQuote(input.spokenQuote);
    reason = /\b(?:cancelled|canceled)\b/i.test(quote)
      ? "caller said they cancelled on a voice call"
      : "spoken opt-out on call";
  } else if (input.source === "sms_stop") {
    // A bare carrier keyword ("STOP", "Stop.") flags without a model call.
    // Anything else runs the intent classifier first: Daniel P Milton
    // ("Call me as a real person or don't call me at all") matches the
    // regex explicit-stop list, but the classifier says wants_human, so
    // nothing is opted out and the owner hears he wants a real person.
    const fastPath = fastPathInboundIntent(input.text);
    // A blank text has nothing to classify: the webhook already settled
    // this as a STOP, so flag it with the keyword quote and no model call.
    if (fastPath?.intent === "opt_out" || !input.text.trim()) {
      quote = clipQuote(input.text) || "STOP";
      reason = "texted STOP";
    } else {
      const classified = await classifyIntent({ text: input.text, businessId: input.businessId });
      if (!classified.ok) {
        // A model failure on a human-preference text is needs_review, never
        // an opt out; any other model failure is retryable.
        if (mentionsHumanPreference(input.text)) {
          await intentAlert({ intent: "needs_review", quote: clipQuote(input.text) });
          return { flagged: false, terminal: false, reason: "needs_review" };
        }
        return { flagged: false, terminal: false, reason: classified.reason };
      }
      const decided = decideInboundIntent({
        text: input.text,
        fastPath,
        explicitStop: true,
        classified
      });
      if (decided.action === "wants_human" || decided.action === "not_now") {
        await intentAlert({
          intent: decided.action,
          quote: decided.quote ?? clipQuote(input.text)
        });
        return { flagged: false, terminal: true, reason: decided.action };
      }
      if (decided.action === "needs_review") {
        // An unsure verdict (an unparseable reply, or a low-confidence
        // wants_human / not_now) on a text that mentions a person must
        // not flag: the owner is alerted and a person checks it. The
        // terminal:false + needs_review shape is the same one the
        // model-failure branch above returns, so the edge caller reads
        // it as not_a_stop instead of falling through to a local apply.
        // The quote is the clipped text: decideInboundIntent always sets
        // it to clipInboundQuote(text) for needs_review, which clips
        // exactly like clipQuote.
        await intentAlert({
          intent: "needs_review",
          quote: clipQuote(input.text)
        });
        return { flagged: false, terminal: false, reason: "needs_review" };
      }
      // Anything else on a regex explicit stop behaves as today: flag it.
      // (decideInboundIntent never returns needs_review here except
      // through the branch above: a failed classifier is settled by the
      // human-preference check before decide runs.)
      quote = clipQuote(input.text);
      reason = "texted STOP";
    }
  } else if (input.source === "sms") {
    // Inbound SMS the regex did not catch. The intent classifier decides:
    // opt_out flags, wants_human / not_now alerts the owner without
    // flagging, no_reply is the quiet #2433 close, anything else is not a
    // match. A bare "Stop." that the webhook missed still flags here
    // through the fast path.
    const fastPath = fastPathInboundIntent(input.text);
    if (fastPath?.intent === "opt_out") {
      quote = clipQuote(input.text);
      reason = "asked not to be contacted";
    } else if (fastPath?.intent === "no_reply") {
      return { flagged: false, terminal: true, reason: "no_reply" };
    } else {
      const classified = await classifyIntent({ text: input.text, businessId: input.businessId });
      if (!classified.ok) {
        // "empty" is settled (there is no text to classify); a model
        // failure is retryable.
        return {
          flagged: false,
          terminal: classified.reason === "empty",
          reason: classified.reason
        };
      }
      const decided = decideInboundIntent({
        text: input.text,
        fastPath,
        explicitStop: false,
        classified
      });
      if (decided.action === "opt_out") {
        quote = decided.quote ?? clipQuote(input.text);
        reason = "asked not to be contacted";
      } else if (decided.action === "wants_human" || decided.action === "not_now") {
        await intentAlert({
          intent: decided.action,
          quote: decided.quote ?? clipQuote(input.text)
        });
        return { flagged: false, terminal: true, reason: decided.action };
      } else if (decided.action === "no_reply") {
        return { flagged: false, terminal: true, reason: "no_reply" };
      } else {
        return { flagged: false, terminal: true, reason: "not_a_match" };
      }
    }
  } else {
    const classified = await classify({ text: input.text, businessId: input.businessId });
    if (!classified.ok) {
      // "empty" is settled (there is no text to classify); a model failure
      // is retryable on every source.
      return {
        flagged: false,
        terminal: classified.reason === "empty",
        reason: classified.reason
      };
    }
    if (!classified.decision.doNotContact) {
      return { flagged: false, terminal: true, reason: "not_a_match" };
    }
    quote = classified.decision.quote;
    reason = "asked not to be contacted";
  }

  const client = deps.client ?? (await createSupabaseServiceClient());
  let applied: ApplyDoNotContactResult | null = null;
  let applyError: unknown = null;
  for (let attempt = 0; attempt < REVIEW_APPLY_ATTEMPTS; attempt++) {
    try {
      applied = await applyFn(client, {
        businessId: input.businessId,
        phoneE164: input.phoneE164,
        source: input.source,
        sourceId: input.sourceId,
        quote,
        reason
      });
      applyError = null;
      // A bad phone is settled, not transient: retrying cannot fix it.
      if (applied.ok || applied.reason === "bad_phone") break;
    } catch (err) {
      applied = null;
      applyError = err;
    }
  }
  if (applyError !== null) {
    logger.warn("do-not-contact apply failed", {
      businessId: input.businessId,
      error: errorText(applyError)
    });
    return { flagged: false, terminal: false, reason: "apply_failed" };
  }
  /* v8 ignore next 3 -- unreachable: the retry loop either assigns a result
     or records an error on every attempt, so applied is set whenever
     applyError is null. Kept for the type narrowing below. */
  if (!applied) {
    return { flagged: false, terminal: false, reason: "apply_failed" };
  }
  if (!applied.ok) {
    return {
      flagged: false,
      terminal: applied.reason === "bad_phone",
      reason: applied.reason
    };
  }

  if (!applied.already) {
    try {
      await notify({
        businessId: input.businessId,
        phoneE164: applied.phoneE164,
        displayName: applied.displayName,
        quote: clipQuote(quote),
        stoppedFlowNames: applied.stoppedFlowNames,
        strippedTags: applied.strippedTags,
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
