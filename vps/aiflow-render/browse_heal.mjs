/**
 * Self-healing decisions for a browse_action step whose configured control
 * or expected text is missing.
 *
 * The render sidecar calls this while the page is still open. The function
 * is pure: controls and page text in, a decision out. It never clicks.
 *
 * Guardrails:
 *   - If the expected outcome is already on the page, do nothing. A second
 *     click would double-submit a claim that already landed.
 *   - A missing control may be replaced by one equivalent control, and only
 *     when the label is the same intent (exact label, a known synonym, or
 *     the same phrase with no new destructive verb and no added negation).
 *   - After the action list has already run (an expect_text miss), a
 *     destructive control is never clicked. Navigation synonyms only.
 *   - A vision or Computer Use hint is just another candidate label. It
 *     cannot mark the page done unless the evidence phrase is actually in
 *     the page text, and it cannot authorize a click the rules above reject.
 *   - At most HEAL_MAX_CLICKS replacement clicks per step. After that, a
 *     person gets the page.
 *
 * Learned labels are returned for telemetry. This module does not write
 * them back onto the flow.
 */

export const HEAL_MAX_CLICKS = 2;

/** Navigation labels that mean "advance the wizard" and nothing else. */
const NAV_GROUP = ["next", "continue", "proceed"];

/**
 * Destructive intents. A member may replace another member only when the
 * configured click never landed (missing control), never after expect_text.
 */
const ACCEPT_GROUP = [
  "accept",
  "accept lead",
  "accept referral",
  "claim",
  "claim lead",
  "claim referral"
];

const INTRO_GROUP = [
  "i agree introduce me",
  "i agree and introduce me",
  "agree and introduce me"
];

/** Opens a contact panel. Not a submit. */
const CONTACT_GROUP = [
  "contact details",
  "contact info",
  "copy contact info",
  "view contact",
  "view contact details",
  "contact card"
];

/**
 * Confirmation phrases. "You just accepted" is a substring of the longer
 * Clever heading, so the page check uses includes. These extras cover a
 * portal that confirms with different words ("Referral claimed").
 */
const SUCCESS_GROUPS = [
  [
    "you just accepted",
    "you just accepted a clever referral",
    "you just accepted your referral",
    "lead accepted",
    "referral accepted",
    "referral claimed"
  ],
  ["update saved", "update posted", "status updated", "your update was saved"]
];

const SYNONYM_GROUPS = [NAV_GROUP, ACCEPT_GROUP, INTRO_GROUP, CONTACT_GROUP];

const DESTRUCTIVE_VERBS = [
  "accept",
  "claim",
  "submit",
  "delete",
  "remove",
  "send",
  "pay",
  "purchase",
  "buy",
  "decline",
  "reject",
  "cancel",
  "unsubscribe",
  "introduce",
  "agree",
  "book",
  "confirm"
];

const OPPOSITES = [
  ["accept", "decline"],
  ["accept", "reject"],
  ["claim", "decline"],
  ["claim", "reject"],
  ["submit", "cancel"],
  ["confirm", "cancel"],
  ["continue", "back"],
  ["next", "back"],
  ["next", "previous"]
];

/** Lowercase, punctuation to spaces, collapsed. */
export function normalizeLabel(raw) {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function wordsOf(label) {
  const n = normalizeLabel(label);
  return n ? n.split(" ") : [];
}

export function destructiveVerbs(label) {
  const words = new Set(wordsOf(label));
  return DESTRUCTIVE_VERBS.filter((verb) => words.has(verb));
}

export function isDestructiveLabel(label) {
  return destructiveVerbs(label).length > 0;
}

function sharesOpposite(wanted, candidate) {
  const left = new Set(wordsOf(wanted));
  const right = new Set(wordsOf(candidate));
  return OPPOSITES.some(([a, b]) => (left.has(a) && right.has(b)) || (left.has(b) && right.has(a)));
}

function sameSynonymGroup(wanted, candidate) {
  const a = normalizeLabel(wanted);
  const b = normalizeLabel(candidate);
  if (!a || !b) return false;
  return SYNONYM_GROUPS.some((group) => group.includes(a) && group.includes(b));
}

/**
 * Whether the page text already satisfies the postcondition. A blank
 * expectation never matches.
 */
export function pageShowsExpected(expectText, pageText) {
  const needle = normalizeLabel(expectText);
  const hay = normalizeLabel(pageText);
  if (!needle || !hay) return false;
  if (hay.includes(needle)) return true; // pragma: allowlist secret
  for (const group of SUCCESS_GROUPS) {
    const inGroup = group.some((phrase) => phrase === needle || needle.includes(phrase));
    if (!inGroup) continue;
    if (group.some((phrase) => phrase.length >= 8 && hay.includes(phrase))) return true; // pragma: allowlist secret
  }
  return false;
}

/**
 * Phrases that satisfy the postcondition, including accepted confirmation
 * synonyms. The render wait uses this list so a page that already says
 * "Referral claimed" is not held for the raw "You just accepted" timeout.
 */
export function expectedOutcomeNeedles(expectText) {
  const needle = normalizeLabel(expectText);
  if (!needle) return [];
  const out = [needle];
  for (const group of SUCCESS_GROUPS) {
    const inGroup = group.some((phrase) => phrase === needle || needle.includes(phrase));
    if (!inGroup) continue;
    for (const phrase of group) {
      if (phrase.length >= 8 && !out.includes(phrase)) out.push(phrase);
    }
  }
  return out;
}

const CLICK_KINDS = new Set([
  "click_text",
  "click_text_while_present",
  "click_selector",
  "click_role"
]);

function isClickAction(action) {
  return CLICK_KINDS.has(String(action?.kind ?? ""));
}

/**
 * Whether a model quote is actually on the page. A quote never marks the
 * step done by itself. The page text has to satisfy the expected outcome.
 */
export function visionEvidenceHolds(pageText, hint) {
  const evidence = String(hint?.evidence ?? "").trim();
  if (evidence.length < 8) return false;
  return String(pageText ?? "").toLowerCase().includes(evidence.toLowerCase());
}

export function controlsWithVisionHint(controls, hint) {
  const list = Array.isArray(controls) ? controls.slice() : [];
  const name = String(hint?.control ?? "").trim().slice(0, 120);
  if (!name) return list;
  list.push({ role: "vision", name });
  return list;
}

function normalizeControls(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!name) continue;
    const role = String(item.role ?? "button").trim().toLowerCase().slice(0, 40) || "button";
    const key = `${role}|${normalizeLabel(name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ role, name });
    if (out.length >= 40) break;
  }
  return out;
}

/**
 * What the configured action was aiming at, in human words.
 * A CSS selector with no :has-text() has no label, so it cannot be healed
 * by clicking some other control.
 */
export function actionWantedLabel(action) {
  if (!action || typeof action !== "object") return { label: "", mode: "none" };
  const kind = String(action.kind ?? "");
  const target = String(action.target ?? "").trim();
  const value = String(action.value ?? "").trim();
  if (kind === "click_role") {
    return value ? { label: value, mode: "synonym" } : { label: "", mode: "none" };
  }
  if (kind === "click_text" || kind === "click_text_while_present") {
    return target ? { label: target, mode: "synonym" } : { label: "", mode: "none" };
  }
  if (kind === "click_selector") {
    const match = target.match(/:has-text\(\s*"([^"]+)"\s*\)/i);
    if (!match) return { label: "", mode: "none" };
    return { label: match[1], mode: "exact" };
  }
  return { label: "", mode: "none" };
}

const NEGATION_WORDS = new Set(["not", "no", "never", "cannot", "cant", "dont", "wont"]);
const NEGATION_PAIRS = [
  "don t",
  "can t",
  "won t",
  "isn t",
  "aren t",
  "wasn t",
  "weren t",
  "didn t",
  "doesn t",
  "wouldn t",
  "shouldn t",
  "couldn t"
];

function adjacentPairs(words) {
  const pairs = new Set();
  for (let i = 0; i < words.length - 1; i++) pairs.add(`${words[i]} ${words[i + 1]}`);
  return pairs;
}

/**
 * The candidate adds a "not" / "don't" / "can't" the wanted label does not
 * have. Contractions are adjacent words ("don" then "t"), not a substring,
 * so "Gordon Taylor" and "You can try" are not negations.
 */
function addsNegation(want, got) {
  const wantWords = wordsOf(want);
  const gotWords = wordsOf(got);
  const wantSet = new Set(wantWords);
  if (gotWords.some((word) => NEGATION_WORDS.has(word) && !wantSet.has(word))) {
    return true; // pragma: allowlist secret
  }
  const wantPairs = adjacentPairs(wantWords);
  for (const pair of adjacentPairs(gotWords)) {
    if (NEGATION_PAIRS.includes(pair) && !wantPairs.has(pair)) return true; // pragma: allowlist secret
  }
  return false;
}

function phraseContains(hay, needle) {
  if (needle.length < 4) return false;
  return (
    hay === needle ||
    hay.startsWith(`${needle} `) ||
    hay.endsWith(` ${needle}`) ||
    hay.includes(` ${needle} `)
  );
}

/**
 * How a candidate control relates to the wanted label.
 * "click" is safe to press. "suggestion" is recorded and not pressed.
 */
export function classifyControlMatch(wanted, candidateName, mode) {
  const want = normalizeLabel(wanted);
  const got = normalizeLabel(candidateName);
  if (!want || !got || mode === "none") return { kind: "none" };
  if (sharesOpposite(want, got)) return { kind: "none" };
  if (want === got) return { kind: "click", confidence: "exact" };
  if (mode === "exact") return { kind: "none" };

  const wantVerbs = destructiveVerbs(want);
  const gotVerbs = destructiveVerbs(got);
  const extraVerb = gotVerbs.some((verb) => !wantVerbs.includes(verb));
  if (extraVerb) {
    if (phraseContains(got, want) || phraseContains(want, got)) {
      return { kind: "suggestion", to: candidateName };
    }
    return { kind: "none" };
  }
  if (sameSynonymGroup(want, got)) {
    if (addsNegation(want, got)) return { kind: "suggestion", to: candidateName };
    return { kind: "click", confidence: "synonym" };
  }
  if (phraseContains(got, want) || phraseContains(want, got)) {
    if (addsNegation(want, got)) return { kind: "suggestion", to: candidateName };
    return { kind: "click", confidence: "synonym" };
  }
  const shared = wordsOf(want).filter((word) => word.length >= 5 && wordsOf(got).includes(word));
  if (shared.length > 0) return { kind: "suggestion", to: candidateName };
  return { kind: "none" };
}

function pickControl(wanted, controls, mode) {
  let suggestion = "";
  let best = null;
  for (const control of controls) {
    const match = classifyControlMatch(wanted, control.name, mode);
    if (match.kind === "suggestion" && !suggestion) suggestion = control.name;
    if (match.kind !== "click") continue;
    const rank = match.confidence === "exact" ? 2 : 1;
    const current = best ? (best.confidence === "exact" ? 2 : 1) : 0;
    if (!best || rank > current || (rank === current && control.name.length < best.name.length)) {
      best = { name: control.name, confidence: match.confidence };
    }
  }
  return { best, suggestion };
}

function blankReport(partial) {
  return {
    decision: "handoff",
    failure: "missing_control",
    reason: "",
    configuredTarget: "",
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

/**
 * Decide what to do with one failed browse action or a missed expect_text.
 *
 * `decision` is "already_done", "retry_control" (caller must still click),
 * or "handoff". The caller renames a successful retry to "retried" before
 * the report is stored. "retry_control" is never persisted.
 */
export function decideBrowseHeal(input) {
  const failure = input?.failure === "expect_text" ? "expect_text" : "missing_control";
  const pageText = String(input?.pageText ?? "");
  const expectText = String(input?.expectText ?? "").trim();
  const healClicks = Number.isFinite(input?.healClicks) ? input.healClicks : 0;
  const controls = normalizeControls(controlsWithVisionHint(input?.controls, input?.vision));
  const action = input?.action ?? null;
  const wanted = actionWantedLabel(action);
  const configuredTarget = wanted.label || expectText;
  const base = blankReport({
    failure,
    configuredTarget: configuredTarget.slice(0, 200),
    controls: controls.slice(0, 12)
  });
  // A fill or select that failed must not be skipped just because the
  // confirmation is already on the page. Any click can, including a CSS
  // selector with no readable label: the outcome is what matters, and a
  // claim that already landed must not be reported as a miss.
  const mayAlreadyBeDone =
    failure === "expect_text" || (failure === "missing_control" && isClickAction(action));

  if (mayAlreadyBeDone && expectText && pageShowsExpected(expectText, pageText)) {
    return {
      ...base,
      decision: "already_done",
      applied: true, // pragma: allowlist secret
      confidence: "exact",
      reason: "the page already shows the expected outcome"
    };
  }
  // A vision quote never marks the step done on its own. The page text
  // has to satisfy the configured expectation. A heading or an unrelated
  // status line the model quotes is not an outcome. The quote can still
  // name a candidate control, through controlsWithVisionHint above.
  if (healClicks >= HEAL_MAX_CLICKS) {
    return { ...base, reason: "heal click budget is spent" };
  }

  if (failure === "missing_control") {
    if (wanted.mode === "none" || !wanted.label) {
      return { ...base, reason: "the configured target has no label to match" };
    }
    const picked = pickControl(wanted.label, controls, wanted.mode);
    if (picked.best) {
      return {
        ...base,
        decision: "retry_control",
        healedTarget: picked.best.name,
        confidence: picked.best.confidence,
        destructive: isDestructiveLabel(picked.best.name),
        reason: `equivalent control "${picked.best.name}" matches the configured intent`
      };
    }
    return {
      ...base,
      suggestionFrom: wanted.label.slice(0, 200),
      suggestionTo: picked.suggestion.slice(0, 200),
      reason: picked.suggestion
        ? "a similar control is on the page and it is not safe to click"
        : "no equivalent control is on the page"
    };
  }

  const actions = Array.isArray(input?.actions) ? input.actions : [];
  let suggestionFrom = "";
  let suggestionTo = "";
  for (const candidateAction of actions) {
    const intent = actionWantedLabel(candidateAction);
    if (intent.mode === "none" || !intent.label) continue;
    // Only a wizard advance (Next, Continue, Proceed). An earlier opener
    // such as Contact Details already ran, and clicking it again goes backward.
    if (!NAV_GROUP.includes(normalizeLabel(intent.label))) continue;
    const picked = pickControl(intent.label, controls, intent.mode);
    if (!suggestionTo && picked.suggestion) {
      suggestionFrom = intent.label;
      suggestionTo = picked.suggestion;
    }
    if (!picked.best) continue;
    if (isDestructiveLabel(picked.best.name)) continue;
    return {
      ...base,
      decision: "retry_control",
      configuredTarget: intent.label.slice(0, 200),
      healedTarget: picked.best.name,
      confidence: picked.best.confidence,
      destructive: false,
      reason: `navigation control "${picked.best.name}" can still advance this step`
    };
  }
  return {
    ...base,
    suggestionFrom: suggestionFrom.slice(0, 200),
    suggestionTo: suggestionTo.slice(0, 200),
    reason: suggestionTo
      ? "the expected text is missing and the only similar control is not safe to click"
      : "the expected text is missing and no safe navigation control is on the page"
  };
}
