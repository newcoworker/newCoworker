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
export type SenderIdentity = {
  businessName?: string | null;
  ownerName?: string | null;
};

/**
 * Template-ref path segments that resolve to a sender identity at run time:
 * {{vars.business_name}}, {{business.name}}, {{agent.name}},
 * {{vars.sender_name}}, {{vars.owner_email}}, and kin. A ref to anything
 * else ({{vars.lead_name}}, {{trigger.message}}) says nothing about who
 * sent the message, so it does not count.
 */
const IDENTITY_REF_TOKENS = ["business", "company", "brand", "agent", "owner", "sender"];

function mentionsName(text: string, name: string | null | undefined): boolean {
  // Any word of the name counts: "Hi, this is Brian" identifies the sender
  // when the owner is Brian Lane, and "Hi from Acme" does when the business
  // is Acme Dental. Matched on word boundaries, so "Lane" never matches
  // inside "plane". A one- or two-letter word matches inside unrelated
  // words ("Al" in "also"), so short words never count as identification.
  const words = (name ?? "")
    .trim()
    .split(/\s+/)
    .filter((word) => word.length >= 3);
  if (words.length === 0) return false;
  const lowered = text.toLowerCase();
  return words.some((word) => {
    const escaped = word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`).test(lowered);
  });
}

function hasIdentityVar(text: string): boolean {
  return collectTemplateRefs(text).some((ref) => {
    const path = `${ref.scope}.${ref.key}`.toLowerCase();
    return IDENTITY_REF_TOKENS.some((token) => path.includes(token));
  });
}

/**
 * A send_sms addressed to a named teammate (or a saved contact ref) is an
 * internal note, not a customer-facing message, so it never earns the
 * warning. send_email has no teammate addressing in the step vocabulary,
 * so every send_email step is treated as customer-facing.
 */
function isTeammateSmsStep(step: Extract<FlowStep, { type: "send_sms" }>): boolean {
  return (
    step.toAgentName !== undefined ||
    step.toAgentNameVar !== undefined ||
    step.toRef !== undefined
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
