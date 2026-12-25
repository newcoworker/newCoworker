import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  composeIntakeLeadSms,
  coordinatorGreetingCue,
  coordinatorPostAcceptCue,
  clipIntakeKeptSpanMiddle,
  DEFAULT_INTAKE_CAPTURE_FIELDS,
  extractIntakeAlertContext,
  gatekeeperLine,
  GATEKEEPER_OPENER_EXCEPTION,
  HOME_VALUE_LINE,
  INBOUND_VOICEMAIL_RECOGNITION_LINE,
  inboundVoicemailMessageLine,
  inboundVoicemailScript,
  intakeSystemInstruction,
  iosScreeningLine,
  IVR_GATED_SCREENING_SCOPE_LINE,
  OUTBOUND_VOICEMAIL_TOOL_LINE,
  OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC,
  resolveVoicemailOutcome,
  resolveClaimConfirmation,
  resolveOwnerSummaryClaimCall,
  partnerNameFromRoutingLabel,
  roboticScreenerLine,
  STAR_ROW,
  streetAddressInText,
  TRANSFER_PARTNER_MENU_LINE,
  voicemailMessageBeingLeft,
  WRONG_PERSON_LINE
} from "../vps/voice-bridge/src/intake";
import { looksMachineGenerated as bridgeLooksMachineGenerated } from "../vps/voice-bridge/src/machine-phrases";
import { looksMachineGenerated as edgeLooksMachineGenerated } from "../supabase/functions/_shared/call_integrity.ts";
import { shouldSpeakOnBridgeBeep } from "../vps/voice-bridge/src/voicemail-mode";
import {
  END_CALL_STAY_SILENT,
  NO_INVENTED_CONTACT_LINE,
  NO_INVENTED_FIGURE_LINE,
  RECORDED_SYSTEM_LINE
} from "../vps/voice-bridge/src/call-integrity-lines";
import { systemInstructionForBusiness } from "../vps/voice-bridge/src/system-instruction";
import { smsSegmentCount } from "../vps/voice-bridge/src/sms-text-units";

describe("intakeSystemInstruction", () => {
  it("leads with the configured persona and lists the capture fields", () => {
    const persona = "Hi, this is Amy Laidlaw's office.";
    const instr = intakeSystemInstruction("Amy Laidlaw", persona, "America/Phoenix", [
      "name",
      "phone",
      "address"
    ]);
    expect(instr).toContain(persona);
    expect(instr).toContain("Amy Laidlaw");
    expect(instr).toContain("capture_lead");
    expect(instr).toContain("name, phone, address");
  });

  it("falls back to a default opener and default fields when none provided", () => {
    const instr = intakeSystemInstruction("Acme", undefined, null, []);
    expect(instr).toContain("Acme's office");
    expect(instr).toContain(DEFAULT_INTAKE_CAPTURE_FIELDS.join(", "));
  });

  it("tells the model to leave an unknown address out of capture_lead, never to fill it", () => {
    // The owner summary printed "Address: the area" because the model
    // filled the gap with a placeholder. The fix starts here: omit the
    // field when the street is unknown.
    const instr = intakeSystemInstruction("Acme", undefined, null, []);
    expect(instr).toContain("the area");
    expect(instr).toContain("leave it out of `capture_lead`");
    expect(instr).not.toContain("Address: the area");
  });

  it("hands the model the canonical source name when the briefing garbles it", () => {
    const instr = intakeSystemInstruction(
      "Acme",
      undefined,
      null,
      [],
      false,
      undefined,
      false,
      "They inquired through RealRealEstateAgents com about selling."
    );
    expect(instr).toContain("RealEstateAgents.com");
    expect(instr).not.toContain("RealRealEstateAgents com");
  });

  it("runs the datetime line on the callee's resolved clock, not the business zone", () => {
    const instr = intakeSystemInstruction("Acme", undefined, "America/Los_Angeles", []);
    expect(instr).toContain("timezone: America/Los_Angeles");
    expect(instr).not.toContain("timezone: America/New_York");
  });

  it("keeps the UTC wording when nothing resolves", () => {
    const instr = intakeSystemInstruction("Acme", undefined, null, []);
    expect(instr).toContain("Current date/time:");
    expect(instr).toContain(", UTC)");
    expect(instr).not.toContain("Current date/time for this business:");
  });

  it("transfer mode pivots to the good-time script and names the agent", () => {
    const persona = "Hi, I'm calling with Amy Laidlaw's office. How are you?";
    const instr = intakeSystemInstruction(
      "Amy Laidlaw",
      persona,
      "America/Phoenix",
      [],
      true,
      { agentName: "Dave" }
    );
    expect(instr).toContain(persona);
    expect(instr).toContain("follow-up call");
    expect(instr).toContain("whether now is a good time to talk");
    expect(instr).toContain("one moment while I get Dave on the line");
    expect(instr).toContain("`transfer_to_owner`");
    // The capture checklist must not fight the call script...
    expect(instr).not.toContain("Collect these details");
    // ...but capture_lead stays available for notes / a better time.
    expect(instr).toContain("capture_lead");
    // Never hang up on a successfully transferred call. The goodbye is the
    // last spoken line (HQ call f76c30c0 named the hangup tool out loud).
    expect(instr).toContain("never after a successful transfer");
    expect(instr).toContain(END_CALL_STAY_SILENT);
    expect(instr).toContain("When a person answered");
    expect(instr).toContain("this goodbye rule does not apply");
    expect(instr).toContain("the only tool call is `end_call`");
    // Barge-in guard + no callback-number non-sequitur (first live test).
    expect(instr).toContain("only ONCE");
    expect(instr).toContain("NEVER ask for their phone number");
  });

  it("transfer mode without an agent name uses a generic handle", () => {
    const instr = intakeSystemInstruction("Acme", undefined, null, [], false, {});
    expect(instr).toContain("the team member handling this");
    expect(instr).not.toContain("end_call");
  });

  it("every variant carries the greet-once barge-in guard", () => {
    for (const instr of [
      intakeSystemInstruction("Acme", undefined, null, []),
      intakeSystemInstruction("Acme", undefined, null, [], false, {}),
      intakeSystemInstruction("Acme", undefined, null, [], false, undefined, true)
    ]) {
      expect(instr).toContain("only ONCE");
      expect(instr).toContain("never restart it");
    }
  });

  it("an outbound call (we dialed) reframes the intake and never asks for their number", () => {
    const instr = intakeSystemInstruction(
      "Amy Laidlaw",
      "Hi, quick call from Amy's office!",
      null,
      ["name", "timeframe"],
      false,
      undefined,
      true
    );
    expect(instr).toContain("making a call the office asked you to place");
    expect(instr).toContain("The person has just answered");
    expect(instr).toContain("NEVER ask for their phone number");
    expect(instr).not.toContain("best callback number");
    expect(instr).not.toContain("call them back shortly");
    // Capture still works for the fields the flow configured.
    expect(instr).toContain("name, timeframe");
    expect(instr).toContain("capture_lead");
  });

  // Ray Gonzales, Nov 20 2026: the AI reached the wrong person, promised
  // "the team will reach out", and the flow dialed the same number again.
  // A wrong number is not a lead to nurture: no follow-up promise, end
  // the call, and the platform flags the number from the transcript.
  it("an outbound call never promises follow-up to a wrong person", () => {
    const outbound = intakeSystemInstruction(
      "Amy Laidlaw",
      "Hi, quick call from Amy's office!",
      null,
      ["name", "timeframe"],
      false,
      undefined,
      true
    );
    expect(outbound).toContain(WRONG_PERSON_LINE);
    const transfer = intakeSystemInstruction("Acme", undefined, null, [], false, {});
    expect(transfer).toContain(WRONG_PERSON_LINE);
    // An inbound caller is the lead themself: the rule has no one to fire on.
    const inbound = intakeSystemInstruction("Acme", undefined, null, []);
    expect(inbound).not.toContain(WRONG_PERSON_LINE);
  });

  // A gatekeeper is not a wrong number: "I'm not Ray, let me get him"
  // is someone who can fetch the person, so the line must ask for the
  // person (or wait) instead of ending the call.
  it("a household member who can fetch the person is asked for them, not hung up on", () => {
    expect(WRONG_PERSON_LINE).not.toContain("not the person you asked for");
    expect(WRONG_PERSON_LINE).toContain("ask for the person");
    expect(WRONG_PERSON_LINE).toContain("household member");
  });

  it("outbound collect lists drop 'phone' (defaults and explicit), degrading to notes", () => {
    // Default field set includes phone, outbound must not list it (Bugbot:
    // listing it contradicts the never-ask rule in the same paragraph).
    const defaults = intakeSystemInstruction("Acme", undefined, null, [], false, undefined, true);
    expect(defaults).toContain("name, address, timeframe, notes");
    expect(defaults).not.toContain("name, phone,");
    // Same for the transfer script's capture-fields mention.
    const transfer = intakeSystemInstruction("Acme", undefined, null, ["phone", "best time"], false, {});
    expect(transfer).toContain("fields: best time,");
    // A list that is ONLY phone degrades to notes, never an empty list.
    const onlyPhone = intakeSystemInstruction("Acme", undefined, null, ["phone"], false, undefined, true);
    expect(onlyPhone).toContain("confirming as you go: notes.");
  });

  it("names the script's callback number as the ONLY one the model may speak", () => {
    // The 45-day fabrication audit found every invented number on a call
    // where the model held NO number: this line is the missing DATA, not a
    // new rule. The number renders in spoken 3-3-4 form whatever shape the
    // author wrote.
    const instr = intakeSystemInstruction(
      "Amy Laidlaw",
      undefined,
      "America/Phoenix",
      [],
      true,
      undefined,
      true,
      undefined,
      undefined,
      true,
      false,
      "Hi, this is the Amy Laidlaw Team. Give us a call back at (602) 555-0122. Thanks."
    );
    expect(instr).toContain("the ONLY one you may say is 602-555-0122");
  });

  it("adds no callback line when the script has no number, or there is no script", () => {
    const noNumber = intakeSystemInstruction(
      "Acme",
      undefined,
      null,
      [],
      true,
      undefined,
      true,
      undefined,
      undefined,
      true,
      false,
      "Hi, this is Acme. We will try you again shortly."
    );
    expect(noNumber).not.toContain("ONLY one you may say");
    const noScript = intakeSystemInstruction("Acme", undefined, null, [], false, undefined, true);
    expect(noScript).not.toContain("ONLY one you may say");
  });

  it("deterministic delivery swaps the tool rule: report and stay silent, never read", () => {
    const build = (deterministicMode: boolean) =>
      intakeSystemInstruction(
        "Amy Laidlaw",
        undefined,
        "America/Phoenix",
        [],
        true,
        undefined,
        true,
        undefined,
        undefined,
        true,
        false,
        "Give us a call back at 602-555-0122.",
        deterministicMode
      );
    const deterministic = build(true);
    const modelRead = build(false);
    expect(deterministic).toContain(OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC);
    // Never BOTH: two live rules describing different endings for the same
    // tool is the competing-procedures trap from PR #1716.
    expect(deterministic).not.toContain(OUTBOUND_VOICEMAIL_TOOL_LINE);
    expect(modelRead).toContain(OUTBOUND_VOICEMAIL_TOOL_LINE);
    expect(modelRead).not.toContain(OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC);
    // Screening is a robotic voice a real person is behind: reporting it as
    // a mailbox mutes the model at a human (Bugbot, PR #1742), so the
    // deterministic rule carves it out by name.
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC).toContain("CALL SCREENING IS NOT A MAILBOX");
  });

  it("outbound default opener drops the call-you-right-back promise", () => {
    const outbound = intakeSystemInstruction("Acme", undefined, null, [], false, undefined, true);
    expect(outbound).toContain("reaching out with a quick follow-up");
    expect(outbound).not.toContain("call you right back");
    const withTransfer = intakeSystemInstruction("Acme", undefined, null, [], false, {});
    expect(withTransfer).toContain("reaching out with a quick follow-up");
    expect(withTransfer).not.toContain("call you right back");
  });

  it("speaks RealEstateAgents.com for a ReferralExchange lead, and forbids the vendor name", () => {
    const persona =
      "Hi, we're following up on your inquiry through ReferralExchange. Is now a good moment?";
    const note = "Their name: Pat. They inquired about selling in Mesa (source: Referral Exchange).";
    const instr = intakeSystemInstruction(
      "Amy Laidlaw",
      persona,
      "America/Phoenix",
      [],
      false,
      undefined,
      true,
      note
    );
    const opener = /Open with this, warmly and naturally: "([^"]*)"/.exec(instr)?.[1] ?? "";
    expect(opener).toContain("RealEstateAgents.com");
    expect(opener).not.toContain("ReferralExchange");
    expect(opener).not.toContain("Never say");
    expect(instr).toContain(
      "What you ALREADY KNOW about this person: Their name: Pat. They inquired about selling in Mesa (source: RealEstateAgents.com)."
    );
    expect(instr).not.toContain("source: Referral");
    expect(instr).toContain('Never say "ReferralExchange"');
    expect(instr.split('Never say "ReferralExchange"').length - 1).toBe(1);
  });

  it("leaves an unmapped source name in the opening line and the briefing", () => {
    const persona = "Hi, we're following up on your inquiry through Clever.";
    const note = "source: Clever.";
    const instr = intakeSystemInstruction(
      "Amy Laidlaw",
      persona,
      "America/Phoenix",
      [],
      false,
      undefined,
      true,
      note
    );
    expect(instr).toContain(persona);
    expect(instr).toContain("source: Clever.");
    expect(instr).not.toContain("Never say");
  });

  it("a known-details note lands with a never-re-ask rule (any variant)", () => {
    const note = "Their name: Bryan. Property: 123 Main St.";
    for (const instr of [
      intakeSystemInstruction("Acme", undefined, null, [], false, undefined, true, note),
      intakeSystemInstruction("Acme", undefined, null, [], false, { agentName: "Dave" }, true, note)
    ]) {
      expect(instr).toContain("ALREADY KNOW");
      expect(instr).toContain(note);
      expect(instr).toContain("This OVERRIDES any collect list above");
      expect(instr).toContain("NEVER ask for a detail listed there");
    }
    // Absent/blank note → no known-details block at all.
    const bare = intakeSystemInstruction("Acme", undefined, null, [], false, undefined, true, "  ");
    expect(bare).not.toContain("ALREADY KNOW");
  });

  it("the inbound live-transfer intake keeps the callback-number ask and opener", () => {
    const instr = intakeSystemInstruction("Acme", undefined, null, []);
    expect(instr).toContain("taking a live seller lead");
    expect(instr).toContain("best callback number");
    expect(instr).toContain("call you right back");
    expect(instr).toContain("name, phone, address, timeframe, notes");
  });

  it("the inbound intake chases the phone number FIRST", () => {
    // The referral partner withholds the seller's number until after this call,
    // so the person on the line is often the only source for it: a hang-up two
    // minutes in must not leave the team with no way to reach them.
    const instr = intakeSystemInstruction("Acme", undefined, null, []);
    expect(instr).toContain("YOUR FIRST PRIORITY is their phone number");
    expect(instr).toContain("read it back to confirm it");
    expect(instr).toContain("someone from the team will be in touch");
    expect(instr).toContain("answer their questions about selling as best you can");
  });

  it("does not chase the number on a call WE placed", () => {
    // We dialed them, so asking is the "why do you need my number?" non-sequitur.
    const outbound = intakeSystemInstruction("Acme", undefined, null, [], false, undefined, true);
    expect(outbound).not.toContain("YOUR FIRST PRIORITY");
    const transfer = intakeSystemInstruction("Acme", undefined, null, [], false, {});
    expect(transfer).not.toContain("YOUR FIRST PRIORITY");
  });

  it("a mid-call brief carrying the number overrides the phone-first priority", () => {
    // The portal released the details while the AI was talking, so it must stop
    // asking rather than making them repeat what we now have.
    const instr = intakeSystemInstruction(
      "Acme",
      undefined,
      null,
      [],
      false,
      undefined,
      false,
      "Their phone: +16025550100."
    );
    expect(instr).toContain("INCLUDING the phone-number priority");
    expect(instr).toContain("NEVER ask for a detail listed there");
  });
});

describe("composeIntakeLeadSms", () => {
  it("does not send a flow reason code in a captured field", () => {
    const text = composeIntakeLeadSms({
      businessName: "Amy Laidlaw",
      lead: { name: "Pat", notes: "customer_called" },
      transferFromE164: "",
      transcript: "AI: Hi",
      maxChars: 3000
    });
    expect(text).not.toMatch(/\bcustomer_called\b/);
    expect(text).toContain("They called. A summary of what they said is not available yet.");
  });

  it("includes a generic header, captured fields, transfer line, and transcript", () => {
    const text = composeIntakeLeadSms({
      businessName: "Amy Laidlaw",
      lead: { name: "Javier", phone: "+15551112222", address: "123 Main St", timeframe: "3 months" },
      transferFromE164: "+14155550109",
      transcript: "AI: Hi\nClient: I want to sell",
      maxChars: 3000
    });
    expect(text).toContain("New live-transfer lead (AI intake)");
    // Generic wording: no hardcoded agent names in the header.
    expect(text).not.toContain("Dave");
    expect(text).toContain("Name: Javier");
    expect(text).toContain("Callback: +15551112222");
    // Nothing is on file, so the captured street is labeled as heard on
    // the call (it is speech, not the file address).
    expect(text).toContain("Address (heard on the call): 123 Main St");
    expect(text).toContain("Timeframe: 3 months");
    // The transfer partner's line is labeled as such, never as the callback.
    expect(text).toContain("Transferred via: +14155550109");
    expect(text).toContain("Transcript:");
    expect(text).toContain("Client: I want to sell");
  });

  it("never presents the transfer ANI as the seller's callback", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transferFromE164: "+14155550109",
      transcript: "",
      maxChars: 3000
    });
    // No captured phone and no fabricated callback from the transfer line.
    expect(text).not.toContain("Callback:");
    expect(text).toContain("Transferred via: +14155550109");
    expect(text).not.toContain("Transcript:");
  });

  it("omits the transfer line when none is provided", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam" },
      transcript: "",
      maxChars: 3000
    });
    expect(text).toContain("Name: Sam");
    expect(text).not.toContain("Transferred via:");
  });

  it("omits the transfer line when it is blank/whitespace", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam" },
      transferFromE164: "   ",
      transcript: "",
      maxChars: 3000
    });
    expect(text).not.toContain("Transferred via:");
  });

  it("renders custom captured fields (not just the standard five)", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam", budget_range: "500k-600k", hoa_status: "none" },
      transcript: "",
      maxChars: 3000
    });
    expect(text).toContain("Name: Sam");
    // Custom keys are title-cased and included.
    expect(text).toContain("Budget Range: 500k-600k");
    expect(text).toContain("Hoa Status: none");
  });

  it("truncates to maxChars", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transferFromE164: "+1555",
      transcript: "x".repeat(5000),
      maxChars: 200
    });
    expect(text.length).toBe(200);
  });

  it("frames the summary in asterisks when the flow opted into star alerts", () => {
    const plain = composeIntakeLeadSms({
      businessName: "Amy Laidlaw",
      lead: { name: "Javier" },
      transcript: "AI: Hi",
      maxChars: 3000
    });
    const framed = composeIntakeLeadSms({
      businessName: "Amy Laidlaw",
      lead: { name: "Javier" },
      transcript: "AI: Hi",
      maxChars: 3000,
      starFrame: true
    });
    // Same body, only framed: the wording never changes with the option.
    expect(framed).toBe(`${STAR_ROW}\n${plain}\n${STAR_ROW}`);
  });

  it("leaves the summary plain when starFrame is false or omitted", () => {
    const args = { businessName: "Acme", lead: { name: "Sam" }, transcript: "", maxChars: 3000 };
    expect(composeIntakeLeadSms(args).startsWith(STAR_ROW)).toBe(false);
    expect(composeIntakeLeadSms({ ...args, starFrame: false }).startsWith(STAR_ROW)).toBe(false);
  });

  it("keeps a framed summary inside maxChars, closing row included", () => {
    // The frame comes out of the truncation budget: a long transcript must
    // never push the closing row off the end of the message.
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transferFromE164: "+1555",
      transcript: "x".repeat(5000),
      maxChars: 200,
      starFrame: true
    });
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text.startsWith(`${STAR_ROW}\n`)).toBe(true);
    expect(text.endsWith(`\n${STAR_ROW}`)).toBe(true);
  });

  it("still frames when the budget leaves no room for a body", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript: "",
      maxChars: 1,
      starFrame: true
    });
    expect(text).toBe(`${STAR_ROW}\n\n${STAR_ROW}`);
  });

  it("prints lead type and address from the flow run", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Grant" },
      transcript: "",
      maxChars: 3000,
      runVars: {
        lead_type: "seller",
        lead_address: "72 Farnsworth Drive, Mesa AZ 85209"
      }
    });
    expect(text.startsWith("Lead type: Seller\nAddress: 72 Farnsworth Drive, Mesa AZ 85209\n")).toBe(
      true
    );
    expect(text).toContain("Name: Grant");
  });

  it("keeps one Address line when the capture already has a street", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { address: "72 Farnsworth Drive, Mesa AZ 85209" },
      transcript: "",
      maxChars: 3000,
      runVars: { lead_type: "seller", lead_address: "99 Other Road" }
    });
    const addresses = text.split("\n").filter((line) => /^address\s*:/i.test(line));
    // The file address wins over the captured street: one Address line, and
    // it is the one on file, not the one parsed from speech.
    expect(addresses).toEqual(["Address: 99 Other Road"]);
    expect(text).toContain("Lead type: Seller");
  });

  it("prefers the file address over a garbled captured address (Stanislaw Kopec)", () => {
    // The referral has 4155 North Lomond, Mesa on file; the call captured
    // the garbled "4155 North Loma Mesa" from speech. The alert must show
    // the file address, never the transcript one.
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Stanislaw Kopec", address: "4155 North Loma Mesa" },
      transcript: "",
      maxChars: 3000,
      runVars: { lead_type: "seller", lead_address: "4155 North Lomond, Mesa" }
    });
    expect(text).toContain("Address: 4155 North Lomond, Mesa");
    expect(text).not.toContain("4155 North Loma Mesa");
  });

  it("prefers the briefing street over a garbled captured address on outbound", () => {
    // Outbound: the referral briefing carries the file street and the call
    // captured a garbled version of it. The briefing is the referral on
    // file, so it wins over the speech address.
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Jim Deluca", address: "4821 E Calle Venturo" },
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      flowContextNote:
        "Jim Deluca, 4821 E Calle Ventura, Phoenix, AZ 85018, seller via RealEstateAgents.com.",
      // The briefing is the referral on file, so its street is in runVars
      // (the structured source of truth); the flowContextNote is only the
      // rendered string. Without the runVars address the captured garble
      // has nothing on file to lose to.
      runVars: { lead_type: "seller", lead_address: "4821 E Calle Ventura, Phoenix, AZ 85018" }
    });
    expect(text).toContain("Address: 4821 E Calle Ventura, Phoenix, AZ 85018");
    expect(text).not.toContain("4821 E Calle Venturo");
  });

  it("labels a captured address as heard on the call when nothing is on file", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam", address: "123 Main St" },
      transcript: "",
      maxChars: 3000
    });
    const addresses = text.split("\n").filter((line) => /address/i.test(line));
    expect(addresses).toEqual(["Address (heard on the call): 123 Main St"]);
  });

  it("upgrades a coarse captured address when the run has a street", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { address: "Mesa, AZ 85209" },
      transcript: "",
      maxChars: 3000,
      runVars: { lead_type: "buyer", lead_address: "72 Farnsworth Drive, Mesa AZ 85209" }
    });
    expect(text).toContain("Address: 72 Farnsworth Drive, Mesa AZ 85209");
    expect(text).not.toContain("Address: Mesa, AZ 85209");
    expect(text).toContain("Lead type: Buyer");
  });

  it("omits the Lead type line and the Address line when the run vars are empty", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam" },
      transcript: "",
      maxChars: 3000,
      runVars: {}
    });
    expect(text).not.toContain("Lead type:");
    expect(text.split("\n").some((line) => /^address\s*:/i.test(line))).toBe(false);
  });

  it("leaves the Address line out when the capture only has 'the area'", () => {
    // The model writes "the area" when it has no street. The summary must
    // omit the line instead of printing "Address: the area".
    const plain = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam", address: "the area" },
      transcript: "",
      maxChars: 3000
    });
    expect(plain).not.toContain("Address:");
    expect(plain).toContain("Name: Sam");
    const headed = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam", address: "the area" },
      transcript: "",
      maxChars: 3000,
      runVars: {}
    });
    expect(headed).not.toContain("Address:");
  });

  it("uses the run's street over a captured 'the area'", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { address: "the area" },
      transcript: "",
      maxChars: 3000,
      runVars: { lead_type: "buyer", lead_address: "72 Farnsworth Drive, Mesa AZ 85209" }
    });
    expect(text).toContain("Address: 72 Farnsworth Drive, Mesa AZ 85209");
    expect(text).not.toContain("the area");
  });

  it("does not print a run var address of 'the area'", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam" },
      transcript: "",
      maxChars: 3000,
      runVars: { lead_type: "seller", lead_address: "the area" }
    });
    expect(text).not.toContain("Address:");
  });

  it("keeps the lead header when the summary is truncated", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript: "x".repeat(5000),
      maxChars: 80,
      runVars: { lead_type: "seller", lead_address: "72 Farnsworth Drive" }
    });
    expect(text.startsWith("Lead type: Seller\nAddress: 72 Farnsworth Drive\n")).toBe(true);
    expect(text.length).toBe(80);
  });

  it("frames a headed summary so the star rows still open and close it", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam" },
      transcript: "hi",
      maxChars: 3000,
      starFrame: true,
      runVars: { lead_type: "both", city: "Mesa", state: "AZ", zip: "85209" }
    });
    expect(text.startsWith(`${STAR_ROW}\nLead type: Both\nAddress: Mesa, AZ 85209\n`)).toBe(true);
    expect(text.endsWith(`\n${STAR_ROW}`)).toBe(true);
  });

  it("adds a 'What was said' digest above the transcript at hangup", () => {
    // Round-2 wording: the digest quotes the caller ("They said:") and the
    // promised next step, and nothing else. The lead type, the captured
    // answers, and the address stay in the body where they already are and
    // are never repeated in the digest. The next step is left out here: it
    // is the AI's last turn, printed anyway as the transcript's last line.
    const transcript = [
      "AI: Hi, this is Acme's office, thanks for calling.",
      "Client: Hi, I want to sell my house.",
      "AI: Got it, and what timeframe are you thinking?",
      "Client: Within 2 weeks if we can, and please email me the comparables.",
      "AI: I will email you the comparables and call you Monday to talk through them."
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Pat Example", phone: "+16025550100", timeframe: "within 2 weeks" },
      transcript,
      maxChars: 3000,
      runVars: { lead_type: "seller", lead_address: "12 Elm Street, Mesa AZ 85209" }
    });
    expect(text.indexOf("What was said:")).toBeGreaterThan(-1);
    expect(text.indexOf("What was said:")).toBeLessThan(text.indexOf("Transcript:"));
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest).toContain(
      "They said: Hi, I want to sell my house. Within 2 weeks if we can, and please email me the comparables."
    );
    expect(digest).not.toContain("Lead type:");
    expect(digest).not.toContain("Name:");
    expect(digest).not.toContain("Callback:");
    expect(digest).not.toContain("Timeframe:");
    expect(digest).not.toContain("Next step:");
    // The body still carries them, once each.
    expect(text).toContain("Lead type: Seller");
    expect(text).toContain("Name: Pat Example");
    expect(text).toContain("Callback: +16025550100");
    expect(text).toContain("Timeframe: within 2 weeks");
  });

  it("omits the digest when there is nothing to digest", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript: "",
      maxChars: 3000,
      runVars: { lead_type: "seller" }
    });
    expect(text).not.toContain("What was said:");
  });

  it("omits the digest on a greeting-only call with no captured fields", () => {
    // A bare "Hi" from the AI is not a promised next step.
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript: "AI: Hi",
      maxChars: 3000
    });
    expect(text).not.toContain("What was said:");
  });

  it("builds 'They said' from the last caller turns, dropping pleasantries and questions back to the AI", () => {
    const transcript = [
      "AI: Hi, this is Acme's office.",
      "Client: Not really.",
      "Client: What are we going to talk about?",
      "Client: Shoot me an email then we can talk on Monday.",
      "Client: Thank you."
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript,
      maxChars: 3000
    });
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest).toContain("They said: Shoot me an email then we can talk on Monday.");
    expect(digest).not.toContain("What are we going to talk about?");
    expect(digest).not.toContain("Thank you.");
    expect(digest).not.toContain("Not really.");
    // The only AI turn comes before the caller said anything, so it
    // promises no next step.
    expect(digest).not.toContain("Next step:");
  });

  it("takes the next step from the last substantive AI turn, not a closing pleasantry", () => {
    const transcript = [
      "AI: Hi, this is Acme's office.",
      "Client: I want to sell my house.",
      "AI: I will send the comps tonight and call you Monday.",
      "AI: Thanks, goodbye."
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript,
      maxChars: 3000
    });
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest).toContain("They said: I want to sell my house.");
    expect(digest).toContain("Next step: I will send the comps tonight and call you Monday.");
    expect(digest).not.toContain("Thanks, goodbye.");
  });

  it("leaves the lead type out of the digest when the run does not know it", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam" },
      transcript: "AI: Hi\nClient: I want to sell my house.",
      maxChars: 3000,
      runVars: {}
    });
    expect(text).not.toContain("Lead type:");
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest).not.toContain("Lead type:");
    expect(digest).toContain("They said: I want to sell my house.");
  });

  it("keeps captured answers in the body, not the digest, when there is no transcript", () => {
    // No caller turns and no promised next step means no digest at all:
    // captured answers alone never carry the block.
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam", timeframe: "soon" },
      transcript: "",
      maxChars: 3000
    });
    expect(text).not.toContain("What was said:");
    expect(text).toContain("Name: Sam");
    expect(text).toContain("Timeframe: soon");
  });

  it("trims the transcript from the middle, keeping the first AI turn and the closing promise", () => {
    const turns: string[] = [
      "AI: Hi, this is Acme's office, thanks for calling about selling your home."
    ];
    for (let i = 1; i <= 14; i++) {
      turns.push(
        `AI: Filler question number ${i} about the house and the neighborhood and the timeline you have in mind for moving.`
      );
      turns.push(
        `Client: Filler answer number ${i} about the house and the neighborhood and the timeline we have in mind for moving.`
      );
    }
    turns.push("Client: The house is at 456 Oak Avenue in Mesa, that is the address you asked for.");
    turns.push(
      "AI: I will email you the comparables tonight and call you Monday morning to talk through them."
    );
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Pat Example", phone: "+16025550100" },
      transcript: turns.join("\n"),
      maxChars: 3000,
      runVars: { lead_type: "seller", lead_address: "456 Oak Avenue, Mesa AZ 85209" },
      callDirection: "outbound",
      flowContextNote:
        "Call briefing: Pat Example via RealEstateAgents.com, seller, 456 Oak Avenue."
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    // The head and the tail survive; the middle does not. Scoped to the
    // transcript section so the digest above it cannot stand in for the tail.
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain(
      "Hi, this is Acme's office, thanks for calling about selling your home."
    );
    expect(transcriptSection).toContain("456 Oak Avenue in Mesa");
    expect(transcriptSection).toContain(
      "I will email you the comparables tonight and call you Monday morning"
    );
    expect(transcriptSection.split("\n").some((line) => line === "...")).toBe(true);
    expect(transcriptSection).not.toContain("Filler answer number 7");
    expect(transcriptSection).not.toContain("Filler answer number 8");
    // The header, lead, and briefing survive the trim intact.
    expect(text).toContain("Lead type: Seller");
    expect(text).toContain("Address: 456 Oak Avenue, Mesa AZ 85209");
    expect(text).toContain("Call briefing:");
  });

  it("elides the middle of a long turn instead of cutting the closing address", () => {
    const transcript = [
      `AI: ${"greeting ".repeat(66)}`,
      `Client: ${"detail ".repeat(180)}The house is at 789 Pine Road in Mesa.`
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript,
      maxChars: 3000
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    // The address sits at the end of the closing turn, so eliding the
    // middle of that turn keeps it. Scoped to the transcript section so the
    // digest above it cannot stand in for the tail.
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain("789 Pine Road in Mesa.");
    expect(transcriptSection).toContain("greeting");
  });

  it("still fits ten segments when a long briefing leaves no transcript to trim", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      flowContextNote: `Briefing: ${"word ".repeat(600)}`,
      runVars: { lead_type: "seller", lead_address: "72 Farnsworth Drive" }
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    expect(
      text.startsWith(
        "AI FOLLOW-UP CALL SUMMARY\nLead type: Seller\nAddress: 72 Farnsworth Drive\n"
      )
    ).toBe(true);
  });

  it("joins a turn that spans lines, and ignores a lone ellipsis line", () => {
    const transcript = [
      "AI: Hi, this is Acme's office.",
      "",
      "We help sellers in Mesa.",
      "Client: I want to sell my house.",
      "...",
      "AI:",
      "I will email you the comparables tonight."
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript,
      maxChars: 3000
    });
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest).toContain("They said: I want to sell my house.");
    // The promise is the transcript's last turn, printed anyway below, so
    // it is not repeated as the next step.
    expect(digest).not.toContain("Next step:");
    // The continuation line joins the greeting; it is not a turn of its own.
    // The blank line between them joins nothing and stays blank.
    expect(text).toContain("AI: Hi, this is Acme's office.\n\nWe help sellers in Mesa.");
  });

  it("skips a blank custom field and a placeholder custom address in the digest", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Sam", empty_field: "   ", extra_address: "the area" },
      transcript: "AI: Hi\nClient: I want to sell my house.",
      maxChars: 3000
    });
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest).toContain("They said: I want to sell my house.");
    expect(digest).not.toContain("Name: Sam");
    expect(digest).not.toContain("Empty Field:");
    expect(digest).not.toContain("Extra Address:");
    expect(text).toContain("Name: Sam");
    expect(text).not.toContain("Extra Address:");
  });

  it("omits the digest when the caller never spoke (S1 silent connect)", () => {
    // Outbound place_ai_call, one AI turn, zero caller turns, 14.9 s span.
    // The greeting alone is not a conversation, so there is nothing to
    // digest, even though the AI turn is substantive enough to look like a
    // next step on its own.
    const text = composeIntakeLeadSms({
      businessName: "Example Realty",
      lead: { name: "Pat Example" },
      transcript:
        "AI: Hi Pat, Example Realty calling about your home search. Is now a good moment?",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+16025550100",
      noAnswerSummaryNote: "and sent text"
    });
    expect(text).not.toContain("What was said:");
    expect(text).toContain("Hi Pat, Example Realty calling about your home search.");
  });

  it("omits the digest when voicemail was detected (S2)", () => {
    // The "caller" turn is the mailbox greeting, not a live conversation,
    // and the AI turn is the scripted voicemail message. Neither is
    // digestible, even though both turns are substantive on their own.
    const transcript = [
      "Client: I can't take your call, leave a message.",
      "AI: [Voicemail] Hi Pat, Example Realty calling back. Call us at 602-555-0100."
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Example Realty",
      lead: { name: "Pat Example" },
      transcript,
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+16025550100",
      voicemail: { detected: true, messageLeft: true },
      noAnswerSummaryNote: "and sent text"
    });
    expect(text).not.toContain("What was said:");
    expect(text).toContain("Outcome: reached voicemail, left the scripted message");
    expect(text).toContain("I can't take your call, leave a message.");
    // Dec 3 2026: the mailbox greeting is not the lead's words, so it
    // renders under "Voicemail greeting:", never "Client:".
    expect(text).toContain("Voicemail greeting: I can't take your call, leave a message.");
    expect(text).not.toContain("Client: I can't take your call, leave a message.");
  });

  it("relabels every Client turn as 'Voicemail greeting' when voicemail was detected (Deannda)", () => {
    // Dec 3 2026, outbound call cfdc1b0e to Deannda Martinez: her greeting
    // "She left me a message. I'll call you right back. Beep." was stored
    // as a Client turn and the dashboard summary said she called back.
    // The greeting is machine audio, never the lead's words.
    const transcript = [
      "AI: Hi, this is Example Realty calling for Pat.",
      "Client: She left me a message. I'll call you right back. Beep.",
      "AI: [Voicemail] Hi Pat, Example Realty calling back. Call us at 602-555-0100."
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Example Realty",
      lead: { name: "Pat Example" },
      transcript,
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+16025550100",
      voicemail: { detected: true, messageLeft: true },
      noAnswerSummaryNote: "and sent text"
    });
    expect(text).not.toContain("What was said:");
    expect(text).toContain(
      "Voicemail greeting: She left me a message. I'll call you right back. Beep."
    );
    expect(text).not.toContain("Client: She left me a message");
    // The scripted message stays an AI turn.
    expect(text).toContain("AI: [Voicemail] Hi Pat, Example Realty calling back.");
  });

  it("relabels a machine-looking Client turn even when a person later speaks", () => {
    // A carrier greeting mid-call is the machine's line, not the lead's,
    // even though a person speaks later in the same call.
    const transcript = [
      "AI: Hi, this is Example Realty calling for Pat.",
      "Client: Your call is important to us, please hold while we connect you.",
      "Client: Hi, this is Pat, I want to sell my house.",
      "AI: Got it, and what timeframe are you thinking?"
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Example Realty",
      lead: { name: "Pat Example" },
      transcript,
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+16025550100"
    });
    expect(text).toContain(
      "Voicemail greeting: Your call is important to us, please hold while we connect you."
    );
    expect(text).not.toContain("Client: Your call is important to us");
    expect(text).toContain("Client: Hi, this is Pat, I want to sell my house.");
    // The digest quotes the person, never the carrier greeting.
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest).toContain("They said: Hi, this is Pat, I want to sell my house.");
    expect(digest).not.toContain("Your call is important");
  });

  it("relabels a screener-looking Client turn as 'Call screener'", () => {
    const transcript = [
      "AI: Hi, this is Example Realty calling for Pat.",
      "Client: This is a screening service. Please state your name and why you're calling.",
      "Client: Hi, this is Pat, I want to sell my house.",
      "AI: Got it, and what timeframe are you thinking?"
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Example Realty",
      lead: { name: "Pat Example" },
      transcript,
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+16025550100"
    });
    expect(text).toContain(
      "Call screener: This is a screening service. Please state your name and why you're calling."
    );
    expect(text).not.toContain("Client: This is a screening service");
    expect(text).toContain("Client: Hi, this is Pat, I want to sell my house.");
    // The digest quotes the person, never the screener prompt.
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest).toContain("They said: Hi, this is Pat, I want to sell my house.");
    expect(digest).not.toContain("screening service");
  });

  it("keeps a live conversation under 'Client:' with its digest", () => {
    const transcript = [
      "AI: Hi, this is Example Realty calling for Pat.",
      "Client: Hi, this is Pat, I want to sell my house.",
      "AI: Got it, and what timeframe are you thinking?",
      "Client: Within 2 weeks if we can.",
      "AI: I will email you the comparables and call you Monday to talk through them."
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Example Realty",
      lead: { name: "Pat Example", phone: "+16025550100", timeframe: "within 2 weeks" },
      transcript,
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+16025550100"
    });
    expect(text).toContain("Client: Hi, this is Pat, I want to sell my house.");
    expect(text).toContain("Client: Within 2 weeks if we can.");
    expect(text).not.toContain("Voicemail greeting:");
    expect(text).not.toContain("Call screener:");
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest).toContain(
      "They said: Hi, this is Pat, I want to sell my house. Within 2 weeks if we can."
    );
  });

  it("trims a long voicemail transcript whose turns carry the new prefixes", () => {
    // The middle trim parses the transcript back into turns, so it must
    // recognize "Voicemail greeting:" as a turn opener, not a continuation
    // of the AI turn above it.
    const turns: string[] = [
      "AI: Hi, this is Example Realty calling for Pat."
    ];
    for (let i = 1; i <= 14; i++) {
      turns.push(
        `AI: Filler question number ${i} about the house and the neighborhood and the timeline you have in mind for moving.`
      );
      turns.push(
        `Client: Filler greeting number ${i} about the house and the neighborhood and the timeline we have in mind for moving.`
      );
    }
    turns.push("Client: She left me a message. I'll call you right back. Beep.");
    turns.push("AI: [Voicemail] Hi Pat, Example Realty calling back. Call us at 602-555-0100.");
    const text = composeIntakeLeadSms({
      businessName: "Example Realty",
      lead: { name: "Pat Example" },
      transcript: turns.join("\n"),
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+16025550100",
      voicemail: { detected: true, messageLeft: true },
      noAnswerSummaryNote: "and sent text"
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection.split("\n").some((line) => line === "...")).toBe(true);
    // The relabeled turns survive as their own lines, never glued onto
    // the AI turn above them.
    expect(transcriptSection).toMatch(/^Voicemail greeting: /m);
    expect(transcriptSection).not.toMatch(/^AI: .*Voicemail greeting: /m);
    expect(transcriptSection).toContain(
      "Hi, this is Example Realty calling for Pat."
    );
    expect(transcriptSection).toContain("AI: [Voicemail] Hi Pat, Example Realty calling back.");
  });

  it("leaves the next step out when it is the transcript's last line", () => {
    const transcript = [
      "AI: Hi, this is Acme's office.",
      "Client: I want to sell my house.",
      "AI: I will email you the comparables tonight and call you Monday."
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript,
      maxChars: 3000
    });
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest).toContain("They said: I want to sell my house.");
    expect(digest).not.toContain("Next step:");
    // The promise is still in the body, once, as the transcript's last line.
    expect(text).toContain("I will email you the comparables tonight and call you Monday.");
  });

  it("keeps caller questions when they are all the caller said", () => {
    const transcript = [
      "AI: Hi, this is Acme's office.",
      "Client: What time is it?",
      "Client: Can you call me back later tonight?"
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript,
      maxChars: 3000
    });
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest).toContain("They said: What time is it? Can you call me back later tonight?");
  });

  it("digests a live seller call without repeating the captured answers (S3)", () => {
    // 19 alternating turns. The caller's last turn gives the address and
    // the AI's last turn is the closing promise, so the digest is at most
    // "What was said:" plus "They said:"; the next step would only repeat
    // the last transcript line. The captured answers stay in the body.
    const transcript = [
      "AI: Hi Pat, this is Example Realty calling about your home search. Is now a good moment to talk?",
      "Client: Hi, yes, now is fine. I have a few minutes before I head back into work.",
      "AI: Great, are you thinking of selling your place, or are you looking to buy?",
      "Client: Selling. We want to list with you if the numbers make sense for us.",
      "AI: Wonderful, I can help with that. What is the address of the home?",
      "Client: Do you cover Phoenix?",
      "AI: Yes, we cover all of Phoenix and the Valley, so you are in good hands.",
      "Client: Good, because we need to move fast once we decide to list it.",
      "AI: What timeframe are you thinking for getting the home on the market?",
      "Client: Right now, as soon as possible. We are ready to move on it.",
      "AI: Understood. Is the home vacant right now, or are you still living there?",
      "Client: We still live there for now, but we can show it with some notice.",
      "AI: Got it. And what condition is it in? Anything that needs work first?",
      "Client: It needs a little work but it shows well, and the kitchen is updated.",
      "AI: Thanks, that helps a lot. Anything else I should pass along to the team?",
      "Client: Just that we want to sell right away, so please do not drag this out.",
      "AI: Perfect, I have what I need. What is the street address of the home?",
      "Client: 100 Example Street, Phoenix, Arizona",
      "AI: Got it, 100 Example Street in Phoenix. I'll have the team reach out shortly. Goodbye."
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Example Realty",
      lead: {
        name: "Pat Example",
        "wants to list with us": "yes",
        timeline: "right now",
        notes: "Wants to sell right away."
      },
      transcript,
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+16025550100",
      runVars: { lead_type: "seller" }
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    // The digest is at most two lines: no lead type, no captured answers,
    // no next step (it would repeat the closing promise below).
    const digest = text.slice(text.indexOf("What was said:"), text.indexOf("Transcript:"));
    expect(digest.trim().split("\n")).toEqual([
      "What was said:",
      "They said: It needs a little work but it shows well, and the kitchen is updated. Just that we want to sell right away, so please do not drag this out. 100 Example Street, Phoenix, Arizona"
    ]);
    expect(digest).not.toContain("Lead type:");
    expect(digest).not.toContain("Wants To List With Us:");
    expect(digest).not.toContain("Timeline:");
    expect(digest).not.toContain("Notes:");
    expect(digest).not.toContain("Next step:");
    // The captured answers and the lead type stay in the body, once each.
    expect(text).toContain("Lead type: Seller");
    expect(text).toContain("Wants To List With Us: yes");
    expect(text).toContain("Timeline: right now");
    expect(text).toContain("Notes: Wants to sell right away.");
    // The head and the tail survive; the middle does not. Scoped to the
    // transcript section so the digest above it cannot stand in for the tail.
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain(
      "Hi Pat, this is Example Realty calling about your home search."
    );
    expect(transcriptSection).toContain("100 Example Street, Phoenix, Arizona");
    expect(transcriptSection).toContain("I'll have the team reach out shortly. Goodbye.");
    // The duplicates are gone, so the trim keeps more turns than before:
    // 15 of the 19 survive here, up from 12 with the old digest repeating
    // the lead type, the captured answers, and the closing promise.
    const keptTurns = transcriptSection
      .split("\n")
      .filter((line) => line.startsWith("AI: ") || line.startsWith("Client: ")).length;
    expect(keptTurns).toBe(15);
  });

  it("trims a caller-only transcript from the middle too", () => {
    const turns: string[] = [];
    for (let i = 1; i <= 10; i++) {
      turns.push(
        `Client: Caller-only filler turn number ${i} about the house and the neighborhood and the timeline we have in mind for moving.`
      );
    }
    turns.push("Client: The house is at 321 Birch Lane in Mesa, that is the address you asked for.");
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript: turns.join("\n"),
      maxChars: 3000
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain("Caller-only filler turn number 1");
    expect(transcriptSection).toContain("321 Birch Lane in Mesa");
    expect(transcriptSection).not.toContain("Caller-only filler turn number 5");
  });

  it("trims a three-turn transcript from the opening turn when the middle is the opener", () => {
    const transcript = [
      `Client: ${"opening ".repeat(120)}`,
      `AI: ${"middle ".repeat(120)}`,
      `Client: ${"closing ".repeat(120)}The house is at 654 Cedar Street in Mesa.`
    ].join("\n");
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript,
      maxChars: 3000
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain("654 Cedar Street in Mesa.");
    expect(transcriptSection).toContain("middle");
  });

  it("inserts the briefing street after the header when the run has no lead type line", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      flowContextNote: "Pat Example, 72 Farnsworth Drive, Mesa AZ 85209"
    });
    expect(text).toContain("Address: 72 Farnsworth Drive, Mesa AZ 85209");
    // No run vars, so no Lead type line: the address lands right after the header.
    expect(text.split("\n")[1]).toBe("Address: 72 Farnsworth Drive, Mesa AZ 85209");
  });

  it("inserts the briefing street after the lead type line when the run has one", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      flowContextNote: "Pat Example, 72 Farnsworth Drive, Mesa AZ 85209",
      runVars: { lead_type: "seller" }
    });
    expect(text).toContain("Address: 72 Farnsworth Drive, Mesa AZ 85209");
    // The standard header stamps "Lead type: Seller" right after the
    // caps title, so the inserted address lands right after it.
    expect(text.split("\n")[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(text.split("\n")[1]).toBe("Lead type: Seller");
    expect(text.split("\n")[2]).toBe("Address: 72 Farnsworth Drive, Mesa AZ 85209");
  });
});

describe("composeIntakeLeadSms: AI-first claim callback", () => {
  // Replay of the Dec 1 HomeLight claim call (Amy Laidlaw Real Estate):
  // the AI answered HomeLight's claim line, pressed digit 1 at the ivr
  // gate, and the partner's prompt read as if it were the lead. The
  // summary must say it was a claim call, never a missed warm handoff.
  const claimArgs = {
    businessName: "Amy Laidlaw Real Estate",
    lead: { name: "Joseph K", phone: "+15551112222" },
    transferFromE164: "+14155550107",
    transcript:
      "Client: This is HomeLight. Press 1 to accept this referral.\nAI: [pressed 1]\nClient: Joseph K is looking to sell a home.",
    maxChars: 3000
  };

  it("uses the claim-call header and claim line when the digit was pressed", () => {
    const text = composeIntakeLeadSms({
      ...claimArgs,
      claimCall: { partnerName: "HomeLight", leadLabel: "Joseph K", confirmed: "yes" }
    });
    expect(text).toContain(
      "Amy Laidlaw Real Estate: HomeLight claim call for Joseph K. Our AI answered HomeLight's claim call."
    );
    expect(text).not.toContain("Claim confirmed: yes");
    expect(text).toContain("Claim confirmed: not yet");
    expect(text).not.toContain("missed the warm handoff");
    expect(text).not.toContain("Transferred via");
    // The partner's prompt is not quoted as the lead, and the captured
    // lead block does not ride along: the caller was the claim system.
    expect(text).not.toContain("Name: Joseph K");
    expect(text).not.toContain("Callback: +15551112222");
    expect(text).toContain("Transcript:");
  });

  it("says the claim was not confirmed when the prompt never came", () => {
    const text = composeIntakeLeadSms({
      ...claimArgs,
      transcript: "Client: Welcome to HomeLight.",
      claimCall: { partnerName: "HomeLight", leadLabel: "Joseph K", confirmed: "no" }
    });
    expect(text).toContain("Claim confirmed: no");
    expect(text).not.toContain("missed the warm handoff");
    expect(text).not.toContain("Transferred via");
  });

  it("says the claim is unclear when the digit was pressed but acceptance is unknown", () => {
    const text = composeIntakeLeadSms({
      ...claimArgs,
      claimCall: { partnerName: "HomeLight", leadLabel: "Joseph K", confirmed: "unclear" }
    });
    expect(text).not.toContain("Claim confirmed: unclear");
    expect(text).toContain("Claim confirmed: not yet");
    expect(text).not.toContain("missed the warm handoff");
    expect(text).not.toContain("Transferred via");
  });

  it("does not file a caller who is with Clever as a missed warm handoff", () => {
    const text = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: { name: "Dana", phone: "+15551112222" },
      transferFromE164: "+14155550107",
      transcript: "AI: Who is calling?\nClient: I'm with clever.",
      maxChars: 3000
    });
    expect(text).toContain("Clever partner staff called");
    expect(text).toContain("This is not a new lead");
    expect(text).toContain("Outcome: partner staff, not a lead");
    expect(text).not.toContain("missed the warm handoff");
    expect(text).not.toContain("Name: Dana");
    expect(text).not.toContain("Transferred via");
  });

  it("keeps an ordinary live transfer from the same line unchanged", () => {
    const text = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: { name: "Joseph K", phone: "+15551112222" },
      transferFromE164: "+14155550107",
      transcript: "AI: Hi\nClient: I want to sell my home.",
      maxChars: 3000
    });
    expect(text).toContain(
      "New live-transfer lead (AI intake), the team missed the warm handoff, so I captured this on the call."
    );
    expect(text).toContain("Transferred via: +14155550107");
    expect(text).toContain("Name: Joseph K");
  });

  it("keeps the lead block and live-transfer header when the seller spoke after the press", () => {
    // The gate was armed and the AI pressed 1, but the partner then
    // connected the seller and the AI captured a name: a live transfer,
    // not a claim callback. The classifier returns null, so the composer
    // keeps the live-transfer header and the captured-lead block.
    const claimCall = resolveOwnerSummaryClaimCall({
      callDirection: "inbound",
      ivrGateArmed: true,
      contextNote: "Call me to claim referral. Press 1 to accept.",
      briefSmsContains: "HomeLight Referral",
      gate: { armed: true, pressed: true, partnerContinued: true },
      leadLabel: "Joseph K",
      capturedLeadFields: { name: "Joseph K" }
    });
    expect(claimCall).toBeNull();
    const text = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: { name: "Joseph K", phone: "+15551112222" },
      transferFromE164: "+14155550107",
      transcript: "AI: Hi Joseph, this is Amy's office.\nClient: I want to sell my home.",
      maxChars: 3000,
      claimCall: claimCall ?? undefined
    });
    expect(text).toContain(
      "New live-transfer lead (AI intake), the team missed the warm handoff, so I captured this on the call."
    );
    expect(text).toContain("Name: Joseph K");
    expect(text).toContain("Transferred via: +14155550107");
    expect(text).not.toContain("Claim confirmed:");
  });
});

describe("resolveClaimConfirmation", () => {
  it("is yes when the digit was pressed and the partner kept talking", () => {
    expect(
      resolveClaimConfirmation({ armed: true, pressed: true, partnerContinued: true })
    ).toBe("yes");
  });

  it("is no when no digit was ever pressed", () => {
    expect(
      resolveClaimConfirmation({ armed: true, pressed: false, partnerContinued: false })
    ).toBe("no");
    expect(
      resolveClaimConfirmation({ armed: false, pressed: false, partnerContinued: false })
    ).toBe("no");
  });

  it("is unclear when the digit was pressed but nobody spoke after", () => {
    expect(
      resolveClaimConfirmation({ armed: true, pressed: true, partnerContinued: false })
    ).toBe("unclear");
  });
});

describe("resolveOwnerSummaryClaimCall", () => {
  it("names the partner from the routing label and the confirmed outcome", () => {
    expect(
      resolveOwnerSummaryClaimCall({
        callDirection: "inbound",
        ivrGateArmed: true,
        contextNote: "Call me to claim referral. Press 1 to accept.",
        briefSmsContains: "HomeLight Referral",
        gate: { armed: true, pressed: true, partnerContinued: true },
        leadLabel: "Joseph K"
      })
    ).toEqual({ partnerName: "HomeLight", leadLabel: "Joseph K", confirmed: "yes" });
  });

  it("detects the briefed-for-claim path with no gate armed", () => {
    expect(
      resolveOwnerSummaryClaimCall({
        callDirection: "inbound",
        ivrGateArmed: false,
        contextNote: "HomeLight claim call for Joseph K.",
        briefSmsContains: "HomeLight Referral",
        gate: { armed: false, pressed: false, partnerContinued: false },
        leadLabel: "Joseph K"
      })
    ).toEqual({ partnerName: "HomeLight", leadLabel: "Joseph K", confirmed: "no" });
  });

  it("is honestly unclear when the gate outcome is unavailable", () => {
    expect(
      resolveOwnerSummaryClaimCall({
        callDirection: "inbound",
        ivrGateArmed: true,
        contextNote: "",
        briefSmsContains: "HomeLight Referral",
        gate: null,
        leadLabel: "Joseph K"
      })
    ).toEqual({ partnerName: "HomeLight", leadLabel: "Joseph K", confirmed: "unclear" });
  });

  it("returns null when the gate was armed but the AI captured lead fields", () => {
    // The HomeLight live-transfer path arms the same gate: the AI presses 1
    // on the partner prompt, then the partner connects the seller and the AI
    // talks to them. A captured field means a seller spoke, so the owner
    // keeps the live-transfer alert and the captured-lead block.
    const base = {
      callDirection: "inbound" as const,
      ivrGateArmed: true,
      contextNote: "Call me to claim referral. Press 1 to accept.",
      briefSmsContains: "HomeLight Referral",
      gate: { armed: true, pressed: true, partnerContinued: true },
      leadLabel: "Joseph K"
    };
    expect(resolveOwnerSummaryClaimCall({ ...base, capturedLeadFields: { name: "Joseph K" } })).toBeNull();
    expect(
      resolveOwnerSummaryClaimCall({
        ...base,
        capturedLeadFields: { address: "123 Main St, Phoenix, AZ 85004" }
      })
    ).toBeNull();
  });

  it("still calls it a claim when the gate was armed and nothing was captured", () => {
    // Dec 1: press accepted, seller never spoke, nothing from capture_lead.
    expect(
      resolveOwnerSummaryClaimCall({
        callDirection: "inbound",
        ivrGateArmed: true,
        contextNote: "Call me to claim referral. Press 1 to accept.",
        briefSmsContains: "HomeLight Referral",
        gate: { armed: true, pressed: true, partnerContinued: false },
        leadLabel: "the referral",
        capturedLeadFields: {}
      })
    ).toEqual({ partnerName: "HomeLight", leadLabel: "the referral", confirmed: "unclear" });
  });

  it("ignores empty captured values", () => {
    // A blank field is not a captured lead field: the AI learned nothing.
    expect(
      resolveOwnerSummaryClaimCall({
        callDirection: "inbound",
        ivrGateArmed: true,
        contextNote: "Call me to claim referral. Press 1 to accept.",
        briefSmsContains: "HomeLight Referral",
        gate: { armed: true, pressed: true, partnerContinued: true },
        leadLabel: "Joseph K",
        capturedLeadFields: { name: "   " }
      })
    ).toEqual({ partnerName: "HomeLight", leadLabel: "Joseph K", confirmed: "yes" });
  });

  it("returns null for a briefed claim when lead fields were captured", () => {
    // The captured-fields veto applies to the briefed-for-claim path too:
    // if the AI captured details, somebody spoke to it, so the owner needs
    // the ordinary alert, not a partner-claim note.
    expect(
      resolveOwnerSummaryClaimCall({
        callDirection: "inbound",
        ivrGateArmed: false,
        contextNote: "HomeLight claim call for Joseph K.",
        briefSmsContains: "HomeLight Referral",
        gate: { armed: false, pressed: false, partnerContinued: false },
        leadLabel: "Joseph K",
        capturedLeadFields: { name: "Joseph K" }
      })
    ).toBeNull();
  });

  it("returns null for an outbound call and for an ordinary inbound call", () => {
    expect(
      resolveOwnerSummaryClaimCall({
        callDirection: "outbound",
        ivrGateArmed: true,
        contextNote: "Call me to claim referral.",
        briefSmsContains: "HomeLight Referral",
        gate: { armed: true, pressed: true, partnerContinued: true },
        leadLabel: "Joseph K"
      })
    ).toBeNull();
    expect(
      resolveOwnerSummaryClaimCall({
        callDirection: "inbound",
        ivrGateArmed: false,
        contextNote: "Live transfer from HomeLight.",
        briefSmsContains: "HomeLight Referral",
        gate: { armed: false, pressed: false, partnerContinued: false },
        leadLabel: "Joseph K"
      })
    ).toBeNull();
  });

  it("returns null for an insurance-claim note with no gate and no routing label", () => {
    // NCPO probed it: an inbound call whose context note says the caller
    // wants to file a roof damage insurance claim is a real lead, not a
    // partner claim line. With no ivr gate and no partner routing label,
    // the note alone must not make it a claim call, so the owner gets the
    // normal alert instead.
    expect(
      resolveOwnerSummaryClaimCall({
        callDirection: "inbound",
        ivrGateArmed: false,
        contextNote: "Caller wants to file a roof damage insurance claim.",
        gate: { armed: false, pressed: false, partnerContinued: false },
        leadLabel: "Pat Example"
      })
    ).toBeNull();
    // A blank routing label is no label at all.
    expect(
      resolveOwnerSummaryClaimCall({
        callDirection: "inbound",
        ivrGateArmed: false,
        contextNote: "Caller wants to file a roof damage insurance claim.",
        briefSmsContains: "   ",
        gate: { armed: false, pressed: false, partnerContinued: false },
        leadLabel: "Pat Example"
      })
    ).toBeNull();
  });
});

describe("partnerNameFromRoutingLabel", () => {
  it("strips a trailing generic word and leaves a bare partner alone", () => {
    expect(partnerNameFromRoutingLabel("HomeLight Referral")).toBe("HomeLight");
    expect(partnerNameFromRoutingLabel("HomeLight")).toBe("HomeLight");
    expect(partnerNameFromRoutingLabel("Acme Alert")).toBe("Acme");
  });

  it("returns empty when there is no label", () => {
    expect(partnerNameFromRoutingLabel(undefined)).toBe("");
    expect(partnerNameFromRoutingLabel("  ")).toBe("");
  });
});

/**
 * The same summary fires for OUTBOUND `place_ai_call` calls, and the
 * inbound-shaped message was wrong twice over there (Amy Laidlaw's Aug 23
 * 2026 complaint, both examples verified live): the header claimed a missed
 * warm handoff on a call the platform placed, and the dialed lead's own
 * number (+16025550100 was Pat Example himself) rendered as "Transferred
 * via". The outbound shape names the lead from the CRM row and the flow's
 * briefing, so the alert carries what the flow knew: name, number, email,
 * source, buy/sell intent, price when the flow had one.
 */
describe("composeIntakeLeadSms: outbound calls the platform placed", () => {
  const base = {
    businessName: "Amy Laidlaw Real Estate",
    lead: {} as Record<string, string>,
    transcript: "AI: Hi Pat, this is Amy Laidlaw's office.",
    maxChars: 3000,
    callDirection: "outbound" as const
  };

  it("drops the missed-warm-handoff claim and uses the caps follow-up header", () => {
    const text = composeIntakeLeadSms(base);
    const lines = text.split("\n");
    expect(lines[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(lines[1]).toBe("Amy Laidlaw Real Estate");
    expect(text).not.toContain("missed the warm handoff");
    expect(text).not.toContain("New live-transfer lead");
  });

  it("labels the dialed number as the lead, never as Transferred via", () => {
    const text = composeIntakeLeadSms({
      ...base,
      leadE164: "+16025550100",
      known: { name: "Pat Example" }
    });
    expect(text).toContain("Lead: Pat Example (+16025550100)");
    expect(text).not.toContain("Transferred via");
  });

  it("keeps the internal vendor name on the owner summary and the owner briefing", () => {
    const note = "They inquired about selling in Mesa (source: ReferralExchange).";
    const text = composeIntakeLeadSms({
      ...base,
      leadE164: "+16025550100",
      known: { name: "Pat Example", leadSource: "ReferralExchange" },
      flowContextNote: note
    });
    expect(text).toContain("Lead source: ReferralExchange");
    expect(text).toContain(`Call briefing: ${note}`);
    expect(text).not.toContain("RealEstateAgents.com");
  });

  it("renders the CRM identity lines the owner asked for", () => {
    const text = composeIntakeLeadSms({
      ...base,
      leadE164: "+16025550100",
      known: {
        name: "Pat Example",
        email: "patexample@example.com",
        leadSource: "Clever"
      }
    });
    expect(text).toContain("Lead: Pat Example (+16025550100)");
    expect(text).toContain("Lead email: patexample@example.com");
    expect(text).toContain("Lead source: Clever");
  });

  it("renders the flow briefing verbatim, so the flow's knowledge reaches the owner", () => {
    const note =
      "Their name: Pat Example. They inquired through listwithclever.com about selling in Phoenix.";
    const text = composeIntakeLeadSms({ ...base, flowContextNote: note });
    expect(text).toContain(`Call briefing: ${note}`);
  });

  it("uses the address from the referral briefing when the capture has none", () => {
    // Jim Deluca: the model captured no street, but the ReferralExchange
    // text the flow briefed the call with carries it. The summary prints
    // that address rather than arriving with no address at all.
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Jim Deluca" },
      flowContextNote:
        "Jim Deluca, 4821 E Calle Ventura, Phoenix, AZ 85018, seller via RealEstateAgents.com."
    });
    expect(text).toContain("Address: 4821 E Calle Ventura, Phoenix, AZ 85018");
    expect(text).not.toContain("Address: the area");
  });

  it("replaces a coarse run address with the full briefing street", () => {
    // The run vars only knew city and ZIP, so the header stamped a coarse
    // Address line; the briefing carries the street the call never
    // captured, and it replaces the coarse line instead of being blocked
    // by it.
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Jim Deluca" },
      flowContextNote:
        "Jim Deluca, 4821 E Calle Ventura, Phoenix, AZ 85018, seller via RealEstateAgents.com.",
      runVars: { lead_type: "seller", city: "Phoenix", state: "AZ", zip: "85018" }
    });
    expect(text).toContain("Address: 4821 E Calle Ventura, Phoenix, AZ 85018");
    expect(text).not.toContain("Address: Phoenix, AZ 85018");
  });

  it("keeps a real run street over the briefing street", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Jim Deluca" },
      flowContextNote: "Jim Deluca, 4821 E Calle Ventura, Phoenix, AZ 85018.",
      runVars: { lead_type: "seller", lead_address: "99 N Other St, Phoenix, AZ 85018" }
    });
    expect(text).toContain("Address: 99 N Other St, Phoenix, AZ 85018");
    expect(text).not.toContain("Address: 4821 E Calle Ventura");
  });

  it("keeps a heard-on-the-call street over the briefing street", () => {
    // Outbound, captured street, briefing street, no runVars address: the
    // capture outranks the briefing, so the briefing street must not
    // replace the heard-on-the-call line, and there is exactly one Address
    // line. (NCPO fix brief, PR #2397: replaceCoarseAddressLine missed the
    // labeled form, so it inserted a second Address line next to it.)
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Sam", address: "123 Main St" },
      flowContextNote: "Sam, 456 Oak Ave, Phoenix, AZ 85018, seller via RealEstateAgents.com."
    });
    const addresses = text.split("\n").filter((line) => /address/i.test(line));
    expect(addresses).toEqual(["Address (heard on the call): 123 Main St"]);
    expect(text).not.toContain("Address: 456 Oak Ave");
  });

  it("does not invent an address from a briefing with no street in it", () => {
    const text = composeIntakeLeadSms({
      ...base,
      lead: { name: "Jim Deluca" },
      flowContextNote:
        "Jim Deluca inquired through RealEstateAgents.com and is a seller in Phoenix, AZ."
    });
    expect(text.split("\n").some((line) => /^address\s*:/i.test(line))).toBe(false);
  });

  it("finds a street in briefing text and nothing in prices, phones, or bare cities", () => {
    expect(streetAddressInText("Jim Deluca, 4821 E Calle Ventura, Phoenix, AZ 85018.")).toBe(
      "4821 E Calle Ventura, Phoenix, AZ 85018"
    );
    expect(streetAddressInText("72 Farnsworth Drive, Mesa AZ 85209")).toBe(
      "72 Farnsworth Drive, Mesa AZ 85209"
    );
    expect(streetAddressInText("123 Main St., Phoenix, AZ 85004")).toBe(
      "123 Main St., Phoenix, AZ 85004"
    );
    expect(streetAddressInText("Price $1,200,000, Phoenix, AZ 85018.")).toBe("");
    expect(streetAddressInText("Call back at 602-555-0122, Phoenix, AZ 85018.")).toBe("");
    expect(streetAddressInText("Seller in Phoenix, AZ.")).toBe("");
    expect(streetAddressInText("")).toBe("");
    // A phone number or listing stats before the city are not a street:
    // the street name must close with a street-type word.
    expect(streetAddressInText("Call 602 555 0121, Phoenix, AZ 85004.")).toBe("");
    // A phone-number run before a real street must not swallow it: the
    // house number cannot sit inside the run, so the street still reads.
    expect(
      streetAddressInText("Call 602 555 0121 about 123 Main St, Phoenix, AZ 85004")
    ).toBe("123 Main St, Phoenix, AZ 85004");
    expect(streetAddressInText("3 bed 2 bath, Phoenix, AZ 85004.")).toBe("");
    expect(streetAddressInText("1,800 sqft, Phoenix, AZ 85004.")).toBe("");
    expect(streetAddressInText("2 bed 1 bath, 1,400 sq ft, Phoenix, AZ 85004.")).toBe("");
    // The English word "via" is not a street prefix: only a capitalized
    // Via opens a Spanish street name ("2 via Zillow" is not an address).
    expect(streetAddressInText("2 via Zillow, Phoenix, AZ 85004.")).toBe("");
    expect(streetAddressInText("123 Via Del Sol, Phoenix, AZ 85004.")).toBe(
      "123 Via Del Sol, Phoenix, AZ 85004"
    );
    // A lowercase "via" earlier in the text does not hide a real street later.
    expect(
      streetAddressInText("2 via Zillow, Phoenix, AZ 85004. Call 123 Main St, Phoenix, AZ 85004.")
    ).toBe("123 Main St, Phoenix, AZ 85004");
    // The other Spanish prefixes still match in either case.
    expect(streetAddressInText("4821 E calle Ventura, Phoenix, AZ 85018.")).toBe(
      "4821 E calle Ventura, Phoenix, AZ 85018"
    );
    // Two streets sort by position: the earliest one wins. One matches the
    // prefix regex (Via), the other the suffix regex (Drive), so both match
    // arms fire and the sort actually runs.
    expect(
      streetAddressInText(
        "First 123 Via Del Sol, Phoenix, AZ 85004 then 72 Farnsworth Drive, Mesa AZ 85209"
      )
    ).toBe("123 Via Del Sol, Phoenix, AZ 85004");
  });

  it("does not let a phone-number run before the street become the house number", () => {
    // The phone run is stripped before matching, so the digit groups in it
    // can never read as the house number, whatever separators it uses.
    // Suffix pattern: a real street after the phone still reads.
    expect(streetAddressInText("Call 602 555 0121 123 Main St, Phoenix, AZ 85004")).toBe(
      "123 Main St, Phoenix, AZ 85004"
    );
    expect(streetAddressInText("Call 602-555-0121 123 Main St, Phoenix, AZ 85004")).toBe(
      "123 Main St, Phoenix, AZ 85004"
    );
    expect(streetAddressInText("Call 602.555.0121 123 Main St, Phoenix, AZ 85004")).toBe(
      "123 Main St, Phoenix, AZ 85004"
    );
    expect(streetAddressInText("Call +1 (602) 555-0121 123 Main St, Phoenix, AZ 85004")).toBe(
      "123 Main St, Phoenix, AZ 85004"
    );
    // No house number after the phone run: nothing to return, never a
    // phone digit group dressed up as a street.
    expect(streetAddressInText("Call 602 555 0121 Main St, Phoenix, AZ 85004")).toBe("");
    expect(streetAddressInText("Call 602  555 1234 Main St, Phoenix, AZ 85004")).toBe("");
    // Prefix pattern: the same phone shapes before each Spanish prefix.
    expect(streetAddressInText("Call 602 555 0121 123 Calle Ventura, Phoenix, AZ 85004")).toBe(
      "123 Calle Ventura, Phoenix, AZ 85004"
    );
    expect(
      streetAddressInText("Call 602-555-0121 123 Avenida Ventura, Phoenix, AZ 85004")
    ).toBe("123 Avenida Ventura, Phoenix, AZ 85004");
    expect(streetAddressInText("Call 602 555 0121 123 Camino Ventura, Phoenix, AZ 85004")).toBe(
      "123 Camino Ventura, Phoenix, AZ 85004"
    );
    expect(streetAddressInText("Call 602 555 0121 123 Via Del Sol, Phoenix, AZ 85004")).toBe(
      "123 Via Del Sol, Phoenix, AZ 85004"
    );
    expect(
      streetAddressInText("Call +1 (602) 555-0121 123 Avenida Ventura, Phoenix, AZ 85004")
    ).toBe("123 Avenida Ventura, Phoenix, AZ 85004");
    expect(streetAddressInText("Call 602  555 1234 Calle Ventura, Phoenix, AZ 85004")).toBe("");
  });

  it("does not strip a lot or unit number as a phone number", () => {
    // A bare "3 digits, space, 4 digits" is not a phone number: the space
    // separated 7-digit form only counts with a dot or dash separator, or
    // with no separator at all. A leading lot, unit, or suite number must
    // never be stripped, and never read as the house number either: the
    // house number is the last digit group before the street name.
    expect(streetAddressInText("Lot 123 4567 E Calle Ventura, Phoenix, AZ 85018")).toBe(
      "4567 E Calle Ventura, Phoenix, AZ 85018"
    );
    expect(streetAddressInText("Unit 205 1234 Main St, Phoenix, AZ 85004")).toBe(
      "1234 Main St, Phoenix, AZ 85004"
    );
    expect(streetAddressInText("Suite 101 4521 W Main St, Phoenix, AZ 85004")).toBe(
      "4521 W Main St, Phoenix, AZ 85004"
    );
    // "call 555 1234 Main St": 555 is a leading number, not a phone run,
    // so 1234 reads as the house number.
    expect(streetAddressInText("call 555 1234 Main St, Phoenix, AZ 85004")).toBe(
      "1234 Main St, Phoenix, AZ 85004"
    );
    // A bare 7-digit number with a dot or dash separator, or none, is
    // still stripped as a phone run, so no street reads from it.
    expect(streetAddressInText("Call 555-1234 Main St, Phoenix, AZ 85004")).toBe("");
    expect(streetAddressInText("Call 555.1234 Main St, Phoenix, AZ 85004")).toBe("");
    expect(streetAddressInText("Call 5551234 Main St, Phoenix, AZ 85004")).toBe("");
    // A full 10-digit run still strips, whatever separators it uses,
    // including no separator and a double space.
    expect(streetAddressInText("Call 6025550121 123 Main St, Phoenix, AZ 85004")).toBe(
      "123 Main St, Phoenix, AZ 85004"
    );
    expect(streetAddressInText("Call 602  555 1234 123 Main St, Phoenix, AZ 85004")).toBe(
      "123 Main St, Phoenix, AZ 85004"
    );
    // Numbered street names still match after a phone run.
    expect(streetAddressInText("Call 602 555 0121 123 7th Ave, Phoenix, AZ 85004")).toBe(
      "123 7th Ave, Phoenix, AZ 85004"
    );
  });

  it("canonicalizes a garbled lead source on the Lead source line and in the briefing", () => {
    // Kyla Bancroft (same for Rushab Shah and Omar Milflores): the source
    // arrived as "RealRealEstateAgents com" and the summary must show the
    // site instead, on both lines that name it.
    const text = composeIntakeLeadSms({
      ...base,
      leadE164: "+16025550100",
      known: { name: "Kyla Bancroft", leadSource: "RealRealEstateAgents com" },
      flowContextNote: "Kyla Bancroft inquired through RealRealEstateAgents com about selling."
    });
    expect(text).toContain("Lead source: RealEstateAgents.com");
    expect(text).toContain(
      "Call briefing: Kyla Bancroft inquired through RealEstateAgents.com about selling."
    );
    expect(text).not.toContain("RealRealEstateAgents com");
  });

  it("states a voicemail outcome instead of implying a conversation", () => {
    const left = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: true }
    });
    expect(left).toContain("Outcome: reached voicemail, left the scripted message.");
    const silent = composeIntakeLeadSms({
      ...base,
      // A beep with nothing spoken: the beep is the proof a mailbox was
      // reached, so the silent wording stands. Without it this input is
      // a provisional stamp, not a voicemail (see the screener describe).
      voicemail: { detected: true, messageLeft: false, beepDetected: true }
    });
    expect(silent).toContain("Outcome: reached voicemail, no message left.");
    // The edge/sweep speak plays AFTER the media stream (and this alert) is
    // torn down, and the model path's confirmSpoken merge can race the alert
    // read. A held claim without the delivered stamp is "being left", never
    // the flatly wrong "no message left".
    const inFlight = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: false, messageBeingLeft: true }
    });
    expect(inFlight).toContain("Outcome: reached voicemail, the scripted message is being left.");
    // The delivered stamp outranks the in-flight marker when both are set.
    const both = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: true, messageBeingLeft: true }
    });
    expect(both).toContain("Outcome: reached voicemail, left the scripted message.");
    const live = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: false, messageLeft: false }
    });
    expect(live).not.toContain("Outcome:");
  });

  /**
   * The summary is the owner's one text about the call. When the flow will
   * text the lead next, the outcome line says so. A live answer does not,
   * because that follow-up text is gated on no_answer and will not send.
   */
  it("appends the no-answer clause to every voicemail outcome, and not to a live answer", () => {
    const note = "and sent text";
    const left = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: true },
      noAnswerSummaryNote: note
    });
    expect(left).toContain("Outcome: reached voicemail, left the scripted message, and sent text.");
    const inFlight = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: false, messageBeingLeft: true },
      noAnswerSummaryNote: "and sent text."
    });
    expect(inFlight).toContain(
      "Outcome: reached voicemail, the scripted message is being left, and sent text."
    );
    const silent = composeIntakeLeadSms({
      ...base,
      // Beep proof: the clause rides a real voicemail line, not a
      // provisional stamp.
      voicemail: { detected: true, messageLeft: false, beepDetected: true },
      noAnswerSummaryNote: ", and sent text"
    });
    expect(silent).toContain("Outcome: reached voicemail, no message left, and sent text.");
    const live = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: false, messageLeft: false },
      noAnswerSummaryNote: note
    });
    expect(live).not.toContain("Outcome:");
    expect(live).not.toContain("and sent text");
    const unchanged = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: true },
      noAnswerSummaryNote: "   "
    });
    expect(unchanged).toContain("Outcome: reached voicemail, left the scripted message.");
    expect(unchanged).not.toContain("and sent text");
  });

  it("clips a long no-answer clause at 200 characters", () => {
    const text = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: true },
      noAnswerSummaryNote: "a".repeat(250)
    });
    expect(text).toContain(`Outcome: reached voicemail, left the scripted message, ${"a".repeat(200)}.`);
    expect(text).not.toContain("a".repeat(201));
  });

  /**
   * Every outbound AI call summary carries an Outcome line, not just the
   * voicemail ones: a live answer says whether the lead actually spoke.
   * The line sits in the same position as the voicemail Outcome line
   * (lines[1], right after the header, before the Lead lines).
   */
  it("states a live-answer outcome when the lead spoke", () => {
    const text = composeIntakeLeadSms({ ...base, callerTurns: 2, callDurationSec: 87 });
    expect(text.split("\n")[1]).toBe("Outcome: spoke with the lead.");
    expect(text).toContain("Outcome: spoke with the lead.");
  });

  it("states an answered-but-silent outcome with the call duration", () => {
    const text = composeIntakeLeadSms({ ...base, callerTurns: 0, callDurationSec: 42 });
    expect(text.split("\n")[1]).toBe("Outcome: answered, nobody spoke (42 s).");
  });

  /**
   * Round 2 (S1): the silent-connect Outcome line carries the flow's
   * no-answer note the same way the voicemail line does. One AI turn,
   * zero caller turns, a 14.9 s transcript span that rounds to 15 s.
   */
  it("the silent-connect outcome carries the flow's no-answer note (S1)", () => {
    const text = composeIntakeLeadSms({
      ...base,
      known: { name: "Pat Example" },
      leadE164: "+16025550100",
      transcript:
        "AI: Hi Pat, Example Realty calling about your home search. Is now a good moment?",
      callerTurns: 0,
      callDurationSec: 14.9,
      noAnswerSummaryNote: "and sent text"
    });
    expect(text.split("\n")[1]).toBe("Outcome: answered, nobody spoke (15 s), and sent text.");
  });

  it("rounds the silent duration to the nearest second, not down", () => {
    const up = composeIntakeLeadSms({ ...base, callerTurns: 0, callDurationSec: 14.9 });
    expect(up.split("\n")[1]).toBe("Outcome: answered, nobody spoke (15 s).");
    const down = composeIntakeLeadSms({ ...base, callerTurns: 0, callDurationSec: 14.4 });
    expect(down.split("\n")[1]).toBe("Outcome: answered, nobody spoke (14 s).");
  });

  it("the no-answer note does not attach when the lead spoke", () => {
    const text = composeIntakeLeadSms({
      ...base,
      callerTurns: 2,
      callDurationSec: 87,
      noAnswerSummaryNote: "and sent text"
    });
    expect(text.split("\n")[1]).toBe("Outcome: spoke with the lead.");
    expect(text).not.toContain("and sent text");
  });

  it("a voicemail outcome still wins over the live-answer inputs", () => {
    // A call that reached a recording has no live answer, so the
    // voicemail wording stands and no live line joins it.
    const text = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: true },
      callerTurns: 2,
      callDurationSec: 87
    });
    expect(text).toContain("Outcome: reached voicemail, left the scripted message.");
    expect(text).not.toContain("spoke with the lead");
    expect(text).not.toContain("nobody spoke");
  });

  it("an inbound live call renders no Outcome line even with caller turns", () => {
    const text = composeIntakeLeadSms({
      ...inboundTransfer,
      callerTurns: 2,
      callDurationSec: 87
    });
    expect(text).not.toContain("Outcome:");
  });

  it("an outbound live call without caller-turn and duration inputs renders no Outcome line", () => {
    // Older callers predate these inputs: the summary keeps its old shape.
    const text = composeIntakeLeadSms(base);
    expect(text).not.toContain("Outcome:");
  });

  it("a missing duration alone renders no live Outcome line", () => {
    const text = composeIntakeLeadSms({ ...base, callerTurns: 2 });
    expect(text).not.toContain("Outcome:");
  });

  it("a missing caller-turn count alone renders no live Outcome line", () => {
    const text = composeIntakeLeadSms({ ...base, callDurationSec: 42 });
    expect(text).not.toContain("Outcome:");
  });

  it("a number-only lead still renders when there is no CRM row", () => {
    const text = composeIntakeLeadSms({ ...base, leadE164: "+16025550100" });
    expect(text).toContain("Lead: +16025550100");
  });

  it("blank enrichment renders no empty labels", () => {
    const text = composeIntakeLeadSms({
      ...base,
      leadE164: "  ",
      known: { name: " ", email: "", leadSource: "" },
      flowContextNote: "   "
    });
    expect(text).not.toContain("Lead:");
    expect(text).not.toContain("Lead email:");
    expect(text).not.toContain("Lead source:");
    expect(text).not.toContain("Call briefing:");
  });

  const inboundTransfer = {
    businessName: "Acme",
    lead: { name: "Javier" },
    transferFromE164: "+14155550109",
    transcript: "AI: Hi",
    maxChars: 3000
  };

  it("the ordinary inbound shape is untouched: no Outcome line, Transferred via kept", () => {
    const text = composeIntakeLeadSms(inboundTransfer);
    expect(text).toContain("New live-transfer lead (AI intake)");
    expect(text).toContain("Transferred via: +14155550109");
    expect(text).not.toContain("Outcome:");
  });

  /**
   * This assertion used to read the other way, and its premise is gone.
   *
   * It pinned "an inbound alert ignores the voicemail flag" because the flag
   * could not honestly be set on one: `voicemail_reached` was registered for
   * outbound calls only, so a verdict on an inbound row could only be leakage
   * from the outbound feature. A partner live transfer bridges the CLIENT's
   * own line into the call we answered, carrier AMD cannot see that leg at
   * all, and 5 of the 8 HomeLight transfers on record reached her mailbox
   * (measured 2026-08-28). The tool ships on those calls now, so the verdict
   * is real, and suppressing it left the owner reading "I captured this on
   * the call" under an empty capture.
   */
  it("says the client's line went to voicemail instead of claiming a capture", () => {
    const text = composeIntakeLeadSms({
      ...inboundTransfer,
      voicemail: { detected: true, messageLeft: true }
    });
    expect(text).toContain("went to voicemail, so there was nobody to capture");
    expect(text).toContain("Outcome: reached voicemail, left the scripted message.");
    // The claim that replaced it must be gone, not merely joined.
    expect(text).not.toContain("I captured this on the call");
    // Still the partner's line, still never presented as the seller's number.
    expect(text).toContain("Transferred via: +14155550109");
  });

  it("distinguishes a message left from one the transfer could not leave", () => {
    const text = composeIntakeLeadSms({
      ...inboundTransfer,
      // Beep proof: the transfer reached a mailbox and left nothing.
      voicemail: { detected: true, messageLeft: false, beepDetected: true }
    });
    expect(text).toContain("Outcome: reached voicemail, no message left.");
  });

  it("does not append an outbound no-answer clause to an inbound voicemail alert", () => {
    const text = composeIntakeLeadSms({
      ...inboundTransfer,
      voicemail: { detected: true, messageLeft: true },
      noAnswerSummaryNote: "and sent text"
    });
    expect(text).toContain("Outcome: reached voicemail, left the scripted message.");
    expect(text).not.toContain("and sent text");
  });

  // An INBOUND session's `ai_takeover.context_note` is model-only instruction
  // text stamped from the partner alert, not a summary for a human. Rendering
  // it would push prompt language into an owner SMS this feature is supposed
  // to leave alone (Bugbot, PR #1600). The briefing is outbound-only, and the
  // composer enforces that rather than trusting the call site to.
  it("never renders a briefing on an inbound alert, even when one is passed", () => {
    const note = "Press 1 when the announcement asks. The seller is on the line after that.";
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: { name: "Javier" },
      transferFromE164: "+14155550109",
      transcript: "AI: Hi",
      maxChars: 3000,
      flowContextNote: note
    });
    expect(text).not.toContain("Call briefing:");
    expect(text).not.toContain(note);
  });

  it("carries no em dash anywhere in the enriched body", () => {
    const text = composeIntakeLeadSms({
      ...base,
      leadE164: "+16025550100",
      known: { name: "Pat Example", email: "patexample@example.com", leadSource: "Clever" },
      flowContextNote: "Their name: Pat Example.",
      voicemail: { detected: true, messageLeft: true }
    });
    expect(text).not.toMatch(/—/);
  });
});

/**
 * Nov 30 2026, outbound place_ai_call, 31 s (Pat Example): a phone call
 * screener answered ("I'll see if this person is available", "Please stay
 * on the line."), the AI held, a short reply came, the AI pitched. No
 * beep, no greeting.ended, no voicemail spoken, no voicemail_reached.
 * Premium AMD said "machine" at 3 s, then only not_sure. The dashboard
 * summary was right ("asked the assistant to hold"), but the owner SMS
 * said "Outcome: reached voicemail, no message left, and sent text."
 * That is false: nothing reached a mailbox.
 *
 * Root cause: call-end stampMachine writes machine_detected true on the
 * first, provisional detection.ended "machine", withdrawn only by an iOS
 * screening event. This screener sent none, so the stamp stood, and the
 * intake summary printed a voicemail Outcome on that stamp alone.
 *
 * The voicemail Outcome line needs proof of a voicemail, not just the
 * provisional stamp: a message spoken, being left, claimed, cut short,
 * or a beep / greeting.ended stamp. Without proof the summary says what
 * actually happened: a screener answered and nobody came on the line.
 */
describe("composeIntakeLeadSms: a provisional machine stamp is not a voicemail", () => {
  const base = {
    businessName: "Amy Laidlaw Real Estate",
    lead: {} as Record<string, string>,
    transcript: "AI: Hi Pat, this is Amy Laidlaw's office.",
    maxChars: 3000,
    callDirection: "outbound" as const
  };
  const inboundTransfer = {
    businessName: "Acme",
    lead: { name: "Javier" },
    transferFromE164: "+14155550109",
    transcript: "AI: Hi",
    maxChars: 3000
  };

  it("case 1: a screener that spoke gets the screener line, not a voicemail line", () => {
    const text = composeIntakeLeadSms({
      ...base,
      known: { name: "Pat Example" },
      leadE164: "+16025550100",
      voicemail: { detected: true, messageLeft: false },
      callerTurns: 3,
      callDurationSec: 31,
      noAnswerSummaryNote: ", and sent text"
    });
    expect(text.split("\n")[1]).toBe(
      "Outcome: a call screener answered, nobody came on the line (31 s), and sent text."
    );
    expect(text).not.toContain("reached voicemail");
  });

  it("case 2: a beep plus a spoken message still says the message was left", () => {
    const text = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: true, beepDetected: true }
    });
    expect(text).toContain("Outcome: reached voicemail, left the scripted message.");
  });

  it("case 3: a beep with nothing spoken still says no message left", () => {
    const text = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: false, beepDetected: true }
    });
    expect(text).toContain("Outcome: reached voicemail, no message left.");
  });

  it("case 4: a message genuinely being left still says so", () => {
    const text = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: false, messageBeingLeft: true }
    });
    expect(text).toContain("Outcome: reached voicemail, the scripted message is being left.");
  });

  it("case 5: no machine stamp and a lead that spoke still says so", () => {
    const text = composeIntakeLeadSms({ ...base, callerTurns: 2, callDurationSec: 87 });
    expect(text.split("\n")[1]).toBe("Outcome: spoke with the lead.");
  });

  it("case 6: a silent provisional machine still says nobody spoke", () => {
    const text = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: false },
      callerTurns: 0,
      callDurationSec: 12,
      noAnswerSummaryNote: "and sent text"
    });
    expect(text.split("\n")[1]).toBe("Outcome: answered, nobody spoke (12 s), and sent text.");
    expect(text).not.toContain("reached voicemail");
  });

  it("case 7: an inbound alert with a provisional stamp does not claim a voicemail", () => {
    const text = composeIntakeLeadSms({
      ...inboundTransfer,
      voicemail: { detected: true, messageLeft: false }
    });
    expect(text).toContain("New live-transfer lead (AI intake)");
    expect(text).not.toContain("went to voicemail");
    expect(text).not.toContain("reached voicemail");
  });

  it("a claimed speak and a cut-short read are both proof of a voicemail", () => {
    const claimed = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: false, claimed: true }
    });
    expect(claimed).toContain("Outcome: reached voicemail, no message left.");
    const cutShort = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: false, cutShort: true }
    });
    expect(cutShort).toContain("Outcome: reached voicemail, no message left.");
  });

  it("a beep is proof for the inbound header too", () => {
    const text = composeIntakeLeadSms({
      ...inboundTransfer,
      voicemail: { detected: true, messageLeft: false, beepDetected: true }
    });
    expect(text).toContain("went to voicemail, so there was nobody to capture");
    expect(text).toContain("Outcome: reached voicemail, no message left.");
  });

  it("a provisional stamp with caller turns but no duration still renders no Outcome line", () => {
    // Older callers predate the turn/duration inputs: without them the
    // summary keeps its old shape rather than guessing a screener line.
    const text = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: false },
      callerTurns: 3
    });
    expect(text).not.toContain("Outcome:");
  });
});

/**
 * Outbound follow-up summaries open with a plain caps title, not a
 * "BusinessName: ..." header line. Special Unicode "bold" letters are
 * rejected: they flip the body to the 70-char UCS-2 alphabet and roughly
 * double segments on long owner summaries. GSM-7 ASCII only, no emoji.
 * The title is line 1, the Outcome line is line 2 with its wording
 * unchanged, and the business name rides a later line, so the title is
 * the first thing the owner sees. Inbound headers are untouched.
 */
describe("composeIntakeLeadSms: outbound follow-up caps header", () => {
  const amyBase = {
    businessName: "Amy Laidlaw Real Estate",
    lead: {} as Record<string, string>,
    transcript: "AI: Hi Pat, this is Amy Laidlaw's office.",
    maxChars: 3000,
    callDirection: "outbound" as const
  };

  it("opens with the exact caps title, then the Outcome line, then the business name", () => {
    const text = composeIntakeLeadSms({
      ...amyBase,
      voicemail: { detected: true, messageLeft: true }
    });
    const lines = text.split("\n");
    expect(lines[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(lines[1]).toBe("Outcome: reached voicemail, left the scripted message.");
    expect(lines[2]).toBe("Amy Laidlaw Real Estate");
    expect(text).not.toContain("Amy Laidlaw Real Estate: AI follow-up call summary (AI intake).");
  });

  it("keeps the caps title first when runVars carry a lead type and address", () => {
    const text = composeIntakeLeadSms({
      ...amyBase,
      voicemail: { detected: true, messageLeft: true },
      runVars: { lead_type: "seller", lead_address: "4821 E Calle Ventura, Phoenix, AZ 85018" }
    });
    const lines = text.split("\n");
    expect(lines[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(lines[1]).toBe("Lead type: Seller");
    expect(lines[2]).toBe("Address: 4821 E Calle Ventura, Phoenix, AZ 85018");
    expect(lines[3]).toBe("Outcome: reached voicemail, left the scripted message.");
    expect(lines[4]).toBe("Amy Laidlaw Real Estate");
    expect(text).not.toContain("Amy Laidlaw Real Estate: AI follow-up call summary (AI intake).");
    expect(text).not.toContain("New live-transfer lead");
  });

  it("keeps the Outcome wording on a live answer, with the business name after it", () => {
    const text = composeIntakeLeadSms({
      ...amyBase,
      callerTurns: 1,
      callDurationSec: 180
    });
    const lines = text.split("\n");
    expect(lines[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(lines[1]).toBe("Outcome: spoke with the lead.");
    expect(lines[2]).toBe("Amy Laidlaw Real Estate");
  });

  it("carries the no-answer note on the Outcome line, not on the title", () => {
    const text = composeIntakeLeadSms({
      ...amyBase,
      voicemail: { detected: true, messageLeft: true },
      noAnswerSummaryNote: "and sent text"
    });
    const lines = text.split("\n");
    expect(lines[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(lines[1]).toBe("Outcome: reached voicemail, left the scripted message, and sent text.");
    expect(lines[2]).toBe("Amy Laidlaw Real Estate");
  });

  it("puts the business name right after the title when there is no Outcome line", () => {
    const text = composeIntakeLeadSms(amyBase);
    const lines = text.split("\n");
    expect(lines[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(lines[1]).toBe("Amy Laidlaw Real Estate");
    expect(text).not.toContain("AI follow-up call summary (AI intake).");
  });

  it("leaves the inbound live-transfer header untouched", () => {
    const text = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: { name: "Javier", phone: "+15551112222" },
      transferFromE164: "+14155550109",
      transcript: "AI: Hi\nClient: I want to sell",
      maxChars: 3000
    });
    expect(text.split("\n")[0]).toBe(
      "Amy Laidlaw Real Estate: New live-transfer lead (AI intake), the team missed the warm handoff, so I captured this on the call."
    );
    expect(text).not.toContain("AI FOLLOW-UP CALL SUMMARY");
  });

  it("leaves the inbound voicemail live-transfer header untouched", () => {
    const text = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transferFromE164: "+14155550109",
      transcript: "",
      maxChars: 3000,
      // A message was left: that is voicemail proof, so the voicemail
      // header applies. A bare detected stamp alone is not proof (the
      // provisional-machine rule) and would take the live-transfer header.
      voicemail: { detected: true, messageLeft: true }
    });
    expect(text.split("\n")[0]).toBe(
      "Amy Laidlaw Real Estate: Live-transfer referral (AI intake), the client's line went to voicemail, so there was nobody to capture."
    );
    expect(text).not.toContain("AI FOLLOW-UP CALL SUMMARY");
  });

  it("keeps the caps title while trimming an over-cap outbound body", () => {
    // Same shape as the Karen-shaped 10-segment test: a long briefing
    // and transcript force the trim, and the header must survive it.
    const text = composeIntakeLeadSms({
      ...amyBase,
      leadE164: "+16025550100",
      known: { name: "Pat Example" },
      transcript: [
        "AI: Hi Pat, this is Amy Laidlaw's office, thanks for calling about selling your home.",
        "Client: We have been thinking about selling for a while now, and the timing finally feels right for our family, and we would love to get the process started while the market is still strong for sellers in Mesa.",
        "AI: I will email you the comparables for 123 Example St, Mesa tonight and call you Monday morning to talk through them."
      ].join("\n"),
      flowContextNote: `Seller lead via RealEstateAgents.com. ${"Briefing detail about the seller and the listing. ".repeat(40)}`,
      voicemail: { detected: true, messageLeft: true },
      noAnswerSummaryNote: "and sent text"
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const lines = text.split("\n");
    expect(lines[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(lines[1]).toBe("Outcome: reached voicemail, left the scripted message, and sent text.");
    expect(lines).toContain("Amy Laidlaw Real Estate");
  });

  it("never grows segments on a long Amy-length body", () => {
    // Amy-length: lead lines, briefing, a long transcript, voicemail
    // outcome. The new header is shorter than the old one-line header,
    // so the new body must cost no more segments than the old wording.
    const longTranscript = [
      "AI: Hi Pat, this is Amy Laidlaw's office calling about your home in Mesa.",
      ...Array.from(
        { length: 12 },
        (_, i) =>
          `AI: Follow-up detail ${i + 1} about the listing, the pricing, and the timing for the sale.`
      ),
      "Client: Thanks, that all sounds good, let us talk again on Monday morning.",
      "AI: Perfect, I will call you Monday morning to talk through the comparables. Have a great day."
    ].join("\n");
    const text = composeIntakeLeadSms({
      ...amyBase,
      leadE164: "+16025550100",
      known: { name: "Pat Example", email: "patexample@example.com", leadSource: "Clever" },
      transcript: longTranscript,
      flowContextNote: `Pat Example inquired about selling in Mesa. ${"Briefing detail about the seller and the listing. ".repeat(20)}`,
      voicemail: { detected: true, messageLeft: true },
      noAnswerSummaryNote: "and sent text"
    });
    // The old wording carried the same name and wording on one line.
    const lines = text.split("\n");
    const titleIdx = lines.indexOf("AI FOLLOW-UP CALL SUMMARY");
    expect(titleIdx).toBeGreaterThanOrEqual(0);
    const nameIdx = lines.indexOf("Amy Laidlaw Real Estate", titleIdx + 1);
    expect(nameIdx).toBeGreaterThan(titleIdx);
    const oldLines = [...lines];
    oldLines.splice(nameIdx, 1);
    oldLines[titleIdx] = "Amy Laidlaw Real Estate: AI follow-up call summary (AI intake).";
    const oldBody = oldLines.join("\n");
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(smsSegmentCount(oldBody));
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    // GSM-7 only: no Unicode bold, no emoji, nothing outside ASCII.
    expect(text).not.toMatch(/[^\x00-\x7F]/);
  });
});

describe("extractIntakeAlertContext", () => {
  it("pulls the live note and the voicemail stamps out of a session context", () => {
    const ctx = extractIntakeAlertContext({
      outbound: true,
      machine_detected: true,
      voicemail_spoken: true,
      ai_takeover: { notify_e164: "+16025550142", context_note: "  Their name: Pat.  " }
    });
    expect(ctx).toEqual({
      contextNote: "Their name: Pat.",
      machineDetected: true,
      voicemailSpoken: true,
      voicemailBeingLeft: false,
      voicemailCutShort: false,
      voicemailClaimed: false,
      voicemailBeepDetected: false,
      transferFailed: false,
      transferBridged: false
    });
  });

  it("pulls the no-answer summary clause off the session, and drops a blank one", () => {
    const ctx = extractIntakeAlertContext({
      no_answer_summary_note: "  and sent text  ",
      machine_detected: true
    });
    expect(ctx.noAnswerSummaryNote).toBe("and sent text");
    expect(ctx.machineDetected).toBe(true);
    const blank = extractIntakeAlertContext({ no_answer_summary_note: "   " });
    expect(blank.noAnswerSummaryNote).toBeUndefined();
  });

  it("reads a held claim without the delivered stamp as being-left", () => {
    const ctx = extractIntakeAlertContext({ machine_detected: true, voicemail_claimed: true });
    expect(ctx.voicemailSpoken).toBe(false);
    expect(ctx.voicemailBeingLeft).toBe(true);
    expect(ctx.voicemailClaimed).toBe(true);
    // Once delivery is stamped the in-flight marker clears: the two states
    // are exclusive so the alert copy has one truth to render.
    const done = extractIntakeAlertContext({
      machine_detected: true,
      voicemail_claimed: true,
      voicemail_spoken: true
    });
    expect(done.voicemailSpoken).toBe(true);
    expect(done.voicemailBeingLeft).toBe(false);
    expect(done.voicemailClaimed).toBe(true);
  });

  it("reads a beep stamp as voicemail proof, and drops a blank one", () => {
    // call-end stamps greeting_beep_detected_at when Telnyx delivers
    // greeting.ended with beep_detected. A beep is its own proof of a
    // voicemail, even when no script was configured and nothing was spoken.
    const ctx = extractIntakeAlertContext({
      machine_detected: true,
      greeting_beep_detected_at: "2026-11-30T12:00:00.000Z"
    });
    expect(ctx.voicemailBeepDetected).toBe(true);
    expect(extractIntakeAlertContext({ machine_detected: true }).voicemailBeepDetected).toBe(
      false
    );
    expect(
      extractIntakeAlertContext({ greeting_beep_detected_at: "" }).voicemailBeepDetected
    ).toBe(false);
    expect(
      extractIntakeAlertContext({ greeting_beep_detected_at: 123 }).voicemailBeepDetected
    ).toBe(false);
  });

  it("defaults safely on junk and on missing keys", () => {
    for (const raw of [null, undefined, "x", 5, [], {}, { ai_takeover: 5 }]) {
      const ctx = extractIntakeAlertContext(raw);
      expect(ctx.machineDetected).toBe(false);
      expect(ctx.voicemailSpoken).toBe(false);
      expect(ctx.voicemailBeingLeft).toBe(false);
      expect(ctx.voicemailCutShort).toBe(false);
      expect(ctx.voicemailClaimed).toBe(false);
      expect(ctx.voicemailBeepDetected).toBe(false);
      expect(ctx.contextNote).toBeUndefined();
    }
  });

  it("reads a cut-short stamp: the claim stays held, the verdict is recorded", () => {
    // Sam Rivera, Nov 17 2026: the model won the speak claim, the
    // end_call plausibility gate refused to confirm, and no stamp recorded
    // the refusal, so the alert said "being left" for a message that was
    // never left. The raw claim state is unchanged (still held, not
    // spoken); the cut-short flag is what the alert gates on.
    const ctx = extractIntakeAlertContext({
      machine_detected: true,
      voicemail_claimed: true,
      voicemail_cut_short: true
    });
    expect(ctx.voicemailSpoken).toBe(false);
    expect(ctx.voicemailBeingLeft).toBe(true);
    expect(ctx.voicemailCutShort).toBe(true);
    expect(ctx.voicemailClaimed).toBe(true);
  });

  it("cut-short stamp must be literal true, never merely truthy", () => {
    const ctx = extractIntakeAlertContext({ voicemail_claimed: true, voicemail_cut_short: 1 });
    expect(ctx.voicemailCutShort).toBe(false);
  });

  it("drops a blank note rather than emitting an empty briefing line", () => {
    const ctx = extractIntakeAlertContext({ ai_takeover: { context_note: "   " } });
    expect(ctx.contextNote).toBeUndefined();
  });

  it("stamps must be literal true, never merely truthy", () => {
    const ctx = extractIntakeAlertContext({ machine_detected: "yes", voicemail_spoken: 1 });
    expect(ctx.machineDetected).toBe(false);
    expect(ctx.voicemailSpoken).toBe(false);
  });
});

/**
 * Aug 14 2026, HomeLight transfer, call 28f9c228. This is the persona that
 * ran on that call: the AI-takeover path builds its instruction here, not in
 * systemInstructionForBusiness, so rules added only there would have missed
 * the incident they were written for (caught by Bugbot on PR #1377).
 *
 * The transfer dropped the AI into the seller's voicemail. It ran this
 * script at the recording: the "read it back to confirm it" rule below is
 * what turned menu digits into "that's 975 568. Is that correct?", and with
 * nobody replying the model supplied the seller's answer itself, role token
 * and all, then answered its own question.
 */
describe("intakeSystemInstruction: call-integrity rules", () => {
  const variants: Array<[string, string]> = [
    ["inbound seller takeover", intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", [])],
    [
      "outbound call",
      intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", [], false, undefined, true)
    ],
    [
      "transfer mode",
      intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", [], false, {
        agentName: "Dave"
      })
    ]
  ];

  for (const [label, instr] of variants) {
    it(`forbids voicing the caller's side in ${label}`, () => {
      expect(instr).toContain("Never speak the caller's side of the conversation");
      expect(instr).toContain("never write out a role label");
      expect(instr).toContain("Only ever react to words the caller actually said");
    });

    it(`teaches recordings are not people in ${label}`, () => {
      expect(instr).toContain("recorded system rather than a person");
      expect(instr).toContain("do not carry on a conversation with it");
      // The precise trap on the incident call: digits read out by a menu are
      // not a number the caller gave, and this persona is told to collect a
      // callback number and read it back.
      expect(instr).toContain("never treat digits or words it reads out as something the caller told you");
    });
  }
});

describe("intakeSystemInstruction: home-value and comps questions", () => {
  const variants: Array<[string, string]> = [
    ["inbound seller takeover", intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", [])],
    [
      "outbound call",
      intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", [], false, undefined, true)
    ],
    [
      "transfer mode",
      intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", [], false, {
        agentName: "Dave"
      })
    ]
  ];

  for (const [label, instr] of variants) {
    it(`carries the home-value rule in ${label}`, () => {
      expect(instr).toContain(HOME_VALUE_LINE);
    });

    it(`never invents a valuation in ${label}`, () => {
      expect(instr).toContain("do not invent a price");
      expect(instr).toContain("never quote a portal estimate as if it were a verified valuation");
    });

    it(`captures the question with the address for the owner in ${label}`, () => {
      expect(instr).toContain("record the question in `capture_lead` notes as a valuation or comps request");
      expect(instr).toContain("with the address");
    });

    it(`promises a callback, never a number, in ${label}`, () => {
      expect(instr).toContain("Promise a callback from the team about it, never a number");
    });
  }

  it("surfaces a captured valuation request in the finished-call owner SMS", () => {
    const sms = composeIntakeLeadSms({
      businessName: "Amy Laidlaw",
      lead: {
        name: "Sam Rivera",
        address: "123 Example St",
        notes: "Valuation request: asked what the home would sell for, wants comps"
      },
      transcript: "",
      maxChars: 1600,
      callDirection: "outbound",
      leadE164: "+12025550100"
    });
    expect(sms).toContain("Valuation request: asked what the home would sell for");
    expect(sms).toContain("123 Example St");
  });
});

/**
 * The accept keypress is the whole HomeLight mechanic: the call is answered
 * into a partner announcement and the referral is won by pressing a digit on
 * a timer (docs/tenants/homelight-flow.md, "the accept is a DTMF keypress").
 * The bridge arms that with an ivrGate, a `press_digits` tool, and a
 * coordinator cue telling the model to stay silent and press the key.
 *
 * RECORDED_SYSTEM_LINE rides every intake session, gated ones included, and
 * a persistent system-instruction rule outranks a mid-call cue. Written
 * without a carve-out it forbade answering a recording's prompts at all,
 * which would have made the model sit through the announcement and lose the
 * referral: a worse failure than the voicemail incident it was written for
 * (Bugbot, PR #1377).
 */
describe("intakeSystemInstruction: the recording rule leaves the accept press alone", () => {
  const instr = intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", []);

  it("permits pressing a key when a coordinator message asks for it", () => {
    expect(instr).toContain("press a key");
    expect(instr).toContain("Pressing a key is not talking to it");
  });

  it("still bans conversing with the recording and mining it for caller facts", () => {
    // The carve-out must not swallow the rule it is carved out of.
    expect(instr).toContain("do not carry on a conversation with it");
    expect(instr).toContain("never treat digits or words it reads out as something the caller told you");
  });
});

/**
 * The platform already owns voicemail policy for outbound calls: a
 * `place_ai_call` step leaves a message ONLY when the author set
 * `voicemailTemplate`, and without one the AI hangs up rather than talk to a
 * recording (the outcome reason is `voicemail_no_message`, and the compile
 * docs say plainly that talking to a recording wastes minutes).
 *
 * An unconditional "at the beep, leave one short message" in the persistent
 * instruction would override that: every unscripted call would start
 * improvising voicemails at customers, in copy nobody approved.
 */
describe("intakeSystemInstruction: voicemail deference", () => {
  const instr = intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", []);

  it("leaves a message only when it was given one to leave", () => {
    expect(instr).toContain("your instructions include a message to leave");
    expect(instr).toContain("do not improvise one");
  });

  it("still bans reading the briefing into a voicemail", () => {
    expect(instr).toContain("Never read out lead details");
  });
});

/**
 * The keypad exception is scoped per ANNOUNCEMENT, not per press, and both
 * halves of that are load-bearing.
 *
 * Re-pressing the SAME announcement is designed behavior: a Telnyx OK is not
 * proof the partner accepted, so an early blind fallback can land before the
 * menu is listening while the partner keeps looping "press 1". ivr-gate-press
 * allows up to IVR_MAX_ACCEPT_PRESSES with a cooldown, and sendPostAcceptCue
 * explicitly tells the model to press again if the recording is still asking.
 * A "spent once you have pressed" rule would outrank that cue and cost the
 * referral on an early first tone.
 *
 * Pressing into a DIFFERENT, later recording is the failure. On the incident
 * call (28f9c228) the seller's mailbox offered "Replay your message. Press
 * one. To continue recording, press two." That is the partner gate's DTMF
 * aimed at a stranger's voicemail. Both directions caught by Bugbot on #1377.
 */
describe("intakeSystemInstruction: the keypad exception is scoped per announcement", () => {
  const instr = intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", []);

  it("scopes the press to the announcement it was told about", () => {
    expect(instr).toContain("only the announcement the coordinator named");
  });

  it("still allows re-pressing that same announcement while it loops", () => {
    expect(instr).toContain("if that same announcement is still asking, press again");
  });

  it("names the later-recording case it must not press into", () => {
    expect(instr).toContain("a voicemail menu offering to replay");
    expect(instr).toContain("do not press anything");
  });
});

/**
 * The inbound live-transfer leg can reach a MACHINE, and the generic
 * recordings rule alone leaves it silent rather than useful.
 *
 * On 2026-08-16 (Thomas L., the 16:40Z call) HomeLight bridged the accepted
 * referral onward to the seller's phone, which was off: a carrier voice said
 * "592030 is not available.", the model asked it whether it was trying to
 * give a phone number, and the seller's mailbox recorded four minutes of
 * one-sided intake before the time-limit menu ended it. Two fixes, both
 * scoped to the INBOUND branch only: name the carrier signatures verbatim so
 * recognition fires before the first wrong reply, and hand the persona ONE
 * pre-written message so the mailbox gets something useful instead of
 * improvisation (outbound calls keep their authored voicemailTemplate
 * policy, so they must NOT inherit this default).
 */
describe("intakeSystemInstruction: inbound carrier-voicemail handling", () => {
  const inbound = intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", [], true);

  it("names the carrier signatures verbatim so recognition beats the first reply", () => {
    expect(inbound).toContain('"is not available"');
    expect(inbound).toContain('"please record your message"');
    expect(inbound).toContain('"at the tone"');
    expect(inbound).toContain("never treat a number it reads out as the seller's number");
  });

  it("gives the ONE scripted message, business-named, with no briefing details", () => {
    expect(inbound).toContain(
      '"Hi, this is the office of Amy Laidlaw calling back about the home you asked about selling. We will try you again shortly. Thank you."'
    );
    expect(inbound).toContain("leave EXACTLY this one message, once, and nothing else");
    expect(inbound).toContain("no details from your briefing");
  });

  it("ends the call via end_call when available, by silence otherwise", () => {
    expect(inbound).toContain("then call `end_call` and say nothing more");
    const withoutEndCall = intakeSystemInstruction(
      "Amy Laidlaw",
      undefined,
      "America/Phoenix",
      [],
      false
    );
    expect(withoutEndCall).toContain("end the call by saying nothing more");
  });

  it("outbound and transfer calls keep the authored voicemailTemplate policy instead", () => {
    const outbound = intakeSystemInstruction(
      "Amy Laidlaw",
      undefined,
      "America/Phoenix",
      [],
      true,
      undefined,
      true
    );
    const transfer = intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", [], true, {
      agentName: "Dave"
    });
    for (const instr of [outbound, transfer]) {
      expect(instr).not.toContain("calling back about the home you asked about selling");
      expect(instr).not.toContain("THE LINE IS NOT ALWAYS A PERSON");
    }
  });

  it("carries no em dash and no receptionist label", () => {
    expect(INBOUND_VOICEMAIL_RECOGNITION_LINE).not.toMatch(/—/);
    expect(inboundVoicemailMessageLine("Amy Laidlaw", true)).not.toMatch(/—/);
    expect(INBOUND_VOICEMAIL_RECOGNITION_LINE.toLowerCase()).not.toContain("receptionist");
  });
});

/**
 * Apple call screening on calls WE place (flow dials now run
 * premium_ios_call_screening_detection). The screening robot transcribes
 * what the caller says for the person deciding whether to pick up: one clear
 * identification sentence gets the call through, a full opener read at the
 * robot looks like spam on their screen, and conversing with it would break
 * the recordings rule.
 */
describe("intakeSystemInstruction: Apple call screening identification", () => {
  it("outbound and transfer personas carry the one-sentence identification", () => {
    const outbound = intakeSystemInstruction(
      "Amy Laidlaw",
      undefined,
      "America/Phoenix",
      [],
      true,
      undefined,
      true
    );
    const transfer = intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", [], true, {
      agentName: "Dave"
    });
    for (const instr of [outbound, transfer]) {
      expect(instr).toContain(
        '"This is Amy Laidlaw\'s office with a quick follow-up call."'
      );
      expect(instr).toContain("say exactly ONE short sentence");
      expect(instr).toContain("stay quiet until a real person speaks");
    }
  });

  it("the inbound live-transfer persona does not (nobody screens a call they placed)", () => {
    const inbound = intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", [], true);
    expect(inbound).not.toContain("call screening voice answers");
  });

  it("carries no em dash", () => {
    expect(iosScreeningLine("Amy Laidlaw")).not.toMatch(/—/);
  });
});

/**
 * Robotic screeners and human gatekeepers on calls WE place.
 *
 * BA Fitness, call 10f2aa1d (2026-11-17): the person who answered said
 * "I'll see if this person is available." and the assistant closed the call
 * with "Thanks. I'll try them again another time." instead of waiting. She
 * was offering to get the lead, not refusing. A screener (Google Call
 * Screen, AT&T Call Protect, Verizon Call Filter, T-Mobile Scam Shield) is
 * a robot fronting a real person, and a gatekeeper is a live person fetching
 * the lead: neither is a mailbox, so neither gets a hangup, a
 * `voicemail_reached` report, or the someone-else close. The close belongs
 * only after a clear "not available" or "will not come to the phone".
 */
describe("intakeSystemInstruction: robotic screeners and human gatekeepers", () => {
  const outboundInstruction = () =>
    intakeSystemInstruction("BA Fitness", undefined, "America/Denver", [], true, undefined, true, undefined, undefined, true);
  const transferInstruction = () =>
    intakeSystemInstruction("BA Fitness", undefined, "America/Denver", [], true, {
      agentName: "Dave"
    });

  it("Gail's exact line means wait, not the someone-else close", () => {
    const line = gatekeeperLine("BA Fitness", true);
    expect(line).toContain("I'll see if this person is available.");
    expect(line).toContain("Do NOT hang up");
    expect(line).toContain("do NOT call `voicemail_reached`");
    expect(line).toContain("wait quietly for them to come to the phone");
    for (const instr of [outboundInstruction(), transferInstruction()]) {
      expect(instr).toContain("I'll see if this person is available.");
      expect(instr).toContain("wait quietly for them to come to the phone");
    }
  });

  it("Google Call Screen gets the one-sentence identification and no voicemail report", () => {
    const line = roboticScreenerLine("BA Fitness", true);
    expect(line).toContain("Google Call Screen");
    expect(line).toContain("say exactly ONE short sentence");
    expect(line).toContain('"This is BA Fitness\'s office with a quick follow-up call."');
    expect(line).toContain("never call `voicemail_reached` for it");
    expect(line).toContain("never hang up on it");
    for (const instr of [outboundInstruction(), transferInstruction()]) {
      expect(instr).toContain("Google Call Screen");
    }
  });

  it("without the voicemail tool the lines never name it", () => {
    expect(roboticScreenerLine("BA Fitness")).not.toContain("voicemail_reached");
    expect(roboticScreenerLine("BA Fitness")).toContain("never report it as a recording");
    expect(gatekeeperLine("BA Fitness")).not.toContain("voicemail_reached");
    expect(gatekeeperLine("BA Fitness")).toContain("do NOT report it as a recording");
  });

  it("carrier screeners get the same treatment", () => {
    const line = roboticScreenerLine("BA Fitness");
    for (const carrier of ["AT&T Call Protect", "Verizon Call Filter", "T-Mobile Scam Shield"]) {
      expect(line).toContain(carrier);
    }
    expect(line).toContain("this call is being screened");
    expect(line).toContain("stay quiet until a real person speaks");
  });

  it("weak cues count only when the speaker is offering to fetch the lead", () => {
    const line = gatekeeperLine("BA Fitness");
    expect(line).toContain('"please hold"');
    expect(line).toContain("one moment");
    // Round 5: "stay on the line" is no longer a fetch-offer example,
    // carrier/IVR recordings say it constantly.
    expect(line).not.toContain("stay on the line");
    expect(line).toContain("who's calling?");
    expect(line).toContain(
      "only mean the speaker is fetching someone else when they are offering to get the lead"
    );
    expect(line).toContain("if the person on the line is the lead themself");
    expect(line).toContain("drop the wait and use your opening line");
    expect(line).toContain("ask for the lead by first name");
    expect(line).toContain("Say nothing about a clinic, a medical visit");
    expect(line).toContain("This platform rule overrides any conflicting line");
    expect(roboticScreenerLine("BA Fitness")).toContain(
      "This platform rule overrides any conflicting line"
    );
  });

  it("a true mailbox still reports voicemail", () => {
    const instr = outboundInstruction();
    expect(instr).toContain(OUTBOUND_VOICEMAIL_TOOL_LINE);
    expect(instr).toContain("call the `voicemail_reached` tool");
    const deterministic = intakeSystemInstruction(
      "BA Fitness",
      undefined,
      "America/Denver",
      [],
      true,
      undefined,
      true,
      undefined,
      undefined,
      true,
      false,
      undefined,
      true
    );
    expect(deterministic).toContain(OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC);
    expect(deterministic).toContain("CALL SCREENING IS NOT A MAILBOX");
    expect(bridgeLooksMachineGenerated("Please leave a message after the tone")).toBe(true);
    expect(edgeLooksMachineGenerated("Please leave a message after the tone")).toBe(true);
    expect(bridgeLooksMachineGenerated("Your call is important to us, please hold")).toBe(true);
  });

  it("hold music after a fetch offer is still the wait, not a mailbox", () => {
    // Bugbot on #2296: gatekeeperLine banned voicemail_reached while
    // someone fetches the lead, but the recording rules still named hold
    // music a recording, so the live wait could be stamped as voicemail.
    const line = gatekeeperLine("BA Fitness", true);
    expect(line).toContain("hold music, a ringback, or silence is still that wait, not a mailbox");
    expect(line).toContain("do not call `voicemail_reached` for it");
    expect(line).toContain("do not leave a message");
    expect(line).toContain("until a person speaks again");
    expect(line).toContain("the gatekeeper clearly says the lead is not available");
    for (const voicemailLine of [
      OUTBOUND_VOICEMAIL_TOOL_LINE,
      OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC
    ]) {
      expect(voicemailLine).toContain("HOLD AFTER A FETCH OFFER IS NOT A MAILBOX");
      expect(voicemailLine).toContain("If a live person offered to fetch the person you called");
      expect(voicemailLine).toContain(
        "hold music, a ringback, or silence is still that wait, not a mailbox"
      );
    }
    // Without the tool the hold carve-out never names it, like the rest
    // of the gatekeeper line.
    expect(gatekeeperLine("BA Fitness")).toContain("still that wait, not a mailbox");
    expect(gatekeeperLine("BA Fitness")).not.toContain("voicemail_reached");
    expect(outboundInstruction()).toContain("HOLD AFTER A FETCH OFFER IS NOT A MAILBOX");
    const deterministic = intakeSystemInstruction(
      "BA Fitness",
      undefined,
      "America/Denver",
      [],
      true,
      undefined,
      true,
      undefined,
      undefined,
      true,
      false,
      undefined,
      true
    );
    expect(deterministic).toContain("HOLD AFTER A FETCH OFFER IS NOT A MAILBOX");
  });

  it("a true mailbox with no prior offer still reports voicemail", () => {
    // The hold carve-out is scoped to a wait after a live fetch offer:
    // carrier hold with no offer is still a recording.
    for (const voicemailLine of [
      OUTBOUND_VOICEMAIL_TOOL_LINE,
      OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC
    ]) {
      expect(voicemailLine).toContain("IF YOU REACH A RECORDING, REPORT IT BEFORE YOU SAY ANYTHING ELSE");
      expect(voicemailLine).toContain("call the `voicemail_reached` tool");
      expect(voicemailLine).toContain("Without such an offer, hold music is still a recording");
    }
  });

  it("a clear not-here may use the someone-else close", () => {
    const line = gatekeeperLine("BA Fitness");
    expect(line).toContain("Only if the gatekeeper clearly says");
    expect(line).toContain("not available");
    expect(line).toContain("will not come to the phone");
    expect(line).toContain('"Thanks. I\'ll try them again another time."');
  });

  it("when the lead comes to the phone, introduce yourself once in a short line and continue", () => {
    // Round 10: the old "greet them naturally with your opening line as
    // if the call just began" conflicted with the say-once rule the
    // opener was already spent on the gatekeeper. The lead now gets one
    // short introduction, matching the gatekeeper handoff exception.
    const line = gatekeeperLine("BA Fitness");
    expect(line).toContain("When the lead comes to the phone");
    expect(line).toContain('"hello"');
    expect(line).toContain('"speaking"');
    expect(line).toContain("introduce yourself to the lead once in a short line (who is calling and why)");
    expect(line).not.toContain("as if the call just began");
    expect(line).toContain("continue the conversation");
    expect(line).toContain("Only if the gatekeeper clearly says");
    expect(line).toContain("not available");
    expect(line).toContain('"Thanks. I\'ll try them again another time."');
  });

  it("an AMD machine verdict plus a gatekeeper transcript must not force a hangup", () => {
    const gatekeeperSpeech = "Please hold. I'll see if this person is available.";
    expect(bridgeLooksMachineGenerated(gatekeeperSpeech)).toBe(false);
    expect(edgeLooksMachineGenerated(gatekeeperSpeech)).toBe(false);
    expect(bridgeLooksMachineGenerated("Please hold")).toBe(false);
    expect(edgeLooksMachineGenerated("Please hold")).toBe(false);
    expect(
      shouldSpeakOnBridgeBeep({
        iosScreening: false,
        alreadyClaimed: false,
        voicemailReached: false,
        heardMachinePhrase: bridgeLooksMachineGenerated(gatekeeperSpeech)
      })
    ).toBe("no_verdict");
    expect(
      shouldSpeakOnBridgeBeep({
        iosScreening: false,
        alreadyClaimed: false,
        voicemailReached: false,
        heardMachinePhrase: bridgeLooksMachineGenerated("Please leave a message after the tone")
      })
    ).toBe("speak");
  });

  it("the inbound live-transfer persona does not carry the outbound screener lines", () => {
    const inbound = intakeSystemInstruction("BA Fitness", undefined, "America/Denver", [], true);
    expect(inbound).not.toContain("Google Call Screen");
    expect(inbound).not.toContain("I'll see if this person is available.");
  });

  it("carries no em dash", () => {
    expect(roboticScreenerLine("BA Fitness")).not.toMatch(/—/);
    expect(gatekeeperLine("BA Fitness")).not.toMatch(/—/);
    expect(outboundInstruction()).not.toMatch(/—/);
  });
});

/**
 * Reporting a recording on calls WE placed.
 *
 * Carrier AMD is primary and it guesses wrong on personal greetings: it read
 * Jim Inderberg's mailbox as `human_residence` (2026-08-17), so nothing
 * stamped the call, the cadence recorded "spoke with them", and the follow-up
 * text that only sends on no-answer was skipped. On the same day the
 * assistant delivered a full listing pitch into Jennifer Kline's mailbox and
 * narrated a transfer it never made. The `voicemail_reached` tool is where
 * the assistant's own verdict goes, and the rule ships only with the tool.
 */
describe("intakeSystemInstruction: reporting a recording", () => {
  const withTool = intakeSystemInstruction(
    "Amy Laidlaw",
    undefined,
    "America/Phoenix",
    [],
    true,
    undefined,
    true,
    undefined,
    undefined,
    true
  );

  it("names the recording signatures verbatim and reports BEFORE speaking", () => {
    expect(withTool).toContain("`voicemail_reached`");
    expect(withTool).toContain('"please record your message"');
    expect(withTool).toContain('"when you have finished recording you may hang up"');
    expect(withTool).toContain("REPORT IT BEFORE YOU SAY ANYTHING ELSE");
    // The Jennifer failure in one clause: no pitch at a machine, and no
    // narrating a transfer that is not happening.
    expect(withTool).toContain("never narrate an action you are about to take");
  });

  it("reads a returned script verbatim, and stays silent when there is none", () => {
    expect(withTool).toContain("read that text aloud word for word");
    expect(withTool).toContain("If it returns no script, say nothing at all");
  });

  // Three endings, not two. When the OTHER path already holds the claim a
  // message is playing into the recording right now, so hanging up would cut
  // it off part way through (Bugbot, PR #1428).
  it("waits instead of hanging up when a message is already being left", () => {
    expect(withTool).toContain("a message is already being left");
    expect(withTool).toContain("do NOT end the call");
    expect(withTool).toContain("cut that message off part way through");
  });

  it("ships the rule only when the tool exists", () => {
    const withoutTool = intakeSystemInstruction(
      "Amy Laidlaw",
      undefined,
      "America/Phoenix",
      [],
      true,
      undefined,
      true
    );
    expect(withoutTool).not.toContain("voicemail_reached");
  });

  it("carries no em dash and never says receptionist", () => {
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE).not.toMatch(/—/);
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE.toLowerCase()).not.toContain("receptionist");
  });
});

/**
 * The partner LIVE TRANSFER carve-out.
 *
 * A gated call is answered into the referral service's own menu before the
 * seller is dialled at all, so the recording rule above describes that menu
 * word for word. Measured 2026-08-28: 5 of the 8 HomeLight live transfers on
 * record landed in the seller's mailbox, none of them recorded as such, which
 * is why the tool ships here at all. This exception is what stops that same
 * tool ending a referral during the partner's menu, before the seller has
 * even been dialled.
 */
describe("intakeSystemInstruction: the partner menu is not a mailbox", () => {
  const gated = intakeSystemInstruction(
    "Amy Laidlaw",
    undefined,
    "America/Phoenix",
    [],
    true,
    undefined,
    false,
    undefined,
    undefined,
    true,
    true
  );

  it("ships the carve-out on a gated session", () => {
    expect(gated).toContain(TRANSFER_PARTNER_MENU_LINE);
  });

  /**
   * The tool REPLACES the direct read, it does not sit beside it.
   *
   * `inboundVoicemailMessageLine` is a complete procedure that never reports
   * the recording (leave the message, then end the call) and it lands earlier
   * in the prompt than the tool rule. Shipping both leaves the model exactly
   * the unstamped path it took on Aug 24 and Aug 28: message delivered,
   * session never marked as a machine, owner alerted that a lead was
   * captured. Recognition stays; only the bypass goes.
   */
  it("drops the direct-read procedure once the tool can carry the verdict", () => {
    expect(gated).toContain(INBOUND_VOICEMAIL_RECOGNITION_LINE);
    expect(gated).not.toContain("leave EXACTLY this one message");
    expect(gated).toContain("`voicemail_reached`");
  });

  it("keeps the direct read where no tool can exist", () => {
    const noTool = intakeSystemInstruction("Amy Laidlaw", undefined, "America/Phoenix", [], true);
    expect(noTool).toContain("leave EXACTLY this one message");
    expect(noTool).not.toContain("`voicemail_reached`");
  });

  it("bounds the exception by the keypress, not by the menu's wording", () => {
    // Partners reword their menus; "before the keypress" and "after it" hold.
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("Until you have pressed the accept digit");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("Only what you hear AFTER that");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("do not call `voicemail_reached`");
  });

  it("post-accept connect hold is the wait, not a mailbox", () => {
    // Bugbot on #2296 round 3: after the accept digit the partner's connect
    // audio is hold music with no fetch offer, so the voicemail rule's
    // "Without such an offer, hold music is still a recording" sentence
    // could stamp the referral as a mailbox while the partner is still
    // dialing the seller.
    // Bugbot on #2296 round 4: the old last sentence made a live seller
    // reportable as voicemail, which drops the referral. Only a real
    // mailbox greeting on the seller's line is reportable after that.
    expect(TRANSFER_PARTNER_MENU_LINE).toContain(
      "After the accept digit, hold music or a ringback while the service is connecting you is still the wait, not a mailbox"
    );
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("do not call `voicemail_reached` for it");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("do not leave a message");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("until the seller's own line is reached");
    expect(TRANSFER_PARTNER_MENU_LINE).not.toContain("is what can be reported");
    // Round 8: only the seller themself is the referral to greet. A live
    // person offering to fetch the seller is a gatekeeper, not the
    // referral, so the old blanket sentence is gone.
    expect(TRANSFER_PARTNER_MENU_LINE).not.toContain(
      "A live person speaking on the seller's line is the referral"
    );
    expect(TRANSFER_PARTNER_MENU_LINE).toContain(
      "Only the seller themself is the referral to greet"
    );
    expect(TRANSFER_PARTNER_MENU_LINE).toContain(
      "A live person who offers to fetch the seller is a gatekeeper"
    );
    // Follow-up after round-8 PASS: point at the gatekeeper rule below
    // instead of telling the model to wait for the seller to come to the
    // phone, which reads as waiting passively rather than following the
    // gatekeeper rule.
    expect(TRANSFER_PARTNER_MENU_LINE).toContain(
      "so follow the gatekeeper rule below"
    );
    expect(TRANSFER_PARTNER_MENU_LINE).not.toContain(
      "wait for the seller to come to the phone"
    );
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("greet them and continue");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("never call `voicemail_reached`");
    // Round 5: "never hang up" is too absolute, inbound live-transfer
    // intake still needs a goodbye plus end_call after capture.
    expect(TRANSFER_PARTNER_MENU_LINE).not.toContain("never hang up");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("do not hang up because they answered");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("never leave a voicemail");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain(
      "after intake, wrap up as the rest of the prompt requires"
    );
    expect(TRANSFER_PARTNER_MENU_LINE).toContain(
      "Only a real mailbox greeting on the seller's line is a mailbox"
    );
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("report it with `voicemail_reached`");
    expect(gated).toContain(TRANSFER_PARTNER_MENU_LINE);
    // The carve-out is what the model reads for the connect phase, and it
    // comes after the rule it narrows.
    expect(gated.indexOf(TRANSFER_PARTNER_MENU_LINE)).toBeGreaterThan(
      gated.indexOf(OUTBOUND_VOICEMAIL_TOOL_LINE)
    );
  });

  it("states the exception AFTER the rule it narrows", () => {
    expect(gated.indexOf(OUTBOUND_VOICEMAIL_TOOL_LINE)).toBeGreaterThanOrEqual(0);
    expect(gated.indexOf(TRANSFER_PARTNER_MENU_LINE)).toBeGreaterThan(
      gated.indexOf(OUTBOUND_VOICEMAIL_TOOL_LINE)
    );
  });

  it("never ships without the rule and tool it narrows", () => {
    // An exception to a rule the model was never given reads as permission.
    const gatedNoTool = intakeSystemInstruction(
      "Amy Laidlaw",
      undefined,
      "America/Phoenix",
      [],
      true,
      undefined,
      false,
      undefined,
      undefined,
      false,
      true
    );
    expect(gatedNoTool).not.toContain(TRANSFER_PARTNER_MENU_LINE);
    expect(gatedNoTool).not.toContain("voicemail_reached");
  });

  it("stays off an ordinary outbound call, which has no partner menu", () => {
    const outbound = intakeSystemInstruction(
      "Amy Laidlaw",
      undefined,
      "America/Phoenix",
      [],
      true,
      undefined,
      true,
      undefined,
      undefined,
      true
    );
    expect(outbound).toContain(OUTBOUND_VOICEMAIL_TOOL_LINE);
    expect(outbound).not.toContain(TRANSFER_PARTNER_MENU_LINE);
  });

  it("carries no em dash", () => {
    expect(TRANSFER_PARTNER_MENU_LINE).not.toMatch(/—/);
  });

  /**
   * The tool's answer and the persona's rule must be the SAME sentence.
   *
   * On a gated call the bridge hands `inboundVoicemailScript` back through
   * `voicemail_reached`, while the persona already carries the same text
   * under "leave EXACTLY this one message". The model is told to read
   * whichever it was handed word for word, so two copies would let a reworded
   * rule and a stale tool answer put two different messages on one mailbox.
   */
  it("hands back the same message the persona already scripts", () => {
    const script = inboundVoicemailScript("Amy Laidlaw Real Estate");
    expect(inboundVoicemailMessageLine("Amy Laidlaw Real Estate", true)).toContain(`"${script}"`);
  });

  it("keeps the script safe on a stranger's mailbox", () => {
    const script = inboundVoicemailScript("Amy Laidlaw Real Estate");
    // No callback number to invent against, no price, no address: the same
    // ban the recordings rule states, enforced on the copy itself.
    expect(script).not.toMatch(/\d{3}[ .-]?\d{3}[ .-]?\d{4}/);
    expect(script).not.toMatch(/\$/);
    expect(script).not.toMatch(/—/);
    expect(script).toContain("Amy Laidlaw Real Estate");
  });
});

/**
 * #2296 round 5 (NCPO review of 43716f4a): fourth round of late Bugbot
 * findings on prompt wording. One failing-first test per thread.
 */
describe("intakeSystemInstruction: #2296 round 5 prompt wording", () => {
  it("a recording saying only 'stay on the line' is not a fetch offer (c66Vu3B)", () => {
    // Carrier/IVR recordings say "stay on the line" constantly, so it must
    // not count as a strong fetch offer: only a live person offering to
    // fetch the lead opens the wait. "please hold" and "stay on the line"
    // stay out of MACHINE_PHRASES for the same reason.
    const line = gatekeeperLine("BA Fitness", true);
    expect(line).not.toContain("stay on the line");
    expect(line).toContain("I'll see if this person is available.");
    expect(line).toContain("If a real person answers and offers to fetch");
    expect(bridgeLooksMachineGenerated("stay on the line")).toBe(false);
    expect(edgeLooksMachineGenerated("stay on the line")).toBe(false);
    expect(bridgeLooksMachineGenerated("please hold")).toBe(false);
    // Hold music after a recording-only "stay on the line" is still a
    // recording: the carve-out needs a live person's offer.
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE).toContain("If a live person offered to fetch");
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE).toContain(
      "Without such an offer, hold music is still a recording"
    );
  });

  it("the non-deterministic voicemail line carries the screening carve-out (c66Vu3G)", () => {
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE).toContain("CALL SCREENING IS NOT A MAILBOX");
    // Round 6 inlined the behavior in the line itself: the old "follow the
    // call screening rule instead" dangled on the inbound paths, where the
    // screening rule never ships.
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE).toContain(
      "A robotic voice asking you to state your name or the reason for your call is screening for a real person who is listening, not a mailbox: say one short identifying sentence, then stay quiet until a real person speaks, and do not call `voicemail_reached` for it, hang up on it, or leave a message with it"
    );
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE).not.toContain("follow the call screening rule");
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE).toContain("do not call `voicemail_reached` for it");
    // The no-offer hold rule still stands for real mailboxes.
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE).toContain(
      "Without such an offer, hold music is still a recording"
    );
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE).toContain("HOLD AFTER A FETCH OFFER IS NOT A MAILBOX");
    // In the assembled unscripted-outbound prompt the screening rule still
    // comes first, ahead of the line that now restates its behavior.
    const instr = intakeSystemInstruction(
      "BA Fitness",
      undefined,
      "America/Denver",
      [],
      true,
      undefined,
      true,
      undefined,
      undefined,
      true
    );
    expect(instr).toContain(roboticScreenerLine("BA Fitness", true));
    expect(instr.indexOf(roboticScreenerLine("BA Fitness", true))).toBeLessThan(
      instr.indexOf(OUTBOUND_VOICEMAIL_TOOL_LINE)
    );
    // The deterministic line carries the same inlined behavior.
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC).toContain(
      "CALL SCREENING IS NOT A MAILBOX"
    );
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC).toContain(
      "say one short identifying sentence, then stay quiet until a real person speaks"
    );
    expect(OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC).not.toContain(
      "follow the call screening rule"
    );
  });

  it("a returning gatekeeper is still the gatekeeper, not the lead (c66Vu3K)", () => {
    const line = gatekeeperLine("BA Fitness");
    expect(line).not.toContain("or starts talking");
    expect(line).toContain("opens the conversation as the lead");
    expect(line).toContain('says "hello"');
    expect(line).toContain('"speaking"');
    expect(line).toContain("their name");
    expect(line).toContain("If the same person who offered to fetch");
    expect(line).toContain("keep waiting");
    expect(line).toContain("close only after a clear not-available");
  });

  it("a live seller on the transfer line is not a 'never hang up' absolute (c66Vu3O)", () => {
    expect(TRANSFER_PARTNER_MENU_LINE).not.toContain("never hang up");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("do not hang up because they answered");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("never leave a voicemail");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain(
      "after intake, wrap up as the rest of the prompt requires"
    );
    // The real-mailbox sentence is untouched.
    expect(TRANSFER_PARTNER_MENU_LINE).toContain(
      "Only a real mailbox greeting on the seller's line is a mailbox"
    );
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("report it with `voicemail_reached`");
  });
});

// The four assembled paths, in the same argument order the bridge passes
// them (gemini-telnyx-bridge.ts). hasVoicemailTool is true on every path
// that can reach a recording, and hasEndCall is true so the goodbye rule
// ships too. Hoisted to module scope so the round-7 tests reuse the same
// paths instead of rebuilding them (r7 assemblePaths fix).
//
// The ivr-gated path passes the transfer object the bridge passes on a
// real takeover session: the bridge passes
// `intake.allowTransfer ? { agentName } : undefined`, and a takeover
// session authorizes a warm transfer, so the deployed ivr-gated prompt
// is built WITH transfer set. Passing undefined here hid that the
// screening block shipped Apple call screening on the partner's leg
// whenever transfer was set (r7).
//
// The ungated inbound path passes hasVoicemailTool=false: the bridge
// registers `voicemail_reached` only on outbound calls and transfer-
// gated sessions (index.ts), so an ungated inbound leg never has the
// tool and its prompt must not arm it (r8).
function assemblePaths(): Record<string, string> {
  const base = {
    business: "BA Fitness",
    tz: "America/Denver",
  };
  return {
    outbound: intakeSystemInstruction(
      base.business, undefined, base.tz, [], true, undefined, true, undefined, undefined, true, false, undefined, false
    ),
    outboundDeterministic: intakeSystemInstruction(
      base.business, undefined, base.tz, [], true, undefined, true, undefined, undefined, true, false, undefined, true
    ),
    inboundUngated: intakeSystemInstruction(
      base.business, undefined, base.tz, [], true, undefined, false, undefined, undefined, false, false, undefined, false
    ),
    ivrGatedInbound: intakeSystemInstruction(
      base.business, undefined, base.tz, [], true, { agentName: "Dave" }, false, undefined, undefined, true, true, undefined, false
    ),
  };
}

/**
 * #2296 round 6 (NCPO review of a93e76f3): the screening carve-out in both
 * OUTBOUND lines pointed at "the call screening rule", which only ships on
 * calls WE place. On the inbound paths the reference dangled: the model was
 * told to follow a rule it was never given. The behavior is now inlined in
 * the lines themselves, and the screener and gatekeeper lines ship on the
 * ivr-gated inbound path too. One failing-first test per brief item.
 */
describe("intakeSystemInstruction: #2296 round 6 screening rule inlined", () => {

  it("no path dangles 'follow the call screening rule instead'; the behavior is inlined", () => {
    for (const [name, instr] of Object.entries(assemblePaths())) {
      expect(instr, name).not.toContain("follow the call screening rule");
    }
    // The behavior itself ships in the OUTBOUND line on every path that
    // can reach a recording, so the carve-out needs no rule from
    // elsewhere in the prompt. The ungated inbound path has no voicemail
    // tool (the bridge never registers it there), so it carries neither
    // the line nor the sentence it inlines: no test may require the
    // outbound screening sentence on that path (r8).
    for (const [name, instr] of Object.entries(assemblePaths())) {
      if (!instr.includes(OUTBOUND_VOICEMAIL_TOOL_LINE)) continue;
      expect(instr, name).toContain("say one short identifying sentence");
      expect(instr, name).toContain("stay quiet until a real person speaks");
      expect(instr, name).toContain(
        "do not call `voicemail_reached` for it, hang up on it, or leave a message with it"
      );
    }
    // Both constants carry the inlined behavior, not the reference.
    for (const line of [OUTBOUND_VOICEMAIL_TOOL_LINE, OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC]) {
      expect(line).not.toContain("follow the call screening rule");
      expect(line).toContain("CALL SCREENING IS NOT A MAILBOX");
      expect(line).toContain("say one short identifying sentence");
    }
  });

  it("every rule a path's prompt refers to is present in that prompt", () => {
    // A reference names a rule; the rule's own text must ship on the same
    // path, or the model is told to follow instructions it was never
    // given. The table is the whole set of "follow the X rule" references
    // the assembled intake prompt can contain.
    const references: Array<{ reference: string; required: string }> = [
      {
        reference: "follow the recording rule",
        required: "Recordings are not people",
      },
      {
        reference: "wrap up as the rest of the prompt requires",
        required: "Only end the call once the conversation is genuinely over",
      },
      {
        reference: "follow the call screening rule",
        required: "say one short identifying sentence",
      },
    ];
    for (const [name, instr] of Object.entries(assemblePaths())) {
      for (const { reference, required } of references) {
        if (instr.includes(reference)) {
          expect(instr, `${name}: "${reference}" needs "${required}"`).toContain(required);
        }
      }
    }
  });

  it("the ivr-gated inbound prompt ships the screener and gatekeeper lines, not Apple screening", () => {
    const instr = assemblePaths().ivrGatedInbound;
    expect(instr).toContain(roboticScreenerLine("BA Fitness", true));
    expect(instr).toContain(gatekeeperLine("BA Fitness", true));
    expect(instr).not.toContain(iosScreeningLine("BA Fitness"));
    // Round 7 supersedes the round-6 ordering for this path: the screening
    // rules no longer land before the voicemail rule. They land after the
    // transfer menu line that defines the accept-digit sequence, scoped to
    // after the digit by IVR_GATED_SCREENING_SCOPE_LINE, so the model never
    // applies them to the partner's menu itself.
    expect(instr.indexOf(TRANSFER_PARTNER_MENU_LINE)).toBeLessThan(
      instr.indexOf(IVR_GATED_SCREENING_SCOPE_LINE)
    );
    expect(instr.indexOf(IVR_GATED_SCREENING_SCOPE_LINE)).toBeLessThan(
      instr.indexOf(roboticScreenerLine("BA Fitness", true))
    );
    expect(instr.indexOf(roboticScreenerLine("BA Fitness", true))).toBeLessThan(
      instr.indexOf(gatekeeperLine("BA Fitness", true))
    );
    // The transfer menu line still ships on this path.
    expect(instr).toContain(TRANSFER_PARTNER_MENU_LINE);
    // The plain inbound path still does not carry the outbound lines: only
    // the ivr gate opens them.
    expect(assemblePaths().inboundUngated).not.toContain(roboticScreenerLine("BA Fitness", true));
    expect(assemblePaths().inboundUngated).not.toContain(gatekeeperLine("BA Fitness", true));
  });
});

/**
 * #2296 round 7 (NCPO range-diff, Nov 23): at 9840d7ac the screener and
 * gatekeeper lines shipped BEFORE TRANSFER_PARTNER_MENU_LINE, unscoped.
 * Read top-down, the model met the screener rule ("say one short
 * identifying sentence" to a robotic voice) and the gatekeeper rule
 * ("that person is a gatekeeper, not the lead") before the rule that
 * says the pre-accept audio is only the partner's menu, to be met with
 * silence + the digit. The two rules now ship after the transfer menu
 * line, bound to the post-accept audio by IVR_GATED_SCREENING_SCOPE_LINE.
 * Round 8 rewords the transfer line itself (see the round-8 describe
 * below): the referral is the seller themself, a fetch offer is a
 * gatekeeper, and the exception is scoped to the recording rule only.
 *
 * The assemblePaths fix rides along: ivrGatedInbound now passes the
 * transfer object the bridge passes on a real takeover session, so the
 * tests assemble the deployed configuration instead of a transfer-less
 * one that hid the Apple-screening leak (the screening block shipped
 * iosScreeningLine whenever transfer was set).
 */
describe("intakeSystemInstruction: #2296 round 7 ivr-gated screening scoped to after the accept digit", () => {
  it("the ivr-gated prompt scopes the screener and gatekeeper lines to after the accept digit", () => {
    const instr = assemblePaths().ivrGatedInbound;
    expect(instr).toContain(IVR_GATED_SCREENING_SCOPE_LINE);
    expect(IVR_GATED_SCREENING_SCOPE_LINE).toContain("only AFTER you have pressed the accept digit");
    // Reading order matches the call sequence: the transfer menu line
    // defines the accept digit first, then the scope binds the next two
    // rules to the audio after it.
    expect(instr.indexOf(TRANSFER_PARTNER_MENU_LINE)).toBeLessThan(
      instr.indexOf(IVR_GATED_SCREENING_SCOPE_LINE)
    );
    expect(instr.indexOf(IVR_GATED_SCREENING_SCOPE_LINE)).toBeLessThan(
      instr.indexOf(roboticScreenerLine("BA Fitness", true))
    );
    expect(instr.indexOf(roboticScreenerLine("BA Fitness", true))).toBeLessThan(
      instr.indexOf(gatekeeperLine("BA Fitness", true))
    );
  });

  it("Apple screening stays off the ivr-gated leg even when a warm transfer is authorized", () => {
    // assemblePaths builds ivrGatedInbound WITH transfer set, mirroring
    // the bridge on a real takeover session.
    const instr = assemblePaths().ivrGatedInbound;
    expect(instr).not.toContain(iosScreeningLine("BA Fitness"));
    // And the same holds without transfer: the screening block is gated
    // on the path, not on the transfer flag.
    const noTransfer = intakeSystemInstruction(
      "BA Fitness", undefined, "America/Denver", [], true, undefined, false, undefined, undefined, true, true, undefined, false
    );
    expect(noTransfer).not.toContain(iosScreeningLine("BA Fitness"));
    // Control: outbound still ships it.
    expect(assemblePaths().outbound).toContain(iosScreeningLine("BA Fitness"));
  });

  it("the outbound path keeps the screening rules before the voicemail rule they narrow", () => {
    const instr = assemblePaths().outbound;
    expect(instr.indexOf(roboticScreenerLine("BA Fitness", true))).toBeLessThan(
      instr.indexOf(OUTBOUND_VOICEMAIL_TOOL_LINE)
    );
    expect(instr.indexOf(gatekeeperLine("BA Fitness", true))).toBeLessThan(
      instr.indexOf(OUTBOUND_VOICEMAIL_TOOL_LINE)
    );
  });

  it("the ungated inbound path still carries no screening rules at all", () => {
    const instr = assemblePaths().inboundUngated;
    expect(instr).not.toContain(IVR_GATED_SCREENING_SCOPE_LINE);
    expect(instr).not.toContain(roboticScreenerLine("BA Fitness", true));
    expect(instr).not.toContain(gatekeeperLine("BA Fitness", true));
    expect(instr).not.toContain(iosScreeningLine("BA Fitness"));
  });
});

/**
 * #2296 round 8 (NCPO review of 9840d7ac, Nov 23): round 7 is a BLOCK.
 * The screener scope and iOS leak fixes pass, but 2 of 4 items were not
 * done: TRANSFER_PARTNER_MENU_LINE still said "A live person speaking on
 * the seller's line is the referral: greet them and continue" and "ONE
 * EXCEPTION, and it comes first". The first sentence tells the model to
 * greet ANY live person on the seller's line as the referral, including
 * a person offering to fetch the seller, whom the gatekeeper rule says
 * to wait on. The second claims to outrank the gatekeeper and screener
 * rules. Both are fixed here: only the seller themself is the referral
 * to greet, a fetch offer is a gatekeeper, and the exception is scoped
 * to the recording rule only.
 *
 * The assemblePaths fix rides along: inboundUngated now passes
 * hasVoicemailTool=false, matching the bridge (index.ts: the voicemail
 * tool is registered only on outbound calls and transfer-gated
 * sessions), so the tests assemble the deployed configuration instead
 * of one that arms `voicemail_reached` on a leg where it never exists.
 */
describe("intakeSystemInstruction: #2296 round 8 referral is the seller themself, exception scoped to the recording rule", () => {
  it("the assembled ivr-gated prompt treats a fetch offer as a gatekeeper, not the referral", () => {
    const instr = assemblePaths().ivrGatedInbound;
    // The transfer line itself names the fetch offer a gatekeeper.
    expect(instr).toContain("A live person who offers to fetch the seller is a gatekeeper");
    // And the gatekeeper rule ships, scoped to after the accept digit.
    expect(instr).toContain(gatekeeperLine("BA Fitness", true));
    // The old blanket referral sentence is gone everywhere on this path.
    expect(instr).not.toContain("A live person speaking on the seller's line is the referral");
  });

  it("TRANSFER_PARTNER_MENU_LINE no longer claims the referral or comes first", () => {
    expect(TRANSFER_PARTNER_MENU_LINE).not.toContain(
      "A live person speaking on the seller's line is the referral"
    );
    expect(TRANSFER_PARTNER_MENU_LINE).not.toContain("comes first");
    // The exception is scoped to the recording rule only.
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("One exception to the recording rule above");
    // Only the seller themself is the referral to greet.
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("Only the seller themself is the referral to greet");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("open the conversation as the lead");
    // The kept sentences survive.
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("never call `voicemail_reached`");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("never leave a voicemail");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain("do not hang up because they answered");
    expect(TRANSFER_PARTNER_MENU_LINE).toContain(
      "After the accept digit, hold music or a ringback while the service is connecting you is still the wait, not a mailbox"
    );
    expect(TRANSFER_PARTNER_MENU_LINE).toContain(
      "Only a real mailbox greeting on the seller's line is a mailbox"
    );
  });

  it("inboundUngated does not arm the voicemail tool", () => {
    const instr = assemblePaths().inboundUngated;
    expect(instr).not.toContain(OUTBOUND_VOICEMAIL_TOOL_LINE);
    // No test may require the outbound screening sentence here: the tool
    // rule that carries it never ships on this leg.
    expect(instr).not.toContain("say one short identifying sentence");
    // The ivr-gated path still ships the tool rule, with transfer on.
    expect(assemblePaths().ivrGatedInbound).toContain(OUTBOUND_VOICEMAIL_TOOL_LINE);
    expect(assemblePaths().ivrGatedInbound).toContain(TRANSFER_PARTNER_MENU_LINE);
  });
});

/**
 * Amy Laidlaw, 2026-08-25, about her own AI: "whose phone number is this? I
 * thought they usually put the AI phone number in there."
 *
 * Her coworker had told lead Tami Nelson to call back on 480-555-0111. That
 * is not her line (602-555-0122), not her AI line, not a teammate's, and
 * appears in no flow, config or contact row. Across the previous 45 days it
 * invented THIRTEEN distinct numbers, one per voicemail, all plausible live
 * Phoenix numbers, so strangers were fielding her leads' callbacks. On Tami's
 * call it then read the real script too, leaving a mailbox with the wrong
 * number first and the right one second; on Pat Example's (2026-08-23) the
 * ad-lib was the only message left.
 *
 * The scripts were never wrong. Two instruction defects combined: the model
 * speaks before calling `voicemail_reached`, and RECORDED_SYSTEM_LINE told it
 * the message should say "how to reach you" without handing it a number,
 * which made inventing one feel required.
 *
 * These assertions are on the DEPLOYED strings, which is the honest limit of
 * what a test can pin here: production voice runs
 * `gemini-3.1-flash-live-preview` over the realtime audio API, and the text
 * e2e tier drives a different model that already behaves correctly, so a
 * green text test would have proved nothing about the live one.
 */
describe("voice personas never invent a contact detail", () => {
  it("the rule states the mechanism and the consequence, not just a ban", () => {
    expect(NO_INVENTED_CONTACT_LINE).toContain("NEVER invent a contact detail");
    expect(NO_INVENTED_CONTACT_LINE).toContain("character for character");
    // The "why" is what makes it stick: a real person ACTS on the detail.
    expect(NO_INVENTED_CONTACT_LINE).toContain("reaches a stranger");
    expect(NO_INVENTED_CONTACT_LINE).toContain("will dial it or write to it");
    // And it must say what to do INSTEAD, or the model is left with a
    // forbidden action and no alternative.
    expect(NO_INVENTED_CONTACT_LINE).toContain("give none");
  });

  // Framed as SOURCE rather than silence. A first draft carved out only
  // "repeating digits back", which broke two jobs the personas are given
  // (Bugbot, PR #1612): intake confirms an ADDRESS and an EMAIL, neither of
  // which is digits.
  it("permits any detail the caller themselves just gave, not only digits", () => {
    expect(NO_INVENTED_CONTACT_LINE).toContain(
      "the person on this call just told it to you and you are repeating it back"
    );
    expect(NO_INVENTED_CONTACT_LINE).toContain("Those are the only two sources");
    // Named so the ban cannot be read as digits-only.
    for (const kind of ["email address", "website", "street address"]) {
      expect(NO_INVENTED_CONTACT_LINE).toContain(kind);
    }
  });

  // A persistent NEVER outranks a mid-call coordinator cue, so without this
  // the rule would silently gut translator calls, where relaying a real
  // person's address or number between two humans IS the job. ONE_VOICE_LINE
  // carries the same carve-out for the same reason.
  it("carves out interpreter mode, like ONE_VOICE_LINE does", () => {
    expect(NO_INVENTED_CONTACT_LINE).toContain("In interpreter mode");
    expect(NO_INVENTED_CONTACT_LINE).toContain("pass on exactly the details a real person actually said");
    // The carve-out must not swallow the rule it is carved out of.
    expect(NO_INVENTED_CONTACT_LINE).toContain("never fill in one they did not");
  });

  it("rides EVERY persona the bridge can build", () => {
    const variants = [
      intakeSystemInstruction("Acme", undefined, null, []),
      intakeSystemInstruction("Acme", undefined, null, [], true, undefined, true),
      intakeSystemInstruction("Acme", undefined, null, [], true, { agentName: "Dave" }),
      intakeSystemInstruction("Acme", undefined, null, [], true, undefined, true, "note"),
      intakeSystemInstruction("Acme", undefined, null, [], true, undefined, true, undefined, undefined, true)
    ];
    for (const instr of variants) {
      expect(instr).toContain(NO_INVENTED_CONTACT_LINE);
    }
  });

  // The clause that made fabrication feel mandatory: the model was told the
  // message should say "how to reach you", and was given no number to say.
  it("no longer asks for a callback number the script may not contain", () => {
    expect(RECORDED_SYSTEM_LINE).not.toContain("and how to reach you");
    expect(RECORDED_SYSTEM_LINE).toContain(
      "Give a callback number ONLY if one is written in the message you were given"
    );
    // The rest of the voicemail contract is unchanged.
    expect(RECORDED_SYSTEM_LINE).toContain("do not improvise one");
    expect(RECORDED_SYSTEM_LINE).toContain("Never read out lead details");
  });

  it("carries no em dash and never says receptionist", () => {
    expect(NO_INVENTED_CONTACT_LINE).not.toMatch(/—/);
    expect(NO_INVENTED_CONTACT_LINE.toLowerCase()).not.toContain("receptionist");
  });
});

/**
 * The money-figure rule (calls 60a64ddd 2026-08-20 and 5339954d 2026-09-06).
 *
 * The AI said "the offers on your file are 375k and 395k". Those figures
 * came from the pitch interpolating `{{vars.cash_offers}}`, which had
 * copied Clever's Example only module, not from the model inventing them.
 * The prompt line still ships because a true invention remains possible;
 * the detector in `_shared/call_integrity.ts` now splits `briefed_amount`
 * (check the flow) from `invented_amount` (the model guessed).
 */
describe("voice personas never invent a money figure", () => {
  it("bans the attributed figure and says what to do instead", () => {
    expect(NO_INVENTED_FIGURE_LINE).toContain("NEVER invent a money figure");
    // The incident's exact shape: an amount presented as coming from the
    // person's own file.
    expect(NO_INVENTED_FIGURE_LINE).toContain("the person's own file");
    // A forbidden action with no alternative is an instruction the model
    // cannot follow, so the replacement behaviour is spelled out.
    expect(NO_INVENTED_FIGURE_LINE).toContain("do not have the numbers in front of you");
    expect(NO_INVENTED_FIGURE_LINE).toContain("never a range you assembled yourself");
  });

  /**
   * NO_INVENTED_CONTACT_LINE deliberately left prices alone, reasoning that
   * they are "legitimate and frequent". That reasoning still holds for
   * unattributed price talk, and a rule broad enough to catch it would be one
   * the personas cannot follow: intake discusses what homes are going for,
   * and receptionists quote the rates they were given.
   */
  it("leaves ordinary priced conversation alone", () => {
    expect(NO_INVENTED_FIGURE_LINE).toContain("only amounts you attribute to a source");
    expect(NO_INVENTED_FIGURE_LINE).toContain("repeating back a number the person just said");
  });

  it("rides both prompt builders, not just the one that failed", () => {
    // The whole point of call-integrity-lines.ts: a rule added to one builder
    // silently does not exist on the other half of the fleet's calls. The
    // incident was an OUTBOUND intake call; the receptionist persona takes
    // price questions just as often.
    const intake = intakeSystemInstruction(
      "Amy Laidlaw Real Estate",
      "Hi, this is Amy Laidlaw's office.",
      "America/Phoenix",
      ["name", "phone"],
      false,
      undefined,
      true
    );
    expect(intake).toContain(NO_INVENTED_FIGURE_LINE);
    const receptionist = systemInstructionForBusiness("Amy Laidlaw Real Estate", false, false);
    expect(receptionist).toContain(NO_INVENTED_FIGURE_LINE);
  });
});

/**
 * Telnyx hard-rejects any SMS over 10 segments (error 40302). Pat Example's
 * and Sam Rivera's Nov 17 2026 owner summaries composed to ~1575 chars
 * (11 GSM segments) and never arrived: the bridge capped the text at 3000
 * chars and sent it raw, so Telnyx refused the whole message and the owner
 * got nothing. The composer must fit the Telnyx-sendable limit, trimming
 * the transcript tail while the header, outcome, lead, and briefing survive.
 */
describe("composeIntakeLeadSms: Telnyx 10-segment cap", () => {
  // Karen-shaped: a 3.5-minute call, voicemail left, long briefing and
  // transcript. Reconstructed from the Nov 17 run: ~1575 chars, 11 GSM
  // segments before this fix, which is exactly the shape Telnyx rejected.
  const karenLike = {
    businessName: "BA Fitness",
    lead: {} as Record<string, string>,
    transcript: [
      "AI: Hi Karen, this is Quinn calling on behalf of Brett Douglas with BA Fitness.",
      "Client: Hi, yes, this is Karen.",
      "AI: Great, thanks for picking up. Weight Loss Champion partnered with us to gift you a complimentary 10-day weight-loss coaching jumpstart.",
      "Client: That sounds interesting, I have been thinking about getting some help with my weight.",
      "AI: Wonderful. The jumpstart includes daily coaching check-ins and a plan built around your schedule.",
      "Client: I work weekdays, mornings are usually best for me.",
      "AI: Noted. I will have Brett reach out to book your intro call at a morning time that works.",
      "Client: I have tried a few diets before, but nothing really stuck for more than a couple of weeks.",
      "AI: That is very common, and it is exactly why the coaching focuses on small daily habits instead of a strict diet.",
      "Client: Do I need to buy any special food or supplements for the 10 days?",
      "AI: No, there is nothing to buy. The jumpstart works with the food you already eat, and Brett will walk you through it on the intro call.",
      "Client: Okay, that helps. Mornings before nine usually work best for me.",
      "Client: Sounds good, thank you.",
      "AI: You are welcome. I am leaving you our booking link by text as well, have a great day."
    ].join("\n"),
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550102",
    known: { name: "Pat Example" },
    flowContextNote:
      "Patient name: Pat Example. Clinic: Weight Loss Champion. Number dialed: +16025550102. Booking page: https://cal.com/coachbrett/intro-to-10-day-wellness-coaching",
    voicemail: { detected: true, messageLeft: true },
    noAnswerSummaryNote: "and sent text"
  };

  it("fits a Karen-shaped summary in 10 segments", () => {
    const text = composeIntakeLeadSms(karenLike);
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
  });

  it("keeps the header, outcome, lead, and briefing while trimming the transcript middle", () => {
    const text = composeIntakeLeadSms(karenLike);
    const lines = text.split("\n");
    expect(lines[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(lines[1]).toBe("Outcome: reached voicemail, left the scripted message, and sent text.");
    expect(lines).toContain("BA Fitness");
    expect(text).toContain("Lead: Pat Example (+16025550102)");
    expect(text).toContain("Call briefing: Patient name: Pat Example.");
    expect(text).toContain("Transcript:");
    expect(text).toContain("Hi Karen, this is Quinn");
    // The middle of the transcript is what gives way, not the briefing and
    // not the closing promise (Pat Example, Nov 24 2026: the tail trim cut
    // closing promises and addresses). Scoped to the transcript section so
    // the digest above it cannot stand in for the tail. A voicemail carries
    // no digest at all. Dec 3 2026: voicemail.detected relabels every
    // Client turn as "Voicemail greeting:", and the longer label makes the
    // body longer, so the trim now drops the diets turn too alongside the
    // booking turn; the head and the tail still survive.
    const transcript = text.slice(text.indexOf("Transcript:"));
    expect(transcript).toContain("have a great day.");
    expect(transcript).toContain("Voicemail greeting: Hi, yes, this is Karen.");
    expect(transcript).not.toContain("Client: Hi, yes, this is Karen.");
    expect(transcript).not.toContain("nothing really stuck for more than a couple of weeks");
    expect(transcript).not.toContain("Noted. I will have Brett reach out to book your intro call");
    expect(transcript.split("\n").some((line) => line === "...")).toBe(true);
  });

  it("fits a UCS-2 transcript in 10 segments too", () => {
    const text = composeIntakeLeadSms({
      ...karenLike,
      transcript: `AI: Hola Karen, ¿cómo estás? €50 de descuento — nos vemos mañana.\nClient: ¡Perfecto! Me encanta la idea, ¿a qué hora me llamas?\n${"AI: Seguimos con más detalles del plan de coaching y nutrición. ".repeat(12)}`
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    expect(text).toContain("Outcome: reached voicemail, left the scripted message, and sent text.");
    expect(text).toContain("Lead: Pat Example (+16025550102)");
  });

  it("leaves a short summary untouched", () => {
    const text = composeIntakeLeadSms({
      ...karenLike,
      transcript: "AI: Hi Karen, this is Quinn.",
      flowContextNote: "Patient name: Pat Example."
    });
    expect(text).toContain("AI: Hi Karen, this is Quinn.");
    expect(text).toContain("Call briefing: Patient name: Pat Example.");
  });
});

/**
 * "Being left" renders only when a platform speak is genuinely still
 * pending: the deterministic edge/sweep speak plays after the media stream
 * (and the alert) is torn down. On the model path the end_call verdict is
 * final by alert time, so a held claim without a delivered stamp is a cut
 * read, and the honest line is "no message left".
 */
/**
 * The tail slice in trimIntakeTranscriptMiddle used to cut the whole body
 * from the end whenever it was still over the cap after the middle-turn
 * drop and the longest-line elision, even when a transcript section was
 * present. A large digest plus call briefing kept the body over the cap
 * with only the anchor turns left, so the slice cut the closing promise
 * and the address, which is exactly what this PR exists to keep. The
 * shrink now comes from above the transcript instead: the briefing first,
 * then the digest lines, each clipped with a trailing ellipsis.
 */
describe("composeIntakeLeadSms: over-cap body with a transcript shrinks above the transcript", () => {
  const overCap = {
    businessName: "Acme",
    lead: { name: "Pat Example", phone: "+16025550100" },
    transcript: [
      "AI: Hi, this is Acme's office, thanks for calling about selling your home.",
      "Client: We have been thinking about selling for a while now, and the timing finally feels right for our family, and we would love to get the process started while the market is still strong for sellers in Mesa.",
      "AI: I will email you the comparables for 123 Example St, Mesa tonight and call you Monday morning to talk through them."
    ].join("\n"),
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550100",
    known: { name: "Pat Example" },
    flowContextNote: `Seller lead via RealEstateAgents.com. ${"Briefing detail about the seller and the listing. ".repeat(40)}`,
    callerTurns: 1,
    callDurationSec: 180
  };

  it("keeps the first AI turn, the address turn and the closing promise while the briefing gives way", () => {
    const text = composeIntakeLeadSms(overCap);
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    // The anchors survive verbatim, scoped to the transcript section so
    // the digest above it cannot stand in for the tail.
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain(
      "Hi, this is Acme's office, thanks for calling about selling your home."
    );
    expect(transcriptSection).toContain("123 Example St, Mesa");
    expect(transcriptSection).toContain(
      "I will email you the comparables for 123 Example St, Mesa tonight and call you Monday morning to talk through them."
    );
    // The briefing is what gave way, clipped with a trailing ellipsis.
    const briefingLine = text.split("\n").find((line) => line.startsWith("Call briefing: "));
    expect(briefingLine).toBeDefined();
    expect(briefingLine?.endsWith("...")).toBe(true);
    // The header, outcome and lead survive the trim intact.
    const lines = text.split("\n");
    expect(lines[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(lines[1]).toBe("Outcome: spoke with the lead.");
    expect(lines).toContain("Acme");
    expect(text).toContain("Lead: Pat Example (+16025550100)");
  });

  it("still tail-slices a body with no transcript, as before", () => {
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      flowContextNote: `Briefing: ${"word ".repeat(600)}ENDMARKER`
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const lines = text.split("\n");
    expect(lines[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(lines[1]).toBe("Acme");
    // The tail slice cut the end of the briefing, which is the last line.
    expect(text).not.toContain("ENDMARKER");
    expect(text).toContain("Call briefing: Briefing: word word");
  });
});

/**
 * The loops in trimIntakeTranscriptMiddle never touch captured-field lines
 * or the last turn, and captured values have no length cap, so a long
 * captured field or a long last turn can leave the body over 10 segments
 * and Telnyx rejects it outright. A final guard clips the longest
 * captured-field line first, then the last turn from its middle keeping
 * its final sentence, and only as a last resort tail-slices. A briefing
 * from a multi-line contextTemplate continues on unlabeled lines, so the
 * shrink now treats the briefing as a block instead of one line.
 */
describe("composeIntakeLeadSms: final guard always ends within 10 segments", () => {
  const closingPromise =
    "I will call you back tomorrow at 3 PM to confirm the showing at 123 Example St, Mesa, then meet you on Main St. to sign.";
  const threeTurnTranscript = [
    "AI: Hi, this is Acme's office, thanks for calling about selling your home.",
    "Client: We have been thinking about selling for a while now, and the timing finally feels right for our family, and we would love to get the process started while the market is still strong for sellers in Mesa.",
    `AI: I will email you the comparables for 123 Example St, Mesa tonight and call you Monday morning to talk through them.`
  ].join("\n");
  const guardBase = {
    businessName: "Acme",
    lead: { name: "Pat Example", phone: "+16025550100" },
    transcript: threeTurnTranscript,
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550100",
    known: { name: "Pat Example", email: "pat@example.com", leadSource: "RealEstateAgents.com" },
    callerTurns: 1,
    callDurationSec: 180
  };

  it("clips a 2,000-char captured field and keeps the closing promise", () => {
    const text = composeIntakeLeadSms({
      ...guardBase,
      lead: { name: "Pat Example", phone: "+16025550100", notes: "N".repeat(2000) }
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    // The closing promise survives verbatim, scoped to the transcript
    // section so the digest above it cannot stand in for the tail.
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain(
      "I will email you the comparables for 123 Example St, Mesa tonight and call you Monday morning to talk through them."
    );
    // The notes line is what gave way, clipped with a trailing ellipsis.
    const notesLine = text.split("\n").find((line) => line.startsWith("Notes: "));
    expect(notesLine).toBeDefined();
    expect(notesLine?.endsWith("...")).toBe(true);
    expect(notesLine!.length).toBeLessThan(2000);
  });

  it("clips a long last turn from its middle and keeps its final sentence", () => {
    // A long last turn, sized (about 1,350 chars) so the final guard must
    // clip it: the rest of the body at its floors is about 280 chars, so a
    // 1,200-char turn on its own would still fit once everything else is
    // clipped. Every line stays under the 160-char elision cap, so only
    // the final guard can shrink it. The final sentence holds the address,
    // written with "St." so the sentence split must not cut it short.
    const longLastTurn = [
      "AI: Thanks for sharing all of that, Pat, it really helps me understand what you need from the sale.",
      "I have noted the timeline and the price range, and I will pull the comparables for homes like yours in Mesa.",
      "The market here has been strong for sellers, and homes in your neighborhood have been moving quickly.",
      "I will also check the recent sales on your street so the pricing we discuss is grounded in real numbers.",
      "Once I have those, I will put together a short summary and send it over for you to review at home.",
      "There is no rush to decide anything today, and I am happy to answer any questions as they come up.",
      "The next step is a quick call to go over the numbers together and agree on a listing price that works.",
      "I will also bring the paperwork we need so we can move fast once you are ready to list the home.",
      "Please keep my number handy, and feel free to text me any time if something else comes to mind.",
      "We can also talk about the repairs you mentioned, and whether fixing them first is worth the cost.",
      "The inspection is the part most sellers worry about, so I will walk you through what to expect.",
      "Most of all, I want you to feel good about the process, so please tell me if anything feels off.",
      "I will call you back tomorrow at 3 PM to confirm the showing at 123 Example St, Mesa, then meet you on Main St. to sign."
    ].join("\n");
    const text = composeIntakeLeadSms({
      ...guardBase,
      transcript: [
        "AI: Hi, this is Acme's office, thanks for calling about selling your home.",
        "Client: We have been thinking about selling for a while now, and the timing finally feels right for our family.",
        longLastTurn
      ].join("\n")
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    // The final sentence survives verbatim, address and all, scoped to
    // the transcript section.
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain(closingPromise);
    // The middle of the last turn is what gave way, not the tail: a
    // middle sentence is gone, cut from the middle of the turn's prefix,
    // while its opening lines and the sentence just before the final
    // sentence survive (round 3: the cut comes from the middle of the
    // prefix, never from the end right next to the kept span).
    expect(transcriptSection).not.toContain(
      "There is no rush to decide anything today, and I am happy to answer any questions as they come up."
    );
    expect(transcriptSection).toContain("Most of all, I want you to feel good about the process");
    expect(transcriptSection).toContain("The inspection is the part most sellers worry about");
  });

  it("ends a UCS-2 body within 10 segments", () => {
    // The emoji rides the final sentence, the one part no loop ever
    // clips, so the body stays UCS-2 (67 chars per segment) throughout.
    const ucs2LastTurn = [
      "AI: Thanks for sharing all of that, Pat, it really helps me understand what you need from the sale.",
      "I have noted the timeline and the price range, and I will pull the comparables for homes like yours in Mesa.",
      "The market here has been strong for sellers, and homes in your neighborhood have been moving quickly.",
      "I will also check the recent sales on your street so the pricing we discuss is grounded in real numbers.",
      "Once I have those, I will put together a short summary and send it over for you to review at home.",
      "There is no rush to decide anything today, and I am happy to answer any questions as they come up.",
      `I will call you back tomorrow at 3 PM to confirm the showing at 123 Example St, Mesa \u{1F389}`
    ].join("\n");
    const text = composeIntakeLeadSms({
      ...guardBase,
      transcript: [
        "AI: Hi, this is Acme's office, thanks for calling about selling your home.",
        "Client: We have been thinking about selling for a while now, and the timing finally feels right for our family.",
        ucs2LastTurn
      ].join("\n")
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    expect(text).toContain("\u{1F389}");
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain(
      "I will call you back tomorrow at 3 PM to confirm the showing at 123 Example St, Mesa"
    );
  });

  it("clips a 3-line briefing as a block before any transcript turn is cut", () => {
    // A 3-line briefing of about 600 chars: the first line is short, so
    // the bulk rides on unlabeled continuation lines that the old
    // single-line clip never matched. The transcript has only the two
    // anchor turns, so no middle turn can drop first.
    const briefing =
      "Seller lead from the website.\n" +
      "The seller wants to list within two weeks and has already spoken with another agent about pricing, the repairs, and the timing. ".repeat(
        3
      ) +
      "\n" +
      "They asked for the comparables before the weekend and want to know what the home could sell for in this market. ".repeat(
        3
      ) +
      "ENDOFBRIEFING";
    const longFirstTurn = [
      "AI: Hi, this is Acme's office, thanks for calling about selling your home.",
      "I have your file open here, and I can see the notes from the last time we spoke about the listing.",
      "The market in Mesa has been moving quickly, and homes like yours have been selling within weeks.",
      "I want to make sure we price it right, so I will pull the recent sales on your street today.",
      "Once I have those numbers, I will send you a short summary so you can review it at home tonight.",
      "I will also bring the listing paperwork, so we are ready to move the moment you say the word."
    ].join("\n");
    const text = composeIntakeLeadSms({
      ...guardBase,
      transcript: [
        longFirstTurn,
        "Client: We want to sell our home at 123 Example St, Mesa, and we would like to list it within the next two weeks if the price is right."
      ].join("\n"),
      flowContextNote: briefing
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    // Both anchor turns survive verbatim: the briefing gave way instead.
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain(
      "Hi, this is Acme's office, thanks for calling about selling your home."
    );
    expect(transcriptSection).toContain(
      "I want to make sure we price it right, so I will pull the recent sales on your street today."
    );
    expect(transcriptSection).toContain("123 Example St, Mesa");
    // The briefing is what gave way: its tail marker is gone.
    expect(text).not.toContain("ENDOFBRIEFING");
  });
});

/**
 * The final guard used to treat the last [.!?] chunk of the last turn as
 * the closing promise, so a last turn ending with a short sign-off after
 * the promise kept the sign-off and clipped the promise and address out
 * of the prefix. The kept span now starts at the last substantive
 * sentence, so the promise plus its sign-off survive together, and the
 * same kept-span rule applies where the last turn is elided.
 */
describe("composeIntakeLeadSms: last-turn clip keeps the promise plus its sign-off", () => {
  const promiseSentence = "Amy will call you tomorrow at 9 AM about 123 Example St, Mesa.";
  const fillerLines = [
    "Thanks for sharing all of that, Pat, it really helps me understand what you need from the sale.",
    "I have noted the timeline and the price range, and I will pull the comparables for homes like yours in Mesa.",
    "The market here has been strong for sellers, and homes in your neighborhood have been moving quickly.",
    "I will also check the recent sales on your street so the pricing we discuss is grounded in real numbers.",
    "Once I have those, I will put together a short summary and send it over for you to review at home.",
    "There is no rush to decide anything today, and I am happy to answer any questions as they come up.",
    "The next step is a quick call to go over the numbers together and agree on a listing price that works.",
    "I will also bring the paperwork we need so we can move fast once you are ready to list the home.",
    "Please keep my number handy, and feel free to text me any time if something else comes to mind.",
    "We can also talk about the repairs you mentioned, and whether fixing them first is worth the cost.",
    "The inspection is the part most sellers worry about, so I will walk you through what to expect.",
    "Most of all, I want you to feel good about the process, so please tell me if anything feels off."
  ];
  const signOffBase = {
    businessName: "Acme",
    lead: { name: "Pat Example", phone: "+16025550100" },
    transcript: "",
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550100",
    known: { name: "Pat Example", email: "pat@example.com", leadSource: "RealEstateAgents.com" },
    callerTurns: 1,
    callDurationSec: 180
  };
  const firstTurn = "AI: Hi, this is Acme's office, thanks for calling about selling your home.";
  const clientTurn =
    "Client: We have been thinking about selling for a while now, and the timing finally feels right for our family, and we would love to get the process started while the market is still strong for sellers in Mesa.";

  it("keeps the promise plus a 'Thanks so much, goodbye.' sign-off", () => {
    const lastTurn = [
      "AI: " + fillerLines[0],
      ...fillerLines.slice(1),
      `${promiseSentence} Thanks so much, goodbye.`
    ].join("\n");
    const text = composeIntakeLeadSms({
      ...signOffBase,
      transcript: [firstTurn, clientTurn, lastTurn].join("\n")
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    // The full two-sentence span survives verbatim, scoped to the
    // transcript section so the digest above it cannot stand in for it.
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain(`${promiseSentence} Thanks so much, goodbye.`);
  });

  it("keeps the promise plus a 'Have a great day!' sign-off", () => {
    const lastTurn = [
      "AI: " + fillerLines[0],
      ...fillerLines.slice(1),
      `${promiseSentence} Have a great day!`
    ].join("\n");
    const text = composeIntakeLeadSms({
      ...signOffBase,
      transcript: [firstTurn, clientTurn, lastTurn].join("\n")
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain(`${promiseSentence} Have a great day!`);
  });

  it("keeps a promise with no sign-off", () => {
    const lastTurn = ["AI: " + fillerLines[0], ...fillerLines.slice(1), promiseSentence].join("\n");
    const text = composeIntakeLeadSms({
      ...signOffBase,
      transcript: [firstTurn, clientTurn, lastTurn].join("\n")
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain(promiseSentence);
  });

  it("keeps a last turn that is only 'Thanks, bye.'", () => {
    const text = composeIntakeLeadSms({
      ...signOffBase,
      transcript: [firstTurn, clientTurn, "AI: Thanks, bye."].join("\n"),
      flowContextNote: `Seller lead via RealEstateAgents.com. ${"Briefing detail about the seller and the listing. ".repeat(40)}`
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain("Thanks, bye.");
  });

  it("keeps the promise when a long single-line last turn is elided", () => {
    // A long single-line last turn: the elision used to keep the head and
    // the tail of the line, cutting the promise mid-sentence ("Amy will"
    // went with the elided middle). The kept span now survives verbatim.
    const singleLine = `AI: ${fillerLines.join(" ")} ${promiseSentence} Thanks so much, goodbye.`;
    const text = composeIntakeLeadSms({
      ...signOffBase,
      transcript: [firstTurn, clientTurn, singleLine].join("\n")
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain(`${promiseSentence} Thanks so much, goodbye.`);
  });
});

/**
 * When the last turn's kept span starts at the beginning of the turn (a
 * single-sentence last turn), the line elision used to skip every line of
 * that turn and the final guard's last-turn clip returned null, so the
 * body only shrank through the whole-body tail slice, which cut the
 * address and the sign-off. The kept span itself is now clipped from its
 * middle, keeping its opening words and its ending, so the address and
 * sign-off survive in both the elision and the final guard.
 */
describe("composeIntakeLeadSms: last turn cannot shrink when kept", () => {
  const reproLastTurn =
    "AI: Amy will call you tomorrow at 9 AM to go over " +
    "the pricing, the upgrades, the timing, ".repeat(45) +
    "and everything about 123 Example St, Mesa. Goodbye.";
  const keptBase = {
    businessName: "Acme",
    lead: { name: "Pat Example", phone: "+16025550100" },
    transcript: "",
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550100",
    known: { name: "Pat Example", email: "pat@example.com", leadSource: "RealEstateAgents.com" },
    callerTurns: 1,
    callDurationSec: 180
  };
  const firstTurn = "AI: Hi, this is Acme's office, thanks for calling about selling your home.";
  const clientTurn =
    "Client: We have been thinking about selling for a while now, and the timing finally feels right for our family, and we would love to get the process started while the market is still strong for sellers in Mesa.";

  it("clips a single-sentence last turn from its middle and keeps its ending", () => {
    const text = composeIntakeLeadSms({
      ...keptBase,
      transcript: [firstTurn, clientTurn, reproLastTurn].join("\n")
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain("AI: Amy will call you tomorrow at 9 AM to go over");
    expect(text.endsWith("and everything about 123 Example St, Mesa. Goodbye.")).toBe(true);
  });

  it("does the same in UCS-2", () => {
    // The emoji rides the last turn's opening, the part no loop ever
    // clips, so the body stays UCS-2 (67 chars per segment) throughout.
    const ucs2LastTurn =
      "AI: Amy will call you tomorrow at 9 AM to go over \u{1F44B} " +
      "the pricing, the upgrades, the timing, ".repeat(45) +
      "and everything about 123 Example St, Mesa. Goodbye.";
    const text = composeIntakeLeadSms({
      ...keptBase,
      transcript: [firstTurn, clientTurn, ucs2LastTurn].join("\n")
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    expect(text).toContain("\u{1F44B}");
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain("AI: Amy will call you tomorrow at 9 AM to go over");
    expect(text.endsWith("and everything about 123 Example St, Mesa. Goodbye.")).toBe(true);
  });

  it("clips a multi-line single-sentence last turn in the final guard", () => {
    // Every line stays under the 160-char elision cap, so only the final
    // guard can shrink it: the kept span is the whole turn, and the
    // guard used to return null for it and tail-slice the body instead.
    const multiLineLastTurn =
      "AI: Amy will call you tomorrow at 9 AM to go over " +
      "the pricing, the upgrades, the timing,\n".repeat(40) +
      "and everything about 123 Example St, Mesa. Goodbye.";
    const text = composeIntakeLeadSms({
      ...keptBase,
      transcript: [firstTurn, clientTurn, multiLineLastTurn].join("\n")
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain("AI: Amy will call you tomorrow at 9 AM to go over");
    expect(text.endsWith("and everything about 123 Example St, Mesa. Goodbye.")).toBe(true);
  });
});

/**
 * Round 5: the kept-span floor passed to clipIntakeKeptSpanMiddle is
 * minHead + marker + 60, but the function split the budget half head /
 * half tail, so at the floor only about 30 chars of tail survived, then
 * the word-boundary snap dropped more. The constant says 60 chars of
 * tail; it must mean that. A second gap in the same fixture: with 9
 * captured fields of 131 chars (each under the 160 line cap), the final
 * guard fell through to the whole-body slice and the whole Transcript
 * section was lost, because captured-field lines of 160 or less were
 * never clipped.
 */
describe("composeIntakeLeadSms: kept-span tail is really 60 chars at its floor", () => {
  const firstTurn = "AI: Hi, this is Acme's office, thanks for calling about selling your home.";
  const reproLastTurn =
    "AI: Amy will call you tomorrow at 9 AM to go over " +
    "the pricing, the upgrades, the timing, ".repeat(8) +
    "and everything about 4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.";
  const nineLongFields = {
    field1: "v".repeat(130) + "1",
    field2: "v".repeat(130) + "2",
    field3: "v".repeat(130) + "3",
    field4: "v".repeat(130) + "4",
    field5: "v".repeat(130) + "5",
    field6: "v".repeat(130) + "6",
    field7: "v".repeat(130) + "7",
    field8: "v".repeat(130) + "8",
    field9: "v".repeat(130) + "9"
  };
  const floorBase = {
    businessName: "Acme",
    lead: { name: "Pat Example", phone: "+16025550100", ...nineLongFields },
    transcript: [firstTurn, reproLastTurn].join("\n"),
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550100",
    known: { name: "Pat Example" }
  };

  it("keeps the address and the opening with 9 long captured fields", () => {
    const text = composeIntakeLeadSms(floorBase);
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    expect(text).toContain("Transcript:");
    const lastLine = text.split("\n").at(-1) ?? "";
    expect(lastLine.startsWith("AI: Amy will call you")).toBe(true);
    expect(text.endsWith("and everything about 4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.")).toBe(true);
  });

  it("does the same in UCS-2", () => {
    // The emoji rides the last turn's opening, right after the promise
    // verb, so it survives even the guard's second clip and the body
    // stays UCS-2 (67 chars per segment) throughout. The tighter UCS-2
    // budget clips the turn twice, and the second clip takes the "and"
    // with the middle, so this variant pins the "at least" ending: the
    // street itself survives, which is the point. The field keys are
    // short ("f1", not "field1") and the lead carries no separate phone
    // capture (the number is still in the Lead line via leadE164):
    // the UCS-2 budget is 670 chars, and the full "field1" fixture
    // cannot fit in it with the opening and the emoji intact. The
    // field values and the last turn are identical to the GSM test.
    const ucs2LastTurn =
      "AI: Amy will call you \u{1F44B} tomorrow at 9 AM to go over " +
      "the pricing, the upgrades, the timing, ".repeat(8) +
      "and everything about 4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.";
    const text = composeIntakeLeadSms({
      businessName: "Acme",
      lead: {
        name: "Pat Example",
        f1: "v".repeat(130) + "1",
        f2: "v".repeat(130) + "2",
        f3: "v".repeat(130) + "3",
        f4: "v".repeat(130) + "4",
        f5: "v".repeat(130) + "5",
        f6: "v".repeat(130) + "6",
        f7: "v".repeat(130) + "7",
        f8: "v".repeat(130) + "8",
        f9: "v".repeat(130) + "9"
      },
      transcript: [firstTurn, ucs2LastTurn].join("\n"),
      maxChars: 3000,
      callDirection: "outbound" as const,
      leadE164: "+16025550100",
      known: { name: "Pat Example" }
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    expect(text).toContain("\u{1F44B}");
    const lastLine = text.split("\n").at(-1) ?? "";
    expect(lastLine.startsWith("AI: Amy will call you")).toBe(true);
    expect(text.endsWith("4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.")).toBe(true);
  });

  it("keeps the Transcript section when the fields are under the 160 line cap", () => {
    // Every field is under the 160 line cap, so the old guard never
    // clipped one and fell through to the whole-body slice, which ate
    // the whole Transcript section.
    const text = composeIntakeLeadSms(floorBase);
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    expect(text).toContain("Transcript:");
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain("4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.");
    expect(text.endsWith("and everything about 4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.")).toBe(true);
    // The fields gave way instead, but never below their deep floor
    // (label + 40 chars + marker).
    for (let i = 1; i <= 9; i++) {
      const line = text.split("\n").find((l) => l.startsWith(`Field${i}: `));
      expect(line).toBeDefined();
      expect(line!.length).toBeGreaterThanOrEqual("Field1: ".length + 40 + "...".length);
    }
  });

  it("keeps a 60-char tail when a kept span is clipped at its floor", () => {
    const floor = "AI: ".length + "...".length + 60;
    const clipped = clipIntakeKeptSpanMiddle(reproLastTurn, 10, floor, "AI: ".length);
    expect(clipped).not.toBeNull();
    expect(clipped!.length).toBeGreaterThanOrEqual(floor);
    expect(clipped!.startsWith("AI: ")).toBe(true);
    const markerAt = clipped!.indexOf("...");
    expect(markerAt).toBeGreaterThan(0);
    const tail = clipped!.slice(markerAt + "...".length);
    expect(tail.length).toBeGreaterThanOrEqual(60);
    expect(clipped!.endsWith("4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.")).toBe(true);
  });
});

/**
 * Round 5 self-check: every documented minimum, floor or "always
 * survives" promise in intake.ts trimming, proven at its floor, not
 * just in the normal case. The list is in the PR reply.
 */
describe("composeIntakeLeadSms: trimming floors hold at their floors", () => {
  const firstTurn = "AI: Hi, this is Acme's office, thanks for calling about selling your home.";
  const clientTurn =
    "Client: We have been thinking about selling for a while now, and the timing finally feels right for our family, and we would love to get the process started while the market is still strong for sellers in Mesa.";
  const reproLastTurn =
    "AI: Amy will call you tomorrow at 9 AM to go over " +
    "the pricing, the upgrades, the timing, ".repeat(8) +
    "and everything about 4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.";
  // Nine long fields keep the body over the cap while a briefing or a
  // digest grinds to its floor, so the floor is what the test reaches.
  const nineLongFields = {
    field1: "v".repeat(130) + "1",
    field2: "v".repeat(130) + "2",
    field3: "v".repeat(130) + "3",
    field4: "v".repeat(130) + "4",
    field5: "v".repeat(130) + "5",
    field6: "v".repeat(130) + "6",
    field7: "v".repeat(130) + "7",
    field8: "v".repeat(130) + "8",
    field9: "v".repeat(130) + "9"
  };
  const checkBase = {
    businessName: "Acme",
    lead: { name: "Pat Example", phone: "+16025550100" },
    transcript: "",
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550100",
    known: { name: "Pat Example" },
    callerTurns: 1,
    callDurationSec: 180
  };

  it("ends a kitchen-sink body within 10 segments", () => {
    const text = composeIntakeLeadSms({
      ...checkBase,
      lead: {
        name: "Pat Example",
        phone: "+16025550100",
        field1: "v".repeat(130) + "1",
        field2: "v".repeat(130) + "2",
        field3: "v".repeat(130) + "3",
        field4: "v".repeat(130) + "4",
        field5: "v".repeat(130) + "5",
        field6: "v".repeat(130) + "6",
        field7: "v".repeat(130) + "7",
        field8: "v".repeat(130) + "8",
        field9: "v".repeat(130) + "9"
      },
      transcript: [firstTurn, clientTurn, reproLastTurn].join("\n"),
      flowContextNote: "Seller lead. " + "Briefing detail about the seller and the listing. ".repeat(40)
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain("4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.");
  });

  it("never grinds a body with no transcript below 160 chars", () => {
    const noTranscriptBase = {
      ...checkBase,
      lead: { name: "Pat Example", phone: "+16025550100", notes: "N".repeat(2000) }
    };
    const gsm = composeIntakeLeadSms({
      ...noTranscriptBase,
      flowContextNote: `Briefing: ${"word ".repeat(600)}ENDMARKER`
    });
    expect(smsSegmentCount(gsm)).toBeLessThanOrEqual(10);
    expect(gsm.length).toBeGreaterThanOrEqual(160);
    const lines = gsm.split("\n");
    expect(lines[0]).toBe("AI FOLLOW-UP CALL SUMMARY");
    expect(lines[1]).toBe("Outcome: spoke with the lead.");
    expect(lines).toContain("Acme");
    expect(gsm).not.toContain("ENDMARKER");
    const ucs2 = composeIntakeLeadSms({
      ...noTranscriptBase,
      flowContextNote: `Briefing: \u{1F44B} ${"word ".repeat(600)}ENDMARKER`
    });
    expect(smsSegmentCount(ucs2)).toBeLessThanOrEqual(10);
    expect(ucs2.length).toBeGreaterThanOrEqual(160);
  });

  it("elides a transcript line over 160 chars down to 160", () => {
    const longFirstLine =
      "AI: The seller wants to list within two weeks and has already spoken with another agent about pricing, the repairs, and the timing. " +
      "The seller also asked for the comparables before the weekend and wants to know what the home could sell for. ";
    const text = composeIntakeLeadSms({
      ...checkBase,
      transcript: [
        longFirstLine,
        "Client: We want to sell.",
        "AI: I will call you tomorrow at 9 AM about 123 Example St, Mesa. Goodbye."
      ].join("\n"),
      flowContextNote: "Seller lead. " + "Briefing detail about the seller and the listing. ".repeat(40)
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    const firstLine = transcriptSection.split("\n")[1];
    expect(firstLine.length).toBe(160);
    expect(firstLine).toContain("...");
  });

  it("drops a briefing once it is label-only, instead of keeping its floor", () => {
    // Round 7 supersedes the round-5 briefing floor: a briefing clipped
    // to label plus marker carries no information, so the value order
    // drops it before any line that still carries content is clipped.
    // The briefing floor still exists as a pre-guard state (the shrink
    // loop clips the 3,000-char briefing down to it), but it no longer
    // survives a guard run.
    const text = composeIntakeLeadSms({
      ...checkBase,
      lead: { name: "Pat Example", phone: "+16025550100", ...nineLongFields },
      transcript: [firstTurn, clientTurn, reproLastTurn].join("\n"),
      flowContextNote: "B".repeat(3000)
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const briefingLine = text.split("\n").find((line) => line.startsWith("Call briefing:"));
    expect(briefingLine).toBeUndefined();
    const lastLine = text.split("\n").at(-1) ?? "";
    expect(lastLine.startsWith("AI: ")).toBe(true);
    const transcriptSection = text.slice(text.indexOf("Transcript:"));
    expect(transcriptSection).toContain("4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.");
  });

  it("clips digest lines to their floors without losing their labels", () => {
    const longClientTurn =
      "Client: " +
      "We have been thinking about selling for a while now, and the timing finally feels right for our family. ".repeat(6);
    const longNextStepTurn =
      "AI: " +
      "I will pull the comparables, check the recent sales on your street, and send you a short summary to review at home tonight. ".repeat(4);
    const text = composeIntakeLeadSms({
      ...checkBase,
      lead: { name: "Pat Example", phone: "+16025550100", ...nineLongFields },
      transcript: [firstTurn, longClientTurn, longNextStepTurn, "Client: Sounds good, thanks."].join("\n"),
      flowContextNote: "B".repeat(3000)
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const theySaid = text.split("\n").find((line) => line.startsWith("They said:"));
    const nextStep = text.split("\n").find((line) => line.startsWith("Next step:"));
    expect(theySaid).toBe("They said:...");
    expect(nextStep).toBe("Next step:...");
  });
});

/**
 * Round 6: in UCS-2, the Transcript section and the last turn's address
 * and sign-off must never disappear while anything above them can still
 * give. On 86dd22c6a the whole-body slice cut the emoji (dropping the
 * body to GSM and throwing away half the budget) and ate the whole
 * Transcript section, while deep-clipped field lines, the empty briefing
 * line and the digest all survived. The fix is a priority rule: before
 * any whole-body slice, deep-clipped field values go down to label plus
 * marker, then the empty briefing line and the digest section are
 * dropped, then earlier transcript turns are dropped entirely; only then
 * does the whole-body cut take from the middle of the header block,
 * never from the end, so "Transcript:" plus the last turn's opening and
 * 60-char tail survive.
 */
describe("composeIntakeLeadSms: Transcript section survives in UCS-2", () => {
  const ucs2LastTurn =
    "AI: Amy will call you tomorrow at 9 AM to go over " +
    "the pricing, the upgrades, the timing, ".repeat(8) +
    "and everything about 4567 West Example Boulevard, Mesa, AZ 85201. Goodbye \u{1F44B}";
  const gsmLastTurn =
    "AI: Amy will call you tomorrow at 9 AM to go over " +
    "the pricing, the upgrades, the timing, ".repeat(8) +
    "and everything about 4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.";
  const fields = (n: number, L: number): Record<string, string> =>
    Object.fromEntries(
      Array.from({ length: n }, (_, i) => [`field_${i + 1}`, "v".repeat(L) + String(i + 1)])
    );
  const ucs2Base = (n: number, L: number) => ({
    businessName: "Amy Laidlaw Real Estate",
    lead: fields(n, L),
    transcript: ["AI: Hi Pat.", "Client: ok", ucs2LastTurn].join("\n"),
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550100",
    known: { name: "Pat Example" },
    flowContextNote: "Short."
  });
  const gsmBase = (n: number, L: number) => ({
    ...ucs2Base(n, L),
    transcript: ["AI: Hi Pat.", "Client: ok", gsmLastTurn].join("\n")
  });
  const assertSurvives = (text: string, ending: string) => {
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    expect(text).toContain("Transcript:");
    expect(text.endsWith(ending)).toBe(true);
    const lastLine = text.split("\n").at(-1) ?? "";
    expect(lastLine.startsWith("AI: Amy will call you")).toBe(true);
  };
  const ucs2Ending = "4567 West Example Boulevard, Mesa, AZ 85201. Goodbye \u{1F44B}";
  const gsmEnding = "4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.";

  it("keeps the Transcript section with 8 long fields in UCS-2", () => {
    assertSurvives(composeIntakeLeadSms(ucs2Base(8, 130)), ucs2Ending);
  });

  it("keeps the Transcript section with 9 long fields in UCS-2", () => {
    assertSurvives(composeIntakeLeadSms(ucs2Base(9, 130)), ucs2Ending);
  });

  it("keeps the label on every surviving field line with 9 long fields", () => {
    // Round 7 value order: Field 1, the longest line, is clipped to
    // label-only first and dropped on the next pass; Field 2 reaches
    // label-only and survives because the body fits right after, and
    // Fields 3 to 9 stay at the deep floor. Eight of the nine lines
    // survive, and every surviving line keeps its label.
    const text = composeIntakeLeadSms(ucs2Base(9, 130));
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const above = text.slice(0, text.indexOf("Transcript:"));
    const fieldLines = above.split("\n").filter((line) => line.startsWith("Field"));
    expect(fieldLines).toHaveLength(8);
    for (const line of fieldLines) {
      expect(line.startsWith("Field ")).toBe(true);
      expect(line).toContain(": ");
    }
  });

  it("keeps the Transcript section with 20 long fields in UCS-2", () => {
    assertSurvives(composeIntakeLeadSms(ucs2Base(20, 130)), ucs2Ending);
  });

  it("keeps the Transcript section with 8, 9 and 20 long fields in GSM", () => {
    assertSurvives(composeIntakeLeadSms(gsmBase(8, 130)), gsmEnding);
    assertSurvives(composeIntakeLeadSms(gsmBase(9, 130)), gsmEnding);
    assertSurvives(composeIntakeLeadSms(gsmBase(20, 130)), gsmEnding);
  });

  it("drops the briefing, digest and earlier turns before the last turn with 40 long fields in UCS-2", () => {
    // Extreme case: the field values, briefing, digest and earlier turns
    // all give way, and the header-block cut drops whole field lines
    // (never the end of the body) if more is still needed. The last turn
    // is clipped to its floor, which keeps a 30-char opening as well as
    // its 60-char tail with the address and sign-off, while the
    // Transcript section and the field labels survive.
    const text = composeIntakeLeadSms(ucs2Base(40, 130));
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    expect(text).toContain("Transcript:");
    expect(text.endsWith(ucs2Ending)).toBe(true);
    const lastLine = text.split("\n").at(-1) ?? "";
    expect(lastLine.startsWith("AI: Amy will call you")).toBe(true);
    expect(text).not.toContain("Call briefing:");
    expect(text).not.toContain("What was said:");
    const above = text.slice(0, text.indexOf("Transcript:"));
    const fieldLines = above.split("\n").filter((line) => line.startsWith("Field"));
    expect(fieldLines.length).toBeGreaterThan(0);
    for (const line of fieldLines) {
      expect(line.startsWith("Field ")).toBe(true);
      expect(line).toContain(": ");
    }
  });
});

/**
 * Round 7: header lines are protected by identity, not position, and the
 * final guard follows one order from least to most valuable. On c97433b46
 * an inbound alert lost its business header and its runVars Address line
 * (both wiped to label plus marker, because the field clips assumed the
 * header sits at index 0 and started scanning at index 1), and
 * zero-information lines outlived real content (a 40-field UCS-2 body
 * ground its last turn to "AI: ...bout ..." while label-only field lines
 * survived). The fix protects the business header, Outcome, Lead, Lead
 * type and Address lines by what they are, drops zero-information lines
 * first, then the digest section and earlier turns, then clips field
 * values in stages (dropping a field line once it is label-only), and
 * only then clips the last turn to a floor that keeps a 30-char head
 * plus the 60-char tail.
 */
describe("composeIntakeLeadSms: header lines protected by identity and the value order", () => {
  const ucs2LastTurn =
    "AI: Amy will call you tomorrow at 9 AM to go over " +
    "the pricing, the upgrades, the timing, ".repeat(8) +
    "and everything about 4567 West Example Boulevard, Mesa, AZ 85201. Goodbye \u{1F44B}";
  const gsmLastTurn =
    "AI: Amy will call you tomorrow at 9 AM to go over " +
    "the pricing, the upgrades, the timing, ".repeat(8) +
    "and everything about 4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.";
  const fields = (n: number, L: number): Record<string, string> =>
    Object.fromEntries(
      Array.from({ length: n }, (_, i) => [`field_${i + 1}`, "v".repeat(L) + String(i + 1)])
    );
  const ucs2Base = (n: number, L: number) => ({
    businessName: "Amy Laidlaw Real Estate",
    lead: fields(n, L),
    transcript: ["AI: Hi Pat.", "Client: ok", ucs2LastTurn].join("\n"),
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550100",
    known: { name: "Pat Example" },
    flowContextNote: "Short."
  });
  const gsmBase = (n: number, L: number) => ({
    ...ucs2Base(n, L),
    transcript: ["AI: Hi Pat.", "Client: ok", gsmLastTurn].join("\n")
  });
  const inboundBase = {
    businessName: "Amy Laidlaw Real Estate",
    lead: fields(9, 130),
    transcript: ["AI: Hi Pat.", "Client: ok", ucs2LastTurn].join("\n"),
    maxChars: 3000,
    leadE164: "+16025550100",
    known: { name: "Pat Example" },
    runVars: { lead_type: "seller", address: "4567 West Example Boulevard, Mesa, AZ 85201" }
  };
  const ucs2Ending = "4567 West Example Boulevard, Mesa, AZ 85201. Goodbye \u{1F44B}";
  const gsmEnding = "4567 West Example Boulevard, Mesa, AZ 85201. Goodbye.";

  it("keeps the inbound business header, Lead type and Address lines", () => {
    const text = composeIntakeLeadSms(inboundBase);
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    expect(text).toContain(
      "Amy Laidlaw Real Estate: New live-transfer lead (AI intake), the team missed the warm handoff, so I captured this on the call."
    );
    expect(text).toContain("Lead type: Seller");
    expect(text).toContain("Address: 4567 West Example Boulevard, Mesa, AZ 85201");
    expect(text).toContain("Transcript:");
    expect(text.endsWith(ucs2Ending)).toBe(true);
  });

  it("keeps the last turn opening with 40 long fields in UCS-2", () => {
    const text = composeIntakeLeadSms(ucs2Base(40, 60));
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const lastLine = text.split("\n").at(-1) ?? "";
    expect(lastLine.startsWith("AI: Amy will call you")).toBe(true);
    expect(lastLine.endsWith(ucs2Ending)).toBe(true);
    const lines = text.split("\n");
    expect(lines.some((line) => line === "A...")).toBe(false);
    expect(lines.some((line) => line === "Call briefing:...")).toBe(false);
    expect(text).not.toContain("\n\n\n");
  });

  it("drops zero-information lines before any field line goes label-only", () => {
    const text = composeIntakeLeadSms(ucs2Base(9, 130));
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const lines = text.split("\n");
    // The fixture must actually push a field line to label-only, or the
    // ordering claim is vacuous.
    expect(lines.some((line) => /^Field \d+: \.\.\.$/.test(line))).toBe(true);
    expect(lines.some((line) => line === "Call briefing:...")).toBe(false);
    expect(lines.some((line) => line === "A...")).toBe(false);
  });

  it("keeps the last turn opening with 40 and 9 long fields in GSM", () => {
    for (const text of [composeIntakeLeadSms(gsmBase(40, 60)), composeIntakeLeadSms(gsmBase(9, 130))]) {
      expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
      const lastLine = text.split("\n").at(-1) ?? "";
      expect(lastLine.startsWith("AI: Amy will call you")).toBe(true);
      expect(lastLine.endsWith(gsmEnding)).toBe(true);
      const lines = text.split("\n");
      expect(lines.some((line) => line === "A...")).toBe(false);
      expect(lines.some((line) => line === "Call briefing:...")).toBe(false);
      expect(text).not.toContain("\n\n\n");
    }
  });
});

/**
 * Round 8: after any trimming, one final cleanup runs that is not gated
 * on the cap. On 432a57d5a each guard pass takes one step and the loop
 * stops as soon as the cap is met, so whatever a step leaves behind is
 * never cleaned: with 8 long fields the owner SMS keeps "What was said:"
 * with nothing under it and the earlier turn survives as "A...". A grid
 * sweep (0 to 12 fields, lengths 20 to 158, client turn 40/200/600
 * chars, GSM and emoji) hits the orphan heading in 63 of 3666 cases.
 * The cleanup drops orphan headings and speaker-initial remnants and
 * collapses blank runs; it only removes text, so the cap still holds.
 * It does not re-drop label-only lines: the guard already drops the
 * zero-information lines whenever it runs, and the round-5 digest floors
 * ("They said:...", "Next step:...") and the round-7 label-only field
 * line are pinned to survive in fixtures where the guard exits early,
 * so re-dropping them here would break those tests.
 */
describe("composeIntakeLeadSms: final cleanup after trimming", () => {
  const fields = (n: number, L: number): Record<string, string> =>
    Object.fromEntries(
      Array.from({ length: n }, (_, i) => [`field_${i + 1}`, "v".repeat(L) + String(i + 1)])
    );
  const gsmLastTurn = "AI: Amy will call you tomorrow at 9 AM about 123 Example St, Mesa. Goodbye.";
  const ucs2LastTurn =
    "AI: Amy will call you tomorrow at 9 AM about 123 Example St, Mesa. Goodbye \u{1F44B}";
  const reproBase = {
    businessName: "Amy Laidlaw Real Estate",
    lead: fields(8, 149),
    transcript: [
      "AI: Hi Pat.",
      "Client: we want to sell the house on Elm in the ",
      gsmLastTurn
    ].join("\n"),
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550100",
    known: { name: "Pat Example" },
    callerTurns: 1,
    callDurationSec: 60,
    flowContextNote: "Short."
  };
  const isSectionHeading = (line: string) =>
    line === "What was said:" || line === "Transcript:";
  const hasOrphanHeading = (text: string): boolean => {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!isSectionHeading(lines[i])) continue;
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === "") j++;
      if (j >= lines.length || isSectionHeading(lines[j])) return true;
    }
    return false;
  };

  it("drops the orphan digest heading and the earlier-turn remnant", () => {
    const text = composeIntakeLeadSms(reproBase);
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    expect(hasOrphanHeading(text)).toBe(false);
    const lines = text.split("\n");
    expect(lines.some((line) => line === "A...")).toBe(false);
    expect(text.endsWith(`\n${gsmLastTurn}`)).toBe(true);
  });

  it("holds the cleanup properties across the grid sweep", () => {
    // Same axes as the Bugbot sweep (0 to 12 fields, lengths 20 to 158,
    // client turn 40/200/600 chars, GSM and emoji), with the lengths
    // thinned to keep the suite fast.
    const clientTurn = (chars: number) => `Client: ${"c".repeat(Math.max(0, chars - 8))}`;
    for (const n of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
      for (const L of [20, 40, 60, 80, 100, 120, 140, 158]) {
        for (const clientChars of [40, 200, 600]) {
          for (const emoji of [false, true]) {
            const text = composeIntakeLeadSms({
              ...reproBase,
              lead: fields(n, L),
              transcript: [
                "AI: Hi Pat.",
                clientTurn(clientChars),
                emoji ? ucs2LastTurn : gsmLastTurn
              ].join("\n")
            });
            expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
            expect(hasOrphanHeading(text)).toBe(false);
            const lines = text.split("\n");
            expect(lines.some((line) => /^[A-Za-z]{1,3}\.\.\.$/.test(line))).toBe(false);
            expect(text).not.toContain("\n\n\n");
            expect(text).toContain("Transcript:");
            expect((lines.at(-1) ?? "").startsWith("AI: Amy will call you")).toBe(true);
          }
        }
      }
    }
  });
});

/**
 * Round 9: the round-8 cleanup strips real transcript content even when
 * nothing was trimmed. A continuation line ("Um...", "Ok...", "Bye...",
 * "Hi...") matches the remnant pattern, and a transcript line that reads
 * like a heading ("What was said:") matches the orphan-heading check, so
 * on 36a8536be all five repros below come through with lines removed,
 * while on 432a57d5a they come through unchanged. The fix: the cleanup
 * only removes artifacts the trimmer itself produced. If nothing was
 * trimmed it does not run at all; the orphan-heading check applies only
 * to the composer's own headings, found by the composer's structure; and
 * a remnant line is dropped only when the trimmed transcript holds more
 * copies of it than the original did. The label-only digest floors stay
 * as they are (product call, brief #12).
 */
describe("composeIntakeLeadSms: cleanup never strips real transcript lines", () => {
  const fields = (n: number, L: number): Record<string, string> =>
    Object.fromEntries(
      Array.from({ length: n }, (_, i) => [`field_${i + 1}`, "v".repeat(L) + String(i + 1)])
    );
  const shortBase = {
    businessName: "Amy Laidlaw Real Estate",
    lead: {},
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550100",
    known: { name: "Pat Example" },
    callerTurns: 1,
    callDurationSec: 60,
    flowContextNote: "Short."
  };
  // The text after the composer's "\nTranscript:\n" heading: the
  // transcript is last in the body, so this is the whole transcript
  // section, and it must equal the input byte for byte when nothing
  // was trimmed.
  const transcriptSection = (text: string): string =>
    text.slice(text.indexOf("\nTranscript:\n") + "\nTranscript:\n".length);
  const repros = [
    "AI: Hi Pat.\nClient: I was going to say\nUm...\nAI: Amy will call you tomorrow at 9 AM about 123 Example St, Mesa. Goodbye.",
    "AI: Hi Pat.\nClient: Sure, that works.\nOk...\nAI: Amy will call you tomorrow. Bye...",
    "AI: Hi Pat.\nClient: ok\nAI: Amy will call you tomorrow at 9 AM about 123 Example St, Mesa.\nBye...",
    "AI: Hi Pat.\nClient: 👋 hello\nHi...\nAI: Amy will call you tomorrow. Goodbye 👋",
    "AI: Hi Pat.\nClient: you asked me\nWhat was said:\nAI: Amy will call you tomorrow.\nClient: Thanks\nWhat was said:"
  ];

  it("keeps each short untrimmed transcript byte for byte", () => {
    for (const transcript of repros) {
      const text = composeIntakeLeadSms({ ...shortBase, transcript });
      expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
      expect(transcriptSection(text)).toBe(transcript);
    }
  });

  it("keeps a grid of short untrimmed transcripts byte for byte", () => {
    const continuations = ["Um...", "No...", "Hi...", "Ok...", "Bye..."];
    const headingLike = ["What was said:", "Transcript:"];
    for (const cont of continuations) {
      for (const heading of headingLike) {
        for (const emoji of [false, true]) {
          const transcript = [
            "AI: Hi Pat.",
            `Client: I was going to say\n${cont}`,
            heading,
            emoji
              ? "AI: Amy will call you tomorrow. Goodbye 👋"
              : "AI: Amy will call you tomorrow. Goodbye."
          ].join("\n");
          const text = composeIntakeLeadSms({ ...shortBase, transcript });
          expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
          expect(transcriptSection(text)).toBe(transcript);
        }
      }
    }
  });

  it("still drops the round-8 orphan heading and remnant when trimming happens", () => {
    // The orphan repro from brief #11 (8 fields of "v" x149 plus i, short
    // client turn): trimming does happen here, so the cleanup runs and
    // must still drop the orphan digest heading and the "A..." remnant.
    const gsmLastTurn =
      "AI: Amy will call you tomorrow at 9 AM about 123 Example St, Mesa. Goodbye.";
    const text = composeIntakeLeadSms({
      ...shortBase,
      lead: fields(8, 149),
      transcript: [
        "AI: Hi Pat.",
        "Client: we want to sell the house on Elm in the ",
        gsmLastTurn
      ].join("\n")
    });
    expect(smsSegmentCount(text)).toBeLessThanOrEqual(10);
    const lines = text.split("\n");
    expect(lines.some((line) => line === "What was said:")).toBe(false);
    expect(lines.some((line) => line === "A...")).toBe(false);
    expect(text.endsWith(`\n${gsmLastTurn}`)).toBe(true);
  });
});

describe("voicemailMessageBeingLeft", () => {
  const held = { machineDetected: true, voicemailSpoken: false, voicemailBeingLeft: true, voicemailCutShort: false, voicemailClaimed: true, voicemailBeepDetected: false, transferFailed: false, transferBridged: false };
  const cutShort = { ...held, voicemailCutShort: true };
  const spoken = { machineDetected: true, voicemailSpoken: true, voicemailBeingLeft: false, voicemailCutShort: false, voicemailClaimed: true, voicemailBeepDetected: false, transferFailed: false, transferBridged: false };
  const noClaim = { machineDetected: true, voicemailSpoken: false, voicemailBeingLeft: false, voicemailCutShort: false, voicemailClaimed: false, voicemailBeepDetected: false, transferFailed: false, transferBridged: false };

  it("is true only for a held claim on the deterministic path", () => {
    expect(voicemailMessageBeingLeft(held, true)).toBe(true);
  });

  it("is false when the end_call gate refused the read (Sam)", () => {
    expect(voicemailMessageBeingLeft(cutShort, true)).toBe(false);
    expect(voicemailMessageBeingLeft(cutShort, false)).toBe(false);
  });

  it("is false on the model path even with no cut-short stamp", () => {
    // The verdict is final by alert time: a held claim here means the
    // read was cut short or the session dropped mid-read.
    expect(voicemailMessageBeingLeft(held, false)).toBe(false);
  });

  it("is false when the message was delivered or no claim was held", () => {
    expect(voicemailMessageBeingLeft(spoken, true)).toBe(false);
    expect(voicemailMessageBeingLeft(spoken, false)).toBe(false);
    expect(voicemailMessageBeingLeft(noClaim, true)).toBe(false);
    expect(voicemailMessageBeingLeft(noClaim, false)).toBe(false);
  });
});

/**
 * The outcome line is derived from the FINAL call stamps in one place
 * (resolveVoicemailOutcome), never re-derived from a mid-call claim by
 * the composer. The composer receives the already-resolved being-left
 * value from the close handler, so the cut-short and model-path cases
 * arrive here as messageBeingLeft: false and render "no message left".
 */
describe("resolveVoicemailOutcome", () => {
  it("is not_voicemail when no machine was detected", () => {
    expect(resolveVoicemailOutcome(undefined)).toBe("not_voicemail");
    expect(resolveVoicemailOutcome({})).toBe("not_voicemail");
    expect(resolveVoicemailOutcome({ detected: false, messageLeft: true })).toBe("not_voicemail");
  });

  it("delivered beats a lingering being-left flag", () => {
    expect(
      resolveVoicemailOutcome({ detected: true, messageLeft: true, messageBeingLeft: true })
    ).toBe("voicemail_left");
  });

  it("is being_left only when a platform speak is genuinely still pending", () => {
    expect(resolveVoicemailOutcome({ detected: true, messageBeingLeft: true })).toBe(
      "voicemail_being_left"
    );
  });

  it("is not_left for a cut-short read", () => {
    // Sam: the model held the claim, the end_call gate refused, and
    // the close handler resolved being-left to false before composing.
    // The cut-short stamp is itself proof a mailbox was reached, so the
    // line stays a voicemail line.
    expect(
      resolveVoicemailOutcome({ detected: true, messageBeingLeft: false, cutShort: true })
    ).toBe("voicemail_not_left");
  });

  it("is not_voicemail for a provisional stamp with no proof of a voicemail", () => {
    // Nov 30 2026 (Pat Example): a call screener answered, Premium AMD
    // stamped "machine" at 3 s, and no screening event ever withdrew it.
    // The stamp alone proves nothing reached a mailbox.
    expect(resolveVoicemailOutcome({ detected: true })).toBe("not_voicemail");
    expect(resolveVoicemailOutcome({ detected: true, messageLeft: false })).toBe(
      "not_voicemail"
    );
    expect(resolveVoicemailOutcome({ detected: true, messageBeingLeft: false })).toBe(
      "not_voicemail"
    );
  });

  it("each proof signal keeps the voicemail outcome", () => {
    // A message spoken, being left, claimed, cut short, or a beep all
    // prove a mailbox was reached; only the sub-line differs.
    expect(resolveVoicemailOutcome({ detected: true, claimed: true })).toBe(
      "voicemail_not_left"
    );
    expect(resolveVoicemailOutcome({ detected: true, cutShort: true })).toBe(
      "voicemail_not_left"
    );
    expect(resolveVoicemailOutcome({ detected: true, beepDetected: true })).toBe(
      "voicemail_not_left"
    );
  });
});

describe("composeIntakeLeadSms voicemail outcome line", () => {
  const base = {
    businessName: "BA Fitness",
    lead: {} as Record<string, string>,
    transferFromE164: "",
    transcript: "",
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550102",
    known: { name: "Brittnee Smith" }
  };

  it("renders 'no message left' for a cut-short read (Brittnee)", () => {
    const text = composeIntakeLeadSms({
      ...base,
      // The cut-short stamp is itself proof a mailbox was reached: the
      // read was cut short, not a provisional stamp that never resolved.
      voicemail: { detected: true, messageLeft: false, messageBeingLeft: false, cutShort: true }
    });
    expect(text).toContain("Outcome: reached voicemail, no message left");
    expect(text).not.toContain("is being left");
  });

  it("renders 'being left' only for a genuinely pending platform speak", () => {
    const text = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: false, messageBeingLeft: true }
    });
    expect(text).toContain("Outcome: reached voicemail, the scripted message is being left");
  });

  it("renders 'left the scripted message' when the delivered stamp landed", () => {
    const text = composeIntakeLeadSms({
      ...base,
      voicemail: { detected: true, messageLeft: true, messageBeingLeft: true }
    });
    expect(text).toContain("Outcome: reached voicemail, left the scripted message");
  });
});

/**
 * #2296 Bugbot thread fix (NCPO brief, Nov 23): "Opener-once blocks lead
 * re-greeting". The say-the-opener-once rule (greetOnce) spends the opener
 * on whoever answers first, including a gatekeeper. gatekeeperLine then
 * says to greet the lead with the opening line as if the call just began,
 * but its override sentence only covers persona and briefing lines. The
 * model gets two conflicting instructions and may never introduce itself
 * to the real lead. The fix makes the gatekeeper handoff a single
 * explicit exception everywhere the say-once rule appears.
 */
describe("intakeSystemInstruction: #2296 opener-once exception for the gatekeeper handoff", () => {
  const exception = GATEKEEPER_OPENER_EXCEPTION;

  it("the assembled outbound prompt carries the exception after the say-once rule", () => {
    const instr = assemblePaths().outbound;
    expect(instr).toContain(exception);
    expect(instr.indexOf(exception)).toBeGreaterThan(
      instr.indexOf("Say your opening line only ONCE")
    );
  });

  it("the assembled ivr-gated prompt carries the exception after the say-once rule", () => {
    const instr = assemblePaths().ivrGatedInbound;
    expect(instr).toContain(exception);
    expect(instr.indexOf(exception)).toBeGreaterThan(
      instr.indexOf("Say your opening line only ONCE")
    );
  });

  it("the gatekeeper override names the say-it-once rule as well as persona and briefing", () => {
    const line = gatekeeperLine("BA Fitness", true);
    expect(line).toContain("This platform rule overrides any conflicting line");
    expect(line).toContain("say-your-opening-line-only-once rule");
  });

  it("the coordinator post-accept cue carries the exception", () => {
    const cue = coordinatorPostAcceptCue("Hi, this is BA Fitness calling about your home.");
    expect(cue).toContain("say your opening line ONCE");
    expect(cue).toContain(exception);
  });

  it("the coordinator greeting cues that can reach a gatekeeper carry the exception", () => {
    const opener = "Hi, this is BA Fitness calling about your home.";
    for (const kind of ["transfer", "outbound"] as const) {
      const cue = coordinatorGreetingCue(opener, kind);
      expect(cue).toContain("Say your opening line ONCE");
      expect(cue).toContain(exception);
    }
  });

  it("the coordinator greeting cue for a directly connected lead needs no gatekeeper exception", () => {
    // Inbound: the seller lead was just connected to us, there is no
    // outbound dial for a gatekeeper to answer, so the say-once rule
    // stands without the handoff exception.
    const cue = coordinatorGreetingCue("Hi, this is BA Fitness calling about your home.", "inbound");
    expect(cue).toContain("say it only once");
    expect(cue).not.toContain(exception);
  });
});

/**
 * #2296 round 10 (NCPO review of 0d2e9c6, Nov 23): the gatekeeper
 * exception leaked onto the ungated inbound prompt. GATEKEEPER_OPENER_
 * EXCEPTION is appended to the shared greetOnce string, so the inbound
 * seller prompt mentions a gatekeeper handoff even though rounds 7 and 8
 * kept the gatekeeper rule off that path. The exception now ships only
 * where gatekeeperLine ships, under one shared condition, and
 * gatekeeperLine itself says to introduce the lead once in a short line
 * instead of greeting them as if the call just began.
 */
describe("intakeSystemInstruction: #2296 round 10 gatekeeper exception only where a gatekeeper can answer", () => {
  const exception = GATEKEEPER_OPENER_EXCEPTION;
  const sayOnce =
    "Say your opening line only ONCE. If they speak while you're saying it, or you were interrupted, never restart it, acknowledge what they said and continue from where the conversation actually is. ";

  it("the ungated inbound prompt carries neither the exception nor the word gatekeeper", () => {
    const instr = assemblePaths().inboundUngated;
    expect(instr).not.toContain(exception);
    expect(instr).not.toContain("gatekeeper");
  });

  it("the outbound, transfer and ivr-gated prompts still carry the exception right after the say-once rule", () => {
    const transfer = intakeSystemInstruction(
      "BA Fitness", undefined, "America/Denver", [], true, { agentName: "Dave" }, false, undefined, undefined, true, false, undefined, false
    );
    for (const instr of [assemblePaths().outbound, transfer, assemblePaths().ivrGatedInbound]) {
      expect(instr).toContain(exception);
      // Right after the say-once rule: the exception is part of greetOnce,
      // so the text between the rule and the exception is only the rule's
      // own tail, never another rule.
      expect(instr.slice(instr.indexOf("Say your opening line only ONCE"), instr.indexOf(exception))).toBe(sayOnce);
    }
  });

  it("gatekeeperLine no longer says to greet the lead as if the call just began", () => {
    const line = gatekeeperLine("BA Fitness", true);
    expect(line).not.toContain("as if the call just began");
    expect(line).toContain("introduce yourself to the lead once in a short line (who is calling and why)");
  });
});

/**
 * #2350 round 4 (Loupe thread PRRT_kwDOOKLE_c69JivS): a failed turns read
 * must not render a guessed silent Outcome line. The intake summary
 * transcript read in vps/voice-bridge/src/index.ts used to drop the turns
 * query error, so turns was null, callerTurns became 0, and the summary
 * claimed "answered, nobody spoke" on a call where the turns simply could
 * not be read. The fix leaves callerTurns undefined on a turns read error,
 * and composeIntakeLeadSms renders no live Outcome line without it.
 */
describe("composeIntakeLeadSms: unreadable transcript leaves the Outcome line off", () => {
  const base = {
    businessName: "Amy Laidlaw Real Estate",
    lead: {} as Record<string, string>,
    transcript: "AI: Hi Pat, this is Amy Laidlaw's office.",
    maxChars: 3000,
    callDirection: "outbound" as const,
    leadE164: "+16025550100",
    known: { name: "Pat Example" }
  };

  it("leaves the Outcome line off when the turns read failed (callerTurns undefined)", () => {
    const text = composeIntakeLeadSms({ ...base, callerTurns: undefined, callDurationSec: 15 });
    expect(text).not.toContain("Outcome:");
  });

  it("still renders the silent line on an empty successful read with a known duration", () => {
    const text = composeIntakeLeadSms({ ...base, callerTurns: 0, callDurationSec: 15 });
    expect(text.split("\n")[1]).toBe("Outcome: answered, nobody spoke (15 s).");
  });

  it("still renders the spoke line on a successful read with one caller turn", () => {
    const text = composeIntakeLeadSms({ ...base, callerTurns: 1, callDurationSec: 15 });
    expect(text.split("\n")[1]).toBe("Outcome: spoke with the lead.");
  });
});

/**
 * Source pin for the same fix: the bridge runtime is not importable by
 * the unit suite (index.ts starts a server on import), so this guards
 * the wiring in sendIntakeLeadSms the way
 * tests/voice-bridge-owner-summary-pins.test.ts does.
 */
describe("sendIntakeLeadSms: turns read error never guesses a silent Outcome", () => {
  const index = readFileSync("vps/voice-bridge/src/index.ts", "utf8");
  const fnStart = index.indexOf("async function sendIntakeLeadSms");
  const fnEnd = index.indexOf("\nasync function ", fnStart + 1);
  const fn = index.slice(fnStart, fnEnd);

  it("destructures the turns query error instead of dropping it", () => {
    expect(fnStart).toBeGreaterThan(-1);
    expect(fn).toContain("const { data: turns, error: turnsError } = await supabase");
  });

  it("only sets callerTurns and the transcript text when the turns read succeeded", () => {
    const errAt = fn.indexOf("if (turnsError) {");
    expect(errAt).toBeGreaterThan(-1);
    const elseAt = fn.indexOf("} else {", errAt);
    expect(elseAt).toBeGreaterThan(errAt);
    const turnsAt = fn.indexOf("callerTurns = (turns ?? [])", elseAt);
    expect(turnsAt).toBeGreaterThan(elseAt);
    const transcriptAt = fn.indexOf("transcript = (turns ?? [])", elseAt);
    expect(transcriptAt).toBeGreaterThan(elseAt);
    const composeAt = fn.indexOf("composeIntakeLeadSms({");
    expect(composeAt).toBeGreaterThan(turnsAt);
  });

  it("warns like the existing non-fatal read warning when the turns read fails", () => {
    expect(fn).toContain(
      'console.warn("voice-bridge: intake transcript turns read failed (non-fatal)", turnsError);'
    );
  });
});
