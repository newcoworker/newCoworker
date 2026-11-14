/**
 * Gemini Developer API client options for the voice bridge.
 *
 * Split out of gemini-telnyx-bridge.ts so the repo-root vitest suite can pin
 * the API version without importing `@google/genai` (that package is only
 * installed inside vps/voice-bridge).
 *
 * `@google/genai` 2.32.0 defaults the Gemini Developer API to `v1beta`
 * (`GOOGLE_AI_API_DEFAULT_VERSION` in `_api_client.ts`). 3.0.0 changes that
 * default to `v1` and also honors `GOOGLE_GENAI_API_VERSION` when the
 * constructor omits a version. `Live.connect` interpolates
 * `apiClient.getApiVersion()` into the websocket service name:
 *
 *   wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${apiVersion}.GenerativeService.BidiGenerateContent
 *
 * An unpinned client on 3.0.0 would move every live call from `v1beta` to
 * `v1`. The constructor `apiVersion` wins over the environment variable, so
 * the pin lives here rather than in a box env file. On 2.32.0 this is the
 * same version the SDK already defaulted to.
 */
export const GEMINI_DEVELOPER_API_VERSION = "v1beta" as const;

export function geminiDeveloperClientOptions(apiKey: string): {
  apiKey: string;
  apiVersion: typeof GEMINI_DEVELOPER_API_VERSION;
} {
  return { apiKey, apiVersion: GEMINI_DEVELOPER_API_VERSION };
}
