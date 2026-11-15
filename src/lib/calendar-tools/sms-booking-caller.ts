/**
 * Recent customer texts for the SMS booking slot guard.
 *
 * The Rowboat book webhook does not carry the thread. The confirming
 * text is already on sms_inbound_jobs (that table stays central). A
 * lookup failure books as before.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { inboundTextFromPayload } from "@/lib/db/sms-history";

type SmsClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

async function loadInboundRows(db: SmsClient, businessId: string, phone: string) {
  const table = db.from("sms_inbound_jobs");
  const selected = table.select("payload, created_at");
  const byBusiness = selected.eq("business_id", businessId);
  const byPhone = byBusiness.eq("customer_e164", phone);
  const customers = byPhone.is("staff_kind", null);
  const live = customers.is("deleted_at", null);
  const ordered = live.order("created_at", { ascending: false });
  return ordered.limit(8);
}

export async function smsCallerTextForBooking(
  businessId: string,
  phone: string | null | undefined,
  client?: SmsClient
): Promise<string> {
  const trimmed = (phone ?? "").trim();
  if (!trimmed) return "";
  try {
    const db = client ?? (await createSupabaseServiceClient());
    // v8 does not count this await. The helper body above is the read.
    /* c8 ignore next */
    const { data, error } = await loadInboundRows(db, businessId, trimmed);
    if (error || !Array.isArray(data)) return "";
    const lines: string[] = [];
    for (const row of [...data].reverse()) {
      const payload =
        row && typeof row === "object" && "payload" in row
          ? (row.payload as Record<string, unknown> | null)
          : null;
      const text = inboundTextFromPayload(payload).trim();
      if (text) lines.push(text);
    }
    return lines.join("\n");
  } catch {
    return "";
  }
}
