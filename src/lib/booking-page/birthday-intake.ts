/**
 * Booking-page intake birthday capture.
 *
 * There is no date question type on the booking page, and adding one is a
 * form-builder project. What owners actually do is add a text question
 * labeled "Birthday" or "Date of birth", so that label is the contract:
 * a TEXT intake question whose label names a birthday, answered with
 * anything the shared birthday parser accepts (including month/day with
 * no year), lands on contacts.birthday so birthday automations can fire.
 *
 * Fill-only, never overwrite: a birthday already on file (owner-set, CSV,
 * or told to the coworker) beats a booking form answer. Everything here
 * is best-effort and never throws: the booking is already durable when
 * this runs, and a birthday must never fail it.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { parseBirthdayInput } from "../../../supabase/functions/_shared/birthday_input";
import type { BookingIntakeQuestion, IntakeAnswers } from "./intake";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const BIRTHDAY_LABEL_RE = /\b(birthday|birth ?date|date of birth|dob)\b/i;

/** The visitor's answer to a birthday-labeled text question, if any. */
export function birthdayIntakeAnswer(
  questions: BookingIntakeQuestion[],
  answers: IntakeAnswers
): string | null {
  for (const q of questions) {
    if (q.type !== "text" || !BIRTHDAY_LABEL_RE.test(q.label)) continue;
    const value = answers[q.id];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Save a booking intake birthday onto the contact, only when the contact
 * has none yet. Returns true when a birthday was written. Call AFTER
 * ensureCapturedContact so the row exists. Never throws.
 */
export async function saveBookingBirthday(
  businessId: string,
  phone: string,
  questions: BookingIntakeQuestion[],
  answers: IntakeAnswers,
  client?: SupabaseClient
): Promise<boolean> {
  const answer = birthdayIntakeAnswer(questions, answers);
  if (!answer) return false;
  const parsed = parseBirthdayInput(answer);
  if (!parsed.ok) {
    logger.warn("booking-page: intake birthday answer did not parse, not saved", {
      businessId
    });
    return false;
  }
  try {
    const db = client ?? (await createSupabaseServiceClient());
    // Alias-aware, like every other contact read: the booking number may
    // be a merged-away alias of the surviving profile.
    const { data, error } = await db
      .from("contacts")
      .select("id,birthday")
      .eq("business_id", businessId)
      .or(`customer_e164.eq.${phone},alias_e164s.cs.{${phone}}`)
      .maybeSingle();
    if (error) throw new Error(error.message);
    const row = data as { id: string; birthday: string | null } | null;
    if (!row || row.birthday) return false;
    // The is-null guard keeps a concurrent writer (the customer telling
    // the coworker at the same moment) from being overwritten.
    const { error: updateError } = await db
      .from("contacts")
      .update({ birthday: parsed.iso, updated_at: new Date().toISOString() })
      .eq("id", row.id)
      .is("birthday", null);
    if (updateError) throw new Error(updateError.message);
    return true;
  } catch (err) {
    logger.warn("booking-page: intake birthday save failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}
