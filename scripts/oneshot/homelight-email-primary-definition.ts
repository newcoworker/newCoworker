/**
 * HomeLight email-primary patch (2026-10-24).
 *
 * The portal claim never confirms, and the portal withholds the seller
 * phone and publishes only a city and ZIP. The notification email already
 * has the phone, the email, and the street. This patch reads that email
 * before the portal, reads it again after the contact card and before the
 * team offer, and still offers the team the lead when the claim click does
 * not confirm. Those two mailbox reads continue when the mailbox itself
 * fails, so a down inbox does not dead-letter the lead before the offer.
 * The claim click also tries HomeLight's own submit control and continues
 * when the button is gone, so a miss does not dead-letter the run.
 *
 * Pure and idempotent. No database, no network. A second call returns no edits.
 */

export const PATCH_NAME = "homelight-email-primary";

export const REFERRAL_DEDUPE_FIELDS = ["lead_first_name", "price", "city"] as const;

export const REFERRAL_DEDUPE_WINDOW_MINUTES = 720;

export const CLAIM_BUTTON_TEXT = "Call me to claim referral";

export const CLAIM_BUTTON_ALTERNATES = [
  '[data-test="submit-claim-referral"]',
  "Claim referral"
] as const;

export const EMAIL_NOW_ID = "email_now";

export const RECHECK_ID = "unclaimed_email_read";

export const UNCONFIRMED_ROUTE_ID = "route_unconfirmed";

export const ADDRESS_COARSE_NOTE =
  " If the page shows only a city and ZIP, answer none so a street address from the notification email is kept.";

export const EMAIL_ADDRESS_DESCRIPTION =
  "The full street address from this HomeLight notification email, including street, city, state, and ZIP. If the email shows only a city and ZIP, answer none.";

export const UNCONFIRMED_OFFER =
  "New HomeLight referral: {{vars.lead_first_name}}, {{vars.lead_type}} in {{vars.city}} (~{{vars.price}}).\n" +
  "Phone: {{vars.lead_phone}}\n" +
  "Email: {{vars.lead_email}}\n" +
  "Address: {{vars.lead_address}}\n" +
  "The portal claim did not confirm. Claim it by hand: {{vars.leadUrl}}\n" +
  "Reply 1 to take the follow-up or 2 to pass by {{offer.deadline}}.\n" +
  "First to reply 1 gets it.";

const CONTACT_BLOCK = "Phone: {{vars.lead_phone}}\nEmail: {{vars.lead_email}}\n";

const FIELD_DESC_MAX = 300;

const NO_PHONE_COPY: Array<[string, string]> = [
  ["no phone after four checks", "no phone in the notification email or the portal"],
  ["no phone or email yet", "no phone or email in the notification email or the portal yet"],
  ["still no phone or email", "still no phone or email in the notification email or the portal"],
  ["no phone or email on the card", "no phone or email in the notification email or the portal"],
  ["also has no phone", "also has no phone in the notification email or the portal"],
  ["after four portal and mailbox checks", "in the notification email or the portal"]
];

type Step = Record<string, unknown> & {
  id?: string;
  type?: string;
  steps?: Step[];
  branches?: Array<{ id?: string; steps?: Step[] }>;
  else?: Step[];
  fields?: Array<{ name?: string; description?: string }>;
  actions?: Array<{ kind?: string; target?: string; alternateTargets?: string[] }>;
};

type Def = { steps: Step[]; options?: Record<string, unknown> };

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function walk(steps: Step[] | undefined, visit: (step: Step) => void): void {
  for (const step of steps ?? []) {
    visit(step);
    for (const arm of step.branches ?? []) walk(arm.steps, visit);
    walk(step.else, visit);
  }
}

function findStep(steps: Step[] | undefined, id: string): Step | undefined {
  let found: Step | undefined;
  walk(steps, (step) => {
    if (step.id === id) found = step;
  });
  return found;
}

function trunkIndex(steps: Step[], id: string): number {
  return steps.findIndex((step) => step.id === id);
}

function hasPhoneField(step: Step): boolean {
  return (step.fields ?? []).some((field) => field.name === "lead_phone");
}

function sourceEmail(steps: Step[]): Step | undefined {
  return (
    steps.find((step) => step.id === "email_card" && step.type === "email_extract") ??
    steps.find((step) => step.type === "email_extract" && hasPhoneField(step))
  );
}

function tuneAddressField(step: Step, description: string): boolean {
  let changed = false;
  for (const field of step.fields ?? []) {
    if (field.name !== "lead_address") continue;
    if (field.description === description) continue;
    if (description.length > FIELD_DESC_MAX) {
      throw new Error(`address description is ${description.length} characters`);
    }
    field.description = description;
    changed = true;
  }
  return changed;
}

function appendCoarseNote(step: Step): boolean {
  if (step.type !== "browse_extract" || !Array.isArray(step.fields)) return false;
  let changed = false;
  for (const field of step.fields) {
    if (field.name !== "lead_address") continue;
    const description = field.description ?? "";
    if (description.includes("only a city and ZIP")) continue;
    const next = `${description}${ADDRESS_COARSE_NOTE}`;
    if (next.length > FIELD_DESC_MAX) continue;
    field.description = next;
    changed = true;
  }
  return changed;
}

function insertEmailNow(steps: Step[], edits: string[]): void {
  if (findStep(steps, EMAIL_NOW_ID)) {
    const existing = findStep(steps, EMAIL_NOW_ID);
    if (existing && tuneAddressField(existing, EMAIL_ADDRESS_DESCRIPTION)) {
      edits.push(`${EMAIL_NOW_ID}: street address comes from the notification email`);
    }
    if (existing && existing.continueOnFailure !== true) {
      existing.continueOnFailure = true;
      edits.push(`${EMAIL_NOW_ID}: a mailbox failure does not block the team offer`);
    }
    return;
  }
  const source = sourceEmail(steps);
  if (!source) throw new Error("no email_extract with a lead_phone field to promote");
  const alertAt = trunkIndex(steps, "alert");
  if (alertAt < 0) throw new Error('no trunk step "alert" to insert the email read after');
  const created = clone(source);
  created.id = EMAIL_NOW_ID;
  delete created.when;
  created.fillOnlyEmpty = false;
  created.continueOnFailure = true;
  created.lookbackMinutes = typeof source.lookbackMinutes === "number" ? source.lookbackMinutes : 240;
  tuneAddressField(created, EMAIL_ADDRESS_DESCRIPTION);
  steps.splice(alertAt + 1, 0, created);
  edits.push(
    `insert ${EMAIL_NOW_ID} after alert: read the seller phone, email, and street from the notification email before the portal`
  );
}

function placeRecheck(steps: Step[], edits: string[]): void {
  const id = steps.some((step) => step.id === RECHECK_ID) ? RECHECK_ID : "email_card";
  const current = trunkIndex(steps, id);
  if (current < 0 || steps[current]?.id === EMAIL_NOW_ID) return;
  const anchorId = steps.some((step) => step.id === "card") ? "card" : "open";
  const step = steps[current];
  const anchorAt = trunkIndex(steps, anchorId);
  if (anchorAt < 0) return;
  const placed = current === anchorAt + 1;
  const tuned =
    step.fillOnlyEmpty === true &&
    step.when === undefined &&
    (step.fields ?? []).some(
      (field) => field.name === "lead_address" && field.description === EMAIL_ADDRESS_DESCRIPTION
    );
  if (placed && tuned && step.continueOnFailure === true) return;
  if (placed && tuned) {
    step.continueOnFailure = true;
    edits.push(`${id}: a mailbox failure does not block the team offer`);
    return;
  }
  const [moved] = steps.splice(current, 1);
  delete moved.when;
  moved.fillOnlyEmpty = true;
  moved.continueOnFailure = true;
  if (typeof moved.lookbackMinutes !== "number") moved.lookbackMinutes = 240;
  tuneAddressField(moved, EMAIL_ADDRESS_DESCRIPTION);
  const anchorNow = trunkIndex(steps, anchorId);
  steps.splice(anchorNow + 1, 0, moved);
  edits.push(
    `move ${id} to just after ${anchorId}: re-check the notification email before the team offer, and keep a phone or street already read`
  );
}

function retuneClaimClicks(steps: Step[], edits: string[]): void {
  walk(steps, (step) => {
    if (step.type !== "browse_action" || !Array.isArray(step.actions)) return;
    const claim = step.actions.some(
      (action) => action.kind === "click_text" && action.target === CLAIM_BUTTON_TEXT
    );
    if (!claim) return;
    let changed = false;
    for (const action of step.actions) {
      if (action.kind !== "click_text" || action.target !== CLAIM_BUTTON_TEXT) continue;
      const have = (action.alternateTargets ?? []).join("|");
      if (have !== CLAIM_BUTTON_ALTERNATES.join("|")) {
        action.alternateTargets = [...CLAIM_BUTTON_ALTERNATES];
        changed = true;
      }
    }
    if (step.continueWhenMissingControl !== true) {
      step.continueWhenMissingControl = true;
      changed = true;
    }
    const saveAs = `${String(step.id ?? "claim")}_miss`.slice(0, 41);
    if (step.missingControlSaveAs !== saveAs) {
      step.missingControlSaveAs = saveAs;
      changed = true;
    }
    if (changed) {
      edits.push(
        `${String(step.id)}: try the HomeLight submit control when "Call me to claim referral" is missing, and continue the run`
      );
    }
  });
}

function ensureContactLines(template: unknown, max: number): unknown {
  if (typeof template !== "string" || template.includes("{{vars.lead_phone}}")) return template;
  const at = template.indexOf("\n");
  const next =
    at < 0 ? `${template}\n${CONTACT_BLOCK.trim()}` : `${template.slice(0, at + 1)}${CONTACT_BLOCK}${template.slice(at + 1)}`;
  return next.length <= max ? next : template;
}

function retuneOffers(steps: Step[], edits: string[]): void {
  walk(steps, (step) => {
    if (step.type !== "route_to_team") return;
    let changed = false;
    for (const key of ["offerTemplate", "ownerDirectTemplate", "ownerFallbackTemplate", "claimedNotifyTemplate"] as const) {
      const before = step[key];
      const after = ensureContactLines(before, key === "offerTemplate" ? 1600 : 1600);
      if (after !== before) {
        step[key] = after;
        changed = true;
      }
    }
    if (changed) edits.push(`${String(step.id)}: the team text includes the seller phone and email`);
  });
}

function findRouteDonor(steps: Step[]): Step | undefined {
  return findStep(steps, "route_text") ?? findStep(steps, "route");
}

function ensureUnconfirmedOffer(steps: Step[], edits: string[]): void {
  const gate = steps.find((step) => step.id === "offer_gate");
  const arm = gate?.branches?.find((branch) => branch.id === "offer_unconfirmed");
  if (!arm) return;
  if ((arm.steps ?? []).some((step) => step.type === "route_to_team")) return;
  const donor = findRouteDonor(steps);
  if (!donor) throw new Error("offer_unconfirmed has no route_to_team to copy the roster from");
  const route = clone(donor);
  route.id = UNCONFIRMED_ROUTE_ID;
  delete route.when;
  route.offerTemplate = UNCONFIRMED_OFFER;
  for (const key of ["ownerDirectTemplate", "ownerFallbackTemplate", "claimedNotifyTemplate"] as const) {
    route[key] = ensureContactLines(route[key], 1600);
  }
  arm.steps = [...(arm.steps ?? []), route];
  edits.push(
    `${UNCONFIRMED_ROUTE_ID}: the team still gets the phone, email, address, and the claim link when the portal claim is not confirmed`
  );
}

/**
 * Replace `from` with `to`. Several destinations still contain `from`
 * ("also has no phone" stays at the start of the longer sentence), so a
 * second pass must not keep appending the same ending.
 */
function replaceOnceExpanded(text: string, from: string, to: string): string {
  if (!text.includes(from)) return text;
  if (!to.includes(from)) return text.split(from).join(to);
  return text
    .split(to)
    .map((part) => part.split(from).join(to))
    .join(to);
}

function rewriteNoPhone(steps: Step[], edits: string[]): void {
  let changed = false;
  walk(steps, (step) => {
    for (const key of ["message", "body", "offerTemplate"] as const) {
      const value = step[key];
      if (typeof value !== "string") continue;
      let next = value;
      for (const [from, to] of NO_PHONE_COPY) next = replaceOnceExpanded(next, from, to);
      if (next !== value) {
        step[key] = next;
        changed = true;
      }
    }
  });
  if (changed) {
    edits.push("no-phone lines name the notification email and the portal, not a fixed number of checks");
  }
}

function setOptions(def: Def, edits: string[]): void {
  const options = { ...(def.options ?? {}) };
  const before = JSON.stringify(options);
  if (options.dedupeLeadRuns !== true) options.dedupeLeadRuns = true;
  options.dedupeLeadRunsByFields = [...REFERRAL_DEDUPE_FIELDS];
  options.dedupeLeadRunsWindowMinutes = REFERRAL_DEDUPE_WINDOW_MINUTES;
  options.idempotentLeadMessages = true;
  options.alertOnRunFailure = true;
  if (JSON.stringify(options) !== before) {
    def.options = options;
    edits.push(
      "options: one run per first name + price + city for 12 hours, one team or lead text per referral, and an owner page if the run fails"
    );
  } else {
    def.options = options;
  }
}

export function patchDefinition(def: Def): string[] {
  if (!Array.isArray(def.steps)) throw new Error("definition has no steps array");
  const edits: string[] = [];
  insertEmailNow(def.steps, edits);
  placeRecheck(def.steps, edits);
  walk(def.steps, (step) => {
    if (appendCoarseNote(step)) {
      edits.push(`${String(step.id)}: a city and ZIP is not the street address`);
    }
  });
  retuneClaimClicks(def.steps, edits);
  retuneOffers(def.steps, edits);
  ensureUnconfirmedOffer(def.steps, edits);
  rewriteNoPhone(def.steps, edits);
  setOptions(def, edits);
  const ids: string[] = [];
  walk(def.steps, (step) => {
    if (typeof step.id === "string") ids.push(step.id);
  });
  if (new Set(ids).size !== ids.length) throw new Error("duplicate step id");
  if (def.steps.length > 30) throw new Error(`definition has ${def.steps.length} trunk steps, over the 30 ceiling`);
  return edits;
}

export function homeLightEmailPrimaryApplied(def: unknown): boolean {
  if (!def || typeof def !== "object") return false;
  const steps = (def as Def).steps;
  if (!Array.isArray(steps)) return false;
  const emailNow = trunkIndex(steps, EMAIL_NOW_ID);
  const alert = trunkIndex(steps, "alert");
  const card = trunkIndex(steps, "card");
  const recheckId = steps.some((step) => step.id === RECHECK_ID) ? RECHECK_ID : "email_card";
  const recheck = trunkIndex(steps, recheckId);
  const offer = trunkIndex(steps, "offer_gate");
  const options = (def as Def).options ?? {};
  const fields = options.dedupeLeadRunsByFields;
  const claimOk = (() => {
    let ok = true;
    let saw = false;
    walk(steps, (step) => {
      if (step.type !== "browse_action") return;
      const hit = (step.actions ?? []).some(
        (action) => action.kind === "click_text" && action.target === CLAIM_BUTTON_TEXT
      );
      if (!hit) return;
      saw = true;
      const action = (step.actions ?? []).find((item) => item.target === CLAIM_BUTTON_TEXT);
      if ((action?.alternateTargets ?? []).join("|") !== CLAIM_BUTTON_ALTERNATES.join("|")) ok = false;
      if (step.continueWhenMissingControl !== true) ok = false;
    });
    return !saw || ok;
  })();
  const mailboxOptional =
    steps[emailNow]?.continueOnFailure === true &&
    (recheck < 0 || steps[recheck]?.continueOnFailure === true);
  return (
    emailNow > alert &&
    emailNow >= 0 &&
    mailboxOptional &&
    (card < 0 || (recheck === card + 1 && (offer < 0 || recheck < offer))) &&
    claimOk &&
    Array.isArray(fields) &&
    fields.join(",") === REFERRAL_DEDUPE_FIELDS.join(",") &&
    options.idempotentLeadMessages === true &&
    options.alertOnRunFailure === true &&
    options.dedupeLeadRuns === true
  );
}
