/**
 * Clever's claim page now inserts a three-step briefing between the accept
 * click and the contact card.
 *
 * On 2026-12-13 every "Clever Lead - Accept" run reserved the lead ("Lead is
 * now reserved", "No other agents can claim this lead") and then stopped.
 * The old wizard clicked "Next" until it was gone and then required the
 * heading "You just accepted". The new page has no Next button. Steps 1 and
 * 2 use "Continue". Step 3 uses "I agree, introduce me", which is the call
 * that sends the client introduction and only then reveals the contact card
 * ("You just accepted a Clever referral"). Stopping on the reserved screen
 * reads no name, phone, email, or address, and the introduction is never sent.
 *
 * A while-present click of a label that is not on the page is a success with
 * zero clicks (the old Next loop already relies on that). Deals that skip
 * the briefing and land straight on the contact card are unchanged. A page
 * that never reaches "You just accepted" still fails the step, and the
 * claim-by-hand alert still fires.
 */

export const CLEVER_ACCEPT_MARKER = "you just accepted";

/** Briefing steps 1 and 2. Absent on the old Next wizard and on the final card. */
export const CLEVER_BRIEFING_CONTINUE = "Continue";

/** Briefing step 3. Sends the introduction, then the contact card replaces it. */
export const CLEVER_BRIEFING_INTRO = "I agree, introduce me";

/**
 * Clever's accept call is a GET with a 30s client timeout, and the button
 * reads "Claiming…" the whole time. The briefing (Continue) does not exist
 * until that GET finishes. 32s covers that request.
 *
 * The heading check is a separate, shorter wait. It runs only after Continue
 * has already waited out the GET, so it only has to cover the intro click.
 * The two waits are sequential, and the render response also has to fit the
 * page load under the tunnel's ~100s ceiling. A second 30s wait on top of
 * this one would be cut off, and the worker would retry a claim that may
 * already have landed.
 */
export const CLEVER_ACCEPT_SETTLE_MS = 32_000;

/** Heading check after the briefing clicks. Not a second copy of the GET wait. */
export const CLEVER_ACCEPT_EXPECT_MS = 15_000;

/** Skip the briefing clicks when the contact card is already up. */
export const CLEVER_ACCEPT_UNTIL_TEXT = "You just accepted";

type BriefingStep = {
  type?: string;
  expectText?: string;
  continueWhenText?: string | string[];
  forEachLink?: string;
};

type BriefingAction = {
  kind: string;
  target: string;
  appearWithinMs?: number;
  untilText?: string;
};

function confirmationMarker(step: BriefingStep): string {
  const parts: string[] = [];
  if (typeof step.expectText === "string") parts.push(step.expectText);
  const cont = step.continueWhenText;
  if (typeof cont === "string") parts.push(cont);
  else if (Array.isArray(cont)) {
    for (const item of cont) {
      if (typeof item === "string") parts.push(item);
    }
  }
  return parts.join("\n").toLowerCase();
}

function isWhile(action: BriefingAction, target: string): boolean {
  return (
    action.kind === "click_text_while_present" &&
    action.target.trim().toLowerCase() === target.toLowerCase()
  );
}

/** Clever accept browse, and not a list loop (a loop has no single after-page). */
export function isCleverAcceptBrowse(step: BriefingStep): boolean {
  return (
    step.type === "browse_action" &&
    !step.forEachLink &&
    confirmationMarker(step).includes(CLEVER_ACCEPT_MARKER)
  );
}

/** How long the render service should wait for the contact-card heading. */
export function cleverAcceptExpectTimeoutMs(step: BriefingStep): number {
  return isCleverAcceptBrowse(step) ? CLEVER_ACCEPT_EXPECT_MS : 0;
}

/**
 * Clever's accept GET answers HTTP 400 with a numeric code, and the page
 * renders that code as a sentence. Codes 1, 3, and 4 are a lead we cannot
 * take (expired, another agent at the brokerage, search ended). Code 2 is
 * already covered by "already been claimed". Codes 5 and 6 are an account
 * or a client-record problem, and those stay failures so the owner is paged.
 *
 * Matched as substrings, in this order, and only on a step that already
 * treats "already been claimed" as terminal. A missing phrase is appended.
 * A step that does not use that guard is left alone.
 */
export const CLEVER_TAKEN_MARKERS = [
  "Another agent at your brokerage claimed",
  "expired or been withdrawn",
  "search has ended"
] as const;

export function withCleverTakenMarkers(
  marker: string | string[] | undefined
): string | string[] | undefined {
  if (marker === undefined) return undefined;
  const phrases = (Array.isArray(marker) ? marker : [marker])
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const joined = phrases.join("\n").toLowerCase();
  if (!joined.includes("already been claimed")) return marker;
  const extra = CLEVER_TAKEN_MARKERS.filter((phrase) => !joined.includes(phrase.toLowerCase()));
  if (extra.length === 0) return marker;
  return [...phrases, ...extra];
}

function settledContinue<T extends BriefingAction>(action: T): T {
  if (!isWhile(action, CLEVER_BRIEFING_CONTINUE)) return action;
  if (
    action.appearWithinMs === CLEVER_ACCEPT_SETTLE_MS &&
    action.untilText === CLEVER_ACCEPT_UNTIL_TEXT
  ) {
    return action;
  }
  return {
    ...action,
    appearWithinMs: CLEVER_ACCEPT_SETTLE_MS,
    untilText: CLEVER_ACCEPT_UNTIL_TEXT
  };
}

/**
 * Insert the briefing clicks after the old "Next" loop, and make Continue
 * wait for the accept request to finish. Idempotent: a definition that
 * already has both labels and the settle fields is returned unchanged.
 * Any other browse step is returned unchanged.
 */
export function withCleverAcceptBriefing<T extends BriefingAction>(
  step: BriefingStep,
  actions: readonly T[]
): T[] {
  if (!isCleverAcceptBrowse(step)) return actions as T[];
  const hasContinue = actions.some((action) => isWhile(action, CLEVER_BRIEFING_CONTINUE));
  const hasIntro = actions.some((action) => isWhile(action, CLEVER_BRIEFING_INTRO));

  let next: T[] = actions as T[];
  if (!hasContinue || !hasIntro) {
    const extra: T[] = [];
    if (!hasContinue) {
      extra.push({ kind: "click_text_while_present", target: CLEVER_BRIEFING_CONTINUE } as T);
    }
    if (!hasIntro) {
      extra.push({ kind: "click_text_while_present", target: CLEVER_BRIEFING_INTRO } as T);
    }
    let insertAt = actions.length;
    for (let i = 0; i < actions.length; i++) {
      if (isWhile(actions[i], "Next")) insertAt = i + 1;
    }
    if (hasContinue) {
      for (let i = 0; i < actions.length; i++) {
        if (isWhile(actions[i], CLEVER_BRIEFING_CONTINUE)) insertAt = i + 1;
      }
    }
    next = [...actions.slice(0, insertAt), ...extra, ...actions.slice(insertAt)];
  }

  let changed = next !== (actions as T[]);
  const settled = next.map((action) => {
    const upgraded = settledContinue(action);
    if (upgraded !== action) changed = changed || upgraded !== action;
    return upgraded;
  });
  return changed ? settled : (actions as T[]);
}
