/**
 * Flag a contact phone that a carrier permanently cannot reach.
 *
 * Telnyx 10010 (D50, no valid LRN) is a property of the number. The contact
 * row is the place later dials look, including a number that only exists as
 * an alias on the surviving profile. A number with no contact row yet gets
 * a minimal customer row so the next dial still sees the flag.
 */
import { isDialableE164 } from "./do_not_contact.ts";
import { CALL_REASON } from "./ai_flows/call_outcome_meta.ts";
import {
  NUMBER_NOT_REACHABLE_PHRASE,
  TELNYX_UNREACHABLE_NUMBER_CODE
} from "./voice_outbound.ts";

// deno-lint-ignore no-explicit-any
export type PhoneUnreachableClient = any;

/** Logged on a skipped call or SMS outreach step to a flagged number. */
export const PHONE_UNREACHABLE_SKIP_REASON = "phone_unreachable";

type DbError = { message: string; code?: string };
type DbResult = { data: unknown; error: DbError | null };

function asRows(data: unknown): Record<string, unknown>[] {
  return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
}

function contactMatchOr(phone: string): string {
  return `customer_e164.eq.${phone},alias_e164s.cs.{${phone}}`;
}

/**
 * True when this number, or a contact that lists it as an alias, is flagged
 * unreachable. Throws when the read fails so a caller can fail closed
 * instead of dialing a number we already know is dead. A non-dialable
 * value is not flagged (there is nothing to look up).
 */
export async function isContactPhoneUnreachable(
  client: PhoneUnreachableClient,
  businessId: string,
  phoneE164: string
): Promise<boolean> {
  const phone = phoneE164.trim();
  if (!isDialableE164(phone)) return false;
  const { data, error } = (await client
    .from("contacts")
    .select("phone_unreachable_at")
    .eq("business_id", businessId)
    .or(contactMatchOr(phone))
    .limit(8)) as DbResult;
  if (error) throw new Error(`phone_unreachable lookup: ${error.message}`);
  return asRows(data).some((row) => typeof row.phone_unreachable_at === "string");
}

export type FlagUnreachableResult = "updated" | "inserted" | "skipped";

/**
 * Stamp the contact. Updates a primary number or an alias match. Inserts a
 * customer row when none exists yet. A unique-key race (another writer
 * created the row between the update and the insert) counts as updated.
 */
export async function flagContactPhoneUnreachable(
  client: PhoneUnreachableClient,
  businessId: string,
  phoneE164: string,
  reason: string
): Promise<FlagUnreachableResult> {
  const phone = phoneE164.trim();
  if (!isDialableE164(phone)) return "skipped";
  const now = new Date().toISOString();
  const patch = {
    phone_unreachable_at: now,
    phone_unreachable_reason: reason.slice(0, 80)
  };
  const updated = (await client
    .from("contacts")
    .update(patch)
    .eq("business_id", businessId)
    .or(contactMatchOr(phone))
    .select("id")) as DbResult;
  if (updated.error) throw new Error(`flag unreachable phone: ${updated.error.message}`);
  if (asRows(updated.data).length > 0) return "updated";
  const inserted = (await client.from("contacts").insert({
    business_id: businessId,
    customer_e164: phone,
    phone_unreachable_at: now,
    phone_unreachable_reason: patch.phone_unreachable_reason
  })) as DbResult;
  if (inserted.error) {
    if (inserted.error.code === "23505") return "updated";
    throw new Error(`flag unreachable phone: ${inserted.error.message}`);
  }
  return "inserted";
}

/** Dashboard notice row. The summary is the phrase the owner reads. */
export function numberNotReachableNotification(input: {
  businessId: string;
  toE164: string;
  flowId: string;
  id: string;
}): Record<string, unknown> {
  return {
    id: input.id,
    business_id: input.businessId,
    delivery_channel: "dashboard",
    status: "sent",
    kind: "number_not_reachable",
    summary: NUMBER_NOT_REACHABLE_PHRASE,
    payload: {
      summary: NUMBER_NOT_REACHABLE_PHRASE,
      to_e164: input.toE164,
      flow_id: input.flowId,
      telnyx_code: TELNYX_UNREACHABLE_NUMBER_CODE
    }
  };
}

/**
 * Dashboard notice row for a wrong number: the AI reached a live person
 * who is not the contact. The summary names the number (and the contact
 * when known) and asks the owner for a correct one, because the flag alone
 * only stops the retries; only the owner can fix the number.
 */
export function wrongNumberNotification(input: {
  businessId: string;
  toE164: string;
  flowId: string;
  id: string;
  contactName?: string | null;
}): Record<string, unknown> {
  const who =
    typeof input.contactName === "string" && input.contactName.trim()
      ? ` for ${input.contactName.trim()}`
      : "";
  const summary =
    `Wrong number${who} (${input.toE164}): the AI reached the wrong person. ` +
    "Please update the contact with the correct number.";
  return {
    id: input.id,
    business_id: input.businessId,
    delivery_channel: "dashboard",
    status: "sent",
    kind: "wrong_number",
    summary,
    payload: {
      summary,
      to_e164: input.toE164,
      flow_id: input.flowId,
      reason: CALL_REASON.WRONG_NUMBER,
      contact_name: typeof input.contactName === "string" ? input.contactName : null
    }
  };
}
