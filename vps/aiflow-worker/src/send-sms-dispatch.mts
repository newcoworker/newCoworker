// Proof-of-concept send_sms dispatcher for the per-tenant VPS AiFlow worker.
//
// This is the FOUNDATION for the execution port (see EXECUTION_PORT_PLAN.md),
// not the full port. It proves the core claim of the recommended approach:
// the central worker's PURE planning modules (supabase/functions/_shared/)
// run unmodified under Node 24's native TypeScript type-stripping, and the
// IO dispatcher for one step type can be written in Node against those
// modules with an injectable transport.
//
// Scope of this PoC (plain 1:1 `to` sends only):
//   - planStep from the shared planner (template rendering, phone validation)
//   - skipReason short-circuit (no phone / no teammate named)
//   - NANP (+1) and MX (+52) carrier backstops from the shared engine
//   - Telnyx send via the shared telnyxSendSms (fetchImpl injectable, so
//     tests capture the exact request without touching a real carrier)
//
// Explicitly OUT of scope here (Phase 2 follow-ups, see the plan doc):
//   - Roster resolution (toAgentName / toAgentNameValue / toRef) — needs DB
//   - Quiet-hours deferral, compliance suffix, RCS-first routing
//   - Outbound SMS logging (logOutboundSms) and run-state advancement
//   - Every other step type (see EXECUTION_PORT_PLAN.md phased plan)
//
// Run the tests from the repo root:
//   node --test vps/aiflow-worker/src/send-sms-dispatch.test.mts
//
// Import paths are repo-relative: this file lives at
// vps/aiflow-worker/src/, so ../../../supabase/functions/_shared/ is the
// shared tree. Packaging for VPS deploy (vendored sync vs pack-mechanism
// extension) is a Phase 2 prerequisite; see EXECUTION_PORT_PLAN.md.

import { planStep, type StepAction } from "../../../supabase/functions/_shared/ai_flows/steps.ts";
import {
  normalizeMxToE164,
  normalizeNanpToE164,
} from "../../../supabase/functions/_shared/ai_flows/engine.ts";
import { telnyxSendSms } from "../../../supabase/functions/_shared/telnyx_sms_compliance.ts";
import type { FlowStep } from "../../../supabase/functions/_shared/ai_flows/types.ts";

export type SendSmsAction = Extract<StepAction, { kind: "send_sms" }>;

export type SendSmsOutcome =
  | { kind: "ok"; skipped?: boolean; result: { skipped?: string; messageId?: string } }
  | { kind: "fail"; error: string };

export type SendSmsDeps = {
  telnyxApiKey: string;
  messagingProfileId: string;
  fromE164?: string;
  fetchImpl?: typeof fetch;
};

/**
 * Plan a send_sms definition step with the shared planner, exactly as the
 * central Edge Function does. Returns the planner result unchanged, so any
 * drift between the VPS worker and the central worker shows up here first.
 */
export function planSendSmsStep(
  step: FlowStep,
  scope: { vars?: Record<string, unknown> }
): ReturnType<typeof planStep> {
  return planStep(step, scope);
}

/**
 * Dispatch a planned send_sms action (plain 1:1 `to` case).
 *
 * Mirrors the central worker's sendSmsStep for the paths this PoC covers:
 * skipReason short-circuit, NANP/MX carrier backstops, then the Telnyx send.
 * Roster/ref resolution and quiet-hours handling are Phase 2 work.
 */
export async function dispatchSendSms(
  action: SendSmsAction,
  deps: SendSmsDeps
): Promise<SendSmsOutcome> {
  if (action.skipReason) {
    return { kind: "ok", skipped: true, result: { skipped: action.skipReason } };
  }
  if (action.toAgentName || action.toAgentNameValue || action.toRef) {
    return {
      kind: "fail",
      error:
        "send_sms: roster/ref resolution (toAgentName, toAgentNameValue, toRef) is not implemented in the PoC dispatcher; see EXECUTION_PORT_PLAN.md Phase 2",
    };
  }
  const toE164 = action.to;
  if (toE164.startsWith("+1") && !normalizeNanpToE164(toE164)) {
    return {
      kind: "fail",
      error:
        `send_sms: the carrier would reject the text to ${toE164} and a retry can't fix it, ` +
        `a +1 number needs exactly 10 more digits so it isn't a real dialable line.`,
    };
  }
  if (toE164.startsWith("+52") && !normalizeMxToE164(toE164)) {
    return {
      kind: "fail",
      error:
        `send_sms: the carrier would reject the text to ${toE164} and a retry can't fix it, ` +
        `a +52 number needs exactly 10 national digits so it isn't a real dialable line.`,
    };
  }
  const sent = await telnyxSendSms({
    apiKey: deps.telnyxApiKey,
    messagingProfileId: deps.messagingProfileId,
    ...(deps.fromE164 ? { fromE164: deps.fromE164 } : {}),
    toE164,
    text: action.body,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  if (!sent.ok) {
    return { kind: "fail", error: `send_sms: Telnyx send failed: ${sent.body.slice(0, 200)}` };
  }
  let messageId: string | undefined;
  try {
    const parsed = JSON.parse(sent.body) as { data?: { id?: string } };
    messageId = parsed.data?.id;
  } catch {
    messageId = undefined;
  }
  return { kind: "ok", result: { messageId } };
}
