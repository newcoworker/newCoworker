/**
 * Pure campaign engagement tag strings. Client-safe: no database client.
 *
 * A `tag_changed` flow selects one of these to text the contact. The short
 * id is the first 8 hex characters of the campaign id, so the whole tag
 * stays inside the 40-character contact-tag limit.
 */

export function campaignEngagementTag(campaignId: string, kind: "clicked" | "opened"): string {
  return `campaign:${campaignId.replace(/-/g, "").toLowerCase().slice(0, 8)}:${kind}`;
}

export type CampaignEngagementTagOption = {
  tag: string;
  /** Subject plus which event, shown beside the tag in the flow picker. */
  label: string;
};

/** One opened option and one clicked option per campaign, for the tag picker. */
export function campaignEngagementTagOptions(
  campaigns: readonly { id: string; subject: string }[]
): CampaignEngagementTagOption[] {
  const options: CampaignEngagementTagOption[] = [];
  for (const campaign of campaigns) {
    const subject = campaign.subject.trim() || "Campaign";
    options.push({
      tag: campaignEngagementTag(campaign.id, "opened"),
      label: `${subject} opened`
    });
    options.push({
      tag: campaignEngagementTag(campaign.id, "clicked"),
      label: `${subject} clicked`
    });
  }
  return options;
}
