import { describe, expect, it } from "vitest";
import { SUPABASE_URL, seedBusiness, seedContact, serviceDb } from "./harness";

// The dashboard-side src/lib helpers construct their own service client
// from the app env vars; point them at the itest stack BEFORE the lazy
// createSupabaseServiceClient() call inside any helper runs. The import
// below takes an injected client, so this is only a belt-and-braces for
// the helpers importLeadBacklog calls internally.
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY =
  process.env.ITEST_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";

import { importLeadBacklog } from "@/lib/ai-flows/lead-backlog";

const PHONE = "+16025551234";
const EMAIL = "placeholder@example.com";

/**
 * Lead-backlog placeholder gap (PR #2320 round 2 item 1): a row whose
 * email matches an email-keyed placeholder contact (no real phone yet)
 * and which carries a dialable phone must be promoted onto that phone
 * BEFORE the row enqueues, because the flow runtime
 * (record_customer_interaction) has no email merge. Without the promote
 * the runtime creates a second, phone-keyed contact for the same person.
 * With it, one contact survives the runtime call.
 */
describe("lead-backlog placeholder promote", () => {
  const db = serviceDb();

  async function countContacts(businessId: string): Promise<number> {
    const { count, error } = await db
      .from("contacts")
      .select("id", { count: "exact", head: true })
      .eq("business_id", businessId);
    if (error) throw new Error(`countContacts: ${error.message}`);
    return count ?? 0;
  }

  it("leaves ONE contact after record_customer_interaction for the placeholder case", async () => {
    const businessId = await seedBusiness(db, "Lead backlog placeholder promote");
    await seedContact(db, businessId, `email:${EMAIL}`, {
      email: EMAIL,
      display_name: "Placeholder Person"
    });

    const summary = await importLeadBacklog(
      businessId,
      [{ full_name: "Placeholder Person", phone: PHONE, email: EMAIL }],
      {},
      db as never
    );
    // No flow is enabled for this business, so the row matches nothing;
    // the point is the promote already happened, not the enqueue.
    expect(summary.held).toBe(0);

    const { data, error } = await db.rpc("record_customer_interaction", {
      p_business_id: businessId,
      p_customer_e164: PHONE,
      p_channel: "sms",
      p_display_name: null
    });
    if (error) throw new Error(`record_customer_interaction: ${error.message}`);
    const row = (Array.isArray(data) ? data[0] : data) as { customer_e164?: string };
    expect(row.customer_e164).toBe(PHONE);

    expect(await countContacts(businessId)).toBe(1);
  });

  it("without the import, the same runtime call creates a duplicate contact", async () => {
    const businessId = await seedBusiness(db, "Lead backlog placeholder control");
    await seedContact(db, businessId, `email:${EMAIL}`, {
      email: EMAIL,
      display_name: "Placeholder Person"
    });

    const { error } = await db.rpc("record_customer_interaction", {
      p_business_id: businessId,
      p_customer_e164: PHONE,
      p_channel: "sms",
      p_display_name: null
    });
    if (error) throw new Error(`record_customer_interaction: ${error.message}`);

    // The email-keyed placeholder plus the new phone-keyed row: the gap
    // the promote exists to close.
    expect(await countContacts(businessId)).toBe(2);
  });
});
