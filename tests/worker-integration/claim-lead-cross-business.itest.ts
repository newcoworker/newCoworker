import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { claimLeadForCaller } from "@/lib/leads/claim";
import { seedBusiness, seedContact, serviceDb } from "./harness";

/**
 * claimLeadForCaller must not write a contact when the assignee or the
 * contact belongs to another business. A mocked query builder cannot prove
 * that, because it will "succeed" against a table filter that is not there.
 */

const LEAD_A = "+14165550171";
const LEAD_B = "+14165550172";
const PHONE_A = "+14165550981";
const PHONE_B = "+14165550982";

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

async function seedMember(businessId: string, phone: string): Promise<string> {
  const { data, error } = await db
    .from("ai_flow_team_members")
    .insert({ business_id: businessId, name: "Roster", phone_e164: phone, active: true })
    .select("id")
    .single();
  if (error) throw new Error(`seedMember: ${error.message}`);
  return (data as { id: string }).id;
}

async function ownerOf(businessId: string, e164: string): Promise<string | null> {
  const { data, error } = await db
    .from("contacts")
    .select("owner_employee_id")
    .eq("business_id", businessId)
    .eq("customer_e164", e164)
    .single();
  if (error) throw new Error(`ownerOf: ${error.message}`);
  return (data as { owner_employee_id: string | null }).owner_employee_id;
}

describe("claimLeadForCaller stays inside the business", () => {
  it("another business's assignee id or contact key returns not_linked or not_found and writes nothing", async () => {
    const businessA = await seedBusiness(db, "IT claim boundary A");
    const businessB = await seedBusiness(db, "IT claim boundary B");
    const memberA = await seedMember(businessA, PHONE_A);
    const memberB = await seedMember(businessB, PHONE_B);
    await seedContact(db, businessA, LEAD_A, { display_name: "Prerana" });
    await seedContact(db, businessB, LEAD_B, { display_name: "Foreign" });

    const foreignAssignee = await claimLeadForCaller({
      businessId: businessA,
      contactKey: LEAD_A,
      callerEmail: null,
      assigneeEmployeeId: memberB,
      db
    });
    expect(foreignAssignee).toEqual({ outcome: "not_linked" });
    expect(await ownerOf(businessA, LEAD_A)).toBeNull();
    expect(await ownerOf(businessB, LEAD_B)).toBeNull();

    const foreignContact = await claimLeadForCaller({
      businessId: businessA,
      contactKey: LEAD_B,
      callerEmail: null,
      assigneeEmployeeId: memberA,
      db
    });
    expect(foreignContact).toEqual({ outcome: "not_found" });
    expect(await ownerOf(businessA, LEAD_A)).toBeNull();
    expect(await ownerOf(businessB, LEAD_B)).toBeNull();
  });
});
