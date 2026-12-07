/**
 * Node-side do-not-contact guard: the shared Edge lookup (flag OR DNC tag)
 * wrapped in the same { ok } result shape as checkSmsOptOut, so every Node
 * send site can fail closed on a lookup error without catching throws
 * itself. A contact tag reading "DNC" blocks outbound sends the same way
 * contacts.do_not_contact does.
 */
import {
  checkContactDoNotContact,
  checkContactEmailDoNotContact,
  type DoNotContactMatch
} from "../../../supabase/functions/_shared/do_not_contact";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type DoNotContactGuardResult =
  | ({ ok: true } & DoNotContactMatch)
  | { ok: false; error: string };

async function guard(
  check: (client: SupabaseClient) => Promise<DoNotContactMatch>,
  client?: SupabaseClient
): Promise<DoNotContactGuardResult> {
  try {
    const db = client ?? (await createSupabaseServiceClient());
    const match = await check(db);
    return { ok: true, ...match };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Flag OR DNC tag for this business and phone number. */
export function checkDoNotContactByPhone(
  businessId: string,
  phoneE164: string,
  client?: SupabaseClient
): Promise<DoNotContactGuardResult> {
  return guard((db) => checkContactDoNotContact(db, businessId, phoneE164), client);
}

/** Flag OR DNC tag for this business and email address. */
export function checkDoNotContactByEmail(
  businessId: string,
  email: string,
  client?: SupabaseClient
): Promise<DoNotContactGuardResult> {
  return guard((db) => checkContactEmailDoNotContact(db, businessId, email), client);
}
