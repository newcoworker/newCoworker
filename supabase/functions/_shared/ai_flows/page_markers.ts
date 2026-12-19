import {
  postProcessExtractedField,
  type PhoneExtractionOpts
} from "./engine.ts";
import { mergeExtractedValue } from "./referral_identity.ts";

/**
 * The two "the page tells us we are done here" guards a browse step can carry,
 * and the rule for choosing between them.
 *
 * Both are owner-authored marker strings matched case-insensitively against the
 * page the worker is holding. They differ in what they conclude about the REST
 * of the run, which is the whole point of having two:
 *
 *   skipWhenText      "there is nothing left to do ANYWHERE."
 *                     The run ENDS: step "skipped", run "done".
 *                     e.g. a lead another agent already claimed. Continuing
 *                     would file and text a lead that is not ours.
 *
 *   continueWhenText  "THIS STEP's goal is already met, later steps still
 *                     matter." The step is recorded "skipped" and the run
 *                     CARRIES ON.
 *                     e.g. a portal accept wizard that finished, leaving the
 *                     lead accepted, while its last click timed out on a button
 *                     that had gone inert. Ending there loses the filing, the
 *                     owner email and the teammate hand-off for a lead we now
 *                     own (Amy / Clever, Aug 4 2026).
 *
 * PRECEDENCE: skipWhenText is checked FIRST and wins when both match. The two
 * markers can legitimately both be set on one step, and if a page somehow
 * satisfies both, the safe reading is the one that does LESS. Doing too little
 * costs a lead that a human can still pick up; doing too much means texting a
 * stranger's lead on their behalf.
 *
 * Callers pass whichever page text they hold, and it differs by step type on
 * purpose:
 *   - browse_action matches the FAILURE page only. There is nothing to decide
 *     until an action has failed, and a marker present only on the pre-action
 *     page must not excuse a step that then failed for an unrelated reason.
 *   - browse_extract matches the successfully fetched page, both its visible
 *     text and its raw HTML, because the decision happens before extraction.
 */

/** What the page's markers say to do with the rest of the run. */
export type PageMarkerVerdict = "none" | "end_run" | "continue_run";

/**
 * What a failed browse_action should do with the rest of the run.
 *
 * Page markers still win: if the failure page already proves the step is done
 * (`skipWhenText` / `continueWhenText`), that verdict is the one to follow.
 * `missing_control_continue` is the leftover case: the click waited for the
 * control (CLICK_TEXT_APPEAR_MS) and the page still has no matching button,
 * AND the author opted into `continueWhenMissingControl`. That is a gone
 * control, not a late one. The step is skipped and the run carries on.
 */
export type BrowseActionFailureVerdict = PageMarkerVerdict | "missing_control_continue";

/**
 * Exact phrase `vps/aiflow-render/actions.mjs` throws when `click_text` finds
 * nothing after the appear wait. Matched as a substring of the worker's
 * condensed error, which prefixes the kind/target and may append render
 * diagnostics (HomeLight's usual `_ssgManifest.js` 404s).
 */
export const MISSING_CONTROL_ERROR_NEEDLE = "no matching control on the page";

/** Value written to `missingControlSaveAs` when the missing-control path fires. */
export const MISSING_CONTROL_VAR_VALUE = "missing";

/** True when this browse_action error is a click_text miss after the appear wait. */
export function isMissingControlError(error: string): boolean {
  return error.toLowerCase().includes(MISSING_CONTROL_ERROR_NEEDLE);
}

/** Case-insensitive substring match across every page source the caller holds. */
function anySourceContains(sources: (string | null | undefined)[], marker: string): boolean {
  const needle = marker.toLowerCase();
  return sources.some((s) => typeof s === "string" && s.toLowerCase().includes(needle));
}

/**
 * One already-done marker value: a single phrase, or an array of 1 to 5
 * phrases. Any one phrase matching counts; order does not change the verdict.
 */
export type PageMarkerValue = string | string[];

/** The trimmed, non-blank phrases a marker value carries. */
export function markerPhrases(value: PageMarkerValue | undefined): string[] {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * Trim a marker value, dropping blank phrases; undefined when nothing is
 * left. Preserves the author's shape: a string stays a string, an array stays
 * an array.
 */
export function normalizeMarkerValue(
  value: PageMarkerValue | undefined
): PageMarkerValue | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    const phrases = markerPhrases(value);
    return phrases.length > 0 ? phrases : undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** The first phrase of a marker value that matches a page source, if any. */
export function firstMatchingMarker(
  sources: (string | null | undefined)[],
  value: PageMarkerValue | undefined
): string | undefined {
  return markerPhrases(value).find((phrase) => anySourceContains(sources, phrase));
}

/**
 * Decide whether a browse step's page markers fire, and which one.
 *
 * A blank or whitespace-only marker never matches: it would otherwise match
 * every page (`"".includes()` is always true) and silently end or short-circuit
 * every run the step touches. The schema already rejects empty strings, so this
 * is defence for hand-built planner input rather than for authored flows.
 */
export function classifyPageMarkers(
  sources: (string | null | undefined)[],
  markers: { skipWhenText?: PageMarkerValue; continueWhenText?: PageMarkerValue }
): PageMarkerVerdict {
  if (markerPhrases(markers.skipWhenText).some((phrase) => anySourceContains(sources, phrase))) {
    return "end_run";
  }
  if (
    markerPhrases(markers.continueWhenText).some((phrase) => anySourceContains(sources, phrase))
  ) {
    return "continue_run";
  }
  return "none";
}

/**
 * Classify a failed browse_action. Page-marker guards run first (same
 * precedence as classifyPageMarkers). If they do not fire and the author
 * opted into continueWhenMissingControl, a "no matching control" error
 * continues the run instead of dead-lettering it.
 */
/** One page phrase that overwrites extracted vars. The page wins over the model. */
export type ForceWhenTextRule = {
  contains: string;
  set: Record<string, string>;
};

/**
 * Overwrite extracted vars when the page still shows a phrase the model is
 * not allowed to talk past.
 *
 * HomeLight, 2026-09-23, Ron G. The claim button "Call me to claim referral"
 * was still on the page after a swallowed click. The model answered "Call me
 * again" (an example of a SUCCESSFUL claim in the field prompt), so the retry
 * that keys on "NOT CONFIRMED" never ran, and the team was told the referral
 * had been claimed. A substring of the page is not a judgment.
 *
 * Rules apply in order. A blank phrase never matches. Later rules overwrite
 * earlier ones on the same var.
 */
export function applyForceWhenText(
  sources: (string | null | undefined)[],
  rules: readonly ForceWhenTextRule[] | undefined,
  values: Record<string, string>
): { values: Record<string, string>; applied: string[] } {
  const out = { ...values };
  const applied: string[] = [];
  for (const rule of rules ?? []) {
    const needle = rule.contains.trim();
    if (!needle || !anySourceContains(sources, needle)) continue;
    for (const [key, value] of Object.entries(rule.set)) out[key] = value;
    applied.push(needle);
  }
  return { values: out, applied };
}

export function classifyBrowseActionFailure(
  sources: (string | null | undefined)[],
  error: string,
  markers: {
    skipWhenText?: PageMarkerValue;
    continueWhenText?: PageMarkerValue;
    continueWhenMissingControl?: boolean;
  }
): BrowseActionFailureVerdict {
  const page = classifyPageMarkers(sources, markers);
  if (page !== "none") return page;
  if (markers.continueWhenMissingControl === true && isMissingControlError(error)) {
    return "missing_control_continue";
  }
  return "none";
}

/**
 * already_satisfied (`continue_run`) means the failure page is already the
 * desired post-action state, so a browse_action that asked for fields should
 * still read them off the page it is holding. `end_run` (already_done) and
 * `missing_control_continue` are not that state: the contact card is not
 * supposed to be there, and extracting would invent a lead from the wrong
 * screen.
 *
 * Dec 19 2026, Amy Laidlaw Clever Lead - Accept run a1424dd2: the accept
 * click failed on a page that already showed "You just accepted a Clever
 * referral" and the seller contact card. Skipping without extracting left
 * the following fillOnlyEmpty browse_extract to reload a blank invitation
 * page and fail the run.
 */
export function browseActionSkipShouldExtractFields(
  verdict: BrowseActionFailureVerdict,
  fields: readonly { name: string }[] | undefined,
  pageText: string | null | undefined
): boolean {
  if (verdict !== "continue_run") return false;
  if (!fields || fields.length === 0) return false;
  return typeof pageText === "string" && pageText.trim().length > 0;
}

/**
 * Same per-field merge the browse_action success path uses: phone-name
 * fallback and validation, then the contact-field merge with fillOnlyEmpty
 * off (this is the first read of the post-action page, not a backfill).
 */
export function mergeBrowseActionExtractedFields(
  fields: readonly { name: string }[],
  extracted: Record<string, string>,
  pageText: string,
  existingVars: Record<string, unknown>,
  opts?: PhoneExtractionOpts
): Record<string, string> {
  const raw: Record<string, string> = {};
  for (const f of fields) {
    const incoming = postProcessExtractedField(f.name, extracted[f.name] ?? "", pageText, opts);
    raw[f.name] = mergeExtractedValue(f.name, existingVars[f.name], incoming, false);
  }
  return raw;
}
