/**
 * Stop a dashboard-chat reply from stating a write or a phone instruction
 * this turn cannot back.
 *
 * A prompt line already told the model not to claim an unstaged automation
 * change. On BA Fitness (2026-09-23) it still narrated staged wording, a
 * saved knowledge section, and a test call to the owner's personal cell.
 * The check below runs on the finished text and appends a correction when
 * the tool results for the turn do not back the claim.
 *
 * A correction may only assert facts derivable from this turn's tool
 * results or from stored rows: the coworker number, a recipient this turn
 * already used, or a phone that belongs to a contact, calendar guest, or
 * employee. A phone that merely sits near the words "call" or "text" (a
 * client preview, a reminder, a To: line) is not a test instruction.
 */

export type ToolTurnFact = {
  name: string;
  ok: boolean;
  applied: boolean;
  staged: boolean;
};

export function toolTurnFact(name: string, result: unknown): ToolTurnFact {
  const r =
    result && typeof result === "object"
      ? (result as { ok?: unknown; applied?: unknown; staged?: unknown; confirmationToken?: unknown })
      : {};
  let ok = r.ok === true;
  const applied = r.applied === true;
  let staged =
    ok && !applied && (r.staged === true || typeof r.confirmationToken === "string");
  // Bridged tools wrap the handler payload as { ok: true, data }: a
  // knowledge replace waiting on the owner's yes arrives as data.updated
  // false with needs_confirmation true, and it wrote nothing, so it must
  // not back a "saved knowledge" claim the way an applied write does.
  const data =
    result && typeof result === "object"
      ? ((result as { data?: unknown }).data as Record<string, unknown> | undefined)
      : undefined;
  if (data && typeof data === "object") {
    if (data.needs_confirmation === true) {
      ok = false;
      staged = true;
    } else if (data.updated === false) {
      ok = false;
    }
  }
  return { name, ok, applied, staged };
}

export type ClaimGroundingInput = {
  facts: readonly ToolTurnFact[];
  draftCount: number;
  /** Business DID. Null skips the test-number check (we do not know the right one). */
  coworkerDid: string | null;
  /** True when set_flow_enabled is declared on this turn. */
  canToggleFlows: boolean;
  /**
   * Phones this turn already used as a send_sms / schedule_text / place_call
   * recipient. A test-number correction must not scold one of them.
   */
  recipientPhones?: readonly string[];
  /**
   * Phones that resolve to a stored contact, calendar guest, or employee.
   * Same rule as recipientPhones: they are real people, not a test line.
   */
  knownContactPhones?: readonly string[];
  /** Fired once per appended correction, with a stable kind name. */
  onCorrection?: (kind: string) => void;
};

const APPLIED_CLAIM =
  /\b(?:i(?:'ve| have)|i)\s+(?:just\s+)?(?:updated|changed|edited|saved|applied|rewrote)\b[^.\n]{0,140}\b(?:automation|flow|aiflow|wording)\b/i;
const STAGED_CLAIM = /\b(?:i(?:'ve| have)|i)\s+(?:just\s+)?staged\b/i;
const KNOWLEDGE_CLAIM =
  /\b(?:saved|updated|ingested)\b[^.\n]{0,80}\b(?:memory|knowledge)\b/i;
const DRAFT_CARD_CLAIM = /open in aiflows builder/i;
const CANNOT_TOGGLE_CLAIM =
  /\b(?:cannot|can't|do not have|don't have)\b[^.\n]{0,80}\b(?:toggle|turn on|turn off|enable|disable|delete)\b[^.\n]{0,80}\b(?:automation|flow|workflow)s?\b/i;
const PHONE_IN_TEXT =
  /(?:\+?1[\s.-]*)?(?:\(\d{3}\)|\d{3})[\s.-]*\d{3}[\s.-]*\d{4}/;
const TEST_INTENT =
  /\b(?:test|try\s+(?:it|out)|hear\s+(?:her|quinn|the\s+coworker)|demo)\b/i;
/**
 * An imperative to the owner that points at the number: clause-initial
 * call/text/dial in the text that leads up to the phone. "coaching call"
 * and "send this text to Patrick" do not match.
 */
const AIMED_AT_NUMBER =
  /(?:^|[,:;]\s*|\b(?:please|just)\s+)(?:call|text|dial)\b[^.\n]{0,80}$/i;
const QUOTED_SPAN = /"[^"\n]*"|“[^”\n]*”/g;

const RECIPIENT_TOOL_NAMES = new Set(["send_sms", "send_whatsapp", "schedule_text", "place_call"]);

function digits(value: string): string {
  return value.replace(/\D/g, "");
}

function samePhone(a: string, b: string): boolean {
  const right = digits(b);
  if (right.length < 10) return false;
  return digits(a).slice(-10) === right.slice(-10);
}

function hasFact(
  facts: readonly ToolTurnFact[],
  name: string,
  pred: (fact: ToolTurnFact) => boolean
): boolean {
  return facts.some((fact) => fact.name === name && pred(fact));
}

/** Phone-shaped strings in a reply, in order, for a stored-row lookup. */
export function phoneCandidates(text: string): string[] {
  const phones = new RegExp(PHONE_IN_TEXT.source, "g");
  const out: string[] = [];
  for (let match = phones.exec(text); match; match = phones.exec(text)) {
    out.push(match[0].trim());
  }
  return out;
}

/**
 * True when the reply might be telling the owner to call or text a number
 * to test the coworker, so a stored-phone lookup is worth doing.
 */
export function replyMightNameATestNumber(text: string): boolean {
  return TEST_INTENT.test(text) && /\b(?:call|text|dial)\b/i.test(text) && PHONE_IN_TEXT.test(text);
}

/** Recipient phone from a tool call this turn, or null when the call has none. */
export function recipientPhoneFromToolCall(
  name: string,
  args: Record<string, unknown> | null | undefined
): string | null {
  if (!RECIPIENT_TOOL_NAMES.has(name) || !args) return null;
  for (const key of ["to", "toE164", "phone"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function excludedPhoneRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith(">") || /^(?:\*\*|__)?to\s*:/i.test(trimmed)) {
      ranges.push([offset, offset + line.length]);
    }
    offset += line.length + 1;
  }
  const quotes = new RegExp(QUOTED_SPAN.source, "g");
  for (let match = quotes.exec(text); match; match = quotes.exec(text)) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

function indexExcluded(ranges: Array<[number, number]>, index: number): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

/** A "To:" label sitting immediately in front of the phone, including **To:**. */
function toLabelBefore(text: string, phoneIndex: number): boolean {
  return /(?:\*\*|__)?\bto\s*:\s*$/i.test(text.slice(0, phoneIndex));
}

function sentenceBounds(text: string, index: number): [number, number] {
  let start = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === "\n" || ch === "." || ch === "!" || ch === "?") {
      start = i + 1;
      break;
    }
  }
  let end = text.length;
  for (let i = index; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\n" || ch === "." || ch === "!" || ch === "?") {
      end = i;
      break;
    }
  }
  return [start, end];
}

/**
 * The sentence tells the owner to call, text, or dial this number in order
 * to test the coworker. Previews and reminders do not.
 */
function isOwnerTestInstruction(text: string, phoneIndex: number): boolean {
  const [start] = sentenceBounds(text, phoneIndex);
  const sentence = text.slice(start, phoneIndex);
  if (!TEST_INTENT.test(text.slice(start, sentenceBounds(text, phoneIndex)[1]))) return false;
  return AIMED_AT_NUMBER.test(sentence.trim());
}

function listed(phones: readonly string[] | undefined, raw: string): boolean {
  return (phones ?? []).some((phone) => samePhone(raw, phone));
}

/** Append honest corrections. Returns the original text when every claim is backed. */
export function groundUncommittedClaims(content: string, input: ClaimGroundingInput): string {
  const text = content.trim();
  if (!text) return content;
  const notes: string[] = [];
  const note = (kind: string, line: string) => {
    notes.push(line);
    input.onCorrection?.(kind);
  };
  const applied = hasFact(input.facts, "edit_aiflow", (fact) => fact.applied);
  const staged = hasFact(input.facts, "edit_aiflow", (fact) => fact.staged || fact.applied);
  if (APPLIED_CLAIM.test(text) && !applied) {
    note(
      "automation_write",
      "Correction: this turn did not change an automation. Nothing was saved or applied."
    );
  }
  if (STAGED_CLAIM.test(text) && !staged) {
    note("automation_stage", "Correction: this turn did not stage an automation change.");
  }
  if (
    KNOWLEDGE_CLAIM.test(text) &&
    !hasFact(input.facts, "update_business_knowledge", (fact) => fact.ok)
  ) {
    note(
      "knowledge_write",
      "Correction: this turn did not write a knowledge section. A memory save is confirmed in its own line only after it lands."
    );
  }
  if (DRAFT_CARD_CLAIM.test(text) && input.draftCount === 0) {
    note("draft_create", "Correction: this turn did not create an AiFlows draft.");
  }
  if (
    input.canToggleFlows &&
    CANNOT_TOGGLE_CLAIM.test(text) &&
    !hasFact(input.facts, "set_flow_enabled", (fact) => fact.ok)
  ) {
    note(
      "flow_toggle",
      "Correction: this chat can turn an automation on or off. It cannot delete one. Use /dashboard/aiflows to delete, and nothing was toggled on this turn."
    );
  }
  if (input.coworkerDid) {
    const bad: string[] = [];
    const excluded = excludedPhoneRanges(text);
    const phones = new RegExp(PHONE_IN_TEXT.source, "g");
    for (let match = phones.exec(text); match; match = phones.exec(text)) {
      const raw = match[0];
      if (indexExcluded(excluded, match.index)) continue;
      if (toLabelBefore(text, match.index)) continue;
      if (!isOwnerTestInstruction(text, match.index)) continue;
      if (samePhone(raw, input.coworkerDid)) continue;
      if (listed(input.recipientPhones, raw) || listed(input.knownContactPhones, raw)) continue;
      bad.push(raw.trim());
    }
    if (bad.length > 0) {
      note(
        "test_number",
        `Correction: to test the coworker, call ${input.coworkerDid}. Do not use ${bad[0]}.`
      );
    }
  }
  if (notes.length === 0) return content;
  return `${text}\n\n${notes.join("\n")}`;
}
