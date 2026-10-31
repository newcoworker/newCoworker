import { describe, expect, it } from "vitest";
import {
  assignmentFallbackSentence,
  assignmentSentencesFromTrace,
  claimConfirmation,
  contactChangeNote
} from "@/lib/leads/claim-copy";

describe("claim copy", () => {
  it("confirms in plain words and builds the empty-wrap-up sentence without a pronoun", () => {
    expect(claimConfirmation("Prerana Mirchandani", "Dave Lane")).toBe(
      "Prerana Mirchandani is now assigned to Dave Lane."
    );
    expect(
      assignmentFallbackSentence({
        contactName: "Prerana Mirchandani",
        assigneeName: "Dave Lane",
        previousOwnerName: null
      })
    ).toBe("Assigned Prerana Mirchandani to Dave Lane. Prerana Mirchandani was unassigned before.");
    expect(
      assignmentFallbackSentence({
        contactName: "Prerana Mirchandani",
        assigneeName: "Dave Lane",
        previousOwnerName: "Gabrielle Mota"
      })
    ).toContain("was assigned to Gabrielle Mota before");
  });

  it("lists changed fields with old and new values", () => {
    expect(
      contactChangeNote([
        { field: "owner", from: "unassigned", to: "Dave Lane" },
        { field: "name", from: "Pat", to: "Patricia" }
      ])
    ).toBe("owner: unassigned -> Dave Lane. name: Pat -> Patricia.");
    expect(contactChangeNote([])).toBe("The contact was updated.");
  });

  it("builds the wrap-up from claim_lead and from an update_contact owner change", () => {
    expect(
      assignmentSentencesFromTrace([
        {
          name: "claim_lead",
          args: { lead: "Prerana" },
          result: {
            ok: true,
            contactName: "Prerana Mirchandani",
            assigneeName: "Dave Lane",
            previousOwnerName: null
          }
        }
      ])
    ).toBe("Assigned Prerana Mirchandani to Dave Lane. Prerana Mirchandani was unassigned before.");

    expect(
      assignmentSentencesFromTrace([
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
      assignmentSentencesFromTrace([
        { name: "send_sms", args: {}, result: { ok: true } }
      ])
    ).toBeNull();
    expect(
      assignmentSentencesFromTrace([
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
      assignmentFallbackSentence({
        contactName: "  ",
        assigneeName: "  ",
        previousOwnerName: "  "
      })
    ).toBe("Assigned The contact to the teammate. The contact was unassigned before.");

    expect(
      assignmentSentencesFromTrace([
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
});
