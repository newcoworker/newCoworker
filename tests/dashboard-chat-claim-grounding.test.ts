import { describe, expect, it } from "vitest";
import {
  groundUncommittedClaims,
  phoneCandidates,
  recipientPhoneFromToolCall,
  replyMightNameATestNumber,
  toolTurnFact
} from "@/lib/dashboard-chat/claim-grounding";

const DID = "+15555550127";

function ground(
  content: string,
  extras: Partial<Parameters<typeof groundUncommittedClaims>[1]> = {}
) {
  return groundUncommittedClaims(content, {
    facts: [],
    draftCount: 0,
    coworkerDid: DID,
    canToggleFlows: true,
    ...extras
  });
}

describe("toolTurnFact", () => {
  it("treats a staged edit as unapplied and an applied edit as a write", () => {
    expect(toolTurnFact("edit_aiflow", { ok: true, staged: true, confirmationToken: "t" })).toEqual({
      name: "edit_aiflow",
      ok: true,
      applied: false,
      staged: true
    });
    expect(toolTurnFact("edit_aiflow", { ok: true, applied: true })).toEqual({
      name: "edit_aiflow",
      ok: true,
      applied: true,
      staged: false
    });
    expect(toolTurnFact("edit_aiflow", { ok: true, confirmationToken: "tok" }).staged).toBe(true);
    expect(toolTurnFact("edit_aiflow", { ok: false, staged: true }).staged).toBe(false);
    expect(toolTurnFact("edit_aiflow", null)).toEqual({
      name: "edit_aiflow",
      ok: false,
      applied: false,
      staged: false
    });
  });

  it("treats a bridged knowledge replace waiting on confirmation as staged, not saved", () => {
    expect(
      toolTurnFact("update_business_knowledge", {
        ok: true,
        data: { updated: false, needs_confirmation: true, removed_lines: ["Old line"] }
      })
    ).toEqual({
      name: "update_business_knowledge",
      ok: false,
      applied: false,
      staged: true
    });
    expect(
      toolTurnFact("update_business_knowledge", {
        ok: true,
        data: { updated: true, sections: [], total_chars: 10 }
      })
    ).toEqual({
      name: "update_business_knowledge",
      ok: true,
      applied: false,
      staged: false
    });
    expect(
      toolTurnFact("update_business_knowledge", { ok: true, data: { updated: false } }).ok
    ).toBe(false);
  });

  it("corrects a saved-knowledge claim backed only by a staged removal", () => {
    const text = ground("I saved it to knowledge.", {
      facts: [
        toolTurnFact("update_business_knowledge", {
          ok: true,
          data: { updated: false, needs_confirmation: true, removed_lines: ["Old line"] }
        })
      ]
    });
    expect(text).toContain("did not write a knowledge section");
  });
});

describe("groundUncommittedClaims", () => {
  it("leaves an honest reply alone, including a blank one", () => {
    expect(ground("The only automation on the account is still off.")).toBe(
      "The only automation on the account is still off."
    );
    expect(ground("  ")).toBe("  ");
  });

  it("corrects a claimed automation write, staged edit, knowledge save, and draft that did not happen", () => {
    const text = ground(
      "I updated the automation wording. I staged the SMS. I saved it to memory. Open in AiFlows builder."
    );
    expect(text).toContain("did not change an automation");
    expect(text).toContain("did not stage");
    expect(text).toContain("did not write a knowledge section");
    expect(text).toContain("did not create an AiFlows draft");
  });

  it("keeps a claim that the tool result backs", () => {
    const text = ground(
      "I updated the automation wording. I staged it. I saved it to knowledge. Open in AiFlows builder.",
      {
        facts: [
          { name: "edit_aiflow", ok: true, applied: true, staged: false },
          { name: "update_business_knowledge", ok: true, applied: false, staged: false }
        ],
        draftCount: 1
      }
    );
    expect(text).not.toContain("Correction:");
  });

  it("corrects a false cannot-toggle claim and a test call to the wrong number", () => {
    const text = ground(
      "I cannot toggle workflows from this chat. Call (555) 555-0102 to test Quinn."
    );
    expect(text).toContain("can turn an automation on or off");
    expect(text).toContain(DID);
    expect(text).toContain("(555) 555-0102");
  });

  it("ignores a number that is not offered as a test call", () => {
    expect(ground("The form reference is (555) 555-0102 on the sheet.")).not.toContain("Correction:");
  });

  it("allows the coworker DID and skips the phone check when the DID is unknown", () => {
    expect(ground(`Call ${DID} to test Quinn.`)).not.toContain("Correction:");
    expect(
      ground("Call (555) 555-0102 to test Quinn.", { coworkerDid: null, canToggleFlows: false })
    ).not.toContain("Correction:");
  });

  it("still corrects a test-call number when the coworker line on file is too short to compare", () => {
    const text = ground("Call (555) 555-0102 to test Quinn.", { coworkerDid: "+123" });
    expect(text).toContain("call +123");
    expect(text).toContain("(555) 555-0102");
  });

  it("does not scold a toggle the tool already made", () => {
    const text = ground("I cannot toggle the workflow from here.", {
      facts: [{ name: "set_flow_enabled", ok: true, applied: false, staged: false }]
    });
    expect(text).not.toContain("Correction:");
  });

  it("does not treat a client preview, a To: line, or a text reminder as a test call", () => {
    const preview = ground(
      "Here is the preview of the text messages I would send.\n\n**To:** +19709480263\n\nQuick confirmation for today's coaching call"
    );
    expect(preview).not.toContain("Correction:");
    expect(
      ground("Would you like me to send this text to Patrick at +16467876436?")
    ).not.toContain("Correction:");
    expect(
      ground("I can send a quick text reminder to his phone (+1 813-695-9464).")
    ).not.toContain("Correction:");
  });

  it("does not flag this turn's recipient, a stored contact, a quoted preview, or a To: number", () => {
    expect(
      ground("To test the coworker, call +1 970-948-0263.", {
        recipientPhones: ["+19709480263"]
      })
    ).not.toContain("Correction:");
    expect(
      ground("To test the coworker, call +1 646-787-6436.", {
        knownContactPhones: ["+16467876436"]
      })
    ).not.toContain("Correction:");
    expect(
      ground('To test the coworker, call the draft number: "text Pat at +1 646-787-6436".')
    ).not.toContain("Correction:");
    expect(
      ground("To test the coworker, the preview is below.\n> call +1 612-555-0100")
    ).not.toContain("Correction:");
    expect(
      ground("To test the coworker, call the line in this preview To: +1 612-555-0100.")
    ).not.toContain("Correction:");
  });

  it("still corrects an owner-directed test call to the wrong number, and names each correction", () => {
    const kinds: string[] = [];
    const text = ground("To test the coworker, call my cell +1 612-555-0100.", {
      onCorrection: (kind) => kinds.push(kind)
    });
    expect(text).toContain(`Correction: to test the coworker, call ${DID}.`);
    expect(text).toContain("Do not use +1 612-555-0100");
    expect(kinds).toEqual(["test_number"]);
    expect(ground("To test Quinn, call +15555550127.")).not.toContain("Correction:");
    expect(ground("Try it out, dial +1 612-555-0100.")).toContain("Do not use +1 612-555-0100");
    expect(ground("Hear Quinn: call +1 612-555-0100.")).toContain(DID);
    expect(ground("Ring (555) 555-0102 to test Quinn.")).not.toContain("Correction:");
  });

  it("reports a kind for every correction it appends", () => {
    const kinds: string[] = [];
    ground(
      "I updated the automation wording. I staged the SMS. I saved it to memory. Open in AiFlows builder. I cannot toggle workflows from this chat.",
      { onCorrection: (kind) => kinds.push(kind) }
    );
    expect(kinds).toEqual([
      "automation_write",
      "automation_stage",
      "knowledge_write",
      "draft_create",
      "flow_toggle"
    ]);
  });
});

describe("phoneCandidates", () => {
  it("returns each phone in order, and nothing when there is none", () => {
    expect(phoneCandidates("Call +1 (612) 555-0100 or 813-695-9464.")).toEqual([
      "+1 (612) 555-0100",
      "813-695-9464"
    ]);
    expect(phoneCandidates("no number here")).toEqual([]);
  });
});

describe("replyMightNameATestNumber", () => {
  it("is true only when test intent, an imperative, and a phone are all present", () => {
    expect(replyMightNameATestNumber("To test the coworker, call +1 612-555-0100.")).toBe(true);
    expect(replyMightNameATestNumber("Try it out and dial +16125550100.")).toBe(true);
    expect(replyMightNameATestNumber("Hear the coworker: text +16125550100.")).toBe(true);
    expect(replyMightNameATestNumber("A demo: call +16125550100.")).toBe(true);
    expect(replyMightNameATestNumber("Call +1 612-555-0100.")).toBe(false);
    expect(replyMightNameATestNumber("To test the coworker, the number is +1 612-555-0100.")).toBe(
      false
    );
    expect(replyMightNameATestNumber("To test the coworker, call me.")).toBe(false);
  });
});

describe("recipientPhoneFromToolCall", () => {
  it("reads to, toE164, or phone from a recipient tool and ignores the rest", () => {
    expect(recipientPhoneFromToolCall("weather", { to: "+16125550100" })).toBeNull();
    expect(recipientPhoneFromToolCall("send_sms", null)).toBeNull();
    expect(recipientPhoneFromToolCall("send_sms", undefined)).toBeNull();
    expect(recipientPhoneFromToolCall("place_call", { to: "+16125550100" })).toBe("+16125550100");
    expect(recipientPhoneFromToolCall("send_sms", { toE164: "+19709480263" })).toBe("+19709480263");
    expect(recipientPhoneFromToolCall("send_whatsapp", { toE164: " +19709480263 " })).toBe(
      "+19709480263"
    );
    expect(recipientPhoneFromToolCall("schedule_text", { phone: "+18136959464" })).toBe(
      "+18136959464"
    );
    expect(
      recipientPhoneFromToolCall("send_sms", { to: "  ", toE164: " +16125550100 " })
    ).toBe("+16125550100");
    expect(recipientPhoneFromToolCall("send_sms", { to: "", toE164: "", phone: "" })).toBeNull();
    expect(recipientPhoneFromToolCall("send_sms", { to: 12 })).toBeNull();
  });
});
