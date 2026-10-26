import { describe, expect, it } from "vitest";
import {
  AMY_ALERT_ADDRESS_LINE,
  AMY_ALERT_LEAD_TYPE_LINE,
  AMY_STANDING_ALERT_FIELDS,
  amyStandingPreferenceNeedsWrite
} from "../scripts/oneshot/amy-standing-alert-preferences";

describe("amy standing alert preferences oneshot", () => {
  it("names buyer or seller on every alert, and the address on RealEstateAgents.com and $1M+ alerts", () => {
    expect(AMY_ALERT_LEAD_TYPE_LINE).toBe("Every lead alert says Buyer or Seller.");
    expect(AMY_ALERT_ADDRESS_LINE).toContain("RealEstateAgents.com");
    expect(AMY_ALERT_ADDRESS_LINE).toContain("$1M+");
    expect(AMY_ALERT_ADDRESS_LINE).toContain("full property address");
    expect(AMY_STANDING_ALERT_FIELDS).toEqual(["lead_type", "address"]);
  });

  it("writes when the row is missing a sentence or a field, and skips when both are already stored", () => {
    expect(amyStandingPreferenceNeedsWrite(null)).toBe(true);
    expect(
      amyStandingPreferenceNeedsWrite({
        instruction: AMY_ALERT_LEAD_TYPE_LINE,
        fields: ["lead_type", "address"]
      })
    ).toBe(true);
    expect(
      amyStandingPreferenceNeedsWrite({
        instruction: `${AMY_ALERT_LEAD_TYPE_LINE}\n${AMY_ALERT_ADDRESS_LINE}`,
        fields: ["lead_type"]
      })
    ).toBe(true);
    expect(
      amyStandingPreferenceNeedsWrite({
        instruction: `${AMY_ALERT_LEAD_TYPE_LINE}\n${AMY_ALERT_ADDRESS_LINE}`,
        fields: ["address", "lead_type", "price"]
      })
    ).toBe(false);
  });
});
