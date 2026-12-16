/**
 * Owner copy for a missing permission and for a long provider outage.
 */
import { describe, expect, it } from "vitest";
import { buildConnectionHealthEmail } from "@/lib/email/templates/connection-health";
import { siteUrl } from "@/lib/marketing/site-url";

const PATH = "/api/integrations/zoom/connect?businessId=11111111-1111-4111-8111-111111111111";

describe("buildConnectionHealthEmail", () => {
  it("asks for one reconnect when a permission is missing and puts the URL in the text", () => {
    const copy = buildConnectionHealthEmail({
      kind: "missing_scope",
      provider: "Zoom",
      accountLabel: "Acme Zoom",
      ctaPath: PATH
    });
    expect(copy.subject).toBe("Zoom is missing a permission");
    expect(copy.body).toContain("Acme Zoom");
    expect(copy.body).toContain("Reconnect once");
    expect(copy.ctaPath).toBe(PATH);
    expect(copy.ctaLabel).toBe("Reconnect Zoom");
    expect(copy.smsBody).toContain(siteUrl(PATH));
    expect(copy.summaryLine).toContain("Acme Zoom");
    expect(copy.body.toLowerCase()).not.toContain("token rejected");
  });

  it("tells the owner a long outage is not a disconnect", () => {
    const copy = buildConnectionHealthEmail({
      kind: "outage",
      provider: "Calendly",
      accountLabel: "  ",
      ctaPath: "/dashboard/integrations/calendly",
      locale: "es"
    });
    expect(copy.subject).toContain("Calendly");
    expect(copy.body).toContain("Calendly");
    expect(copy.ctaLabel.length).toBeGreaterThan(0);
    expect(copy.smsBody).toContain(siteUrl("/dashboard/integrations/calendly"));
    expect(copy.body.toLowerCase()).not.toContain("reconnect once");
  });
});
