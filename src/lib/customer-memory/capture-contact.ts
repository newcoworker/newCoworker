/**
 * Captured-lead → contact promotion, shared by the lead-capture tools
 * (voice `capture_caller_details`, webchat/messenger/whatsapp capture-lead).
 *
 * Historically those tools only wrote `coworker_logs` (plus a counters-only
 * rollup on some surfaces), so a brand-new lead never counted as a contact
 * CREATION as far as AiFlows were concerned, `contact_created` flows fired
 * for dashboard adds, CSV imports, and the `upsert_customer` worker step,
 * but never for the highest-signal source: a real caller/visitor the AI just
 * talked to. This module closes that gap with the worker step's exact shape:
 *
 *   1. alias-aware existence pre-check (was this lead already a contact?),
 *   2. rollup via `record_customer_interaction` (creates or bumps, the same
 *      write the capture surfaces already did),
 *   3. best-effort email link (fills an empty email, never clobbers),
 *   4. `contact_created` fires ONLY when this capture created the row.
 *
 * Everything is best-effort and never throws: the capture's `coworker_logs`
 * row is already durably written by the caller, and a CRM/trigger failure
 * must never break a live call or chat turn.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  linkCustomerEmail,
  recordInteractionAndIncrement
} from "@/lib/customer-memory/db";
import type { CustomerMemoryChannel } from "@/lib/customer-memory/types";
import { fireContactEvent } from "@/lib/ai-flows/contact-event-hooks";
// Same placeholder rule the AiFlow filing path uses, imported rather than
// re-listed so the two can never drift (the plans/limits.ts precedent for
// reading a constant out of the Deno _shared tree).
import { isPlaceholderLeadName } from "../../../supabase/functions/_shared/ai_flows/engine";
import { logger } from "@/lib/logger";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/**
 * Source tag stamped on a NEWLY created contact so CRM views and AiFlow
 * `contact_created` trigger conditions can scope to the capture surface
 * (the event windowText carries a `tags:` line). Capture surfaces only,
 * other channels create contacts through their own paths.
 */
export const CAPTURE_SOURCE_TAGS: Partial<Record<CustomerMemoryChannel, string>> = {
  voice: "Voice Capture",
  webchat: "Webchat Lead",
  messenger: "Messenger Lead",
  whatsapp: "WhatsApp Lead"
};

export type CapturedContactInput = {
  /** Normalized E.164, callers coerce/validate before calling. */
  e164: string;
  name?: string | null;
  email?: string | null;
  /** Which surface captured the lead (becomes `contacts.last_channel`). */
  channel: CustomerMemoryChannel;
  /**
   * Override the tag stamped on a NEWLY created contact. Defaults to the
   * channel's CAPTURE_SOURCE_TAGS entry; a surface with no entry of its own
   * passes one explicitly (the public booking page stamps "Booking Page").
   * Channel and tag answer different questions and both are kept: the
   * channel is the last TOUCH and moves with every later interaction, the
   * tag is the ORIGIN and never expires.
   */
  sourceTag?: string;
};

export type CapturedContactResult = {
  /** True when THIS capture created the contact row (and the event fired). */
  created: boolean;
  /**
   * True when the captured email failed the shape check and was NOT saved.
   * The caller surfaces this to the model so it asks the person to repeat
   * the address instead of guessing a correction.
   */
  emailInvalid: boolean;
};

/**
 * Model-facing guidance returned with a capture whose email was refused.
 * The address is not saved anywhere as a contact email, and the model must
 * not invent a corrected one (carollibby49@ioud is not carollibby49@icloud.com
 * until the person says so).
 */
export const CAPTURE_INVALID_EMAIL_MESSAGE =
  "The email address could not be saved because it does not look like a valid email address. " +
  "Ask the person to repeat it slowly; do not guess a correction or save a different address.";

const errText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * Ensure the captured lead exists as a contact and fire `contact_created`
 * when this capture created it. Never throws.
 */
export async function ensureCapturedContact(
  businessId: string,
  input: CapturedContactInput,
  client?: SupabaseClient
): Promise<CapturedContactResult> {
  let db: SupabaseClient;
  try {
    db = client ?? (await createSupabaseServiceClient());
  } catch (err) {
    logger.warn("capture-contact: service client unavailable", {
      businessId,
      error: errText(err)
    });
    return { created: false, emailInvalid: false };
  }

  // Existence pre-check, alias-aware (a merged-away number lives in
  // alias_e164s on the surviving row). A read failure means we can't tell,
  // fail safe by treating the contact as pre-existing so a transient error
  // can never fire contact_created for an old contact (mirrors the worker's
  // upsert_customer step). E.164 is strictly `+digits`, safe in the filter.
  let existedBefore = true;
  try {
    const { data, error } = await db
      .from("contacts")
      .select("id")
      .eq("business_id", businessId)
      .or(`customer_e164.eq.${input.e164},alias_e164s.cs.{${input.e164}}`)
      .maybeSingle();
    if (!error) existedBefore = data != null;
  } catch (err) {
    logger.warn("capture-contact: existence pre-check failed", {
      businessId,
      error: errText(err)
    });
  }

  // A capture tool's `name` comes straight from a model, so it can be a
  // greeting stand-in rather than a name ("there", "unknown"). Filing one
  // makes every later surface believe the caller is called that, including
  // the nightly summarizer, which writes it into the rolling summary as
  // fact. A nameless lead must stay nameless.
  const rawName = input.name?.trim() || null;
  const name = rawName && !isPlaceholderLeadName(rawName) ? rawName : null;
  const email = input.email?.trim() || null;

  // Create-or-bump: the same rollup the capture surfaces already performed.
  // A failure here means the row may not exist, so the event below is
  // skipped rather than fired for a phantom contact.
  let rolledUp = false;
  try {
    await recordInteractionAndIncrement(
      businessId,
      input.e164,
      input.channel,
      { displayName: name },
      db
    );
    rolledUp = true;
  } catch (err) {
    logger.warn("capture-contact: rollup failed", {
      businessId,
      channel: input.channel,
      error: errText(err)
    });
  }

  // Email link: future inbound mail from this address rolls up to the same
  // phone-keyed profile. Independent of the rollup outcome, the link helper
  // creates a minimal profile itself when needed and never clobbers an
  // owner-set address. An invalid address is refused, never saved, and the
  // flag rides back so the caller can ask the person to repeat it.
  let emailInvalid = false;
  if (email) {
    try {
      const link = await linkCustomerEmail(businessId, input.e164, email, db);
      emailInvalid = link.invalidEmail;
    } catch (err) {
      logger.warn("capture-contact: linkCustomerEmail failed", {
        businessId,
        error: errText(err)
      });
    }
  }

  if (existedBefore || !rolledUp) return { created: false, emailInvalid };

  // Source tag on the NEW row only (never touch an existing contact's tags):
  // lets the owner's CRM views and `contact_created` flow conditions single
  // out capture-sourced leads. Best-effort, the tag is a nice-to-have.
  const sourceTag = input.sourceTag ?? CAPTURE_SOURCE_TAGS[input.channel];
  if (sourceTag) {
    try {
      const { error: tagErr } = await db
        .from("contacts")
        .update({ tags: [sourceTag], updated_at: new Date().toISOString() })
        .eq("business_id", businessId)
        .eq("customer_e164", input.e164);
      if (tagErr) throw new Error(tagErr.message);
    } catch (err) {
      logger.warn("capture-contact: source tag failed", {
        businessId,
        error: errText(err)
      });
    }
  }

  // contact_created triggers: a lead the AI just captured may start flows
  // watching for new contacts (the demo-caller / web-lead follow-ups).
  // Timestamped dedupe like the dashboard add: a deleted-then-recaptured
  // number is a NEW creation that must refire. Best-effort inside
  // fireContactEvent, a trigger failure never fails the capture.
  await fireContactEvent(businessId, {
    kind: "contact_created",
    contact: {
      e164: input.e164,
      ...(name ? { name } : {}),
      // An invalid address is never carried into the event: a flow acting
      // on it would email a dead address, or worse, file it as the
      // contact's email from the event side.
      ...(email && !emailInvalid ? { email } : {}),
      ...(sourceTag ? { tags: [sourceTag] } : {})
    },
    dedupeKey: `ce:created:${input.e164}:${Date.now()}`
  });
  return { created: true, emailInvalid };
}
