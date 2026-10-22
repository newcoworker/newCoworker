/**
 * Recovery for an extract step whose model answer came back with no usable
 * field values while the triggering payload clearly had the lead.
 *
 * The 2026-10-22 KYP Ads run billed a normal-sized Gemini answer and still
 * stored every field as "". Downstream steps then skipped the contact and
 * the text, and the owner alert rendered as punctuation. This module retries
 * the model once and, if that is still empty, copies the raw labeled fields
 * (name, phone, email, and the rest of the form) without inventing judgment
 * answers such as commit_50 or bad_fit.
 */
import { isPlaceholderLeadName, renderTemplate } from "./engine.ts";

/** Appended to the extraction prompt on the single empty-answer retry. */
export const EMPTY_EXTRACT_RETRY_HINT =
  "The previous answer had no usable field values. Read the content again and return the JSON object with the values that are actually present. Do not leave a field empty when the content states it.";

const BOOKKEEPING_KEYS = new Set([
  "channel",
  "url",
  "from",
  "event_id",
  "test_mode",
  "windowText",
  "image",
  "message_id",
  "thread_id"
]);

const BLANK_SENTINELS = new Set(["", "none", "n/a", "na", "null", "unknown"]);

const NOTES_CAP = 500;

const LINE_RE = /^([A-Za-z][A-Za-z0-9 _./-]{0,60}):\s*(\S(?:.*\S)?)\s*$/;

const NAME_ALIASES = ["name", "full_name"];
const PHONE_ALIASES = ["phone", "phone_number", "mobile", "cell", "telephone", "mobile_phone"];
const EMAIL_ALIASES = ["email", "email_address"];

export type GeminiPart = { text?: string; thought?: boolean };

type RawEntry = { norm: string; stripped: string; label: string; value: string };

type FieldKind = "notes" | "email" | "phone" | "name" | "text";

/**
 * Candidate text for a Gemini JSON call. Thought parts are kept out of the
 * answer when a real answer part exists: concatenating them used to make the
 * first `{` a thought fragment, and the parser then discarded the real object.
 * When the answer parts are blank, thought text is the only place the JSON
 * might be, so it is used rather than returning nothing.
 */
export function geminiAnswerText(parts: readonly GeminiPart[] | undefined): string {
  if (!parts || parts.length === 0) return "";
  const answer = parts
    .filter((p) => p.thought !== true)
    .map((p) => p.text ?? "")
    .join("");
  if (answer.trim().length > 0) return answer;
  return parts.map((p) => p.text ?? "").join("");
}

function isBookkeepingKey(key: string): boolean {
  return key.startsWith("__") || BOOKKEEPING_KEYS.has(key);
}

function isBlankSentinel(value: string): boolean {
  return BLANK_SENTINELS.has(value.trim().toLowerCase());
}

function isBlankExtracted(value: string): boolean {
  return isBlankSentinel(value) || isPlaceholderLeadName(value);
}

function extractionAllMissing(
  fields: { name: string }[],
  values: Record<string, string>
): boolean {
  if (fields.length === 0) return false;
  return fields.every((f) => isBlankExtracted(values[f.name] ?? ""));
}

function triggerHasLeadData(trigger: Record<string, unknown> | null | undefined): boolean {
  if (!trigger || typeof trigger !== "object") return false;
  const windowText = typeof trigger.windowText === "string" ? trigger.windowText.trim() : "";
  if (windowText.length >= 40) return true;
  if (windowText && (/\d{7,}/.test(windowText) || windowText.includes("@"))) return true;
  if (windowText && windowTextHasLabeledLead(windowText)) return true;
  for (const [key, value] of Object.entries(trigger)) {
    if (isBookkeepingKey(key)) continue;
    if (typeof value === "string" && value.trim()) return true;
    if (typeof value === "number" || typeof value === "boolean") return true;
  }
  return false;
}

function windowTextHasLabeledLead(windowText: string): boolean {
  for (const line of windowText.split(/\r?\n/)) {
    const match = line.trim().match(LINE_RE);
    if (!match) continue;
    if (!isBookkeepingKey(normKey(match[1]))) return true;
  }
  return false;
}

function normKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function stripPrefix(norm: string): string {
  return norm.replace(/^(?:lead|contact|customer|guest|invitee|client)_/, "");
}

function fieldKind(fieldName: string): FieldKind {
  const stripped = stripPrefix(normKey(fieldName));
  if (stripped === "notes" || stripped === "note" || stripped.endsWith("_notes")) return "notes";
  if (stripped === "email" || stripped.endsWith("_email")) return "email";
  if (
    stripped === "phone" ||
    stripped === "mobile" ||
    stripped === "cell" ||
    stripped.endsWith("_phone") ||
    stripped.endsWith("_mobile") ||
    stripped.endsWith("_cell")
  ) {
    return "phone";
  }
  if (stripped === "name" || stripped === "full_name" || stripped.endsWith("_full_name")) {
    return "name";
  }
  return "text";
}

function addRaw(
  bag: Map<string, RawEntry>,
  entries: RawEntry[],
  label: string,
  value: string
): void {
  if (isBookkeepingKey(label)) return;
  const norm = normKey(label);
  // "From" is not the bookkeeping key "from" until it is normalized, and a
  // key that is only punctuation normalizes to nothing.
  if (!norm || isBookkeepingKey(norm)) return;
  if (bag.has(norm)) return;
  const stripped = stripPrefix(norm);
  const entry: RawEntry = { norm, stripped, label: label.trim(), value };
  entries.push(entry);
  bag.set(norm, entry);
  if (stripped !== norm && !bag.has(stripped)) bag.set(stripped, entry);
}

function addLines(bag: Map<string, RawEntry>, entries: RawEntry[], text: string): void {
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(LINE_RE);
    if (!match) continue;
    addRaw(bag, entries, match[1], match[2]);
  }
}

function collectRaw(
  trigger: Record<string, unknown>,
  sourceText: string
): { bag: Map<string, RawEntry>; entries: RawEntry[] } {
  const bag = new Map<string, RawEntry>();
  const entries: RawEntry[] = [];
  for (const [key, value] of Object.entries(trigger)) {
    if (key === "windowText") continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) addRaw(bag, entries, key, trimmed);
    } else if (typeof value === "number" || typeof value === "boolean") {
      addRaw(bag, entries, key, String(value));
    }
  }
  if (typeof trigger.windowText === "string") addLines(bag, entries, trigger.windowText);
  addLines(bag, entries, sourceText);
  return { bag, entries };
}

function usableName(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && !isBlankSentinel(trimmed) && !isPlaceholderLeadName(trimmed);
}

function usablePhone(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && !isBlankSentinel(trimmed) && /\d/.test(trimmed);
}

function usableEmail(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && !isBlankSentinel(trimmed) && trimmed.includes("@");
}

function usableText(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && !isBlankSentinel(trimmed);
}

function lookupKeys(fieldName: string, aliases: string[]): string[] {
  const norm = normKey(fieldName);
  const stripped = stripPrefix(norm);
  const keys = [norm, stripped, ...aliases];
  return keys.filter((key, index) => key.length > 0 && keys.indexOf(key) === index);
}

function matching(
  bag: Map<string, RawEntry>,
  keys: string[],
  ok: (value: string) => boolean
): RawEntry[] {
  const seen = new Set<string>();
  const found: RawEntry[] = [];
  for (const key of keys) {
    const entry = bag.get(key);
    if (!entry || seen.has(entry.norm) || !ok(entry.value)) continue;
    seen.add(entry.norm);
    found.push(entry);
  }
  return found;
}

function firstMatch(
  bag: Map<string, RawEntry>,
  keys: string[],
  ok: (value: string) => boolean
): { value: string; norms: string[] } | null {
  const found = matching(bag, keys, ok);
  if (found.length === 0) return null;
  return { value: found[0].value.trim(), norms: [found[0].norm] };
}

function joinMatch(
  bag: Map<string, RawEntry>,
  keys: string[],
  ok: (value: string) => boolean
): { value: string; norms: string[] } | null {
  const found = matching(bag, keys, ok);
  if (found.length === 0) return null;
  return {
    value: found.map((entry) => entry.value.trim()).join(" "),
    norms: found.map((entry) => entry.norm)
  };
}

function capNotes(text: string): string {
  if (text.length <= NOTES_CAP) return text;
  return text.slice(0, NOTES_CAP) + " (truncated)";
}

function applyRawLeadFallback(
  fields: { name: string }[],
  previous: Record<string, string>,
  trigger: Record<string, unknown>,
  sourceText: string
): { values: Record<string, string>; filled: string[] } {
  const values: Record<string, string> = {};
  for (const field of fields) values[field.name] = previous[field.name] ?? "";
  const { bag, entries } = collectRaw(trigger, sourceText);
  const consumed = new Set<string>();
  const chosen = new Map<string, string>();

  const remember = (fieldName: string, picked: { value: string; norms: string[] } | null): void => {
    if (!picked) return;
    chosen.set(fieldName, picked.value);
    for (const norm of picked.norms) consumed.add(norm);
  };

  for (const field of fields) {
    const kind = fieldKind(field.name);
    if (kind === "notes") continue;
    if (kind === "name") {
      const full = firstMatch(bag, lookupKeys(field.name, NAME_ALIASES), usableName);
      remember(field.name, full ?? joinMatch(bag, ["first_name", "last_name"], usableName));
    } else if (kind === "phone") {
      remember(field.name, firstMatch(bag, lookupKeys(field.name, PHONE_ALIASES), usablePhone));
    } else if (kind === "email") {
      const picked = firstMatch(bag, lookupKeys(field.name, EMAIL_ALIASES), usableEmail);
      remember(
        field.name,
        picked ? { value: picked.value.toLowerCase(), norms: picked.norms } : null
      );
    } else {
      remember(field.name, firstMatch(bag, lookupKeys(field.name, []), usableText));
    }
  }

  for (const field of fields) {
    if (fieldKind(field.name) !== "notes") continue;
    const direct = firstMatch(bag, lookupKeys(field.name, ["notes", "note"]), usableText);
    if (direct) {
      chosen.set(field.name, capNotes(direct.value));
      for (const norm of direct.norms) consumed.add(norm);
      continue;
    }
    const leftovers = entries.filter(
      (entry) => !consumed.has(entry.norm) && usableText(entry.value)
    );
    const text = leftovers.map((entry) => `${entry.label}: ${entry.value}`).join("\n");
    for (const entry of leftovers) consumed.add(entry.norm);
    if (!text) continue;
    chosen.set(field.name, capNotes(text));
  }

  const filled: string[] = [];
  for (const field of fields) {
    const value = chosen.get(field.name);
    if (value === undefined) continue;
    values[field.name] = value;
    filled.push(field.name);
  }

  return { values, filled };
}

/**
 * One extra model call when the first answer is all-missing and the trigger
 * clearly has lead data. If that retry is still empty, copy the raw fields.
 * `filled` names only the fields the raw map actually set.
 */
export async function recoverEmptyExtraction(
  fields: { name: string }[],
  firstValues: Record<string, string>,
  ctx: {
    modelRan: boolean;
    trigger: Record<string, unknown> | null | undefined;
    sourceText: string;
  },
  retry: () => Promise<Record<string, string>>
): Promise<{ values: Record<string, string>; filled: string[] }> {
  let values = { ...firstValues };
  let retriesUsed = 0;
  while (
    ctx.modelRan &&
    retriesUsed < 1 &&
    ctx.sourceText.trim().length > 0 &&
    triggerHasLeadData(ctx.trigger) &&
    extractionAllMissing(fields, values)
  ) {
    retriesUsed += 1;
    values = await retry();
  }
  if (ctx.trigger && extractionAllMissing(fields, values) && triggerHasLeadData(ctx.trigger)) {
    return applyRawLeadFallback(fields, values, ctx.trigger, ctx.sourceText);
  }
  return { values, filled: [] };
}

const MANUAL_LEAD_ALERT =
  "A new lead came in, but the automatic read came back empty, so no contact was saved and no text was sent. Please handle this lead yourself.";

const RAW_LEAD_CAP = 1200;

function rawLeadText(scope: Record<string, unknown>): string | null {
  const trigger = scope.trigger;
  if (!trigger || typeof trigger !== "object") return null;
  const record = trigger as Record<string, unknown>;
  const windowText = typeof record.windowText === "string" ? record.windowText.trim() : "";
  if (windowText) {
    if (windowText.length > RAW_LEAD_CAP) {
      return windowText.slice(0, RAW_LEAD_CAP) + "\n(truncated)";
    }
    return windowText;
  }
  const lines: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (isBookkeepingKey(key)) continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) continue;
      lines.push(`${key}: ${trimmed}`);
    } else if (typeof value === "number" || typeof value === "boolean") {
      lines.push(`${key}: ${String(value)}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

function manualLeadAlert(scope: Record<string, unknown>): string {
  const raw = rawLeadText(scope);
  if (!raw) return `${MANUAL_LEAD_ALERT}\nNo raw lead fields were attached to this run.`;
  return `${MANUAL_LEAD_ALERT}\nRaw lead data:\n${raw}`;
}

/**
 * Render an owner or team alert. When every placeholder is empty, the
 * template's leftover punctuation ("New lead:, / .") is not sent. The owner
 * gets a plain alert that the lead needs a person, plus the raw lead data.
 * A message with no placeholders that renders blank is still an authoring
 * error.
 */
export function resolveNotificationMessage(
  template: string,
  scope: Record<string, unknown>
): { ok: true; message: string } | { ok: false } {
  const paths: string[] = [];
  const re = /\{\{\s*([\w.]+)\s*\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(template))) paths.push(match[1]);
  if (
    paths.length > 0 &&
    paths.every((path) => renderTemplate(`{{${path}}}`, scope).trim() === "")
  ) {
    return { ok: true, message: manualLeadAlert(scope) };
  }
  const rendered = renderTemplate(template, scope, { collapseEmpty: true }).trim();
  if (!rendered) return { ok: false };
  return { ok: true, message: rendered };
}
