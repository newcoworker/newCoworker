import { describe, expect, it } from "vitest";
import {
  ensureLeadTypeAndAddressLines,
  patchLeadAlertTemplates
} from "../scripts/oneshot/amy-lead-alert-type-address";

describe("amy lead alert type and address oneshot", () => {
  it("inserts the two lines after the first line and does not duplicate them", () => {
    expect(ensureLeadTypeAndAddressLines("High dollar lead for {{vars.lead_name}}")).toBe(
      "High dollar lead for {{vars.lead_name}}\nLead type: {{vars.lead_type}}\nAddress: {{vars.lead_address}}"
    );
    const once = ensureLeadTypeAndAddressLines("Hello\nLead type: {{vars.lead_type}}\nAddress: {{vars.lead_address}}");
    expect(ensureLeadTypeAndAddressLines(once)).toBe(once);
  });

  it("patches only the $1M+ template and no-agent-claimed copy on the two named flows", () => {
    const definition = {
      steps: [
        {
          id: "route",
          type: "route_to_team",
          offerTemplate: "Offer {{vars.lead_name}}",
          ownerDirectTemplate: "$1M+ lead {{vars.lead_name}}",
          ownerFallbackTemplate: "No agent claimed this lead."
        },
        { id: "note", type: "notify_owner", message: "No agent claimed {{vars.lead_name}}" }
      ]
    };
    const patched = patchLeadAlertTemplates(definition, "ReferralExchange Lead");
    expect(patched.changedKeys).toEqual([
      "steps[0].ownerDirectTemplate",
      "steps[0].ownerFallbackTemplate",
      "steps[1].message"
    ]);
    const steps = (patched.definition as { steps: { ownerDirectTemplate?: string; offerTemplate?: string; message?: string }[] }).steps;
    expect(steps[0].ownerDirectTemplate).toContain("Lead type: {{vars.lead_type}}");
    expect(steps[0].ownerDirectTemplate).toContain("Address: {{vars.lead_address}}");
    expect(steps[0].offerTemplate).toBe("Offer {{vars.lead_name}}");
    expect(steps[1].message).toContain("Address: {{vars.lead_address}}");

    const again = patchLeadAlertTemplates(patched.definition, "New Lead Intake");
    expect(again.changedKeys).toEqual([]);

    const other = patchLeadAlertTemplates(definition, "HomeLight Referral");
    expect(other.changedKeys).toEqual([]);
    expect(other.definition).toEqual(definition);
  });
});
