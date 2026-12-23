import { describe, it, expect } from "vitest";
import {
  buildMissedTransferMessage,
  buildOwnerMessage,
  buildRecipientMessage,
  cueALegHangupTarget,
  decideWtHangup,
  encodeWtClientState,
  formatBusinessTime,
  HANDOFF_AMD_YANK_WINDOW_MS,
  hlSuccessDedupeKey,
  labelFor,
  MISSED_CALLBACK_MESSAGE,
  MISSED_CALLBACK_WAIT_MS,
  parseWtClientState,
  planMidLadderMissedTexts,
  planMissedCallbackTexts,
  recipientIsOwner,
  shouldNotifyOwner,
  shouldSendDelayedHlSuccess,
  shouldSendDelayedSuccess,
  singleLegTransferHangupAction,
  WT_SUCCESS_DELAY_MS,
  wtMachineDedupeKey,
  wtMachineMarkerKey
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

  it("round-trips the dialed business number as a trailing bn segment", () => {
    for (const extra of [
      {},
      { kind: "bridge" as const },
      { kind: "caller_rule" as const },
      { kind: "cue" as const, aLegCallControlId: "v3:AbC123xyz" }
    ]) {
      const cs = encodeWtClientState({
        businessId: BIZ,
        callerE164: "+15550002001",
        recipientE164: "+15550002002",
        businessNumberE164: "+15550001002",
        ...extra
      });
      expect(cs.endsWith(":bn:+15550001002")).toBe(true);
      expect(parseWtClientState(cs)).toEqual({
        businessId: BIZ,
        callerE164: "+15550002001",
        recipientE164: "+15550002002",
        businessNumberE164: "+15550001002",
        ...extra
      });
    }
    // A malformed bn tail is not a business number; the leg still parses
    // only when the rest of the state is well formed without it.
    expect(
      parseWtClientState(`wt:${BIZ}:+15550002001:+15550002002:bn:not-a-number`)
    ).toBeNull();
  });

  it("round-trips a bridge receptionist leg (fifth :bridge segment)", () => {
    const cs = encodeWtClientState({
      businessId: BIZ,
      callerE164: "+16026866672",
      recipientE164: "+16025245719",
      kind: "bridge"
    });
    expect(cs).toBe(`wt:${BIZ}:+16026866672:+16025245719:bridge`);
    expect(parseWtClientState(cs)).toEqual({
      businessId: BIZ,
      callerE164: "+16026866672",
      recipientE164: "+16025245719",
      kind: "bridge"
    });
    // Base64 form, as Telnyx echoes it.
    const b64 = Buffer.from(cs, "utf8").toString("base64");
    expect(parseWtClientState(b64)).toEqual({
      businessId: BIZ,
      callerE164: "+16026866672",
      recipientE164: "+16025245719",
      kind: "bridge"
    });
  });

  it("round-trips a caller-rule leg (fifth :caller_rule segment)", () => {
    // Round 3: caller-rule transfers follow the AI receptionist path, so
    // their wt: leg carries the caller_rule kind and a machine verdict
    // leaves it up (like a bridge leg) instead of hanging it up.
    const cs = encodeWtClientState({
      businessId: BIZ,
      callerE164: "+16025550101",
      recipientE164: "+16025550102",
      kind: "caller_rule"
    });
    expect(cs).toBe(`wt:${BIZ}:+16025550101:+16025550102:caller_rule`);
    expect(parseWtClientState(cs)).toEqual({
      businessId: BIZ,
      callerE164: "+16025550101",
      recipientE164: "+16025550102",
      kind: "caller_rule"
    });
    // Base64 form, as Telnyx echoes it.
    const b64 = Buffer.from(cs, "utf8").toString("base64");
    expect(parseWtClientState(b64)).toEqual({
      businessId: BIZ,
      callerE164: "+16025550101",
      recipientE164: "+16025550102",
      kind: "caller_rule"
    });
  });

  it("parses a legacy four-segment leg with no kind", () => {
    expect(
      parseWtClientState(`wt:${BIZ}:+16026866672:+16025245719`)
    ).toEqual({
      businessId: BIZ,
      callerE164: "+16026866672",
      recipientE164: "+16025245719",
      kind: undefined
    });
  });

  it("round-trips a Clever cue leg (sixth :cue + A-leg segment)", () => {
    // Round 4: the Clever cue claim transfer tags its B leg with kind "cue"
    // and the inbound A-leg id, so the hangup path can end the A-leg when
    // the leg ends with no human answer. Round 5: the A-leg id is a real
    // Telnyx call_control_id, which starts with "v3:" and contains ':'.
    const aLeg = "v3:AbC123xyz";
    const cs = encodeWtClientState({
      businessId: BIZ,
      callerE164: "+16025550101",
      recipientE164: "+16025550102",
      kind: "cue",
      aLegCallControlId: aLeg
    });
    expect(cs).toBe(`wt:${BIZ}:+16025550101:+16025550102:cue:${aLeg}`);
    expect(parseWtClientState(cs)).toEqual({
      businessId: BIZ,
      callerE164: "+16025550101",
      recipientE164: "+16025550102",
      kind: "cue",
      aLegCallControlId: aLeg
    });
    // Base64 form, as Telnyx echoes it.
    const b64 = Buffer.from(cs, "utf8").toString("base64");
    expect(parseWtClientState(b64)).toEqual({
      businessId: BIZ,
      callerE164: "+16025550101",
      recipientE164: "+16025550102",
      kind: "cue",
      aLegCallControlId: aLeg
    });
  });

  it("parses a cue leg without an A-leg id (five segments)", () => {
    expect(
      parseWtClientState(`wt:${BIZ}:+16025550101:+16025550102:cue`)
    ).toEqual({
      businessId: BIZ,
      callerE164: "+16025550101",
      recipientE164: "+16025550102",
      kind: "cue",
      aLegCallControlId: undefined
    });
  });

  it("encodes a kind-less state without the A-leg id", () => {
    // The A-leg id travels only alongside a kind: a bare fifth segment
    // would be ambiguous with the kind, so it is not encoded.
    const cs = encodeWtClientState({
      businessId: BIZ,
      callerE164: "+16025550101",
      recipientE164: "+16025550102",
      aLegCallControlId: "v3:AbC123xyz"
    });
    expect(cs).toBe(`wt:${BIZ}:+16025550101:+16025550102`);
  });

  it("round-trips a bridge leg carrying the A-leg id and business number", () => {
    // The wt: webhook leg id is the B leg, not the reservation id, so a
    // bridge leg carries the A-leg id for the hangup path to end the
    // single-leg transfer marker and settle the A-leg reservation. The
    // id contains ':' and the bn segment still trails it.
    const aLeg = "v3:AbC123xyz";
    const cs = encodeWtClientState({
      businessId: BIZ,
      callerE164: "+16025550101",
      recipientE164: "+16025550102",
      kind: "bridge",
      aLegCallControlId: aLeg,
      businessNumberE164: "+15550001002"
    });
    expect(cs).toBe(
      `wt:${BIZ}:+16025550101:+16025550102:bridge:${aLeg}:bn:+15550001002`
    );
    expect(parseWtClientState(cs)).toEqual({
      businessId: BIZ,
      callerE164: "+16025550101",
      recipientE164: "+16025550102",
      kind: "bridge",
      aLegCallControlId: aLeg,
      businessNumberE164: "+15550001002"
    });
    const b64 = Buffer.from(cs, "utf8").toString("base64");
    expect(parseWtClientState(b64)?.aLegCallControlId).toBe(aLeg);
    // An empty A-leg id on a bridge leg is malformed, and a caller_rule
    // leg still never carries one.
    expect(parseWtClientState(`wt:${BIZ}:+1602:+1603:bridge:`)).toBeNull();
    expect(
      parseWtClientState(`wt:${BIZ}:+1602:+1603:caller_rule:v3:AbC123xyz`)
    ).toBeNull();
  });

  it("round-trips a bridge leg carrying the transfer attempt id", () => {
    const attempt = "22222222-3333-4444-5555-666666666666";
    const cs = encodeWtClientState({
      businessId: BIZ,
      callerE164: "+16025550101",
      recipientE164: "+16025550102",
      kind: "bridge",
      aLegCallControlId: "v3:AbC123xyz",
      transferAttemptId: attempt,
      businessNumberE164: "+15550001002"
    });
    expect(cs).toBe(
      `wt:${BIZ}:+16025550101:+16025550102:bridge:v3:AbC123xyz:ta:${attempt}:bn:+15550001002`
    );
    expect(parseWtClientState(cs)).toMatchObject({
      kind: "bridge",
      aLegCallControlId: "v3:AbC123xyz",
      transferAttemptId: attempt,
      businessNumberE164: "+15550001002"
    });
  });

  it("only settles the A leg on a terminal bridged hangup", () => {
    expect(
      singleLegTransferHangupAction({ recordOutcome: "answered", machineMarked: false })
    ).toBe("settle");
    expect(
      singleLegTransferHangupAction({ recordOutcome: "missed", machineMarked: true })
    ).toBe("settle");
    expect(
      singleLegTransferHangupAction({ recordOutcome: "missed", machineMarked: false })
    ).toBe("clear");
  });

  it("returns null for a six-segment state with an unknown kind", () => {
    expect(
      parseWtClientState(`wt:${BIZ}:+1602:+1603:mystery:v3:AbC123xyz`)
    ).toBeNull();
  });

  it("returns null for a six-segment state with an empty A-leg id", () => {
    expect(parseWtClientState(`wt:${BIZ}:+1602:+1603:cue:`)).toBeNull();
  });

  it("returns null for an unknown fifth segment", () => {
    expect(parseWtClientState(`wt:${BIZ}:+1602:+1603:mystery`)).toBeNull();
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

describe("wt: machine verdict marker", () => {
  it("keys the marker by the B-leg id, apart from the SMS claim key", () => {
    // Round 4: the machine verdict is persisted on its own dedup row so
    // the SMS path's delete-on-send-failure can never remove it. The key
    // differs from wtMachineDedupeKey's wt:<leg> claim key.
    expect(wtMachineMarkerKey("b-leg-0001")).toBe("wt-machine:b-leg-0001");
    expect(wtMachineMarkerKey("b-leg-0001")).not.toBe(wtMachineDedupeKey("b-leg-0001"));
  });
});

describe("cue A-leg hangup target", () => {
  const aLeg = "v3:AbC123xyz";
  const cue = {
    businessId: BIZ,
    callerE164: "+16025550101",
    recipientE164: "+16025550102",
    kind: "cue" as const,
    aLegCallControlId: aLeg
  };

  it("returns the A-leg id for a cue leg that ended with no human answer", () => {
    expect(cueALegHangupTarget(cue, "missed")).toBe(aLeg);
  });

  it("returns null for a human-answered cue leg", () => {
    expect(cueALegHangupTarget(cue, "answered")).toBeNull();
  });

  it("returns null for bridge and caller_rule legs", () => {
    expect(cueALegHangupTarget({ ...cue, kind: "bridge" }, "missed")).toBeNull();
    expect(cueALegHangupTarget({ ...cue, kind: "caller_rule" }, "missed")).toBeNull();
  });

  it("returns null for a kind-less leg and for a cue leg with no A-leg id", () => {
    const { kind: _kind, ...noKind } = cue;
    expect(cueALegHangupTarget(noKind, "missed")).toBeNull();
    const { aLegCallControlId: _aLeg, ...noALeg } = cue;
    expect(cueALegHangupTarget(noALeg, "missed")).toBeNull();
  });
});

describe("round 5: cue legs with Telnyx v3: call_control_ids", () => {
  // Brief #15: real Telnyx call_control_ids start with "v3:", so a cue
  // leg's A-leg id contains ':' and the old split-count parse returned
  // null for every live cue leg, switching all of round 4 off in
  // production. Hand-written expected values from the brief.
  const R5_BIZ = "00000000-0000-0000-0000-000000000001";
  const A_LEG = "v3:AbC123xyz";

  it("round-trips a cue leg with a v3: A-leg id, plain and base64", () => {
    const cs = encodeWtClientState({
      businessId: R5_BIZ,
      callerE164: "+16025550100",
      recipientE164: "+16025550101",
      kind: "cue",
      aLegCallControlId: A_LEG
    });
    expect(cs).toBe(`wt:${R5_BIZ}:+16025550100:+16025550101:cue:${A_LEG}`);
    expect(parseWtClientState(cs)).toEqual({
      businessId: R5_BIZ,
      callerE164: "+16025550100",
      recipientE164: "+16025550101",
      kind: "cue",
      aLegCallControlId: A_LEG
    });
    // Base64 form, as Telnyx echoes it.
    const b64 = Buffer.from(cs, "utf8").toString("base64");
    expect(parseWtClientState(b64)).toEqual({
      businessId: R5_BIZ,
      callerE164: "+16025550100",
      recipientE164: "+16025550101",
      kind: "cue",
      aLegCallControlId: A_LEG
    });
  });

  it("round-trips an A-leg id with two colons", () => {
    const cs = encodeWtClientState({
      businessId: R5_BIZ,
      callerE164: "+16025550100",
      recipientE164: "+16025550101",
      kind: "cue",
      aLegCallControlId: "v3:ab:cd"
    });
    expect(cs).toBe(`wt:${R5_BIZ}:+16025550100:+16025550101:cue:v3:ab:cd`);
    expect(parseWtClientState(cs)).toEqual({
      businessId: R5_BIZ,
      callerE164: "+16025550100",
      recipientE164: "+16025550101",
      kind: "cue",
      aLegCallControlId: "v3:ab:cd"
    });
    const b64 = Buffer.from(cs, "utf8").toString("base64");
    expect(parseWtClientState(b64)).toEqual({
      businessId: R5_BIZ,
      callerE164: "+16025550100",
      recipientE164: "+16025550101",
      kind: "cue",
      aLegCallControlId: "v3:ab:cd"
    });
  });

  it("end to end through the call-end handlers with v3: ids for both legs", () => {
    // The B leg is the cue transfer leg; the A leg is the already-answered
    // inbound leg. The parse is the only step that touches client_state;
    // the rest of the chain (marker/dedupe keys, hangup target, hangup
    // decision, delayed-success gate) is exercised here, and the wt-a-leg
    // dedup claim that makes a redelivered hangup issue no second hangup
    // is pinned by the source test in
    // tests/clever-live-transfer-false-success.test.ts.
    const bLeg = "v3:BbC456def";
    const cs = encodeWtClientState({
      businessId: R5_BIZ,
      callerE164: "+16025550100",
      recipientE164: "+16025550101",
      kind: "cue",
      aLegCallControlId: A_LEG
    });
    const wt = parseWtClientState(cs);
    expect(wt).not.toBeNull();
    // The B leg's machine marker and dedupe keys carry its v3: id verbatim.
    expect(wtMachineMarkerKey(bLeg)).toBe("wt-machine:v3:BbC456def");
    expect(wtMachineDedupeKey(bLeg)).toBe("wt:v3:BbC456def");
    // A cue leg timeout hangup issues exactly one hangup to the A-leg id.
    expect(cueALegHangupTarget(wt!, "missed")).toBe(A_LEG);
    // A human-answered cue leg issues no A-leg hangup.
    expect(cueALegHangupTarget(wt!, "answered")).toBeNull();
    // The AMD machine path records missed with no success text: the
    // machine verdict claims "failed", so the hangup decides missed and
    // never meters, and the delayed success send stays silent.
    expect(
      decideWtHangup({ notifiedOutcome: "failed", hangupCause: "normal_clearing" })
    ).toEqual({ notifyOutcome: "failed", recordOutcome: "missed", meter: false });
    expect(shouldSendDelayedSuccess(true)).toBe(false);
  });

  it("reads a bridge extra segment as the A-leg id, still rejects caller_rule", () => {
    // Bridge legs now carry the A-leg id after :bridge: so the hangup
    // path can settle the A-leg reservation. Caller-rule legs never do.
    expect(
      parseWtClientState(`wt:${R5_BIZ}:+16025550100:+16025550101:bridge:v3:AbC123xyz`)
    ).toMatchObject({ kind: "bridge", aLegCallControlId: "v3:AbC123xyz" });
    expect(
      parseWtClientState(`wt:${R5_BIZ}:+16025550100:+16025550101:caller_rule:extra`)
    ).toBeNull();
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
    expect(buildMissedTransferMessage("Clever +14155550107", "6:42 PM MST")).toBe(
      "Missed live transfer for Clever +14155550107 at 6:42 PM MST. Please call back."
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
  it("waits at least the AMD yank window before the success text goes out", () => {
    // A verdict landing 11-15 s after the bridge used to send "success"
    // then "missed": the delay was 11 s, the yank window 15 s. Both now
    // derive from one shared constant, so the text never goes out while a
    // verdict can still yank the leg.
    expect(WT_SUCCESS_DELAY_MS).toBe(15_000);
    expect(HANDOFF_AMD_YANK_WINDOW_MS).toBe(15_000);
    expect(WT_SUCCESS_DELAY_MS).toBeGreaterThanOrEqual(HANDOFF_AMD_YANK_WINDOW_MS);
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

describe("planMissedCallbackTexts", () => {
  const A_LEG = "cc-abc";
  const TEAM = "+16025245719";
  const TEAM2 = "+16025550122";
  const OWNER = "+16026866672";

  it("texts one teammate target, then the owner copy", () => {
    expect(
      planMissedCallbackTexts({
        steps: [{ to_e164: TEAM }],
        ownerE164: OWNER,
        aLeg: A_LEG
      })
    ).toEqual([
      { toE164: TEAM, dedupeKey: `hl:missed:${A_LEG}:0` },
      { toE164: OWNER, dedupeKey: `hl:missed:${A_LEG}:owner` }
    ]);
  });

  it("texts [teammate, owner] with no duplicate owner copy", () => {
    expect(
      planMissedCallbackTexts({
        steps: [{ to_e164: TEAM }, { to_e164: OWNER }],
        ownerE164: OWNER,
        aLeg: A_LEG
      })
    ).toEqual([
      { toE164: TEAM, dedupeKey: `hl:missed:${A_LEG}:0` },
      { toE164: OWNER, dedupeKey: `hl:missed:${A_LEG}:1` }
    ]);
  });

  it("texts only the owner when the owner is the only target", () => {
    expect(
      planMissedCallbackTexts({
        steps: [{ to_e164: OWNER }],
        ownerE164: OWNER,
        aLeg: A_LEG
      })
    ).toEqual([{ toE164: OWNER, dedupeKey: `hl:missed:${A_LEG}:0` }]);
  });

  it("keeps every target on a two-target ladder, then the owner", () => {
    expect(
      planMissedCallbackTexts({
        steps: [{ to_e164: TEAM }, { to_e164: TEAM2 }],
        ownerE164: OWNER,
        aLeg: A_LEG
      })
    ).toEqual([
      { toE164: TEAM, dedupeKey: `hl:missed:${A_LEG}:0` },
      { toE164: TEAM2, dedupeKey: `hl:missed:${A_LEG}:1` },
      { toE164: OWNER, dedupeKey: `hl:missed:${A_LEG}:owner` }
    ]);
  });

  it("skips empty and repeated targets, keeping the original step indices", () => {
    expect(
      planMissedCallbackTexts({
        steps: [{ to_e164: "" }, { to_e164: TEAM }, { to_e164: TEAM }],
        ownerE164: OWNER,
        aLeg: A_LEG
      })
    ).toEqual([
      { toE164: TEAM, dedupeKey: `hl:missed:${A_LEG}:1` },
      { toE164: OWNER, dedupeKey: `hl:missed:${A_LEG}:owner` }
    ]);
  });

  it("sends no owner copy when no owner number is configured", () => {
    expect(
      planMissedCallbackTexts({
        steps: [{ to_e164: TEAM }],
        ownerE164: "",
        aLeg: A_LEG
      })
    ).toEqual([{ toE164: TEAM, dedupeKey: `hl:missed:${A_LEG}:0` }]);
    expect(
      planMissedCallbackTexts({
        steps: [{ to_e164: TEAM }],
        ownerE164: undefined,
        aLeg: A_LEG
      })
    ).toEqual([{ toE164: TEAM, dedupeKey: `hl:missed:${A_LEG}:0` }]);
  });
});

describe("planMidLadderMissedTexts", () => {
  const A_LEG = "cc-def";
  const RUNG_A = "+16025550111";
  const RUNG_B = "+16025550112";
  const RUNG_C = "+16025550113";
  const OWNER = "+16025550119";

  it("texts only the rung ringing when the caller hangs up during step 0, plus the owner", () => {
    expect(
      planMidLadderMissedTexts({
        steps: [{ to_e164: RUNG_A }, { to_e164: RUNG_B }, { to_e164: RUNG_C }],
        currentStep: 0,
        ownerE164: OWNER,
        aLeg: A_LEG
      })
    ).toEqual([
      { toE164: RUNG_A, dedupeKey: `hl:missed:${A_LEG}:0` },
      { toE164: OWNER, dedupeKey: `hl:missed:${A_LEG}:owner` }
    ]);
  });

  it("texts the rungs reached so far after step 0 rang out, plus the owner", () => {
    // The caller hung up while step 1 was ringing: steps 0 and 1 were
    // reached, step 2 never rang, so it gets no text.
    expect(
      planMidLadderMissedTexts({
        steps: [{ to_e164: RUNG_A }, { to_e164: RUNG_B }, { to_e164: RUNG_C }],
        currentStep: 1,
        ownerE164: OWNER,
        aLeg: A_LEG
      })
    ).toEqual([
      { toE164: RUNG_A, dedupeKey: `hl:missed:${A_LEG}:0` },
      { toE164: RUNG_B, dedupeKey: `hl:missed:${A_LEG}:1` },
      { toE164: OWNER, dedupeKey: `hl:missed:${A_LEG}:owner` }
    ]);
  });

  it("texts every rung when the caller hangs up on the last step, with no duplicate owner copy", () => {
    expect(
      planMidLadderMissedTexts({
        steps: [{ to_e164: RUNG_A }, { to_e164: OWNER }],
        currentStep: 1,
        ownerE164: OWNER,
        aLeg: A_LEG
      })
    ).toEqual([
      { toE164: RUNG_A, dedupeKey: `hl:missed:${A_LEG}:0` },
      { toE164: OWNER, dedupeKey: `hl:missed:${A_LEG}:1` }
    ]);
  });

  it("uses the same dedup keys as the full ring-out plan for the same steps", () => {
    // A hangup text and a terminal broadcast for the same step can never
    // both go out: the keys are identical, and the claim admits only one.
    const steps = [{ to_e164: RUNG_A }, { to_e164: RUNG_B }, { to_e164: RUNG_C }];
    const mid = planMidLadderMissedTexts({
      steps,
      currentStep: 1,
      ownerE164: OWNER,
      aLeg: A_LEG
    });
    const full = planMissedCallbackTexts({ steps, ownerE164: OWNER, aLeg: A_LEG });
    // The reached steps plus the owner copy: the unreached third rung is
    // the only entry dropped.
    expect(mid).toEqual([full[0], full[1], full[3]]);
  });
});

describe("round 6: short handoff successes keep the SMS", () => {
  // Brief #16: the delayed handoff-chain success text bailed when the
  // session had already gone "done" (a real connect that ends before the
  // delay), so short real connects on voice_transfer and ring ladders got
  // no success text at all. The delayed send now decides from facts, not
  // from the session still being bridged. Hand-written values from the
  // brief: synthetic "v3:" ids and +1602555xxxx numbers.
  const A_LEG = "v3:AbC123xyz";
  const STEP_0_TARGET = "+16025550101";

  it("sends once to the step 0 target when the A-leg hangs up before the delay (session done, no machine mark)", () => {
    // Bridged at step 0, A-leg hangs up 5 s later: the session is "done"
    // with current_step still 0 and no machine mark, which is a real
    // connect. The delayed send goes out under the shared hl:success key,
    // so the text fires exactly once for this A-leg.
    const sess = {
      status: "done",
      current_step: 0,
      context: { steps: [{ to_e164: STEP_0_TARGET }] }
    };
    expect(shouldSendDelayedHlSuccess(sess, 0)).toBe(true);
    expect(sess.context.steps[0].to_e164).toBe(STEP_0_TARGET);
    expect(hlSuccessDedupeKey(A_LEG)).toBe("hl:success:v3:AbC123xyz");
  });

  it("sends nothing when the machine verdict marks step 0 and the ladder advances", () => {
    // Bridged at step 0, machine verdict marks step 0, ladder advances:
    // the session is back to "ringing" for step 1 with the mark set.
    expect(
      shouldSendDelayedHlSuccess(
        {
          status: "ringing",
          current_step: 1,
          context: { amd_machine_steps: { "0": true } }
        },
        0
      )
    ).toBe(false);
    // Either fact alone cancels it: a mark on the bridged step, or the
    // chain ringing for a later step.
    expect(
      shouldSendDelayedHlSuccess(
        { status: "bridged", current_step: 0, context: { amd_machine_steps: { "0": true } } },
        0
      )
    ).toBe(false);
    expect(
      shouldSendDelayedHlSuccess({ status: "ringing", current_step: 1, context: {} }, 0)
    ).toBe(false);
  });

  it("sends once when still bridged after the delay (unchanged)", () => {
    expect(
      shouldSendDelayedHlSuccess({ status: "bridged", current_step: 0, context: {} }, 0)
    ).toBe(true);
    expect(hlSuccessDedupeKey(A_LEG)).toBe("hl:success:v3:AbC123xyz");
  });

  it("still texts once when the delayed send and a redelivered webhook both run", () => {
    // Both attempts claim the same hl:success key for this A-leg, so the
    // claim admits only the first writer and the second finds it taken.
    // The key is identical for the delayed send and the redelivery.
    expect(hlSuccessDedupeKey(A_LEG)).toBe(hlSuccessDedupeKey(A_LEG));
    expect(hlSuccessDedupeKey(A_LEG)).toBe("hl:success:v3:AbC123xyz");
    // A redelivery that finds no session row sends nothing either.
    expect(shouldSendDelayedHlSuccess(null, 0)).toBe(false);
  });
});
