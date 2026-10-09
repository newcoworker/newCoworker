import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { MAX_CONTACT_TAG_LENGTH } from "@/lib/customer-memory/types";
import { campaignEngagementTag, campaignEngagementTagOptions } from "@/lib/campaigns/tags";

const CAMPAIGN = "22222222-2222-4222-8222-222222222222";

describe("campaign engagement tags", () => {
  it("builds a tag a tag_changed flow can store", () => {
    const opened = campaignEngagementTag(CAMPAIGN, "opened");
    const clicked = campaignEngagementTag(CAMPAIGN, "clicked");
    expect(opened).toBe("campaign:22222222:opened");
    expect(clicked).toBe("campaign:22222222:clicked");
    expect(opened.length).toBeLessThanOrEqual(MAX_CONTACT_TAG_LENGTH);
    expect(clicked.length).toBeLessThanOrEqual(MAX_CONTACT_TAG_LENGTH);

    const def = parseAiFlowDefinition({
      version: 1,
      trigger: { channel: "tag_changed", tag: clicked, change: "added", conditions: [] },
      steps: [{ id: "s1", type: "notify_owner", message: "They clicked." }]
    });
    expect(def.trigger).toMatchObject({ channel: "tag_changed", tag: clicked, change: "added" });
  });

  it("offers one opened and one clicked option per campaign", () => {
    const options = campaignEngagementTagOptions([
      { id: CAMPAIGN, subject: "  Spring special  " },
      { id: "33333333-3333-4333-8333-333333333333", subject: "" }
    ]);
    expect(options).toEqual([
      { tag: "campaign:22222222:opened", label: "Spring special opened" },
      { tag: "campaign:22222222:clicked", label: "Spring special clicked" },
      { tag: "campaign:33333333:opened", label: "Campaign opened" },
      { tag: "campaign:33333333:clicked", label: "Campaign clicked" }
    ]);
  });
});
