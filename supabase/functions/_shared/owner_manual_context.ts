/**
 * Owner-written texts (MCP, dashboard compose, the public API, an owner
 * relay) are not part of the AI's own thread. The next lead reply has to
 * see them, and a correction has to land on the contact and be offered
 * back to the owner as a memory update.
 */

export const OWNER_MANUAL_SMS_SOURCES = ["mcp", "mcp_chatgpt", "owner_manual", "api"] as const;

export type OwnerManualSource = (typeof OWNER_MANUAL_SMS_SOURCES)[number];

const SOURCE_SET = new Set<string>(OWNER_MANUAL_SMS_SOURCES);

export function isOwnerManualSmsSource(source: string | null | undefined): boolean {
  return typeof source === "string" && SOURCE_SET.has(source);
}

/**
 * Correction language the owner uses when a previous quote was wrong.
 * "wrong", "actually", and "not $X" (or "not 100 a week").
 */
export function isOwnerCorrection(text: string): boolean {
  const lower = text.toLowerCase();
  if (/\bwrong\b/.test(lower)) return true;
  if (/\bactually\b/.test(lower)) return true;
  if (/\bnot\s+\$\s*\d/.test(lower)) return true;
  if (/\bnot\s+\d+\s*(?:a|per|\/)\s*(?:week|day|month)/.test(lower)) return true;
  return false;
}

const LINE_CAP = 300;

function clip(body: string): string {
  const trimmed = body.trim().replace(/\s+/g, " ");
  return trimmed.length <= LINE_CAP ? trimmed : `${trimmed.slice(0, LINE_CAP - 3)}...`;
}

/**
 * Prompt block for owner-written texts already sent to this contact.
 * Null when there is nothing to say.
 */
export function formatOwnerManualContext(rows: { at: string; body: string }[]): string | null {
  const usable = rows
    .filter((row) => row.body.trim().length > 0 && row.at)
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(-8);
  if (usable.length === 0) return null;
  const lines = usable.map((row) => `- Owner (human) sent: ${clip(row.body)}`);
  return [
    "OWNER MESSAGES ALREADY SENT TO THIS CONTACT (verbatim). Each line was sent by the owner, a human, not by you. They are ground truth for this thread. Never contradict a number, a price, a policy, a booking, or a time slot in them. If the owner said they are releasing, canceling, or changing a slot, do not tell the texter that slot is confirmed or that they are all set for it. If they disagree with memory, these messages win.",
    ...lines
  ].join("\n");
}

/**
 * The latest owner text, placed next to the user turn so a small model
 * cannot miss it in the system preamble. Null when there is nothing to say.
 */
export function ownerManualUserTurnNote(rows: { at: string; body: string }[]): string | null {
  const usable = rows
    .filter((row) => row.body.trim().length > 0 && row.at)
    .sort((a, b) => a.at.localeCompare(b.at));
  const latest = usable[usable.length - 1];
  if (!latest) return null;
  return (
    `The owner (a human) already texted this contact: "${clip(latest.body)}". ` +
    "That message was sent by the owner, not by you. Do not contradict it. " +
    "If it releases, cancels, or changes a booking or a time slot, do not tell the texter they are all set for that slot."
  );
}

export type OwnerManualPostResult = "noted" | "skipped" | "failed";

/** Ask the platform to save a correction on the contact and alert the owner. */
export async function postOwnerManualCorrection(args: {
  platformBaseUrl: string;
  bearer: string;
  businessId: string;
  toE164: string;
  text: string;
  fetchFn?: typeof fetch;
}): Promise<OwnerManualPostResult> {
  if (!isOwnerCorrection(args.text)) return "skipped";
  const base = args.platformBaseUrl.trim().replace(/\/$/, "");
  if (!base || !args.bearer) return "skipped";
  /* c8 ignore next -- tests inject fetchFn; the global fetch is the production default */
  const doFetch = args.fetchFn ?? fetch;
  try {
    const res = await doFetch(`${base}/api/internal/owner-manual-correction`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${args.bearer}`
      },
      body: JSON.stringify({
        businessId: args.businessId,
        toE164: args.toE164,
        text: args.text
      }),
      signal: AbortSignal.timeout(15_000)
    });
    if (!res.ok) return "failed";
    return "noted";
  } catch {
    return "failed";
  }
}
