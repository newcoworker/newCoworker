/**
 * browse_action already_satisfied must still read fields off the page it holds.
 *
 * Dec 19 2026, Amy Laidlaw "Clever Lead - Accept" run
 * a1424dd2-855f-4f45-8ab7-2f3478ba6f26: step 2 (browse_action "accept") failed
 * a click on a page that already showed "You just accepted a Clever referral"
 * and the full seller contact card. continueWhenText matched, so the worker
 * skipped the step as already_satisfied and returned without extracting
 * action.fields. Step 3 (browse_extract "read_details", fillOnlyEmpty,
 * failWhenBlank) reloaded the invitation URL, which no longer showed the
 * contact card, got blanks, and failed the run.
 *
 * already_done (skipWhenText) and missing_control_continue are not that
 * post-action page, so they must not extract.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { blankDetailsFailure } from "../supabase/functions/_shared/ai_flows/blank_details";
import { htmlToText } from "../supabase/functions/_shared/ai_flows/engine";
import {
  browseActionSkipShouldExtractFields,
  classifyBrowseActionFailure,
  mergeBrowseActionExtractedFields
} from "../supabase/functions/_shared/ai_flows/page_markers";
import { mergeExtractedValue } from "../supabase/functions/_shared/ai_flows/referral_identity";

const FAIL_WHEN_BLANK = ["lead_name", "lead_phone", "lead_email", "lead_address"];

const ACCEPT_FIELDS = [
  { name: "lead_name" },
  { name: "lead_phone" },
  { name: "lead_email" },
  { name: "lead_address" },
  { name: "price" }
];

/** Failure-page HTML shaped like the Clever claimed screen, fake contact values. */
const CLAIMED_CARD_HTML = `
  <h1>You just accepted a Clever referral</h1>
  <section>
    <p>Jane Roe</p>
    <p>Phone: (602) 555-0142</p>
    <p>Email: jane.roe@example.com</p>
    <p>Address: 1 Main St, Phoenix, AZ 85016</p>
    <p>Home value: $425,000</p>
  </section>
`;

const CLAIMED_ELSEWHERE_HTML =
  "<p>This referral has already been claimed by another agent.</p>";

const MISSING_CONTROL_HTML = "<p>Referrals</p>";

const MODEL_READ = {
  lead_name: "Jane Roe",
  lead_phone: "(602) 555-0142",
  lead_email: "jane.roe@example.com",
  lead_address: "1 Main St, Phoenix, AZ 85016",
  price: "$425,000"
};

function fillOnlyEmptyReload(
  vars: Record<string, string>,
  blankReload: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = { ...vars };
  for (const name of FAIL_WHEN_BLANK) {
    out[name] = mergeExtractedValue(name, vars[name], blankReload[name] ?? "", true); // pragma: allowlist secret
  }
  return out;
}

describe("browseActionSkipShouldExtractFields", () => {
  const pageText = htmlToText(CLAIMED_CARD_HTML);

  it("extracts on already_satisfied when the step asked for fields and the page is in hand", () => {
    expect(
      classifyBrowseActionFailure([CLAIMED_CARD_HTML], "click_text Next: Timeout 10000ms exceeded", {
        continueWhenText: "you just accepted"
      })
    ).toBe("continue_run");
    expect(browseActionSkipShouldExtractFields("continue_run", ACCEPT_FIELDS, pageText)).toBe(true); // pragma: allowlist secret
  });

  it("does not extract on already_done or missing_control_continue", () => {
    expect(
      classifyBrowseActionFailure([CLAIMED_ELSEWHERE_HTML], "click_text Accept: Timeout", {
        skipWhenText: "already been claimed",
        continueWhenText: "you just accepted"
      })
    ).toBe("end_run");
    expect(browseActionSkipShouldExtractFields("end_run", ACCEPT_FIELDS, pageText)).toBe(false);

    expect(
      classifyBrowseActionFailure(
        [MISSING_CONTROL_HTML],
        'click_text "Call me again": no matching control on the page',
        { continueWhenMissingControl: true } // pragma: allowlist secret
      )
    ).toBe("missing_control_continue");
    expect(
      browseActionSkipShouldExtractFields("missing_control_continue", ACCEPT_FIELDS, pageText)
    ).toBe(false);
  });

  it("does not extract when the step asked for no fields, or the page text is missing", () => {
    expect(browseActionSkipShouldExtractFields("continue_run", [], pageText)).toBe(false);
    expect(browseActionSkipShouldExtractFields("continue_run", undefined, pageText)).toBe(false);
    expect(browseActionSkipShouldExtractFields("continue_run", ACCEPT_FIELDS, "")).toBe(false);
    expect(browseActionSkipShouldExtractFields("continue_run", ACCEPT_FIELDS, "   ")).toBe(false);
    expect(browseActionSkipShouldExtractFields("continue_run", ACCEPT_FIELDS, null)).toBe(false);
    expect(browseActionSkipShouldExtractFields("none", ACCEPT_FIELDS, pageText)).toBe(false);
  });
});

describe("already_satisfied field extraction feeds the fillOnlyEmpty fallback", () => {
  it("writes the contact card into vars so a blank reload does not trip failWhenBlank", () => {
    const pageText = htmlToText(CLAIMED_CARD_HTML);
    expect(pageText.toLowerCase()).toContain("you just accepted");
    expect(browseActionSkipShouldExtractFields("continue_run", ACCEPT_FIELDS, pageText)).toBe(true); // pragma: allowlist secret

    const scopeVars: Record<string, string> = {};
    const extracted = mergeBrowseActionExtractedFields(
      ACCEPT_FIELDS,
      MODEL_READ,
      pageText,
      scopeVars
    );
    Object.assign(scopeVars, extracted);

    expect(scopeVars.lead_name).toBe("Jane Roe");
    expect(scopeVars.lead_phone).toBe("+16025550142");
    expect(scopeVars.lead_email).toBe("jane.roe@example.com");
    expect(scopeVars.lead_address).toBe("1 Main St, Phoenix, AZ 85016");
    expect(extracted.lead_name).toBe("Jane Roe");
    expect(extracted.lead_phone).toBe("+16025550142");

    const afterReload = fillOnlyEmptyReload(scopeVars, {
      lead_name: "",
      lead_phone: "none",
      lead_email: "",
      lead_address: ""
    });
    expect(afterReload.lead_name).toBe("Jane Roe");
    expect(afterReload.lead_phone).toBe("+16025550142");
    expect(blankDetailsFailure(FAIL_WHEN_BLANK, afterReload, "browse_extract")).toBeNull();
  });

  it("fills an empty phone from the page text the same way browse_action does", () => {
    const pageText = htmlToText(CLAIMED_CARD_HTML);
    const extracted = mergeBrowseActionExtractedFields(
      [{ name: "lead_phone" }],
      { lead_phone: "" },
      pageText,
      {}
    );
    expect(extracted.lead_phone).toBe("+16025550142");
  });

  it("treats a missing model value as empty and keeps a prior contact value", () => {
    const extracted = mergeBrowseActionExtractedFields(
      [{ name: "lead_email" }, { name: "price" }],
      {},
      "no contact on this screen",
      { lead_email: "jane.roe@example.com" }
    );
    expect(extracted.lead_email).toBe("jane.roe@example.com");
    expect(extracted.price).toBe("");
  });

  it("without the already_satisfied extract, the blank reload fails the run", () => {
    const afterReload = fillOnlyEmptyReload(
      {},
      { lead_name: "", lead_phone: "", lead_email: "", lead_address: "" }
    );
    expect(blankDetailsFailure(FAIL_WHEN_BLANK, afterReload, "browse_extract")).toMatch(
      /^browse_extract: /
    );
  });
});

describe("worker wiring: already_satisfied extracts, already_done and missing do not", () => {
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
  const fnStart = worker.indexOf("async function browseActionStepAttempt(");
  const fnBody = worker.slice(fnStart, worker.indexOf("\nasync function ", fnStart + 10));
  const skipStart = fnBody.indexOf('if (actionVerdict !== "none")');
  const skipBlock = fnBody.slice(skipStart, fnBody.indexOf("A control that", skipStart));

  it("keeps the already_satisfied log and skipped metadata", () => {
    expect(fnStart).toBeGreaterThan(-1);
    expect(skipStart).toBeGreaterThan(-1);
    expect(skipBlock).toContain("ai_flow_browse_action_already_satisfied");
    expect(skipBlock).toContain('skipped: ending ? "already_done" : missing ? "missing_control" : "already_satisfied"');
  });

  it("extracts fields only on the continue_run already_satisfied path", () => {
    expect(skipBlock).toContain("browseActionSkipShouldExtractFields(");
    expect(skipBlock).toContain("extractFieldsOrRecover(");
    expect(skipBlock).toContain("mergeBrowseActionExtractedFields(");
    const extractAt = skipBlock.indexOf("browseActionSkipShouldExtractFields(");
    const recoverAt = skipBlock.indexOf("extractFieldsOrRecover(");
    expect(recoverAt).toBeGreaterThan(extractAt);
    // ending / missing must not share that extract call: the helper itself
    // returns false for those verdicts, and the worker gates on it.
    expect(skipBlock).toContain("already_done");
    expect(skipBlock).toContain("missing_control");
  });

  it("returns extracted vars alongside skipped already_satisfied", () => {
    expect(skipBlock).toContain("vars:");
    const returnAt = skipBlock.lastIndexOf("return {");
    const ret = skipBlock.slice(returnAt);
    expect(ret).toContain("already_satisfied");
    expect(ret).toContain("vars");
  });

  it("does not retry the accept click when already_satisfied extraction throws", () => {
    // A thrown error re-queues the step. On Clever the retry opens the
    // already-claimed page, skipWhenText ends the run, and the contact card
    // from the first attempt is gone. Retry the extract on the held page,
    // then fail the step instead of throwing.
    const recoverAt = skipBlock.indexOf("extractFieldsOrRecover(");
    expect(recoverAt).toBeGreaterThan(-1);
    const extractCatch = skipBlock.slice(recoverAt, skipBlock.indexOf("mergeBrowseActionExtractedFields(", recoverAt));
    expect(extractCatch).toContain("SpendCapError");
    expect(extractCatch).not.toContain("throw e");
    expect(extractCatch).toContain('kind: "fail"');
  });

  it("remembers a referral id from the requested URL when the failure body has no finalUrl", () => {
    expect(skipBlock).toContain("heldFinalUrl");
    expect(skipBlock).toContain("let heldFinalUrl = safe");
    expect(skipBlock).toContain("heldFinalUrl = rec.finalUrl");
    const rememberAt = skipBlock.indexOf("rememberReferralId(");
    expect(rememberAt).toBeGreaterThan(-1);
    expect(skipBlock.slice(rememberAt, rememberAt + 80)).toContain("heldFinalUrl");
  });
});

describe("action_failed carries the page URL for already_satisfied extraction", () => {
  it("returns finalUrl on the credentialed action_failed body", () => {
    const server = readFileSync("vps/aiflow-render/server.mjs", "utf8");
    const start = server.indexOf("async function respondWithActions(");
    const body = server.slice(start, server.indexOf("POST /pdf", start));
    const failAt = body.indexOf('error: "action_failed"');
    expect(failAt).toBeGreaterThan(-1);
    const failReturn = body.slice(failAt, body.indexOf("Return the post-action page", failAt));
    expect(failReturn).toContain("finalUrl: page.url()");
  });
});
