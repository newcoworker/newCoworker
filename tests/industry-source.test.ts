import { describe, expect, it } from "vitest";
import {
  industryIsSourced,
  scrubUnsourcedIndustry
} from "../supabase/functions/_shared/ai_flows/industry_source";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";

describe("unsourced industry", () => {
  const corpus = "massage therapy owner, budget sensitive, wants more local clients";

  it("replaces Dental/Healthcare when the form is about massage therapy", () => {
    expect(industryIsSourced("Dental/Healthcare", corpus)).toBe(false);
    const body = scrubUnsourcedIndustry("I help Dental/Healthcare owners get more leads.", {
      vars: { lead_industry: "Dental/Healthcare", lead_notes: corpus },
      trigger: { raw: "massage therapy" }
    });
    expect(body).toBe("I help your business owners get more leads.");
  });

  it("keeps an industry that is written in the form or website answers", () => {
    expect(industryIsSourced("massage therapy", corpus)).toBe(true);
    const body = scrubUnsourcedIndustry("I help massage therapy owners.", {
      vars: { lead_industry: "massage therapy", lead_notes: "Dental/Healthcare" },
      trigger: { windowText: corpus }
    });
    expect(body).toContain("massage therapy");
    expect(body).not.toContain("Dental");
  });

  it("reads nested form answers and ignores a guess copied into notes", () => {
    const nested = scrubUnsourcedIndustry("I help massage therapy owners.", {
      vars: { lead_industry: "massage therapy", lead_notes: "Dental/Healthcare practice" },
      trigger: {
        windowText: "new lead",
        data: {
          field_data: { trade: "massage therapy", budget: 25, skip: null, ok: false },
          tags: ["local"]
        }
      }
    });
    expect(nested).toContain("massage therapy");

    const guessed = scrubUnsourcedIndustry("I help Dental/Healthcare owners.", {
      vars: { lead_industry: "Dental/Healthcare", lead_notes: "Dental/Healthcare practice" },
      trigger: { windowText: "massage therapy owner" }
    });
    expect(guessed).toBe("I help your business owners.");
  });

  it("treats a blank, a short token, and split words as sourced only when each word is present", () => {
    expect(industryIsSourced("   ", corpus)).toBe(true);
    expect(industryIsSourced("spa", corpus)).toBe(false);
    expect(industryIsSourced("dental healthcare", "the dental office and healthcare clinic")).toBe(
      true
    );
    const body = scrubUnsourcedIndustry("Hello there.", {
      vars: { lead_industry: "spa", notes: "massage", count: 3 },
      trigger: { raw: "massage therapy", n: 1 }
    });
    expect(body).toBe("Hello there.");
    expect(
      scrubUnsourcedIndustry("Hello spa.", {
        vars: { lead_industry: "" }
      })
    ).toBe("Hello spa.");
    expect(scrubUnsourcedIndustry("Hi", {})).toBe("Hi");
  });

  it("keeps a neutral placeholder", () => {
    const body = scrubUnsourcedIndustry("I help your business.", {
      vars: { lead_industry: "your business" }
    });
    expect(body).toBe("I help your business.");
  });

  it("scrubs the guessed industry on a customer send_sms", () => {
    const step: FlowStep = {
      id: "s",
      type: "send_sms",
      to: "+15555550137",
      body: "I help {{vars.lead_industry}} owners."
    };
    const planned = planStep(step, {
      vars: { lead_industry: "Dental/Healthcare", lead_notes: corpus },
      trigger: { raw: "massage therapy website" }
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok || planned.action.kind !== "send_sms") throw new Error("expected send_sms");
    expect(planned.action.body).toBe("I help your business owners.");
  });
});
