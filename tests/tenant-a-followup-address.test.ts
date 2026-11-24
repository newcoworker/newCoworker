import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { composeIntakeLeadSms } from "../vps/voice-bridge/src/intake";
import {
  findInheritedStreetAddress,
  flowHasFollowUpCall,
  inheritLeadAddressFromPriorRuns,
  runNeedsLeadAddress
} from "../supabase/functions/_shared/ai_flows/lead_address_inherit";

const ROOT = join(__dirname, "..");
const STREET = "1234 E Test St, Tempe, AZ 85281";
const LEAD_PHONE = "+14805551212";
const LEAD_EMAIL = "lead@example.com";

function priorRow(vars: Record<string, unknown>, testMode = false) {
  return {
    id: "prior-run",
    context: { trigger: testMode ? { test_mode: true } : {}, vars }
  };
}

describe("follow-up cadence inherits the intake street address", () => {
  it("returns the street from the newest matching prior run (phone match)", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE, lead_address: "not given" },
      [
        priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET }),
        priorRow({ lead_phone: LEAD_PHONE, lead_address: "99 Other St, Mesa, AZ 85201" })
      ]
    );
    expect(found).toBe(STREET);
  });

  it("skips a prior run whose address is the not-given sentinel", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE, lead_address: "not given" },
      [
        priorRow({ lead_phone: LEAD_PHONE, lead_address: "not given" }),
        priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })
      ]
    );
    expect(found).toBe(STREET);
  });

  it("skips a prior run with only a coarse city and ZIP, no street", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE },
      [
        priorRow({ lead_phone: LEAD_PHONE, lead_address: "Mesa, AZ 85209" }),
        priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })
      ]
    );
    expect(found).toBe(STREET);
  });

  it("skips a test-mode prior run, even when it carries a street", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE },
      [priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET }, true)]
    );
    expect(found).toBe("");
  });

  it("matches on email when the run has no phone", () => {
    const found = findInheritedStreetAddress(
      { lead_email: LEAD_EMAIL },
      [priorRow({ lead_email: LEAD_EMAIL, property_address: STREET })]
    );
    expect(found).toBe(STREET);
  });

  it("returns empty when no prior run matches the lead", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE },
      [priorRow({ lead_phone: "+14805559999", lead_address: STREET })]
    );
    expect(found).toBe("");
  });

  it("returns empty when the current run already has a real street", () => {
    expect(runNeedsLeadAddress({ lead_address: STREET })).toBe(false);
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE, lead_address: STREET },
      [priorRow({ lead_phone: LEAD_PHONE, lead_address: "99 Other St, Mesa, AZ 85201" })]
    );
    expect(found).toBe("");
  });

  it("needs an address when the current value is the not-given sentinel", () => {
    expect(runNeedsLeadAddress({ lead_address: "not given" })).toBe(true);
    expect(runNeedsLeadAddress({})).toBe(true);
    expect(runNeedsLeadAddress({ lead_address: "Mesa, AZ 85209" })).toBe(true);
  });

  it("returns empty when the run has neither a phone nor an email to match on", () => {
    const found = findInheritedStreetAddress(
      { lead_address: "not given" },
      [priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })]
    );
    expect(found).toBe("");
    expect(findInheritedStreetAddress(null, [])).toBe("");
    expect(runNeedsLeadAddress(null)).toBe(true);
  });

  it("skips a prior row with no trigger or no vars", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: LEAD_PHONE },
      [
        { id: "no-vars", context: { trigger: {} } },
        { id: "no-trigger", context: { vars: { lead_phone: LEAD_PHONE, lead_address: STREET } } },
        priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })
      ]
    );
    expect(found).toBe(STREET);
  });

  it("a short phone number matches nothing", () => {
    const found = findInheritedStreetAddress(
      { lead_phone: "5551212" },
      [priorRow({ lead_phone: "5551212", lead_address: STREET })]
    );
    expect(found).toBe("");
  });

  it("the async lookup skips the query when the run already has a street", async () => {
    const exploding = {
      from: () => {
        throw new Error("must not query");
      }
    };
    const found = await inheritLeadAddressFromPriorRuns(
      exploding as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE, lead_address: STREET }
    );
    expect(found).toBe("");
  });

  it("the async lookup fails open when the client throws", async () => {
    const throwing = {
      from: () => ({
        select: () => ({
          eq: () => ({
            neq: () => ({
              order: () => ({
                limit: async () => {
                  throw new Error("boom");
                }
              })
            })
          })
        })
      })
    };
    const found = await inheritLeadAddressFromPriorRuns(
      throwing as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE }
    );
    expect(found).toBe("");
  });

  it("the async lookup returns empty when the query returns no rows", async () => {
    const empty = {
      from: () => ({
        select: () => ({
          eq: () => ({
            neq: () => ({
              order: () => ({ limit: async () => ({ data: null, error: null }) })
            })
          })
        })
      })
    };
    const found = await inheritLeadAddressFromPriorRuns(
      empty as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE }
    );
    expect(found).toBe("");
  });

  it("the worker only inherits for flows with a follow-up cadence or a call step", () => {
    const cadence = { steps: [{ id: "s1", type: "follow_up_cadence" }] };
    const call = { steps: [{ id: "s1", type: "place_ai_call" }] };
    const plain = { steps: [{ id: "s1", type: "send_sms" }] };
    expect(flowHasFollowUpCall(cadence as never)).toBe(true);
    expect(flowHasFollowUpCall(call as never)).toBe(true);
    expect(flowHasFollowUpCall(plain as never)).toBe(false);
    expect(flowHasFollowUpCall({ steps: [] } as never)).toBe(false);
    expect(flowHasFollowUpCall({} as never)).toBe(false);
    expect(flowHasFollowUpCall(null)).toBe(false);
  });

  it("the async lookup fails open to empty on a read error", async () => {
    const failing = {
      from: () => ({
        select: () => ({
          eq: () => ({
            neq: () => ({
              order: () => ({ limit: async () => ({ data: null, error: { message: "boom" } }) })
            })
          })
        })
      })
    };
    const found = await inheritLeadAddressFromPriorRuns(
      failing as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE }
    );
    expect(found).toBe("");
  });

  it("the async lookup returns the street from the queried rows", async () => {
    const rows = [priorRow({ lead_phone: LEAD_PHONE, lead_address: STREET })];
    const client = {
      from: () => ({
        select: () => ({
          eq: () => ({
            neq: () => ({
              order: () => ({ limit: async () => ({ data: rows, error: null }) })
            })
          })
        })
      })
    };
    const found = await inheritLeadAddressFromPriorRuns(
      client as never,
      "business-id",
      "run-id",
      { lead_phone: LEAD_PHONE, lead_address: "not given" }
    );
    expect(found).toBe(STREET);
  });
});

describe("owner call summary carries the inherited address", () => {
  it("prints an Address line when the run vars hold the inherited street", () => {
    const summary = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: LEAD_PHONE,
      known: { name: "Test Lead" },
      runVars: { lead_type: "selling", lead_address: STREET }
    });
    expect(summary).toContain(`Address: ${STREET}`);
  });

  it("prints no Address line when the run vars only hold the not-given sentinel", () => {
    const summary = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: LEAD_PHONE,
      known: { name: "Test Lead" },
      runVars: { lead_type: "selling", lead_address: "not given" }
    });
    expect(summary).not.toContain("Address:");
  });
});

describe("lead address inheritance wiring", () => {
  it("the ai-flow worker seeds the inherited street at run start", () => {
    const worker = readFileSync(
      join(ROOT, "supabase/functions/ai-flow-worker/index.ts"),
      "utf8"
    );
    expect(worker).toContain("inheritLeadAddressFromPriorRuns");
    expect(worker).toContain("lead_address");
  });
});
