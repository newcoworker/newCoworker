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

  it("opens with the New Coworker header, never a literal redaction", () => {
    // Nov 18 2026: the opt-out alert about Fred Wentink reached the team
    // starting "[REDACTED] Alert:". The brand placeholder from the
    // marketing copy leaked into the alert header; the header names the
    // product like every sibling alert.
    const withFlows = buildDoNotContactAlert({
      contactName: "Fred Wentink",
      phone: "+15637262216",
      quote: "STOP",
      stoppedFlowNames: ["Needs Follow Up (AI cadence)"]
    });
    expect(withFlows.smsBody).toMatch(/^New Coworker Alert: Fred Wentink/);
    expect(withFlows.smsBody).not.toContain("[REDACTED]");
    const plain = buildDoNotContactAlert({
      contactName: "Fred Wentink",
      phone: "+15637262216",
      quote: "STOP",
      stoppedFlowNames: []
    });
    expect(plain.smsBody).toMatch(/^New Coworker Alert: Fred Wentink/);
    expect(plain.smsBody).not.toContain("[REDACTED]");
    const spanish = buildDoNotContactAlert({
      contactName: "Fred Wentink",
      phone: "+15637262216",
      quote: "STOP",
      stoppedFlowNames: ["Cadencia"],
      locale: "es"
    });
    expect(spanish.smsBody).toMatch(/^Alerta de New Coworker: Fred Wentink/);
    expect(spanish.smsBody).not.toContain("[REDACTED]");
  });
});
