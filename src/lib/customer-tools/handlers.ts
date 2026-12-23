/**
 * Channel-agnostic cores for the customer-memory tools
 * (`customer_lookup_by_phone`, `customer_set_display_name`,
 * `customer_append_pinned_note`, `customer_set_birthday`).
 *
 * Two callers share these:
 *   - the /api/voice/tools/* adapters (Gemini Live voice bridge), and
 *   - /api/rowboat/tool-call (the per-tenant Rowboat project's tool
 *     webhook, used by the texting + dashboard coworkers).
 *
 * Keeping the subtle behaviours (owner-name no-clobber, pinned_md cap +
 * oldest-first truncation, force-create-on-missing-row) in one place so the
 * surfaces can't drift apart. All functions return the raw `{ ok, detail?,
 * data? }` tool-result shape; transport-level concerns (auth, arg schemas,
 * HTTP envelopes) stay with the callers.
 */

import {
  getCustomerMemory,
  recordInteractionAndIncrement,
  setCustomerBirthdayIfEmpty,
  updateCustomerOwnerFields
} from "@/lib/customer-memory/db";
import { summarizeCustomerMemoryAndLog } from "@/lib/customer-memory/summarizer";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { loadContactTimeline } from "../../../supabase/functions/_shared/contact_context";
import {
  BIRTHDAY_PLACEHOLDER_YEAR,
  parseBirthdayInput
} from "../../../supabase/functions/_shared/birthday_input";

export type CustomerToolResult = {
  ok: boolean;
  detail?: string;
  data?: unknown;
};

export type CustomerToolChannel = "voice" | "sms" | "dashboard";

export const E164_RE = /^\+[1-9]\d{6,15}$/;

/** Hard cap on persisted pinned_md. MUST match the dashboard editor's
 * own cap (`src/components/dashboard/CustomerProfileEditor.tsx`
 * PINNED_MAX = 2000) AND the PATCH validator
 * (`src/app/api/dashboard/customers/[customerE164]/route.ts`
 * `pinnedMd: z.string().max(2000)`). If a tool wrote past the dashboard
 * cap, the owner would be unable to save edits to the same field through
 * the dashboard (PATCH `.max()` rejects), making the field effectively
 * read-only after a long enough pin sequence. Keep all three numbers in
 * lockstep. */
export const PINNED_MAX_CHARS = 2000;

/**
 * `customer_lookup_by_phone` core. A malformed phone reports `found:false`
 * rather than erroring, Telnyx has been observed to deliver "anonymous" /
 * "" / "unknown" as the caller id in spotty CNAM cases, and the model
 * should just treat those as "nobody on file".
 *
 * `recentInteractions` is the cross-channel raw timeline (SMS both
 * directions + recent call summaries, contact_context.ts): mid-first-
 * conversation the rolling `summary` is still empty, the summarize sweep
 * runs later, so without it a lookup told the agent NOTHING about an
 * exchange that happened minutes ago (the 2026-07-14 Truly incident
 * class). Best-effort: a timeline failure degrades to the pre-existing
 * summary-only shape, never a failed lookup.
 */
export async function lookupCustomerByPhone(
  businessId: string,
  phone: string
): Promise<CustomerToolResult> {
  if (!E164_RE.test(phone)) {
    return { ok: true, data: { found: false } };
  }
  const memory = await getCustomerMemory(businessId, phone);
  if (!memory) {
    return { ok: true, data: { found: false } };
  }
  let recentInteractions: string | null = null;
  try {
    const db = await createSupabaseServiceClient();
    // The loader is alias-aware: it resolves the profile's primary +
    // merged-away numbers itself, so one call covers a merged contact.
    recentInteractions = await loadContactTimeline(db, businessId, phone);
  } catch (e) {
    console.error("lookupCustomerByPhone: timeline load failed", e);
  }
  return {
    ok: true,
    data: {
      found: true,
      customer: {
        displayName: memory.display_name,
        customerE164: memory.customer_e164,
        // Customer-safe summary only, owner notes (pinned_md) stay
        // server-side; the agent uses them for steering but doesn't
        // read them back to the customer.
        summary: memory.summary_md,
        // The stored birth date (YYYY-MM-DD, placeholder year when only
        // the month/day are known) or null. For the agent's awareness;
        // prompts tell it not to volunteer the value.
        birthday: memory.birthday ? memory.birthday.slice(0, 10) : null,
        lastChannel: memory.last_channel,
        lastInteractionAt: memory.last_interaction_at,
        totalInteractionCount: memory.total_interaction_count,
        ...(recentInteractions ? { recentInteractions } : {})
      }
    }
  };
}

/**
 * Model-facing text for the two no-op branches below.
 *
 * `ok: true` alone was read as success. On Chris Bartelot's call (Aug 3 2026)
 * the voice coworker re-asked for a name it already had, mis-heard the repeat,
 * called this tool, got `{ ok: true, updated: false }` back, and told the
 * caller "I've updated your name here", while the contact row was untouched.
 * The system instruction already bans announcing an action whose tool call did
 * not succeed; the result shape is what made a refusal look like a success.
 *
 * So the no-op says so in words the model cannot round off, and names the
 * value that IS saved so it has something true to say instead.
 */
export const NAME_UNCHANGED_MESSAGE =
  "NOT UPDATED. This contact already has a DIFFERENT saved name, and customer " +
  "channels never overwrite one. Do not tell the caller their name was changed, " +
  "added, corrected, or noted. If the saved name is wrong, say a teammate will fix it.";

/**
 * The other no-op, and emphatically NOT a refusal.
 *
 * `updated: false` covers two different situations, and the first version of
 * this change gave both the refusal text above. That was wrong for the common
 * one: when no row exists, `recordInteractionAndIncrement` force-creates it
 * WITH this name, the re-read then matches, and the code lands here, so on a
 * first-time caller who just gave their name, the tool would have told the
 * model to deny that anything was saved.
 *
 * What is true in both paths that reach here is the outcome the caller cares
 * about: the name on file is exactly the one requested. Nothing was
 * overwritten and nothing needs correcting, so the model may speak normally.
 */
export const NAME_ALREADY_MATCHES_MESSAGE =
  "No change needed: this contact's saved name is already exactly this, so " +
  "nothing was overwritten. The name IS on file. Acknowledging that you have " +
  "it is fine; just do not claim you changed or corrected it.";

/**
 * `customer_set_display_name` core. Customer surfaces (voice/SMS) never
 * overwrite a name that is already set, agent-discovered names only land
 * when display_name is currently null/empty. The DASHBOARD surface is the
 * owner speaking, so there a rename IS authoritative: it overwrites,
 * stamps name_source='manual' (same provenance as a contacts-UI edit), and
 * force-regenerates the rolling summary so the old name doesn't linger in
 * summary_md (observed live: the coworker kept calling a renamed lead by
 * the summary's stale full name). Force-creates the customer row via the
 * inbound-path RPC when missing so the write always persists.
 */
export async function setCustomerDisplayName(
  businessId: string,
  phone: string,
  displayName: string,
  channel: CustomerToolChannel
): Promise<CustomerToolResult> {
  let existing = await getCustomerMemory(businessId, phone);
  if (!existing) {
    await recordInteractionAndIncrement(businessId, phone, channel, {
      displayName
    });
    existing = await getCustomerMemory(businessId, phone);
  }
  // Re-check after the create above: the RPC's `p_display_name` will have
  // already populated display_name on a brand-new row, in which case no
  // follow-up UPDATE is needed.
  const current = existing?.display_name?.trim() ?? "";
  if (current) {
    if (current === displayName) {
      return {
        ok: true,
        data: {
          updated: false,
          reason: "name_already_set_matches",
          savedName: current,
          message: NAME_ALREADY_MATCHES_MESSAGE
        }
      };
    }
    if (channel !== "dashboard") {
      return {
        ok: true,
        data: {
          updated: false,
          reason: "name_already_set",
          savedName: current,
          message: NAME_UNCHANGED_MESSAGE
        }
      };
    }
    await updateCustomerOwnerFields(businessId, phone, {
      displayName,
      nameSource: "manual"
    });
    // Fire-and-forget: regenerate summary_md so the old name is corrected at
    // its source, not just on the contact row. `force` bypasses the
    // threshold/debounce gates (a rename adds no interaction, so the normal
    // gate would skip). A failure only delays the correction to the next
    // interaction's summarizer run.
    void summarizeCustomerMemoryAndLog(businessId, phone, {}, { force: true });
    return { ok: true, data: { updated: true, previous: current } };
  }
  await updateCustomerOwnerFields(businessId, phone, { displayName });
  return { ok: true, data: { updated: true } };
}

/**
 * `customer_append_pinned_note` core. Appends a date-stamped line to
 * pinned_md, truncating oldest-first when the cap is exceeded. Refuses a
 * single note that alone exceeds the cap (`note_too_long`), better the
 * agent re-summarize than crowd out everything else.
 *
 * `stampLabel` names the originating surface in the persisted line, e.g.
 * "voice" → "[2026-06-10 via voice]".
 */
export async function appendCustomerPinnedNote(
  businessId: string,
  phone: string,
  note: string,
  channel: CustomerToolChannel,
  stampLabel: string
): Promise<CustomerToolResult> {
  const stamp = `[${new Date().toISOString().slice(0, 10)} via ${stampLabel}]`;
  const newLine = `${stamp} ${note}`;
  if (newLine.length > PINNED_MAX_CHARS) {
    return { ok: false, detail: "note_too_long" };
  }
  let existing = await getCustomerMemory(businessId, phone);
  if (!existing) {
    await recordInteractionAndIncrement(businessId, phone, channel, {});
    existing = await getCustomerMemory(businessId, phone);
  }
  const prior = existing?.pinned_md?.trim() ?? "";
  // `wanted` is what we WOULD write ignoring the cap; `combined` is what we
  // persist. Comparing the two keeps `truncated` honest even on the very
  // first note (no separator case).
  const wanted = prior ? `${prior}\n\n${newLine}` : newLine;
  const combined =
    wanted.length > PINNED_MAX_CHARS ? wanted.slice(wanted.length - PINNED_MAX_CHARS) : wanted;
  await updateCustomerOwnerFields(businessId, phone, { pinnedMd: combined });
  return {
    ok: true,
    data: {
      appended: true,
      pinnedChars: combined.length,
      truncated: combined.length < wanted.length
    }
  };
}

const BIRTHDAY_UNCHANGED_MESSAGE =
  "NOT UPDATED. This contact already has a DIFFERENT birthday on file, and customer " +
  "channels never overwrite one. Do not tell them their birthday was changed, added, " +
  "corrected, or noted. If the saved birthday is wrong, say a teammate will fix it.";

const BIRTHDAY_ALREADY_MATCHES_MESSAGE =
  "No change needed: this contact's saved birthday is already exactly this, so " +
  "nothing was overwritten. The birthday IS on file. Acknowledging that you have " +
  "it is fine; just do not claim you changed or corrected it.";

/**
 * `customer_set_birthday` core. The customer tells the coworker their
 * birthday ("my birthday is March 5"); month/day alone is enough, the
 * shared parser stores a placeholder year so the age stays unknown.
 * No-clobber exactly like setCustomerDisplayName: a DIFFERENT birthday
 * already on file is never overwritten from a customer channel (the
 * owner can change it on the contact page), the same one reports
 * already-on-file, and a missing contact is force-created like the
 * sibling tools. Email-keyed and malformed phones are refused: this
 * tool is keyed by the texter/caller number, never an address.
 */
export async function setCustomerBirthday(
  businessId: string,
  phone: string,
  birthdayRaw: string,
  channel: CustomerToolChannel
): Promise<CustomerToolResult> {
  if (!E164_RE.test(phone)) {
    return {
      ok: false,
      detail: "invalid_phone",
      data: {
        updated: false,
        message:
          "NOT SAVED. A birthday can only be saved against a phone number, and this " +
          "contact key is not one. Do not tell them it was saved."
      }
    };
  }
  const parsed = parseBirthdayInput(birthdayRaw);
  if (!parsed.ok) {
    return {
      ok: false,
      detail: parsed.reason === "future" ? "future_birthday" : "invalid_birthday",
      data: {
        updated: false,
        message:
          parsed.reason === "future"
            ? "NOT SAVED. That birthday is in the future. Ask them to repeat it; do not guess a correction."
            : "NOT SAVED. That did not read as a real birthday date. Ask them to repeat it, month and day is enough; do not guess a correction."
      }
    };
  }
  let existing = await getCustomerMemory(businessId, phone);
  if (!existing) {
    await recordInteractionAndIncrement(businessId, phone, channel, {});
    existing = await getCustomerMemory(businessId, phone);
  }
  const alreadyOnFile = (current: string): CustomerToolResult => {
    // A yearless side (placeholder year) agrees on month/day alone:
    // "March 5" against a stored 1990-03-05 is the same birthday, not
    // a conflict, and a full date against a stored yearless birthday
    // is not filled in either (customer channels never overwrite).
    const yearless =
      !parsed.hasYear || current.startsWith(`${BIRTHDAY_PLACEHOLDER_YEAR}-`);
    const matches =
      current === parsed.iso ||
      (yearless && current.slice(5) === parsed.iso.slice(5));
    return {
      ok: true,
      data: matches
        ? {
            updated: false,
            reason: "birthday_already_set_matches",
            savedBirthday: current,
            message: BIRTHDAY_ALREADY_MATCHES_MESSAGE
          }
        : {
            updated: false,
            reason: "birthday_already_set",
            savedBirthday: current,
            message: BIRTHDAY_UNCHANGED_MESSAGE
          }
    };
  };
  const current = existing?.birthday ? existing.birthday.slice(0, 10) : null;
  if (current) return alreadyOnFile(current);
  const wrote = await setCustomerBirthdayIfEmpty(
    businessId,
    existing?.customer_e164 ?? phone,
    parsed.iso
  );
  if (!wrote) {
    // Lost the race (or the force-created row never materialized):
    // re-read so a concurrent save is reported, never overwritten.
    const reread = await getCustomerMemory(businessId, phone);
    const winner = reread?.birthday ? reread.birthday.slice(0, 10) : null;
    if (winner) return alreadyOnFile(winner);
    // Nothing was persisted (the contact row never materialized):
    // never report a save that did not happen.
    return {
      ok: false,
      detail: "birthday_not_saved",
      data: {
        updated: false,
        message:
          "NOT SAVED. The birthday could not be written to this contact. " +
          "Do not tell them it was saved; a teammate can add it."
      }
    };
  }
  return {
    ok: true,
    data: {
      updated: true,
      birthday: parsed.iso,
      message: "Saved. This contact's birthday is now on file."
    }
  };
}
