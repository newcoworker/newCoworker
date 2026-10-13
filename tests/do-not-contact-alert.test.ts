import { describe, expect, it } from "vitest";
import { buildDoNotContactAlert } from "@/lib/email/templates/do-not-contact-alert";

describe("buildDoNotContactAlert", () => {
  it("names the person, quotes them, and lists the flows that stopped", () => {
    const copy = buildDoNotContactAlert({
      contactName: "Jaki John",
      phone: "+13025659889",
      quote: "Please stop calling me",
      stoppedFlowNames: ["", "Follow up"]
    });
    expect(copy.subject).toBe("Jaki John asked not to be contacted");
    expect(copy.body).toContain("(302) 565-9889");
    expect(copy.body).toContain("Please stop calling me");
    expect(copy.body).toContain("Follow-ups stopped: Follow up.");
    expect(copy.body).toContain("does not restart");
    expect(copy.body).toContain("still answers");
    expect(copy.smsBody).toContain("Stopped: Follow up.");
    expect(copy.ctaPath).toBe("/dashboard/customers/%2B13025659889");
    expect(copy.summaryLine).toContain("Jaki John");
  });

  it("says nothing was waiting, and keeps a non-US number as dialed", () => {
    const copy = buildDoNotContactAlert({
      contactName: "  ",
      phone: "+442071234567",
      quote: "remove me",
      stoppedFlowNames: []
    });
    expect(copy.body).toContain("+442071234567");
    expect(copy.body).toContain("No follow-ups were waiting.");
    expect(copy.smsBody).not.toContain("Stopped:");
    expect(copy.subject).toContain("+442071234567");
  });

  it("uses the Spanish catalog when the owner reads Spanish", () => {
    const copy = buildDoNotContactAlert({
      contactName: "Jaki",
      phone: "+13025659889",
      quote: "basta",
      stoppedFlowNames: ["Cadencia"],
      locale: "es"
    });
    expect(copy.subject).toContain("pidió que no lo contacten");
    expect(copy.ctaLabel).toBe("Abrir contacto");
    expect(copy.body).toContain("Cadencia");
  });
});
