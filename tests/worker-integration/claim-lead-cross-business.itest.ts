import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { PLAN_TIERS, type PlanTier } from "@/lib/plans/tier";
import { claimLeadForCaller } from "@/lib/leads/claim";
import { runClaimLead, type ClaimActor } from "@/lib/leads/claim-tool";
import { getTeamMember, listTeamMembers } from "@/lib/db/employees";
import { persistOwnerFallbackDigitAck } from "../../supabase/functions/_shared/ai_flows/owner_fallback_ack";
import { createFlow, seedBusiness, seedContact, serviceDb } from "./harness";

/**
 * Database proof that a claim stays inside one business. Mocked query
 * builders do not count: every read and write here goes through the local
 * Supabase stack. The claim path is not tier-gated, so starter, standard,
 * and enterprise each run the owner, manager, and staff cases.
 */

const FOREIGN_NAME = "Boundary Foreign";
const FOREIGN_PHONE = "+14165550990";
const FOREIGN_LEAD = "+14165550190";
const FALLBACK_AT = Date.parse("2026-10-20T20:51:55Z");

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

function e164(n: number): string {
  return `+1416555${String(n).padStart(4, "0")}`;
}

function actor(email: string, phone: string, name: string): ClaimActor {
  return { role: null, email, phoneE164: phone, name };
}

async function seedMember(
  businessId: string,
  name: string,
  phone: string,
  email?: string
): Promise<string> {
  const { data, error } = await db
    .from("ai_flow_team_members")
    .insert({
      business_id: businessId,
      name,
      phone_e164: phone,
      email: email ?? null,
      active: true
    })
    .select("id")
    .single();
  if (error) throw new Error(`seedMember: ${error.message}`);
  return (data as { id: string }).id;
}

async function seedLogin(
  businessId: string,
  email: string,
  role: "manager" | "staff",
  employeeId: string,
  invitedBy: string
): Promise<void> {
  const { error } = await db.from("business_members").insert({
    business_id: businessId,
    email: email.toLowerCase(),
    role,
    status: "active",
    invited_by: invitedBy.toLowerCase(),
    employee_id: employeeId
  });
  if (error) throw new Error(`seedLogin: ${error.message}`);
}

async function ownerOf(businessId: string, e164Phone: string): Promise<string | null> {
  const { data, error } = await db
    .from("contacts")
    .select("owner_employee_id")
    .eq("business_id", businessId)
    .eq("customer_e164", e164Phone)
    .single();
  if (error) throw new Error(`ownerOf: ${error.message}`);
  return (data as { owner_employee_id: string | null }).owner_employee_id;
}

async function businessOwnerEmail(businessId: string): Promise<string> {
  const { data, error } = await db
    .from("businesses")
    .select("owner_email")
    .eq("id", businessId)
    .single();
  if (error) throw new Error(`businessOwnerEmail: ${error.message}`);
  return (data as { owner_email: string }).owner_email;
}

describe("claimLeadForCaller stays inside the business", () => {
  it("another business's assignee id or contact key returns not_linked or not_found and writes nothing", async () => {
    const businessA = await seedBusiness(db, "IT claim boundary A");
    const businessB = await seedBusiness(db, "IT claim boundary B");
    const memberA = await seedMember(businessA, "Roster", "+14165550981");
    const memberB = await seedMember(businessB, "Roster", "+14165550982");
    await seedContact(db, businessA, "+14165550171", { display_name: "Prerana" });
    await seedContact(db, businessB, "+14165550172", { display_name: "Foreign" });

    const foreignAssignee = await claimLeadForCaller({
      businessId: businessA,
      contactKey: "+14165550171",
      callerEmail: null,
      assigneeEmployeeId: memberB,
      db
    });
    expect(foreignAssignee).toEqual({ outcome: "not_linked" });
    expect(await ownerOf(businessA, "+14165550171")).toBeNull();
    expect(await ownerOf(businessB, "+14165550172")).toBeNull();

    const foreignContact = await claimLeadForCaller({
      businessId: businessA,
      contactKey: "+14165550172",
      callerEmail: null,
      assigneeEmployeeId: memberA,
      db
    });
    expect(foreignContact).toEqual({ outcome: "not_found" });
    expect(await ownerOf(businessA, "+14165550171")).toBeNull();
    expect(await ownerOf(businessB, "+14165550172")).toBeNull();
  });

  it.each(PLAN_TIERS)(
    "%s: owner and manager can assign a teammate, staff can claim only for themselves",
    async (tier: PlanTier) => {
      const base = tier === "starter" ? 3100 : tier === "standard" ? 4100 : 5100;
      const businessA = await seedBusiness(db, `IT claim roles ${tier}`);
      const businessB = await seedBusiness(db, `IT claim roles foreign ${tier}`);
      const ownerPhone = e164(base + 1);
      const managerPhone = e164(base + 2);
      const staffPhone = e164(base + 3);
      const gabbyPhone = e164(base + 4);
      const ownerEmail = await businessOwnerEmail(businessA);
      const { error: tierErr } = await db
        .from("businesses")
        .update({ tier, phone: ownerPhone })
        .eq("id", businessA);
      if (tierErr) throw new Error(`tier: ${tierErr.message}`);

      const ownerId = await seedMember(businessA, "Casey Owner", ownerPhone, ownerEmail);
      const managerEmail = `manager+${businessA.slice(0, 8)}@example.com`;
      const managerId = await seedMember(businessA, "Morgan Manager", managerPhone, managerEmail);
      await seedLogin(businessA, managerEmail, "manager", managerId, ownerEmail);
      const staffEmail = `staff+${businessA.slice(0, 8)}@example.com`;
      const staffId = await seedMember(businessA, "Sam Staff", staffPhone, staffEmail);
      await seedLogin(businessA, staffEmail, "staff", staffId, ownerEmail);
      const gabbyId = await seedMember(businessA, "Gabby Lane", gabbyPhone);
      const foreignId = await seedMember(businessB, FOREIGN_NAME, FOREIGN_PHONE);

      const ownerLead = e164(base + 11);
      const managerLead = e164(base + 12);
      const staffLead = e164(base + 13);
      const staffSelfLead = e164(base + 14);
      const foreignOwnedLead = e164(base + 15);
      await seedContact(db, businessA, ownerLead, { display_name: `Owner Lead ${tier}` });
      await seedContact(db, businessA, managerLead, { display_name: `Manager Lead ${tier}` });
      await seedContact(db, businessA, staffLead, { display_name: `Staff Lead ${tier}` });
      await seedContact(db, businessA, staffSelfLead, { display_name: `Staff Self ${tier}` });
      await seedContact(db, businessA, foreignOwnedLead, {
        display_name: `Foreign Owned ${tier}`,
        owner_employee_id: foreignId
      });
      await seedContact(db, businessB, FOREIGN_LEAD, { display_name: FOREIGN_NAME });

      const homeRoster = await listTeamMembers(businessA, db);
      const awayRoster = await listTeamMembers(businessB, db);
      expect(homeRoster.map((row) => row.id)).not.toContain(foreignId);
      expect(homeRoster.map((row) => row.name)).not.toContain(FOREIGN_NAME);
      expect(awayRoster.map((row) => row.id)).not.toContain(gabbyId);
      expect(await getTeamMember(businessA, foreignId, db)).toBeNull();
      expect((await getTeamMember(businessA, gabbyId, db))?.name).toBe("Gabby Lane");

      const namedAway = await runClaimLead(
        {
          businessId: businessA,
          lead: FOREIGN_NAME,
          teammateName: "Gabby Lane",
          actor: actor(ownerEmail, ownerPhone, "Casey Owner")
        },
        { db }
      );
      expect(namedAway.ok).toBe(false);
      expect(namedAway.message).toContain(`couldn't find a contact named ${FOREIGN_NAME}`);
      expect(await ownerOf(businessB, FOREIGN_LEAD)).toBeNull();

      const ownerClaim = await runClaimLead(
        {
          businessId: businessA,
          lead: `Owner Lead ${tier}`,
          teammateName: "Gabby Lane",
          actor: actor(ownerEmail, ownerPhone, "Casey Owner")
        },
        { db }
      );
      expect(ownerClaim.ok).toBe(true);
      expect(ownerClaim.message).toContain("Gabby Lane");
      expect(await ownerOf(businessA, ownerLead)).toBe(gabbyId);

      const managerClaim = await runClaimLead(
        {
          businessId: businessA,
          lead: `Manager Lead ${tier}`,
          teammateName: "Gabby Lane",
          actor: actor(managerEmail, managerPhone, "Morgan Manager")
        },
        { db }
      );
      expect(managerClaim.ok).toBe(true);
      expect(await ownerOf(businessA, managerLead)).toBe(gabbyId);

      const staffOther = await runClaimLead(
        {
          businessId: businessA,
          lead: `Staff Lead ${tier}`,
          teammateName: "Gabby Lane",
          actor: actor(staffEmail, staffPhone, "Sam Staff")
        },
        { db }
      );
      expect(staffOther.ok).toBe(false);
      expect(staffOther.message).toContain("only claim a lead for yourself");
      expect(await ownerOf(businessA, staffLead)).toBeNull();

      const staffSelf = await runClaimLead(
        {
          businessId: businessA,
          lead: `Staff Self ${tier}`,
          teammateName: null,
          actor: actor(staffEmail, staffPhone, "Sam Staff")
        },
        { db }
      );
      expect(staffSelf.ok).toBe(true);
      expect(await ownerOf(businessA, staffSelfLead)).toBe(staffId);

      const foreignOwnerName = await runClaimLead(
        {
          businessId: businessA,
          lead: `Foreign Owned ${tier}`,
          teammateName: "Gabby Lane",
          actor: actor(ownerEmail, ownerPhone, "Casey Owner")
        },
        { db }
      );
      expect(foreignOwnerName.ok).toBe(false);
      expect(foreignOwnerName.message).toContain("another teammate");
      expect(foreignOwnerName.message).not.toContain(FOREIGN_NAME);
      expect(await ownerOf(businessA, foreignOwnedLead)).toBe(foreignId);
      expect(await ownerOf(businessB, FOREIGN_LEAD)).toBeNull();
      expect(ownerId).not.toBe(gabbyId);
    }
  );

  it("asks back for David when David Herring is also on the roster and in the contacts", async () => {
    const businessA = await seedBusiness(db, "IT claim david");
    const businessB = await seedBusiness(db, "IT claim david foreign");
    const ownerPhone = e164(6101);
    const ownerEmail = await businessOwnerEmail(businessA);
    const { error: phoneErr } = await db
      .from("businesses")
      .update({ phone: ownerPhone })
      .eq("id", businessA);
    if (phoneErr) throw new Error(`phone: ${phoneErr.message}`);
    await seedMember(businessA, "Casey Owner", ownerPhone, ownerEmail);
    await seedMember(businessA, "David", e164(6102));
    await seedMember(businessA, "David Herring", e164(6103));
    await seedMember(businessB, "David Herring", e164(6104));
    const prerana = e164(6110);
    const david = e164(6111);
    const herring = e164(6112);
    await seedContact(db, businessA, prerana, { display_name: "Prerana Mirchandani" });
    await seedContact(db, businessA, david, { display_name: "David" });
    await seedContact(db, businessA, herring, { display_name: "David Herring" });
    await seedContact(db, businessB, e164(6113), { display_name: "David Herring" });

    const whichTeammate = await runClaimLead(
      {
        businessId: businessA,
        lead: "Prerana Mirchandani",
        teammateName: "David",
        actor: actor(ownerEmail, ownerPhone, "Casey Owner")
      },
      { db }
    );
    expect(whichTeammate.ok).toBe(false);
    expect(whichTeammate.message).toBe("Which teammate? David or David Herring.");
    expect(await ownerOf(businessA, prerana)).toBeNull();

    const whichContact = await runClaimLead(
      {
        businessId: businessA,
        lead: "David",
        teammateName: null,
        actor: actor(ownerEmail, ownerPhone, "Casey Owner")
      },
      { db }
    );
    expect(whichContact.ok).toBe(false);
    expect(whichContact.message).toBe("Which contact? David or David Herring.");
    expect(await ownerOf(businessA, david)).toBeNull();
    expect(await ownerOf(businessA, herring)).toBeNull();
  });

  it("persistOwnerFallbackDigitAck does not stamp a run from another business", async () => {
    const businessA = await seedBusiness(db, "IT claim fallback home");
    const businessB = await seedBusiness(db, "IT claim fallback away");
    const ownerPhone = e164(7101);
    const flowId = await createFlow(db, businessB, {
      version: 1,
      trigger: { channel: "sms", conditions: [] },
      steps: [{ id: "noop", type: "send_sms", bodyTemplate: "noop" }]
    });
    const { data, error } = await db
      .from("ai_flow_runs")
      .insert({
        flow_id: flowId,
        business_id: businessB,
        status: "done",
        context: {
          routing: { owner_fallback_at_ms: FALLBACK_AT, tried: [ownerPhone] },
          vars: { lead_phone: FOREIGN_LEAD }
        }
      })
      .select("id, context, revision")
      .single();
    if (error) throw new Error(`seed run: ${error.message}`);
    const run = data as { id: string; context: { routing?: { claimed_by?: string } }; revision: number };

    const stamped = await persistOwnerFallbackDigitAck(db, {
      businessId: businessA,
      runId: run.id,
      senderE164: ownerPhone,
      ownerE164s: [ownerPhone],
      nowMs: FALLBACK_AT
    });
    expect(stamped).toBe(false);

    const { data: after, error: readErr } = await db
      .from("ai_flow_runs")
      .select("context")
      .eq("id", run.id)
      .single();
    if (readErr) throw new Error(`read run: ${readErr.message}`);
    const routing = (after as { context: { routing?: { claimed_by?: string; owner_fallback_at_ms?: number } } })
      .context.routing;
    expect(routing?.claimed_by).toBeUndefined();
    expect(routing?.owner_fallback_at_ms).toBe(FALLBACK_AT);
  });
});
