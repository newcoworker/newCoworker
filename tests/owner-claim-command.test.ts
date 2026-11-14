import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  leadNameFromContext,
  parseOwnerClaimCommand
} from "../supabase/functions/_shared/owner_claim_command";
import { resumeStaffParkedWait } from "../supabase/functions/_shared/ai_flows/staff_wait_answer";

describe("parseOwnerClaimCommand", () => {
  it("parses the three owner sentences, including a trailing lead and a reason", () => {
    expect(parseOwnerClaimCommand("DAVID is claiming Prerana")).toEqual({
      lead: "Prerana",
      teammate: "DAVID"
    });
    expect(parseOwnerClaimCommand("I'm claiming Anthony R")).toEqual({
      lead: "Anthony R",
      teammate: null
    });
    expect(parseOwnerClaimCommand("I am claiming Anthony R")).toEqual({
      lead: "Anthony R",
      teammate: null
    });
    expect(
      parseOwnerClaimCommand("I'm claiming Anthony R as I already spoke with him. Thanks.")
    ).toEqual({ lead: "Anthony R", teammate: null });
    expect(
      parseOwnerClaimCommand("David Lane will be claiming France Chester Brown Lead.")
    ).toEqual({ lead: "France Chester Brown", teammate: "David Lane" });
    expect(parseOwnerClaimCommand("[SMS from owner] DAVID is claiming Prerana")).toEqual({
      lead: "Prerana",
      teammate: "DAVID"
    });
  });

  it("treats 'I will be claiming' as the speaker, and ignores other sentences", () => {
    expect(parseOwnerClaimCommand("I will be claiming Prerana")).toEqual({
      lead: "Prerana",
      teammate: null
    });
    expect(parseOwnerClaimCommand("please call Prerana")).toBeNull();
    expect(parseOwnerClaimCommand("David is claiming")).toBeNull();
    expect(parseOwnerClaimCommand("")).toBeNull();
    expect(parseOwnerClaimCommand("1, Prerana")).toBeNull();
    expect(parseOwnerClaimCommand("I'm claiming A")).toBeNull();
    expect(parseOwnerClaimCommand("Bob is claiming A")).toBeNull();
    expect(parseOwnerClaimCommand("A is claiming Prerana")).toBeNull();
    expect(parseOwnerClaimCommand('"DAVID is claiming Prerana"')).toEqual({
      lead: "Prerana",
      teammate: "DAVID"
    });
    expect(parseOwnerClaimCommand("Im claiming Prerana\n")).toEqual({
      lead: "Prerana",
      teammate: null
    });
  });

  it("does not drop the rest of a multi-line message", () => {
    expect(parseOwnerClaimCommand("Im claiming Prerana\nextra")).toBeNull();
    expect(
      parseOwnerClaimCommand("[SMS from owner] DAVID is claiming Prerana\nPlease also text her")
    ).toBeNull();
  });

  it("still parses seller and insurance sentences, which must not skip the model on their own", () => {
    expect(parseOwnerClaimCommand("The seller is claiming the roof is new")).toEqual({
      lead: "the roof is new",
      teammate: "The seller"
    });
    expect(parseOwnerClaimCommand("Insurance is claiming water damage")).toEqual({
      lead: "water damage",
      teammate: "Insurance"
    });
  });

  it("parses Amy's Elfy Potter text as Jason claiming Elfy, not the words 'the lead'", () => {
    // sms_inbound_jobs 03aac9a1-91d7-40a9-9b77-c360311da9b0, 2026-11-08.
    // The old parse kept "the lead" on the name, and the lookup said it
    // could not find a contact named "the lead Elfy Potter".
    expect(
      parseOwnerClaimCommand("[SMS from owner] Jason is claiming the lead Elfy Potter")
    ).toEqual({
      lead: "Elfy Potter",
      teammate: "Jason"
    });
    expect(parseOwnerClaimCommand("Jason is claiming the lead for Elfy Potter")).toEqual({
      lead: "Elfy Potter",
      teammate: "Jason"
    });
    expect(parseOwnerClaimCommand("Jason is claiming the lead, Elfy Potter")).toEqual({
      lead: "Elfy Potter",
      teammate: "Jason"
    });
    expect(parseOwnerClaimCommand("Please assign the lead ELFY to Jason.")).toEqual({
      lead: "ELFY",
      teammate: "Jason"
    });
    expect(parseOwnerClaimCommand("assign Elfy to Jason")).toEqual({
      lead: "Elfy",
      teammate: "Jason"
    });
    expect(parseOwnerClaimCommand("Jason is taking Elfy")).toEqual({
      lead: "Elfy",
      teammate: "Jason"
    });
    expect(parseOwnerClaimCommand("Assign the lead Collin to Amy.")).toEqual({
      lead: "Collin",
      teammate: "Amy"
    });
    expect(parseOwnerClaimCommand("David claimed Melanie Williamson.")).toEqual({
      lead: "Melanie Williamson",
      teammate: "David"
    });
    expect(parseOwnerClaimCommand("David Lane claimed Dan Jackson")).toEqual({
      lead: "Dan Jackson",
      teammate: "David Lane"
    });
    expect(parseOwnerClaimCommand("assign Elfy to me")).toEqual({
      lead: "Elfy",
      teammate: null
    });
    expect(parseOwnerClaimCommand("I'm taking Elfy")).toEqual({
      lead: "Elfy",
      teammate: null
    });
    expect(parseOwnerClaimCommand("I will be taking Elfy Potter")).toEqual({
      lead: "Elfy Potter",
      teammate: null
    });
    expect(parseOwnerClaimCommand("could you assign Elfy to Jason?")).toEqual({
      lead: "Elfy",
      teammate: "Jason"
    });
    expect(parseOwnerClaimCommand("Please, assign Elfy to Jason thanks")).toEqual({
      lead: "Elfy",
      teammate: "Jason"
    });
    expect(parseOwnerClaimCommand("I have got Elfy")).toEqual({
      lead: "Elfy",
      teammate: null
    });
  });

  it("treats 'this one' and a bare 'the lead' as the lead already in view", () => {
    expect(parseOwnerClaimCommand("Jason's got this one")).toEqual({
      lead: "",
      teammate: "Jason",
      recentLead: true
    });
    expect(parseOwnerClaimCommand("Jason’s got this one")).toEqual({
      lead: "",
      teammate: "Jason",
      recentLead: true
    });
    expect(parseOwnerClaimCommand("Jason has got Elfy")).toEqual({
      lead: "Elfy",
      teammate: "Jason"
    });
    expect(parseOwnerClaimCommand("Jason got this one")).toEqual({
      lead: "",
      teammate: "Jason",
      recentLead: true
    });
    expect(parseOwnerClaimCommand("Assign this lead to Amy.")).toEqual({
      lead: "",
      teammate: "Amy",
      recentLead: true
    });
    expect(parseOwnerClaimCommand("Jason is claiming the lead")).toEqual({
      lead: "",
      teammate: "Jason",
      recentLead: true
    });
    expect(parseOwnerClaimCommand("I've got this one")).toEqual({
      lead: "",
      teammate: null,
      recentLead: true
    });
  });

  it("leaves non-claims and non-names for the model", () => {
    expect(parseOwnerClaimCommand("Jason took the day off")).toBeNull();
    expect(parseOwnerClaimCommand("The seller's got a new roof")).toBeNull();
    expect(parseOwnerClaimCommand("Is it assigned to me?")).toBeNull();
    expect(parseOwnerClaimCommand("Claim now: https://agents.example/claim")).toBeNull();
    expect(parseOwnerClaimCommand("can you assign the listing agreement to Jason")).toBeNull();
    expect(parseOwnerClaimCommand("assign Elfy to Jason to confirm tomorrow")).toBeNull();
    expect(parseOwnerClaimCommand("A is taking Elfy")).toBeNull();
    expect(parseOwnerClaimCommand("Jason is taking A")).toBeNull();
    expect(parseOwnerClaimCommand("Has Jason claimed Elfy?")).toBeNull();
    expect(parseOwnerClaimCommand("Has Jason claimed Elfy")).toBeNull();
    expect(parseOwnerClaimCommand("Has Jason got this one?")).toBeNull();
    expect(parseOwnerClaimCommand("Did Jason take Elfy?")).toBeNull();
    expect(parseOwnerClaimCommand("Jason claimed Elfy?")).toBeNull();
    expect(parseOwnerClaimCommand("I got it")).toBeNull();
    expect(parseOwnerClaimCommand("I got this")).toBeNull();
    expect(parseOwnerClaimCommand("Jason is taking Elfy2")).toBeNull();
    expect(
      parseOwnerClaimCommand("Jason is taking Ann Bea Cia Dia Eve Fae")
    ).toBeNull();
  });
});

describe("leadNameFromContext", () => {
  it("reads Elfy from the text that was on the thread before the claim", () => {
    expect(
      leadNameFromContext([
        'New text reply from Elfy Potter: "Today if possible" Click here to respond'
      ])
    ).toBe("Elfy Potter");
    const hole: string[] = ["F, Collin"];
    hole.length = 2;
    expect(leadNameFromContext(hole)).toBe("Collin");
    expect(leadNameFromContext(["F, Collin", ""])).toBe("Collin");
    expect(leadNameFromContext(["F, Collin", "   "])).toBe("Collin");
    expect(leadNameFromContext(["from Elfy Potter, from Collin W"])).toBeNull();
    expect(leadNameFromContext(["Elfy Potter called"])).toBe("Elfy Potter");
    expect(leadNameFromContext(["from Elfy Potter\nF, Elfy Potter"])).toBe("Elfy Potter");
    expect(leadNameFromContext(["Collin, F"])).toBe("Collin");
    expect(leadNameFromContext(["Name: Elfy Potter"])).toBe("Elfy Potter");
    const sparse: string[] = [];
    sparse[1] = "F, Collin";
    expect(leadNameFromContext(sparse)).toBe("Collin");
    expect(leadNameFromContext(["New text reply from Elfy Potter in Chandler"])).toBe(
      "Elfy Potter"
    );
    expect(leadNameFromContext(["from Elfy Potter and Collin W"])).toBeNull();
    expect(leadNameFromContext(["Lead: Elfy Potter or Collin W"])).toBeNull();
    expect(leadNameFromContext(["Lead: Elfy Potter of Chandler"])).toBe("Elfy Potter");
    expect(leadNameFromContext(["Realtor.com Lead: Elfy Potter 262-661-1061"])).toBe(
      "Elfy Potter"
    );
  });

  it("asks by returning null when the newest line names two people or nobody", () => {
    expect(leadNameFromContext(["Elfy Potter or Collin W are both waiting"])).toBeNull();
    expect(leadNameFromContext(["thanks"])).toBeNull();
    expect(leadNameFromContext(["In Chandler today"])).toBeNull();
    expect(leadNameFromContext(["from the office"])).toBeNull();
    expect(leadNameFromContext([])).toBeNull();
    expect(
      leadNameFromContext([
        "from Amy's assistant: offered simultaneously to Dave Lane, Gabrielle Mota"
      ])
    ).toBeNull();
    expect(
      leadNameFromContext([
        "from Amy's assistant",
        'New text reply from Elfy Potter: "I can do between 2-4 today"'
      ])
    ).toBe("Elfy Potter");
    expect(
      leadNameFromContext([
        'New text reply from Elfy Potter: "Today if possible"',
        "Got it."
      ])
    ).toBe("Elfy Potter");
  });
});

describe("resumeStaffParkedWait", () => {
  it("a non-claim owner sentence does not resume an unrelated parked wait", async () => {
    const resume = vi.fn(async () => ({ resumedIds: ["run-france"] }));
    const prose = await resumeStaffParkedWait(
      "Please send the listing photos when you can",
      resume
    );
    expect(prose).toEqual({ take: false, result: null });
    expect(resume).not.toHaveBeenCalled();

    const claim = await resumeStaffParkedWait(
      "David Lane will be claiming France Chester Brown Lead.",
      resume
    );
    expect(claim.take).toBe(false);
    expect(resume).not.toHaveBeenCalled();

    const seller = await resumeStaffParkedWait("The seller is claiming the roof is new", resume);
    expect(seller.take).toBe(false);
    const talked = await resumeStaffParkedWait("yes I spoke with him", resume);
    expect(talked.take).toBe(false);
  });

  it("a digit or keyword answer resumes that sender's parked wait, and a miss does not", async () => {
    const resume = vi.fn(async () => ({ resumedIds: ["offer-1"] }));
    expect((await resumeStaffParkedWait("1", resume)).take).toBe(true);
    expect((await resumeStaffParkedWait("*1*", resume)).take).toBe(true);
    expect((await resumeStaffParkedWait("1, Kimberly", resume)).take).toBe(true);
    expect((await resumeStaffParkedWait("86", resume)).take).toBe(true);
    expect((await resumeStaffParkedWait("YES", resume)).take).toBe(true);
    expect((await resumeStaffParkedWait("booked.", resume)).take).toBe(true);
    expect(resume).toHaveBeenCalledTimes(6);

    const missed = vi.fn(async () => ({ resumedIds: [] as string[] }));
    expect((await resumeStaffParkedWait("2, out of town", missed)).take).toBe(false);
    expect(missed).toHaveBeenCalledTimes(1);
    expect((await resumeStaffParkedWait("   ", missed)).take).toBe(false);
    expect(missed).toHaveBeenCalledTimes(1);
  });

  it("HomeLight offer 1 is decided before a parked staff wait", () => {
    const src = readFileSync(
      join(__dirname, "../supabase/functions/telnyx-sms-inbound/index.ts"),
      "utf8"
    );
    const offerAt = src.indexOf('const bareClaim = offerReplyBody === "1"');
    const waitAt = src.lastIndexOf("resumeStaffParkedWait");
    const resumeAt = src.indexOf("resumeAwaitingReplyRun", waitAt);
    expect(offerAt).toBeGreaterThan(0);
    expect(waitAt).toBeGreaterThan(offerAt);
    expect(resumeAt).toBeGreaterThan(waitAt);
    expect(src.indexOf("persistOwnerFallbackDigitAck")).toBeGreaterThan(0);
  });
});
