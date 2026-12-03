/**
 * Failed live transfer with no teammate pickup: the AI collects the
 * caller's name and callback number and the team gets it through the
 * existing owner alert path (NCPO, Dec 2 2026).
 *
 * Brian declined the owner-last rung on #2401 ("keep ladder as is, but
 * allow the ai to capture lead's info Name and number to send to team"),
 * so the ladder is unchanged and #2401's branch is not reused. On a
 * failed live transfer the AI, still on the line with a live caller,
 * asks for the name and the best callback number, reads the number back
 * digit by digit to confirm, records both with capture_lead, and the
 * post-call owner SMS carries the callback through the existing
 * sendIntakeLeadSms recipients.
 *
 * No migration, no flow definition edit, no ladder order change, no
 * owner rung. Synthetic data only (Pat Example, +1555 numbers).
 * No prod data.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  resolveCallbackNumber,
  transferFailedDetail
} from "../vps/voice-bridge/src/transfer-live-lead";
import {
  composeIntakeLeadSms,
  extractIntakeAlertContext
} from "../vps/voice-bridge/src/intake";

const bridge = readFileSync("vps/voice-bridge/src/gemini-telnyx-bridge.ts", "utf8");
const index = readFileSync("vps/voice-bridge/src/index.ts", "utf8");

describe("transferFailedDetail asks for a name and a callback number", () => {
  it.each(["nobody_answered", "dials_refused", "telnyx_error"] as const)(
    "for %s: asks for the name and callback number, requires read-back, forbids the voicemail script",
    (kind) => {
      const detail = transferFailedDetail(kind).toLowerCase();
      expect(detail).toContain("live on the line");
      expect(detail).toContain("do not read the voicemail script");
      expect(detail).toContain("name");
      expect(detail).toContain("callback");
      expect(detail).toContain("number");
      expect(detail).toContain("read it back digit by digit");
      expect(detail).toContain("capture_lead");
      expect(detail).toContain("team will follow up");
    }
  );

  it("forbids a second transfer call for every kind", () => {
    expect(transferFailedDetail("nobody_answered").toLowerCase()).toContain(
      "do not call this tool again"
    );
    expect(transferFailedDetail("dials_refused").toLowerCase()).toContain(
      "do not call transfer_to_owner again"
    );
    expect(transferFailedDetail("telnyx_error").toLowerCase()).toContain(
      "do not call transfer_to_owner again"
    );
  });

  it("treats 'this number' as the number already on the line", () => {
    const detail = transferFailedDetail("nobody_answered").toLowerCase();
    expect(detail).toContain("this number");
    expect(detail).toContain("number they are calling from");
  });

  it("never names a specific time or person for the follow-up", () => {
    for (const kind of ["nobody_answered", "dials_refused", "telnyx_error"] as const) {
      const detail = transferFailedDetail(kind).toLowerCase();
      expect(detail).toContain("never name a specific time or person");
      expect(detail).not.toContain("offer a callback time");
    }
  });

  it("accepts a refusal politely and records it in notes", () => {
    const detail = transferFailedDetail("nobody_answered").toLowerCase();
    expect(detail).toContain("decline");
    expect(detail).toContain("declined to leave details");
    expect(detail).toContain("do not push");
  });

  it("keeps the exhausted-ladder and refused-dials truths", () => {
    expect(transferFailedDetail("nobody_answered").toLowerCase()).toContain(
      "do not call this tool again"
    );
    expect(transferFailedDetail("dials_refused").toLowerCase()).toContain(
      "nobody was actually rung"
    );
  });
});

describe("resolveCallbackNumber", () => {
  // The spoken form is grouped 3-3-4, exactly the digits of 555-011-1222:
  // "oh one one" is 011 and "one two two two" is 1222.
  it("normalizes a spoken digit-word number to E.164", () => {
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "five five five, oh one one, one two two two" },
        callerIdE164: "+15550133344",
        businessNumbers: []
      })
    ).toEqual({ e164: "+15550111222", source: "confirmed" });
  });

  it("normalizes digits with separators", () => {
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "(555) 011-1222" },
        callerIdE164: "",
        businessNumbers: []
      })
    ).toEqual({ e164: "+15550111222", source: "confirmed" });
  });

  it("accepts an 11-digit number starting with 1", () => {
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "1-555-011-1222" },
        callerIdE164: "",
        businessNumbers: []
      })
    ).toEqual({ e164: "+15550111222", source: "confirmed" });
  });

  it("rejects too short and too long captured values", () => {
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "555 12" },
        callerIdE164: "",
        businessNumbers: []
      })
    ).toBeNull();
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "5550111222333" },
        callerIdE164: "",
        businessNumbers: []
      })
    ).toBeNull();
  });

  it("rejects a repeated single digit", () => {
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "555-555-5555" },
        callerIdE164: "",
        businessNumbers: []
      })
    ).toBeNull();
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "0000000000" },
        callerIdE164: "+15550133344",
        businessNumbers: []
      })
    ).toEqual({ e164: "+15550133344", source: "caller_id" });
  });

  it("rejects a repeated single digit in the national part of an 11-digit number starting with 1", () => {
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "1-555-555-5555" },
        callerIdE164: "",
        businessNumbers: []
      })
    ).toBeNull();
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "1-000-000-0000" },
        callerIdE164: "",
        businessNumbers: []
      })
    ).toBeNull();
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "555-555-5555" },
        callerIdE164: "",
        businessNumbers: []
      })
    ).toBeNull();
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "1-555-011-1222" },
        callerIdE164: "",
        businessNumbers: []
      })
    ).toEqual({ e164: "+15550111222", source: "confirmed" });
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "1-555-555-5555" },
        callerIdE164: "+15550133344",
        businessNumbers: []
      })
    ).toEqual({ e164: "+15550133344", source: "caller_id" });
  });

  it("treats 'this number' as no captured number and falls back to caller ID", () => {
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "this number" },
        callerIdE164: "+15550133344",
        businessNumbers: []
      })
    ).toEqual({ e164: "+15550133344", source: "caller_id" });
  });

  it("falls back to caller ID when nothing was captured", () => {
    expect(
      resolveCallbackNumber({
        captured: {},
        callerIdE164: "+15550133344",
        businessNumbers: []
      })
    ).toEqual({ e164: "+15550133344", source: "caller_id" });
  });

  it("rejects empty, anonymous, restricted, and unknown caller IDs", () => {
    for (const callerId of ["", "anonymous", "Anonymous", "restricted", "unknown", "private"]) {
      expect(
        resolveCallbackNumber({ captured: {}, callerIdE164: callerId, businessNumbers: [] })
      ).toBeNull();
    }
  });

  it("rejects a business number as caller ID", () => {
    expect(
      resolveCallbackNumber({
        captured: {},
        callerIdE164: "+15550133344",
        businessNumbers: ["+15550133344"]
      })
    ).toBeNull();
  });

  it("rejects a captured business number and falls back to caller ID", () => {
    expect(
      resolveCallbackNumber({
        captured: { callback_phone: "+15550133344" },
        callerIdE164: "+15550139999",
        businessNumbers: ["+15550133344"]
      })
    ).toEqual({ e164: "+15550139999", source: "caller_id" });
  });

  it("returns null when neither a captured number nor a caller ID is valid", () => {
    expect(
      resolveCallbackNumber({ captured: {}, callerIdE164: "", businessNumbers: [] })
    ).toBeNull();
  });
});

describe("composeIntakeLeadSms: failed transfer, no pickup", () => {
  const base = {
    businessName: "Acme",
    transcript: "",
    maxChars: 3000
  };

  it("case 1: prints the transfer lines with the normalized confirmed number", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: {
        name: "Pat Example",
        callback_phone: "five five five, oh one one, one two two two"
      },
      callDirection: "outbound",
      leadE164: "+15550133344",
      transferFailed: true,
      transferCallerIdE164: "+15550133344",
      callerTurns: 3,
      callDurationSec: 120
    });
    expect(text).toContain("Transfer not answered, caller wants a callback.");
    expect(text).toContain("Callback: +15550111222 (confirmed on the call)");
    expect(text).toContain("Name: Pat Example");
    // The captured field renders once, through the transfer block, not
    // also as a raw "Callback:" line with the spoken words.
    expect(text).not.toContain("five five five");
    expect(text.split("Callback:").length - 1).toBe(1);
  });

  it("case 2: a refusal prints the declined line and the caller ID, never an invented callback", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: { notes: "declined to leave details" },
      callDirection: "outbound",
      leadE164: "+15550133344",
      transferFailed: true,
      transferCallerIdE164: "+15550133344",
      callerTurns: 3,
      callDurationSec: 120
    });
    expect(text).toContain("Caller declined to leave details.");
    expect(text).toContain("Caller ID: +15550133344");
    expect(text).not.toContain("Callback: +15550133344 (caller ID)");
    expect(text).not.toContain("Callback: +15550133344 (confirmed on the call)");
  });

  it("case 2: a refusal with a name already captured still prints the declined copy", () => {
    // The name is often already in capture_lead on the outbound path, so
    // a number refusal must not read as a callback request.
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Pat Example", notes: "declined to leave details" },
      callDirection: "outbound",
      leadE164: "+15550133344",
      transferFailed: true,
      transferCallerIdE164: "+15550133344",
      callerTurns: 3,
      callDurationSec: 120
    });
    expect(text).toContain("Caller declined to leave details.");
    expect(text).toContain("Caller ID: +15550133344");
    expect(text).toContain("Name: Pat Example");
    expect(text).not.toContain("caller wants a callback");
    expect(text).not.toContain("Callback: +15550133344 (caller ID)");
  });

  it("case 2: a confirmed callback number wins over a declined note", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: {
        name: "Pat Example",
        notes: "declined to leave details",
        callback_phone: "+15550111222"
      },
      callDirection: "outbound",
      leadE164: "+15550133344",
      transferFailed: true,
      transferCallerIdE164: "+15550133344",
      callerTurns: 3,
      callDurationSec: 120
    });
    expect(text).toContain("Callback: +15550111222 (confirmed on the call)");
    expect(text).not.toContain("Caller declined to leave details.");
  });

  it("case 2: an anonymous caller ID with a refusal prints only 'No callback number available.'", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: { notes: "declined to leave details" },
      transferFailed: true,
      transferCallerIdE164: "anonymous",
      callerTurns: 2,
      callDurationSec: 60
    });
    expect(text).toContain("Caller declined to leave details.");
    expect(text).toContain("No callback number available.");
    expect(text).not.toContain("Caller ID:");
    expect(text).not.toContain("Callback:");
  });

  it("case 3: nothing captured falls back to caller ID", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: {},
      transferFailed: true,
      transferCallerIdE164: "+15550133344",
      callerTurns: 3,
      callDurationSec: 120
    });
    expect(text).toContain("Transfer not answered, caller wants a callback.");
    expect(text).toContain("Callback: +15550133344 (caller ID)");
  });

  it("case 3: an invalid captured number falls back to caller ID", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Pat Example", callback_phone: "555 12" },
      transferFailed: true,
      transferCallerIdE164: "+15550133344",
      callerTurns: 3,
      callDurationSec: 120
    });
    expect(text).toContain("Callback: +15550133344 (caller ID)");
    expect(text).not.toContain("555 12");
  });

  it("case 3: a repeated-digit captured number with a leading 1 falls back to caller ID, never confirmed", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Pat Example", callback_phone: "1-555-555-5555" },
      transferFailed: true,
      transferCallerIdE164: "+15550133344",
      callerTurns: 3,
      callDurationSec: 120
    });
    expect(text).toContain("Callback: +15550133344 (caller ID)");
    expect(text).not.toContain("confirmed on the call");
    expect(text).not.toContain("+15555555555");
  });

  it("case 3: a business number as caller ID is rejected", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: {},
      transferFailed: true,
      transferCallerIdE164: "+15550133344",
      transferBusinessNumbers: ["+15550133344"],
      callerTurns: 3,
      callDurationSec: 120
    });
    expect(text).toContain("No callback number available.");
    expect(text).not.toContain("Callback: +15550133344");
  });

  it("case 3: no valid number at all prints 'No callback number available.'", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: {},
      transferFailed: true,
      transferCallerIdE164: "",
      callerTurns: 3,
      callDurationSec: 120
    });
    expect(text).toContain("No callback number available.");
  });

  it("case 4: a teammate pickup leaves the summary byte-identical", () => {
    // transfer_initiated, no transfer_failed: the summary is built
    // without the new field, exactly as before this change. The new
    // code only adds lines when transferFailed is true, so passing
    // transferFailed: false must not move a single character.
    const args = {
      ...base,
      lead: { name: "Pat Example", phone: "+15550133344" },
      transferFromE164: "+14155550109",
      transcript: "AI: Hi\nClient: I want to sell"
    };
    const before = composeIntakeLeadSms(args);
    expect(composeIntakeLeadSms({ ...args, transferFailed: false })).toBe(before);
    expect(before).not.toContain("Transfer not answered");
  });

  it("case 4: a transfer_failed stamp with callerTurns 0 adds no transfer lines", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Pat Example", callback_phone: "+15550111222" },
      transferFailed: true,
      callerTurns: 0,
      callDurationSec: 120
    });
    expect(text).not.toContain("Transfer not answered");
    expect(text).not.toContain("confirmed on the call");
    expect(text).not.toContain("(caller ID)");
    expect(text).not.toContain("No callback number available.");
  });

  it("no transfer failure adds no transfer lines", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Pat Example", callback_phone: "+15550111222" },
      callerTurns: 3,
      callDurationSec: 120
    });
    expect(text).not.toContain("Transfer not answered");
    // The captured field still renders through the normal path.
    expect(text).toContain("Callback: +15550111222");
  });
});

describe("extractIntakeAlertContext reads the transfer_failed stamp", () => {
  it("reads transfer_failed true off the session context", () => {
    const ctx = extractIntakeAlertContext({ transfer_failed: true, machine_detected: false });
    expect(ctx.transferFailed).toBe(true);
  });

  it("defaults transferFailed to false and requires a literal true", () => {
    expect(extractIntakeAlertContext({}).transferFailed).toBe(false);
    expect(extractIntakeAlertContext({ transfer_failed: 1 }).transferFailed).toBe(false);
    expect(extractIntakeAlertContext({ transfer_failed: "yes" }).transferFailed).toBe(false);
  });
});

describe("wiring pins: transfer_failed reaches the owner SMS", () => {
  it("index.ts reads transfer_failed into the alert context and passes it on", () => {
    // The close handler reads the live session and passes the stamp into
    // sendIntakeLeadSms, which hands it to composeIntakeLeadSms.
    expect(index).toContain("transferFailed: alertCtx.transferFailed");
    const sendAt = index.indexOf("const text = composeIntakeLeadSms({");
    expect(sendAt).toBeGreaterThan(-1);
    const composeCall = index.slice(sendAt, sendAt + 800);
    expect(composeCall).toContain("transferFailed");
    expect(composeCall).toContain("transferCallerIdE164");
    expect(composeCall).toContain("transferBusinessNumbers");
  });

  it("index.ts sends the summary to both notify and also_notify, deduped when equal", () => {
    // The recipients list is built once per close event; a copy to the
    // owner only goes out when it differs from the primary recipient.
    expect(index).toContain("intakeAlsoNotifyE164 !== intakeNotifyE164");
    const recipientsAt = index.indexOf("const recipients = [");
    expect(recipientsAt).toBeGreaterThan(-1);
    const recipients = index.slice(recipientsAt, recipientsAt + 400);
    expect(recipients).toContain("intakeNotifyE164");
    expect(recipients).toContain("intakeAlsoNotifyE164");
  });

  it("capture_lead declares callback_phone only when a transfer capability exists", () => {
    // The bridge gates the field on the same condition that registers
    // the transfer tool for an intake session: opts.transfer plus
    // intake.allowTransfer. A session without a transfer capability
    // never offers the field, so the model cannot ask for a number
    // outside a failed transfer.
    expect(bridge).toContain("callback_phone");
    const gateAt = bridge.indexOf("callback_phone");
    expect(gateAt).toBeGreaterThan(-1);
    const window = bridge.slice(Math.max(0, gateAt - 1200), gateAt + 200);
    expect(window).toContain("opts.transfer");
    expect(window).toContain("allowTransfer");
  });
});
