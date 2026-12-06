import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  composeIntakeLeadSms,
  coordinatorGreetingCue,
  intakeOpener,
  intakeSystemInstruction
} from "../vps/voice-bridge/src/intake";
import { midCallLeadBrief } from "../vps/voice-bridge/src/public-lead-source";
import { systemInstructionForBusiness } from "../vps/voice-bridge/src/system-instruction";

const TENANT_A = { ReferralExchange: "Realestateagents.com" };
const SEEDED = {
  __lead_source_display_names: JSON.stringify(TENANT_A)
};

describe("tenant A per-business display name on voice surfaces", () => {
  it("owner SMS shows Realestateagents.com for the lead source and the briefing", () => {
    const summary = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+14805559876",
      known: { name: "Sheryl Grantham", leadSource: "RealRealEstateAgents.com" },
      flowContextNote: "They inquired through RealRealEstateAgents com about selling.",
      runVars: { ...SEEDED }
    });
    expect(summary).toContain("Lead source: Realestateagents.com");
    expect(summary).toContain("Call briefing: They inquired through Realestateagents.com about selling.");
    expect(summary).not.toContain("RealRealEstateAgents");
    expect(summary).not.toContain("RealEstateAgents.com");
  });

  it("owner SMS keeps the built-in spelling with no seeded run vars", () => {
    const summary = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+14805559876",
      known: { name: "Sheryl Grantham", leadSource: "RealRealEstateAgents.com" },
      flowContextNote: "They inquired through RealRealEstateAgents com about selling.",
      runVars: {}
    });
    expect(summary).toContain("Lead source: RealEstateAgents.com");
    expect(summary).toContain("Call briefing: They inquired through RealEstateAgents.com about selling.");
    const internal = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+14805559876",
      known: { name: "Sheryl Grantham", leadSource: "ReferralExchange" },
      runVars: {}
    });
    expect(internal).toContain("Lead source: ReferralExchange");
  });

  it("intake opener and instruction say the tenant spelling", () => {
    expect(
      intakeOpener("Amy Laidlaw Real Estate", "They inquired through ReferralExchange.", "inbound", TENANT_A)
    ).toContain("Realestateagents.com");
    expect(
      intakeOpener("Amy Laidlaw Real Estate", "They inquired through ReferralExchange.", "inbound")
    ).toContain("RealEstateAgents.com");
    const instruction = intakeSystemInstruction(
      "Amy Laidlaw Real Estate",
      "They inquired through ReferralExchange.",
      null,
      ["name", "phone"],
      false,
      undefined,
      false,
      "They inquired through RealRealEstateAgents com about selling.",
      undefined,
      false,
      false,
      undefined,
      false,
      undefined,
      TENANT_A
    );
    expect(instruction).toContain("Realestateagents.com");
    expect(instruction).not.toContain("RealRealEstateAgents");
    // The never-say line names the internal name as forbidden: the model is
    // told to say the tenant spelling instead.
    expect(instruction).toContain('When you tell them where they inquired, say "Realestateagents.com"');
    expect(instruction).toContain('Never say "ReferralExchange"');
  });

  it("receptionist instruction rewrites the memory and flow notes to the tenant spelling", () => {
    const instruction = systemInstructionForBusiness(
      "Amy Laidlaw Real Estate",
      false,
      false,
      undefined,
      "Caller inquired through ReferralExchange.",
      null,
      undefined,
      false,
      "They inquired through RealRealEstateAgents com about selling.",
      "Last text mentioned ReferralExchange.",
      undefined,
      undefined,
      false,
      undefined,
      TENANT_A
    );
    expect(instruction).toContain("Caller inquired through Realestateagents.com.");
    expect(instruction).toContain("They inquired through Realestateagents.com about selling.");
    expect(instruction).toContain("Last text mentioned Realestateagents.com.");
    expect(instruction).not.toContain("RealRealEstateAgents");
    // The never-say line names the internal name as forbidden.
    expect(instruction).toContain('Never say "ReferralExchange"');
  });

  it("owner SMS shows exactly Realestateagents.com for a bare vendor source and a garbled web_source", () => {
    const summary = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+14805559876",
      known: { name: "Sheryl Grantham", leadSource: "ReferralExchange" },
      flowContextNote: "New lead (source: ReferralExchange) from RealRealEstateAgents.com about selling.",
      runVars: { ...SEEDED, web_source: "RealRealEstateAgents.com" }
    });
    expect(summary).toContain("Lead source: Realestateagents.com");
    expect(summary).toContain(
      "Call briefing: New lead (source: Realestateagents.com) from Realestateagents.com about selling."
    );
    expect(summary).not.toContain("ReferralExchange");
    expect(summary).not.toContain("RealEstateAgents.com");
    expect(summary).not.toContain("RealRealEstateAgents");
  });

  it("owner SMS is unchanged without an override, bare vendor name included", () => {
    const summary = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+14805559876",
      known: { name: "Sheryl Grantham", leadSource: "ReferralExchange" },
      flowContextNote: "New lead (source: ReferralExchange) from RealRealEstateAgents.com about selling.",
      runVars: { web_source: "RealRealEstateAgents.com" }
    });
    expect(summary).toContain("Lead source: ReferralExchange");
    expect(summary).toContain(
      "Call briefing: New lead (source: ReferralExchange) from RealEstateAgents.com about selling."
    );
    expect(summary).not.toContain("Realestateagents.com");
  });

  it("mid-call briefing shows the tenant spelling with the override, built-in without", () => {
    const delta = "New lead (source: ReferralExchange) about selling.";
    const briefed = midCallLeadBrief(delta, TENANT_A);
    expect(briefed).toContain("(source: Realestateagents.com)");
    expect(briefed).toContain('When you tell them where they inquired, say "Realestateagents.com"');
    // The never-say line names the internal name as forbidden: the model is
    // told to say the tenant spelling instead.
    expect(briefed).toContain('Never say "ReferralExchange"');
    expect(briefed).not.toContain("RealEstateAgents.com");
    const builtIn = midCallLeadBrief(delta);
    expect(builtIn).toContain("(source: RealEstateAgents.com)");
    expect(builtIn).toContain('When you tell them where they inquired, say "RealEstateAgents.com"');
    expect(builtIn).toContain('Never say "ReferralExchange"');
  });

  it("coordinator greeting cue speaks the tenant spelling, never the internal or built-in name", () => {
    const opener = intakeOpener(
      "Amy Laidlaw Real Estate",
      "They inquired through ReferralExchange.",
      "inbound",
      TENANT_A
    );
    const cue = coordinatorGreetingCue(opener, "inbound");
    expect(cue).toContain("Realestateagents.com");
    expect(cue).not.toContain("ReferralExchange");
    expect(cue).not.toContain("RealEstateAgents.com");
    // The cue quotes the opener verbatim: the string read aloud must be the
    // same string intakeOpener builds with the same map.
    expect(cue).toContain(opener);
    expect(opener).toBe(
      intakeOpener(
        "Amy Laidlaw Real Estate",
        "They inquired through ReferralExchange.",
        "inbound",
        TENANT_A
      )
    );
  });

  it("bridge spoken cues pass the tenant display-name map (source pin)", async () => {
    // Static source check, not a runtime one: intakeOpenerText and
    // sendGreetingCue are private closures inside createGeminiTelnyxBridge,
    // so no unit test can reach them. The pin asserts both spoken paths go
    // through the one shared helper and that the helper passes the map.
    const bridgePath = resolve(
      fileURLToPath(new URL(".", import.meta.url)),
      "../vps/voice-bridge/src/gemini-telnyx-bridge.ts"
    );
    const src = await readFile(bridgePath, "utf8");
    const stripped = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|\s)\/\/[^\n]*/g, "$1");
    expect(
      /const intakeOpenerText[\s\S]*?intakeOpener\(\s*opts\.businessName,\s*opts\.intake\?\.\persona,\s*[^)]*opts\.leadSourceDisplayNames\s*\)/.test(
        stripped
      ),
      "intakeOpenerText must pass opts.leadSourceDisplayNames into intakeOpener"
    ).toBe(true);
    const greetingStart = stripped.indexOf("const sendGreetingCue");
    const greetingEnd = stripped.indexOf("const teardown", greetingStart);
    expect(greetingStart).toBeGreaterThan(-1);
    expect(greetingEnd).toBeGreaterThan(greetingStart);
    const greetingBody = stripped.slice(greetingStart, greetingEnd);
    expect(
      greetingBody.includes("intakeOpenerText()"),
      "sendGreetingCue must use the shared intakeOpenerText helper so it cannot drift from the post-accept cue"
    ).toBe(true);
    expect(
      greetingBody.includes("intakeOpener("),
      "sendGreetingCue must not call intakeOpener directly"
    ).toBe(false);
  });
});
