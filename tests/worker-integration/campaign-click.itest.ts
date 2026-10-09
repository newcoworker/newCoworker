/**
 * Campaign click redirect against the local database: the short-link row, the
 * first-click stamp on email_campaign_recipients.clicked_at, and the
 * contact tag. A unit test can only mock those writes.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { resolveCampaignClickRedirect } from "@/lib/campaigns/links";
import { seedBusiness, seedContact, serviceDb } from "./harness";

const LEAD = "+14155550141";
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

async function seedClickedCampaign(): Promise<{
  businessId: string;
  campaignId: string;
  recipientId: string;
  code: string;
}> {
  const businessId = await seedBusiness(db, "Campaign click itest");
  await seedContact(db, businessId, LEAD, { email: "lead@example.com", tags: ["Member"] });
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
    body_md: "Book https://example.com/visit",
    audience_tag: ""
  });
  if (campaignError) throw new Error(`campaign: ${campaignError.message}`);

  const { data: recipient, error: recipientError } = await db
    .from("email_campaign_recipients")
    .insert({
      campaign_id: campaignId,
      business_id: businessId,
      contact_id: contactId,
      email: "lead@example.com",
      status: "sent"
    })
    .select("id")
    .single();
  if (recipientError) throw new Error(`recipient: ${recipientError.message}`);
  const recipientId = (recipient as { id: string }).id;

  const code = `it${randomUUID().replace(/-/g, "").slice(0, 6)}`;
  const { error: linkError } = await db.from("email_campaign_links").insert({
    business_id: businessId,
    campaign_id: campaignId,
    recipient_id: recipientId,
    contact_id: contactId,
    short_code: code,
    original_url: "https://example.com/visit"
  });
  if (linkError) throw new Error(`link: ${linkError.message}`);
  return { businessId, campaignId, recipientId, code };
}

describe("campaign click redirect", () => {
  it("stamps clicked_at and the campaign tag on the first human click, then not again", async () => {
    const seeded = await seedClickedCampaign();
    const tag = `campaign:${seeded.campaignId.replace(/-/g, "").toLowerCase().slice(0, 8)}:clicked`;
    const first = await resolveCampaignClickRedirect(db, {
      code: seeded.code,
      method: "GET",
      userAgent: BROWSER,
      appUrl: "https://app.example"
    });
    expect(first).toEqual({ location: "https://example.com/visit", status: 302 });

    const { data: recipient, error: recipientError } = await db
      .from("email_campaign_recipients")
      .select("clicked_at")
      .eq("id", seeded.recipientId)
      .single();
    if (recipientError) throw new Error(recipientError.message);
    expect((recipient as { clicked_at: string | null }).clicked_at).toEqual(expect.any(String));
    const stampedAt = (recipient as { clicked_at: string }).clicked_at;

    const { data: contact, error: contactError } = await db
      .from("contacts")
      .select("tags")
      .eq("business_id", seeded.businessId)
      .eq("customer_e164", LEAD)
      .single();
    if (contactError) throw new Error(contactError.message);
    expect((contact as { tags: string[] }).tags).toContain(tag);

    const second = await resolveCampaignClickRedirect(db, {
      code: seeded.code,
      method: "GET",
      userAgent: BROWSER,
      appUrl: "https://app.example"
    });
    expect(second.status).toBe(302);
    const { data: again } = await db
      .from("email_campaign_recipients")
      .select("clicked_at")
      .eq("id", seeded.recipientId)
      .single();
    expect((again as { clicked_at: string }).clicked_at).toBe(stampedAt);
    const { data: tagsAgain } = await db
      .from("contacts")
      .select("tags")
      .eq("business_id", seeded.businessId)
      .eq("customer_e164", LEAD)
      .single();
    expect((tagsAgain as { tags: string[] }).tags.filter((t) => t === tag)).toHaveLength(1);
  });

  it("does not count a preview fetch", async () => {
    const seeded = await seedClickedCampaign();
    const result = await resolveCampaignClickRedirect(db, {
      code: seeded.code,
      method: "GET",
      userAgent: "WhatsApp/2.1",
      appUrl: "https://app.example"
    });
    expect(result.status).toBe(302);
    const { data } = await db
      .from("email_campaign_recipients")
      .select("clicked_at")
      .eq("id", seeded.recipientId)
      .single();
    expect((data as { clicked_at: string | null }).clicked_at).toBeNull();
  });
});
