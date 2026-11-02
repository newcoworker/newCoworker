import { describe, expect, it } from "vitest";
import {
  assignmentSentencesWithCoverage,
  claimConfirmation
} from "@/lib/leads/claim-copy";

describe("claim copy", () => {
  it("confirms a claim in plain words", () => {
    expect(claimConfirmation("Prerana Mirchandani", "Dave Lane")).toBe(
      "Prerana Mirchandani is now assigned to Dave Lane."
    );
  });

  it("builds the wrap-up from claim_lead and from an update_contact owner change", () => {
    expect(
      assignmentSentencesWithCoverage([
        {
          name: "claim_lead",
          args: { lead: "Prerana" },
          result: {
            ok: true,
            contactName: "Prerana Mirchandani",
            assigneeName: "Dave Lane",
            previousOwnerName: "  "
          }
        }
      ]).text
    ).toBe("Assigned Prerana Mirchandani to Dave Lane. Prerana Mirchandani was unassigned before.");

    expect(
      assignmentSentencesWithCoverage([
        {
          name: "update_contact",
          args: {},
          result: {
            ok: true,
            data: {
              contact_name: "Prerana Mirchandani",
              changes: [
                { field: "owner", from: "unassigned", to: "Dave Lane" },
                { field: "tags", from: "New", to: "Claimed" }
              ]
            }
          }
        }
      ]).text
    ).toContain("was unassigned before");

    expect(
      assignmentSentencesWithCoverage([
        { name: "send_sms", args: {}, result: { ok: true } }
      ]).text
    ).toBeNull();
    expect(
      assignmentSentencesWithCoverage([
        {
          name: "claim_lead",
          args: {},
          result: { ok: true, assigneeName: "Dave Lane", previousOwnerName: "Gabby" }
        },
        {
          name: "claim_lead",
          args: {},
          result: { ok: true, assigneeName: " " }
        },
        {
          name: "update_contact",
          args: { lead: "Pat" },
          result: {
            ok: true,
            data: { changes: [{ field: "owner", from: "Gabby", to: "Dave Lane" }] }
          }
        },
        {
          name: "update_contact",
          args: {},
          result: { ok: true, data: { changes: "nope" } }
        }
      ]).text
    ).toContain("was assigned to Gabby before");

    expect(
      assignmentSentencesWithCoverage([
        {
          name: "claim_lead",
          args: {},
          result: { ok: false }
        },
        {
          name: "update_contact",
          args: { name: "Pat" },
          result: { ok: true, data: { changes: [{ field: "name", from: "none", to: "Pat" }] } }
        }
      ]).text
    ).toBe("name: none -> Pat.");
  });

  it("marks only the entries its sentences describe as covered", () => {
    const covered = assignmentSentencesWithCoverage([
      {
        name: "claim_lead",
        args: { lead: "Prerana" },
        result: {
          ok: true,
          contactName: "Prerana Mirchandani",
          assigneeName: "Dave Lane",
          previousOwnerName: null
        }
      },
      { name: "send_sms", args: {}, result: { ok: true } },
      {
        name: "claim_lead",
        args: {},
        result: { ok: true, assigneeName: " " }
      },
      {
        name: "update_contact",
        args: {},
        result: { ok: true, data: { changes: "nope" } }
      },
      {
        name: "update_contact",
        args: {},
        result: {
          ok: true,
          data: { changes: [{ field: "tags", from: "New", to: "Claimed" }] }
        }
      }
    ]);
    expect(covered.text).toContain("Assigned Prerana Mirchandani to Dave Lane.");
    expect(covered.text).toContain("tags: New -> Claimed.");
    expect([...covered.covered].sort()).toEqual([0, 4]);
  });
});
