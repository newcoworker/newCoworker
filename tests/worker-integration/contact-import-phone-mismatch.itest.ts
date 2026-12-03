import { describe, expect, it } from "vitest";
import { recordImportedPhoneMismatch } from "@/lib/contacts/identity";
import { seedBusiness, seedContact, serviceDb } from "./harness";

/**
 * The REAL append_imported_phone_mismatch RPC against a REAL local Postgres:
 * two concurrent appends of the same number must leave exactly one entry.
 * The unit suite (tests/contacts-identity.test.ts) can only drive the RPC
 * semantics through a fake; this is the proof the row lock and the server-side
 * dedupe hold under a genuine race.
 *
 * Run: npm run test:worker-integration (needs `supabase start` first).
 */

describe("append_imported_phone_mismatch concurrency", () => {
  it("two concurrent appends of the same number leave a single entry", async () => {
    const db = serviceDb();
    const businessId = await seedBusiness(db, "Mismatch concurrency");
    await seedContact(db, businessId, "+15550009999", {
      email: "jane@example.com",
      type: "customer",
      imported_phone_mismatches: []
    });
    const { data: rows, error: readErr } = await db
      .from("contacts")
      .select("id")
      .eq("business_id", businessId)
      .eq("customer_e164", "+15550009999")
      .limit(1);
    if (readErr) throw new Error(`seed read: ${readErr.message}`);
    const contactId = (rows as Array<{ id: string }>)[0]?.id;
    expect(contactId).toBeTruthy();

    const [first, second] = await Promise.all([
      recordImportedPhoneMismatch(db, businessId, contactId as string, "+16025551234"),
      recordImportedPhoneMismatch(db, businessId, contactId as string, "+16025551234")
    ]);
    expect(first).toEqual(["+16025551234"]);
    expect(second).toEqual(["+16025551234"]);

    const { data: after, error: afterErr } = await db
      .from("contacts")
      .select("imported_phone_mismatches")
      .eq("id", contactId as string)
      .single();
    if (afterErr) throw new Error(`read-back: ${afterErr.message}`);
    expect((after as { imported_phone_mismatches: string[] }).imported_phone_mismatches).toEqual([
      "+16025551234"
    ]);
  });
});
