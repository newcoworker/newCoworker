/**
 * The read-only command `debug/box-verify.ts` runs on a tenant box.
 * Kept here so the admin worker and the script cannot drift.
 */
export const BOX_VERIFY_COMMAND = [
  "grep -E '^(GEMINI_LIVE_SESSION_MAX_MS|GEMINI_LIVE_ENABLED|VOICE_TRANSCRIPTION_ENABLED|BRIDGE_MEDIA_WSS_ORIGIN|BUSINESS_ID)=' /opt/voice-bridge/.env",
  "docker ps --format '{{.Names}} {{.Status}}'",
  "curl -s -o /dev/null -w 'bridge http %{http_code}\\n' http://127.0.0.1:8090/",
  "free -m | head -2"
].join(" && echo --- && ");
