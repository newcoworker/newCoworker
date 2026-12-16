import { afterAll, describe, expect, it } from "vitest";
import { seedBusiness, serviceDb } from "./harness";

/**
 * social_engagement_replies is the owner queue for Facebook and Instagram
 * comments and Facebook Page reviews. The unique key is what stops a
 * webhook redelivery from drafting or posting a second reply. The auto
 * switch defaults off, so a new business stays draft-only.
 */
describe("social engagement replies schema", () => {
  const db = serviceDb();
  const businessIds: string[] = [];

  afterAll(async () => {
    if (businessIds.length === 0) return;
    await db.from("social_engagement_replies").delete().in("business_id", businessIds);
    await db.from("businesses").delete().in("id", businessIds);
  });

  it("defaults the auto switch off and refuses a second row for the same Meta id", async () => {
    const businessId = await seedBusiness(db, "Social reply schema");
    businessIds.push(businessId);

    const { data: business, error: readError } = await db
      .from("businesses")
      .select("social_reply_auto_positive")
      .eq("id", businessId)
      .single();
    expect(readError).toBeNull();
    expect((business as { social_reply_auto_positive: boolean }).social_reply_auto_positive).toBe(false);

    const row = {
      business_id: businessId,
      platform: "facebook",
      kind: "comment",
      external_id: "comment-schema-1",
      body: "Thank you!",
      draft_text: "Thank you!",
      classification: "positive_simple",
      classification_reason: "positive_simple"
    };
    const first = await db.from("social_engagement_replies").insert(row).select("id, status").single();
    expect(first.error).toBeNull();
    expect((first.data as { status: string }).status).toBe("pending_review");

    const second = await db.from("social_engagement_replies").insert(row);
    expect(second.error).not.toBeNull();
    expect(second.error?.message).toMatch(/duplicate/i);

    const review = await db.from("social_engagement_replies").insert({
      ...row,
      kind: "review",
      external_id: "review-schema-1",
      rating: 5,
      recommendation: "POSITIVE"
    });
    expect(review.error).toBeNull();

    const badRating = await db.from("social_engagement_replies").insert({
      ...row,
      external_id: "comment-schema-2",
      rating: 9
    });
    expect(badRating.error).not.toBeNull();
  });
});
