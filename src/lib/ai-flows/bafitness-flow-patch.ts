/**
 * Surgical patches for BA Fitness flows. Live definitions stay the source
 * of truth: these functions edit the row in place and are idempotent.
 *
 * Morning Connect fires on any title that contains "Connect", greets the
 * first name from that title, and is written as Brett.
 *
 * Outreach flows gain a check_calendar step so a person already on a
 * calendar the business reads is not pitched a booking.
 *
 * Clinic-sheet missed calls get one Quinn text. Booking links lose the
 * misspelled strategy-call slug.
 */
import type { AiFlowDefinition } from "@/lib/ai-flows/schema";

export const BAFITNESS_MORNING_CONNECT_NAMES = [
  "BA Fitness Morning Connect",
  "T3Body Morning Connect"
] as const;

export const BAFITNESS_OUTREACH_FLOW_NAMES = [
  "Partnered Clinic New Patient Outreach (Quinn Call + Text Automations)",
  "FB Patient LEAD + Clinic Quinn call",
  "Adapted automation",
  "Holiday Head Start Promo (Quinn Text)"
] as const;

/** Outlook mailbox that sends as redacted08@example.com. */
export const BAFITNESS_COACHBRETT_CONNECTION_ID = "4c8f27c4-fadf-4d6c-b380-090324a1edb4";
/** Google mailbox that sends as redacted05@example.com. */
export const T3BODY_BRETT_CONNECTION_ID = "e8c68aa9-ed39-4ca1-a2b1-94c391058af9";

export const CLINIC_PATIENT_BOOKING_URL =
  "https://cal.com/coachbrett/intro-to-10-day-wellness-coaching";
export const FB_PATIENT_BOOKING_URL =
  "https://cal.com/coachbrett/glp-1-weight-loss-strategy-call";
export const CLINIC_OWNER_BOOKING_URL =
  "https://cal.com/coachbrett/glp-1-clinic-coaching-partnership";

/** The slug Quinn was told to use, with "weight" misspelled. */
export const MISSPELLED_BOOKING_SLUG = "glp-1-wieght-loss-strategy-call";

export const CALENDAR_CHECK_STEP_ID = "s_calendar_check";
export const CALENDAR_CHECK_SAVE_AS = "already_scheduled";

export const CONNECT_TITLE_CONDITION = {
  type: "contains" as const,
  value: "Connect",
  caseInsensitive: true
};

const MISSED_CALL_OUTCOMES = new Set(["no_answer", "not_placed", "failed"]);

export const QUINN_MISSED_CALL_SMS =
  "Hi {{vars.lead_name.first}}, this is Quinn with Coach Brett at BA Fitness. " +
  "I tried to reach you about the complimentary 10-day coaching included with {{vars.clinic_name}}. " +
  `You can book your intro call here: ${CLINIC_PATIENT_BOOKING_URL} ` +
  "Reply stop if you would rather I close this out.";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function morningConnectSender(flowName: string): {
  fromConnectionId: string;
  signoff: string;
} {
  if (flowName === "T3Body Morning Connect") {
    return {
      fromConnectionId: T3BODY_BRETT_CONNECTION_ID,
      signoff: "Brett Douglas with T3 Body"
    };
  }
  return {
    fromConnectionId: BAFITNESS_COACHBRETT_CONNECTION_ID,
    signoff: "Brett Douglas with BA Fitness"
  };
}

export function morningConnectSms(signoff: string): string {
  return (
    `Good morning {{trigger.client_first_name}}! This is ${signoff}. ` +
    "Quick confirmation for today's coaching call. Please reply if you'll be there, " +
    "or let me know if you need to cancel or reschedule."
  );
}

export function morningConnectEmail(signoff: string): string {
  return (
    "Hi {{trigger.client_first_name}},\n\n" +
    "Quick confirmation for today's coaching call. Please reply to this email to confirm you'll be there, " +
    "or let me know if you need to cancel or reschedule.\n\n" +
    signoff
  );
}

function walkSteps(steps: unknown, visit: (step: Json, siblings: Json[]) => void): void {
  if (!Array.isArray(steps)) return;
  for (const step of steps) {
    if (!isRecord(step)) continue;
    visit(step, steps as Json[]);
    if (Array.isArray(step.else)) walkSteps(step.else, visit);
    if (Array.isArray(step.branches)) {
      for (const branch of step.branches) {
        if (isRecord(branch) && Array.isArray(branch.steps)) walkSteps(branch.steps, visit);
      }
    }
  }
}

function hasCalendarCheck(definition: Json): boolean {
  let found = false;
  walkSteps(definition.steps, (step) => {
    if (step.id === CALENDAR_CHECK_STEP_ID || step.type === "check_calendar") found = true;
  });
  return found;
}

/**
 * Title filter becomes "contains Connect". The guest text and the no-phone
 * email are rewritten as Brett and greet {{trigger.client_first_name}}.
 * The email is pinned to that calendar's mailbox.
 */
export function patchMorningConnectDefinition(
  definition: unknown,
  flowName: string
): AiFlowDefinition {
  const next = clone(definition) as Json;
  const sender = morningConnectSender(flowName);
  const trigger = isRecord(next.trigger) ? next.trigger : null;
  if (trigger) {
    trigger.conditions = [CONNECT_TITLE_CONDITION];
  }
  walkSteps(next.steps, (step) => {
    if (step.type === "send_sms" && step.to === "{{trigger.guest_phone}}") {
      step.body = morningConnectSms(sender.signoff);
    }
    if (step.type === "send_email" && step.to === "{{trigger.guest_email}}") {
      step.body = morningConnectEmail(sender.signoff);
      step.fromConnectionId = sender.fromConnectionId;
    }
  });
  return next as unknown as AiFlowDefinition;
}

export function calendarCheckBinding(flowName: string): {
  emailTemplate: string;
  phoneTemplate: string;
  nameTemplate: string;
} {
  if (flowName === "Holiday Head Start Promo (Quinn Text)") {
    return {
      emailTemplate: "{{vars.subscriber_email}}",
      phoneTemplate: "{{vars.subscriber_phone}}",
      nameTemplate: "{{vars.subscriber_name}}"
    };
  }
  return {
    emailTemplate: "{{vars.lead_email}}",
    phoneTemplate: "{{vars.lead_phone}}",
    nameTemplate: "{{vars.lead_name}}"
  };
}

function calendarCheckStep(flowName: string): Json {
  return {
    id: CALENDAR_CHECK_STEP_ID,
    type: "check_calendar",
    ...calendarCheckBinding(flowName),
    days: 14,
    saveAs: CALENDAR_CHECK_SAVE_AS
  };
}

/**
 * Insert check_calendar immediately after the first extract_text, so the
 * lookup sees the name, email, and phone that step just saved. A second
 * apply finds the step and leaves the definition alone.
 */
export function insertCalendarCheck(definition: unknown, flowName: string): AiFlowDefinition {
  const next = clone(definition) as Json;
  if (hasCalendarCheck(next)) return next as unknown as AiFlowDefinition;
  const steps = Array.isArray(next.steps) ? (next.steps as Json[]) : [];
  const extractAt = steps.findIndex((step) => step.type === "extract_text");
  const at = extractAt === -1 ? 0 : extractAt + 1;
  steps.splice(at, 0, calendarCheckStep(flowName));
  next.steps = steps;
  return next as unknown as AiFlowDefinition;
}

function whenEquals(step: Json): string | null {
  const when = step.when;
  if (!isRecord(when)) return null;
  return typeof when.equals === "string" ? when.equals : null;
}

function outcomeVar(step: Json): string {
  return typeof step.saveAs === "string" && step.saveAs.trim() ? step.saveAs : "call_outcome";
}

/**
 * After each AI call, a missed, unplaced, or failed dial texts the patient
 * as Quinn from the business number. An existing text is rewritten to that
 * copy. A call with no such text gets the three outcome texts inserted
 * after it. Answered calls are left alone.
 */
export function normalizeClinicMissedCallTexts(definition: unknown): AiFlowDefinition {
  const next = clone(definition) as Json;
  walkSteps(next.steps, (step, siblings) => {
    if (step.type === "send_sms" && MISSED_CALL_OUTCOMES.has(whenEquals(step) ?? "")) {
      step.body = QUINN_MISSED_CALL_SMS;
    }
  });
  walkSteps(next.steps, (step, siblings) => {
    if (step.type !== "place_ai_call") return;
    const variable = outcomeVar(step);
    const present = new Set(
      siblings
        .filter((other) => isRecord(other) && other.type === "send_sms")
        .map((other) => whenEquals(other))
        .filter((value): value is string => Boolean(value))
    );
    const callIndex = siblings.indexOf(step);
    let insertAt = callIndex + 1;
    for (const outcome of MISSED_CALL_OUTCOMES) {
      if (present.has(outcome)) continue;
      siblings.splice(insertAt, 0, {
        id: `${String(step.id)}_${outcome}`,
        type: "send_sms",
        to: "{{vars.lead_phone}}",
        body: QUINN_MISSED_CALL_SMS,
        when: { var: variable, equals: outcome }
      });
      insertAt += 1;
    }
  });
  return next as unknown as AiFlowDefinition;
}

const CURRENT_LINKS = [
  "Booking links (current):",
  `Clinic sheet patients: ${CLINIC_PATIENT_BOOKING_URL}`,
  `Facebook ad patient leads: ${FB_PATIENT_BOOKING_URL}`,
  `Clinic owners: ${CLINIC_OWNER_BOOKING_URL}`
].join("\n");

/**
 * True when the text contains that exact booking page. Host and path are
 * compared after parsing, so a lookalike host or a URL that merely mentions
 * the path does not count.
 */
function textHasExactBookingUrl(text: string, expected: string): boolean {
  const wanted = new URL(expected);
  const wantedPath = wanted.pathname.replace(/\/+$/, "");
  const matches = text.match(/https?:\/\/[^\s<>"']+/gi);
  if (!matches) return false;
  for (const raw of matches) {
    let found: URL;
    try {
      found = new URL(raw.replace(/[),.;]+$/, ""));
    } catch {
      continue;
    }
    if (
      found.protocol === wanted.protocol &&
      found.hostname === wanted.hostname &&
      found.pathname.replace(/\/+$/, "") === wantedPath
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Drop the misspelled strategy-call slug. If the three current links are
 * not all still in the text, append them so the removal does not also
 * delete the instruction they belonged to.
 */
export function stripMisspelledBookingLink(
  text: string,
  options?: { appendCurrentLinks?: boolean }
): string {
  if (!text.toLowerCase().includes(MISSPELLED_BOOKING_SLUG)) return text;
  const badUrl = `https://cal.com/coachbrett/${MISSPELLED_BOOKING_SLUG}`;
  let next = text.split(badUrl).join("");
  next = next.split(MISSPELLED_BOOKING_SLUG).join("");
  next = next.replace(/[ \t]{2,}/g, " ");
  next = next.replace(/[ \t]+\n/g, "\n");
  next = next.replace(/\bNOT\s*([.,]|$)/g, "$1");
  next = next.replace(/\n{3,}/g, "\n\n").trim();
  // memory_md gets the current links when the removal would drop them.
  // A memory fact must not: the links block is not what that fact stated,
  // and it would also keep a slug-only fact from being turned off.
  if (options?.appendCurrentLinks === false) return next;
  const hasAll =
    textHasExactBookingUrl(next, CLINIC_PATIENT_BOOKING_URL) &&
    textHasExactBookingUrl(next, FB_PATIENT_BOOKING_URL) &&
    textHasExactBookingUrl(next, CLINIC_OWNER_BOOKING_URL);
  if (hasAll) return `${next}\n`;
  return `${next}\n\n${CURRENT_LINKS}\n`;
}

/**
 * What to write on one memory_facts row. Removes the bad slug only.
 * Turns the fact off when nothing meaningful is left.
 *
 * object_value is included only when the stored value was a non-empty
 * string. An entity-edge fact keeps object_value NULL because
 * object_entity_id is set. Writing "" there fails
 * memory_facts_object_one_of.
 */
export function memoryFactPatch(
  source: string,
  objectValue: string | null
):
  | { active: false }
  | { source_text: string }
  | { source_text: string; object_value: string } {
  const nextSource = stripMisspelledBookingLink(source, { appendCurrentLinks: false }).trim();
  const storedObject =
    typeof objectValue === "string" && objectValue.trim() !== "" ? objectValue : null;
  const nextObject =
    storedObject === null
      ? null
      : textHasMisspelledBookingLink(storedObject)
        ? stripMisspelledBookingLink(storedObject, { appendCurrentLinks: false }).trim()
        : storedObject;
  const objectLeft = nextObject !== null && nextObject.trim() !== "";
  if (!nextSource && !objectLeft) return { active: false };
  if (nextObject === null) return { source_text: nextSource };
  return { source_text: nextSource, object_value: nextObject };
}

export function textHasMisspelledBookingLink(text: string | null | undefined): boolean {
  return (text ?? "").toLowerCase().includes(MISSPELLED_BOOKING_SLUG);
}

/** The clinic flow is the only one whose missed-call copy is rewritten. */
export function isClinicSheetFlow(flowName: string): boolean {
  return flowName === "Partnered Clinic New Patient Outreach (Quinn Call + Text Automations)";
}

export function patchBaFitnessFlow(flowName: string, definition: unknown): AiFlowDefinition | null {
  if ((BAFITNESS_MORNING_CONNECT_NAMES as readonly string[]).includes(flowName)) {
    return patchMorningConnectDefinition(definition, flowName);
  }
  if ((BAFITNESS_OUTREACH_FLOW_NAMES as readonly string[]).includes(flowName)) {
    let next = insertCalendarCheck(definition, flowName);
    if (isClinicSheetFlow(flowName)) next = normalizeClinicMissedCallTexts(next);
    return next;
  }
  return null;
}
