import { describe, expect, it } from "vitest";
import {
  acceptSelfNameRetryValue,
  clearBlockedPriorSelfNames,
  isPersonNameField,
  isSelfNameValue,
  isSelfPhone,
  resolveBrowseSelfNameRetries,
  scrubSelfPhones,
  withBrowseSelfNameRetryHint,
  withSelfNameRetryHint
} from "../supabase/functions/_shared/ai_flows/extracted_contact";

const BUSINESS_DID = "+16025550123";
const OWNER_CELL = "+16025550122";

describe("scrubSelfPhones", () => {
  it("clears extracted values that match a self number (any formatting) and reports them", () => {
    const { values, cleared } = scrubSelfPhones(
      {
        lead_name: "Amy",
        lead_phone: "(602) 555-0123", // the business DID in page formatting
        lead_email: "none",
        alt_phone: OWNER_CELL
      },
      [BUSINESS_DID, OWNER_CELL]
    );
    expect(values.lead_phone).toBe("");
    expect(values.alt_phone).toBe("");
    expect(cleared.sort()).toEqual(["alt_phone", "lead_phone"]);
    // Non-phone values are never touched, even ones as suspicious as "Amy".
    expect(values.lead_name).toBe("Amy");
    expect(values.lead_email).toBe("none");
  });

  it("keeps a legitimate lead phone VERBATIM and tolerates unparseable self numbers", () => {
    const { values, cleared } = scrubSelfPhones(
      { lead_phone: "(480) 600-8501", lead_address: "3536 E Elmwood St, Mesa, AZ 85213" },
      [BUSINESS_DID, "not-a-phone", ""]
    );
    // Surviving values are never rewritten, the scrub only clears matches.
    expect(values.lead_phone).toBe("(480) 600-8501");
    expect(values.lead_address).toBe("3536 E Elmwood St, Mesa, AZ 85213");
    expect(cleared).toEqual([]);
  });

  it("handles empty inputs", () => {
    expect(scrubSelfPhones({}, [BUSINESS_DID])).toEqual({ values: {}, cleared: [] });
    expect(scrubSelfPhones({ lead_phone: BUSINESS_DID }, [])).toEqual({
      values: { lead_phone: BUSINESS_DID },
      cleared: []
    });
  });
});

describe("isPersonNameField", () => {
  it("matches lead/seller/customer person-name fields", () => {
    // The Jul 22 2026 "Hi Amy" regression: seller_first_name extracted the
    // tenant's own agent from Clever's group intro.
    expect(isPersonNameField("seller_first_name")).toBe(true);
    expect(isPersonNameField("lead_name")).toBe(true);
    expect(isPersonNameField("customer_full_name")).toBe(true);
    expect(isPersonNameField("Name")).toBe(true);
  });

  it("excludes our-side and organization name fields", () => {
    // Hinting these with "never our agent" would push the model AWAY from
    // the correct answer.
    expect(isPersonNameField("agent_name")).toBe(false);
    expect(isPersonNameField("owner_name")).toBe(false);
    expect(isPersonNameField("team_member_name")).toBe(false);
    expect(isPersonNameField("employee_name")).toBe(false);
    expect(isPersonNameField("business_name")).toBe(false);
    expect(isPersonNameField("company_name")).toBe(false);
    expect(isPersonNameField("office_name")).toBe(false);
    expect(isPersonNameField("staff_name")).toBe(false);
  });

  it("ignores non-name fields entirely", () => {
    expect(isPersonNameField("lead_phone")).toBe(false);
    expect(isPersonNameField("price_band")).toBe(false);
    expect(isPersonNameField("lead_email")).toBe(false);
  });
});

describe("isSelfNameValue", () => {
  const SELF = ["Amy Laidlaw", "Dave Lane"];

  it("matches the full self name and its first name, case-insensitively", () => {
    expect(isSelfNameValue("Amy", SELF)).toBe(true);
    expect(isSelfNameValue("amy laidlaw", SELF)).toBe(true);
    expect(isSelfNameValue("  Amy   Laidlaw ", SELF)).toBe(true); // whitespace-collapsed
    expect(isSelfNameValue("DAVE", SELF)).toBe(true);
  });

  it("never matches a DIFFERENT person who shares a first name", () => {
    // "Amy Smith" is a real lead, not our agent, full name differs.
    expect(isSelfNameValue("Amy Smith", SELF)).toBe(false);
    expect(isSelfNameValue("Pamela", SELF)).toBe(false);
    expect(isSelfNameValue("Laidlaw", SELF)).toBe(false);
  });

  it("handles empty inputs and blank self names", () => {
    expect(isSelfNameValue("", SELF)).toBe(false);
    expect(isSelfNameValue("none", SELF)).toBe(false);
    expect(isSelfNameValue("Amy", [])).toBe(false);
    expect(isSelfNameValue("Amy", ["", "   "])).toBe(false);
  });
});

describe("acceptSelfNameRetryValue", () => {
  const SELF = ["Amy Laidlaw", "Dave Lane"];

  it("accepts a retry that names someone else", () => {
    expect(acceptSelfNameRetryValue("Amy", "Pamela", SELF)).toBe(true);
    // A different person who shares the first name is a legitimate answer.
    expect(acceptSelfNameRetryValue("Amy", "Amy Smith", SELF)).toBe(true);
  });

  it("rejects a retry that is ANOTHER self name (Bugbot: Amy → Amy Laidlaw)", () => {
    expect(acceptSelfNameRetryValue("Amy", "Amy Laidlaw", SELF)).toBe(false);
    expect(acceptSelfNameRetryValue("Amy", "Dave Lane", SELF)).toBe(false);
    expect(acceptSelfNameRetryValue("Amy", "dave", SELF)).toBe(false);
  });

  it("rejects an empty or unchanged retry (keep the first answer)", () => {
    expect(acceptSelfNameRetryValue("Amy", "", SELF)).toBe(false);
    expect(acceptSelfNameRetryValue("Amy", "Amy", SELF)).toBe(false);
    expect(acceptSelfNameRetryValue("Amy", "  Amy  ", SELF)).toBe(false);
  });
});

describe("withSelfNameRetryHint", () => {
  const FIELDS = [
    { name: "seller_first_name", description: "The seller's first name" },
    { name: "lead_phone", description: "The lead's phone" },
    { name: "no_desc_name" }
  ];

  it("appends the hint ONLY to suspect fields, preserving their description", () => {
    const out = withSelfNameRetryHint(FIELDS, ["seller_first_name"], ["Amy Laidlaw"]);
    expect(out[0].description).toContain("The seller's first name. ");
    expect(out[0].description).toContain("Amy Laidlaw is our own agent/business owner");
    // Same-name escape: a lead can genuinely share the owner's name, and
    // the retry must be allowed to confirm it instead of inventing someone.
    expect(out[0].description).toContain("genuinely has that same name");
    // Non-suspect fields pass through untouched (same object shape).
    expect(out[1]).toEqual(FIELDS[1]);
    expect(out[2]).toEqual(FIELDS[2]);
  });

  it("hints a description-less suspect field and joins multiple self names", () => {
    const out = withSelfNameRetryHint(FIELDS, ["no_desc_name"], ["Amy Laidlaw", "Dave Lane"]);
    expect(out[2].description).toMatch(/^IMPORTANT: Amy Laidlaw, Dave Lane is our own/);
  });

  it("anchors the retry on the opening greeting so a second intro does not come back blank", () => {
    // Clever's second intro (Donna, 2026-07-31) greets the seller and then
    // addresses the agent by name. The old hedge ("only answer with that
    // name if the text clearly shows...") plus the prompt's empty-string
    // rule made gemini-3.5-flash-lite return "" on that retry: 2/14 local
    // draws, and the 2026-11-14 nightlies on two unrelated branches. An
    // empty retry keeps the first answer, so the seller stayed "Amy".
    // The greeting anchor is the sentence that scored 24/24 Donna and
    // 14/14 Pamela, while still returning Amy when the seller really is
    // Amy and staying empty when the text names nobody else.
    const out = withSelfNameRetryHint(FIELDS, ["seller_first_name"], ["Amy Laidlaw", "Dave Lane"]);
    const hint = out[0].description ?? "";
    expect(hint).toContain('person greeted at the START of the message ("Hi <name>")');
    expect(hint).toContain("Answer with that person's first name");
    expect(hint).not.toContain("clearly shows");
  });

  it("does not mutate the input field list", () => {
    withSelfNameRetryHint(FIELDS, ["seller_first_name"], ["Amy Laidlaw"]);
    expect(FIELDS[0].description).toBe("The seller's first name");
  });
});

describe("isSelfPhone", () => {
  it("normalizes BOTH sides (free-form stored self numbers still match)", () => {
    // businesses.phone is captured verbatim at onboarding, "(602) 555-0123".
    expect(isSelfPhone("+16025550123", ["(602) 555-0123"])).toBe(true);
    expect(isSelfPhone("602.555.0123", ["+16025550123"])).toBe(true);
    expect(isSelfPhone("+14806008501", ["(602) 555-0123"])).toBe(false);
  });

  it("never matches non-phone values or empty inputs", () => {
    expect(isSelfPhone("Amy", [BUSINESS_DID])).toBe(false);
    expect(isSelfPhone("", [BUSINESS_DID])).toBe(false);
    expect(isSelfPhone(BUSINESS_DID, [])).toBe(false);
  });
});

describe("withBrowseSelfNameRetryHint", () => {
  const FIELDS = [
    { name: "lead_name", description: "The buyer's full name" },
    { name: "lead_phone", description: "The buyer's phone" },
    { name: "no_desc_name" }
  ];

  it("appends the page-anchored hint ONLY to suspect fields", () => {
    const out = withBrowseSelfNameRetryHint(FIELDS, ["lead_name"], ["Amy Laidlaw"]);
    expect(out[0].description).toContain("The buyer's full name. ");
    expect(out[0].description).toContain("Amy Laidlaw is our own agent/business owner");
    // A page has no opening greeting to anchor on: the subject is the lead
    // shown on the page, not a "Hi <name>" greeting.
    expect(out[0].description).toContain("The subject is the lead shown on the page");
    expect(out[0].description).not.toContain("Hi <name>");
    // ReferralExchange lists the buyer as "A Acluche" with alternate name
    // "Sandy P Acluche": the hint must tell the model to use the alternate
    // name when the main name is missing.
    expect(out[0].description).toContain(
      "If the page shows an alternate name for the subject, use the alternate name when the main name is missing"
    );
    // Deliberately NO same-name escape hatch: a browse retry that still
    // returns our own name is cleared by the worker, never saved.
    expect(out[0].description).not.toContain("genuinely has that same name");
    expect(out[0].description).toContain("Do not answer with our own agent's name");
    // Non-suspect fields pass through untouched (same object shape).
    expect(out[1]).toEqual(FIELDS[1]);
    expect(out[2]).toEqual(FIELDS[2]);
  });

  it("hints a description-less suspect field and joins multiple self names", () => {
    const out = withBrowseSelfNameRetryHint(FIELDS, ["no_desc_name"], ["Amy Laidlaw", "Dave Lane"]);
    expect(out[2].description).toMatch(/^IMPORTANT: Amy Laidlaw, Dave Lane is our own/);
  });

  it("does not mutate the input field list", () => {
    withBrowseSelfNameRetryHint(FIELDS, ["lead_name"], ["Amy Laidlaw"]);
    expect(FIELDS[0].description).toBe("The buyer's full name");
  });
});

describe("resolveBrowseSelfNameRetries", () => {
  // Nov 30 2026 ReferralExchange shape: the buyer page shows name
  // "A Acluche" with alternate name "Sandy P Acluche", and names the
  // assigned agent "Amy Laidlaw". The first pass answered with the agent.
  const SELF = ["Amy Laidlaw"];
  const FIRST = { lead_name: "Amy Laidlaw", lead_phone: "+15555550149" };

  it("corrects a retry that names the page's alternate name", () => {
    const out = resolveBrowseSelfNameRetries(
      FIRST,
      { lead_name: "Sandy P Acluche" },
      ["lead_name"],
      SELF
    );
    expect(out.values.lead_name).toBe("Sandy P Acluche");
    expect(out.corrected).toEqual(["lead_name"]);
    expect(out.blocked).toEqual([]);
    // Non-suspect fields pass through untouched.
    expect(out.values.lead_phone).toBe("+15555550149");
  });

  it("corrects a retry that names the page's main name", () => {
    const out = resolveBrowseSelfNameRetries(
      FIRST,
      { lead_name: "A Acluche" },
      ["lead_name"],
      SELF
    );
    expect(out.values.lead_name).toBe("A Acluche");
    expect(out.corrected).toEqual(["lead_name"]);
    expect(out.blocked).toEqual([]);
  });

  it("BLOCKS a retry that still returns our own name (cleared, never saved)", () => {
    const out = resolveBrowseSelfNameRetries(
      FIRST,
      { lead_name: "Amy Laidlaw" },
      ["lead_name"],
      SELF
    );
    expect(out.values.lead_name).toBe("");
    expect(out.corrected).toEqual([]);
    expect(out.blocked).toEqual(["lead_name"]);
  });

  it("BLOCKS an empty retry (the first answer was our own name, keep nothing)", () => {
    const out = resolveBrowseSelfNameRetries(FIRST, { lead_name: "" }, ["lead_name"], SELF);
    expect(out.values.lead_name).toBe("");
    expect(out.blocked).toEqual(["lead_name"]);
  });

  it("BLOCKS a retry that answers ANOTHER self name", () => {
    const out = resolveBrowseSelfNameRetries(
      { lead_name: "Amy" },
      { lead_name: "Dave Lane" },
      ["lead_name"],
      ["Amy Laidlaw", "Dave Lane"]
    );
    expect(out.values.lead_name).toBe("");
    expect(out.blocked).toEqual(["lead_name"]);
  });

  it("handles mixed outcomes across fields and leaves the rest alone", () => {
    const out = resolveBrowseSelfNameRetries(
      { lead_name: "Amy Laidlaw", seller_name: "Amy", lead_phone: "+15555550149" },
      { lead_name: "Sandy P Acluche", seller_name: "Amy Laidlaw" },
      ["lead_name", "seller_name"],
      SELF
    );
    expect(out.values.lead_name).toBe("Sandy P Acluche");
    expect(out.values.seller_name).toBe("");
    expect(out.values.lead_phone).toBe("+15555550149");
    expect(out.corrected).toEqual(["lead_name"]);
    expect(out.blocked).toEqual(["seller_name"]);
  });

  it("handles empty suspects and missing fields", () => {
    expect(resolveBrowseSelfNameRetries(FIRST, {}, [], SELF)).toEqual({
      values: FIRST,
      corrected: [],
      blocked: []
    });
    const out = resolveBrowseSelfNameRetries(FIRST, {}, ["lead_name"], SELF);
    expect(out.values.lead_name).toBe("");
    expect(out.blocked).toEqual(["lead_name"]);
  });

  it("treats a first-pass map missing the suspect field as empty", () => {
    const out = resolveBrowseSelfNameRetries(
      {},
      { lead_name: "Sandy P Acluche" },
      ["lead_name"],
      SELF
    );
    expect(out.values.lead_name).toBe("Sandy P Acluche");
    expect(out.corrected).toEqual(["lead_name"]);
    expect(out.blocked).toEqual([]);
  });

  it("does not mutate the input maps", () => {
    resolveBrowseSelfNameRetries(FIRST, { lead_name: "Sandy P Acluche" }, ["lead_name"], SELF);
    expect(FIRST.lead_name).toBe("Amy Laidlaw");
  });
});

describe("clearBlockedPriorSelfNames", () => {
  // Dec 4 2026 Bugbot thread 65_C: retryBrowseSelfNameSuspects clears the
  // blocked name and records __self_name_blocked before browseStep calls
  // mergeExtractedValue. On a fillOnlyEmpty browse, a previous value
  // (including the agent's own name) was kept even though the run note said
  // the field was left empty, so the owner text never fired and the self
  // name could still be saved. The block must also apply to the existing
  // var: a prior value that is itself our own name is cleared, so the merge
  // sees an empty previous value and cannot resurrect it.
  const SELF = ["Amy Laidlaw"];

  it("clears a blocked field whose existing value is our own full name", () => {
    const vars: Record<string, unknown> = {
      lead_name: "Amy Laidlaw",
      lead_phone: "+15555550149"
    };
    const cleared = clearBlockedPriorSelfNames(vars, ["lead_name"], SELF);
    expect(cleared).toEqual(["lead_name"]);
    expect(vars.lead_name).toBe("");
    // Other vars are untouched.
    expect(vars.lead_phone).toBe("+15555550149");
  });

  it("clears a blocked field whose existing value is our own first name", () => {
    const vars: Record<string, unknown> = { lead_name: "Amy" };
    expect(clearBlockedPriorSelfNames(vars, ["lead_name"], SELF)).toEqual(["lead_name"]);
    expect(vars.lead_name).toBe("");
  });

  it("leaves a blocked field whose existing value is a real name alone", () => {
    const vars: Record<string, unknown> = { lead_name: "Sandy P Acluche" };
    expect(clearBlockedPriorSelfNames(vars, ["lead_name"], SELF)).toEqual([]);
    expect(vars.lead_name).toBe("Sandy P Acluche");
  });

  it("leaves a non-blocked field alone even when it holds our own name", () => {
    const vars: Record<string, unknown> = { lead_name: "Amy Laidlaw" };
    expect(clearBlockedPriorSelfNames(vars, [], SELF)).toEqual([]);
    expect(clearBlockedPriorSelfNames(vars, ["seller_name"], SELF)).toEqual([]);
    expect(vars.lead_name).toBe("Amy Laidlaw");
  });

  it("leaves an already-empty or non-string existing value alone", () => {
    const vars: Record<string, unknown> = { lead_name: "", seller_name: 42 };
    expect(clearBlockedPriorSelfNames(vars, ["lead_name", "seller_name"], SELF)).toEqual([]);
    expect(vars.lead_name).toBe("");
    expect(vars.seller_name).toBe(42);
  });

  it("clears only the blocked fields that hold our own name", () => {
    const vars: Record<string, unknown> = {
      lead_name: "Amy Laidlaw",
      seller_name: "Sandy P Acluche"
    };
    expect(clearBlockedPriorSelfNames(vars, ["lead_name", "seller_name"], SELF)).toEqual([
      "lead_name"
    ]);
    expect(vars.lead_name).toBe("");
    expect(vars.seller_name).toBe("Sandy P Acluche");
  });
});
