/**
 * Owner and team alerts never quote a step name, a selector, or a stack.
 * The raw failure stays in system logs. This returns the part that is safe
 * to show a person, or "" when the whole detail is technical.
 *
 * Amy's text on Oct 26 2026 (run 9106ac0e) was cut off mid selector:
 * browse_action: click_selector "[data-test="referralsList-row"]:has(...
 */
import { trimTrailingChars } from "../text_trim.ts";

const STEP_PREFIX =
  /^(?:browse_action|browse_extract|email_extract|doc_extract|send_sms|send_whatsapp|send_email|notify_owner|notify_lead_owner|click_selector|click_text|click_role|fill_selector|run_agent|http_call|route_to_team):\s*/i;

const TECHNICAL =
  /click_selector|click_text|click_role|fill_selector|data-test|data-testid|referralsList|_buildManifest|action_failed|locator\.|Timeout \d|at \S+\(|\.mjs:\d|\.ts:\d|stack trace|\[data-|:has\(|:has-text\(/i;

/** A short clause safe to put in an owner or team alert. Empty when technical. */
export function ownerFacingFailureDetail(error: string | null | undefined): string {
  const original = typeof error === "string" ? error.trim() : "";
  if (!original) return "";
  if (TECHNICAL.test(original)) return "";
  const text = original.replace(STEP_PREFIX, "").trim().replace(/\s+/g, " ");
  if (!text || TECHNICAL.test(text)) return "";
  return text.slice(0, 300);
}

/**
 * The opt-in "an automation stopped" sentence. The reason is run through
 * ownerFacingFailureDetail first, so a selector cannot ride along.
 */
export function aiflowFailureSummary(leadLabel: string, reason: string): string {
  const who = leadLabel.trim() || "a lead";
  const detail = trimTrailingChars(ownerFacingFailureDetail(reason), ".");
  const clause = detail ? `, ${detail}` : "";
  return `An AiFlow stopped while handling ${who}${clause}. Follow up with them yourself and check the flow's run history on your dashboard.`;
}
