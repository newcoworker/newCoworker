import { describe, expect, it } from "vitest";
import {
  checkTenantFairHousingFlag,
  findFairHousingLanguage,
  isFhaBusinessType
} from "@/lib/compliance/fha";

describe("findFairHousingLanguage", () => {
  it("returns empty for ordinary business copy", () => {
    expect(findFairHousingLanguage("We answer calls, book appointments, and follow up.")).toEqual(
      []
    );
  });

  it("finds Fair Housing phrases case-insensitively", () => {
    expect(
      findFairHousingLanguage("Follow FAIR HOUSING Act guardrails at all times.")
    ).toEqual(["Fair Housing"]);
  });

  it("finds each distinct phrase once, in canonical order", () => {
    expect(
      findFairHousingLanguage(
        "Never steer based on protected classes. No redlining, no steering, and no housing discrimination."
      )
    ).toEqual(["protected class", "steering", "redlining", "housing discrimination"]);
  });

  it("matches protected classes (plural) under the same label", () => {
    expect(findFairHousingLanguage("Never discriminate based on protected classes.")).toEqual([
      "protected class"
    ]);
  });

  it("does not match a forbidden-term word on its own", () => {
    // hasFhaRisk is the broad prompt guardrail; this detector only fires on
    // housing-compliance phrases, so "color" in paint copy stays quiet.
    expect(findFairHousingLanguage("We match any paint color you bring in.")).toEqual([]);
  });

  it("does not match steering inside another word", () => {
    expect(findFairHousingLanguage("Our steeringwheel supplier is local.")).toEqual([]);
  });

  it("does not match bare steering in auto, marine or HR copy", () => {
    // Power steering, steering cables and steering committees are ordinary
    // business copy, not housing compliance text.
    expect(
      findFairHousingLanguage(
        "Power steering repair, steering cable replacement, and the steering committee meets monthly."
      )
    ).toEqual([]);
  });

  it("does not match reasonable accommodation in HR copy", () => {
    // Standard ADA and HR language, not a housing signal on its own.
    expect(
      findFairHousingLanguage(
        "We provide reasonable accommodation for employees with disabilities."
      )
    ).toEqual([]);
  });

  it("does not match steering clients in generic business copy", () => {
    // "Clients" is not a housing object: any business steers clients, so
    // it is not a housing-compliance signal the way buyers and renters are.
    expect(
      findFairHousingLanguage("We steer clients toward the package that fits them best.")
    ).toEqual([]);
  });

  it("still flags housing steering phrases", () => {
    expect(
      findFairHousingLanguage(
        "Do not engage in racial steering or steering buyers toward certain neighborhoods."
      )
    ).toEqual(["steering"]);
    expect(findFairHousingLanguage("Steering renters away from a building is illegal.")).toEqual(
      ["steering"]
    );
  });
});

describe("checkTenantFairHousingFlag", () => {
  it("never flags a housing tenant", () => {
    expect(
      checkTenantFairHousingFlag({
        businessType: "real_estate",
        soulMd: "Follow Fair Housing Act guardrails at all times."
      })
    ).toBeNull();
  });

  it("never flags a mortgage tenant", () => {
    expect(
      checkTenantFairHousingFlag({
        businessType: "mortgage_brokerage",
        soulMd: "Follow Fair Housing Act guardrails at all times."
      })
    ).toBeNull();
  });

  it("returns null when a non-housing tenant carries no such language", () => {
    expect(
      checkTenantFairHousingFlag({
        businessType: "dental",
        soulMd: "You are a professional AI coworker.",
        knowledgeMd: "We clean teeth."
      })
    ).toBeNull();
  });

  it("flags Fair Housing language in a non-housing tenant's soul", () => {
    expect(
      checkTenantFairHousingFlag({
        businessType: "dental",
        soulMd: "Follow Fair Housing Act guardrails at all times.",
        knowledgeMd: "We clean teeth."
      })
    ).toEqual({ matchedPhrases: ["Fair Housing"], sources: ["soul"] });
  });

  it("flags language in knowledge alone and reports only that source", () => {
    expect(
      checkTenantFairHousingFlag({
        businessType: "other",
        soulMd: "You are a professional AI coworker.",
        knowledgeMd: "We never engage in redlining."
      })
    ).toEqual({ matchedPhrases: ["redlining"], sources: ["knowledge"] });
  });

  it("flags language in knowledge and reports both sources when both match", () => {
    expect(
      checkTenantFairHousingFlag({
        businessType: "other",
        soulMd: "Never engage in steering based on protected classes.",
        knowledgeMd: "We never engage in redlining."
      })
    ).toEqual({
      matchedPhrases: ["protected class", "steering", "redlining"],
      sources: ["soul", "knowledge"]
    });
  });

  it("flags when the industry is unknown", () => {
    expect(
      checkTenantFairHousingFlag({
        businessType: null,
        soulMd: "Follow Fair Housing Act guardrails at all times."
      })
    ).toEqual({ matchedPhrases: ["Fair Housing"], sources: ["soul"] });
  });

  it("flags when the industry is missing entirely", () => {
    expect(
      checkTenantFairHousingFlag({
        soulMd: "Follow Fair Housing Act guardrails at all times."
      })
    ).toEqual({ matchedPhrases: ["Fair Housing"], sources: ["soul"] });
  });

  it("returns null when both texts are missing", () => {
    expect(checkTenantFairHousingFlag({ businessType: "dental" })).toBeNull();
  });

  it("isFhaBusinessType still gates the housing types", () => {
    expect(isFhaBusinessType("real_estate")).toBe(true);
    expect(isFhaBusinessType("mortgage_brokerage")).toBe(true);
    expect(isFhaBusinessType("dental")).toBe(false);
    expect(isFhaBusinessType(null)).toBe(false);
    expect(isFhaBusinessType(undefined)).toBe(false);
  });
});
