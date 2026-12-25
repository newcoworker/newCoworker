/**
 * Pure compiler: turn an authored `voice` AiFlow definition into the runtime
 * decision the Telnyx voice webhook (telnyx-voice-inbound) executes.
 *
 * Voice flows are the AiFlows-native replacement for the legacy
 * `voice_handoff_chains` / `voice_caller_transfer_rules` tables: the owner
 * authors call routing as a flow (so it's visible + CRUD-able alongside their
 * other AiFlows), and this compiler maps its steps onto the SAME real-time
 * state machine the legacy rows drove. It produces either:
 *   - a warm-handoff chain for a `voice_transfer` step (its ordered targets
 *     become the ladder steps, with the whisper spoken after answering and
 *     the missed-callback armed), or
 *   - a warm-handoff chain (`ring_handoff` steps + an optional trailing
 *     `voice_ai_intake` → the old handoff chain), reusing buildHandoffContext.
 *
 * Pure + dependency-free (only imports the pure handoff helpers) so it can be
 * unit-tested under vitest AND imported by the Deno edge function.
 */
import { buildHandoffContext, type HandoffContext } from "../voice_handoff.ts";
import type { AiFlowDefinition, FlowStep } from "./types.ts";

export type VoicePlan = { kind: "handoff"; context: HandoffContext };

/**
 * Compile a voice flow definition into a {@link VoicePlan}, or null when the
 * definition isn't a usable voice flow (wrong channel, no transfer target, or a
 * handoff chain with no ringable human). `toE164` is the business number that
 * was dialed, stored on the resulting handoff context for the session row.
 *
 * Defensive against partially-shaped definitions (the webhook reads raw JSONB):
 * it filters to the recognized voice steps and lets buildHandoffContext drop any
 * step missing a `to_e164`, so a malformed flow falls through (null) to the
 * legacy lookup rather than stranding the caller.
 */
export function compileVoiceFlow(
  def: AiFlowDefinition,
  toE164: string
): VoicePlan | null {
  if (!def || def.trigger?.channel !== "voice") return null;
  // Outbound flows are placed by the origination edge function, not matched by
  // an inbound caller, they have no inbound VoicePlan.
  if (def.trigger?.direction === "outbound") return null;
  const steps: FlowStep[] = Array.isArray(def.steps) ? def.steps : [];

  // A voice_transfer step rings its targets through the ladder: a blind
  // transfer rings forever with no AMD and no second target, so a carrier
  // voicemail pickup reads as a human answer. The ladder gives each target
  // a ring window, premium AMD, and a next-target path. The single-target
  // form (toE164, optional ringSeconds) is the one-step ladder.
  for (const s of steps) {
    if (s.type === "voice_transfer") {
      const vt = s;
      const rawSteps = Array.isArray(vt.targets)
        ? vt.targets.map((t) => ({
            to_e164: typeof t.toE164 === "string" ? t.toE164.trim() : t.toE164,
            ring_secs: t.ringSeconds
          }))
        : [
            {
              to_e164: typeof vt.toE164 === "string" ? vt.toE164.trim() : vt.toE164,
              ring_secs: vt.ringSeconds
            }
          ];
      const context = buildHandoffContext({
        toE164,
        steps: rawSteps,
        aiTakeover: null,
        starAlerts: def.options?.starAlerts === true,
        transferWhisper: typeof vt.whisper === "string" ? vt.whisper : undefined,
        // Default-on: only an explicit false opts the step out.
        missedCallback: vt.missedCallback !== false
      });
      if (context.steps.length === 0) return null;
      return { kind: "handoff", context };
    }
  }

  // Otherwise a warm-handoff chain: ring_handoff steps (in order) + optional AI.
  const rawSteps = steps
    .filter((s): s is Extract<FlowStep, { type: "ring_handoff" }> => s.type === "ring_handoff")
    .map((s) => ({ to_e164: s.toE164, ring_secs: s.ringSeconds }));

  let aiTakeover: Record<string, unknown> | null = null;
  const intake = steps.find(
    (s): s is Extract<FlowStep, { type: "voice_ai_intake" }> => s.type === "voice_ai_intake"
  );
  if (intake && typeof intake.notifyE164 === "string" && intake.notifyE164.trim()) {
    const alsoNotify =
      typeof intake.alsoNotifyE164 === "string" ? intake.alsoNotifyE164.trim() : "";
    // Author-time camelCase becomes the runtime snake_case the session row and
    // the on-box bridge read. Absent fields stay absent so an ordinary takeover
    // chain's persisted context is unchanged by this feature existing.
    const digits = Array.isArray(intake.acceptDigits)
      ? intake.acceptDigits
          .filter((d) => typeof d?.digit === "string" && d.digit.trim())
          .map((d) => ({
            digit: d.digit.trim(),
            // An unauthored wait stays ABSENT rather than becoming 0, so the
            // runtime applies the announcement default instead of pressing into
            // an announcement that is still playing.
            ...(typeof d.afterSeconds === "number" ? { after_seconds: d.afterSeconds } : {})
          }))
      : [];
    aiTakeover = {
      notify_e164: intake.notifyE164.trim(),
      ...(intake.persona ? { persona: intake.persona } : {}),
      ...(Array.isArray(intake.captureFields) ? { capture_fields: intake.captureFields } : {}),
      ...(alsoNotify ? { also_notify_e164: alsoNotify } : {}),
      ...(intake.answerFirst === true ? { answer_first: true } : {}),
      // Partner live-transfer signal for planAiFirstAccept: a warm-forward
      // reachTeammate ladder or a partner-alert brief means a live customer
      // is connected when the AI answers, so with no authored acceptDigits
      // it must speak immediately instead of running the default press-1
      // wait. Stamped here (not inferred from reach_targets alone) so it
      // survives the ladder being filtered out before the answer.
      ...(intake.answerFirst === true &&
      (intake.reachTeammate || intake.briefFromSmsContaining?.trim())
        ? { partner_live_transfer: true }
        : {}),
      ...(digits.length > 0 ? { accept_digits: digits } : {}),
      ...(typeof intake.mediaStartSeconds === "number"
        ? { media_start_seconds: intake.mediaStartSeconds }
        : {}),
      ...(typeof intake.briefFromSmsContaining === "string" && intake.briefFromSmsContaining.trim()
        ? { brief_sms_contains: intake.briefFromSmsContaining.trim() }
        : {}),
      // The bridge reads ivr_gate to hold its greeting and press on cue; the
      // answer webhook reads it to know it must NOT press or pause itself.
      ...(intake.acceptOnPrompt
        ? {
            ivr_gate: {
              digit: intake.acceptOnPrompt.digit,
              ...(typeof intake.acceptOnPrompt.fallbackSeconds === "number"
                ? { fallback_ms: intake.acceptOnPrompt.fallbackSeconds * 1000 }
                : {})
            }
          }
        : {})
    };
  }

  // options.starAlerts rides the context so the call-end webhook (warm-transfer
  // notices) and the voice bridge (AI intake summary) can frame their texts
  // without re-reading the flow mid-call.
  const context = buildHandoffContext({
    toE164,
    steps: rawSteps,
    aiTakeover,
    starAlerts: def.options?.starAlerts === true
  });
  if (context.steps.length === 0) return null;
  // AI-first warm forward: only an AI that answers first holds the caller
  // while a teammate's B leg rings, so the ladder rides answerFirst only.
  // The targets were resolved by resolveVoiceContactRefs; the Telnyx
  // connection and caller id are stamped by telnyx-voice-inbound.
  const reachTargets = (intake?.answerFirst === true && Array.isArray(intake.reachResolved)
    ? intake.reachResolved
    : []
  ).filter((t) => typeof t?.e164 === "string" && t.e164.trim() !== "");
  if (aiTakeover && reachTargets.length > 0) {
    context.reach_targets = {
      targets: reachTargets.map((t) => ({
        name: typeof t.name === "string" ? t.name.trim() : "",
        e164: t.e164.trim()
      })),
      ...(typeof intake?.reachTeammate?.ringSeconds === "number"
        ? { ring_seconds: intake.reachTeammate.ringSeconds }
        : {})
    };
  }
  return { kind: "handoff", context };
}
