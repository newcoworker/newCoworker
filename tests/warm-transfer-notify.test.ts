import { describe, it, expect } from "vitest";
import {
  buildMissedTransferMessage,
  buildOwnerMessage,
  buildRecipientMessage,
  decideWtHangup,
  encodeWtClientState,
  formatBusinessTime,
  labelFor,
  MISSED_CALLBACK_MESSAGE,
  MISSED_CALLBACK_WAIT_MS,
  parseWtClientState,
  recipientIsOwner,
  shouldNotifyOwner,
  shouldSendDelayedSuccess,
  WT_SUCCESS_DELAY_MS,
  wtMachineDedupeKey
} from "../supabase/functions/_shared/warm_transfer_notify";

const BIZ = "11111111-2222-3333-4444-555555555555";

describe("warm_transfer_notify client_state", () => {
  it("round-trips encode -> parse with a plain string", () => {
    const cs = encodeWtClientState({
      businessId: BIZ,
      callerE164: "+16026866672",
      recipientE164: "+16025245719"
    });
    expect(cs).toBe(`wt:${BIZ}:+16026866672:+16025245719`);
    expect(parseWtClientState(cs)).toEqual({
      businessId: BIZ,
      callerE164: "+16026866672",
      recipientE164: "+16025245719"
    });
  });

  it("parses a base64-encoded client_state (as Telnyx echoes it)", () => {
    const plain = encodeWtClientState({
      businessId: BIZ,
      callerE164: "+16026866672",
      recipientE164: "+16025245719"
    });
    const b64 = Buffer.from(plain, "utf8").toString("base64");
    expect(parseWtClientState(b64)).toEqual({
      businessId: BIZ,
      callerE164: "+16026866672",
      recipientE164: "+16025245719"
    });
  });

  it("round-trips an anonymous caller (empty caller number)", () => {
    const cs = encodeWtClientState({ businessId: BIZ, callerE164: "", recipientE164: "+1602" });
    expect(parseWtClientState(cs)).toEqual({
      businessId: BIZ,
      callerE164: "",
      recipientE164: "+1602"
    });
  });

  it("returns null for missing / non-wt / malformed client_state", () => {
    expect(parseWtClientState(undefined)).toBeNull();
    expect(parseWtClientState("")).toBeNull();
    // Invalid base64 (atob throws) → null.
    expect(parseWtClientState("not-base64-and-not-wt")).toBeNull();
    // hl: leg (invalid base64 due to ':') → null.
    expect(parseWtClientState("hl:cc-abc:1")).toBeNull();
    // Valid base64 that decodes to a non-wt string → null.
    expect(parseWtClientState(Buffer.from("hello", "utf8").toString("base64"))).toBeNull();
    // Wrong segment count.
    expect(parseWtClientState(`wt:${BIZ}:+1602`)).toBeNull();
    // Missing business id.
    expect(parseWtClientState("wt::+1602:+1603")).toBeNull();
    // Missing recipient.
    expect(parseWtClientState(`wt:${BIZ}:+1602:`)).toBeNull();
  });
});

describe("shouldNotifyOwner / recipientIsOwner", () => {
  it("notifies the owner only when a distinct owner number exists", () => {
    expect(shouldNotifyOwner("+1602team", "+1602owner")).toBe(true);
    expect(shouldNotifyOwner("+1602owner", "+1602owner")).toBe(false);
    expect(shouldNotifyOwner("+1602team", "")).toBe(false);
    expect(shouldNotifyOwner("+1602team", undefined)).toBe(false);
    // Whitespace tolerance.
    expect(shouldNotifyOwner(" +1602owner ", "+1602owner")).toBe(false);
  });

  it("recipientIsOwner is the inverse for a present owner number", () => {
    expect(recipientIsOwner("+1602owner", "+1602owner")).toBe(true);
    expect(recipientIsOwner("+1602team", "+1602owner")).toBe(false);
    expect(recipientIsOwner("+1602team", "")).toBe(false);
  });
});

describe("labelFor", () => {
  it("combines name + number when both known", () => {
    expect(labelFor("Brian Lane", "+16026866672")).toBe("Brian Lane +16026866672");
  });
  it("falls back to name-only, number-only, then fallback", () => {
    expect(labelFor("Brian Lane", "")).toBe("Brian Lane");
    expect(labelFor("", "+16026866672")).toBe("+16026866672");
    expect(labelFor("", "")).toBe("the caller");
    expect(labelFor(null, null, "your teammate")).toBe("your teammate");
  });
});

describe("message builders", () => {
  it("recipient success + failure", () => {
    expect(buildRecipientMessage("success", "Brian Lane +16026866672")).toBe(
      "Warm transfer successful for Brian Lane +16026866672."
    );
    expect(buildRecipientMessage("failed", "Brian Lane +16026866672")).toBe(
      "Missed warm transfer for Brian Lane +16026866672, please follow up."
    );
  });

  it("builds the terminal missed-transfer text with caller + business-local time", () => {
    expect(buildMissedTransferMessage("Clever +14159851909", "6:42 PM MST")).toBe(
      "Missed live transfer for Clever +14159851909 at 6:42 PM MST. Please call back."
    );
  });

  it("formats a time in the business timezone, falling back to UTC", () => {
    const at = new Date("2026-11-27T18:42:00-07:00");
    expect(formatBusinessTime(at, "America/Phoenix")).toBe("6:42 PM MST");
    expect(formatBusinessTime(at, "America/New_York")).toBe("8:42 PM EST");
    expect(formatBusinessTime(at, "Not/AZone")).toBe("1:42 AM UTC");
  });

  it("owner success + failure", () => {
    expect(buildOwnerMessage("success", "Dave +16025555555", "Bob Smith +16021112222")).toBe(
      "Dave +16025555555 received a successful warm transfer for Bob Smith +16021112222."
    );
    expect(buildOwnerMessage("failed", "Dave +16025555555", "Bob Smith +16021112222")).toBe(
      "Dave +16025555555 missed a warm transfer for Bob Smith +16021112222."
    );
  });

  it("uses number-only labels when names are unknown", () => {
    const callerLabel = labelFor("", "+16026866672");
    expect(buildRecipientMessage("success", callerLabel)).toBe(
      "Warm transfer successful for +16026866672."
    );
  });
});

describe("wt: machine verdict + delayed success", () => {
  it("keeps the success delay inside the 10 to 12 second window", () => {
    expect(WT_SUCCESS_DELAY_MS).toBeGreaterThanOrEqual(10_000);
    expect(WT_SUCCESS_DELAY_MS).toBeLessThanOrEqual(12_000);
  });

  it("cancels a delayed success once a machine verdict is marked", () => {
    expect(shouldSendDelayedSuccess(true)).toBe(false);
    expect(shouldSendDelayedSuccess(false)).toBe(true);
  });

  it("keys the machine dedup claim to the transfer leg", () => {
    expect(wtMachineDedupeKey("leg-abc")).toBe("wt:leg-abc");
  });
});

describe("decideWtHangup", () => {
  it("treats a machine-claimed leg as missed and never meters it", () => {
    // The machine handler claimed the leg's dedup key with a failure notice,
    // so even a normal_clearing hangup (an API hangup on an answered leg)
    // must not flip it back to answered.
    for (const cause of ["normal_clearing", "no_answer", ""]) {
      expect(decideWtHangup({ notifiedOutcome: "failed", hangupCause: cause })).toEqual({
        notifyOutcome: "failed",
        recordOutcome: "missed",
        meter: false
      });
    }
  });

  it("treats a success-claimed leg as answered and meters it", () => {
    for (const cause of ["normal_clearing", "no_answer", ""]) {
      expect(decideWtHangup({ notifiedOutcome: "success", hangupCause: cause })).toEqual({
        notifyOutcome: "success",
        recordOutcome: "answered",
        meter: true
      });
    }
  });

  it("falls back to the hangup cause when neither outcome fired yet", () => {
    // A short bridge that ends before the delayed success fires: the cause is
    // the only evidence, as before.
    expect(decideWtHangup({ notifiedOutcome: null, hangupCause: "normal_clearing" })).toEqual({
      notifyOutcome: "success",
      recordOutcome: "answered",
      meter: true
    });
    expect(decideWtHangup({ notifiedOutcome: null, hangupCause: "NORMAL_CLEARING" })).toEqual({
      notifyOutcome: "success",
      recordOutcome: "answered",
      meter: true
    });
    expect(decideWtHangup({ notifiedOutcome: null, hangupCause: "no_answer" })).toEqual({
      notifyOutcome: "failed",
      recordOutcome: "missed",
      meter: false
    });
    expect(decideWtHangup({ notifiedOutcome: null, hangupCause: "" })).toEqual({
      notifyOutcome: "failed",
      recordOutcome: "missed",
      meter: false
    });
  });
});

describe("missed-callback copy", () => {
  it("keeps the caller callback short and hangup-bounded", () => {
    expect(MISSED_CALLBACK_MESSAGE).toBe("Sorry we missed you. We will call you right back.");
    expect(MISSED_CALLBACK_WAIT_MS).toBeGreaterThanOrEqual(4000);
    expect(MISSED_CALLBACK_WAIT_MS).toBeLessThanOrEqual(8000);
  });
});
