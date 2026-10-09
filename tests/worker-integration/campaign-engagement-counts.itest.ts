/**
 * campaign_engagement_counts against the local database: opened and clicked
 * recipient totals per campaign. A mocked builder cannot prove the function
 * or the filter on opened_at / clicked_at.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { listCampaignEngagementCounts } from "@/lib/campaigns/db";
import { seedBusiness, seedContact, serviceDb } from "./harness";

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

describe("campaign engagement counts", () => {
  it("counts recipients with opened_at and clicked_at, and ignores the rest", async () => {
    const businessId = await seedBusiness(db, "Campaign counts itest");
    await seedContact(db, businessId, "+14155550161", { email: "a@example.com" });
    await seedContact(db, businessId, "+14155550162", { email: "b@example.com" });
    await seedContact(db, businessId, "+14155550163", { email: "c@example.com" });
    const { data: contacts, error: contactError } = await db
      .from("contacts")
      .select("id, email")
      .eq("business_id", businessId);
    if (contactError) throw new Error(contactError.message);
    const byEmail = new Map(
      (contacts as Array<{ id: string; email: string }>).map((c) => [c.email, c.id])
    );

    const campaignId = randomUUID();
    const { error: campaignError } = await db.from("email_campaigns").insert({
      id: campaignId,
      business_id: businessId,
      subject: "Counts",
      body_md: "Hello",
      audience_tag: ""
    });
    if (campaignError) throw new Error(campaignError.message);

    const now = new Date().toISOString();
    const { error: recipientError } = await db.from("email_campaign_recipients").insert([
      {
        campaign_id: campaignId,
        business_id: businessId,
        contact_id: byEmail.get("a@example.com"),
        email: "a@example.com",
        status: "sent",
        opened_at: now,
        clicked_at: now
      },
      {
        campaign_id: campaignId,
        business_id: businessId,
        contact_id: byEmail.get("b@example.com"),
        email: "b@example.com",
        status: "sent",
        opened_at: now
      },
      {
        campaign_id: campaignId,
        business_id: businessId,
        contact_id: byEmail.get("c@example.com"),
        email: "c@example.com",
        status: "sent"
      }
    ]);
    if (recipientError) throw new Error(recipientError.message);

    const counts = await listCampaignEngagementCounts(businessId, db);
    expect(counts.get(campaignId)).toEqual({ opened: 2, clicked: 1 });
  });
});
