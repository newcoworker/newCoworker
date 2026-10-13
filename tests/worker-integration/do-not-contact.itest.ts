import { describe, expect, it } from "vitest";
import {
  applyDoNotContact,
  clearDoNotContact
} from "../../supabase/functions/_shared/do_not_contact";
import { createFlow, enqueueRun, getRun, seedBusiness, seedContact, serviceDb } from "./harness";

/**
 * The do-not-contact columns, the run cancel, and the undo against the real
 * schema. A mocked builder would pass this against columns that were never
 * created (docs/AUDIT-2026-08.md, Lesson 1).
 */
describe("contact do-not-contact", () => {
  const db = serviceDb();

  it("flags the contact, cancels the follow-up, and undo does not resume it", async () => {
    const businessId = await seedBusiness(db, "Do not contact itest");
    const phone = "+13025550199";
    await seedContact(db, businessId, phone);
    const flowId = await createFlow(db, businessId, { steps: [] });
    const runId = await enqueueRun(db, flowId, businessId, { from: phone });
    const { error: smsErr } = await db.from("scheduled_sms").insert({
      business_id: businessId,
      to_e164: phone,
      body: "Following up",
      send_at: new Date(Date.now() + 86_400_000).toISOString(),
      status: "pending"
    });
    if (smsErr) throw new Error(smsErr.message);
    const { data: contact, error: contactErr } = await db
      .from("contacts")
      .select("id")
      .eq("business_id", businessId)
      .eq("customer_e164", phone)
      .single();
    if (contactErr) throw new Error(contactErr.message);
    const { error: prospectErr } = await db.from("outreach_prospects").insert({
      business_id: businessId,
      domain: `dnc-${businessId}.example`,
      business_name: "Prospect",
      phone,
      contact_id: (contact as { id: string }).id,
      status: "queued"
    });
    if (prospectErr) throw new Error(prospectErr.message);

    const applied = await applyDoNotContact(db, {
      businessId,
      phoneE164: phone,
      source: "voice_call",
      sourceId: "call-itest",
      quote: "Please stop calling me",
      reason: "asked not to be contacted"
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.canceledRuns).toBe(1);
    expect(applied.canceledScheduled).toBe(1);
    expect(applied.unsubscribedProspects).toBeGreaterThan(0);

    const { data: flagged } = await db
      .from("contacts")
      .select("do_not_contact, do_not_contact_quote, do_not_contact_source")
      .eq("id", (contact as { id: string }).id)
      .single();
    expect(flagged).toMatchObject({
      do_not_contact: true,
      do_not_contact_quote: "Please stop calling me",
      do_not_contact_source: "voice_call"
    });
    expect((await getRun(db, runId)).status).toBe("canceled");

    const cleared = await clearDoNotContact(db, businessId, phone);
    expect(cleared).toEqual({ ok: true, cleared: true });
    const { data: after } = await db
      .from("contacts")
      .select("do_not_contact")
      .eq("id", (contact as { id: string }).id)
      .single();
    expect(after).toMatchObject({ do_not_contact: false });
    expect((await getRun(db, runId)).status).toBe("canceled");
  });
});
