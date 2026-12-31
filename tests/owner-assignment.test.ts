import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseOwnerAssignmentCommand } from "../supabase/functions/_shared/owner_claim_command";
import {
  handleOwnerAssignment,
  type AssignmentContact,
  type AssignmentMember,
  type AssignmentRun,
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
    expect(deps.applyBookkeeping).toHaveBeenCalledWith(FRED, DAVE, [PARKED_RUN]);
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
    const gateAt = src.indexOf("reply: staffReplyEnabled");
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
});
