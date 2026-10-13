/**
 * Pure builder: four timed portal-and-mailbox checks for a HomeLight seller
 * phone, then one team text with the contact card screenshot.
 *
 * The email-only ladders (late, late2, late_unclaimed) each texted the team
 * on their own clock, so one reveal could page the owner three times. They
 * are replaced by one branch that sits where `late` sat: after
 * unclaimed_notice and BEFORE bp_wait. bp_wait parks a claimed lead for
 * ETA + 60 minutes. Putting the checks after that wait held the first
 * seller-phone alert for at least an hour. The old late ladder ran about
 * 10 minutes after unclaimed_notice.
 *
 * A claimed lead's 15 minute gap is a wait_for_reply on
 * claimed_agent_phone, saved as agent_report, so a follow-up text during
 * the gap is captured. An unclaimed lead has claimed_agent_phone "none"
 * (or blank), and that wait would resolve immediately, so those runs sleep
 * 15 minutes instead. Later rungs wait again only while agent_report is
 * still no_reply. A real report makes the next gap a plain sleep, so a
 * timeout cannot overwrite the text. cr_hold_report then sets
 * cr_report_held, and bp_wait's when skips, for the same reason. When
 * nobody texted, bp_wait still parks for ETA + 60 after the ladder.
 *
 * Rung 4 keeps a plain sleep. It already carries the cr3_status gate, and
 * one step cannot also gate on the report. A text during that last 15
 * minutes is still caught by bp_wait when no report was captured.
 *
 * Each rung, inside the previous rung's arm so a "found" phone stops the
 * rest: sleep 15 min, claim-button retry only while claim_state contains
 * NOT CONFIRMED, contact-card read (fillOnlyEmpty, screenshot) plus a
 * mailbox read (lookback 240), then upsert_customer and
 * notify_lead_owner with team fallback and attachScreenshot once that
 * rung's status is found. The save is what late_save and late2_save did.
 * Without it the new phone is never filed, and the owner lookup misses.
 *
 * Gates are notEquals "found". An unset status still enters the rung.
 * equals "missing" would skip a rung whose read never wrote a value.
 * The card status uses "none" (empty to fillOnlyEmpty) so the mailbox read
 * can upgrade it. "missing" is a real value and would stick.
 *
 * The card read sets continueWhenText to HomeLight's post-click dialog
 * ("already claimed by another agent"). That skip does not publish
 * screenshot_path, so the dialog is never the MMS. The claim click itself
 * does not set screenshot.
 *
 * Seller-facing lead_sms and lead_email inside lost_branch are not touched.
 * The late seller copies (late_lead_sms and the late2 seller sends) go away
 * with the old ladders: a phone that arrives on a later rung tells the team
 * and does not send a second seller intro.
 *
 * Rung 4 cannot be its own branch (the depth cap is 3). Its sleep, card,
 * and mailbox steps carry when cr3_status notEquals found. Its claim click
 * keeps the NOT CONFIRMED when, so an unconfirmed claim still gets one more
 * click after the phone is already in hand, without another owner text.
 *
 * Parked runs re-anchor by __resume_step_id. unsafeResumeIds lists every id
 * inside the three removed ladders. Do not start
 * DO_NOT_REQUEUE_RUN_ID again (Oct 10 2026, Heather, already done).
 *
 * Pure: no I/O. The applier reads, validates, writes, and records the ledger.
 */

import {
  findStep,
  type Definition,
  type Step
} from "./homelight-text-claim-details-definition";

export type { Definition, Step };

export const LADDER_ID = "cr_ladder";
export const LOST_ARM_ID = "cr_lost";
export const GO_ARM_ID = "cr_go";
export const REPLACED_TRUNK_IDS = ["late", "late2", "late_unclaimed"] as const;
export const INSERT_AFTER_ID = "unclaimed_notice";
export const RUNG_COUNT = 4;
export const RUNG_SLEEP_MINUTES = 15;
export const MAIL_LOOKBACK_MINUTES = 240;
export const CLAIM_BUTTON = "Call me to claim referral";
export const CLAIM_WHEN = { var: "claim_state", contains: "NOT CONFIRMED" } as const;
/** HomeLight's own-claim dialog. A card read that sees it must not publish a shot. */
export const ALREADY_CLAIMED_DIALOG = "already claimed by another agent";
/** Oct 10 2026 Heather B. run. Already done. The applier must not start it again. */
export const DO_NOT_REQUEUE_RUN_ID = "ffa8dd0a-56e1-4cd3-b955-33a07f29b92d";

export const CARD_STATUS_DESCRIPTION =
  "Answer exactly one lowercase word: found if this page shows the client's own phone number, none otherwise. Never count the agent's own number, a HomeLight support number, or the We will call you at callback. none leaves the field empty so a later mailbox read can still fill the phone.";

export const EMAIL_STATUS_DESCRIPTION =
  "Answer exactly one lowercase word: found if this email lists the client's own phone number, missing if it does not. Never count the agent's own number or a HomeLight support number.";

export const REVEAL_MESSAGE =
  "HomeLight contact update: {{vars.lead_name}}. Phone: {{vars.lead_phone}}. Email: {{vars.lead_email}}\n" +
  "Address: {{vars.lead_address}}\n" +
  "{{vars.lead_type}} in {{vars.city}}, ~{{vars.price}}\n" +
  "Price: {{vars.email_price}}\n" +
  "Timeframe: {{vars.email_timeframe}}\n" +
  "Portal: {{vars.leadUrl}}";

export const NEVER_MESSAGE =
  "HomeLight still has no phone for {{vars.lead_first_name}} ({{vars.lead_type}} in {{vars.city}}, ~{{vars.price}}) after four portal and mailbox checks. No seller text went out.\n" +
  "Portal: {{vars.leadUrl}}";

const FIELD_DESC_MAX = 300;
const MESSAGE_MAX = 1000;
const CARD_FIELD_NAMES = ["lead_name", "lead_phone", "lead_email", "lead_address"] as const;
const EMAIL_FIELD_NAMES = [
  "lead_phone",
  "lead_email",
  "lead_address",
  "email_price",
  "email_timeframe",
  "email_summary"
] as const;

type ExtractField = { name?: string; description?: string };

export function statusVar(rung: number): string {
  return `cr${rung}_status`;
}

function collectIds(step: Step, ids: string[]): void {
  if (typeof step.id === "string") ids.push(step.id);
  for (const arm of step.branches ?? []) {
    for (const child of arm.steps ?? []) collectIds(child, ids);
  }
  for (const child of step.else ?? []) collectIds(child, ids);
}

/** Step ids whose meaning moves or disappears. Parked runs on these refuse apply. */
export function unsafeResumeIds(def: Definition): string[] {
  const ids: string[] = [];
  const trunk = def.steps ?? [];
  for (const id of REPLACED_TRUNK_IDS) {
    const step = trunk.find((s) => s.id === id);
    if (step) collectIds(step, ids);
  }
  return ids;
}

function requireTrunk(def: Definition, id: string, type?: string): Step {
  const step = (def.steps ?? []).find((s) => s.id === id);
  if (!step) throw new Error(`no trunk step "${id}"`);
  if (type && step.type !== type) {
    throw new Error(`trunk step "${id}" is a ${String(step.type)}, not a ${type}`);
  }
  return step;
}

function cloneFields(step: Step, names: readonly string[]): ExtractField[] {
  const fields = step.fields;
  if (!Array.isArray(fields)) throw new Error(`"${String(step.id)}" has no fields`);
  return names.map((name) => {
    const field = (fields as ExtractField[]).find((f) => f.name === name);
    if (!field?.description) {
      throw new Error(`"${String(step.id)}" is missing field ${name}`);
    }
    return { name, description: field.description };
  });
}

function assertBounds(): void {
  if (CARD_STATUS_DESCRIPTION.length > FIELD_DESC_MAX) {
    throw new Error(`card status description is ${CARD_STATUS_DESCRIPTION.length} chars`);
  }
  if (EMAIL_STATUS_DESCRIPTION.length > FIELD_DESC_MAX) {
    throw new Error(`email status description is ${EMAIL_STATUS_DESCRIPTION.length} chars`);
  }
  if (REVEAL_MESSAGE.length > MESSAGE_MAX || NEVER_MESSAGE.length > MESSAGE_MAX) {
    throw new Error("notify message exceeds 1000 characters");
  }
}

function rungSteps(
  rung: number,
  gateVar: string | undefined,
  card: Step,
  mail: Step
): Step[] {
  const status = statusVar(rung);
  const gate = gateVar ? { var: gateVar, notEquals: "found" } : undefined;
  const cardFields = [
    ...cloneFields(card, CARD_FIELD_NAMES),
    { name: status, description: CARD_STATUS_DESCRIPTION }
  ];
  const mailFields = [
    ...cloneFields(mail, EMAIL_FIELD_NAMES),
    { name: status, description: EMAIL_STATUS_DESCRIPTION }
  ];
  const auth = card.auth;
  if (!auth || typeof auth !== "object") throw new Error("card.auth is missing");
  const pace = paceSteps(rung, gate);
  const connectionId = mail.connectionId;
  const fromContains = mail.fromContains;
  const matchTemplates = mail.matchTemplates;
  if (typeof connectionId !== "string" || !connectionId) {
    throw new Error("email_card.connectionId is missing");
  }
  if (typeof fromContains !== "string" || !fromContains) {
    throw new Error("email_card.fromContains is missing");
  }
  if (!Array.isArray(matchTemplates) || matchTemplates.length === 0) {
    throw new Error("email_card.matchTemplates is missing");
  }
  return [
    ...pace,
    {
      id: `cr${rung}_claim`,
      type: "browse_action",
      auth: JSON.parse(JSON.stringify(auth)),
      urlVar: "leadUrl",
      actions: [{ kind: "click_text", target: CLAIM_BUTTON }],
      continueWhenMissingControl: true,
      when: { ...CLAIM_WHEN }
    },
    {
      id: `cr${rung}_card`,
      type: "browse_extract",
      auth: JSON.parse(JSON.stringify(auth)),
      urlVar: "leadUrl",
      fillOnlyEmpty: true,
      screenshot: true,
      continueWhenText: ALREADY_CLAIMED_DIALOG,
      fields: cardFields,
      ...(gate ? { when: { ...gate } } : {})
    },
    {
      id: `cr${rung}_mail`,
      type: "email_extract",
      connectionId,
      fromContains,
      matchTemplates: [...matchTemplates],
      lookbackMinutes: MAIL_LOOKBACK_MINUTES,
      fillOnlyEmpty: true,
      fields: mailFields,
      noMatchVars: { [status]: "missing" },
      ...(gate ? { when: { ...gate } } : {})
    },
    {
      id: `cr${rung}_save`,
      type: "upsert_customer",
      nameVar: "lead_name",
      emailVar: "lead_email",
      phoneVar: "lead_phone",
      when: { var: status, equals: "found" }
    },
    {
      id: `cr${rung}_notify`,
      type: "notify_lead_owner",
      message: REVEAL_MESSAGE,
      phoneVar: "lead_phone",
      nameVar: "lead_name",
      unownedFallback: "team",
      attachScreenshot: true,
      when: { var: status, equals: "found" }
    }
  ];
}

/**
 * 15 minutes between checks.
 *
 * Claimed leads spend that gap parked on wait_for_reply so bp_wait is not
 * the first listener. Unclaimed leads ("none" or blank phone) sleep,
 * because a wait on a non-number resolves at once and would bunch the
 * portal reads. Rung 4 already has a status gate, so it stays a sleep.
 */
function paceSteps(rung: number, gate: { var: string; notEquals: string } | undefined): Step[] {
  if (gate) {
    return [
      {
        id: `cr${rung}_sleep`,
        type: "sleep",
        minutes: RUNG_SLEEP_MINUTES,
        when: { ...gate }
      }
    ];
  }
  const unclaimed: Step[] = [
    {
      id: `cr${rung}_sleep`,
      type: "sleep",
      minutes: RUNG_SLEEP_MINUTES,
      when: { var: "claimed_agent_phone", equals: "none" }
    },
    {
      id: `cr${rung}_sleep_unset`,
      type: "sleep",
      minutes: RUNG_SLEEP_MINUTES,
      when: { var: "claimed_agent_phone", blank: true }
    }
  ];
  if (rung === 1) {
    return [
      ...unclaimed,
      {
        id: "cr1_watch",
        type: "wait_for_reply",
        saveAs: "agent_report",
        phoneVar: "claimed_agent_phone",
        timeoutMinutes: RUNG_SLEEP_MINUTES
      }
    ];
  }
  return [
    ...unclaimed,
    {
      id: `cr${rung}_pace`,
      type: "sleep",
      minutes: RUNG_SLEEP_MINUTES,
      when: { var: "agent_report", notEquals: "no_reply" }
    },
    {
      id: `cr${rung}_watch`,
      type: "wait_for_reply",
      saveAs: "agent_report",
      phoneVar: "claimed_agent_phone",
      timeoutMinutes: RUNG_SLEEP_MINUTES,
      when: { var: "agent_report", equals: "no_reply" }
    }
  ];
}

function buildLadder(card: Step, mail: Step): Step {
  const rung4 = rungSteps(4, statusVar(3), card, mail);
  const never: Step = {
    id: "cr_never",
    type: "notify_lead_owner",
    message: NEVER_MESSAGE,
    phoneVar: "lead_phone",
    nameVar: "lead_name",
    unownedFallback: "team",
    when: { var: statusVar(4), equals: "missing" }
  };
  const rung3: Step = {
    id: "cr_rung3",
    type: "branch",
    question: "Did check 2 find the seller phone?",
    branches: [
      {
        id: "cr_rung3_go",
        label: "Seller phone still missing after check 2",
        condition: { var: statusVar(2), notEquals: "found" },
        steps: [...rungSteps(3, undefined, card, mail), ...rung4, never]
      }
    ],
    else: []
  };
  const rung2: Step = {
    id: "cr_rung2",
    type: "branch",
    question: "Did check 1 find the seller phone?",
    branches: [
      {
        id: "cr_rung2_go",
        label: "Seller phone still missing after check 1",
        condition: { var: statusVar(1), notEquals: "found" },
        steps: [...rungSteps(2, undefined, card, mail), rung3]
      }
    ],
    else: []
  };
  return {
    id: LADDER_ID,
    type: "branch",
    question: "Is this referral still ours, and is the seller phone still missing?",
    branches: [
      {
        id: LOST_ARM_ID,
        label: "Another brokerage already has this referral",
        condition: { var: "already_claimed", equals: "yes" },
        steps: []
      },
      {
        id: GO_ARM_ID,
        label: "Seller phone was not in the first mailbox read",
        condition: { var: "contact_status", notEquals: "found" },
        steps: [
          ...rungSteps(1, undefined, card, mail),
          rung2,
          {
            id: "cr_hold_report",
            type: "math",
            left: "1",
            right: "0",
            operation: "add",
            saveAs: "cr_report_held",
            when: { var: "agent_report", notEquals: "no_reply" }
          }
        ]
      }
    ],
    else: []
  };
}

export function patchDefinition(def: Definition): string[] {
  assertBounds();
  const trunk = def.steps ?? [];
  const hasLate = REPLACED_TRUNK_IDS.some((id) => trunk.some((s) => s.id === id));
  const hasLadder = trunk.some((s) => s.id === LADDER_ID);
  if (hasLadder && !hasLate) return [];
  if (hasLadder && hasLate) {
    throw new Error(`${LADDER_ID} is already on the trunk next to the old late ladders`);
  }
  for (const id of REPLACED_TRUNK_IDS) requireTrunk(def, id, "branch");
  requireTrunk(def, INSERT_AFTER_ID);
  const reportWait = requireTrunk(def, "bp_wait", "wait_for_reply");
  const card = findStep(def, "card");
  const mail = findStep(def, "email_card");
  if (!card || card.type !== "browse_extract") throw new Error('no browse_extract "card"');
  if (!mail || mail.type !== "email_extract") throw new Error('no email_extract "email_card"');
  // lead_sms / lead_email must still be the lost_branch seller sends. Touching
  // them is out of scope; fail closed if a rebuild renamed them away.
  if (!findStep(def, "lead_sms") || !findStep(def, "lead_email")) {
    throw new Error("lead_sms or lead_email is missing; refusing to rebuild the ladders");
  }

  const ladder = buildLadder(card, mail);
  const kept = trunk.filter((s) => !REPLACED_TRUNK_IDS.includes(s.id as (typeof REPLACED_TRUNK_IDS)[number]));
  const at = kept.findIndex((s) => s.id === INSERT_AFTER_ID);
  if (at < 0) throw new Error(`${INSERT_AFTER_ID} disappeared while rewriting the trunk`);
  kept.splice(at + 1, 0, ladder);
  def.steps = kept;
  // A report captured during a rung must not be replaced by bp_wait's
  // timeout. An unset flag still runs the wait (notEquals passes).
  reportWait.when = { var: "cr_report_held", notEquals: "1" };
  return [
    `remove ${REPLACED_TRUNK_IDS.join(", ")} (one team text, not three)`,
    `insert ${LADDER_ID} after ${INSERT_AFTER_ID}, before bp_wait: 4 checks, 15 min apart, card screenshot on the team text`
  ];
}
