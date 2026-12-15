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

type BriefingStep = {
  type?: string;
  expectText?: string;
  continueWhenText?: string | string[];
  forEachLink?: string;
};

type BriefingAction = {
  kind: string;
  target: string;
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

/**
 * Insert the briefing clicks after the old "Next" loop. Idempotent: a
 * definition that already names both labels is returned unchanged.
 * Any other browse step is returned unchanged, including a Next loop whose
 * success text is not the Clever accept heading.
 */
export function withCleverAcceptBriefing<T extends BriefingAction>(
  step: BriefingStep,
  actions: readonly T[]
): T[] {
  if (
    step.type !== "browse_action" ||
    Boolean(step.forEachLink) ||
    !confirmationMarker(step).includes(CLEVER_ACCEPT_MARKER)
  ) {
    return actions as T[];
  }
  const hasContinue = actions.some((action) => isWhile(action, CLEVER_BRIEFING_CONTINUE));
  const hasIntro = actions.some((action) => isWhile(action, CLEVER_BRIEFING_INTRO));
  if (hasContinue && hasIntro) return actions as T[];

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
  return [...actions.slice(0, insertAt), ...extra, ...actions.slice(insertAt)];
}
