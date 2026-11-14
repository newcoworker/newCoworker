import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { clientFirstNameFromTitle } from "../src/lib/ai-flows/calendar-client-name";
import { buildCustomerPreamble } from "../src/lib/customer-memory/preamble";
import { visitorContextLine } from "../src/lib/webchat/prompt";
import { renderTemplate, resolvePlaceholder } from "../supabase/functions/_shared/ai_flows/engine";
import { warmCallFirstName } from "../supabase/functions/_shared/ai_flows/warm_call";
import { buildCustomerPreambleForEdge } from "../supabase/functions/_shared/customer_memory_preamble";
import { cadenceGreetingName } from "../supabase/functions/_shared/follow_up_cadence";
import {
  GREETING_NAME_PROMPT_LINE,
  greetingFirstName,
  isNonPersonContactName,
  nonPersonGreetingLine
} from "../supabase/functions/_shared/greeting_name";
import { leadFirstName } from "../scripts/oneshot/enroll-hq-leads-cadence";
import {
  GREETING_NAME_PROMPT_LINE as BRIDGE_PROMPT_LINE,
  callerSavedNameLine,
  greetingFirstName as bridgeGreetingFirstName,
  isNonPersonContactName as bridgeIsNonPerson,
  nonPersonGreetingLine as bridgeNonPersonLine
} from "../vps/voice-bridge/src/greeting-name";

/**
 * The platform rule: never greet a contact with a piece of a business-style
 * or non-person name. Real names, including hyphenated, accented, and
 * Spanish names, still produce a first name.
 */
const BUSINESS = [
  "A & A",
  "Top Choice Roofing",
  "Top Solutions LLC",
  "Acme, Inc.",
  "KYP ADS",
  "IBM",
  "AAA",
  "CRM",
  "CRM ABC",
  "UPS",
  "ADT",
  "AIG",
  "USA",
  "GEO",
  "UPS LEE"
];
const PEOPLE: Array<[string, string]> = [
  ["José García", "José"],
  ["María de la Cruz", "María"],
  ["Mary-Jane Watson", "Mary-Jane"],
  ["mary-jane watson", "Mary-Jane"],
  ["O'Brien-Jones", "O'Brien-Jones"],
  ["o'brien", "O'Brien"],
  ["Renée Dubois", "Renée"],
  ["RENÉE DUBOIS", "Renée"],
  ["Ángel Muñoz", "Ángel"],
  ["Jean-Luc Picard", "Jean-Luc"],
  ["shabir gulamhussein lukmanji", "Shabir"],
  ["SHABIR LUKMANJI", "Shabir"],
  ["McKenna Reyes", "McKenna"],
  ["JD Salinger", "JD"],
  ["AJ Smith", "AJ"],
  ["JR Lopez", "JR"],
  ["TJ Lopez", "TJ"],
  ["AJ SMITH", "AJ"],
  ["JR LOPEZ", "JR"],
  ["TJ LEE", "TJ"],
  ["AJ KIM", "AJ"],
  ["JR NG", "JR"],
  ["TJ", "TJ"],
  ["BOB", "BOB"],
  ["TOM", "TOM"],
  ["SAM", "SAM"],
  ["AMY LEE", "AMY"],
  ["BOB KIM", "BOB"],
  ["JOE KIM", "JOE"],
  ["JOE NG", "JOE"],
  ["Иван Петров", "Иван"],
  ["李小龍", "李小龍"],
  ["김민수", "김민수"],
  ["علي", "علي"],
  ["राजेश", "राजेश"],
  ["Ana Cruz", "Ana"],
  ["John Smith 2", "John"],
  ["Robert 2nd", "Robert"],
  ["José García 3", "José"],
  ["Mary-Jane 2", "Mary-Jane"]
];

describe("greetingFirstName", () => {
  it("returns nothing for a business-style or non-person label", () => {
    for (const name of [
      ...BUSINESS,
      "A",
      "A.",
      "A Smith",
      "Best Buy",
      "Pro Cleaners",
      "The Smith Group",
      "Support Desk",
      "de la Cruz",
      "None Smith",
      "n/a",
      "N.A.",
      "there",
      "none",
      "unknown",
      "24 Hour Towing",
      "3M",
      "A1 Roofing",
      "Studio 54 Productions",
      "Route 66 Diner",
      "TJ PRO",
      "AMY PRO",
      "JR VAN",
      "TJ A",
      "???",
      "",
      "   ",
      null,
      undefined
    ]) {
      expect(greetingFirstName(name), String(name)).toBe("");
      expect(isNonPersonContactName(name) || !String(name ?? "").trim(), String(name)).toBe(true);
    }
  });

  it("keeps a real first name, including hyphenated, accented, and Spanish names", () => {
    for (const [name, first] of PEOPLE) {
      expect(greetingFirstName(name), name).toBe(first);
      expect(isNonPersonContactName(name), name).toBe(false);
    }
    expect(isNonPersonContactName("")).toBe(false);
    expect(isNonPersonContactName(null)).toBe(false);
  });

  it("states the platform rule without naming a fake first name", () => {
    expect(GREETING_NAME_PROMPT_LINE).toContain("Top");
    expect(GREETING_NAME_PROMPT_LINE).toContain("Hi there");
    expect(nonPersonGreetingLine("  A & A  ")).toContain('The saved name "A & A"');
    expect(nonPersonGreetingLine("Top Choice Roofing")).not.toContain("Hey Top");
  });
});

describe("every greeting channel uses the helper", () => {
  it("AiFlow {first} templates drop the business label and keep a real name", () => {
    const scope = {
      vars: {
        lead_name: "A & A",
        other: "Top Choice Roofing",
        person: "María de la Cruz"
      }
    };
    expect(resolvePlaceholder(scope, "vars.lead_name.first")).toBe("");
    expect(resolvePlaceholder(scope, "vars.lead_name.last")).toBe("");
    expect(
      renderTemplate("Hey {{vars.lead_name.first}}, it's James", scope, { collapseEmpty: true })
    ).toBe("Hey, it's James");
    expect(
      renderTemplate("Hey {{vars.other.first}}", scope, { collapseEmpty: true })
    ).toBe("Hey");
    expect(renderTemplate("Hola {{vars.person.first}}", scope)).toBe("Hola María");
  });

  it("SMS preamble, cadence, warm call, webchat, calendar, and enrollment agree", () => {
    const memory = {
      customer_e164: "+15555550123",
      display_name: "Top Choice Roofing",
      summary_md: null,
      pinned_md: null,
      total_interaction_count: 1,
      last_channel: "sms" as const,
      last_interaction_at: "2026-11-01T15:00:00Z"
    };
    const preamble = buildCustomerPreamble({ memory })!;
    expect(preamble).toBe(buildCustomerPreambleForEdge(memory));
    expect(preamble).toContain("Hi there");
    expect(preamble).not.toContain('Address this person as "Top"');

    expect(cadenceGreetingName("A", "A & A")).toBe("");
    expect(cadenceGreetingName("", "José García")).toBe("José");
    expect(warmCallFirstName("A & A")).toBe("");
    expect(warmCallFirstName("Mary-Jane Watson")).toBe("Mary-Jane");
    expect(visitorContextLine({ name: "A & A" })).toContain("Hi there");
    expect(clientFirstNameFromTitle("Connect", "Top Solutions LLC")).toBe("");
    expect(clientFirstNameFromTitle("Connect", "Renée Dubois")).toBe("Renée");
    expect(leadFirstName("A & A")).toBe("there");
    expect(leadFirstName("Ángel Muñoz")).toBe("Ángel");
  });

  it("voice addresses a person and refuses a business label", () => {
    expect(callerSavedNameLine("")).toBe("");
    expect(callerSavedNameLine("María José")).toBe(
      'Caller: María José. Address this caller as "María".'
    );
    expect(callerSavedNameLine("A & A")).toContain("Hi there");
    expect(callerSavedNameLine("Top Choice Roofing")).not.toContain('as "Top"');
    const bridge = readFileSync(
      join(__dirname, "../vps/voice-bridge/src/index.ts"),
      "utf8"
    );
    expect(bridge).toContain("callerSavedNameLine(name)");
  });
});

describe("voice bridge lockstep", () => {
  const samples = [
    ...BUSINESS,
    ...PEOPLE.map(([name]) => name),
    "A",
    "JD",
    "n/a",
    "N.A.",
    "de la Cruz",
    "???",
    "24 Hour Towing",
    null,
    undefined,
    ""
  ];

  it("the bridge copy matches the shared helper", () => {
    expect(BRIDGE_PROMPT_LINE).toBe(GREETING_NAME_PROMPT_LINE);
    for (const sample of samples) {
      expect(bridgeGreetingFirstName(sample), String(sample)).toBe(greetingFirstName(sample));
      expect(bridgeIsNonPerson(sample), String(sample)).toBe(isNonPersonContactName(sample));
      if (typeof sample === "string") {
        expect(bridgeNonPersonLine(sample), sample).toBe(nonPersonGreetingLine(sample));
      }
    }
  });
});
