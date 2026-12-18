import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  composeIntakeLeadSms,
  coordinatorGreetingCue,
  intakeSystemInstruction
} from "../vps/voice-bridge/src/intake";
import {
  forwardCallbackBookedStart,
  forwardCallbackTitle,
  shapeForwardCallbackBooking
} from "../vps/voice-bridge/src/forward-callback";
import {
  inboundForwardFailedDetail,
  transferFailedDetail
} from "../vps/voice-bridge/src/transfer-live-lead";

const FIELDS = ["name", "phone", "email", "address", "price", "timeframe", "notes"];

function forwardInstruction(canBook: boolean): string {
  return intakeSystemInstruction(
    "Acme Realty",
    "Hi, this is Acme Realty. Thanks for connecting us.",
    "America/Phoenix",
    FIELDS,
    true,
    undefined,
    false,
    undefined,
    undefined,
    false,
    false,
    undefined,
    false,
    undefined,
    null,
    { agentName: "Gabrielle Mota", canBook }
  );
}

describe("inbound warm forward: system instruction", () => {
  it("tries the transfer first, asks for the number, and keeps the full field list", () => {
    const instr = forwardInstruction(true);
    expect(instr).toContain("taking a live referral call");
    expect(instr).toContain("one moment while I get Gabrielle Mota on the line");
    expect(instr).toContain("transfer_to_owner");
    expect(instr).toContain("may belong to the referral service");
    expect(instr).toContain("name, phone, email, address, price, timeframe, notes");
    expect(instr).not.toContain("NEVER ask for their phone number");
    expect(instr).not.toContain("making a follow-up call the office asked you to place");
  });

  it("books a phone call back with the teammate only when the tools exist", () => {
    const withBook = forwardInstruction(true);
    expect(withBook).toContain("calendar_find_slots");
    expect(withBook).toContain('"Phone call back with Gabrielle Mota"');
    expect(withBook).toContain("startLocal");
    expect(withBook).toContain("Never use the calendar tools before the transfer has been tried");
    const noBook = forwardInstruction(false);
    expect(noBook).not.toContain("calendar_find_slots");
    expect(noBook).toContain("Gabrielle Mota will call them back soon");
  });

  it("drops the seller-only number-first and vague follow-up lines", () => {
    const instr = forwardInstruction(true);
    expect(instr).not.toContain("YOUR FIRST PRIORITY is their phone number");
    expect(instr).not.toContain("someone from the team will be in touch shortly");
  });

  it("leaves the plain inbound and the outbound transfer prompts unchanged", () => {
    const plain = intakeSystemInstruction("Acme", undefined, null, []);
    expect(plain).toContain("YOUR FIRST PRIORITY is their phone number");
    expect(plain).not.toContain("taking a live referral call");
    const outbound = intakeSystemInstruction("Acme", undefined, null, [], false, {
      agentName: "Dave"
    });
    expect(outbound).toContain("making a follow-up call the office asked you to place");
    expect(outbound).not.toContain("calendar_find_slots");
  });
});

describe("inbound warm forward: greeting cue", () => {
  it("names the teammate and the transfer tool", () => {
    const cue = coordinatorGreetingCue("Hi there", "inbound_forward", "Gabrielle Mota");
    expect(cue).toContain('("Hi there")');
    expect(cue).toContain("Gabrielle Mota");
    expect(cue).toContain("transfer_to_owner");
    // Dec 18 audit fast path: transfer first, no pre-transfer callback ask.
    expect(cue).not.toContain("best callback number");
    expect(cue).toContain("Do not ask for a callback number or email before the transfer");
  });
});

describe("inbound warm forward: failure detail", () => {
  it("sends the model to book the call back and forbids retrying", () => {
    const d = inboundForwardFailedDetail("nobody_answered", "Gabrielle Mota", true);
    expect(d).toContain("Gabrielle Mota could not pick up");
    expect(d).toContain("calendar_book_appointment");
    expect(d).toContain("Phone call back with Gabrielle Mota");
    expect(d).toContain("do not read the voicemail script");
    expect(d).toContain("Do not call transfer_to_owner again");
    expect(d).not.toContain("never name a specific time or person");
  });

  it("never blames the teammate when no phone rang", () => {
    const d = inboundForwardFailedDetail("dials_refused", "Gabrielle Mota", false);
    expect(d).toContain("nobody was actually rung");
    expect(d).not.toContain("calendar_");
    expect(d).toContain("Gabrielle Mota will call them back soon");
  });

  it("leaves the outbound failure detail as it was", () => {
    expect(transferFailedDetail("nobody_answered")).toContain(
      "never name a specific time or person"
    );
  });
});

describe("forward call back booking helpers", () => {
  it("titles the event and backfills phone and name from the capture", () => {
    const out = shapeForwardCallbackBooking(
      { startIso: "2026-12-09T10:00:00-07:00", endIso: "2026-12-09T10:30:00-07:00", summary: "Callback" },
      { agentName: "Gabrielle Mota", capturedPhone: "+15550100000", capturedName: "Pat Example" }
    );
    expect(out.summary).toBe("Phone call back with Gabrielle Mota: Pat Example");
    expect(out.attendeeName).toBe("Pat Example");
    expect(out.attendeePhone).toBe("+15550100000");
    expect(String(out.notes)).toContain("Call Pat Example at +15550100000.");
    expect(String(out.notes)).toContain("Callback");
    expect(out.startIso).toBe("2026-12-09T10:00:00-07:00");
  });

  it("keeps the model's own phone and never invents one", () => {
    const own = shapeForwardCallbackBooking(
      { attendeeName: "Pat", attendeePhone: "+15550100001", summary: "x" },
      { agentName: "Gabrielle Mota", capturedPhone: "+15550100000" }
    );
    expect(own.attendeePhone).toBe("+15550100001");
    const none = shapeForwardCallbackBooking(
      { attendeeName: "Pat", attendeePhone: "  ", summary: "x" },
      { agentName: undefined }
    );
    expect("attendeePhone" in none).toBe(false);
    expect(none.summary).toBe("Phone call back: Pat");
    expect(forwardCallbackTitle("  ")).toBe("Phone call back");
  });

  it("reads startLocal only from a real booking", () => {
    expect(forwardCallbackBookedStart({ ok: true, data: { eventId: "e", startLocal: "Wed Dec 9, 10:00 AM MST" } })).toBe(
      "Wed Dec 9, 10:00 AM MST"
    );
    expect(forwardCallbackBookedStart({ ok: true, detail: "already_booked", data: { startLocal: "Wed 10 AM" } })).toBe(
      "Wed 10 AM"
    );
    expect(forwardCallbackBookedStart({ ok: false, data: { startLocal: "x" } })).toBeNull();
    expect(
      forwardCallbackBookedStart({ ok: true, detail: "booking_link_created", data: { startLocal: "x" } })
    ).toBeNull();
    expect(forwardCallbackBookedStart({ ok: true, data: {} })).toBeNull();
  });
});

describe("owner summary: booked call back and callback number", () => {
  const base = {
    businessName: "Acme Realty",
    transcript: "AI: Hi\nClient: Hello, I want to sell",
    maxChars: 1500
  };

  it("puts the booked day and time right under the title", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Pat Example", phone: "+15550100000", price: "$450k" },
      callbackBooking: { startLocal: "Wed Dec 9, 10:00 AM MST", withName: "Gabrielle Mota" }
    });
    const lines = text.split("\n");
    expect(lines[1]).toBe(
      "Callback booked: Wed Dec 9, 10:00 AM MST (phone call back with Gabrielle Mota)"
    );
    expect(text).toContain("$450k");
  });

  it("omits the line when nothing was booked and on outbound calls", () => {
    expect(composeIntakeLeadSms({ ...base, lead: { name: "Pat" } })).not.toContain("Callback booked");
    expect(
      composeIntakeLeadSms({
        ...base,
        lead: { name: "Pat" },
        callDirection: "outbound",
        callbackBooking: { startLocal: "Wed 10 AM" }
      })
    ).not.toContain("Callback booked");
  });

  it("uses the captured phone as the confirmed callback exactly once on a failed forward", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Pat Example", phone: "+15550100000" },
      transferFailed: true,
      callerTurns: 2,
      phoneIsCallback: true
    });
    expect(text).toContain("Callback: +15550100000 (confirmed on the call)");
    expect(text.split("+15550100000").length - 1).toBe(1);
  });

  it("without the flag keeps the old failed-transfer block", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Pat Example", phone: "+15550100000" },
      transferFailed: true,
      callerTurns: 2
    });
    expect(text).toContain("No callback number available.");
  });
});

describe("bridge wiring (source guards)", () => {
  const bridge = readFileSync("vps/voice-bridge/src/gemini-telnyx-bridge.ts", "utf8");
  const index = readFileSync("vps/voice-bridge/src/index.ts", "utf8");

  it("registers only the two booking tools on a forward session and gates them", () => {
    expect(bridge).toMatch(
      /intakeInboundForward && voiceToolsReady && opts\.voiceTools[\s\S]{0,300}calendar_find_slots" \|\| decl\.name === "calendar_book_appointment"/
    );
    expect(bridge).toContain('detail: "forward_not_tried"');
    expect(bridge).toContain('toolCfg = { ...toolCfg, callerE164: "" }');
  });

  it("keeps phone on the forward capture list and skips callback_phone", () => {
    expect(bridge).toContain(
      '(Boolean(intake?.allowTransfer) && !intakeInboundForward) || opts.direction === "outbound"'
    );
    expect(bridge).toContain("opts.transfer && intake?.allowTransfer && !intakeInboundForward");
  });

  it("marks inbound reach ladders as forwards and passes the booking to the summary", () => {
    expect(index).toContain('if (callDirection === "inbound") intake.inboundForward = true;');
    expect(index).toContain("callbackBooking: geminiGetCallbackBooking?.() ?? undefined");
    expect(index).toContain("phoneIsCallback: intake.inboundForward === true");
  });
});
