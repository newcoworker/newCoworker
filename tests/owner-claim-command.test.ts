import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseOwnerClaimCommand,
  staffClaimCommandSkipsWait
} from "../supabase/functions/_shared/owner_claim_command";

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
    expect(parseOwnerClaimCommand("Im claiming Prerana\nextra")).toEqual({
      lead: "Prerana",
      teammate: null
    });
  });

  it("the Oct 20 sentence skips a parked wait", () => {
    const body = "David Lane will be claiming France Chester Brown Lead.";
    expect(staffClaimCommandSkipsWait(body)).toBe(true);
    expect(staffClaimCommandSkipsWait("yes I spoke with him")).toBe(false);
  });

  it("the inbound webhook consults the skip before resuming a staff wait", () => {
    const src = readFileSync(
      join(__dirname, "../supabase/functions/telnyx-sms-inbound/index.ts"),
      "utf8"
    );
    const skipAt = src.indexOf("staffClaimCommandSkipsWait");
    const resumeAt = src.indexOf("resumeAwaitingReplyRun", skipAt);
    expect(skipAt).toBeGreaterThan(0);
    expect(resumeAt).toBeGreaterThan(skipAt);
  });
});
