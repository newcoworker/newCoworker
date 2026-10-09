/**
 * Campaign open pixel against the local database: the short code on the
 * recipient, the first-load stamp on opened_at, and the contact tag.
 * A unit test can only mock those writes.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { recordCampaignOpenBeacon } from "@/lib/campaigns/opens";
import { seedBusiness, seedContact, serviceDb } from "./harness";

const LEAD = "+14155550142";
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

async function seedOpenedCampaign(): Promise<{
  businessId: string;
  campaignId: string;
  recipientId: string;
  code: string;
}> {
  const businessId = await seedBusiness(db, "Campaign open itest");
  await seedContact(db, businessId, LEAD, { email: "open@example.com", tags: ["Member"] });
  const { data: contact, error: contactError } = await db
    .from("contacts")
    .select("id")
    .eq("business_id", businessId)
    .eq("customer_e164", LEAD)
    .single();
  if (contactError) throw new Error(`contact: ${contactError.message}`);
  const contactId = (contact as { id: string }).id;

  const campaignId = randomUUID();
  const { error: campaignError } = await db.from("email_campaigns").insert({
    id: campaignId,
    business_id: businessId,
    subject: "Spring",
    body_md: "Hello",
    audience_tag: ""
  });
  if (campaignError) throw new Error(`campaign: ${campaignError.message}`);

  const code = `op${randomUUID().replace(/-/g, "").slice(0, 6)}`;
  const { data: recipient, error: recipientError } = await db
    .from("email_campaign_recipients")
    .insert({
      campaign_id: campaignId,
      business_id: businessId,
      contact_id: contactId,
      email: "open@example.com",
      status: "sent",
      open_code: code
    })
    .select("id")
    .single();
  if (recipientError) throw new Error(`recipient: ${recipientError.message}`);
  return { businessId, campaignId, recipientId: (recipient as { id: string }).id, code };
}

describe("campaign open pixel", () => {
  it("stamps opened_at and the campaign tag on the first human load, then not again", async () => {
    const seeded = await seedOpenedCampaign();
    const tag = `campaign:${seeded.campaignId.replace(/-/g, "").toLowerCase().slice(0, 8)}:opened`;
    await recordCampaignOpenBeacon(db, {
      code: seeded.code,
      method: "GET",
      userAgent: BROWSER
    });

    const { data: recipient, error: recipientError } = await db
      .from("email_campaign_recipients")
      .select("opened_at")
      .eq("id", seeded.recipientId)
      .single();
    if (recipientError) throw new Error(recipientError.message);
    expect((recipient as { opened_at: string | null }).opened_at).toEqual(expect.any(String));
    const stampedAt = (recipient as { opened_at: string }).opened_at;

    const { data: contact, error: contactError } = await db
      .from("contacts")
      .select("tags")
      .eq("business_id", seeded.businessId)
      .eq("customer_e164", LEAD)
      .single();
    if (contactError) throw new Error(contactError.message);
    expect((contact as { tags: string[] }).tags).toContain(tag);

    await recordCampaignOpenBeacon(db, {
      code: seeded.code,
      method: "GET",
      userAgent: BROWSER
    });
    const { data: again } = await db
      .from("email_campaign_recipients")
      .select("opened_at")
      .eq("id", seeded.recipientId)
      .single();
    expect((again as { opened_at: string }).opened_at).toBe(stampedAt);
    const { data: tagsAgain } = await db
      .from("contacts")
      .select("tags")
      .eq("business_id", seeded.businessId)
      .eq("customer_e164", LEAD)
      .single();
    expect((tagsAgain as { tags: string[] }).tags.filter((t) => t === tag)).toHaveLength(1);
  });

  it("does not count a preview fetch", async () => {
    const seeded = await seedOpenedCampaign();
    await recordCampaignOpenBeacon(db, {
      code: seeded.code,
      method: "GET",
      userAgent: "WhatsApp/2.1"
    });
    const { data } = await db
      .from("email_campaign_recipients")
      .select("opened_at")
      .eq("id", seeded.recipientId)
      .single();
    expect((data as { opened_at: string | null }).opened_at).toBeNull();
  });
});
