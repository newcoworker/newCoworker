import { describe, expect, it, vi } from "vitest";
import {
  ACTION_TOOL_NAMES,
  actionToolDeclarations,
  executeActionTool,
  type ActionToolGates
} from "@/lib/dashboard-chat/action-tools";

const BIZ = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

describe("claim_lead action tool", () => {
  it("pins the business and ignores a business id in the arguments", async () => {
    const claimLead = vi.fn(async () => ({
      ok: true,
      message: "Prerana Mirchandani is now assigned to Dave Lane."
    }));
    const result = await executeActionTool(
      BIZ,
      {
        name: "claim_lead",
        args: { lead: "Prerana", teammate_name: "Dave", business_id: OTHER }
      },
      {
        claimLead,
        claimCaller: {
          role: "owner",
          email: "amy@example.com",
          phoneE164: null,
          name: "Amy"
        }
      }
    );
    expect(result).toMatchObject({ ok: true });
    expect(claimLead).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, lead: "Prerana", teammateName: "Dave" })
    );
    expect(claimLead).not.toHaveBeenCalledWith(
      expect.objectContaining({ businessId: OTHER })
    );
  });

  it("refuses when the caller was not verified, and when the lead is missing", async () => {
    const claimLead = vi.fn();
    const missingCaller = await executeActionTool(
      BIZ,
      { name: "claim_lead", args: { lead: "Prerana" } },
      { claimLead }
    );
    expect(missingCaller).toMatchObject({ ok: false });
    expect(claimLead).not.toHaveBeenCalled();

    const missingLead = await executeActionTool(
      BIZ,
      { name: "claim_lead", args: {} },
      {
        claimLead,
        claimCaller: { role: "owner", email: null, phoneE164: null, name: null }
      }
    );
    expect(missingLead).toEqual({ ok: false, message: "lead is required" });

    claimLead.mockResolvedValue({ ok: true, message: "Assigned." });
    const blankTeammate = await executeActionTool(
      BIZ,
      { name: "claim_lead", args: { lead: "Prerana", teammate_name: "  " } },
      {
        claimLead,
        claimCaller: { role: "owner", email: null, phoneE164: null, name: null }
      }
    );
    expect(blankTeammate).toMatchObject({ ok: true });
    expect(claimLead).toHaveBeenCalledWith(
      expect.objectContaining({ teammateName: null, lead: "Prerana" })
    );

    const numericTeammate = await executeActionTool(
      BIZ,
      { name: "claim_lead", args: { lead: "  Prerana  ", teammate_name: 3 } },
      {
        claimLead,
        claimCaller: { role: "staff", email: null, phoneE164: null, name: null }
      }
    );
    expect(numericTeammate).toMatchObject({ ok: true });
    expect(claimLead).toHaveBeenLastCalledWith(
      expect.objectContaining({ teammateName: null, lead: "Prerana" })
    );
  });

  it("says claim_lead cannot reassign or release", () => {
    const gates = Object.fromEntries(
      ACTION_TOOL_NAMES.map((name) => [name, true])
    ) as ActionToolGates;
    const decl = actionToolDeclarations(gates).find((tool) => tool.name === "claim_lead");
    expect(decl?.description).toContain("Claim an unowned lead");
    expect(decl?.description).toContain(
      "Reassigning a lead to another teammate, or releasing it to unowned, is done on the dashboard."
    );
    expect(decl?.description).not.toContain("\u2014");
  });
});
