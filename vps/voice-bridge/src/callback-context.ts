/**
 * Inbound callback context: recent outbound attempts + assigned agent.
 *
 * A seller called back minutes after our outbound call to ask who had
 * called her, and the inbound AI said it could not see missed-call details
 * or who called from the team, even though an agent was assigned. The
 * contact timeline (contact-context.ts) carries call SUMMARIES, but nothing
 * loaded the outbound attempts as attempts, and contacts.owner_employee_id
 * never reached the voice preamble at all.
 *
 * This loader fills that gap for inbound non-staff callers: outbound call
 * attempts to this caller (alias numbers included) in the last 24 hours
 * from voice_call_transcripts, plus the contact's assigned agent resolved
 * through ai_flow_team_members. Best-effort and fail-open like the other
 * loaders: any failure returns null and the call proceeds without it.
 * voice_call_transcripts is a residency-moved table, so the read routes
 * through voiceReadMovedRowsOrNull for a vps tenant; contacts and the
 * roster stay central (kept tables, central is the write ingress).
 */

import { voiceIsVpsReadMode, voiceReadMovedRowsOrNull } from "./residency.js";

export const CALLBACK_CONTEXT_LOOKBACK_HOURS = 24;
export const CALLBACK_CONTEXT_MAX_ATTEMPTS = 5;
export const CALLBACK_CONTEXT_MAX_CHARS = 900;

export type OutboundAttempt = {
  /** ISO timestamp the outbound attempt started. */
  at: string;
  /** answered / no answer / voicemail / failed / in progress. */
  outcome: string;
};

type AnyClient = any;

type AttemptRow = {
  started_at: string | null;
  created_at: string | null;
  direction: string | null;
  status: string | null;
  summary: string | null;
};

/** Outcome label for one transcript row, from its summary then its status. */
export function outboundAttemptOutcome(row: {
  status: string | null;
  summary: string | null;
}): string {
  const summary = (row.summary ?? "").toLowerCase();
  if (summary.includes("voicemail") || summary.includes("answering machine")) {
    return "voicemail";
  }
  if (
    summary.includes("no answer") ||
    summary.includes("did not answer") ||
    summary.includes("didn't answer") ||
    summary.includes("unanswered")
  ) {
    return "no answer";
  }
  if (row.status === "errored") return "failed";
  if (row.status === "in_progress") return "in progress";
  return "answered";
}

/**
 * Keep only outbound attempts inside the lookback window, newest first,
 * capped. Pure so the window rule is pinned without a database.
 */
export function selectRecentOutboundAttempts(
  rows: AttemptRow[],
  nowMs: number
): OutboundAttempt[] {
  const cutoff = nowMs - CALLBACK_CONTEXT_LOOKBACK_HOURS * 3_600_000;
  return rows
    .filter((row) => row.direction === "outbound")
    .map((row) => ({
      at: row.started_at ?? row.created_at ?? "",
      outcome: outboundAttemptOutcome(row)
    }))
    .filter((attempt) => {
      const atMs = Date.parse(attempt.at);
      return Number.isFinite(atMs) && atMs >= cutoff && atMs <= nowMs;
    })
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, CALLBACK_CONTEXT_MAX_ATTEMPTS);
}

function formatAttemptTime(iso: string, timeZone: string | null | undefined): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
      ...(timeZone ? { timeZone } : {})
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

/**
 * Render the preamble block. Null when there is nothing to say (no recent
 * attempts and no assigned agent). Stable wording, capped length.
 */
export function formatCallbackContext(input: {
  attempts: OutboundAttempt[];
  assignedAgent: string | null;
  timeZone?: string | null;
}): string | null {
  const agent = input.assignedAgent?.trim() || null;
  if (input.attempts.length === 0 && !agent) return null;
  const lines: string[] = [];
  if (input.attempts.length > 0) {
    const rendered = input.attempts
      .map(
        (attempt) =>
          `${formatAttemptTime(attempt.at, input.timeZone)} outbound call, ${attempt.outcome}`
      )
      .join("; ");
    lines.push(`Recent outbound calls to this caller (last 24h): ${rendered}.`);
  }
  if (agent) lines.push(`Assigned agent: ${agent}.`);
  if (input.attempts.length > 0) {
    // The who-called rule only stands on a recorded attempt: an
    // assigned agent alone (or a failed attempts lookup) must not make
    // the model claim our office called when nothing is on record.
    lines.push(
      "If the caller asks who called them or says they are returning our call, tell them " +
        "our office called them" +
        (agent
          ? ` and offer to connect them with ${agent}, or take a message for ${agent}.`
          : " and offer to help or take a message for the team.") +
        " Never say you cannot see who called."
    );
  } else if (agent) {
    lines.push(
      `If the caller asks to speak with their agent, offer to connect them with ${agent}, ` +
        `or take a message for ${agent}.`
    );
  }
  const block = lines.join(" ");
  return block.length <= CALLBACK_CONTEXT_MAX_CHARS
    ? block
    : `${block.slice(0, CALLBACK_CONTEXT_MAX_CHARS - 1)}…`;
}

/**
 * Load + format the callback context for one inbound caller. Fail-open:
 * any failure returns null without throwing.
 */
export async function loadVoiceCallbackContext(
  supabase: AnyClient,
  businessId: string,
  contactE164: string,
  opts: { nowMs?: number; timeZone?: string | null } = {}
): Promise<string | null> {
  if (!contactE164) return null;
  try {
    const nowMs = opts.nowMs ?? Date.now();
    const sinceIso = new Date(
      nowMs - CALLBACK_CONTEXT_LOOKBACK_HOURS * 3_600_000
    ).toISOString();

    // Contact row (kept central): alias numbers + assigned agent id.
    let numbers = [contactE164];
    let ownerEmployeeId: string | null = null;
    const contact = await supabase
      .from("contacts")
      .select("customer_e164, alias_e164s, owner_employee_id")
      .eq("business_id", businessId)
      .or(`customer_e164.eq.${contactE164},alias_e164s.cs.{${contactE164}}`)
      .maybeSingle();
    if (contact.error) {
      console.error("callback-context: contact lookup", contact.error);
    } else if (contact.data) {
      const row = contact.data as {
        customer_e164?: string | null;
        alias_e164s?: string[] | null;
        owner_employee_id?: string | null;
      };
      if (row.customer_e164) numbers.push(row.customer_e164);
      for (const alias of row.alias_e164s ?? []) {
        if (typeof alias === "string" && alias) numbers.push(alias);
      }
      numbers = [...new Set(numbers)].slice(0, 6);
      ownerEmployeeId = row.owner_employee_id ?? null;
    }

    let assignedAgent: string | null = null;
    if (ownerEmployeeId) {
      const member = await supabase
        .from("ai_flow_team_members")
        .select("name")
        .eq("business_id", businessId)
        .eq("id", ownerEmployeeId)
        .eq("active", true)
        .maybeSingle();
      if (member.error) {
        console.error("callback-context: roster lookup", member.error);
      } else {
        assignedAgent =
          (member.data as { name?: string | null } | null)?.name?.trim() || null;
      }
    }

    const columns = ["started_at", "created_at", "direction", "status", "summary"];
    let rows: AttemptRow[] | null;
    if (await voiceIsVpsReadMode(supabase, businessId)) {
      rows = await voiceReadMovedRowsOrNull<AttemptRow>({
        table: "voice_call_transcripts",
        columns,
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "caller_e164", op: "in", value: numbers },
          { column: "direction", op: "eq", value: "outbound" },
          { column: "deleted_at", op: "is", value: null },
          { column: "created_at", op: "gte", value: sinceIso }
        ],
        order: [{ column: "created_at", ascending: false }],
        limit: CALLBACK_CONTEXT_MAX_ATTEMPTS
      });
    } else {
      const calls = await supabase
        .from("voice_call_transcripts")
        .select(columns.join(", "))
        .eq("business_id", businessId)
        .in("caller_e164", numbers)
        .eq("direction", "outbound")
        .is("deleted_at", null)
        .gte("created_at", sinceIso)
        .order("created_at", { ascending: false })
        .limit(CALLBACK_CONTEXT_MAX_ATTEMPTS);
      if (calls.error) {
        console.error("callback-context: attempts lookup", calls.error);
        rows = null;
      } else {
        rows = (calls.data ?? []) as AttemptRow[];
      }
    }

    return formatCallbackContext({
      attempts: rows ? selectRecentOutboundAttempts(rows, nowMs) : [],
      assignedAgent,
      timeZone: opts.timeZone ?? null
    });
  } catch (e) {
    console.error("loadVoiceCallbackContext", e);
    return null;
  }
}
