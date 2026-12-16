/**
 * Gemini Live model choice for the phone bridge.
 *
 * Gemini Live 1 (`gemini-live-1`, GA 2026-12-16) is the production
 * audio model. It serves on the same `BidiGenerateContent` WebSocket the
 * bridge already uses. `gemini-3.8-live` stays the connect fallback so a
 * setup rejection does not drop the call. `gemini-live-duplex-1` is a
 * different product (full-duplex, Live Interactions only) and is never
 * selected here.
 *
 * Live 1 setup rules this module locks in (Google Live API capabilities,
 * 2026-12-16):
 * - `thinkingLevel` MINIMAL is the fast first-audio path. LOW, MEDIUM,
 *   and HIGH speak during background reasoning and reject BLOCKING tools.
 *   The bridge waits on each tool result, so thinking stays MINIMAL.
 * - Explicit context caches are not supported. Implicit session-prefix
 *   caching is automatic (95% off cached input). Do not send
 *   `cachedContent`.
 * - `historyConfig` and `role: "model"` client content are rejected.
 *   The bridge already injects cues with `sendRealtimeInput`.
 * - `proactiveAudio: false` and `enableAffectiveDialog` error. Omit both.
 * - `languageCode` stays unset so a caller can switch language mid-call.
 *   The system prompt and ASR hints carry multilingual behavior.
 * - `gemini-3.8-live` rejects `thinkingLevel`. Send no extras for it.
 *   The retired preview id below rejects it too.
 */

export const GEMINI_LIVE_MODEL_DEFAULT = "gemini-live-1"; // pragma: allowlist secret

/** Previous production model. Used when Live 1 refuses the session. */
export const GEMINI_LIVE_MODEL_FALLBACK = "gemini-3.8-live"; // pragma: allowlist secret

/**
 * Pre-Sep-22 voice-bridge default. Voice-bridge-only redeploys preserve
 * `.env`, so boxes that never received `gemini-3.8-live` still have this
 * id baked in. It is not a pin.
 */
export const GEMINI_LIVE_MODEL_LEGACY_PREVIEW = "gemini-3.1-flash-live-preview"; // pragma: allowlist secret

/**
 * Fleet defaults the bridge migrates to Live 1. The fallback id is also
 * the connect fallback. The preview id is only a baked env value.
 */
const GEMINI_LIVE_RETIRED_DEFAULTS = [
  GEMINI_LIVE_MODEL_FALLBACK,
  GEMINI_LIVE_MODEL_LEGACY_PREVIEW
] as const;

function isRetiredGeminiLiveDefault(model: string): boolean {
  return (GEMINI_LIVE_RETIRED_DEFAULTS as readonly string[]).includes(model.trim());
}

/** Setup keys Live 1 rejects or that would fight the phone session. */
export const LIVE1_OMITTED_SETUP_KEYS = [
  "cachedContent",
  "historyConfig",
  "enableAffectiveDialog",
  "proactiveAudio"
] as const;

export type ResolvedLiveModel = {
  model: string;
  /** Second id to open when `model` throws during connect. Null means do not retry. */
  fallback: string | null;
  /** Env value that was not a phone-bridge model. Null when the env value was honored. */
  rejected: string | null;
};

/**
 * Duplex, translate, transcribe, and extended-thinking ids contain "live"
 * but cannot run this bridge: duplex is Live Interactions only, translate
 * and transcribe are the wrong product, and extended-thinking rejects
 * BLOCKING tools.
 */
export function isIncompatibleLiveModel(model: string): boolean {
  const id = model.trim().toLowerCase();
  return (
    id.includes("duplex") ||
    id.includes("translate") ||
    id.includes("transcribe") ||
    id.includes("extended-thinking")
  );
}

export type PreservedLiveModelEnv = {
  model: string;
  /** Set only when the box must stay on the previous fleet default. */
  keep: boolean;
};

/**
 * What to write back into a preserved voice-bridge `.env` on redeploy.
 *
 * `redeploy-voice-bridge.ts` copies code and leaves `.env` in place, so
 * a box can still have `GEMINI_LIVE_MODEL=gemini-3.8-live` from the
 * previous script default, or `gemini-3.1-flash-live-preview` from the // pragma: allowlist secret
 * pre-Sep-22 default that voice-bridge-only redeploys never replaced.
 * Neither string is a pin by itself. An enterprise `geminiLiveModel` is.
 *
 * A leftover `GEMINI_LIVE_KEEP_MODEL=1` next to `gemini-3.8-live` is
 * ignored. That flag is written only by an enterprise pin of that id,
 * and this function runs with the pin gone, so clearing the pin
 * migrates the tenant. The same flag next to
 * `gemini-3.1-flash-live-preview` is kept: that id was never the one // pragma: allowlist secret
 * the pin's keep flag was built to clear, so `KEEP=1` there is an
 * explicit stay-put. An enterprise pin of either retired id sets
 * `keep`, because the bridge otherwise migrates that id to Live 1.
 * Clearing an enterprise pin of the preview id leaves that flag in
 * the file, so the next redeploy still keeps the preview until the
 * flag is cleared or another pin is set. Clearing a pin of
 * `gemini-3.8-live` does migrate, because leftover KEEP on that id
 * is ignored. Any other explicit id is left as written, with keep
 * cleared.
 */
export function planPreservedLiveModelEnv(input: {
  currentModel: string | null | undefined;
  keepModel?: string | null;
  enterpriseLiveModel?: string | null;
}): PreservedLiveModelEnv {
  const enterprise = (input.enterpriseLiveModel ?? "").trim();
  if (enterprise) {
    return { model: enterprise, keep: isRetiredGeminiLiveDefault(enterprise) };
  }
  const current = (input.currentModel ?? "").trim();
  const keep = (input.keepModel ?? "").trim() === "1";
  if (current === GEMINI_LIVE_MODEL_LEGACY_PREVIEW && keep) {
    return { model: current, keep: true }; // pragma: allowlist secret
  }
  if (!current || isRetiredGeminiLiveDefault(current)) {
    return { model: GEMINI_LIVE_MODEL_DEFAULT, keep: false };
  }
  return { model: current, keep: false };
}

/**
 * Env pair a full deploy should pass into deploy-client.sh.
 *
 * An enterprise pin wins. A pin of a retired fleet default also sets
 * keep, so the bridge does not migrate it. `envLiveModel` equal to one
 * of those retired ids is the stale laptop or `.env.example` value, not
 * a pin, so it is dropped and the script default (`gemini-live-1`) applies.
 */
export function deployLiveModelEnv(input: {
  enterpriseLiveModel?: string | null;
  envLiveModel?: string | null;
}): { model: string; keepModel: string } {
  const enterprise = (input.enterpriseLiveModel ?? "").trim();
  if (enterprise) {
    return {
      model: enterprise,
      keepModel: isRetiredGeminiLiveDefault(enterprise) ? "1" : ""
    };
  }
  const envModel = (input.envLiveModel ?? "").trim();
  if (!envModel || isRetiredGeminiLiveDefault(envModel)) {
    return { model: "", keepModel: "" };
  }
  return { model: envModel, keepModel: "" };
}

export function isGeminiLive1(model: string): boolean {
  return model.trim().toLowerCase() === GEMINI_LIVE_MODEL_DEFAULT;
}

/**
 * Blank env uses Live 1 and falls back to 3.8-live. A retired fleet
 * default (`gemini-3.8-live`, or the pre-Sep-22
 * `gemini-3.1-flash-live-preview`) is treated the same way: voice-bridge // pragma: allowlist secret
 * redeploy preserves `.env`, so those strings are still on boxes that
 * were deployed before the Live 1 cutover. They are not a deliberate
 * rollback. Pass keepModel `"1"` (`GEMINI_LIVE_KEEP_MODEL`) to honor
 * that string. A kept preview id still falls back to 3.8-live if
 * connect throws. A kept 3.8-live does not, because that is already
 * the fallback. Any other explicit live id is honored, and still
 * falls back to 3.8-live if connect throws. Incompatible ids are
 * not attempted.
 */
export function resolveGeminiLiveModel(
  envValue: string | undefined | null,
  keepModel?: string | null
): ResolvedLiveModel {
  const raw = (envValue ?? "").trim();
  const keep = (keepModel ?? "").trim() === "1";
  if (!raw || isIncompatibleLiveModel(raw)) {
    return {
      model: GEMINI_LIVE_MODEL_DEFAULT,
      fallback: GEMINI_LIVE_MODEL_FALLBACK,
      rejected: raw && isIncompatibleLiveModel(raw) ? raw : null
    };
  }
  if (raw === GEMINI_LIVE_MODEL_DEFAULT) {
    return { model: raw, fallback: GEMINI_LIVE_MODEL_FALLBACK, rejected: null };
  }
  if (isRetiredGeminiLiveDefault(raw) && !keep) {
    return {
      model: GEMINI_LIVE_MODEL_DEFAULT,
      fallback: GEMINI_LIVE_MODEL_FALLBACK,
      rejected: null
    };
  }
  if (raw === GEMINI_LIVE_MODEL_FALLBACK) {
    return { model: raw, fallback: null, rejected: null };
  }
  return { model: raw, fallback: GEMINI_LIVE_MODEL_FALLBACK, rejected: null };
}

export type LiveConnectExtras = {
  thinkingConfig?: { thinkingLevel: "MINIMAL" };
};

/** Model-specific fields merged into `ai.live.connect` config. */
export function liveConnectExtras(model: string): LiveConnectExtras {
  if (!isGeminiLive1(model)) return {};
  return { thinkingConfig: { thinkingLevel: "MINIMAL" } };
}

/**
 * BLOCKING tools are legal on Live 1 only while thinking is omitted or
 * MINIMAL. That is the case for every model this module configures.
 */
export function liveThinkingAllowsBlockingTools(model: string): boolean {
  const level = liveConnectExtras(model).thinkingConfig?.thinkingLevel;
  return level === undefined || level === "MINIMAL";
}

/**
 * Prebuilt voice only. No `languageCode`: pinning an accent would fight
 * a caller who switches language mid-call.
 */
export function buildLiveSpeechConfig(voiceName: string): {
  speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } };
} {
  return {
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } }
  };
}

/**
 * Milliseconds from Live `setupComplete` to the first downlink audio
 * chunk. Null when either timestamp is missing or audio predates setup.
 */
export function firstAudioLatencyMs(
  setupCompleteAtMs: number,
  firstAudioAtMs: number
): number | null {
  if (!Number.isFinite(setupCompleteAtMs) || !Number.isFinite(firstAudioAtMs)) return null;
  const delta = firstAudioAtMs - setupCompleteAtMs;
  if (delta < 0) return null;
  return delta;
}

/**
 * Close and error side effects (ended, onLiveClose, transcript finalize)
 * belong to the attempt whose `live.connect` promise already resolved.
 * The SDK can emit onclose before that promise rejects. Acting on that
 * close marks the call ended before the fallback attempt starts.
 */
export function liveConnectCloseIsCommitted(
  mine: number,
  liveAttempt: number,
  committedAttempt: number
): boolean {
  return mine === liveAttempt && committedAttempt === mine;
}

/**
 * Open `model`, and on throw open `fallbackModel` once. A mid-call socket
 * close is not a fallback: the caller is already on the line. Both
 * failures propagate the second error.
 */
export async function connectGeminiLiveWithFallback<T>(args: {
  model: string;
  fallbackModel: string | null;
  connect: (model: string) => Promise<T>;
  onFallback?: (info: { from: string; to: string; error: unknown }) => void;
}): Promise<{ session: T; model: string; fellBack: boolean }> {
  try {
    const session = await args.connect(args.model);
    return { session, model: args.model, fellBack: false };
  } catch (error) {
    const next = args.fallbackModel?.trim() || null;
    if (!next || next === args.model) throw error;
    args.onFallback?.({ from: args.model, to: next, error });
    const session = await args.connect(next);
    return { session, model: next, fellBack: true }; // pragma: allowlist secret
  }
}
