import { beforeEach, describe, expect, it, vi } from "vitest";
import { PLAN_TIERS } from "@/lib/plans/tier";
import { BUSINESS_ROLES, type BusinessRole } from "@/lib/authz/policy";
import {
  claimTeammateIsOnRoster,
  runClaimLead,
  type ClaimActor,
  type RunClaimLeadDeps
} from "@/lib/leads/claim-tool";

const OWN = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const DAVE = { id: "dave-id", name: "Dave Lane", phone_e164: "+16025550101", active: true };
const GABBY = { id: "gabby-id", name: "Gabrielle Mota", phone_e164: "+16025550102", active: true };
const AMY = { id: "amy-id", name: "Amy Laidlaw", phone_e164: "+16025550122", active: true };
const PRERANA = {
  customer_e164: "+14805550111",
  display_name: "Prerana Mirchandani",
  alias_e164s: [] as string[],
  owner_employee_id: null
};

const seenBusinessIds: string[] = [];

function actor(role: BusinessRole | null, over: Partial<ClaimActor> = {}): ClaimActor {
  return {
    role,
    email: "person@example.com",
    phoneE164: "+16025550122",
    name: "Amy",
    ...over
  };
}

function deps(over: RunClaimLeadDeps = {}): RunClaimLeadDeps {
  return {
    listMembers: vi.fn(async (businessId: string) => {
      seenBusinessIds.push(businessId);
      if (businessId !== OWN) throw new Error("cross-business roster read");
      return [DAVE, GABBY, AMY];
    }),
    searchContacts: vi.fn(async (businessId: string) => {
      seenBusinessIds.push(businessId);
      if (businessId !== OWN) throw new Error("cross-business contact read");
      return [PRERANA];
    }),
    getContact: vi.fn(async (businessId: string) => {
      seenBusinessIds.push(businessId);
      if (businessId !== OWN) throw new Error("cross-business contact read");
      return PRERANA;
    }),
    claim: vi.fn(async () => ({
      outcome: "claimed" as const,
      ownerEmployeeId: DAVE.id,
      ownerName: DAVE.name
    })),
    resolveSelfId: vi.fn(async () => AMY.id),
    resolveRole: vi.fn(async () => "staff" as const),
    ...over
  };
}

beforeEach(() => {
  seenBusinessIds.length = 0;
});

const MATRIX = PLAN_TIERS.flatMap((tier) => BUSINESS_ROLES.map((role) => ({ tier, role })));

describe("runClaimLead", () => {
  it.each(MATRIX)(
    "$tier $role stays on this business and only owner or manager can claim for someone else",
    async ({ role }) => {
      const kit = deps();
      const forDave = await runClaimLead(
        {
          businessId: OWN,
          lead: "Prerana",
          teammateName: "DAVID",
          actor: actor(role)
        },
        kit
      );
      expect(seenBusinessIds.every((id) => id === OWN)).toBe(true);
      expect(seenBusinessIds).not.toContain(OTHER);
      if (role === "staff") {
        expect(forDave.ok).toBe(false);
        expect(forDave.message).toBe("You can only claim a lead for yourself.");
        expect(kit.claim).not.toHaveBeenCalled();
      } else {
        expect(forDave).toMatchObject({
          ok: true,
          message: "Prerana Mirchandani is now assigned to Dave Lane.",
          previousOwnerName: null
        });
        expect(kit.claim).toHaveBeenCalledWith(
          expect.objectContaining({
            businessId: OWN,
            contactKey: PRERANA.customer_e164,
            assigneeEmployeeId: DAVE.id
          })
        );
      }

      const selfKit = deps();
      const forSelf = await runClaimLead(
        { businessId: OWN, lead: "Prerana", teammateName: null, actor: actor(role) },
        selfKit
      );
      expect(forSelf.ok).toBe(true);
      expect(selfKit.claim).toHaveBeenCalledWith(
        expect.objectContaining({ businessId: OWN, assigneeEmployeeId: AMY.id })
      );
    }
  );

  it("asks back when the teammate or the contact is ambiguous or missing", async () => {
    const twoDavids = deps({
      listMembers: async () => [
        DAVE,
        { id: "other-david", name: "David Smith", phone_e164: "+16025550109", active: true }
      ]
    });
    const ambiguous = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "David", actor: actor("owner") },
      twoDavids
    );
    expect(ambiguous.message).toContain("Which teammate?");
    expect(twoDavids.claim).not.toHaveBeenCalled();

    const missing = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Priya", actor: actor("owner") },
      deps()
    );
    expect(missing.message).toContain("couldn't find Priya");

    const twoContacts = deps({
      searchContacts: async () => [
        PRERANA,
        { ...PRERANA, customer_e164: "+14805550222", display_name: "Prerana Shah" }
      ]
    });
    const which = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave Lane", actor: actor("manager") },
      twoContacts
    );
    expect(which.message).toContain("Which contact?");
    expect(which.message).toContain("Prerana Shah");
  });

  it("lets staff claim for themselves by name, and refuses a vanished roster row", async () => {
    const kit = deps({ resolveSelfId: async () => DAVE.id });
    const result = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: "Dave",
        actor: actor("staff", { phoneE164: DAVE.phone_e164 })
      },
      kit
    );
    expect(result.ok).toBe(true);
    expect(kit.claim).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeEmployeeId: DAVE.id })
    );

    const gone = deps({
      claim: async () => ({ outcome: "not_linked" })
    });
    const refused = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave Lane", actor: actor("owner") },
      gone
    );
    expect(refused.message).toContain("not on this business's roster");
  });

  it("names the current owner and reports an already-mine claim", async () => {
    const owned = deps({
      claim: async () => ({ outcome: "already_owned", ownerName: "Gabrielle Mota" })
    });
    const taken = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave Lane", actor: actor("owner") },
      owned
    );
    expect(taken.ok).toBe(false);
    expect(taken.message).toBe("Prerana Mirchandani is already assigned to Gabrielle Mota.");
    const unnamedOwner = deps({
      claim: async () => ({ outcome: "already_owned", ownerName: "  " })
    });
    const blank = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave Lane", actor: actor("owner") },
      unnamedOwner
    );
    expect(blank.message).toContain("another teammate");

    const mine = deps({
      claim: async () => ({
        outcome: "already_mine",
        ownerEmployeeId: DAVE.id,
        ownerName: DAVE.name
      })
    });
    const again = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave Lane", actor: actor("owner") },
      mine
    );
    expect(again.message).toBe("Prerana Mirchandani is already assigned to Dave Lane.");
  });

  it("looks up a phone, and says when the contact or the login is missing", async () => {
    const kit = deps();
    const byPhone = await runClaimLead(
      { businessId: OWN, lead: "4805550111", teammateName: null, actor: actor("owner") },
      kit
    );
    expect(byPhone.ok).toBe(true);
    expect(kit.getContact).toHaveBeenCalledWith(OWN, "+14805550111");
    const eleven = deps({
      getContact: async () => ({ ...PRERANA, display_name: "  " })
    });
    const byEleven = await runClaimLead(
      { businessId: OWN, lead: "14805550111", teammateName: null, actor: actor("owner") },
      eleven
    );
    expect(byEleven.message).toContain("14805550111");

    const missingPhone = deps({ getContact: async () => null });
    const noPhone = await runClaimLead(
      { businessId: OWN, lead: "+14805550999", teammateName: null, actor: actor("owner") },
      missingPhone
    );
    expect(noPhone.message).toContain("couldn't find a contact");

    const unlinked = deps({ resolveSelfId: async () => null, listMembers: async () => [DAVE] });
    const noSelf = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: null,
        actor: actor("staff", { phoneE164: "+19995550000", email: "x@y.z" })
      },
      unlinked
    );
    expect(noSelf.message).toContain("isn't linked");
  });

  it("resolves the caller from a phone when there is no email, and from a role lookup", async () => {
    const kit = deps({
      resolveSelfId: async () => null,
      listMembers: async () => [DAVE]
    });
    const result = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: null,
        actor: actor(null, { email: null, phoneE164: DAVE.phone_e164, role: null })
      },
      kit
    );
    expect(result.ok).toBe(true);
    expect(kit.resolveRole).toHaveBeenCalled();

    const manager = deps({ resolveRole: async () => "manager" });
    const assigned = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: "Gabby",
        actor: actor(null)
      },
      manager
    );
    expect(assigned.ok).toBe(true);
    expect(manager.claim).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeEmployeeId: GABBY.id })
    );
  });

  it("does not assign when the roster or the contact lookup fails, or the claim throws", async () => {
    const rosterDown = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave", actor: actor("owner") },
      deps({ listMembers: async () => { throw new Error("roster down"); } })
    );
    expect(rosterDown.message).toContain("roster down");
    const rosterString = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave", actor: actor("owner") },
      deps({ listMembers: async () => { throw "roster"; } })
    );
    expect(rosterString.message).toContain("error");

    const searchDown = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave", actor: actor("owner") },
      deps({ searchContacts: async () => { throw "search down"; } })
    );
    expect(searchDown.message).toContain("search down");
    const searchError = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave", actor: actor("owner") },
      deps({ searchContacts: async () => { throw new Error("lookup broke"); } })
    );
    expect(searchError.message).toContain("lookup broke");

    const claimDown = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave", actor: actor("owner") },
      deps({ claim: async () => { throw new Error("db down"); } })
    );
    expect(claimDown.message).toContain("db down");
    const claimString = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave", actor: actor("owner") },
      deps({ claim: async () => { throw "claim down"; } })
    );
    expect(claimString.message).toContain("error");

    const notFound = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave", actor: actor("owner") },
      deps({ claim: async () => ({ outcome: "not_found" }) })
    );
    expect(notFound.message).toContain("couldn't find");

    const unnamed = await runClaimLead(
      { businessId: OWN, lead: "Nobody", teammateName: "Dave Lane", actor: actor("owner") },
      deps({ searchContacts: async () => [] })
    );
    expect(unnamed.message).toContain("Nobody");
    const blankName = await runClaimLead(
      { businessId: OWN, lead: "Prerana", teammateName: "Dave Lane", actor: actor("owner") },
      deps({
        searchContacts: async () => [
          { ...PRERANA, customer_e164: "+19995550000", display_name: null },
          PRERANA
        ]
      })
    );
    expect(blankName.ok).toBe(true);
  });

  it("matches the caller by phone when two rows are not a unique phone hit", async () => {
    const kit = deps({
      resolveSelfId: async () => null,
      listMembers: async () => [DAVE, { ...GABBY, phone_e164: DAVE.phone_e164 }]
    });
    const result = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: null,
        actor: actor("staff", { email: null, phoneE164: DAVE.phone_e164 })
      },
      kit
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain("isn't linked");
  });

  it("resolveSelfId errors fall through to the phone", async () => {
    const kit = deps({
      resolveSelfId: async () => {
        throw new Error("member down");
      },
      listMembers: async () => [DAVE]
    });
    const result = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: null,
        actor: actor("owner", { email: "amy@example.com", phoneE164: DAVE.phone_e164 })
      },
      kit
    );
    expect(result.ok).toBe(true);
    expect(kit.claim).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeEmployeeId: DAVE.id })
    );
  });

  it("asks back for David when David Herring also matches, including when David is a teammate", async () => {
    const david = { ...PRERANA, customer_e164: "+14805550301", display_name: "David" };
    const herring = {
      ...PRERANA,
      customer_e164: "+14805550302",
      display_name: "David Herring"
    };
    const kit = deps({
      searchContacts: async () => [david, herring]
    });
    const result = await runClaimLead(
      {
        businessId: OWN,
        lead: "David",
        teammateName: "Dave",
        actor: actor("owner")
      },
      kit
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Which contact?");
    expect(result.message).toContain("David Herring");
    expect(kit.claim).not.toHaveBeenCalled();
  });

  it("does not claim Joanne for Ann, and asks when the name search is capped", async () => {
    const joanne = deps({
      searchContacts: async () => [{ ...PRERANA, display_name: "Joanne" }]
    });
    const ann = await runClaimLead(
      { businessId: OWN, lead: "Ann", teammateName: "Dave Lane", actor: actor("owner") },
      joanne
    );
    expect(ann.message).toContain("couldn't find a contact named Ann");
    expect(joanne.claim).not.toHaveBeenCalled();

    const rows = Array.from({ length: 25 }, (_, i) => ({
      ...PRERANA,
      customer_e164: `+1480555${String(1000 + i)}`,
      display_name: i === 0 ? "David" : `Other ${i}`
    }));
    const capped = deps({
      searchContacts: async () => ({ rows, capped: true })
    });
    const hidden = await runClaimLead(
      { businessId: OWN, lead: "David", teammateName: "Dave Lane", actor: actor("owner") },
      capped
    );
    expect(hidden.message).toContain("several contacts");
    expect(capped.claim).not.toHaveBeenCalled();
  });

  it("lets a manager texting from their roster phone assign a teammate", async () => {
    const io = {
      roleForEmail: vi.fn(async (_businessId: string, email: string) =>
        email === "mgr@example.com" ? ("manager" as const) : null
      ),
      ownerNumbers: vi.fn(async () => [] as string[])
    };
    const kit = deps({
      resolveRole: undefined,
      roleForEmail: io.roleForEmail,
      ownerNumbers: io.ownerNumbers,
      listMembers: async () => [{ ...DAVE, email: "mgr@example.com" }, GABBY, AMY]
    });
    const result = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: "Gabby",
        actor: actor(null, { email: null, phoneE164: DAVE.phone_e164 })
      },
      kit
    );
    expect(result.ok).toBe(true);
    expect(io.roleForEmail).toHaveBeenCalledWith(OWN, "mgr@example.com");
    expect(kit.claim).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeEmployeeId: GABBY.id })
    );

    const fromLogin = deps({
      resolveRole: undefined,
      roleForEmail: async (_businessId, email) =>
        email === "mgr@example.com" ? "manager" : null,
      ownerNumbers: async () => {
        throw new Error("numbers unread");
      }
    });
    const login = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: "Gabby",
        actor: actor(null, { email: "mgr@example.com", phoneE164: null })
      },
      fromLogin
    );
    expect(login.ok).toBe(true);

    const ownerPhone = deps({
      resolveRole: undefined,
      roleForEmail: async () => null,
      ownerNumbers: async () => [AMY.phone_e164],
      listMembers: async () => [AMY, GABBY]
    });
    const owner = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: "Gabby",
        actor: actor(null, { email: "nope@example.com", phoneE164: AMY.phone_e164 })
      },
      ownerPhone
    );
    expect(owner.ok).toBe(true);

    const noEmail = deps({
      resolveRole: undefined,
      resolveSelfId: async () => null,
      roleForEmail: async () => "manager",
      ownerNumbers: async () => [],
      listMembers: async () => [DAVE, GABBY]
    });
    const staffBar = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: "Gabby",
        actor: actor(null, { email: null, phoneE164: DAVE.phone_e164 })
      },
      noEmail
    );
    expect(staffBar.message).toContain("only claim a lead for yourself");

    const twoPhones = deps({
      resolveRole: undefined,
      resolveSelfId: async () => null,
      roleForEmail: async () => null,
      ownerNumbers: async () => [],
      listMembers: async () => [
        DAVE,
        { ...GABBY, phone_e164: DAVE.phone_e164, email: "gabby@example.com" }
      ]
    });
    const ambiguousPhone = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: "Gabby",
        actor: actor(null, { email: null, phoneE164: DAVE.phone_e164 })
      },
      twoPhones
    );
    expect(ambiguousPhone.message).toBe(
      "Your login isn't linked to a team member, so I can't claim this lead for you."
    );
    expect(ambiguousPhone.message).not.toContain("Prerana");

    const noPhone = deps({
      resolveRole: undefined,
      resolveSelfId: async () => null,
      roleForEmail: async () => "manager",
      ownerNumbers: async () => [AMY.phone_e164],
      listMembers: async () => [DAVE]
    });
    const missingPhone = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: null,
        actor: actor(null, { email: null, phoneE164: null })
      },
      noPhone
    );
    expect(missingPhone.message).toContain("isn't linked");

    const emailDown = deps({
      resolveRole: undefined,
      roleForEmail: async () => {
        throw new Error("members down");
      },
      ownerNumbers: async () => {
        throw new Error("numbers down");
      },
      listMembers: async () => [{ ...DAVE, email: "mgr@example.com" }, GABBY]
    });
    const down = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: "Gabby",
        actor: actor(null, { email: "mgr@example.com", phoneE164: DAVE.phone_e164 })
      },
      emailDown
    );
    expect(down.message).toBe(
      "Your login isn't linked to a team member, so I can't claim this lead for you."
    );

    const numbersDown = deps({
      resolveRole: undefined,
      resolveSelfId: async () => null,
      roleForEmail: async (_businessId, email) =>
        email === "mgr@example.com" ? "manager" : null,
      ownerNumbers: async () => {
        throw new Error("numbers down");
      },
      listMembers: async () => [{ ...DAVE, email: "mgr@example.com" }, GABBY]
    });
    const stillManager = await runClaimLead(
      {
        businessId: OWN,
        lead: "Prerana",
        teammateName: "Gabby",
        actor: actor(null, { email: null, phoneE164: DAVE.phone_e164 })
      },
      numbersDown
    );
    expect(stillManager.ok).toBe(true);

    expect(claimTeammateIsOnRoster(null, [])).toBe(true);
    expect(claimTeammateIsOnRoster("The seller", [{ name: "Dave Lane", active: true }])).toBe(
      false
    );
    expect(claimTeammateIsOnRoster("Insurance", [{ name: "Dave Lane", active: true }])).toBe(false);
    expect(claimTeammateIsOnRoster("DAVID", [{ name: "Dave Lane", active: true }])).toBe(true);
    expect(
      claimTeammateIsOnRoster("DAVID", [{ name: "Dave Lane", active: false }])
    ).toBe(false);
  });

  it("does not let common words prefix-match a roster name", () => {
    const roster = [
      { name: "Theo", active: true },
      { name: "Theresa", active: true },
      { name: "Selena", active: true }
    ];
    // "the" shares a 3-letter prefix with Theo and Theresa, "seller" with
    // Selena: without the common-subject guard every one of these would
    // skip the model and try to assign the rest of the sentence.
    expect(claimTeammateIsOnRoster("The seller", roster)).toBe(false);
    expect(claimTeammateIsOnRoster("Seller", roster)).toBe(false);
    expect(claimTeammateIsOnRoster("The insurance company", roster)).toBe(false);
    expect(claimTeammateIsOnRoster("", roster)).toBe(false);
    // A real name next to a common word still matches: the gate refuses
    // only all-common subjects.
    expect(claimTeammateIsOnRoster("Seller Selena", roster)).toBe(true);
    expect(claimTeammateIsOnRoster("The Theo", roster)).toBe(true);
  });
});
