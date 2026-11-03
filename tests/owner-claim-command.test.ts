import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseOwnerClaimCommand } from "../supabase/functions/_shared/owner_claim_command";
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
