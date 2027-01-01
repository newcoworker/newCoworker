import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseOwnerAssignmentCommand } from "../supabase/functions/_shared/owner_claim_command";
import {
  applyAssignmentRunBookkeeping,
  assignmentLeadPhones,
  assignmentRunLeadPhone,
  handleOwnerAssignment,
  mergeAssignmentRunRows,
  selectAssignmentDetailsRun,
  type AssignmentContact,
  type AssignmentMember,
  type AssignmentRun,
  type AssignmentRunWrite,
  type OwnerAssignmentDeps
} from "../supabase/functions/_shared/owner_assignment";

// Fake values only (555 numbers): the production text that prompted this
// named a real lead and phone, which never belong in a public test.
const FRED_PHONE = "+18705550107";
const AMY_PHONE = "+16025550101";
const DAVE_PHONE = "+16025550102";
const GABBY_PHONE = "+16025550103";

const AMY: AssignmentMember = {
  id: "member-amy",
  name: "Amy Laidlaw",
  phone_e164: AMY_PHONE,
  email: "amy@example.com",
  active: true
};
const DAVE: AssignmentMember = {
  id: "member-dave",
  name: "Dave Lane",
  phone_e164: DAVE_PHONE,
  email: "dave@example.com",
  active: true
};
const GABBY: AssignmentMember = {
  id: "member-gabby",
  name: "Gabrielle Mota",
  phone_e164: GABBY_PHONE,
  email: "gabby@example.com",
  active: true
};

const FRED: AssignmentContact = {
  customer_e164: FRED_PHONE,
  display_name: "Frederick Coleman",
  alias_e164s: [],
  owner_employee_id: null
};

const PARKED_RUN: AssignmentRun = {
  id: "run-parked",
  status: "queued",
  context: {
    vars: {
      lead_name: "Frederick Coleman",
      lead_phone: FRED_PHONE,
      lead_email: "fred@example.com",
      screenshot_path: "biz/run-parked/step-2.jpg"
    },
    trigger: { from: FRED_PHONE }
  },
  routeStep: {
    offerTemplate:
      "New ShowcaseMLS lead: {{vars.lead_name}} {{vars.lead_phone}} {{vars.lead_email}}",
    attachScreenshots: "all"
  }
};

const MULTILINE_TEXT = [
  "Assign this lead to David:",
  "",
  "New ShowcaseMLS Lead!",
  "Name: Frederick Coleman",
  "Phone: (870) 555-0107",
  "Email: fred@example.com"
].join("\n");

function makeDeps(overrides: Partial<OwnerAssignmentDeps> = {}) {
  const calls: string[] = [];
  const deps: OwnerAssignmentDeps = {
    listMembers: vi.fn(async () => [AMY, DAVE, GABBY]),
    senderRole: vi.fn(async () => "owner" as const),
    findContactByPhone: vi.fn(async (phone: string) =>
      phone === FRED_PHONE ? FRED : null
    ),
    searchContacts: vi.fn(async (name: string) => ({
      rows: name.toLowerCase().includes("frederick") ? [FRED] : [],
      capped: false
    })),
    recentTexts: vi.fn(async () => [] as string[]),
    setContactOwner: vi.fn(async () => {
      calls.push("set-owner");
    }),
    leadRuns: vi.fn(async () => [PARKED_RUN]),
    applyBookkeeping: vi.fn(async () => {
      calls.push("bookkeeping");
      return { liveOfferStillLive: false, stampedRoutedRun: true };
    }),
    screenshotUrls: vi.fn(async () => ["https://example.com/shot.jpg"]),
    sendDetails: vi.fn(async () => {
      calls.push("details");
      return true;
    }),
    ...overrides
  };
  return { deps, calls };
}

describe("parseOwnerAssignmentCommand", () => {
  it("parses the multiline forwarded-lead text (teammate David, lead Frederick Coleman)", () => {
    expect(parseOwnerAssignmentCommand(MULTILINE_TEXT)).toEqual({
      lead: "",
      teammate: "David",
      recentLead: true,
      forwardedName: "Frederick Coleman",
      forwardedPhone: FRED_PHONE,
      forwardedText: [
        "New ShowcaseMLS Lead!",
        "Name: Frederick Coleman",
        "Phone: (870) 555-0107",
        "Email: fred@example.com"
      ].join("\n")
    });
  });

  it("parses the single-line forms and keeps the question guard", () => {
    expect(parseOwnerAssignmentCommand("Assign Frederick Coleman to Dave")).toEqual({
      lead: "Frederick Coleman",
      teammate: "Dave",
      forwardedName: null,
      forwardedPhone: null,
      forwardedText: ""
    });
    expect(parseOwnerAssignmentCommand("Please assign this lead to David")).toEqual({
      lead: "",
      teammate: "David",
      recentLead: true,
      forwardedName: null,
      forwardedPhone: null,
      forwardedText: ""
    });
    expect(
      parseOwnerAssignmentCommand("could you assign Frederick Coleman to Dave?")
    ).toMatchObject({ lead: "Frederick Coleman", teammate: "Dave" });
    expect(parseOwnerAssignmentCommand("Assign Frederick Coleman to Dave?")).toBeNull();
    expect(parseOwnerAssignmentCommand("Has Dave claimed Frederick Coleman?")).toBeNull();
    expect(parseOwnerAssignmentCommand("David is claiming Frederick Coleman")).toBeNull();
    expect(parseOwnerAssignmentCommand("thanks, that helps")).toBeNull();
    expect(parseOwnerAssignmentCommand("")).toBeNull();
  });
});

describe("handleOwnerAssignment", () => {
  it("assigns the forwarded lead to Dave Lane and texts him the details with screenshots", async () => {
    const { deps, calls } = makeDeps();
    const outcome = await handleOwnerAssignment(
      { text: MULTILINE_TEXT, senderName: "Amy Laidlaw", senderPhone: AMY_PHONE },
      deps
    );
    expect(outcome).toEqual({
      handled: true,
      kind: "assigned",
      replyText: "Frederick Coleman is assigned to Dave Lane.",
      leadName: "Frederick Coleman",
      assigneeName: "Dave Lane"
    });
    // Phone match wins for the forwarded lead; ownership lands before the
    // details text, and the parked run gets claim bookkeeping (stamp plus
    // offer cancel) so it cannot round-robin later.
    expect(deps.findContactByPhone).toHaveBeenCalledWith(FRED_PHONE);
    expect(deps.setContactOwner).toHaveBeenCalledWith(FRED, DAVE);
    expect(deps.applyBookkeeping).toHaveBeenCalledWith(FRED, DAVE, [PARKED_RUN], false);
    expect(deps.sendDetails).toHaveBeenCalledWith(
      DAVE,
      expect.stringContaining("Frederick Coleman"),
      ["https://example.com/shot.jpg"]
    );
    const detailsText = vi.mocked(deps.sendDetails).mock.calls[0][1];
    expect(detailsText).toContain(FRED_PHONE);
    expect(detailsText).toContain("fred@example.com");
    expect(calls).toEqual(["set-owner", "bookkeeping", "details"]);
  });

  it("resolves a single-line this-lead command from recent messages", async () => {
    const { deps } = makeDeps({
      recentTexts: vi.fn(async () => [
        "New lead alert: Frederick Coleman needs a follow-up.",
        "Lead: Frederick Coleman"
      ])
    });
    const outcome = await handleOwnerAssignment(
      {
        text: "Assign this lead to David",
        senderName: "Amy Laidlaw",
        senderPhone: AMY_PHONE
      },
      deps
    );
    expect(outcome).toMatchObject({
      handled: true,
      kind: "assigned",
      replyText: "Frederick Coleman is assigned to Dave Lane."
    });
    expect(deps.searchContacts).toHaveBeenCalledWith("Frederick Coleman");
  });

  it("asks one clarifying question and assigns nothing when the teammate is ambiguous or missing", async () => {
    const davidHerring: AssignmentMember = {
      id: "member-david-h",
      name: "David Herring",
      phone_e164: "+16025550104",
      email: null,
      active: true
    };
    const ambiguous = makeDeps({
      listMembers: vi.fn(async () => [AMY, DAVE, davidHerring])
    });
    const outcome = await handleOwnerAssignment(
      { text: MULTILINE_TEXT, senderName: "Amy Laidlaw", senderPhone: AMY_PHONE },
      ambiguous.deps
    );
    expect(outcome).toMatchObject({ handled: true, kind: "clarify" });
    if (outcome.handled) expect(outcome.replyText).toContain("Which teammate?");
    expect(ambiguous.deps.setContactOwner).not.toHaveBeenCalled();
    expect(ambiguous.deps.sendDetails).not.toHaveBeenCalled();

    const missing = makeDeps();
    const missingOutcome = await handleOwnerAssignment(
      {
        text: "Assign Frederick Coleman to Priya",
        senderName: "Amy Laidlaw",
        senderPhone: AMY_PHONE
      },
      missing.deps
    );
    expect(missingOutcome).toMatchObject({ handled: true, kind: "clarify" });
    if (missingOutcome.handled) {
      expect(missingOutcome.replyText).toContain("Priya");
    }
    expect(missing.deps.setContactOwner).not.toHaveBeenCalled();
  });

  it("asks one clarifying question and assigns nothing when the lead is ambiguous or missing", async () => {
    const twin: AssignmentContact = {
      customer_e164: "+18705550108",
      display_name: "Frederick Coleman",
      alias_e164s: [],
      owner_employee_id: null
    };
    const ambiguous = makeDeps({
      searchContacts: vi.fn(async () => ({ rows: [FRED, twin], capped: false }))
    });
    const outcome = await handleOwnerAssignment(
      {
        text: "Assign Frederick Coleman to Dave",
        senderName: "Amy Laidlaw",
        senderPhone: AMY_PHONE
      },
      ambiguous.deps
    );
    expect(outcome).toMatchObject({ handled: true, kind: "clarify" });
    expect(ambiguous.deps.setContactOwner).not.toHaveBeenCalled();

    const missing = makeDeps({
      findContactByPhone: vi.fn(async () => null),
      searchContacts: vi.fn(async () => ({ rows: [], capped: false }))
    });
    const missingOutcome = await handleOwnerAssignment(
      { text: MULTILINE_TEXT, senderName: "Amy Laidlaw", senderPhone: AMY_PHONE },
      missing.deps
    );
    expect(missingOutcome).toMatchObject({ handled: true, kind: "clarify" });
    expect(missing.deps.setContactOwner).not.toHaveBeenCalled();
  });

  it("does not assign when a regular member assigns to someone else", async () => {
    const { deps } = makeDeps({
      senderRole: vi.fn(async () => "staff" as const)
    });
    const outcome = await handleOwnerAssignment(
      {
        text: "Assign Frederick Coleman to Dave",
        senderName: "Gabrielle Mota",
        senderPhone: GABBY_PHONE
      },
      deps
    );
    expect(outcome).toMatchObject({ handled: true, kind: "refused" });
    expect(deps.setContactOwner).not.toHaveBeenCalled();
    expect(deps.sendDetails).not.toHaveBeenCalled();
  });

  it("lets a manager assign, and leaves non-assignment texts unhandled", async () => {
    const manager = makeDeps({
      senderRole: vi.fn(async () => "manager" as const)
    });
    const outcome = await handleOwnerAssignment(
      {
        text: "Assign Frederick Coleman to Dave",
        senderName: "Gabrielle Mota",
        senderPhone: GABBY_PHONE
      },
      manager.deps
    );
    expect(outcome).toMatchObject({ handled: true, kind: "assigned" });

    const plain = makeDeps();
    await expect(
      handleOwnerAssignment(
        {
          text: "Can you check on the listing photos?",
          senderName: "Amy Laidlaw",
          senderPhone: AMY_PHONE
        },
        plain.deps
      )
    ).resolves.toEqual({ handled: false });
    expect(plain.deps.listMembers).not.toHaveBeenCalled();
  });
});

describe("parseOwnerAssignmentCommand forwarded fields", () => {
  it("normalizes forwarded phones and rejects unusable ones", () => {
    const withPhone = (phone: string) =>
      parseOwnerAssignmentCommand(`Assign this lead to Dave\nPhone: ${phone}`)
        ?.forwardedPhone;
    expect(withPhone("+1 (870) 555-0107")).toBe(FRED_PHONE);
    expect(withPhone("1-870-555-0107")).toBe(FRED_PHONE);
    expect(withPhone("+44 20 7946 0958")).toBe("+442079460958");
    expect(withPhone("+123")).toBeNull();
    expect(withPhone("28705550107")).toBeNull();
    expect(withPhone("555-0107")).toBeNull();
  });

  it("reads Lead: names, ignores non-names, and skips leading blank lines", () => {
    expect(
      parseOwnerAssignmentCommand(
        "\n\n[SMS from owner] Assign this lead to Dave\nLead: Frederick Coleman"
      )
    ).toMatchObject({ teammate: "Dave", forwardedName: "Frederick Coleman" });
    expect(
      parseOwnerAssignmentCommand("Assign this lead to Dave\nName: the office")
        ?.forwardedName
    ).toBeNull();
    expect(parseOwnerAssignmentCommand("assign the day off to Dave")).toBeNull();
    expect(parseOwnerAssignmentCommand("assign Frederick Coleman to the")).toBeNull();
    expect(parseOwnerAssignmentCommand("assign Frederick Coleman to me")).toMatchObject({
      teammate: null
    });
  });
});

describe("handleOwnerAssignment branches", () => {
  const ownerArgs = {
    text: "Assign Frederick Coleman to Dave",
    senderName: "Amy Laidlaw",
    senderPhone: AMY_PHONE
  };

  it("clarifies on capped, missing, and unknown recent leads", async () => {
    const capped = makeDeps({
      searchContacts: vi.fn(async () => ({ rows: [FRED], capped: true }))
    });
    await expect(handleOwnerAssignment(ownerArgs, capped.deps)).resolves.toMatchObject({
      kind: "clarify",
      replyText: expect.stringContaining("Several contacts match")
    });

    const missingName = makeDeps({
      searchContacts: vi.fn(async () => ({ rows: [], capped: false }))
    });
    await expect(
      handleOwnerAssignment(ownerArgs, missingName.deps)
    ).resolves.toMatchObject({
      kind: "clarify",
      replyText: expect.stringContaining("couldn't find a contact named")
    });

    const phoneOnly = makeDeps({ findContactByPhone: vi.fn(async () => null) });
    await expect(
      handleOwnerAssignment(
        {
          text: "Assign this lead to Dave\nPhone: (870) 555-0107",
          senderName: "Amy Laidlaw",
          senderPhone: AMY_PHONE
        },
        phoneOnly.deps
      )
    ).resolves.toMatchObject({
      kind: "clarify",
      replyText: expect.stringContaining("couldn't find a contact for")
    });

    const nullNames = makeDeps({
      searchContacts: vi.fn(async () => ({
        rows: [{ ...FRED, customer_e164: "+18705550109", display_name: null }, FRED],
        capped: false
      }))
    });
    await expect(
      handleOwnerAssignment(ownerArgs, nullNames.deps)
    ).resolves.toMatchObject({ kind: "assigned" });

    const unknownRecent = makeDeps();
    await expect(
      handleOwnerAssignment(
        { text: "Assign this lead to Dave", senderName: null, senderPhone: AMY_PHONE },
        unknownRecent.deps
      )
    ).resolves.toMatchObject({
      kind: "clarify",
      replyText: expect.stringContaining("Which lead?")
    });
  });

  it("falls back to the forwarded name when the forwarded phone matches nothing", async () => {
    const { deps } = makeDeps({ findContactByPhone: vi.fn(async () => null) });
    await expect(
      handleOwnerAssignment(
        { text: MULTILINE_TEXT, senderName: "Amy Laidlaw", senderPhone: AMY_PHONE },
        deps
      )
    ).resolves.toMatchObject({ kind: "assigned" });
    expect(deps.searchContacts).toHaveBeenCalledWith("Frederick Coleman");

    const nameOnly = makeDeps();
    await expect(
      handleOwnerAssignment(
        {
          text: "Assign this lead to Dave\nName: Frederick Coleman",
          senderName: "Amy Laidlaw",
          senderPhone: AMY_PHONE
        },
        nameOnly.deps
      )
    ).resolves.toMatchObject({ kind: "assigned" });
  });

  it("labels a nameless contact by forwarded name, then by phone", async () => {
    const nameless: AssignmentContact = { ...FRED, display_name: null };
    const byName = makeDeps({ findContactByPhone: vi.fn(async () => nameless) });
    await expect(
      handleOwnerAssignment(
        { text: MULTILINE_TEXT, senderName: "Amy Laidlaw", senderPhone: AMY_PHONE },
        byName.deps
      )
    ).resolves.toMatchObject({
      replyText: "Frederick Coleman is assigned to Dave Lane."
    });

    const byPhone = makeDeps({ findContactByPhone: vi.fn(async () => nameless) });
    await expect(
      handleOwnerAssignment(
        {
          text: "Assign this lead to Dave\nPhone: (870) 555-0107",
          senderName: "Amy Laidlaw",
          senderPhone: AMY_PHONE
        },
        byPhone.deps
      )
    ).resolves.toMatchObject({
      replyText: `${FRED_PHONE} is assigned to Dave Lane.`
    });
  });

  it("reports already-assigned and reassigns with a was note", async () => {
    const already = makeDeps({
      findContactByPhone: vi.fn(async () => ({
        ...FRED,
        owner_employee_id: DAVE.id
      }))
    });
    await expect(
      handleOwnerAssignment(
        { text: MULTILINE_TEXT, senderName: "Amy Laidlaw", senderPhone: AMY_PHONE },
        already.deps
      )
    ).resolves.toMatchObject({
      kind: "already_assigned",
      replyText: "Frederick Coleman is already assigned to Dave Lane."
    });
    expect(already.deps.setContactOwner).not.toHaveBeenCalled();
    // A retry after a partial success still finishes the idempotent
    // bookkeeping (offer cancel, stamp, alert retire inside
    // applyBookkeeping); only the duplicate details text is skipped.
    expect(already.deps.leadRuns).toHaveBeenCalled();
    expect(already.deps.applyBookkeeping).toHaveBeenCalledWith(
      { ...FRED, owner_employee_id: DAVE.id },
      DAVE,
      [PARKED_RUN],
      true
    );
    expect(already.deps.sendDetails).not.toHaveBeenCalled();

    const reassign = makeDeps({
      findContactByPhone: vi.fn(async () => ({
        ...FRED,
        owner_employee_id: GABBY.id
      }))
    });
    await expect(
      handleOwnerAssignment(
        { text: MULTILINE_TEXT, senderName: "Amy Laidlaw", senderPhone: AMY_PHONE },
        reassign.deps
      )
    ).resolves.toMatchObject({
      replyText: "Frederick Coleman is assigned to Dave Lane (was Gabrielle Mota)."
    });

    const ghostOwner = makeDeps({
      findContactByPhone: vi.fn(async () => ({
        ...FRED,
        owner_employee_id: "member-gone"
      }))
    });
    await expect(
      handleOwnerAssignment(
        { text: MULTILINE_TEXT, senderName: "Amy Laidlaw", senderPhone: AMY_PHONE },
        ghostOwner.deps
      )
    ).resolves.toMatchObject({
      replyText: "Frederick Coleman is assigned to Dave Lane."
    });
  });

  it("leaves self-assignment to the claim path and ignores inactive members", async () => {
    const self = makeDeps();
    await expect(
      handleOwnerAssignment(
        {
          text: "Assign Frederick Coleman to Dave Lane",
          senderName: "Dave Lane",
          senderPhone: DAVE_PHONE
        },
        self.deps
      )
    ).resolves.toEqual({ handled: false });

    const toMe = makeDeps();
    await expect(
      handleOwnerAssignment(
        {
          text: "Assign Frederick Coleman to me",
          senderName: "Amy Laidlaw",
          senderPhone: AMY_PHONE
        },
        toMe.deps
      )
    ).resolves.toEqual({ handled: false });

    const inactive = makeDeps({
      listMembers: vi.fn(async () => [AMY, { ...DAVE, active: false }, GABBY])
    });
    await expect(
      handleOwnerAssignment(ownerArgs, inactive.deps)
    ).resolves.toMatchObject({ kind: "clarify" });
  });

  it("assigns when the sender is off-roster or shares a phone with another row", async () => {
    const offRoster = makeDeps();
    await expect(
      handleOwnerAssignment(
        { ...ownerArgs, senderPhone: "+16025550199" },
        offRoster.deps
      )
    ).resolves.toMatchObject({ kind: "assigned" });

    const shared = makeDeps({
      listMembers: vi.fn(async () => [
        AMY,
        DAVE,
        { ...GABBY, phone_e164: DAVE_PHONE }
      ])
    });
    await expect(
      handleOwnerAssignment(
        {
          text: "Assign Frederick Coleman to Dave",
          senderName: "Dave Lane",
          senderPhone: DAVE_PHONE
        },
        shared.deps
      )
    ).resolves.toMatchObject({ kind: "assigned" });
  });

  it("clarifies instead of falling through when reads or the owner write fail", async () => {
    const readFail = makeDeps({
      listMembers: vi.fn(async () => {
        throw new Error("db down");
      })
    });
    await expect(
      handleOwnerAssignment(ownerArgs, readFail.deps)
    ).resolves.toMatchObject({
      kind: "clarify",
      replyText: expect.stringContaining("Try again")
    });

    const writeFail = makeDeps({
      setContactOwner: vi.fn(async () => {
        throw new Error("db down");
      })
    });
    await expect(
      handleOwnerAssignment(ownerArgs, writeFail.deps)
    ).resolves.toMatchObject({ kind: "clarify" });
    expect(writeFail.deps.sendDetails).not.toHaveBeenCalled();
  });

  it("still confirms when bookkeeping, screenshots, or the details text fail", async () => {
    const { deps } = makeDeps({
      leadRuns: vi.fn(async () => {
        throw new Error("db down");
      }),
      applyBookkeeping: vi.fn(async () => {
        throw new Error("db down");
      }),
      sendDetails: vi.fn(async () => false)
    });
    await expect(handleOwnerAssignment(ownerArgs, deps)).resolves.toMatchObject({
      kind: "assigned",
      replyText: expect.stringContaining("couldn't text Dave Lane the details")
    });

    const shotFail = makeDeps({
      screenshotUrls: vi.fn(async () => {
        throw new Error("storage down");
      }),
      sendDetails: vi.fn(async () => {
        throw new Error("telnyx down");
      })
    });
    await expect(
      handleOwnerAssignment(ownerArgs, shotFail.deps)
    ).resolves.toMatchObject({
      kind: "assigned",
      replyText: expect.stringContaining("couldn't text Dave Lane the details")
    });
    expect(shotFail.deps.sendDetails).toHaveBeenCalledWith(
      DAVE,
      expect.any(String),
      []
    );
  });

  it("notes a phoneless assignee without sending details", async () => {
    const { deps } = makeDeps({
      listMembers: vi.fn(async () => [AMY, { ...DAVE, phone_e164: " " }, GABBY])
    });
    await expect(handleOwnerAssignment(ownerArgs, deps)).resolves.toMatchObject({
      kind: "assigned",
      replyText: expect.stringContaining("no phone on file")
    });
    expect(deps.sendDetails).not.toHaveBeenCalled();
  });

  it("composes details from vars and the forwarded block without a template", async () => {
    const run: AssignmentRun = {
      id: "run-vars",
      status: "queued",
      context: {
        vars: {
          lead_name: "Frederick Coleman",
          lead_phone: FRED_PHONE,
          email: "fred@example.com",
          address: "1 Main St",
          source: "ShowcaseMLS",
          message: "Wants a tour Saturday",
          lead_email: 42
        }
      },
      routeStep: null
    };
    const { deps } = makeDeps({ leadRuns: vi.fn(async () => [run]) });
    await handleOwnerAssignment(
      { text: MULTILINE_TEXT, senderName: null, senderPhone: AMY_PHONE },
      deps
    );
    const text = vi.mocked(deps.sendDetails).mock.calls[0][1];
    expect(text).toContain("assigned to you by the owner");
    expect(text).toContain("Name: Frederick Coleman");
    expect(text).toContain(`Phone: ${FRED_PHONE}`);
    expect(text).toContain("Email: fred@example.com");
    expect(text).toContain("Address: 1 Main St");
    expect(text).toContain("Source: ShowcaseMLS");
    expect(text).toContain("Notes: Wants a tour Saturday");
    expect(text).toContain("Forwarded lead details:");
  });

  it("composes details when there is no run, no context, or an empty template", async () => {
    const noRun = makeDeps({ leadRuns: vi.fn(async () => []) });
    await handleOwnerAssignment(ownerArgs, noRun.deps);
    expect(vi.mocked(noRun.deps.sendDetails).mock.calls[0][1]).toContain(
      "Name: Frederick Coleman"
    );
    expect(vi.mocked(noRun.deps.sendDetails).mock.calls[0][2]).toEqual([]);

    const emptyTemplate: AssignmentRun = {
      id: "run-empty",
      status: "done",
      context: { vars: "not-an-object" },
      routeStep: { offerTemplate: "{{vars.missing}}" }
    };
    const empty = makeDeps({ leadRuns: vi.fn(async () => [emptyTemplate]) });
    await handleOwnerAssignment(ownerArgs, empty.deps);
    expect(vi.mocked(empty.deps.sendDetails).mock.calls[0][1]).toContain(
      `Phone: ${FRED_PHONE}`
    );

    const nullContext: AssignmentRun = {
      id: "run-null",
      status: "done",
      context: null,
      routeStep: { offerTemplate: "   " }
    };
    const nullRun = makeDeps({ leadRuns: vi.fn(async () => [nullContext]) });
    await handleOwnerAssignment(ownerArgs, nullRun.deps);
    expect(vi.mocked(nullRun.deps.sendDetails).mock.calls[0][1]).toContain(
      "Name: Frederick Coleman"
    );
  });
});

describe("telnyx-sms-inbound assignment intercept wiring", () => {
  it("runs before the staff reply gate and the owner reply relay, ungated by staff replies", () => {
    const src = readFileSync(
      join(__dirname, "../supabase/functions/telnyx-sms-inbound/index.ts"),
      "utf8"
    );
    const interceptAt = src.indexOf("tryOwnerAssignment");
    const relayAt = src.indexOf("const tryOwnerReplyRelay");
    const gateAt = src.search(/reply:\s*staffReplyEnabled/);
    expect(interceptAt).toBeGreaterThan(0);
    expect(relayAt).toBeGreaterThan(0);
    expect(gateAt).toBeGreaterThan(0);
    // The intercept is defined and invoked ahead of the relay and ahead of
    // the normal-path gate that suppresses replies when staff replies are
    // off, so an assignment text is never relayed to a customer and never
    // swallowed by assistant_reply_enabled=false.
    expect(src.indexOf("await tryOwnerAssignment()")).toBeLessThan(gateAt);
    expect(src.indexOf("await tryOwnerAssignment()")).toBeLessThan(
      src.indexOf("await tryOwnerReplyRelay()")
    );
    expect(relayAt).toBeGreaterThan(interceptAt);
    // The recent-texts context read routes sms_outbound_log to the
    // tenant box for a vps tenant; central is the supabase-mode copy.
    expect(src).toContain("edgeIsVpsReadMode(supabase, businessId)");
    expect(src).toContain('table: "sms_outbound_log"');
  });

  it("wires the round 3 read-error, live-offer scan, and CAS checks", () => {
    const src = readFileSync(
      join(__dirname, "../supabase/functions/telnyx-sms-inbound/index.ts"),
      "utf8"
    );
    // Role lookup read errors throw into the clarify path, never staff.
    expect(src).toContain("sender role business read:");
    expect(src).toContain("sender role membership read:");
    // Inbound context read errors throw like the outbound log read.
    expect(src).toContain("recent inbound texts:");
    // Live offers are queried directly by status and phone, in addition
    // to the recent window, and merged with normalized phone matching.
    expect(src).toContain('.in("status", ["awaiting_agent", "queued"])');
    expect(src).toContain("mergeAssignmentRunRows(");
    expect(src).toContain("assignmentLeadPhones(contact)");
    expect(src).toContain("lead_phone.ilike.");
    // The route step is attached per run, not only to the newest run.
    expect(src).toContain("routeStep: routeSteps.get(");
    // A bookkeeping write counts only when the CAS matched a row, and a
    // lost race re-reads the run once before reporting.
    expect(src).toContain("applyAssignmentRunBookkeeping(");
    expect(src).toContain("rereadRun:");
    // An already-assigned retry does not fire owner_assigned again.
    expect(src).toContain("if (!alreadyAssigned)");
  });
});

describe("assignment run phone matching", () => {
  it("normalizes contact phones and aliases to deduped E.164", () => {
    expect(
      assignmentLeadPhones({
        ...FRED,
        customer_e164: "(870) 555-0107",
        alias_e164s: ["8705550107", "+44 20 7946 0958", "not a phone", ""]
      })
    ).toEqual([FRED_PHONE, "+442079460958"]);
    expect(assignmentLeadPhones({ ...FRED, alias_e164s: null })).toEqual([
      FRED_PHONE
    ]);
    expect(
      assignmentLeadPhones({ ...FRED, customer_e164: "junk", alias_e164s: [] })
    ).toEqual([]);
  });

  it("normalizes vars.lead_phone and trigger.from before matching", () => {
    expect(
      assignmentRunLeadPhone({ vars: { lead_phone: "(870) 555-0107" } })
    ).toBe(FRED_PHONE);
    expect(
      assignmentRunLeadPhone({ vars: { lead_phone: "1-870-555-0107" } })
    ).toBe(FRED_PHONE);
    // A parseable lead_phone naming someone else wins over trigger.from:
    // ownership never binds to the sender of a text about another lead.
    expect(
      assignmentRunLeadPhone({
        vars: { lead_phone: "(870) 555-0199" },
        trigger: { from: FRED_PHONE }
      })
    ).toBe("+18705550199");
    // An unusable lead_phone falls back to a formatted trigger.from.
    expect(
      assignmentRunLeadPhone({
        vars: { lead_phone: "unknown" },
        trigger: { from: "870.555.0107" }
      })
    ).toBe(FRED_PHONE);
    expect(assignmentRunLeadPhone({ trigger: { from: FRED_PHONE } })).toBe(
      FRED_PHONE
    );
    expect(assignmentRunLeadPhone(null)).toBeNull();
    expect(
      assignmentRunLeadPhone({ vars: "nope", trigger: { from: 42 } })
    ).toBeNull();
    expect(assignmentRunLeadPhone({ vars: { lead_phone: 42 } })).toBeNull();
    expect(assignmentRunLeadPhone({ vars: {}, trigger: "nope" })).toBeNull();
  });

  it("merges the recent window with the live-offer scan, deduped and sorted", () => {
    const row = (
      id: string,
      updatedAt: string | null,
      context: Record<string, unknown>
    ) => ({ id, status: "queued", context, revision: 1, flow_id: "f", updated_at: updatedAt });
    const recent = [
      row("run-new", "2027-01-01T03:00:00Z", { vars: { lead_phone: FRED_PHONE } }),
      row("run-mid", "2027-01-01T02:00:00Z", {
        vars: { lead_phone: "(870) 555-0107" }
      }),
      row("run-other", "2027-01-01T02:30:00Z", {
        vars: { lead_phone: "+18705550199" },
        trigger: { from: FRED_PHONE }
      })
    ];
    const live = [
      row("run-new", "2027-01-01T03:00:00Z", { vars: { lead_phone: FRED_PHONE } }),
      row("run-live-old", "2026-12-31T00:00:00Z", {
        trigger: { from: "870 555 0107" }
      }),
      row("run-no-date", null, { vars: { lead_phone: FRED_PHONE } })
    ];
    expect(
      mergeAssignmentRunRows(recent, live, [FRED_PHONE]).map((r) => r.id)
    ).toEqual(["run-new", "run-mid", "run-live-old", "run-no-date"]);
  });
});

function routedRun(
  id: string,
  status: string,
  routing: Record<string, unknown> | null,
  extra: Partial<AssignmentRun> = {}
): AssignmentRun {
  return {
    id,
    status,
    context: {
      vars: { lead_name: "Frederick Coleman", lead_phone: FRED_PHONE },
      ...(routing ? { routing } : {})
    },
    routeStep: null,
    revision: 1,
    ...extra
  };
}

describe("selectAssignmentDetailsRun", () => {
  it("prefers the live routed run over a newer unrouted or cadence run", () => {
    const cadence = routedRun(
      "run-cadence",
      "awaiting_agent",
      { offered: GABBY_PHONE },
      {
        context: {
          vars: { lead_phone: FRED_PHONE },
          trigger: { channel: "tag_changed", tag: "Needs Follow Up" },
          routing: { offered: GABBY_PHONE }
        }
      }
    );
    const unrouted = routedRun("run-unrouted", "queued", null, {
      routeStep: { offerTemplate: "wrong template" }
    });
    const live = routedRun("run-live", "awaiting_agent", {
      offered: GABBY_PHONE
    });
    expect(selectAssignmentDetailsRun([cadence, unrouted, live])?.id).toBe(
      "run-live"
    );
    const broadcast = routedRun("run-broadcast", "queued", {
      offered_all: [GABBY_PHONE]
    });
    expect(selectAssignmentDetailsRun([unrouted, broadcast])?.id).toBe(
      "run-broadcast"
    );
    const deadline = routedRun("run-deadline", "queued", {
      offer_deadline_ms: 123
    });
    expect(selectAssignmentDetailsRun([unrouted, deadline])?.id).toBe(
      "run-deadline"
    );
  });

  it("falls back to the newest routed, then route-step, then newest run", () => {
    const routed = routedRun("run-routed", "done", {
      claimed_by: GABBY_PHONE
    });
    const parked = routedRun("run-parked", "queued", null, {
      routeStep: { offerTemplate: "parked template" }
    });
    const plain = routedRun("run-plain", "done", null);
    expect(selectAssignmentDetailsRun([parked, routed])?.id).toBe("run-routed");
    expect(selectAssignmentDetailsRun([plain, parked])?.id).toBe("run-parked");
    expect(selectAssignmentDetailsRun([plain])?.id).toBe("run-plain");
    expect(selectAssignmentDetailsRun([])).toBeNull();
    // Offer fields on a terminal run are not a live offer.
    const terminalOffer = routedRun("run-terminal", "done", {
      offered: GABBY_PHONE
    });
    const live = routedRun("run-live", "awaiting_agent", {
      offered: GABBY_PHONE
    });
    expect(selectAssignmentDetailsRun([terminalOffer, live])?.id).toBe(
      "run-live"
    );
  });

  it("never supplies details from a cadence run in any fallback", () => {
    const cadenceContext = {
      vars: { lead_name: "Cadence Lead", lead_phone: FRED_PHONE },
      trigger: { channel: "tag_changed", tag: "Needs Follow Up" }
    };
    const cadenceParked = routedRun("run-cadence-parked", "queued", null, {
      context: cadenceContext,
      routeStep: { offerTemplate: "cadence template" }
    });
    const cadencePlain = routedRun("run-cadence-plain", "done", null, {
      context: cadenceContext
    });
    const plain = routedRun("run-plain", "done", null);
    expect(selectAssignmentDetailsRun([cadenceParked, plain])?.id).toBe(
      "run-plain"
    );
    expect(selectAssignmentDetailsRun([cadencePlain, plain])?.id).toBe(
      "run-plain"
    );
    expect(selectAssignmentDetailsRun([cadenceParked])).toBeNull();
    expect(selectAssignmentDetailsRun([cadencePlain])).toBeNull();
  });

  it("texts the assignee the routed run details and screenshots", async () => {
    const newer = routedRun("run-newer", "queued", null, {
      context: {
        vars: { lead_name: "Someone Else", lead_phone: FRED_PHONE }
      },
      routeStep: { offerTemplate: "WRONG {{vars.lead_name}}" }
    });
    const routed = routedRun(
      "run-routed",
      "awaiting_agent",
      { offered: GABBY_PHONE },
      { routeStep: { offerTemplate: "RIGHT {{vars.lead_name}}" } }
    );
    const { deps } = makeDeps({
      leadRuns: vi.fn(async () => [newer, routed])
    });
    await handleOwnerAssignment(
      {
        text: "Assign Frederick Coleman to Dave",
        senderName: "Amy Laidlaw",
        senderPhone: AMY_PHONE
      },
      deps
    );
    expect(deps.screenshotUrls).toHaveBeenCalledWith(routed);
    const text = vi.mocked(deps.sendDetails).mock.calls[0][1];
    expect(text).toContain("RIGHT Frederick Coleman");
    expect(text).not.toContain("WRONG");
  });
});

describe("applyAssignmentRunBookkeeping", () => {
  const NOW = 1_800_000_000_000;
  function makeIo(
    writeResults: boolean[],
    reread: AssignmentRun | null = null
  ) {
    const writes: AssignmentRunWrite[] = [];
    let writeIndex = 0;
    const io = {
      writeRun: vi.fn(async (write: AssignmentRunWrite) => {
        writes.push(write);
        return writeResults[writeIndex++] ?? false;
      }),
      rereadRun: vi.fn(async () => reread)
    };
    return { io, writes };
  }
  const runBookkeeping = (
    runs: AssignmentRun[],
    io: ReturnType<typeof makeIo>["io"]
  ) =>
    applyAssignmentRunBookkeeping({ runs, member: DAVE, nowMs: NOW, io });

  it("cancels every live offer and stamps the assignee claim", async () => {
    const live = routedRun("run-live", "awaiting_agent", {
      offered: GABBY_PHONE,
      offered_name: "Gabrielle Mota",
      offer_deadline_ms: NOW + 1000,
      tried: [GABBY_PHONE]
    });
    const olderLive = routedRun("run-older-live", "queued", {
      offered_all: [GABBY_PHONE],
      offered_names: { [GABBY_PHONE]: "Gabrielle Mota" }
    });
    const { io, writes } = makeIo([true, true]);
    await expect(runBookkeeping([live, olderLive], io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: true
    });
    expect(writes.map((w) => [w.run.id, w.cancelOffer])).toEqual([
      ["run-live", true],
      ["run-older-live", true]
    ]);
    expect(writes[0].routing).toMatchObject({
      claimed_by: DAVE_PHONE,
      claimed_name: "Dave Lane",
      claimed_at_ms: NOW,
      tried: [GABBY_PHONE]
    });
    expect(writes[0].routing.offered).toBeUndefined();
    expect(writes[0].routing.offer_deadline_ms).toBeUndefined();
    expect(writes[1].routing.offered_all).toBeUndefined();
    expect(writes[1].routing.offered_names).toBeUndefined();
  });

  it("re-reads once and retries a lost cancel race with the fresh row", async () => {
    const live = routedRun("run-live", "awaiting_agent", {
      offered: GABBY_PHONE
    });
    const fresh = routedRun(
      "run-live",
      "awaiting_agent",
      { offered: AMY_PHONE },
      { revision: 2 }
    );
    const { io, writes } = makeIo([false, true], fresh);
    await expect(runBookkeeping([live], io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: true
    });
    expect(io.rereadRun).toHaveBeenCalledTimes(1);
    expect(io.rereadRun).toHaveBeenCalledWith("run-live");
    expect(writes[1].run.revision).toBe(2);
  });

  it("reports a still-live offer when the cancel never lands", async () => {
    const live = routedRun("run-live", "awaiting_agent", {
      offered: GABBY_PHONE
    });
    const fresh = routedRun("run-live", "awaiting_agent", {
      offered: GABBY_PHONE
    });
    const older = routedRun("run-older", "done", {});
    const { io, writes } = makeIo([false, false, true], fresh);
    await expect(runBookkeeping([live, older], io)).resolves.toEqual({
      liveOfferStillLive: true,
      stampedRoutedRun: true
    });
    // The failed cancel does not count as stamped, so the older routed
    // run still gets the claim stamp.
    expect(writes.map((w) => [w.run.id, w.cancelOffer])).toEqual([
      ["run-live", true],
      ["run-live", true],
      ["run-older", false]
    ]);

    const alone = makeIo([false], null);
    await expect(runBookkeeping([live], alone.io)).resolves.toEqual({
      liveOfferStillLive: true,
      stampedRoutedRun: false
    });
    expect(alone.io.rereadRun).toHaveBeenCalledTimes(1);
  });

  it("treats a re-read settled offer as done and a foreign claim as a stop", async () => {
    const live = routedRun("run-live", "awaiting_agent", {
      offered: GABBY_PHONE
    });
    const older = routedRun("run-older", "done", {});
    const settled = routedRun("run-live", "canceled", {
      claimed_by: DAVE_PHONE,
      claimed_at_ms: NOW
    });
    const settledIo = makeIo([false], settled);
    await expect(
      runBookkeeping([live, older], settledIo.io)
    ).resolves.toEqual({ liveOfferStillLive: false, stampedRoutedRun: true });
    expect(settledIo.writes).toHaveLength(1);

    const foreign = routedRun("run-live", "done", {
      claimed_by: GABBY_PHONE,
      claimed_at_ms: NOW
    });
    const foreignIo = makeIo([false], foreign);
    await expect(
      runBookkeeping([live, older], foreignIo.io)
    ).resolves.toEqual({ liveOfferStillLive: false, stampedRoutedRun: false });
    expect(foreignIo.writes).toHaveLength(1);

    const foreignLive = routedRun("run-live", "awaiting_agent", {
      offered: GABBY_PHONE,
      claimed_by: GABBY_PHONE
    });
    const foreignLiveIo = makeIo([false, false], foreignLive);
    await expect(
      runBookkeeping([live, older], foreignLiveIo.io)
    ).resolves.toEqual({ liveOfferStillLive: true, stampedRoutedRun: false });
    expect(foreignLiveIo.writes).toHaveLength(2);
  });

  it("never stamps an older run after a foreign claim on the newest routed run", async () => {
    const newest = routedRun("run-newest", "done", {
      claimed_by: GABBY_PHONE,
      claimed_at_ms: NOW
    });
    const older = routedRun("run-older", "done", {});
    const { io, writes } = makeIo([]);
    await expect(runBookkeeping([newest, older], io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: false
    });
    expect(writes).toHaveLength(0);
  });

  it("stamps the newest unclaimed routed run once", async () => {
    const newest = routedRun("run-newest", "done", { tried: [GABBY_PHONE] });
    const older = routedRun("run-older", "done", {});
    const { io, writes } = makeIo([true]);
    await expect(runBookkeeping([newest, older], io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: true
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ cancelOffer: false });
    expect(writes[0].routing).toMatchObject({
      claimed_by: DAVE_PHONE,
      tried: [GABBY_PHONE]
    });
  });

  it("re-reads once on a lost stamp race and honors the fresh state", async () => {
    const run = routedRun("run-1", "done", {});
    const older = routedRun("run-older", "done", {});

    const retry = makeIo(
      [false, true],
      routedRun("run-1", "done", {}, { revision: 3 })
    );
    await expect(runBookkeeping([run, older], retry.io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: true
    });
    expect(retry.writes[1].run.revision).toBe(3);

    const foreign = makeIo(
      [false],
      routedRun("run-1", "done", { claimed_by: GABBY_PHONE })
    );
    await expect(runBookkeeping([run, older], foreign.io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: false
    });
    expect(foreign.writes).toHaveLength(1);

    const selfStamped = makeIo(
      [false],
      routedRun("run-1", "done", {
        claimed_by: DAVE_PHONE,
        claimed_at_ms: NOW
      })
    );
    await expect(
      runBookkeeping([run, older], selfStamped.io)
    ).resolves.toEqual({ liveOfferStillLive: false, stampedRoutedRun: true });
    expect(selfStamped.writes).toHaveLength(1);

    const selfUnstamped = makeIo(
      [false, false, true],
      routedRun("run-1", "done", { claimed_by: DAVE_PHONE })
    );
    await expect(
      runBookkeeping([run, older], selfUnstamped.io)
    ).resolves.toEqual({ liveOfferStillLive: false, stampedRoutedRun: true });
    expect(selfUnstamped.writes.map((w) => w.run.id)).toEqual([
      "run-1",
      "run-1",
      "run-older"
    ]);

    const gone = makeIo([false], null);
    await expect(runBookkeeping([run], gone.io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: false
    });

    const routingGone = makeIo([false], routedRun("run-1", "done", null));
    await expect(runBookkeeping([run], routingGone.io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: false
    });
    expect(routingGone.writes).toHaveLength(1);
  });

  it("cancels a live offer that appears on the stamp retry fresh row", async () => {
    const run = routedRun("run-1", "done", {});
    const freshLive = routedRun(
      "run-1",
      "awaiting_agent",
      { offered: GABBY_PHONE, offer_deadline_ms: NOW + 1000 },
      { revision: 2 }
    );
    const landed = makeIo([false, true], freshLive);
    await expect(runBookkeeping([run], landed.io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: true
    });
    expect(landed.writes.map((w) => w.cancelOffer)).toEqual([false, true]);
    expect(landed.writes[1].routing.offered).toBeUndefined();
    expect(landed.writes[1].routing.offer_deadline_ms).toBeUndefined();

    const older = routedRun("run-older", "done", {});
    const failed = makeIo([false, false, true], freshLive);
    await expect(runBookkeeping([run, older], failed.io)).resolves.toEqual({
      liveOfferStillLive: true,
      stampedRoutedRun: true
    });
    expect(failed.writes.map((w) => [w.run.id, w.cancelOffer])).toEqual([
      ["run-1", false],
      ["run-1", true],
      ["run-older", false]
    ]);

    const foreignLive = routedRun("run-1", "awaiting_agent", {
      offered: GABBY_PHONE,
      claimed_by: GABBY_PHONE
    });
    const foreign = makeIo([false, true], foreignLive);
    await expect(runBookkeeping([run], foreign.io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: true
    });
    expect(foreign.writes.map((w) => w.cancelOffer)).toEqual([false, true]);
  });

  it("is idempotent for an assignee claim and skips unrouted and cadence offers", async () => {
    const claimed = routedRun("run-claimed", "done", {
      claimed_by: DAVE_PHONE,
      claimed_at_ms: NOW - 1000
    });
    const claimedIo = makeIo([]);
    await expect(runBookkeeping([claimed], claimedIo.io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: true
    });
    expect(claimedIo.writes).toHaveLength(0);

    const legacy = routedRun("run-legacy", "done", {
      claimed_by: DAVE_PHONE
    });
    const legacyIo = makeIo([true]);
    await expect(runBookkeeping([legacy], legacyIo.io)).resolves.toEqual({
      liveOfferStillLive: false,
      stampedRoutedRun: true
    });
    expect(legacyIo.writes[0].routing.claimed_at_ms).toBe(NOW);

    const unrouted = routedRun("run-unrouted", "queued", null);
    const noContext: AssignmentRun = {
      id: "run-no-context",
      status: "queued",
      context: null,
      routeStep: null
    };
    const routingArray = routedRun("run-array", "queued", null, {
      context: { routing: ["nope"] }
    });
    const cadenceForeign = routedRun("run-cadence", "awaiting_agent", null, {
      context: {
        trigger: { channel: "tag_changed", tag: "needs follow up" },
        routing: { offered: GABBY_PHONE, claimed_by: AMY_PHONE }
      }
    });
    const lead = routedRun("run-lead", "done", {});
    const mixed = makeIo([true]);
    await expect(
      runBookkeeping(
        [unrouted, noContext, routingArray, cadenceForeign, lead],
        mixed.io
      )
    ).resolves.toEqual({ liveOfferStillLive: false, stampedRoutedRun: true });
    // The cadence offer is not cancelled and its foreign claim does not
    // block stamping the routed lead run.
    expect(mixed.writes.map((w) => w.run.id)).toEqual(["run-lead"]);

    const cadence = routedRun("run-cadence-2", "awaiting_agent", null, {
      context: {
        trigger: { channel: "tag_changed", tag: "needs follow up" },
        routing: { offered: GABBY_PHONE }
      }
    });
    const cadenceIo = makeIo([true]);
    await runBookkeeping([cadence], cadenceIo.io);
    expect(cadenceIo.writes[0].cancelOffer).toBe(false);

    const emptyOffer = routedRun("run-empty-offer", "awaiting_agent", {
      offered: "",
      offered_all: []
    });
    const emptyIo = makeIo([true]);
    await runBookkeeping([emptyOffer], emptyIo.io);
    expect(emptyIo.writes[0].cancelOffer).toBe(false);
  });
});

describe("handleOwnerAssignment round 3 outcomes", () => {
  const ownerArgs = {
    text: "Assign Frederick Coleman to Dave",
    senderName: "Amy Laidlaw",
    senderPhone: AMY_PHONE
  };

  it("warns the sender when a claim offer is still live after assigning", async () => {
    const { deps } = makeDeps({
      applyBookkeeping: vi.fn(async () => ({
        liveOfferStillLive: true,
        stampedRoutedRun: false
      }))
    });
    const outcome = await handleOwnerAssignment(ownerArgs, deps);
    expect(outcome).toMatchObject({ handled: true, kind: "assigned" });
    if (outcome.handled) {
      expect(outcome.replyText).toContain("assigned to Dave Lane");
      expect(outcome.replyText).toContain("still live");
    }
    expect(deps.sendDetails).toHaveBeenCalled();
  });

  it("warns on an already-assigned retry whose offer is still live", async () => {
    const { deps } = makeDeps({
      findContactByPhone: vi.fn(async () => ({
        ...FRED,
        owner_employee_id: DAVE.id
      })),
      applyBookkeeping: vi.fn(async () => ({
        liveOfferStillLive: true,
        stampedRoutedRun: false
      }))
    });
    const outcome = await handleOwnerAssignment(
      { text: MULTILINE_TEXT, senderName: "Amy Laidlaw", senderPhone: AMY_PHONE },
      deps
    );
    expect(outcome).toMatchObject({ handled: true, kind: "already_assigned" });
    if (outcome.handled) expect(outcome.replyText).toContain("still live");
    expect(deps.applyBookkeeping).toHaveBeenCalled();
    expect(deps.sendDetails).not.toHaveBeenCalled();
  });

  it("warns instead of a clean confirmation when leadRuns throws", async () => {
    const { deps } = makeDeps({
      leadRuns: vi.fn(async () => {
        throw new Error("lead runs read: db down");
      })
    });
    const outcome = await handleOwnerAssignment(ownerArgs, deps);
    expect(outcome).toMatchObject({ handled: true, kind: "assigned" });
    if (outcome.handled) {
      expect(outcome.replyText).toContain("assigned to Dave Lane");
      expect(outcome.replyText).toContain("could not be checked");
      expect(outcome.replyText).toContain("Text the assignment again");
    }
    expect(deps.setContactOwner).toHaveBeenCalled();
    expect(deps.sendDetails).toHaveBeenCalled();

    const retry = makeDeps({
      findContactByPhone: vi.fn(async () => ({
        ...FRED,
        owner_employee_id: DAVE.id
      })),
      leadRuns: vi.fn(async () => {
        throw new Error("lead runs read: db down");
      })
    });
    const retryOutcome = await handleOwnerAssignment(
      { text: MULTILINE_TEXT, senderName: "Amy Laidlaw", senderPhone: AMY_PHONE },
      retry.deps
    );
    expect(retryOutcome).toMatchObject({
      handled: true,
      kind: "already_assigned"
    });
    if (retryOutcome.handled) {
      expect(retryOutcome.replyText).toContain("could not be checked");
    }
  });

  it("asks the sender to try again when the role or context read fails", async () => {
    const roleFail = makeDeps({
      senderRole: vi.fn(async () => {
        throw new Error("sender role business read: db down");
      })
    });
    await expect(
      handleOwnerAssignment(ownerArgs, roleFail.deps)
    ).resolves.toMatchObject({
      kind: "clarify",
      replyText: expect.stringContaining("Try again")
    });
    expect(roleFail.deps.setContactOwner).not.toHaveBeenCalled();

    const contextFail = makeDeps({
      recentTexts: vi.fn(async () => {
        throw new Error("recent inbound texts: db down");
      })
    });
    await expect(
      handleOwnerAssignment(
        { text: "Assign this lead to Dave", senderName: "Amy Laidlaw", senderPhone: AMY_PHONE },
        contextFail.deps
      )
    ).resolves.toMatchObject({
      kind: "clarify",
      replyText: expect.stringContaining("Try again")
    });
    expect(contextFail.deps.setContactOwner).not.toHaveBeenCalled();
  });
});
