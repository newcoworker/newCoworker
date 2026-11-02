/**
 * Plain sentences for a claim. The tool confirms with the short line.
 * A wrap-up that comes back empty uses the longer line, built from the
 * tool arguments and the result, so the owner still hears who was assigned
 * and what the owner was before.
 */

type ContactFieldChange = {
  field: string;
  from: string;
  to: string;
};

export function claimConfirmation(contactName: string, assigneeName: string): string {
  return `${contactName} is now assigned to ${assigneeName}.`;
}

export function alreadyAssignedSentence(contactName: string, ownerName: string): string {
  return `${contactName} is already assigned to ${ownerName}.`;
}

/**
 * Deterministic wrap-up when the model assigns someone and then returns no
 * text. Names the contact in both sentences. A pronoun would be a guess:
 * contacts do not store one.
 */
function assignmentFallbackSentence(args: {
  contactName: string;
  assigneeName: string;
  previousOwnerName: string | null;
}): string {
  const who = args.contactName.trim();
  const assignee = args.assigneeName.trim();
  const before = args.previousOwnerName?.trim()
    ? `assigned to ${args.previousOwnerName.trim()}`
    : "unassigned";
  return `Assigned ${who} to ${assignee}. ${who} was ${before} before.`;
}

/** Old and new values, owner names rather than roster ids. */
function contactChangeNote(changes: readonly ContactFieldChange[]): string {
  return changes.map((change) => `${change.field}: ${change.from} -> ${change.to}.`).join(" ");
}

export type ToolTraceEntry = {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
};

function readChanges(result: unknown): ContactFieldChange[] {
  const data = (result as { data?: { changes?: unknown } } | null)?.data;
  const raw = data?.changes;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (row): row is ContactFieldChange =>
      !!row &&
      typeof row === "object" &&
      typeof (row as ContactFieldChange).field === "string" &&
      typeof (row as ContactFieldChange).from === "string" &&
      typeof (row as ContactFieldChange).to === "string"
  );
}

function contactNameFrom(entry: ToolTraceEntry): string {
  const result = entry.result as {
    contactName?: unknown;
    data?: { contact_name?: unknown };
  };
  if (typeof result?.contactName === "string" && result.contactName.trim()) {
    return result.contactName.trim();
  }
  if (typeof result?.data?.contact_name === "string" && result.data.contact_name.trim()) {
    return result.data.contact_name.trim();
  }
  const fromArgs = entry.args.name ?? entry.args.lead;
  return typeof fromArgs === "string" && fromArgs.trim() ? fromArgs.trim() : "The contact";
}

/**
 * Sentences for ownership changes in this turn, plus the trace indices
 * those sentences already describe. Null text when nothing in the trace
 * assigned an owner, so the caller keeps the per-tool notes. When text is
 * present, the caller still keeps the notes for every UNCOVERED entry: the
 * sentences replace only the assignment's own per-tool note, and a text
 * sent or a booking link minted alongside the assignment must not vanish.
 */
export type AssignmentSentences = {
  text: string | null;
  covered: ReadonlySet<number>;
};

export function assignmentSentencesWithCoverage(
  trace: readonly ToolTraceEntry[]
): AssignmentSentences {
  const lines: string[] = [];
  const covered = new Set<number>();
  for (let index = 0; index < trace.length; index += 1) {
    const entry = trace[index] as ToolTraceEntry;
    if (entry.name === "claim_lead") {
      const result = entry.result as {
        ok?: unknown;
        contactName?: unknown;
        assigneeName?: unknown;
        previousOwnerName?: unknown;
      };
      if (result?.ok !== true) continue;
      if (typeof result.assigneeName !== "string" || !result.assigneeName.trim()) continue;
      const previous =
        typeof result.previousOwnerName === "string" ? result.previousOwnerName : null;
      lines.push(
        assignmentFallbackSentence({
          contactName: contactNameFrom(entry),
          assigneeName: result.assigneeName,
          previousOwnerName: previous
        })
      );
      covered.add(index);
      continue;
    }
    if (entry.name !== "update_contact") continue;
    const changes = readChanges(entry.result);
    if (changes.length === 0) continue;
    const owner = changes.find((change) => change.field === "owner");
    if (!owner) {
      lines.push(contactChangeNote(changes));
      covered.add(index);
      continue;
    }
    const rest = changes.filter((change) => change.field !== "owner");
    const sentence = assignmentFallbackSentence({
      contactName: contactNameFrom(entry),
      assigneeName: owner.to,
      previousOwnerName: owner.from === "unassigned" ? null : owner.from
    });
    lines.push(rest.length > 0 ? `${sentence} ${contactChangeNote(rest)}` : sentence);
    covered.add(index);
  }
  return { text: lines.length > 0 ? lines.join("\n") : null, covered };
}

export function assignmentSentencesFromTrace(trace: readonly ToolTraceEntry[]): string | null {
  return assignmentSentencesWithCoverage(trace).text;
}
