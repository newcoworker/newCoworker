---
name: genai-api-version-pin
description: voice-bridge pins the Gemini Developer API to v1beta so a @google/genai major cannot move the Live socket
metadata:
  type: project
---

## project-genai-developer-api-version-pin

`@google/genai` 2.32.0 defaults the Gemini Developer API to `v1beta`
(`GOOGLE_AI_API_DEFAULT_VERSION` in `src/_api_client.ts`). 3.0.0 (2026-11-06)
changes that default to `v1` and reads `GOOGLE_GENAI_API_VERSION` when the
constructor omits a version. Vertex (`vertexai: true`) stays `v1beta1` and
is not what the voice bridge uses.

`Live.connect` builds:

`wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${apiVersion}.GenerativeService.BidiGenerateContent`

`apiVersion` comes from `apiClient.getApiVersion()`, which is the constructor
`apiVersion` (or `httpOptions.apiVersion`). The constructor field wins over
the env var. Voice-bridge has one `new GoogleGenAI`, inside
`createGeminiTelnyxBridge`, and every Live session including pre-open and
reconnect goes through it.

The pin is `GEMINI_DEVELOPER_API_VERSION = "v1beta"` in
`vps/voice-bridge/src/gemini-client.ts`, passed as
`new GoogleGenAI(geminiDeveloperClientOptions(opts.apiKey))`. On 2.32.0 that
is the version the SDK already used, so the pin does not change live
behavior. `voice_bridge_gemini_session_start` records `api_version`.

The voice-bridge image is already `node:22-alpine`. 3.0.0's other break,
`engines.node >= 22`, matches that image. `CodeExecutionResultStep.result`
widening is the interactions API, which this bridge does not call.

Do not merge a `@google/genai` major in `vps/voice-bridge` that drops this
pin. A real Live `setupComplete` on the bumped package, with this pin, is
the check that the socket still opens. Do not prove it by redeploying a
customer VPS.
