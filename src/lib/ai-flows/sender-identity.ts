/**
 * Sender identification warnings for AiFlow messages.
 *
 * A customer who gets a text or email from an automation should be able to
 * tell who sent it. When a customer-facing send_sms or send_email step's
 * text names neither the business (nor the owner behind it) nor carries a
 * template variable that resolves to a sender identity at run time, the
 * step earns a warning: advisory only, never a block, so a flow that
 * genuinely has nothing to identify itself with still saves and runs.
 *
 * Wired into the dashboard editor (POST/PATCH /api/aiflows return the
 * warnings with the saved row) and MCP update_flow/create_flow validation
 * (returned alongside the result). The check is pure so both surfaces
 * share exactly one implementation.
 */
import {
  collectTemplateRefs,
  type AiFlowDefinition,
  type FlowStep
} from "@/lib/ai-flows/schema";
import { getBusiness } from "@/lib/db/businesses";

/**
 * The names a message can identify its sender with. The business name is
 * the usual one; the owner name covers a text signed by the person behind
 * the business ("Hi, this is Brian"). Either may be absent, and a missing
 * name simply never matches.
 */
type SenderIdentity = {
  businessName?: string | null;
  ownerName?: string | null;
};

/**
 * Template refs that resolve to a sender identity at run time, as whole
 * "scope.key" names. Only these count: {{vars.business_name}},
 * {{business.name}}, {{agent.name}}, {{vars.sender_name}} and
 * {{vars.owner_name}}. A ref that merely contains an identity token does
 * not count: {{vars.business_hours}} and {{vars.lead_agent}} say nothing
 * about who sent the message, so they must still warn.
 */
const IDENTITY_REF_NAMES = new Set([
  "vars.business_name",
  "business.name",
  "agent.name",
  "vars.sender_name",
  "vars.owner_name"
]);

/**
 * Common words that never identify a sender on their own: "The", "And"
 * and "New" ("New Day Dental" must not count a message that merely says
 * "new"), plus the usual function words. Dropped before matching, so only
 * the distinctive words of a name count.
 */
const NAME_STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "of",
  "for",
  "to",
  "in",
  "on",
  "at",
  "by",
  "with",
  "from",
  "as",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "new",
  "my",
  "your",
  "our",
  "their",
  "his",
  "her",
  "its",
  "it",
  "this",
  "that",
  "these",
  "those",
  "we",
  "you",
  "he",
  "she",
  "they",
  "i",
  "me",
  "us",
  "them",
  "him",
  "do",
  "does",
  "did",
  "have",
  "has",
  "had",
  "will",
  "would",
  "can",
  "could",
  "should",
  "not",
  "no",
  "all",
  "any",
  "some",
  "more",
  "most",
  "other",
  "into",
  "over",
  "under",
  "up",
  "down",
  "out",
  "off",
  "about",
  "after",
  "before",
  "between",
  "through",
  "during",
  "each",
  "every",
  "both",
  "either",
  "neither",
  "nor",
  "so",
  "than",
  "too",
  "very",
  "just",
  "only",
  "own",
  "same",
  "such",
  "if",
  "then",
  "else",
  "when",
  "while",
  "who",
  "whom",
  "which",
  "what",
  "where",
  "why",
  "how",
  // Legal and professional suffixes: "Inc." alone never identifies
  // "Acme, Inc.", and neither does "LLC" for "Acme LLC".
  "inc",
  "llc",
  "ltd",
  "corp",
  "pllc",
  "company",
  "dds",
  "pc"
]);

/**
 * Shared tokenization for name matching: strip accents (NFKD plus drop the
 * combining marks), lowercase, then split on anything that is not a letter
 * or digit. Punctuation never blocks a match ("Acme, Inc." matches "this
 * is Acme."), accents never block one ("Zoë" matches "Zoe"), and a
 * hyphenated name matches across the hyphen ("Mary-Jane" matches
 * "Mary Jane").
 */
function nameTokens(s: string): string[] {
  return s
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function mentionsName(text: string, name: string | null | undefined): boolean {
  // A name is matched word by word, where each whitespace-separated word
  // is a group of parts ("re/max" becomes [re, max], "mary-jane" becomes
  // [mary, jane]). A one-part word matches on its token, as before: "Hi
  // from Acme" identifies the sender when the business is Acme Dental.
  // A multi-part word matches only when ALL its parts appear consecutively
  // in the message tokens, so "RE/MAX" is no longer identified by a
  // message that merely says "max", and "Five-Star Roofing" is no longer
  // identified by one that merely says "five". A trailing possessive 's
  // is not a name part, so "McDonald's" is identified by "McDonald" and
  // "Joe's" by "Joe", as in round 6; the "s" is dropped from the group.
  // Matched on whole tokens, so "Lane" never matches inside "plane".
  // The 3-character and stop-word filters apply to the whole word (the
  // parts joined), so "J.R." stays dropped and "Inc." stays a stop word:
  // "New" in "New Day Dental" never identifies a message that merely
  // says "new", and "Inc." alone never identifies "Acme, Inc.". A one-
  // or two-letter word matches inside unrelated words ("Al" in "also"),
  // so short words never count as identification.
  const groups = (name ?? "")
    .split(/\s+/u)
    .map((word) => {
      const parts = nameTokens(word);
      if (parts.length > 1 && parts[parts.length - 1] === "s" && /['’]s/iu.test(word)) {
        parts.pop();
      }
      return parts;
    })
    .filter((parts) => parts.length > 0)
    .filter((parts) => {
      const joined = parts.join("");
      return joined.length >= 3 && !NAME_STOP_WORDS.has(joined);
    });
  if (groups.length === 0) return false;
  const textTokens = nameTokens(text);
  const textSet = new Set(textTokens);
  return groups.some((parts) => {
    if (parts.length === 1) return textSet.has(parts[0]);
    for (let i = 0; i + parts.length <= textTokens.length; i++) {
      let consecutive = true;
      for (let j = 0; j < parts.length; j++) {
        if (textTokens[i + j] !== parts[j]) {
          consecutive = false;
          break;
        }
      }
      if (consecutive) return true;
    }
    return false;
  });
}

function hasIdentityVar(text: string): boolean {
  return collectTemplateRefs(text).some((ref) => {
    const name = `${ref.scope}.${ref.key}`.toLowerCase();
    return IDENTITY_REF_NAMES.has(name);
  });
}

/**
 * A send_sms addressed to a named teammate (or a teammate variable, or an
 * employee ref) is an internal note, not a customer-facing message, so it
 * never earns the warning. An owner-facing SMS is the same kind of internal
 * note: the text goes to the owner (or another internal number the owner
 * tables do not know), so it usually carries no business name and must not
 * earn the warning either, or a flow mixing identified customer texts with
 * owner alerts cannot save-and-close until the internal step is reworded.
 * A toRef with source "contact" is a saved CRM contact, a customer, so it
 * still warns. send_email has no teammate addressing in the step vocabulary,
 * so every send_email step is treated as customer-facing.
 */
function isTeammateSmsStep(step: Extract<FlowStep, { type: "send_sms" }>): boolean {
  return (
    step.toAgentName !== undefined ||
    step.toAgentNameVar !== undefined ||
    step.toRef?.source === "employee" ||
    step.ownerFacing === true
  );
}

/** Walk trunk steps plus every branch arm, so a send inside a branch is checked too. */
function walkSteps(steps: FlowStep[], visit: (step: FlowStep) => void): void {
  for (const step of steps) {
    visit(step);
    if (step.type === "branch") {
      for (const arm of step.branches) walkSteps(arm.steps, visit);
      walkSteps(step.else, visit);
    }
  }
}

/**
 * One warning per customer-facing send_sms / send_email step whose text
 * does not identify the sender. Empty when every such step names the
 * business or owner, or carries an identity variable. Also empty when the
 * definition is missing (a disable-only save returns a row with no
 * definition to check): warnings are advisory and must never break a save.
 */
export function findSenderIdentityWarnings(
  definition: AiFlowDefinition,
  identity: SenderIdentity = {}
): string[] {
  const warnings: string[] = [];
  if (!definition || !Array.isArray(definition.steps)) return warnings;
  walkSteps(definition.steps, (step) => {
    if (step.type !== "send_sms" && step.type !== "send_email") return;
    if (step.type === "send_sms" && isTeammateSmsStep(step)) return;
    const text = step.type === "send_email" ? `${step.subject}\n${step.body}` : step.body;
    if (
      mentionsName(text, identity.businessName) ||
      mentionsName(text, identity.ownerName) ||
      hasIdentityVar(text)
    ) {
      return;
    }
    warnings.push(
      `Step ${step.id} (${step.type}) sends a message that does not say who it is from. ` +
        `Add the business name or an identity variable such as {{vars.business_name}} ` +
        `so the recipient knows who contacted them.`
    );
  });
  return warnings;
}

/**
 * Same check with the business's real names loaded from the businesses row.
 * Best effort on purpose: warnings are advisory, so a name lookup that
 * fails degrades to the no-name check instead of failing the save or the
 * tool call that asked for it.
 */
export async function senderIdentityWarningsForBusiness(
  businessId: string,
  definition: AiFlowDefinition
): Promise<string[]> {
  let identity: SenderIdentity = {};
  try {
    const business = await getBusiness(businessId);
    if (business) {
      identity = { businessName: business.name, ownerName: business.owner_name ?? null };
    }
  } catch {
    // A failed lookup degrades to the no-name check below, never to a 500.
  }
  return findSenderIdentityWarnings(definition, identity);
}
