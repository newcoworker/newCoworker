/**
 * What the worker does with a heal report from the render sidecar.
 *
 * The sidecar decides and, when the rules allow, clicks. This module only
 * parses that report, writes telemetry, and builds the last-resort note a
 * person sees. It does not change the flow definition and it does not click.
 */
import { systemLog } from "../system_log.ts";

export type BrowseHealDecision = "already_done" | "retried" | "handoff";
export type BrowseHealFailure = "missing_control" | "expect_text";
export type BrowseHealConfidence = "exact" | "synonym" | "none";

export type BrowseHealControl = { role: string; name: string };

export type BrowseHealReport = {
  decision: BrowseHealDecision;
  failure: BrowseHealFailure;
  reason: string;
  configuredTarget: string;
  healedTarget: string;
  confidence: BrowseHealConfidence;
  destructive: boolean;
  applied: boolean;
  suggestionFrom: string;
  suggestionTo: string;
  controls: BrowseHealControl[];
};

const DECISIONS = new Set<string>(["already_done", "retried", "handoff"]);
const FAILURES = new Set<string>(["missing_control", "expect_text"]);
const CONFIDENCE = new Set<string>(["exact", "synonym", "none"]);

/** Selectors and engine words never belong in a text to a person. */
const TECHNICAL = /[.#\[\]=]|click_|selector|timeout/i;

function asString(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

function parseOne(raw: unknown): BrowseHealReport | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const decision = asString(row.decision, 40);
  const failure = asString(row.failure, 40);
  if (!DECISIONS.has(decision) || !FAILURES.has(failure)) return null;
  const confidenceRaw = asString(row.confidence, 20);
  let confidence: BrowseHealConfidence = "none";
  if (CONFIDENCE.has(confidenceRaw)) confidence = confidenceRaw as BrowseHealConfidence;
  const controls: BrowseHealControl[] = [];
  if (Array.isArray(row.controls)) {
    for (const item of row.controls) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = asString(rec.name, 120);
      if (!name) continue;
      controls.push({ role: asString(rec.role, 40) || "button", name });
      if (controls.length >= 12) break;
    }
  }
  return {
    decision: decision as BrowseHealDecision,
    failure: failure as BrowseHealFailure,
    reason: asString(row.reason, 300),
    configuredTarget: asString(row.configuredTarget, 200),
    healedTarget: asString(row.healedTarget, 200),
    confidence,
    destructive: row.destructive === true, // pragma: allowlist secret
    applied: row.applied === true, // pragma: allowlist secret
    suggestionFrom: asString(row.suggestionFrom, 200),
    suggestionTo: asString(row.suggestionTo, 200),
    controls
  };
}

/** Heal reports on a render body. Malformed entries are dropped. */
export function healsFromRenderBody(body: unknown): BrowseHealReport[] {
  if (!body || typeof body !== "object") return [];
  const raw = (body as Record<string, unknown>).heals;
  if (!Array.isArray(raw)) return [];
  const out: BrowseHealReport[] = [];
  for (const item of raw) {
    const parsed = parseOne(item);
    if (!parsed) continue;
    out.push(parsed);
    if (out.length >= 6) break;
  }
  return out;
}

/** A label safe to show a person. Selectors become a generic phrase. */
export function ownerHealTarget(raw: string): string {
  const text = raw.trim();
  if (!text || text.length > 80 || TECHNICAL.test(text)) return "a portal control";
  return text;
}

function ownerVisibleName(raw: string): string {
  const text = raw.trim();
  if (!text || text.length > 80 || TECHNICAL.test(text)) return "";
  return text;
}

/** How loud a handoff heal is allowed to be. */
export type BrowseHealHandoffTone = "page" | "handled" | "deferred";

/**
 * A sidecar "handoff" means it will not click. It does not mean a person
 * has to take the page.
 *
 * page: this browse attempt is dying on the miss.
 * handled: the flow already accepted the page (the lead is gone, this
 * step's goal is already met, or a missing control the step may skip).
 * deferred: the caller may still retry or fall back. HomeLight contact
 * details reads the referral email and parks for another portal try.
 *
 * deferHandoff wins over a "none" verdict, because the caller has not
 * decided that this attempt is final.
 */
export function browseHealHandoffTone(args: {
  actionVerdict: string;
  deferHandoff?: boolean;
}): BrowseHealHandoffTone {
  if (args.deferHandoff) return "deferred";
  if (args.actionVerdict === "none") return "page";
  return "handled";
}

function visibleControlNames(heal: BrowseHealReport): string[] {
  const seen = heal.controls
    .map((control) => ownerVisibleName(control.name))
    .filter((name) => name.length > 0);
  return [...new Set(seen)].slice(0, 5);
}

/** The dashboard sentence for a heal that could not finish the step. */
export function browseHealHandoffSummary(heal: BrowseHealReport): string {
  const target = ownerHealTarget(heal.configuredTarget);
  const suggestion = ownerVisibleName(heal.suggestionTo);
  const unique = visibleControlNames(heal);
  let line = `A portal step needs a person. The page no longer has "${target}".`;
  if (suggestion) {
    line += ` A possible replacement is "${suggestion}", and it was not clicked.`;
  }
  if (unique.length > 0) line += ` Visible controls: ${unique.join(", ")}.`;
  return line.slice(0, 500);
}

/**
 * Info-level sentence for a handoff the flow already absorbed, or that a
 * later retry may still absorb. It keeps the visible controls and does not
 * say a person is needed.
 */
function nonPagingHandoffMessage(heal: BrowseHealReport, tone: "handled" | "deferred"): string {
  const target = ownerHealTarget(heal.configuredTarget);
  const unique = visibleControlNames(heal);
  const controls = unique.length > 0 ? ` Visible controls: ${unique.join(", ")}.` : "";
  const line =
    tone === "handled"
      ? `A portal step missed "${target}", and the flow already handled that page.${controls}`
      : `A portal step missed "${target}" on this attempt. It is not a final failure yet.${controls}`;
  return line.slice(0, 500);
}

/** One log line for a heal report. */
export function browseHealLogMessage(
  heal: BrowseHealReport,
  tone: BrowseHealHandoffTone = "page"
): string {
  if (heal.decision === "already_done") {
    const why = heal.reason.trim() || "already done";
    return `browse heal: the page already showed the outcome (${why})`;
  }
  if (heal.decision === "retried") {
    return `browse heal: continued with "${ownerHealTarget(heal.healedTarget)}" after the configured control was missing`;
  }
  if (tone === "handled" || tone === "deferred") return nonPagingHandoffMessage(heal, tone);
  return browseHealHandoffSummary(heal);
}

type HealInsert = {
  from(table: string): {
    insert: (row: Record<string, unknown>) => PromiseLike<{ error: { message: string } | null }>;
  };
};

export type PersistBrowseHealsArgs = {
  businessId: string;
  flowId: string;
  runId: string;
  stepId: string;
  heals: BrowseHealReport[];
  testMode?: boolean;
  /** Dashboard note for a handoff. Claim steps keep their own alert. */
  notifyHandoff?: boolean;
  /**
   * page (the default) is an operator error: this attempt is dying and a
   * person has to take the portal. handled and deferred stay at info, under
   * the ordinary heal event, so a finished run does not land on System Errors.
   */
  handoffTone?: BrowseHealHandoffTone;
  /** A later page of a deferred handoff must not insert the event row twice. */
  skipEventInsert?: boolean;
};

/** Heal reports already attached to a browse step result. Malformed entries are dropped. */
export function browseHealsFromStepResult(result: unknown): BrowseHealReport[] {
  if (!result || typeof result !== "object") return [];
  return healsFromRenderBody(result);
}

/**
 * Page a handoff that was stored quietly because the caller might still
 * recover. Does not insert another browse_heal_events row.
 */
export async function pageDeferredBrowseHealHandoff(
  db: HealInsert,
  args: {
    businessId: string;
    flowId: string;
    runId: string;
    stepId: string;
    heals: BrowseHealReport[];
    testMode?: boolean;
  }
): Promise<void> {
  const handoffs = args.heals.filter((heal) => heal.decision === "handoff");
  if (handoffs.length === 0) return;
  await persistBrowseHeals(db, {
    businessId: args.businessId,
    flowId: args.flowId,
    runId: args.runId,
    stepId: args.stepId,
    heals: handoffs,
    testMode: args.testMode,
    notifyHandoff: true, // pragma: allowlist secret
    handoffTone: "page",
    skipEventInsert: true // pragma: allowlist secret
  });
}

/**
 * Store each heal and, when asked, leave a dashboard note for a handoff.
 * An error-level `ai_flow_browse_heal_handoff` is only for a handoff whose
 * tone is page. A handled or deferred miss is info telemetry.
 * Never throws: bookkeeping must not fail a browse that already finished,
 * and it must not hide the original page error either.
 */
export async function persistBrowseHeals(db: HealInsert, args: PersistBrowseHealsArgs): Promise<void> {
  if (args.testMode) return;
  if (!args.businessId || args.heals.length === 0) return;
  for (const heal of args.heals) {
    const tone: BrowseHealHandoffTone =
      heal.decision === "handoff" ? (args.handoffTone ?? "page") : "page";
    const paging = heal.decision === "handoff" && tone === "page";
    await systemLog(db, {
      businessId: args.businessId,
      source: "aiflow",
      level: paging ? "error" : "info",
      event: paging ? "ai_flow_browse_heal_handoff" : "ai_flow_browse_healed",
      message: browseHealLogMessage(heal, tone),
      payload: {
        run_id: args.runId,
        flow_id: args.flowId,
        step_id: args.stepId,
        decision: heal.decision,
        failure: heal.failure,
        configured_target: heal.configuredTarget.slice(0, 200),
        healed_target: heal.healedTarget.slice(0, 200),
        confidence: heal.confidence,
        destructive: heal.destructive,
        applied: heal.applied,
        ...(heal.decision === "handoff" ? { handoff_tone: tone } : {})
      }
    });
    if (args.skipEventInsert) continue;
    try {
      const inserted = await db.from("browse_heal_events").insert({
        business_id: args.businessId,
        flow_id: args.flowId,
        run_id: args.runId,
        step_id: args.stepId.slice(0, 120),
        decision: heal.decision,
        failure_kind: heal.failure,
        configured_target: heal.configuredTarget.slice(0, 200),
        healed_target: heal.healedTarget.slice(0, 200),
        confidence: heal.confidence,
        destructive: heal.destructive,
        applied: heal.applied,
        detail: heal.reason.slice(0, 300),
        controls: heal.controls
      });
      if (inserted.error) console.error("browse_heal_events insert", inserted.error.message);
    } catch (err) {
      console.error("browse_heal_events insert", err);
    }
  }
  if (args.handoffTone === "handled" || args.handoffTone === "deferred") return;
  if (!args.notifyHandoff) return;
  const handoff = [...args.heals].reverse().find((heal) => heal.decision === "handoff");
  if (!handoff) return;
  const summary = browseHealHandoffSummary(handoff);
  try {
    const inserted = await db.from("notifications").insert({
      id: crypto.randomUUID(),
      business_id: args.businessId,
      delivery_channel: "dashboard",
      status: "sent",
      kind: "urgent_alert",
      summary,
      payload: {
        taskType: "aiflow_browse_heal_handoff",
        runId: args.runId,
        flowId: args.flowId,
        stepId: args.stepId,
        summary
      }
    });
    if (inserted.error) console.error("browse heal handoff notification", inserted.error.message);
  } catch (err) {
    console.error("browse heal handoff notification", err);
  }
}
