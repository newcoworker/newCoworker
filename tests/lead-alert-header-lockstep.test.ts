import { describe, expect, it } from "vitest";
import { applyStandardLeadHeader as shared } from "../supabase/functions/_shared/ai_flows/lead_alert_header";
import { applyStandardLeadHeader as bridge } from "../vps/voice-bridge/src/lead-alert-header";

const FIXTURES: { body: string; vars: Record<string, unknown>; extra?: string[] }[] = [
  { body: "", vars: {} },
  { body: "New lead", vars: { lead_type: "selling", lead_address: "72 Farnsworth Drive, Mesa AZ 85209" } },
  { body: "****************\nHello", vars: { buyer_or_seller: "both" } },
  {
    body: "Lead type: Seller\nAddress: 1 Main St",
    vars: { lead_address: "Mesa, AZ 85209" }
  },
  {
    body: "Address: Mesa, AZ 85209\n\nHello",
    vars: { property_address: "3075 East Agritopia Loop North, Gilbert AZ 85296" }
  },
  { body: "Address: none", vars: {} },
  {
    body: "Address: Florence, AZ 85132\n\nHello",
    vars: { lead_address: "12357 N Hohokam Rd, Florence, AZ 85132" }
  },
  { body: "Callback: +14805550100", vars: { lead_price: "$1M", lead_email: "a@b.co" }, extra: ["price", "email", "phone"] },
  { body: "Lead type: Buyer\nLead type: Seller", vars: {} }
];

describe("voice-bridge lead alert header lockstep", () => {
  it("matches the shared header on every fixture", () => {
    for (const fixture of FIXTURES) {
      const opts = fixture.extra ? { extraFields: fixture.extra } : undefined;
      expect(bridge(fixture.body, fixture.vars, opts)).toBe(shared(fixture.body, fixture.vars, opts));
    }
  });
});
