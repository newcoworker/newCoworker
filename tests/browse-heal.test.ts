import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  actionWantedLabel,
  classifyControlMatch,
  controlsWithVisionHint,
  decideBrowseHeal,
  destructiveVerbs,
  isDestructiveLabel,
  normalizeLabel,
  expectedOutcomeNeedles,
  pageShowsExpected,
  visionEvidenceHolds
} from "../vps/aiflow-render/browse_heal.mjs";
import {
  performActions,
  readHealPageText,
  readInteractiveControls,
  recoverExpectText,
  tryHealFailedAction
} from "../vps/aiflow-render/actions.mjs";
import {
  browseHealHandoffSummary,
  browseHealLogMessage,
  healsFromRenderBody,
  ownerHealTarget,
  persistBrowseHeals,
  type BrowseHealReport
} from "../supabase/functions/_shared/ai_flows/browse_heal";

const serverSource = readFileSync(new URL("../vps/aiflow-render/server.mjs", import.meta.url), "utf8");

function report(partial: Partial<BrowseHealReport> = {}): BrowseHealReport {
  return {
    decision: "handoff",
    failure: "missing_control",
    reason: "no equivalent control is on the page",
    configuredTarget: "Accept",
    healedTarget: "",
    confidence: "none",
    destructive: false,
    applied: false,
    suggestionFrom: "",
    suggestionTo: "",
    controls: [],
    ...partial
  };
}

describe("browse heal decisions", () => {
  it("normalizes labels and names destructive verbs", () => {
    expect(normalizeLabel("  I Agree, Introduce Me! ")).toBe("i agree introduce me");
    expect(destructiveVerbs("I agree, introduce me")).toEqual(["introduce", "agree"]);
    expect(isDestructiveLabel("Continue")).toBe(false);
    expect(isDestructiveLabel("Accept referral")).toBe(true); // pragma: allowlist secret
    expect(actionWantedLabel(null)).toEqual({ label: "", mode: "none" });
    expect(actionWantedLabel({ kind: "click_role", target: "button", value: "Accept" })).toEqual({
      label: "Accept",
      mode: "synonym"
    });
    expect(actionWantedLabel({ kind: "click_role", target: "button" })).toEqual({
      label: "",
      mode: "none"
    });
    expect(actionWantedLabel({ kind: "fill_selector", target: "input[name=note]" })).toEqual({
      label: "",
      mode: "none"
    });
    expect(
      actionWantedLabel({
        kind: "click_selector",
        target: '[data-test="row"]:has-text("Ronald")'
      })
    ).toEqual({ label: "Ronald", mode: "exact" });
    expect(actionWantedLabel({ kind: "click_selector", target: "#submit" })).toEqual({
      label: "",
      mode: "none"
    });
    expect(actionWantedLabel({ kind: "click_text" })).toEqual({ label: "", mode: "none" });
  });

  it("treats a confirmation phrase already on the page as done", () => {
    expect(pageShowsExpected("", "You just accepted")).toBe(false);
    expect(pageShowsExpected("You just accepted", "")).toBe(false);
    expect(pageShowsExpected("You just accepted", "You just accepted a Clever referral")).toBe(true); // pragma: allowlist secret
    expect(pageShowsExpected("You just accepted", "Referral claimed. Here is the phone.")).toBe(true); // pragma: allowlist secret
    expect(pageShowsExpected("Update saved", "Referral claimed")).toBe(false);
    const filled = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "fill_selector", target: "input[name=note]" },
      pageText: "You just accepted",
      expectText: "You just accepted",
      controls: []
    });
    expect(filled.decision).toBe("handoff");
    const unlabeled = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_selector", target: "#claim" },
      pageText: "You just accepted",
      expectText: "You just accepted",
      controls: [{ role: "button", name: "Accept" }]
    });
    expect(unlabeled.decision).toBe("already_done");
    expect(expectedOutcomeNeedles("")).toEqual([]);
    expect(expectedOutcomeNeedles("You just accepted")).toContain("referral claimed");
    expect(expectedOutcomeNeedles("Saved locally")).toEqual(["saved locally"]);
    const decision = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_text", target: "Accept" },
      pageText: "Referral claimed",
      controls: [{ role: "button", name: "Accept" }],
      expectText: "You just accepted"
    });
    expect(decision.decision).toBe("already_done");
    expect(decision.applied).toBe(true); // pragma: allowlist secret
    expect(decision.healedTarget).toBe("");
  });

  it("clicks one equivalent navigation control and refuses an opposite or a new verb", () => {
    const healed = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_text", target: "Next" },
      pageText: "Step 2 of 3",
      controls: [
        { role: "button", name: "Continue" },
        { role: "button", name: "Continue" },
        { name: "" },
        null,
        { role: "link", name: "Back" }
      ]
    });
    expect(healed.decision).toBe("retry_control");
    expect(healed.healedTarget).toBe("Continue");
    expect(healed.confidence).toBe("synonym");
    expect(healed.destructive).toBe(false);

    const exact = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_text", target: "Accept" },
      controls: [
        { role: "button", name: "Accept referral" },
        { role: "button", name: "Accept" }
      ],
      pageText: "Choose one"
    });
    expect(exact.decision).toBe("retry_control");
    expect(exact.healedTarget).toBe("Accept");
    expect(exact.confidence).toBe("exact");
    expect(exact.destructive).toBe(true); // pragma: allowlist secret

    const blocked = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_text", target: "Accept" },
      controls: [{ role: "button", name: "Decline" }],
      pageText: "Still open"
    });
    expect(blocked.decision).toBe("handoff");
    expect(blocked.healedTarget).toBe("");

    const extraVerb = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_text", target: "Accept" },
      controls: [{ role: "button", name: "Accept and send introduction" }],
      pageText: "Still open"
    });
    expect(extraVerb.decision).toBe("handoff");
    expect(extraVerb.suggestionTo).toBe("Accept and send introduction");
    expect(classifyControlMatch("Accept", "Accept and send introduction", "synonym").kind).toBe(
      "suggestion"
    );
    expect(classifyControlMatch("Next", "Back", "synonym").kind).toBe("none");
    expect(classifyControlMatch("Next", "Continue", "exact").kind).toBe("none");
    expect(classifyControlMatch("", "Continue", "synonym").kind).toBe("none");
    expect(classifyControlMatch("Contact", "Contact details", "synonym").kind).toBe("click");
    expect(classifyControlMatch("Contact details", "Contact the office", "synonym").kind).toBe(
      "suggestion"
    );
    expect(classifyControlMatch("ok", "ok please", "synonym").kind).toBe("none");
    expect(classifyControlMatch("Accept", "Don't accept", "synonym").kind).toBe("suggestion");
    expect(classifyControlMatch("Accept", "Do not accept", "synonym").kind).toBe("suggestion");
    expect(classifyControlMatch("Continue", "Can't continue", "synonym").kind).toBe("suggestion");
    expect(classifyControlMatch("Continue", "Cannot continue", "synonym").kind).toBe("suggestion");
    expect(classifyControlMatch("Accept", "Never accept", "synonym").kind).toBe("suggestion");
    expect(classifyControlMatch("Do not accept", "Do not accept", "synonym").kind).toBe("click");
    expect(classifyControlMatch("Gordon Taylor", "Gordon Taylor details", "synonym").kind).toBe(
      "click"
    );
    expect(classifyControlMatch("Gordon Taylor", "Don't Gordon Taylor", "synonym").kind).toBe(
      "suggestion"
    );
    expect(classifyControlMatch("Try again", "You can try again", "synonym").kind).toBe("click");

    const negated = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_text", target: "Accept" },
      controls: [{ role: "button", name: "Don't accept" }],
      pageText: "Still open"
    });
    expect(negated.decision).toBe("handoff");
    expect(negated.healedTarget).toBe("");
    expect(negated.suggestionTo).toBe("Don't accept");
  });

  it("does not invent a click for a selector with no label, and stops after the budget", () => {
    const selector = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_selector", target: "#gone" },
      controls: [{ role: "button", name: "Continue" }],
      pageText: "page"
    });
    expect(selector.decision).toBe("handoff");
    expect(selector.reason).toContain("no label");

    const row = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_selector", target: '[data-test="row"]:has-text("Ronald")' },
      controls: [{ role: "button", name: "Ronald's notes" }],
      pageText: "list"
    });
    expect(row.decision).toBe("handoff");

    const spent = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_text", target: "Next" },
      controls: [{ role: "button", name: "Continue" }],
      healClicks: 2,
      pageText: "page"
    });
    expect(spent.decision).toBe("handoff");
    expect(spent.reason).toContain("budget");

    const loose = decideBrowseHeal({
      failure: "other",
      healClicks: Number.NaN,
      controls: "nope",
      pageText: "page"
    });
    expect(loose.decision).toBe("handoff");
    expect(loose.failure).toBe("missing_control");
  });

  it("on a missed confirmation, advances only with a safe navigation control", () => {
    const moved = decideBrowseHeal({
      failure: "expect_text",
      expectText: "You just accepted",
      actions: [
        { kind: "click_text", target: "Accept" },
        { kind: "click_text", target: "Next" },
        { kind: "fill_selector", target: "input" }
      ],
      controls: [
        { role: "button", name: "Claim" },
        { role: "button", name: "Continue" }
      ],
      pageText: "Lead is now reserved"
    });
    expect(moved.decision).toBe("retry_control");
    expect(moved.healedTarget).toBe("Continue");
    expect(moved.destructive).toBe(false);

    const earlier = decideBrowseHeal({
      failure: "expect_text",
      expectText: "You just accepted",
      actions: [
        { kind: "click_text", target: "Contact Details" },
        { kind: "click_text", target: "Next" }
      ],
      controls: [
        { role: "button", name: "Contact Details" },
        { role: "button", name: "Continue" }
      ],
      pageText: "Lead is now reserved"
    });
    expect(earlier.decision).toBe("retry_control");
    expect(earlier.healedTarget).toBe("Continue");

    const stuck = decideBrowseHeal({
      failure: "expect_text",
      expectText: "You just accepted",
      actions: [{ kind: "click_text", target: "Accept" }],
      controls: [{ role: "button", name: "Claim" }],
      pageText: "Lead is now reserved"
    });
    expect(stuck.decision).toBe("handoff");
    expect(stuck.healedTarget).toBe("");

    const hinted = decideBrowseHeal({
      failure: "expect_text",
      expectText: "Update saved",
      actions: [{ kind: "click_text", target: "Next" }],
      controls: [],
      pageText: "Nothing here",
      vision: { control: "Continue", evidence: "not on the page" }
    });
    expect(hinted.decision).toBe("retry_control");
    expect(hinted.healedTarget).toBe("Continue");
  });

  it("does not let a vision quote mark the step done", () => {
    expect(visionEvidenceHolds("hello", { evidence: "short" })).toBe(false);
    expect(visionEvidenceHolds("hello", null)).toBe(false);
    expect(visionEvidenceHolds("You just accepted", { evidence: "You just accepted" })).toBe(true); // pragma: allowlist secret
    expect(controlsWithVisionHint([{ role: "button", name: "Next" }], { control: "  " })).toHaveLength(
      1
    );
    expect(controlsWithVisionHint(null, { control: "Continue" })).toEqual([
      { role: "vision", name: "Continue" }
    ]);

    const quoted = decideBrowseHeal({
      failure: "expect_text",
      expectText: "You just accepted",
      pageText: "Referral claimed by the team",
      actions: [],
      vision: { evidence: "Referral claimed", control: "Decline" }
    });
    expect(quoted.decision).toBe("already_done");
    expect(quoted.confidence).toBe("exact");

    const unrelated = decideBrowseHeal({
      failure: "expect_text",
      expectText: "Update saved",
      pageText: "Referral claimed by the team",
      actions: [],
      vision: { evidence: "Referral claimed", control: "Decline" }
    });
    expect(unrelated.decision).toBe("handoff");

    const punctuation = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_text", target: "Next" },
      pageText: "!!!!!!!! still here",
      controls: [{ role: "button", name: "Decline" }],
      vision: { evidence: "!!!!!!!!", control: "Decline" }
    });
    expect(punctuation.decision).toBe("handoff");
    expect(punctuation.healedTarget).toBe("");
  });

  it("caps the control list it keeps", () => {
    const controls = Array.from({ length: 45 }, (_, i) => ({ role: "button", name: `Control ${i}` }));
    const decision = decideBrowseHeal({
      failure: "missing_control",
      action: { kind: "click_text", target: "Missing label" },
      controls,
      pageText: "page"
    });
    expect(decision.controls).toHaveLength(12);
    expect(decision.decision).toBe("handoff");
  });
});

function healPage(opts: {
  text: string | string[];
  controls: { role: string; name: string }[];
  onClick?: (name: string) => void;
  clickError?: Error;
}) {
  const texts = Array.isArray(opts.text) ? [...opts.text] : [opts.text];
  let clicks = 0;
  const chainFor = (name: string | undefined) => {
    const chain = {
      or() {
        return chain;
      },
      and() {
        return chain;
      },
      first() {
        return chain;
      },
      count: async () => 1,
      click: async () => {
        clicks += 1;
        if (opts.clickError && clicks === 1) throw opts.clickError;
        if (!opts.clickError && name !== "Continue") {
          throw new Error("no matching control on the page");
        }
        opts.onClick?.(name ?? "");
      },
      waitFor: async () => {
        throw new Error("waiting for locator to be visible");
      }
    };
    return chain;
  };
  const page = {
    url: () => "https://portal.example.com/lead/1",
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    getByText: () => chainFor(undefined),
    getByPlaceholder: () => chainFor(undefined),
    getByRole: (_role: string, query?: { name?: string }) => chainFor(query?.name),
    locator: () => chainFor(undefined),
    evaluate: async (fn: unknown) => {
      const src = String(fn);
      if (src.includes("HEAL_CONTROLS")) return opts.controls;
      if (src.includes("HEAL_TEXT")) return texts.length > 1 ? texts.shift() : texts[0];
      return { overlays: [] };
    }
  };
  return { page, clicks: () => clicks };
}

describe("browse heal inside the render session", () => {
  it("reads controls and text, and treats a bad read as empty", async () => {
    const good = healPage({ text: "Hello page", controls: [{ role: "button", name: "Next" }] });
    await expect(readHealPageText(good.page)).resolves.toBe("Hello page");
    await expect(readInteractiveControls(good.page)).resolves.toEqual([
      { role: "button", name: "Next" }
    ]);
    const broken = {
      evaluate: async () => {
        throw new Error("page gone");
      }
    };
    await expect(readHealPageText(broken)).resolves.toBe("");
    await expect(readInteractiveControls(broken)).resolves.toEqual([]);
    await expect(readInteractiveControls({ evaluate: async () => "nope" })).resolves.toEqual([]);
    await expect(
      readInteractiveControls({
        evaluate: async () => [{ role: "link", name: "  Save  " }, { name: "  " }, null]
      })
    ).resolves.toEqual([{ role: "link", name: "Save" }]);
    await expect(readHealPageText({ evaluate: async () => 12 })).resolves.toBe("");
  });

  it("continues a missed Next click as Continue", async () => {
    const clicked: string[] = [];
    const { page } = healPage({
      text: "Step 2",
      controls: [{ role: "button", name: "Continue" }],
      onClick: (name) => clicked.push(name)
    });
    const healed = await tryHealFailedAction(
      page,
      { kind: "click_text", target: "Next" },
      new Error("no matching control on the page"),
      { expectText: "You just accepted" }
    );
    expect(healed.recovered).toBe(true); // pragma: allowlist secret
    expect(healed.clicked).toBe(true); // pragma: allowlist secret
    expect(healed.report?.decision).toBe("retried");
    expect(healed.report?.applied).toBe(true); // pragma: allowlist secret
    expect(clicked).toEqual(["Continue"]);
  });

  it("does not click when the outcome is already on the page", async () => {
    const { page, clicks } = healPage({
      text: "Referral claimed",
      controls: [{ role: "button", name: "Accept" }]
    });
    const healed = await tryHealFailedAction(
      page,
      { kind: "click_text", target: "Accept" },
      new Error("locator.click: Timeout 10000ms exceeded."),
      { expectText: "You just accepted" }
    );
    expect(healed.recovered).toBe(true); // pragma: allowlist secret
    expect(healed.clicked).toBe(false);
    expect(healed.report?.decision).toBe("already_done");
    expect(clicks()).toBe(0);
  });

  it("hands off when the equivalent control will not click, and ignores other errors", async () => {
    const { page } = healPage({
      text: "Still open",
      controls: [{ role: "button", name: "Continue" }],
      clickError: new Error("covered")
    });
    const healed = await tryHealFailedAction(
      page,
      { kind: "click_text", target: "Next" },
      new Error("no matching control on the page")
    );
    expect(healed.recovered).toBe(false);
    expect(healed.report?.decision).toBe("handoff");
    expect(healed.report?.reason).toContain("did not accept the click");

    const ignored = await tryHealFailedAction(
      page,
      { kind: "click_text", target: "Next" },
      new Error("claim still in progress")
    );
    expect(ignored.report).toBeNull();
    expect(ignored.recovered).toBe(false);

    const { page: timed, clicks } = healPage({
      text: "Still open",
      controls: [{ role: "button", name: "Accept" }]
    });
    const repeated = await tryHealFailedAction(
      timed,
      { kind: "click_text", target: "Accept" },
      new Error("locator.click: Timeout 10000ms exceeded.")
    );
    expect(repeated.recovered).toBe(false);
    expect(repeated.clicked).toBe(false);
    expect(repeated.report?.reason).toContain("may already have landed");
    expect(clicks()).toBe(0);

    const { page: rolePage, clicks: roleClicks } = healPage({
      text: "Step 2",
      controls: [{ role: "button", name: "Continue" }]
    });
    const roleMiss = await tryHealFailedAction(
      rolePage,
      { kind: "click_role", target: "button", value: "Next" },
      new Error("locator.click: Timeout 10000ms exceeded.\nwaiting for locator('button')")
    );
    expect(roleMiss.recovered).toBe(true); // pragma: allowlist secret
    expect(roleMiss.clicked).toBe(true); // pragma: allowlist secret
    expect(roleClicks()).toBe(1);

    const { page: started, clicks: startedClicks } = healPage({
      text: "Still open",
      controls: [{ role: "button", name: "Accept" }]
    });
    const startedClick = await tryHealFailedAction(
      started,
      { kind: "click_selector", target: 'button:has-text("Accept")' },
      new Error("locator.click: Timeout 10000ms exceeded. attempting click action")
    );
    expect(startedClick.clicked).toBe(false);
    expect(startedClick.report?.reason).toContain("may already have landed");
    expect(startedClicks()).toBe(0);
  });

  it("recovers a missed confirmation by clicking Continue, then re-reads the page", async () => {
    const { page } = healPage({
      text: ["Lead is now reserved", "You just accepted your referral"],
      controls: [{ role: "button", name: "Continue" }]
    });
    const recovered = await recoverExpectText(page, {
      expectText: "You just accepted",
      actions: [{ kind: "click_text", target: "Next" }],
      healClicks: 0
    });
    expect(recovered.ok).toBe(true); // pragma: allowlist secret
    expect(recovered.report?.decision).toBe("retried");

    const stuck = healPage({
      text: "Lead is now reserved",
      controls: [{ role: "button", name: "Continue" }]
    });
    const failed = await recoverExpectText(stuck.page, {
      expectText: "You just accepted",
      actions: [{ kind: "click_text", target: "Next" }]
    });
    expect(failed.ok).toBe(false);
    expect(failed.report?.decision).toBe("handoff");
    expect(failed.report?.applied).toBe(true); // pragma: allowlist secret

    const refused = healPage({
      text: "Lead is now reserved",
      controls: [{ role: "button", name: "Continue" }],
      clickError: new Error("intercepted")
    });
    const blocked = await recoverExpectText(refused.page, {
      expectText: "You just accepted",
      actions: [{ kind: "click_text", target: "Next" }]
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.report?.reason).toContain("did not accept the click");

    const synonym = healPage({
      text: ["Lead is now reserved", "Referral claimed. Here is the phone."],
      controls: [{ role: "button", name: "Continue" }]
    });
    let needles: string[] = [];
    (synonym.page as { waitForFunction?: unknown }).waitForFunction = async (
      fn: (list: string[]) => boolean,
      arg: string[]
    ) => {
      needles = arg;
      const previous = (globalThis as { document?: unknown }).document;
      (globalThis as { document?: unknown }).document = {
        body: { innerText: "Referral-claimed! Here is the phone." }
      };
      try {
        if (!fn(arg)) throw new Error("timeout");
      } finally {
        (globalThis as { document?: unknown }).document = previous;
      }
    };
    const synonymResult = await recoverExpectText(synonym.page, {
      expectText: "You just accepted",
      actions: [{ kind: "click_text", target: "Next" }]
    });
    expect(synonymResult.ok).toBe(true); // pragma: allowlist secret
    expect(needles).toContain("referral claimed");
  });

  it("counts a healed click as a completed action inside performActions", async () => {
    const { page } = healPage({
      text: "Step 2",
      controls: [{ role: "button", name: "Continue" }]
    });
    const acted = await performActions(page, [{ kind: "click_text", target: "Next", value: "" }]);
    expect(acted.completed).toBe(1);
    expect(acted.error).toBeUndefined();
    expect(acted.heals?.[0]?.decision).toBe("retried");
    expect(acted.heals?.[0]?.healedTarget).toBe("Continue");
  });
});

describe("the render service keeps snapshots click-free", () => {
  it("answers a snapshot before any action, and heals a missed expect_text in the session", () => {
    const snapshotStart = serverSource.indexOf("async function respondWithSnapshot");
    const snapshotBody = serverSource.slice(snapshotStart, snapshotStart + 600);
    expect(snapshotBody).toContain("readInteractiveControls");
    expect(snapshotBody).not.toContain("performActions");
    expect(serverSource).toContain("if (snapshotOnly) return await respondWithSnapshot(page, res);");
    const actionStart = serverSource.indexOf("async function respondWithActions");
    const actionBody = serverSource.slice(actionStart, serverSource.indexOf("POST /pdf", actionStart));
    const expectAt = actionBody.indexOf("recoverExpectText");
    const failAt = actionBody.indexOf('expect_text "');
    expect(expectAt).toBeGreaterThan(-1);
    expect(failAt).toBeGreaterThan(expectAt);
    expect(actionBody).toContain("heals: acted.heals");
  });
});

describe("worker heal telemetry", () => {
  it("parses render reports and drops malformed ones", () => {
    expect(healsFromRenderBody(null)).toEqual([]);
    expect(healsFromRenderBody("x")).toEqual([]);
    expect(healsFromRenderBody({})).toEqual([]);
    expect(healsFromRenderBody({ heals: "nope" })).toEqual([]);
    const controls = [
      null,
      { name: "  " },
      { role: "", name: "Save" },
      ...Array.from({ length: 12 }, (_, i) => ({ role: "button", name: `Save ${i}` }))
    ];
    const parsed = healsFromRenderBody({
      heals: [
        null,
        { decision: "nope", failure: "missing_control" },
        { decision: "retried", failure: "nope" },
        {
          decision: "retried",
          failure: "missing_control",
          reason: "continued",
          configuredTarget: 12,
          healedTarget: "Continue",
          confidence: "exact",
          destructive: "yes",
          applied: 1,
          controls
        },
        {
          decision: "already_done",
          failure: "expect_text",
          controls: "nope"
        },
        ...Array.from({ length: 6 }, () => ({
          decision: "handoff",
          failure: "expect_text"
        }))
      ]
    });
    expect(parsed).toHaveLength(6);
    expect(parsed[0]?.confidence).toBe("exact");
    expect(parsed[1]?.confidence).toBe("none");
    expect(parsed[0]?.destructive).toBe(false);
    expect(parsed[0]?.applied).toBe(false);
    expect(parsed[0]?.configuredTarget).toBe("");
    expect(parsed[0]?.controls).toHaveLength(12);
    expect(parsed[0]?.controls[0]?.role).toBe("button");
    expect(parsed[1]?.controls).toEqual([]);
  });

  it("keeps selectors out of the sentence a person sees", () => {
    expect(ownerHealTarget("")).toBe("a portal control");
    expect(ownerHealTarget("x".repeat(81))).toBe("a portal control");
    expect(ownerHealTarget("[data-test=row]")).toBe("a portal control");
    expect(ownerHealTarget("Accept")).toBe("Accept");
    const withSuggestion = browseHealHandoffSummary(
      report({
        suggestionTo: "Accept and send",
        controls: [
          { role: "button", name: "Decline" },
          { role: "button", name: "Decline" },
          { role: "button", name: "[data-test=x]" },
          { role: "button", name: "" }
        ]
      })
    );
    expect(withSuggestion).toContain('no longer has "Accept"');
    expect(withSuggestion).toContain('possible replacement is "Accept and send"');
    expect(withSuggestion).toContain("Visible controls: Decline");
    expect(withSuggestion).not.toContain("data-test");
    const plain = browseHealHandoffSummary(report({ suggestionTo: "[data-test=send]" }));
    expect(plain).not.toContain("possible replacement");
    expect(browseHealLogMessage(report({ decision: "already_done", reason: "" }))).toContain(
      "already done"
    );
    expect(browseHealLogMessage(report({ decision: "already_done", reason: "shown" }))).toContain(
      "shown"
    );
    expect(browseHealLogMessage(report({ decision: "retried", healedTarget: "" }))).toContain(
      "a portal control"
    );
    expect(browseHealLogMessage(report())).toContain("needs a person");
  });

  it("stores heals and notifies only for a requested handoff", async () => {
    const errors: unknown[][] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args);
    });
    const rows: { table: string; row: Record<string, unknown> }[] = [];
    function db(opts: { event?: "error" | "throw"; note?: "error" | "throw" }) {
      return {
        from(table: string) {
          return {
            insert: async (row: Record<string, unknown>) => {
              if (table === "browse_heal_events" && opts.event === "throw") throw new Error("db down");
              if (table === "notifications" && opts.note === "throw") throw new Error("note down");
              rows.push({ table, row });
              if (table === "browse_heal_events" && opts.event === "error") {
                return { error: { message: "event insert failed" } };
              }
              if (table === "notifications" && opts.note === "error") {
                return { error: { message: "note insert failed" } };
              }
              return { error: null };
            }
          };
        }
      };
    }
    const base = {
      businessId: "biz-1",
      flowId: "flow-1",
      runId: "run-1",
      stepId: "accept"
    };
    await persistBrowseHeals(db({}), { ...base, heals: [report()], testMode: true, notifyHandoff: true }); // pragma: allowlist secret
    await persistBrowseHeals(db({}), { ...base, businessId: "", heals: [report()] });
    await persistBrowseHeals(db({}), { ...base, heals: [] });
    expect(rows).toHaveLength(0);

    await persistBrowseHeals(db({}), {
      ...base,
      heals: [report({ decision: "already_done", applied: true, reason: "shown" })], // pragma: allowlist secret
      notifyHandoff: false
    });
    expect(rows.some((row) => row.table === "browse_heal_events")).toBe(true); // pragma: allowlist secret
    expect(rows.some((row) => row.table === "notifications")).toBe(false);

    rows.length = 0;
    await persistBrowseHeals(db({}), {
      ...base,
      heals: [report({ decision: "retried", healedTarget: "Continue", applied: true })], // pragma: allowlist secret
      notifyHandoff: true // pragma: allowlist secret
    });
    expect(rows.some((row) => row.table === "notifications")).toBe(false);

    rows.length = 0;
    await persistBrowseHeals(db({}), {
      ...base,
      heals: [report({ suggestionTo: "View contact" })],
      notifyHandoff: true // pragma: allowlist secret
    });
    expect(rows.some((row) => row.table === "notifications" && row.row.summary)).toBe(true); // pragma: allowlist secret

    rows.length = 0;
    await persistBrowseHeals(db({ event: "error", note: "error" }), {
      ...base,
      heals: [
        report({ decision: "retried", healedTarget: "Continue" }),
        report({ suggestionTo: "View contact" })
      ],
      notifyHandoff: true // pragma: allowlist secret
    });
    expect(rows.some((row) => row.table === "notifications")).toBe(true); // pragma: allowlist secret
    expect(errors.some((line) => String(line[0]).includes("browse_heal_events"))).toBe(true); // pragma: allowlist secret
    expect(errors.some((line) => String(line[0]).includes("handoff notification"))).toBe(true); // pragma: allowlist secret

    await persistBrowseHeals(db({ event: "throw", note: "throw" }), {
      ...base,
      heals: [report()],
      notifyHandoff: true // pragma: allowlist secret
    });
    expect(errors.some((line) => line.some((part) => String(part).includes("db down")))).toBe(true); // pragma: allowlist secret
    expect(errors.some((line) => line.some((part) => String(part).includes("note down")))).toBe(true); // pragma: allowlist secret
    spy.mockRestore();
  });
});
