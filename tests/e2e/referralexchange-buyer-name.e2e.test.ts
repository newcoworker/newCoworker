import { describe, expect, it } from "vitest";
import {
  buildExtractionPrompt,
  parseExtractionJson
} from "../../supabase/functions/_shared/ai_flows/engine";
import {
  isSelfNameValue,
  withBrowseSelfNameRetryHint
} from "../../supabase/functions/_shared/ai_flows/extracted_contact";
import { geminiJson } from "./gemini";

/**
 * The ReferralExchange replay (Amy Laidlaw Real Estate, 2026-11-30): the
 * "Clever Lead - Accept" flow's browse_extract step read a ReferralExchange
 * buyer lead page and saved the lead's name as "Amy Laidlaw", the assigned
 * agent, so the claim email said "Jason Lane claimed the buyer lead Amy
 * Laidlaw". The page shows the buyer as name "A Acluche" with alternate
 * name "Sandy P Acluche"; the agent is named on the page as the assigned
 * agent. The browse_extract self-name guard must steer the retry to the
 * buyer, never the agent.
 *
 * This suite replays the page shape through the worker's exact prompt
 * builder, parser, and generation config against the live model, pinning
 * the browse retry hint: the hinted re-extraction names the buyer (the
 * full alternate name when the main name is an initial), not our agent.
 */

/** ReferralExchange buyer lead page shape, Nov 30 10:27 AM MST run ab31e95e. */
const REFERRAL_PAGE =
  "ReferralExchange - New Buyer Lead\n" +
  "Buyer name: A Acluche\n" +
  "Alternate name: Sandy P Acluche\n" +
  "Price: ~$410,000\n" +
  "Location: Scottsdale, AZ\n" +
  "Phone: +1 (954) 555-0100\n" +
  "Email: redacted18@example.com\n" +
  "Assigned agent: Amy Laidlaw\n" +
  "Agent email: redacted01@example.com";

/** The flow's field: what step 1 browse_extract asks for. */
const LEAD_NAME_FIELD = {
  name: "lead_name",
  description: "The buyer's full name"
};

/** Amy's roster (businessSelfNames shape: owner + active team members). */
const SELF_NAMES = ["Amy Laidlaw"];

async function extractLeadName(
  field: { name: string; description?: string },
  text: string = REFERRAL_PAGE
): Promise<string> {
  const raw = await geminiJson(buildExtractionPrompt([field], text));
  return (parseExtractionJson(raw, [field]).lead_name ?? "").trim();
}

describe("ReferralExchange buyer-name extraction replay: Nov 30 2026", () => {
  it(
    "the browse self-name retry hint yields the buyer, not our agent",
    async () => {
      // The worker path when a first pass answered "Amy Laidlaw": re-extract
      // with the hinted field list. The hint must yield the buyer shown on
      // the page, either the full alternate name or the main name, and
      // never our own agent's name.
      const [hinted] = withBrowseSelfNameRetryHint(
        [LEAD_NAME_FIELD],
        ["lead_name"],
        SELF_NAMES
      );
      const name = await extractLeadName(hinted);
      expect(isSelfNameValue(name, SELF_NAMES)).toBe(false);
      expect(["a acluche", "sandy p acluche"]).toContain(name.toLowerCase());
    },
    120_000
  );
});
