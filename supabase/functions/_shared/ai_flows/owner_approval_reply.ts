/**
 * Owner approval replies, always-allow rules, and email-task handoff.
 *
 * A held action used to accept only the digit the owner was shown, and a
 * bare digit applied to the newest gate. Natural replies ("yes", "no",
 * "skip", "cancel", "always allow") now resolve to the same options, and
 * two open gates never execute: the owner has to name which one.
 *
 * Pure. SMS, dashboard chat, and the email handoff all call this so they
 * cannot disagree on what a reply means.
 */

import {
  APPROVAL_OPTION_DECISIONS,
  type ApprovalGateDecision,
  type ApprovalGateOption,
  parseStoredApprovalOptions
} from "./approval_options.ts";
import { approvalDecisionAck, approvalSmsEligible, timeOf } from "./reply_binding.ts";

const CHANNEL_MARKER_RE = /^\[[^\]]{1,40}\]\s*/;
const APPROVE_WORDS = new Set(["yes", "y", "yeah", "yep", "approve", "approved"]);
const SKIP_WORDS = new Set(["skip"]);
const CANCEL_WORDS = new Set(["no", "nope", "nah", "cancel", "stop", "reject", "deny"]);
const COURTESY = new Set(["please", "thanks", "thank", "you", "now", "send", "do", "it", "this", "that"]);

/** Routine sends an owner may stop confirming one by one. */
const ROUTINE_ACTION_KINDS = new Set([
  "send_sms",
  "send_email",
  "send_whatsapp",
  "notify_owner",
  "notify_lead_owner",
  "owner_email_task"
]);

/**
 * Destructive and money movement stays gated even if a future caller adds
 * the kind to the routine set. Checked before the allowlist.
 */
const BLOCKED_ACTION_FRAGMENTS = ["delete", "billing", "charge", "refund", "payment", "subscription"];

export type OpenApproval = {
  id: string;
  kind: "flow" | "email_task";
  actionLabel: string;
  options: ApprovalGateOption[];
  alwaysAllowEligible: boolean;
  actionKind: string;
  flowId: string | null;
  promptedAtMs: number | null;
};

export type ApprovalReplyResolution =
  | { kind: "none" }
  | { kind: "ask"; text: string }
  | { kind: "refuse_always"; text: string }
  | {
      kind: "decide";
      id: string;
      gateKind: "flow" | "email_task";
      option: ApprovalGateOption;
      decision: ApprovalGateDecision;
      alwaysAllow: boolean;
      actionKind: string;
      flowId: string | null;
      actionLabel: string;
    };

export type ParsedApprovalCommand = {
  alwaysAllow: boolean;
  optionWord: "approve" | "skip" | "cancel" | null;
  digit: number | null;
  remainder: string;
};

export type AlwaysAllowRule = {
  id: string;
  action_kind: string;
  flow_id?: string | null;
  revoked_at?: string | null;
};

export type ApprovalGateInput = {
  id: string;
  updated_at?: string | null;
  context: Record<string, unknown> | null;
};

/** First line of an owner message, without a leading "[Dashboard]" style marker. */
export function ownerCommandText(raw: string): string {
  const withoutMarker = raw.replace(CHANNEL_MARKER_RE, "");
  const firstLine = withoutMarker.split(/\r?\n/)[0];
  return unwrap(firstLine).replace(/\s+/g, " ").trim();
}

function unwrap(text: string): string {
  let s = text.trim();
  for (let i = 0; i < 3; i++) {
    const next = s.replace(/^[*'"]+/, "").replace(/[*'"]+$/, "").trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

function cleanToken(token: string): string {
  return token.replace(/^[^\w]+|[^\w]+$/g, "");
}

function stripCourtesy(tokens: string[]): string[] {
  const out = [...tokens];
  while (out.length > 0 && COURTESY.has(out[out.length - 1])) out.pop();
  return out;
}

function wordOf(token: string): "approve" | "skip" | "cancel" | null {
  if (APPROVE_WORDS.has(token)) return "approve";
  if (SKIP_WORDS.has(token)) return "skip";
  if (CANCEL_WORDS.has(token)) return "cancel";
  return null;
}

/**
 * A reply that is trying to answer a held action, or null when it is
 * ordinary prose (a claim name, a rewrite note, a chat message).
 */
export function parseApprovalCommand(raw: string): ParsedApprovalCommand | null {
  let text = ownerCommandText(raw).toLowerCase();
  if (!text) return null;

  let alwaysAllow = false;
  const always = /^(?:always allow|always approve|yes always)\b/.exec(text);
  if (always) {
    alwaysAllow = true; // pragma: allowlist secret
    text = text.slice(always[0].length).trim();
    if (!text) {
      return { alwaysAllow: true, optionWord: "approve", digit: null, remainder: "" }; // pragma: allowlist secret
    }
  }

  const tokens = text.split(" ").map(cleanToken).filter(Boolean);
  if (tokens.length === 0) return null;

  let digit: number | null = null;
  let start = 0;
  if (/^\d{1,2}$/.test(tokens[0])) {
    const n = Number(tokens[0]);
    if (n >= 1) {
      digit = n;
      start = 1;
    }
  }

  const rest = stripCourtesy(tokens.slice(start));
  if (rest.length === 0) {
    if (digit == null && !alwaysAllow) return null;
    return {
      alwaysAllow,
      optionWord: alwaysAllow ? "approve" : null,
      digit,
      remainder: ""
    };
  }

  const word = wordOf(rest[0]);
  if (!word) {
    if (alwaysAllow) {
      return { alwaysAllow: true, optionWord: "approve", digit, remainder: rest.join(" ") }; // pragma: allowlist secret
    }
    return null;
  }

  return {
    alwaysAllow,
    optionWord: word,
    digit,
    remainder: stripCourtesy(rest.slice(1)).join(" ")
  };
}

export function looksLikeApprovalCommand(raw: string): boolean {
  return parseApprovalCommand(raw) !== null;
}

/**
 * "1 please" is the same decision as "1". The SMS digit block only matches a
 * bare 1-9, so a courtesy word has to come off before that block runs.
 * A second line, a comma note ("1, now"), a name, or a yes/no stays as written.
 */
export function bareApprovalDigit(raw: string): string | null {
  const lines = raw
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 1) return null;
  const line = unwrap(lines[0].replace(CHANNEL_MARKER_RE, "")).replace(/\s+/g, " ").trim();
  if (!line || line.includes(",")) return null;
  const tokens = line.toLowerCase().split(" ").map(cleanToken).filter(Boolean);
  const lead = tokens[0] ?? "";
  if (!/^[1-9]$/.test(lead)) return null;
  if (stripCourtesy(tokens.slice(1)).length > 0) return null;
  return lead;
}

function fold(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function labelMatches(label: string, remainder: string): boolean {
  const hay = fold(label);
  const needle = fold(remainder);
  if (needle.length < 3 || hay.length < 3) return false;
  return hay.includes(needle) || needle.includes(hay);
}

export function approvalDisambiguationText(labels: readonly string[]): string {
  const lines = labels.map((label, i) => `${i + 1}. ${label.trim() || "a pending action"}`);
  return [
    `You have ${labels.length} things waiting, and I did not run any of them.`,
    ...lines,
    'Reply with the number and your decision, like "1 yes" or "2 no".',
    "No cancels that one. Skip drops only that step."
  ].join("\n");
}

export function approvalChoiceText(label: string): string {
  const name = label.trim() || "that action";
  return `I did not run ${name}. Reply yes to approve, skip to drop just that step, or no to cancel.`;
}

export function refuseAlwaysText(label: string): string {
  const name = label.trim() || "that action";
  return `I can't always allow ${name}. Reply yes to approve just this once, or no to cancel.`;
}

function optionForWord(
  word: "approve" | "skip" | "cancel",
  options: readonly ApprovalGateOption[]
): ApprovalGateOption | null {
  if (word === "approve") return options.includes("approve") ? "approve" : null;
  if (word === "skip") return options.includes("skip") ? "skip" : null;
  return options.includes("cancel") ? "cancel" : null;
}

function decideGate(
  gate: OpenApproval,
  option: ApprovalGateOption,
  alwaysAllow: boolean
): ApprovalReplyResolution {
  if (alwaysAllow && option !== "approve") {
    return { kind: "ask", text: approvalChoiceText(gate.actionLabel) };
  }
  if (alwaysAllow && !gate.alwaysAllowEligible) {
    return { kind: "refuse_always", text: refuseAlwaysText(gate.actionLabel) };
  }
  return {
    kind: "decide",
    id: gate.id,
    gateKind: gate.kind,
    option,
      decision: APPROVAL_OPTION_DECISIONS[option],
      alwaysAllow,
      actionKind: gate.actionKind,
    flowId: gate.flowId,
    actionLabel: gate.actionLabel
  };
}

/**
 * Bind one reply to one open gate. `none` means this text is not an
 * approval command (or there is nothing open). `ask` and `refuse_always`
 * execute nothing. `decide` names exactly one gate.
 */
export function resolveOwnerApprovalReply(
  raw: string,
  gates: readonly OpenApproval[]
): ApprovalReplyResolution {
  const parsed = parseApprovalCommand(raw);
  if (!parsed || gates.length === 0) return { kind: "none" };

  let pool = [...gates];
  if (parsed.remainder) {
    const hits = gates.filter((gate) => labelMatches(gate.actionLabel, parsed.remainder));
    if (hits.length === 1) pool = hits;
    else if (gates.length === 1) return { kind: "none" };
    else return { kind: "ask", text: approvalDisambiguationText(gates.map((gate) => gate.actionLabel)) };
  }

  if (pool.length > 1) {
    if (parsed.digit != null && parsed.optionWord) {
      const gate = pool[parsed.digit - 1];
      if (!gate) return { kind: "ask", text: approvalDisambiguationText(pool.map((item) => item.actionLabel)) };
      const option = optionForWord(parsed.optionWord, gate.options);
      if (!option) return { kind: "ask", text: approvalChoiceText(gate.actionLabel) };
      return decideGate(gate, option, parsed.alwaysAllow);
    }
    return { kind: "ask", text: approvalDisambiguationText(pool.map((gate) => gate.actionLabel)) };
  }

  const gate = pool[0];
  if (parsed.digit != null && parsed.optionWord) {
    const byDigit = gate.options[parsed.digit - 1] ?? null;
    const byWord = optionForWord(parsed.optionWord, gate.options);
    if (!byDigit || !byWord || byDigit !== byWord) {
      return { kind: "ask", text: approvalChoiceText(gate.actionLabel) };
    }
    return decideGate(gate, byWord, parsed.alwaysAllow);
  }
  if (parsed.digit != null) {
    const option = gate.options[parsed.digit - 1] ?? null;
    if (!option) return { kind: "none" };
    return decideGate(gate, option, parsed.alwaysAllow);
  }
  /* v8 ignore next 4 -- a parsed command has a digit or a word before here */
  if (parsed.optionWord == null) return { kind: "none" };
  const option = optionForWord(parsed.optionWord, gate.options);
  if (!option) return { kind: "ask", text: approvalChoiceText(gate.actionLabel) };
  return decideGate(gate, option, parsed.alwaysAllow);
}

/**
 * The task table itself is not created yet, so no email task can be waiting.
 * A missing column, or a schema cache that is still loading, is not this case.
 */
export function taskTableMissing(error: { code?: string | null; message?: string | null } | null | undefined): boolean {
  if (!error) return false;
  const code = (error.code ?? "").toLowerCase();
  const message = (error.message ?? "").toLowerCase();
  if (message.includes("column")) return false;
  const namesTable = message.includes("owner_delegated_tasks");
  if (code === "42p01" || code === "pgrst205") return namesTable || message.length === 0;
  if (code) return false;
  if (!namesTable) return false;
  return message.includes("does not exist") || message.includes("could not find the table");
}

function tasksUnknownAsk(gates: readonly OpenApproval[]): string {
  const lines = gates.map((gate) => `- ${gate.actionLabel.trim() || "a pending action"}`);
  return [
    "I couldn't check email tasks, so I didn't run anything.",
    ...lines,
    'Reply with the action name, like "yes email to Eli".'
  ].join("\n");
}

/** Spoken after the approval when the task was accepted but the to-do row was not stored. */
export const TODO_FILE_FAILED_NOTE = " I approved it, but I couldn't file the to-do.";

/**
 * The email-task read failed for a reason other than a missing table.
 * A bare yes must not approve the only flow we can see, because a task may
 * be waiting too. A reply that names exactly one loaded action keeps that
 * answer, including a refusal. A bare always-allow, or a name that matches
 * more than one action, asks for the name instead of a number.
 */
export function approvalWhenTasksUnknown(raw: string, gates: readonly OpenApproval[]): ApprovalReplyResolution {
  const parsed = parseApprovalCommand(raw);
  if (!parsed || gates.length === 0) return { kind: "none" };
  const named = resolveOwnerApprovalReply(raw, gates);
  if (named.kind === "none") return named;
  const namesOne =
    parsed.remainder.length > 0 &&
    gates.filter((gate) => labelMatches(gate.actionLabel, parsed.remainder)).length === 1;
  if (namesOne && (named.kind === "decide" || named.kind === "refuse_always" || named.kind === "ask")) return named;
  return { kind: "ask", text: tasksUnknownAsk(gates) };
}

export function approvalReplyAck(decision: string, actionLabel: string, alwaysAllow: boolean): string {
  const base = approvalDecisionAck(decision, actionLabel);
  if (alwaysAllow && decision === "approve") {
    return `${base} I'll always allow this from now on. You can turn that off in Coworker settings.`;
  }
  return base;
}

/** A scope is allowed only for one routine kind, and never for a destructive or billing kind. */
export function alwaysAllowScopeAllowed(kinds: readonly string[]): boolean {
  const unique = new Set(kinds.map((kind) => kind.trim().toLowerCase()).filter(Boolean));
  if (unique.size !== 1) return false;
  const kind = [...unique][0];
  if (BLOCKED_ACTION_FRAGMENTS.some((fragment) => kind.includes(fragment))) return false;
  return ROUTINE_ACTION_KINDS.has(kind);
}

function isRevoked(rule: AlwaysAllowRule): boolean {
  return typeof rule.revoked_at === "string" && rule.revoked_at.trim().length > 0;
}

/**
 * The live rule for this scope. A rule pinned to the flow beats a rule
 * for the same action on every flow. Revoked rules never match.
 */
export function pickAlwaysAllowRule(
  rules: readonly AlwaysAllowRule[],
  scope: { actionKind: string; flowId: string | null }
): AlwaysAllowRule | null {
  const kind = scope.actionKind.trim().toLowerCase();
  const live = rules.filter((rule) => !isRevoked(rule) && rule.action_kind.trim().toLowerCase() === kind);
  if (scope.flowId) {
    const specific = live.find((rule) => rule.flow_id === scope.flowId);
    if (specific) return specific;
  }
  return live.find((rule) => rule.flow_id == null) ?? null;
}

function approvalRecord(context: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  const approval = context?.approval;
  if (!approval || typeof approval !== "object" || Array.isArray(approval)) return null;
  return approval as Record<string, unknown>;
}

function actionKindsOf(approval: Record<string, unknown> | null): string[] {
  const raw = approval?.action_kinds;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().toLowerCase();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/**
 * Flow gates still inside their window, ignoring sibling approvals.
 * `newerOtherPromptAtMs` is an offer, a wait, or an owner-relay prompt:
 * a newer one of those blocks the gate. Another approval does not.
 */
export function openApprovalGates(
  rows: readonly ApprovalGateInput[],
  newerOtherPromptAtMs: number | null,
  nowMs: number
): OpenApproval[] {
  const out: OpenApproval[] = [];
  for (const row of rows) {
    const approval = approvalRecord(row.context);
    if (
      !approvalSmsEligible({
        expiresAt: approval?.expires_at,
        promptedAt: approval?.prompted_at,
        parkedAt: row.updated_at,
        latestPromptAtMs: newerOtherPromptAtMs,
        nowMs
      })
    ) {
      continue;
    }
    const kinds = actionKindsOf(approval);
    const flowRaw = approval?.flow_id;
    const flowId = typeof flowRaw === "string" && flowRaw.trim() ? flowRaw.trim() : null;
    const actionLabel = typeof approval?.action_label === "string" ? approval.action_label : "";
    out.push({
      id: row.id,
      kind: "flow",
      actionLabel,
      options: parseStoredApprovalOptions(approval?.options),
      alwaysAllowEligible: alwaysAllowScopeAllowed(kinds),
      actionKind: kinds[0] ?? "",
      flowId,
      promptedAtMs: timeOf(approval?.prompted_at) ?? timeOf(row.updated_at)
    });
  }
  return out;
}

export function sortApprovalsNewestFirst(gates: readonly OpenApproval[]): OpenApproval[] {
  return [...gates].sort((a, b) => {
    const byTime = (b.promptedAtMs ?? 0) - (a.promptedAtMs ?? 0);
    // Same clock would otherwise swap between reads, so "1 yes" could hit
    // a different gate than the one numbered 1 in the ask.
    return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
  });
}

/**
 * Authserv-id Cloudflare Email Routing stamps on mail it accepted.
 * A sender-supplied Authentication-Results header uses some other id, so
 * only a block that starts with this id is ours.
 */
export const INBOUND_AUTHSERV_ID = "mx.cloudflare.net";

/**
 * The From address is trusted only when OUR receiving server recorded SPF
 * or DKIM pass for that same identity, in the same result clause.
 * `spf=pass` next to one address and `smtp.mailfrom` next to another does
 * not count. A header with no authserv-id, or a different one, does not count.
 */
export function emailSenderAuthenticated(
  authenticationResults: string | null | undefined,
  fromEmail: string,
  authservId: string = INBOUND_AUTHSERV_ID
): boolean {
  const text = (authenticationResults ?? "").toLowerCase().trim();
  const email = fromEmail.trim().toLowerCase();
  const domain = email.split("@")[1] ?? "";
  const trustedId = authservId.trim().toLowerCase();
  if (!domain || !text || !trustedId) return false;
  // Headers.get joins every Authentication-Results value with a comma.
  // A comma inside a comment or quotes is not a new header.
  for (const block of splitJoinedAuthResults(text)) {
    const id = authservToken(block);
    if (!id || id !== trustedId) continue;
    const semi = block.indexOf(";");
    for (const clause of block.slice(semi + 1).split(";")) {
      if (clauseAuthenticates(clause.trim(), email, domain)) return true; // pragma: allowlist secret
    }
    // The first block from our server is the one it just added. A later
    // block, even with the same id, is not a second opinion we accept.
    return false;
  }
  return false;
}


/** Split joined Authentication-Results values. Commas inside () or "" stay put. */
function splitJoinedAuthResults(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quoted) {
      if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') {
      quoted = true; // pragma: allowlist secret
      continue;
    }
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** The authserv-id: the first token before ";", ignoring comments and a version. */
function authservToken(block: string): string {
  let depth = 0;
  let quoted = false;
  let token = "";
  let sawToken = false;
  for (let i = 0; i < block.length; i++) {
    const ch = block.charAt(i);
    if (quoted) {
      if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') {
      quoted = true; // pragma: allowlist secret
      continue;
    }
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (depth > 0) continue;
    if (ch === ";") return token;
    if (ch.trim() === "") {
      if (token) sawToken = true; // pragma: allowlist secret
      continue;
    }
    if (sawToken) continue;
    token += ch;
  }
  return "";
}

function clauseAuthenticates(clause: string, email: string, domain: string): boolean {
  if (/\bspf=pass\b/.test(clause)) {
    const mailfrom = /smtp\.mailfrom=<?([^>\s]+)>?/.exec(clause)?.[1] ?? "";
    if (mailfrom) {
      const at = mailfrom.lastIndexOf("@");
      const mailDomain = at >= 0 ? mailfrom.slice(at + 1) : mailfrom;
      if (mailfrom === email || mailDomain === domain) return true; // pragma: allowlist secret
    }
  }
  if (/\bdkim=pass\b/.test(clause)) {
    const signedDomain = /header\.d=<?([^>\s]+)>?/.exec(clause)?.[1];
    const identity = /header\.i=<?([^>\s]+)>?/.exec(clause)?.[1] ?? "";
    const at = identity.lastIndexOf("@");
    const identityDomain = at >= 0 ? identity.slice(at + 1) : identity;
    if (signedDomain === domain || identityDomain === domain) return true; // pragma: allowlist secret
  }
  return false;
}

/** "Name <user@host>" or a bare address, lowercased. */
export function bareEmailAddress(raw: string): string {
  const match = /<([^<>]+)>/.exec(raw);
  return (match ? match[1] : raw).trim().toLowerCase();
}

/** CC when the coworker address is on the Cc header. Otherwise a direct To (or BCC). */
export function ownerEmailSource(args: {
  coworkerAddress: string;
  ccAddresses: readonly string[];
}): "email_to" | "email_cc" {
  const coworker = bareEmailAddress(args.coworkerAddress);
  if (!coworker) return "email_to";
  for (const cc of args.ccAddresses) {
    if (bareEmailAddress(cc) === coworker) return "email_cc";
  }
  return "email_to";
}

/**
 * Thread root: the first References id, then In-Reply-To, then this message.
 * Capped so a hostile header cannot fill the column.
 */
export function emailThreadKey(args: {
  messageId: string;
  inReplyTo?: string | null;
  references?: string | null;
}): string {
  const refs = (args.references ?? "")
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const inReplyTo = (args.inReplyTo ?? "").trim();
  const chosen = refs[0] || inReplyTo || args.messageId.trim();
  return chosen.slice(0, 200);
}

/** Owner, manager, and staff may hand the coworker a task. Anyone else may not. */
export function authorizedSenderRole(
  role: string | null | undefined
): "owner" | "manager" | "staff" | null {
  if (role === "owner" || role === "manager" || role === "staff") return role;
  return null;
}

/** Approve and bypass queue the task. Any other decision rejects it. */
export function delegatedTaskStatus(decision: string): "queued" | "rejected" {
  if (decision === "approve" || decision === "bypass_quiet_hours") return "queued";
  return "rejected";
}

/** Deny cancels the run. Every other decision queues it again. */
export function flowRunStatusForDecision(decision: string): "queued" | "canceled" {
  return decision === "deny" ? "canceled" : "queued";
}

export function ownerHandoffDisposition(args: {
  role: string | null | undefined;
  hasAlwaysAllow: boolean;
}): { handled: false; reason: "not_authorized" } | { handled: true; status: "queued" | "needs_approval" } { // pragma: allowlist secret
  if (!authorizedSenderRole(args.role)) return { handled: false, reason: "not_authorized" };
  return { handled: true, status: args.hasAlwaysAllow ? "queued" : "needs_approval" }; // pragma: allowlist secret
}
