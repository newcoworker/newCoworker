/**
 * HomeLight portal contact patch (2026-10-24).
 *
 * Brad Cole (run 8f557364) was canceled as a duplicate of Heather because
 * email "none" and address "Mesa, AZ" counted as identity. The engine fix
 * is in referral_identity / reentry. This patch is the flow half:
 *
 *   - Text the team and the owner the portal link as soon as the alert is
 *     read, before any claim click or mailbox read.
 *   - After the claim is confirmed, open Referrals, open that lead, tap
 *     Contact Details, and read the phone, email, and street. Then text
 *     the team and the owner those details, and only then run the team offer.
 *   - Keep reading the notification email. It does not contain the phone,
 *     email, or street, so a mailbox miss must not block the offer and must
 *     not overwrite a street the portal already showed.
 *   - When HomeLight's claim call has already reached us, wait_hl_call2
 *     stands down (the worker stamps claim_again_click = call_arrived)
 *     and the Contact Details read is the re-check.
 *
 * Pure and idempotent. No database, no network. A second call returns no edits.
 */

import {
  REFERRALS_NAV_SELECTOR,
  referralRowSelector
} from "./amy-homelight-portal-note-definition";

export const PATCH_NAME = "homelight-portal-contact";

export const ARRIVAL_PING_ID = "arrival_ping";

/** Always true: an extracted name, a blank, and "none" all pass. */
export const ARRIVAL_ARM_CONDITION = { var: "lead_first_name", notEquals: "no-such-lead" } as const;

export const ARRIVAL_MESSAGE =
  "New HomeLight referral just arrived: {{vars.lead_first_name}}, {{vars.lead_type}} in {{vars.city}} (~{{vars.price}}).\n" +
  "Portal: {{vars.leadUrl}}\n" +
  "Phone, email, and the street address follow once the claim is confirmed.";

export const DETAILS_MESSAGE =
  "HomeLight contact details for {{vars.lead_first_name}}:\n" +
  "Phone: {{vars.lead_phone}}\n" +
  "Email: {{vars.lead_email}}\n" +
  "Address: {{vars.lead_address}}\n" +
  "Portal: {{vars.leadUrl}}";

export const EMAIL_PHONE_DESCRIPTION =
  "The seller phone only if this HomeLight notification email actually prints one. The notification email usually has no phone, no email, and no street. If it does not show a seller phone, answer none. Do not guess.";

export const EMAIL_EMAIL_DESCRIPTION =
  "The seller email only if this HomeLight notification email actually prints one. The notification email usually has no phone, no email, and no street. If it does not show a seller email, answer none. Do not guess.";

export const EMAIL_ADDRESS_DESCRIPTION =
  "The seller street address only if this HomeLight notification email prints a street number. A city, state, or ZIP alone is none. The notification email usually has no street. Do not guess.";

export const CONTACT_PHONE_DESCRIPTION =
  "The seller's own phone from the Contact Details panel. Never the agent's phone and never HomeLight's claim number. If the panel has no seller phone, answer none.";

export const CONTACT_EMAIL_DESCRIPTION =
  "The seller's own email from the Contact Details panel. Never the agent's email. If the panel has no seller email, answer none.";

export const CONTACT_ADDRESS_DESCRIPTION =
  "The seller's full street address from the Contact Details panel, including street number, street, city, state, and ZIP. If the panel shows only a city and state, or only a ZIP, answer none. Never the agent's address.";

export const CONTACT_CLAIM_DESCRIPTION =
  "One short phrase. If the page says this referral is already claimed by the account owner, answer claim message sent. If the claim button is still up, answer NOT CONFIRMED. Otherwise quote the claim line.";

const ROUTE_IDS = new Set(["route", "route_text", "route_unconfirmed"]);

const CONTACT_KEYS = ["lead_phone", "lead_email", "lead_address"] as const;

const EMAIL_DESCRIPTIONS: Record<(typeof CONTACT_KEYS)[number], string> = {
  lead_phone: EMAIL_PHONE_DESCRIPTION,
  lead_email: EMAIL_EMAIL_DESCRIPTION,
  lead_address: EMAIL_ADDRESS_DESCRIPTION
};

type When = { var?: string; equals?: string; notEquals?: string; blank?: true };

type Step = Record<string, unknown> & {
  id?: string;
  type?: string;
  steps?: Step[];
  branches?: Array<{ id?: string; label?: string; condition?: When; steps?: Step[] }>;
  else?: Step[];
  when?: When;
  fields?: Array<{ name?: string; description?: string }>;
  actions?: Array<{ kind?: string; target?: string }>;
  auth?: { integrationLabel?: string };
  urlVar?: string;
  offerTemplate?: string;
  ownerDirectTemplate?: string;
  ownerFallbackTemplate?: string;
  claimedNotifyTemplate?: string;
  unclaimedReminders?: { detailsTemplate?: string };
};

type Def = { steps: Step[]; options?: Record<string, unknown> };

function walk(steps: Step[] | undefined, visit: (step: Step, siblings: Step[], index: number) => void): void {
  (steps ?? []).forEach((step, index) => {
    visit(step, steps ?? [], index);
    for (const arm of step.branches ?? []) walk(arm.steps, visit);
    walk(step.else, visit);
  });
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

function integrationLabel(steps: Step[]): string {
  let label = "HomeLight";
  walk(steps, (step) => {
    if (label === "HomeLight" && step.auth?.integrationLabel) label = step.auth.integrationLabel;
  });
  return label;
}

function urlVar(steps: Step[]): string {
  let name = "leadUrl";
  walk(steps, (step) => {
    if (name === "leadUrl" && typeof step.urlVar === "string" && step.urlVar) name = step.urlVar;
  });
  return name;
}

/**
 * Skip the list click unless the first name is a real name. `notEquals none`
 * is true for a blank, and `:has-text("")` then matches every referrals row.
 * The blank arm and the "none" arm do nothing. A real name falls through to
 * the read and the detail texts.
 */
export function contactNameGate(routeId: string, label: string, pageVar: string): Step {
  return {
    id: `contact_named_${routeId}`,
    type: "branch",
    question: "Read Contact Details only when this lead has a real first name.",
    branches: [
      {
        id: `contact_skip_blank_${routeId}`,
        label: "No first name",
        condition: { var: "lead_first_name", blank: true },
        steps: []
      },
      {
        id: `contact_skip_none_${routeId}`,
        label: "First name is none",
        condition: { var: "lead_first_name", equals: "none" },
        steps: []
      }
    ],
    else: [
      contactDetailsStep(routeId, label, pageVar),
      detailsNotify(`details_owner_${routeId}`, "notify_owner"),
      detailsNotify(`details_team_${routeId}`, "notify_lead_owner")
    ]
  };
}

export function contactDetailsStep(routeId: string, label: string, pageVar: string): Step {
  return {
    id: `contact_details_${routeId}`,
    type: "browse_action",
    urlVar: pageVar,
    auth: { integrationLabel: label },
    continueWhenMissingControl: true,
    missingControlSaveAs: `contact_miss_${routeId}`,
    screenshot: true,
    actions: [
      { kind: "click_selector", target: REFERRALS_NAV_SELECTOR },
      { kind: "click_selector", target: referralRowSelector() },
      { kind: "click_text", target: "Contact Details" }
    ],
    fields: [
      { name: "lead_phone", description: CONTACT_PHONE_DESCRIPTION },
      { name: "lead_email", description: CONTACT_EMAIL_DESCRIPTION },
      { name: "lead_address", description: CONTACT_ADDRESS_DESCRIPTION },
      { name: "claim_state", description: CONTACT_CLAIM_DESCRIPTION }
    ]
  };
}

function detailsNotify(id: string, type: "notify_owner" | "notify_lead_owner"): Step {
  const step: Step = { id, type, message: DETAILS_MESSAGE };
  if (type === "notify_lead_owner") {
    step.unownedFallback = "team";
    step.phoneVar = "lead_phone";
    step.nameVar = "lead_first_name";
  }
  return step;
}

function arrivalPing(): Step {
  return {
    id: ARRIVAL_PING_ID,
    type: "branch",
    question: "Tell the team and the owner the portal link now, before the claim.",
    branches: [
      {
        id: "arrival_ping_go",
        label: "The lead alert has been read",
        condition: ARRIVAL_ARM_CONDITION,
        steps: [
          { id: "arrival_owner", type: "notify_owner", message: ARRIVAL_MESSAGE },
          {
            id: "arrival_team",
            type: "notify_lead_owner",
            message: ARRIVAL_MESSAGE,
            unownedFallback: "team",
            nameVar: "lead_first_name"
          }
        ]
      }
    ],
    else: []
  };
}

function placeArrival(steps: Step[], edits: string[]): void {
  const alertAt = trunkIndex(steps, "alert");
  if (alertAt < 0) throw new Error('no trunk step "alert" to put the arrival text after');
  const current = trunkIndex(steps, ARRIVAL_PING_ID);
  if (current === alertAt + 1) return;
  if (current >= 0) {
    const [step] = steps.splice(current, 1);
    const alertNow = trunkIndex(steps, "alert");
    steps.splice(alertNow + 1, 0, step);
    edits.push("move arrival_ping to immediately after the alert, ahead of the mailbox read");
    return;
  }
  if (steps.length >= 30) {
    throw new Error("trunk is at 30 steps, so the arrival text cannot be added");
  }
  steps.splice(alertAt + 1, 0, arrivalPing());
  edits.push(
    "insert arrival_ping after alert: text the team and the owner the portal link before the claim"
  );
}

function addContactFacts(text: string): string {
  const lines = [
    text.includes("{{vars.lead_phone}}") ? "" : "Phone: {{vars.lead_phone}}",
    text.includes("{{vars.lead_email}}") ? "" : "Email: {{vars.lead_email}}",
    text.includes("{{vars.lead_address}}") ? "" : "Address: {{vars.lead_address}}"
  ].filter((line) => line.length > 0);
  if (lines.length === 0) return text;
  const block = lines.join("\n");
  const nl = text.indexOf("\n");
  if (nl < 0) return `${text}\n${block}`;
  return `${text.slice(0, nl + 1)}${block}\n${text.slice(nl + 1)}`;
}

function retuneOffers(steps: Step[], edits: string[]): void {
  const keys = [
    "offerTemplate",
    "ownerDirectTemplate",
    "ownerFallbackTemplate",
    "claimedNotifyTemplate"
  ] as const;
  walk(steps, (step) => {
    if (step.type !== "route_to_team") return;
    let changed = false;
    for (const key of keys) {
      const value = step[key];
      if (typeof value !== "string") continue;
      const next = addContactFacts(value);
      if (next === value) continue;
      if (next.length > 1600) {
        throw new Error(`${String(step.id)}.${key} would exceed 1600 characters`);
      }
      step[key] = next;
      changed = true;
    }
    const details = step.unclaimedReminders?.detailsTemplate;
    if (typeof details === "string") {
      const next = addContactFacts(details);
      if (next !== details) {
        if (next.length > 600) throw new Error(`${String(step.id)} reminder would exceed 600 characters`);
        step.unclaimedReminders = { ...step.unclaimedReminders, detailsTemplate: next };
        changed = true;
      }
    }
    if (changed) edits.push(`${String(step.id)}: the team offer includes the phone, email, and street`);
  });
}

function containsId(step: Step, id: string): boolean {
  if (step.id === id) return true;
  for (const arm of step.branches ?? []) {
    if ((arm.steps ?? []).some((child) => containsId(child, id))) return true;
  }
  return (step.else ?? []).some((child) => containsId(child, id));
}

function insertContactReads(steps: Step[], edits: string[]): void {
  const label = integrationLabel(steps);
  const pageVar = urlVar(steps);
  const groups = new Map<Step[], Array<{ index: number; id: string }>>();
  walk(steps, (step, siblings, index) => {
    if (!step.id || !ROUTE_IDS.has(step.id)) return;
    const list = groups.get(siblings) ?? [];
    list.push({ index, id: step.id });
    groups.set(siblings, list);
  });
  for (const [siblings, hits] of groups) {
    hits.sort((a, b) => b.index - a.index);
    for (const hit of hits) {
      const browseId = `contact_details_${hit.id}`;
      if (siblings.some((step) => containsId(step, browseId))) continue;
      const block = [contactNameGate(hit.id, label, pageVar)];
      if (siblings.length + block.length > 30) {
        throw new Error(`the list around ${hit.id} cannot fit the Contact Details read`);
      }
      siblings.splice(hit.index, 0, ...block);
      edits.push(
        `before ${hit.id}: open Referrals, the lead, and Contact Details, then text the team and the owner`
      );
    }
  }
}

function retuneEmail(steps: Step[], edits: string[]): void {
  walk(steps, (step) => {
    if (step.type !== "email_extract") return;
    const id = String(step.id ?? "email_extract");
    if (step.continueOnFailure !== true) {
      step.continueOnFailure = true;
      edits.push(`${id}: a mailbox failure does not block the team offer`);
    }
    if (step.fillOnlyEmpty !== true) {
      step.fillOnlyEmpty = true;
      edits.push(`${id}: the notification email fills gaps only and does not replace the portal`);
    }
    let described = false;
    for (const field of step.fields ?? []) {
      const name = field.name;
      if (name !== "lead_phone" && name !== "lead_email" && name !== "lead_address") continue;
      const description = EMAIL_DESCRIPTIONS[name];
      if (field.description === description) continue;
      field.description = description;
      described = true;
    }
    if (described) {
      edits.push(`${id}: the notification email is not the source of the phone, email, or street`);
    }
  });
}

function retuneSecondWait(steps: Step[], edits: string[]): void {
  const wait = findStep(steps, "wait_hl_call2");
  if (!wait) return;
  const when = wait.when;
  if (when?.var === "claim_again_click" && when.blank === true) return;
  wait.when = { var: "claim_again_click", blank: true };
  edits.push(
    "wait_hl_call2: skip the second wait when the claim call already arrived, and re-read Contact Details instead"
  );
}

function rememberReferralField(steps: Step[], edits: string[]): void {
  const alert = findStep(steps, "alert");
  if (!alert || alert.type !== "extract_text" || !Array.isArray(alert.fields)) return;
  if (alert.fields.some((field) => field.name === "referral_id")) return;
  alert.fields.push({
    name: "referral_id",
    description:
      "The HomeLight referral id: the referralId query number, or a bare 5 to 12 digit id. If the message has neither, answer none."
  });
  edits.push("alert: keep the HomeLight referral id when the message contains one");
}

export function patchDefinition(def: Def): string[] {
  if (!Array.isArray(def.steps)) throw new Error("definition has no steps array");
  const edits: string[] = [];
  placeArrival(def.steps, edits);
  rememberReferralField(def.steps, edits);
  retuneEmail(def.steps, edits);
  retuneSecondWait(def.steps, edits);
  insertContactReads(def.steps, edits);
  retuneOffers(def.steps, edits);
  const ids: string[] = [];
  walk(def.steps, (step) => {
    if (typeof step.id === "string") ids.push(step.id);
  });
  if (new Set(ids).size !== ids.length) throw new Error("duplicate step id");
  if (def.steps.length > 30) throw new Error(`definition has ${def.steps.length} trunk steps, over the 30 ceiling`);
  return edits;
}

export function homeLightPortalContactApplied(def: unknown): boolean {
  if (!def || typeof def !== "object") return false;
  const steps = (def as Def).steps;
  if (!Array.isArray(steps)) return false;
  const alertAt = trunkIndex(steps, "alert");
  if (trunkIndex(steps, ARRIVAL_PING_ID) !== alertAt + 1) return false;
  const wait = findStep(steps, "wait_hl_call2");
  if (wait && wait.when?.blank !== true) return false;
  let emailsOk = true;
  let routesOk = true;
  walk(steps, (step, siblings) => {
    if (step.type === "email_extract") {
      if (step.continueOnFailure !== true || step.fillOnlyEmpty !== true) emailsOk = false;
    }
    if (step.id && ROUTE_IDS.has(step.id)) {
      if (!siblings.some((sibling) => containsId(sibling, `contact_details_${step.id}`))) {
        routesOk = false;
      }
    }
  });
  return emailsOk && routesOk;
}
