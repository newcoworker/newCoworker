import { describe, expect, it } from "vitest";
import {
  UNCLAIMED_NOTICE_IDS,
  UNCLAIMED_NOTICE_MESSAGE,
  findStepsById,
  patchDefinition,
  type Definition
} from "../scripts/oneshot/homelight-unclaimed-contact-definition";

const OLD = "\u203C\uFE0F\nHomeLight referral: {{vars.lead_first_name}} (~{{vars.price}}).\nNot claimed, full details in the portal: {{vars.leadUrl}}";

function def(): Definition {
  const notice = (id: string) => ({ id, type: "notify_owner", when: { var: "claimed_agent", equals: "none" }, message: OLD });
  return {
    steps: [
      {
        id: "unclaimed_notice",
        type: "branch",
        branches: [
          {
            id: "a",
            steps: [
              {
                id: "unclaimed_cell_skip",
                type: "branch",
                branches: [
                  { id: "b", steps: [notice("notify_unclaimed")] },
                  { id: "c", steps: [notice("notify_unclaimed_ai")] }
                ],
                else: []
              }
            ]
          }
        ],
        else: []
      },
      notice("notify_unclaimed")
    ]
  };
}

describe("homelight-unclaimed-contact definition patch", () => {
  it("prints the full name and every contact field", () => {
    for (const field of ["lead_full_name", "lead_phone", "lead_email", "lead_address", "price"]) {
      expect(UNCLAIMED_NOTICE_MESSAGE).toContain(`{{vars.${field}}}`);
    }
  });

  it("rewrites every copy of both notices and leaves the rest alone", () => {
    const d = def();
    expect(patchDefinition(d).sort()).toEqual([...UNCLAIMED_NOTICE_IDS].sort());
    for (const id of UNCLAIMED_NOTICE_IDS) {
      for (const step of findStepsById(d, id)) {
        expect(step.message).toBe(UNCLAIMED_NOTICE_MESSAGE);
        expect(step.when).toEqual({ var: "claimed_agent", equals: "none" });
      }
    }
    expect(findStepsById(d, "notify_unclaimed")).toHaveLength(2);
  });

  it("is idempotent", () => {
    const d = def();
    patchDefinition(d);
    expect(patchDefinition(d)).toEqual([]);
  });
});

describe("keeps the wording the send-time FOLLOW-UP header recognises (#2496)", () => {
  it("is classified as a follow-up alert", async () => {
    const { classifyLeadAlertHeaderByContent } = await import(
      "../supabase/functions/_shared/lead_alert_category_header"
    );
    expect(classifyLeadAlertHeaderByContent(UNCLAIMED_NOTICE_MESSAGE)).toBe("follow_up");
    expect(UNCLAIMED_NOTICE_MESSAGE).not.toMatch(/FOLLOW-UP\n\*\*\*/);
  });
});
