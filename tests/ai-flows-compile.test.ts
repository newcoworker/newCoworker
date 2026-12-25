import { describe, expect, it } from "vitest";
import {
  FLOW_COMPILE_SYSTEM_PROMPT,
  buildAvailableDocumentsBlock,
  buildAvailableMailboxesBlock,
  buildFlowAdaptUserText,
  buildFlowCompileUserText,
  buildFlowEditUserText,
  buildFlowEditPatchUserText,
  flowEditPatchSystemInstruction,
  splitFlowEditEnvelope,
  splitFlowEditPatch,
  buildFlowRepairUserText,
  extractFlowJson,
  humanizeCompileIssues
} from "@/lib/ai-flows/compile";
import { FLOW_STEP_TYPES, TRIGGER_CHANNELS } from "@/lib/ai-flows/schema";

describe("FLOW_COMPILE_SYSTEM_PROMPT", () => {
  it("documents the schema contract", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"version": 1');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("America/Phoenix");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("SHAPE ONLY");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("Never emit America/Phoenix");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain(
      "unless BUSINESS TIMEZONE names America/Phoenix."
    );
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("America/New_York");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("browse_extract");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("{{trigger.call_when}}");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("{{trigger.starts_at_local}}");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("a couple of hours");
  });

  it("covers EVERY step type the schema supports (the generator must be able to author any flow)", () => {
    // Non-voice steps appear as JSON examples; voice steps in their own block.
    // Iterates the schema's own list so adding a step type FAILS this test
    // until the generator prompt documents it.
    for (const type of FLOW_STEP_TYPES) {
      expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain(`"type":"${type}"`);
    }
  });

  it("covers every trigger channel including voice (inbound + outbound)", () => {
    // Iterates the schema's own list so adding a channel FAILS this test
    // until the generator prompt documents it.
    for (const channel of TRIGGER_CHANNELS) {
      expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain(`"channel":"${channel}"`);
    }
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"direction":"outbound"');
  });

  it("documents the route_to_team knobs (keep-for-owner, firstToClaim, preferContactOwner)", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("ownerDirectWhen");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("ownerDirectTemplate");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"firstToClaim":false');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"preferContactOwner":true');
  });

  it("teaches the browse extras and forbids inventing saved-person refs", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("extractLinks");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("skipWhenText");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("integrationLabel");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("can NOT be authored");
  });

  it("teaches continueWhenText and how it differs from skipWhenText", () => {
    // The builder can only author the guard that saves a half-finished lead
    // pipeline if the prompt explains that one ends the run and one does not.
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("continueWhenText");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("skipWhenText ends the");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("continueWhenText does not");
  });

  it("teaches continueWhenMissingControl as the gone-button continue", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("continueWhenMissingControl");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("missingControlSaveAs");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("no matching control");
  });

  it("teaches the wait steps and the no-reply branching pattern", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"type":"sleep"');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"type":"wait_for_reply"');
    // The pattern Truly asked for ("wait 5 hours, follow up if no response")
    // must compile to wait_for_reply + a no_reply-guarded follow-up.
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"equals":"no_reply"');
  });

  it("teaches that wait_for_reply captures the reply but does not mute the coworker unless suppressDefaultReply", () => {
    // KIN 2026-09-02: a silence-nudge cadence wait swallowed a booked-but-unsure
    // reply because the prompt (and the inbound webhook) treated every parked
    // wait as owning the conversational turn. The generator must not re-learn
    // that. Cadence waits skip remaining nudges; suppressDefaultReply is what
    // quiets the coworker when the flow will send the next customer text.
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("coworker still replies UNLESS options.suppressDefaultReply");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).not.toContain(
      "the default AI conversational reply stays quiet for that message"
    );
  });

  it("documents the flow-level options (stop on response, re-entry)", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("stopOnResponse");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("allowReentry");
  });

  it("documents pause on response as the resume-after-reply option", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("pauseOnResponse");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("then resume at the next pending step");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("pauses the cadence for 5 days");
  });

  it("teaches a trunk goal that stops follow-ups when the lead signs up or books", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"label":"Signed up or booked"');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('{"kind":"tag_added","tag":"Signed up"}');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('{"kind":"tag_added","tag":"Booked"}');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("must sit AFTER the wait");
  });

  it("offers every push trigger channel so the model never reaches for email+connectionId", () => {
    // The Truly Insurance live-demo failure (Jul 2026): the prompt omitted
    // tenant_email and webhook, so "when we receive an email from Privyr"
    // compiled to the `email` channel, whose connectionId the model cannot
    // know, validation rejected every attempt. These channels are the
    // no-uuid alternatives the model must be able to pick.
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"channel":"tenant_email"');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"channel":"webhook"');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("NEVER invent or placeholder the uuid");
  });
});

describe("buildFlowCompileUserText", () => {
  it("trims and labels the description, with an explicit no-documents line", () => {
    const text = buildFlowCompileUserText("  do a thing  ");
    expect(text).toContain("BUSINESS TIMEZONE: (none on file)");
    expect(text).toContain("America/New_York");
    expect(text).toContain("Do not copy them");
    expect(text).toContain("Automation description:\ndo a thing");
    expect(text).toContain("AVAILABLE DOCUMENTS: (none on file, do not emit share_document steps)");
  });

  it("lists shareable documents with their exact ids", () => {
    const text = buildFlowCompileUserText("send them the price sheet", [
      { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Price sheet", summary: "Prices." },
      { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", title: "Menu", summary: "" }
    ]);
    expect(text).toContain("AVAILABLE DOCUMENTS (for share_document steps");
    expect(text).toContain('- documentId: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa, "Price sheet": Prices.');
    // Empty summaries render without a trailing colon segment.
    expect(text).toContain('- documentId: bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb, "Menu"');
    expect(text).not.toContain('"Menu":');
  });

  it("names the business timezone and tells the model not to copy the Phoenix example", () => {
    const text = buildFlowCompileUserText("notify me", [], [], [], " America/Toronto ");
    expect(text).toContain("BUSINESS TIMEZONE: America/Toronto");
    expect(text).toContain("Do not copy an example zone");
    expect(text).not.toContain("BUSINESS TIMEZONE: (none on file)");
    const blank = buildFlowCompileUserText("notify me", [], [], [], "   ");
    expect(blank).toContain("BUSINESS TIMEZONE: (none on file)");
  });
});

describe("buildAvailableDocumentsBlock / share_document prompt contract", () => {
  it("the system prompt documents share_document with the never-invent rule", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"type":"share_document"');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("{{share_url}}");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("AVAILABLE DOCUMENTS");
  });

  it("renders the none-on-file sentinel for an empty list", () => {
    expect(buildAvailableDocumentsBlock([])).toContain("(none on file");
  });
});

describe("buildFlowAdaptUserText", () => {
  it("includes the source definition and the business's concrete details", () => {
    const text = buildFlowAdaptUserText({
      sourceDefinition: { version: 1 },
      ownerPhone: "+14805551234",
      ownerEmail: "owner@biz.com",
      employeeNames: ["Jordan", "Amy"],
      instructions: "only text buyers"
    });
    expect(text).toContain('{"version":1}');
    expect(text).toContain("Owner phone: +14805551234");
    expect(text).toContain("Owner email: owner@biz.com");
    expect(text).toContain("Team members: Jordan, Amy");
    expect(text).toContain("Additional instructions: only text buyers");
    expect(text).toContain("BUSINESS TIMEZONE: (none on file)");
  });

  it("puts a Toronto business timezone ahead of the Phoenix examples", () => {
    const text = buildFlowAdaptUserText({
      sourceDefinition: { version: 1 },
      businessTimezone: "America/Toronto"
    });
    expect(text).toContain("BUSINESS TIMEZONE: America/Toronto");
    expect(text).toContain("Do not copy an example zone");
  });

  it("falls back to '(none on file)' and omits empty instructions", () => {
    const text = buildFlowAdaptUserText({ sourceDefinition: {} });
    expect(text).toContain("Owner phone: (none on file)");
    expect(text).toContain("Owner email: (none on file)");
    expect(text).toContain("Team members: (none on file)");
    expect(text).not.toContain("Additional instructions:");
  });

  it("treats whitespace-only instructions as empty", () => {
    const text = buildFlowAdaptUserText({ sourceDefinition: {}, instructions: "   " });
    expect(text).not.toContain("Additional instructions:");
  });
});

describe("buildFlowEditUserText", () => {
  it("carries the current name/definition, the change request, and the verbatim-copy contract", () => {
    const text = buildFlowEditUserText({
      currentName: "Lead follow-up",
      currentDefinitionJson: '{"version":1}',
      instructions: "  use their first name in the greeting  ",
      documents: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Price sheet", summary: "Prices." }],
      agents: [{ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "Summarizer", instructionsSummary: "Sum." }]
    });
    expect(text).toContain('named "Lead follow-up"');
    expect(text).toContain('{"version":1}');
    expect(text).toContain("Requested changes:\nuse their first name in the greeting");
    expect(text).toContain("VERBATIM");
    expect(text).toContain("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(text).toContain("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  });

  it("renders the none-on-file sentinels when no documents/agents/mailboxes are supplied", () => {
    const text = buildFlowEditUserText({
      currentName: "F",
      currentDefinitionJson: "{}",
      instructions: "x"
    });
    expect(text).toContain("AVAILABLE DOCUMENTS: (none on file");
    expect(text).toContain("AVAILABLE AGENTS: (none saved");
    expect(text).toContain("AVAILABLE MAILBOXES: (none connected");
  });

  it("lists connected mailboxes with their exact row ids", () => {
    const text = buildFlowEditUserText({
      currentName: "F",
      currentDefinitionJson: "{}",
      instructions: "send booking emails from my own inbox",
      mailboxes: [{ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", label: "sam@example.com (outlook)" }]
    });
    expect(text).toContain("AVAILABLE MAILBOXES (for send_email fromConnectionId");
    expect(text).toContain("- connectionId: cccccccc-cccc-4ccc-8ccc-cccccccccccc, sam@example.com (outlook)");
  });
});

describe("buildAvailableMailboxesBlock", () => {
  it("tells the model to omit mailbox bindings when none are connected", () => {
    const block = buildAvailableMailboxesBlock([]);
    expect(block).toContain("AVAILABLE MAILBOXES: (none connected");
    expect(block).toContain("do not emit send_email fromConnectionId");
    expect(block).toContain("AI coworker's own mailbox is the default sender");
  });

  it("appears in the compile user text alongside documents/agents", () => {
    const text = buildFlowCompileUserText(
      "email new leads from my inbox",
      [],
      [],
      [{ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", label: "sam@example.com (outlook)" }]
    );
    expect(text).toContain("- connectionId: cccccccc-cccc-4ccc-8ccc-cccccccccccc, sam@example.com (outlook)");
  });
});

describe("FLOW_COMPILE_SYSTEM_PROMPT, name parts", () => {
  it("documents the .first/.last suffix vocabulary", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("{{vars.lead_name.first}}");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("renders both .first and .last empty");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("{{vars.lead_name.last}}");
  });
});

describe("buildFlowRepairUserText", () => {
  it("carries the issues, the failing JSON, and the original description", () => {
    const text = buildFlowRepairUserText({
      description: "  wait then text  ",
      candidateJson: '{"version":1}',
      issues: ["steps.0.minutes: too big", 'Step "w" waits for a reply from {{vars.x}}']
    });
    expect(text).toContain("FAILED validation");
    expect(text).toContain("- steps.0.minutes: too big");
    expect(text).toContain('{"version":1}');
    expect(text).toContain("wait then text");
    // No documents supplied → the explicit none-on-file sentinel rides along.
    expect(text).toContain("AVAILABLE DOCUMENTS: (none on file");
    expect(text).toContain("BUSINESS TIMEZONE: (none on file)");
    expect(text).toContain("America/New_York");
  });

  it("repeats the business timezone so a repair does not copy the Phoenix example", () => {
    const text = buildFlowRepairUserText({
      description: "text them",
      candidateJson: "{}",
      issues: ["bad"],
      businessTimezone: "America/Toronto"
    });
    expect(text.startsWith("BUSINESS TIMEZONE: America/Toronto")).toBe(true);
    expect(text).toContain("Do not copy an example zone");
  });

  it("carries the documents list so a repaired draft can re-bind documentId", () => {
    const text = buildFlowRepairUserText({
      description: "send the price sheet",
      candidateJson: "{}",
      issues: ["bad"],
      documents: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Price sheet", summary: "" }]
    });
    expect(text).toContain("documentId: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  });

  it("carries the mailboxes list so a repaired draft can re-bind fromConnectionId", () => {
    const text = buildFlowRepairUserText({
      description: "email from my inbox",
      candidateJson: "{}",
      issues: ["bad"],
      mailboxes: [{ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", label: "sam@example.com (outlook)" }]
    });
    expect(text).toContain("connectionId: cccccccc-cccc-4ccc-8ccc-cccccccccccc");
  });
});

describe("humanizeCompileIssues", () => {
  it("maps connectionId failures to the coworker-mailbox guidance", () => {
    const [msg] = humanizeCompileIssues([
      "trigger.connectionId: Invalid input: expected string, received undefined"
    ]);
    expect(msg).toContain("AI coworker's own address");
    expect(msg).toContain("needs no connection");
  });
  it("rewrites other trigger problems with a what-to-try hint", () => {
    const [msg] = humanizeCompileIssues(["trigger.time: must be a 24h time like \"21:00\""]);
    expect(msg).toContain("problem with the trigger");
  });
  it("adds the extraction tip to out-of-scope var references", () => {
    const [msg] = humanizeCompileIssues([
      'Step "s3" uses {{vars.lead_phone}} before any step produces it.'
    ]);
    expect(msg).toContain("read details");
  });
  it("turns zod step paths into 1-based plain words and passes the rest through", () => {
    const [stepMsg, bareStepMsg, plain] = humanizeCompileIssues([
      "steps.1.body: String must contain at least 1 character(s)",
      "steps.0: browse_extract needs at least one of fields or extractLinks",
      'Duplicate step id "s1".'
    ]);
    expect(stepMsg).toContain("Step 2");
    expect(stepMsg).toContain("(body)");
    expect(bareStepMsg).toBe("Step 1: browse_extract needs at least one of fields or extractLinks");
    expect(plain).toBe('Duplicate step id "s1".');
  });
});

describe("extractFlowJson", () => {
  it("parses a bare JSON object", () => {
    expect(extractFlowJson('{"version":1}')).toEqual({ version: 1 });
  });
  it("recovers JSON from fenced/prose output", () => {
    const raw = 'Here you go:\n```json\n{"version":1,"steps":[]}\n```\nHope that helps!';
    expect(extractFlowJson(raw)).toEqual({ version: 1, steps: [] });
  });
  it("returns null when there is no object", () => {
    expect(extractFlowJson("sorry, I cannot help")).toBeNull();
  });
  it("returns null when braces are out of order", () => {
    expect(extractFlowJson("} oops {")).toBeNull();
  });
  it("returns null when there is no closing brace", () => {
    expect(extractFlowJson("{ broken")).toBeNull();
  });
  it("returns null when the sliced region is invalid JSON", () => {
    expect(extractFlowJson("prefix { not: valid } suffix")).toBeNull();
  });
});

describe("splitFlowEditEnvelope", () => {
  const DEF = { version: 1, trigger: { channel: "manual" }, steps: [] };

  it("unwraps the envelope and trims the questions", () => {
    expect(
      splitFlowEditEnvelope({
        definition: DEF,
        questions: ["  Which teammate?  ", "How long a wait?"]
      })
    ).toEqual({ definition: DEF, questions: ["Which teammate?", "How long a wait?"] });
  });

  it("drops empty and non-string questions rather than asking a blank one", () => {
    const out = splitFlowEditEnvelope({ definition: DEF, questions: ["ok", "", "   ", 7, null] });
    expect(out.questions).toEqual(["ok"]);
  });

  it("reads questions off a BARE definition too, and strips the key", () => {
    // Otherwise Layer 4 fails open: the model told us it guessed, and the
    // change gets staged anyway.
    const out = splitFlowEditEnvelope({ ...DEF, questions: ["Which teammate?"] });
    expect(out.questions).toEqual(["Which teammate?"]);
    expect(out.definition).toEqual(DEF);
    expect(out.definition).not.toHaveProperty("questions");
  });

  it("degrades to no questions when the model returns a BARE definition", () => {
    // The self-repair retry's prompt is about fixing validation issues, so it
    // answers with a bare definition. That must parse, not fail.
    expect(splitFlowEditEnvelope(DEF)).toEqual({ definition: DEF, questions: [] });
  });

  it("treats a missing or non-array questions key as none", () => {
    expect(splitFlowEditEnvelope({ definition: DEF }).questions).toEqual([]);
    expect(splitFlowEditEnvelope({ definition: DEF, questions: "nope" }).questions).toEqual([]);
  });

  it("passes null, arrays and primitives straight through", () => {
    expect(splitFlowEditEnvelope(null)).toEqual({ definition: null, questions: [] });
    expect(splitFlowEditEnvelope([1, 2])).toEqual({ definition: [1, 2], questions: [] });
    expect(splitFlowEditEnvelope("x")).toEqual({ definition: "x", questions: [] });
  });
});

describe("buildFlowEditUserText: the questions contract", () => {
  it("asks for the two-key envelope and for guesses to be surfaced", () => {
    const text = buildFlowEditUserText({
      currentName: "Lead follow-up",
      currentDefinitionJson: "{}",
      instructions: "change the wording"
    });
    expect(text).toContain('"definition"');
    expect(text).toContain('"questions"');
    // The head of the prompt must not also ask for a bare definition: that
    // contradiction is what makes the bare shape likely in the first place.
    expect(text).toContain("Do not return the definition on its own");
    expect(text).toContain("BUSINESS TIMEZONE: (none on file)");
    expect(text).toContain("America/New_York");
    expect(text).not.toContain("return the FULL updated JSON");
    expect(text).toContain("had to GUESS about");
    // A question must never replace doing the work: the definition still comes.
    expect(text).toContain("still");
    expect(text).toContain("best definition alongside");
  });
});

describe("flow edit step patch prompt", () => {
  it("overrides the full-definition output rule and still documents the schema", () => {
    const text = flowEditPatchSystemInstruction();
    expect(text.startsWith(FLOW_COMPILE_SYSTEM_PROMPT)).toBe(true);
    expect(text).toContain("STEP PATCH OUTPUT");
    expect(text).toContain("Do not return the full automation");
    expect(text).toContain("patch.replace");
    expect(text).toContain("patch.clear");
    expect(text).toContain("send only the keys that change");
    expect(text).toContain("must still contain every additional trigger");
    expect(text).toContain("send both");
  });

  it("asks for a patch, the current definition, and the guesses", () => {
    const text = buildFlowEditPatchUserText({
      currentName: "Lead follow-up",
      currentDefinitionJson: '{"version":1}',
      instructions: "  use their first name  ",
      documents: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Price sheet", summary: "Prices." }]
    });
    expect(text).toContain('named "Lead follow-up"');
    expect(text).toContain('{"version":1}');
    expect(text).toContain("STEP PATCH");
    expect(text).toContain("do not echo the current definition");
    expect(text).toContain("Requested changes:\nuse their first name");
    expect(text).toContain("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(text).toContain("had to GUESS about");
    expect(text).toContain('"patch"');
    expect(text).toContain("BUSINESS TIMEZONE: (none on file)");
    expect(text).toContain("America/New_York");
  });

  it("names the business timezone on a step patch", () => {
    const text = buildFlowEditPatchUserText({
      currentName: "F",
      currentDefinitionJson: "{}",
      instructions: "add quiet hours",
      businessTimezone: "America/New_York"
    });
    expect(text.startsWith("BUSINESS TIMEZONE: America/New_York")).toBe(true);
  });

  it("renders the none-on-file sentinels when no lists are supplied", () => {
    const text = buildFlowEditPatchUserText({
      currentName: "F",
      currentDefinitionJson: "{}",
      instructions: "x"
    });
    expect(text).toContain("AVAILABLE DOCUMENTS: (none on file");
    expect(text).toContain("AVAILABLE AGENTS: (none saved");
    expect(text).toContain("AVAILABLE MAILBOXES: (none connected");
  });

  it("splits a patch envelope and refuses a bare definition", () => {
    expect(
      splitFlowEditPatch({
        patch: { replace: { s1: { id: "s1" } } },
        questions: ["  Which step?  ", "", 4, "   "]
      })
    ).toEqual({
      patch: { replace: { s1: { id: "s1" } } },
      questions: ["Which step?"]
    });
    expect(splitFlowEditPatch({ patch: { remove: [] } }).questions).toEqual([]);
    expect(splitFlowEditPatch({ patch: { remove: [] }, questions: "nope" }).questions).toEqual([]);
    // A full definition is the rebuild shape, not a successful patch.
    expect(splitFlowEditPatch({ version: 1, steps: [], questions: ["Which?"] })).toEqual({
      patch: null,
      questions: ["Which?"]
    });
    expect(splitFlowEditPatch({ patch: null, questions: ["Which?"] }).patch).toBeNull();
    expect(splitFlowEditPatch({ patch: ["s1"] }).patch).toBeNull();
    expect(splitFlowEditPatch(null)).toEqual({ patch: null, questions: [] });
    expect(splitFlowEditPatch([1]).patch).toBeNull();
    expect(splitFlowEditPatch("x").patch).toBeNull();
  });
});


describe("FLOW_COMPILE_SYSTEM_PROMPT named screenshots", () => {
  it("teaches named screenshots, attach order, missing-shot behavior, and owner-direct opt-in", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"screenshotName":"lead_info"');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"attachScreenshots":["lead_info","houses"]');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain('"attachScreenshots":"all"');
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain("capture order, max 3");
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain(
      "failed is simply absent; the text still goes out"
    );
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain(
      "keep-for-owner text stays text-only unless the step also sets"
    );
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain(
      '"ownerDirectAttachScreenshots":["lead_info","houses"]'
    );
  });

  it("teaches browser continueOnFailure as an opt-in skip before a required send", () => {
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain(
      'A browse_extract or browse_action may carry "continueOnFailure":true'
    );
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain(
      "portal login or page-layout failure records a skip and the run continues"
    );
    expect(FLOW_COMPILE_SYSTEM_PROMPT).toContain(
      "Leave it off when the step's result is required"
    );
  });
});
