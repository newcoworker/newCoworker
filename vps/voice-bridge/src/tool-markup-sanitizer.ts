/**
 * Detector + stripper for raw model tool-call markup in assistant speech.
 *
 * On a partner live-transfer call the model spoke its own tool-call markup
 * aloud ("response:capture_lead{name:Test Lead A}...") and the call dropped
 * before the transfer. The protocol-leak firewall only knew protocol-ERROR
 * phrases ("invalid format", "tool response must be", ...), so literal
 * markup sailed through to Telnyx audio and into the saved transcript.
 *
 * This module is the pure, dependency-free half, mirroring
 * protocol-leak-firewall.ts: the firewall folds detection into its existing
 * clear-and-suppress enforcement (same-message and late-transcription
 * orderings), and voice-transcript.ts strips the span on flush so the saved
 * turn never keeps the markup.
 *
 * The match list is deliberately narrow: an identifier only counts when it
 * is a REGISTERED bridge tool name (or a calendar_* tool) in markup form,
 * plus fenced JSON tool blocks and bare function_call / tool_call JSON.
 * Ordinary speech containing braces or the word "response" never triggers:
 * "recipe{sugar}" and "my response: thanks" are conversation, not markup.
 */

/**
 * Every tool name the bridge can register on a Live session (intake,
 * receptionist, staff, and bridge-local tools). Markup naming one of these
 * is the model reading its own tool protocol aloud. calendar_* is matched
 * by prefix below so a new calendar tool is covered without an edit here.
 */
export const REGISTERED_TOOL_NAMES = [
  "capture_lead",
  "capture_caller_details",
  "transfer_to_owner",
  "end_call",
  "voicemail_reached",
  "press_digits",
  "send_dtmf",
  "send_follow_up_sms",
  "send_follow_up_email",
  "notify_team",
  "schedule_text",
  "business_knowledge_lookup",
  "customer_lookup_by_phone",
  "customer_set_display_name",
  "customer_append_pinned_note",
  "customer_set_birthday",
  "document_share",
  "run_aiflow",
  "start_translator_mode",
  "stop_translator_mode"
] as const;

const TOOL_NAME_SET = new Set<string>(REGISTERED_TOOL_NAMES);

function isRegisteredToolName(name: string): boolean {
  return TOOL_NAME_SET.has(name) || name.startsWith("calendar_");
}

export type ToolMarkupSpan = {
  /** The registered tool the markup named ("function_call" for bare JSON). */
  tool: string;
  /** Character offsets into the scanned text. */
  start: number;
  end: number;
  /** The exact markup text matched. */
  text: string;
};

/**
 * A quote only opens a quoted string where a value or key can start:
 * right after a `:`, `,`, `{`, `(`, `[`, or `=` (ignoring spaces). An
 * apostrophe inside an unquoted pseudo-JSON value ("name:O'Brien",
 * "notes:don't call") follows a letter, so it never opens a string and
 * the span still ends at its closing brace instead of swallowing the
 * rest of the turn.
 */
function opensQuotedValue(text: string, index: number): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t") continue;
    return ch === ":" || ch === "," || ch === "{" || ch === "(" || ch === "[" || ch === "=";
  }
  return false;
}

/**
 * A single quote between two letters is an apostrophe inside a quoted
 * value ("'O'Brien'", "'don't call'"), not the closing delimiter.
 */
function isApostrophe(text: string, index: number): boolean {
  if (text[index] !== "'") return false;
  const prev = text[index - 1] ?? "";
  const next = text[index + 1] ?? "";
  return /[a-z]/i.test(prev) && /[a-z]/i.test(next);
}

/**
 * Scan forward from an opening brace/paren to its matching close, honoring
 * nesting and quoted strings. Returns the index just past the close, or
 * the end of the text when the span is unterminated (a fragment stream can
 * cut markup mid-span; the span still counts and runs to the buffer end).
 */
function scanBalanced(text: string, openIndex: number): number {
  const open = text[openIndex];
  const close = open === "{" ? "}" : ")";
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote && !isApostrophe(text, i)) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && opensQuotedValue(text, i)) quote = ch;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

// response:<tool>{...} / call:<tool>{...} / <tool>{...} / <tool>(...)
// The identifier must be a registered tool name; checked after the match
// so unregistered words in braces stay ordinary speech.
const MARKUP_RE =
  /\b(?:response|call)\s*:\s*([a-z][a-z0-9_]*)\s*([{(])|\b([a-z][a-z0-9_]*)\s*([{(])/gi;

// Fenced code block whose body is a tool call: ```json {"name": "..."} ```
// or a bare {"function_call": ...} / {"tool_call": ...} JSON object.
const FENCED_JSON_RE = /```(?:json)?\s*\{[\s\S]*?\}\s*```/gi;
const BARE_TOOL_JSON_RE = /\{\s*"(?:function_call|tool_call)"\s*:/gi;

/**
 * Every raw tool-call markup span in this text, in order, non-overlapping.
 * Pure and stateless; the firewall accumulates the turn buffer and scans
 * the tail, so markup split across transcription fragments still fires
 * once the closing fragment lands.
 */
export function detectToolMarkup(text: string): ToolMarkupSpan[] {
  if (!text) return [];
  const spans: ToolMarkupSpan[] = [];
  const claimed: Array<[number, number]> = [];
  const overlaps = (start: number, end: number) =>
    claimed.some(([s, e]) => start < e && end > s);
  const claim = (tool: string, start: number, end: number) => {
    if (overlaps(start, end)) return;
    claimed.push([start, end]);
    spans.push({ tool, start, end, text: text.slice(start, end) });
  };

  // Fenced JSON first: its braces would otherwise match the bare-JSON and
  // identifier scans piecemeal.
  for (const match of text.matchAll(FENCED_JSON_RE)) {
    const body = match[0];
    if (!/"(?:function_call|tool_call|name)"\s*:/.test(body)) continue;
    const nameMatch = /"name"\s*:\s*"([a-z][a-z0-9_]*)"/i.exec(body);
    const tool =
      nameMatch && isRegisteredToolName(nameMatch[1]!.toLowerCase())
        ? nameMatch[1]!.toLowerCase()
        : "function_call";
    claim(tool, match.index, match.index + body.length);
  }

  for (const match of text.matchAll(BARE_TOOL_JSON_RE)) {
    const end = scanBalanced(text, match.index);
    claim("function_call", match.index, end);
  }

  for (const match of text.matchAll(MARKUP_RE)) {
    const name = (match[1] ?? match[3] ?? "").toLowerCase();
    if (!isRegisteredToolName(name)) continue;
    const openIndex = match.index + match[0].length - 1;
    const end = scanBalanced(text, openIndex);
    claim(name, match.index, end);
  }

  return spans.sort((a, b) => a.start - b.start);
}

/** Marker left in a saved transcript turn where markup was stripped. */
export const TOOL_MARKUP_STRIPPED_MARKER = "[tool markup removed]";

/**
 * Remove every markup span from assistant text, leaving one telemetry
 * marker per removed span so the saved transcript shows something was cut
 * without keeping the leaked payload. Surrounding speech is kept.
 */
export function stripToolMarkup(text: string): { text: string; removed: number } {
  const spans = detectToolMarkup(text);
  if (spans.length === 0) return { text, removed: 0 };
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start);
    out += TOOL_MARKUP_STRIPPED_MARKER;
    cursor = span.end;
  }
  out += text.slice(cursor);
  return { text: out.replace(/[ \t]{2,}/g, " ").trim(), removed: spans.length };
}
