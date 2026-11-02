import { describe, expect, it } from "vitest";
import {
  assignmentSentencesWithCoverage,
  claimConfirmation,
  type ToolTraceEntry
} from "@/lib/leads/claim-copy";

function assignmentText(trace: readonly ToolTraceEntry[]): string | null {
  return assignmentSentencesWithCoverage(trace).text;
}

describe("claim copy", () => {
  it("confirms a claim in plain words", () => {
    expect(claimConfirmation("Prerana Mirchandani", "Dave Lane")).toBe(
      "Prerana Mirchandani is now assigned to Dave Lane."
    );
  });

  it("builds the wrap-up from claim_lead and from an update_contact owner change", () => {
    expect(
      assignmentText([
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
      ])
    ).toBe("Assigned Prerana Mirchandani to Dave Lane. Prerana Mirchandani was unassigned before.");

    expect(
      assignmentText([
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
      ])
    ).toContain("was unassigned before");

    expect(
      assignmentText([
        { name: "send_sms", args: {}, result: { ok: true } }
      ])
    ).toBeNull();
    expect(
      assignmentText([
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
      ])
    ).toContain("was assigned to Gabby before");

    expect(
      assignmentText([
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
      ])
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
