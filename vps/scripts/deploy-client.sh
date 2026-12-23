#!/usr/bin/env bash
# deploy-client.sh, Provision a client-specific configuration on the VPS
# Called from the orchestration API after bootstrap.sh has run.
#
# Environment variables expected:
#   BUSINESS_ID, UUID from Supabase
#   TIER, starter | standard (ENTITLEMENTS: drives the
#                               aiflow-render gate; hardware decisions key on
#                               VPS_SIZE)
#   VPS_SIZE, kvm1 | kvm2 | kvm4 | kvm8 (HARDWARE: drives the
#                               local Ollama fallback model, kvm1 has NONE: AI
#                               is Gemini-only and over-cap turns refuse; kvm2
#                               and kvm4 share the llama fallback; only kvm8
#                               carries qwen). The
#                               orchestrator ALWAYS passes this explicitly;
#                               the unset fallback below (starter→kvm1,
#                               standard→kvm8) only guards manual runs and may
#                               not match the box, always set VPS_SIZE.
#   SUPABASE_URL, Supabase project URL
#   SUPABASE_SERVICE_KEY, Service role key (write config back)
#   CLOUDFLARE_TUNNEL_TOKEN, cloudflared tunnel token
#   ROWBOAT_GATEWAY_TOKEN, shared bearer token for Rowboat gateway auth
#   NOTIFICATIONS_WEBHOOK_TOKEN, token for Supabase Edge Function auth
#   TELNYX_API_KEY, Telnyx API key (Messaging + Call Control)
#   TELNYX_MESSAGING_PROFILE_ID, Telnyx messaging profile for SMS
#   TELNYX_SMS_FROM_E164, optional E.164 from-number
#   STREAM_URL_SIGNING_SECRET, HMAC secret for media stream URLs (Edge + bridge)
#   BRIDGE_MEDIA_WSS_ORIGIN, public wss:// origin for the VPS voice bridge
#   GOOGLE_API_KEY, Gemini API key; blank disables Live on the bridge
#   GEMINI_LIVE_MODEL, optional; default gemini-live-1
#   VOICE_NAME, optional; prebuilt Gemini Live voice (enterprise
#                               voice picker). Blank keeps the model default.
#   GEMINI_ROWBOAT_MODEL, optional; Gemini model used by Rowboat's voice_task
#                               agent via the llm-router sidecar. Defaults to
#                               gemini-3.8-flash.
#   OWNER_CHAT_MODEL, optional; model for the OwnerCoworker (owner
#                               dashboard chat) agent. Defaults to
#                               gemini-3.5-flash-lite; degrades to OLLAMA_MODEL
#                               on a keyless host.
#   SMS_CHAT_MODEL, optional; model for the Coworker (inbound SMS)
#                               agent. Defaults to gemini-3.5-flash-lite (shares
#                               the owner-chat spend cap; falls back to the
#                               CoworkerLocal/Qwen twin once tripped); degrades
#                               to OLLAMA_MODEL on a keyless host.
#   LLM_ROUTER_PORT, optional; loopback port for the llm-router
#                               sidecar (default 11435).
#   GEMINI_LIVE_ENABLED, optional secondary rollout kill switch for the
#                               bridge ("false" keeps media WS up but silences
#                               AI audio). When unset the deploy preserves any
#                               value already present in the VPS's existing
#                               /opt/voice-bridge/.env, defaulting to "true".
#                               This matches the bridge's own default in
#                               vps/voice-bridge/src/index.ts.
#   VOICE_TRANSCRIPTION_ENABLED, optional rollout flag for Gemini Live
#                               transcript capture. "true" attaches the
#                               Supabase transcript adapter in the bridge and
#                               persists voice_call_transcript_turns rows.
#                               Same preserve-existing-value pattern as
#                               GEMINI_LIVE_ENABLED: when unset the deploy
#                               keeps whatever is in /opt/voice-bridge/.env,
#                               defaulting to "false" (off for staged rollout).
#   GEMINI_LIVE_SESSION_MAX_MS, optional per-box Gemini Live session cap in
#                               milliseconds (e.g. 300000 = the HQ demo line's
#                               5-minute cap). Same preserve-existing-value
#                               pattern as GEMINI_LIVE_ENABLED: when unset the
#                               deploy keeps whatever is in the box's existing
#                               /opt/voice-bridge/.env; blank means the
#                               bridge's in-code default (14 minutes).
#   VOICE_BRIDGE_SMS_RELOAD_SECRET, optional bearer the bridge sends to
#                               POST /api/internal/usage-pack-auto-reload-now
#                               and to no other route. Not INTERNAL_CRON_SECRET.
#                               The app env of the same name must be the same
#                               string. When unset or blank the deploy keeps
#                               whatever is already in /opt/voice-bridge/.env.
#                               A non-blank value overwrites it (rotation).
#                               Blank on a brand-new box skips the one
#                               auto-reload retry; the monthly cap refusal
#                               still stands.
#   VOICE_BRIDGE_SRC, optional; path on VPS to copy bridge source from
#                               (default: /opt/newcoworker-repo/vps/voice-bridge).
#                               Operator is responsible for syncing the repo to
#                               this path (e.g. via git clone in bootstrap.sh or
#                               a rsync from the orchestrator).
#   PROVISIONING_PROGRESS_URL, optional; POST JSON progress to app (see report_progress)
#   PROVISIONING_PROGRESS_TOKEN, Bearer token for progress API
#   DATA_RESIDENCY_ENABLED, "true" stands up the residency data-api +
#                               box-local Postgres (enterprise tenants with
#                               data_residency_mode past 'supabase'); any
#                               other value tears a stale stack down. The
#                               API's bearer is ROWBOAT_GATEWAY_TOKEN and the
#                               tunnel publishes data-<businessId>.<zone> →
#                               127.0.0.1:8091.

set -euo pipefail

TIER="${TIER:-standard}"
if [[ -z "${VPS_SIZE:-}" ]]; then
  if [[ "$TIER" == "starter" ]]; then VPS_SIZE="kvm1"; else VPS_SIZE="kvm8"; fi
fi
# ensure-host-persistence.sh is a child bash. An unexported fallback
# (starter to kvm1) would not reach it, and the zram unit would be skipped.
export VPS_SIZE
# kvm1 carries no local Ollama model (bootstrap skips the install). Every
# local-fallback decision below keys on this flag instead of re-testing the
# size string.
if [[ "$VPS_SIZE" == "kvm1" ]]; then HAS_LOCAL_MODEL="false"; else HAS_LOCAL_MODEL="true"; fi
: "${BUSINESS_ID:?BUSINESS_ID is required}"
LOG="/var/log/deploy-client-${BUSINESS_ID}.log"
LOCK_FILE="/var/lock/nc-deploy-${BUSINESS_ID}.lock"
EXIT_FILE="/var/run/nc-deploy-${BUSINESS_ID}.exit"
PID_FILE="/var/run/nc-deploy-${BUSINESS_ID}.pid"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG"; }

report_progress() {
  local pct="$1" phase="$2" msg="$3"
  if [[ -z "${PROVISIONING_PROGRESS_URL:-}" || -z "${PROVISIONING_PROGRESS_TOKEN:-}" ]]; then
    return 0
  fi
  local json
  json=$(jq -nc \
    --arg id "${BUSINESS_ID}" \
    --argjson pct "$pct" \
    --arg ph "$phase" \
    --arg msg "$msg" \
    '{businessId:$id, percent:$pct, phase:$ph, message:$msg}')
  curl -sf -X POST "${PROVISIONING_PROGRESS_URL}" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer ${PROVISIONING_PROGRESS_TOKEN}" \
    -d "$json" || true
}

# Single-flight: a second deploy for the same tenant must not stack on top
# of an in-flight one (watchdog retry while the first nohup is still
# running). Exit 75 (EX_TEMPFAIL) so the orchestrator can attach-and-poll.
mkdir -p /var/lock /var/run
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "deploy already running (lock ${LOCK_FILE}); refusing to start a second copy"
  exit 75
fi
echo $$ > "$PID_FILE"
rm -f "$EXIT_FILE"

finish_deploy() {
  local code=$?
  # Always write the exit file before reporting progress so a poller that
  # races the progress POST still sees a terminal code.
  echo "$code" > "$EXIT_FILE" || true
  if [[ "$code" -eq 0 ]]; then
    report_progress 100 "deploy_client_complete" "deploy-client.sh finished successfully"
  else
    report_progress 95 "deploy_client_failed" "deploy-client.sh exited ${code}"
  fi
  rm -f "$PID_FILE" || true
}
trap finish_deploy EXIT

log "=== Deploying client: ${BUSINESS_ID} (TIER=${TIER}, VPS_SIZE=${VPS_SIZE}) ==="

# ------------------------------------------------------------------
# 1. Fetch business config from Supabase and write Rowboat vault
# ------------------------------------------------------------------
log "Fetching business config from Supabase..."
CONFIG_JSON=$(curl -sf \
  -H "apikey: ${SUPABASE_SERVICE_KEY}" \
  -H "Authorization: Bearer ${SUPABASE_SERVICE_KEY}" \
  "${SUPABASE_URL}/rest/v1/business_configs?business_id=eq.${BUSINESS_ID}&select=soul_md,identity_md,memory_md,website_md,profile_md" \
  | jq -r '.[0]')

SOUL_MD=$(echo "$CONFIG_JSON" | jq -r '.soul_md // empty')
IDENTITY_MD=$(echo "$CONFIG_JSON" | jq -r '.identity_md // empty')
MEMORY_MD=$(echo "$CONFIG_JSON" | jq -r '.memory_md // empty')
# website_md is optional; absent on older deployments without the
# 20260426000000_add_business_website migration applied yet.
WEBSITE_MD=$(echo "$CONFIG_JSON" | jq -r '.website_md // empty')
# profile_md (rendered Business-profile block: hours/address/contact) is
# optional; absent before the 20260822000000_business_profile migration.
PROFILE_MD=$(echo "$CONFIG_JSON" | jq -r '.profile_md // empty')

slugify() {
  echo "$1" \
    | tr '[:upper:]' '[:lower:]' \
    | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//'
}

mkdir -p /opt/rowboat/vault /opt/rowboat/memory

echo "$SOUL_MD"     > /opt/rowboat/vault/soul.md
echo "$IDENTITY_MD" > /opt/rowboat/vault/identity.md
echo "$MEMORY_MD"   > /opt/rowboat/vault/memory.md
# website.md is written even when empty so the voice-bridge vault loader has
# a stable file to stat; an empty file simply omits the website section from
# Gemini Live's system instruction.
echo "$WEBSITE_MD"  > /opt/rowboat/vault/website.md
# profile.md: rendered Business-profile block (same empty-file convention).
echo "$PROFILE_MD"  > /opt/rowboat/vault/profile.md
# documents.md: client-facing documents digest. Always empty at provision
# time (no uploads exist yet), the post-upload vault sync
# (src/lib/vps/sync-vault.ts) populates it. Touched here so the voice-bridge
# vault loader has a stable file to stat.
touch /opt/rowboat/vault/documents.md

mkdir -p /opt/rowboat/memory/Organizations /opt/rowboat/memory/People /opt/rowboat/memory/Topics /opt/rowboat/memory/Projects
mkdir -p /opt/rowboat/memory/.newcoworker-seeds

BUSINESS_NAME=$(echo "$IDENTITY_MD" | awk -F': ' '/^Business Name:/ {print $2; exit}')
OWNER_NAME=$(echo "$IDENTITY_MD" | awk -F': ' '/^Owner \/ Primary Contact:/ {print $2; exit}')

BUSINESS_SLUG=$(slugify "${BUSINESS_NAME:-business}")
OWNER_SLUG=$(slugify "${OWNER_NAME:-primary-contact}")
SEED_MANIFEST="/opt/rowboat/memory/.newcoworker-seeds/${BUSINESS_ID}.list"

if [[ -f "$SEED_MANIFEST" ]]; then
  while IFS= read -r seeded_path; do
    [[ -n "$seeded_path" ]] || continue
    rm -f "$seeded_path"
  done < "$SEED_MANIFEST"
fi

ORGANIZATION_NOTE="/opt/rowboat/memory/Organizations/${BUSINESS_SLUG}.md"
OWNER_NOTE="/opt/rowboat/memory/People/${OWNER_SLUG}.md"
RULES_NOTE="/opt/rowboat/memory/Topics/assistant-operating-rules.md"
PLAYBOOK_NOTE="/opt/rowboat/memory/Topics/conversation-playbook.md"
BOOTSTRAP_NOTE="/opt/rowboat/memory/Projects/onboarding-bootstrap.md"

cat > "$ORGANIZATION_NOTE" <<EOF
# ${BUSINESS_NAME:-Business}

Seeded during New Coworker onboarding.

## Identity
$(printf '%s\n' "$IDENTITY_MD")
EOF

cat > "$OWNER_NOTE" <<EOF
# ${OWNER_NAME:-Primary Contact}

## Relationship
- Primary contact for ${BUSINESS_NAME:-the business}

## Notes
- Seeded during New Coworker onboarding.
EOF

cat > "$RULES_NOTE" <<EOF
# Assistant Operating Rules

$(printf '%s\n' "$SOUL_MD")
EOF

cat > "$PLAYBOOK_NOTE" <<EOF
# Conversation Playbook

$(printf '%s\n' "$MEMORY_MD")
EOF

cat > "$BOOTSTRAP_NOTE" <<EOF
# Onboarding Bootstrap

- Business: ${BUSINESS_NAME:-Business}
- Seeded At: $(date -u '+%Y-%m-%dT%H:%M:%SZ')
- Source: New Coworker onboarding chat
- Vault Files: soul.md, identity.md, memory.md
EOF

cat > "$SEED_MANIFEST" <<EOF
$ORGANIZATION_NOTE
$OWNER_NOTE
$RULES_NOTE
$PLAYBOOK_NOTE
$BOOTSTRAP_NOTE
EOF

report_progress 42 "vault_seeded" "Vault and memory seeds written"

# ------------------------------------------------------------------
# 2. Write Rowboat .env with client-specific values
# ------------------------------------------------------------------
log "Writing Rowboat .env..."

# Hardware-aware model selection (local Ollama FALLBACK only, the primary
# chat/SMS path is Gemini via the llm-router; this model serves cap-tripped
# and outage turns).
# KVM1 (4GB): NO local model, Ollama is never installed; over-cap turns
# refuse instead of degrading (fleet economics Phase E decision).
# KVM2 (8GB) / KVM4 (16GB): **`llama3.2:3b`**. KVM8 (32GB CPU) only: **`qwen3:4b-instruct`**. Dual fast/balanced tags are for GPU hosts only.
if [[ "${HAS_LOCAL_MODEL}" == "false" ]]; then
  OLLAMA_MODEL=""
elif [[ "${VPS_SIZE}" == "kvm2" || "${VPS_SIZE}" == "kvm4" ]]; then
  OLLAMA_MODEL="llama3.2:3b"
else
  OLLAMA_MODEL="qwen3:4b-instruct"
fi
# Optional: cap num_ctx for starter TTFT, see vps/fragments/ollama-Modelfile-starter-4096.example

# llm-router sidecar: Rowboat talks to a small proxy (compose service
# `llm-router`) that forwards llama*/qwen* traffic to Ollama and gemini-*
# traffic to Gemini's OpenAI-compatible endpoint. This lets a single Rowboat
# container serve both the SMS dispatcher agent (Ollama) and the voice_task
# agent (Gemini).
LLM_ROUTER_PORT="${LLM_ROUTER_PORT:-11435}"
# gemini-3.8-flash (on models.list by 2026-09-03): replaces 3.7-flash, its
# direct successor for agentic/tool work at the same post-intro list price
# ($1.50/$7.50 per 1M). Verify any new id live on BOTH :generateContent and
# the OpenAI-compat route the llm-router uses before changing this default:
# the old "gemini-3.1-flash" default did NOT exist on the API (404 on both)
# and broke voice turns fleet-wide. gemini-3.8-flash verified live on both
# routes 2026-09-03 (thinkingLevel minimal 400s, same as 3.7; retry to low).
GEMINI_ROWBOAT_MODEL_DEFAULT="gemini-3.8-flash"

# Owner-dashboard chat model (OwnerCoworker agent only, SMS's Coworker agent
# stays on the local Ollama model for $0 marginal cost). The owner surface
# sends a long prompt every turn (agent instructions + OWNER_PREAMBLE + synced
# memory + recent tail) and is interactive, so the CPU-only local model's cold
# prompt prefill (~27 tok/s ⇒ ~100s+ on a fresh turn, growing with thread age)
# blew past the worker's Rowboat timeout. Routing OwnerCoworker through the
# llm-router to Gemini (gemini-* ⇒ Google) measured ~2.8s end-to-end and 100%
# correct vs ~100s+ on qwen, for ~$0.0003/turn (see debug/bench-* + the
# dashboard-chat-model-benchmark canvas). Override to a local tag (e.g.
# qwen3:4b-instruct) to fall back to fully-local owner chat.
# Default history: 2.5-flash-lite → 2.5-flash after the 2026-07-15 KYP Ads
# owner-chat session (the lite model answered "yeah" with a business-hours
# non-sequitur, contradicted itself about the tenant's live Calendly
# connection within four turns, answered the owner's own decision checklist
# on his behalf, and on an SMS resend passed its previous CHAT reply as the
# message body, the same context-blindness class as the 2026-07-14 Truly
# incident that bumped SMS_CHAT_MODEL below). Bumped again 2.5-flash →
# gemini-3.5-flash-lite (GA 2026-07-21): SAME list price ($0.30/$2.50 per
# 1M, priced in _shared/chat_spend_cap.ts + src/lib/billing/ai-spend-meter.ts),
# far stronger context-following and 350 tok/s. Gemini 3.x is usable on this
# path since the llm-router thought-signature shim (PR #683, verified live
# 2026-07-16). Note: 3.x thinking tokens bill as output, so per-turn cost
# can run above 2.5-flash despite the identical list price, watch
# /admin/gemini after a default change and prefer a lower thinking level
# over reverting the model.
OWNER_CHAT_MODEL_DEFAULT="gemini-3.5-flash-lite"
OWNER_CHAT_MODEL=${OWNER_CHAT_MODEL:-${OWNER_CHAT_MODEL_DEFAULT}}

# Safety fallback: a gemini-* OwnerCoworker model is only reachable when
# GOOGLE_API_KEY is set, the llm-router returns 503 for gemini-* routes with
# no key. Seeding Gemini on a keyless host would break owner dashboard chat on
# every turn (worse than the slow-but-working local model), so degrade to the
# local Ollama tag instead. Tenants with a key keep Gemini.
# On kvm1 there IS no local tag to degrade to, a keyless kvm1 host has no
# working AI at all, so fail the deploy loudly instead of shipping a tenant
# whose every chat/SMS turn 503s.
case "${OWNER_CHAT_MODEL}" in
  gemini-*)
    if [[ -z "${GOOGLE_API_KEY:-}" ]]; then
      if [[ "${HAS_LOCAL_MODEL}" == "false" ]]; then
        log "FATAL: OWNER_CHAT_MODEL=${OWNER_CHAT_MODEL} requires GOOGLE_API_KEY and this ${VPS_SIZE} host has no local model to fall back to."
        exit 1
      fi
      log "WARNING: OWNER_CHAT_MODEL=${OWNER_CHAT_MODEL} requires GOOGLE_API_KEY but none is set; falling back to local ${OLLAMA_MODEL} for OwnerCoworker."
      OWNER_CHAT_MODEL="${OLLAMA_MODEL}"
    fi
    ;;
esac

# Inbound-SMS chat model (the `Coworker` startAgent). Repointed off local Qwen
# to Gemini for the same latency/quality win owner chat got, the CPU-only
# local model routinely took >20s for the first SMS reply. Gemini bills per
# token, so the SMS Edge worker shares the owner-chat $10/period fuse and
# falls back to the `CoworkerLocal` (Qwen) twin once the COMBINED spend trips
# the cap. Default history: 2.5-flash-lite → 2.5-flash after the 2026-07-14
# Truly incident (the lite model ignored a system preamble containing the
# exact answer context and replied context-blind). Bumped again 2.5-flash →
# gemini-3.5-flash-lite (GA 2026-07-21): SAME list price ($0.30/$2.50 per
# 1M, priced in _shared/chat_spend_cap.ts + src/lib/billing/ai-spend-meter.ts),
# significantly stronger agentic/context behavior, and 350 tok/s, unlike
# the earlier 3.5-flash trade (~$0.026/turn at 8-13s vs 2.5-flash
# ~$0.004/turn at 2-4s on identical probes, a poor deal at $1.50/$9.00
# list), Flash-Lite keeps the price while fixing the quality tier. Gemini
# 3.x models are USABLE on this path since PR #683: the llm-router
# round-trips thought_signature on tool calls (Rowboat's AI SDK drops it;
# the router re-injects cached/placeholder signatures), verified live
# 2026-07-16 with zero 400s on multi-turn tool calling. Note: 3.x thinking
# tokens bill as output, so per-turn cost can drift above 2.5-flash despite
# the identical list price, watch /admin/gemini after rollout and prefer a
# lower thinking level over reverting the model. Override
# SMS_CHAT_MODEL=gemini-3.7-flash per tenant when a flagship-quality trade
# is worth it. Same keyless safety fallback as OWNER_CHAT_MODEL: a gemini-*
# tag needs GOOGLE_API_KEY (the llm-router 503s gemini-* without one), so
# degrade to the local tag on a keyless host. Override SMS_CHAT_MODEL to a
# local tag to keep SMS fully local.
SMS_CHAT_MODEL_DEFAULT="gemini-3.5-flash-lite"
SMS_CHAT_MODEL=${SMS_CHAT_MODEL:-${SMS_CHAT_MODEL_DEFAULT}}
case "${SMS_CHAT_MODEL}" in
  gemini-*)
    if [[ -z "${GOOGLE_API_KEY:-}" ]]; then
      if [[ "${HAS_LOCAL_MODEL}" == "false" ]]; then
        log "FATAL: SMS_CHAT_MODEL=${SMS_CHAT_MODEL} requires GOOGLE_API_KEY and this ${VPS_SIZE} host has no local model to fall back to."
        exit 1
      fi
      log "WARNING: SMS_CHAT_MODEL=${SMS_CHAT_MODEL} requires GOOGLE_API_KEY but none is set; falling back to local ${OLLAMA_MODEL} for the SMS Coworker agent."
      SMS_CHAT_MODEL="${OLLAMA_MODEL}"
    fi
    ;;
esac

cat > /opt/rowboat/.env <<RENV_EOF
# Rowboat runtime configuration for business: ${BUSINESS_ID}
ROWBOAT_GATEWAY_TOKEN=${ROWBOAT_GATEWAY_TOKEN}
BUSINESS_ID=${BUSINESS_ID}
TIER=${TIER}
VPS_SIZE=${VPS_SIZE}

# Upstream-required Rowboat keys.
#
# The pinned Rowboat fork (apps/rowboat) reads these at boot and crashes
# when any are missing, even when the corresponding feature is disabled.
# Source of truth for the list: vps/integration/real/fixtures/rowboat.env.kvm8.integration
# (kept in lockstep with the pinned upstream SHA).
#
# We deliberately keep auth + agents-api + copilot-api in the "test stub"
# state because:
#   * USE_AUTH=false bypasses Auth0 entirely (auth0 keys are placeholders).
#   * AGENTS_API / COPILOT_API run inside Rowboat itself; the *_URL=
#     127.0.0.1:9 placeholder keeps the boot-time validator happy without
#     spinning up extra services we don't use on the dispatcher path.
#   * USE_RAG=false disables qdrant; QDRANT_URL is set so retries don't hit
#     a JSON-parse error on the fallback path.
NODE_ENV=production
PORT=3000
MONGODB_CONNECTION_STRING=mongodb://mongo:27017/rowboat
REDIS_URL=redis://redis:6379
# OPENAI_API_KEY is intentionally NOT set. Rowboat's PROVIDER_API_KEY
# below takes precedence in every fallback chain (PROVIDER_API_KEY ||
# OPENAI_API_KEY) so the placeholder never gated model calls, but the
# OpenAI Agents SDK that Rowboat is built on auto-registered a tracing
# exporter against platform.openai.com using whatever key was on hand,
# generating one [non-fatal] 401 per request. OPENAI_AGENTS_DISABLE_TRACING
# kills the exporter outright. See PR #79 / docs/runbooks/dashboard-chat-vps.md.
OPENAI_AGENTS_DISABLE_TRACING=1
USE_AUTH=false
AUTH0_BASE_URL=http://127.0.0.1:3000
AUTH0_SECRET=test_secret
AUTH0_ISSUER_BASE_URL=https://test.invalid
AUTH0_CLIENT_ID=test
AUTH0_CLIENT_SECRET=test
AGENTS_API_URL=http://127.0.0.1:9
AGENTS_API_KEY=test
COPILOT_API_URL=http://127.0.0.1:9
COPILOT_API_KEY=test
USE_RAG=false
QDRANT_URL=http://qdrant:6333
QDRANT_API_KEY=

# LLM provider routing, Rowboat talks to the llm-router sidecar (same
# docker-compose network) which forwards to Ollama for dispatcher (SMS)
# and Gemini for voice_task (voice). The llm-router service uses its
# compose DNS alias; no host.docker.internal hop needed from Rowboat.
# On a no-local-model host (kvm1) OLLAMA_MODEL is empty; every seeded agent
# carries an explicit model, so the provider defaults only exist to satisfy
# Rowboat's boot-time validator, point them at the Gemini SMS model there.
PROVIDER_BASE_URL=http://llm-router:${LLM_ROUTER_PORT}/v1
PROVIDER_API_KEY=router
PROVIDER_DEFAULT_MODEL=${OLLAMA_MODEL:-${SMS_CHAT_MODEL}}
PROVIDER_COPILOT_MODEL=${OLLAMA_MODEL:-${SMS_CHAT_MODEL}}

# Gemini model used by the voice_task agent via the llm-router.
#
# The llm-router sidecar (env_file: this file) ALSO meters exact AI-chat-budget
# spend: for every gemini-* completion it proxies for the chat surfaces (owner
# chat, SMS, summarizers, NOT voice_task, which is GEMINI_ROWBOAT_MODEL and
# billed as voice minutes) it POSTs the billed tokens to
# ${APP_BASE_URL}/api/internal/meter-gemini-spend using ROWBOAT_GATEWAY_TOKEN.
# It therefore relies on BUSINESS_ID, APP_BASE_URL, ROWBOAT_GATEWAY_TOKEN (all
# written above) and GEMINI_ROWBOAT_MODEL (to exclude the voice path) being
# present in this env file, keep them here when editing.
GOOGLE_API_KEY=${GOOGLE_API_KEY:-}
GEMINI_ROWBOAT_MODEL=${GEMINI_ROWBOAT_MODEL:-${GEMINI_ROWBOAT_MODEL_DEFAULT}}
OLLAMA_MODEL=${OLLAMA_MODEL}

# Where Rowboat should POST voice-tool calls from the voice_task agent.
# Routed through the platform Next.js app which proxies to the workspace connection / Telnyx /
# CRM loggers. ROWBOAT_GATEWAY_TOKEN authenticates these calls.
APP_BASE_URL=${APP_BASE_URL:-}

# Telnyx (SMS + voice Call Control is on platform Edge; bridge uses stream signing secret)
TELNYX_API_KEY=${TELNYX_API_KEY:-}
TELNYX_MESSAGING_PROFILE_ID=${TELNYX_MESSAGING_PROFILE_ID:-}
TELNYX_SMS_FROM_E164=${TELNYX_SMS_FROM_E164:-}
STREAM_URL_SIGNING_SECRET=${STREAM_URL_SIGNING_SECRET:-}
BRIDGE_MEDIA_WSS_ORIGIN=${BRIDGE_MEDIA_WSS_ORIGIN:-}

# Supabase notifications
NOTIFICATION_WEBHOOK=${SUPABASE_URL}/functions/v1/notifications
NOTIFICATION_WEBHOOK_TOKEN=${NOTIFICATIONS_WEBHOOK_TOKEN:-${SUPABASE_SERVICE_KEY}}

# Paths inside the Rowboat container (see bootstrap docker-compose volume mounts)
ROWBOAT_VAULT_PATH=/vault
ROWBOAT_MEMORY_PATH=/memory
RENV_EOF

# Lock down the env file: it carries ROWBOAT_GATEWAY_TOKEN,
# NOTIFICATION_WEBHOOK_TOKEN (Supabase service-role by default),
# STREAM_URL_SIGNING_SECRET, TELNYX_API_KEY, and GOOGLE_API_KEY. Root-only
# read matches the posture of /opt/rowboat/keep-warm.env and the
# voice-bridge .env written later in this script.
chmod 600 /opt/rowboat/.env

log "Rowboat .env written."

report_progress 55 "env_written" "Rowboat .env written"

# ------------------------------------------------------------------
# 2a'. Install/refresh the heartbeat monitor (cron target)
#
# bootstrap.sh schedules `/opt/newcoworker/scripts/heartbeat.sh` via cron
# on every box, but historically NOTHING installed the script itself,
# bootstrap only copied a crontab file into that directory, so the cron
# fired at a nonexistent path and the service monitor (and the posture
# reporting added Jul 2026) never ran. Install it from the staged repo on
# every deploy, mirroring keep-warm.sh below, so fleet redeploys also
# roll out heartbeat updates.
# ------------------------------------------------------------------
mkdir -p /opt/newcoworker/scripts
HEARTBEAT_SRC="${NEWCOWORKER_REPO_PATH:-/opt/newcoworker-repo}/vps/scripts/heartbeat.sh"
if [[ -f "${HEARTBEAT_SRC}" ]]; then
  install -m 0755 "${HEARTBEAT_SRC}" /opt/newcoworker/scripts/heartbeat.sh
  log "heartbeat.sh installed/updated (service monitor + posture reporting)"
else
  log "WARN: ${HEARTBEAT_SRC} missing; heartbeat monitor not installed this deploy"
fi

# Swapfile, zram unit, and /run/sshd. bootstrap.sh does this once. A box
# provisioned earlier does not get it until this deploy runs the same script.
PERSIST_SRC="${HEARTBEAT_SRC%/heartbeat.sh}/ensure-host-persistence.sh"
if [[ -f "${PERSIST_SRC}" ]]; then
  bash "${PERSIST_SRC}" || log "WARN: host persistence script failed"
else
  log "WARN: ${PERSIST_SRC} missing; swapfile and sshd privsep dir were not refreshed"
fi

# Journald, the boot reporter, and the per-minute collector. The path is
# derived from HEARTBEAT_SRC so a fleet deploy refreshes it with the heartbeat.
TELEMETRY_SRC="${HEARTBEAT_SRC%/heartbeat.sh}/ensure-box-telemetry.sh"
if [[ -f "${TELEMETRY_SRC}" ]]; then
  bash "${TELEMETRY_SRC}" || log "WARN: box telemetry install failed"
else
  log "WARN: ${TELEMETRY_SRC} missing; journald and the boot reporter were not installed"
fi

# ------------------------------------------------------------------
# 2b. Install ollama-keep-warm timer
#
# /dashboard/chat's first message cold-starts Ollama (20-40s on KVM 2),
# which is the single biggest source of "the chat is slow" reports. We
# pair `OLLAMA_KEEP_ALIVE=-1` (set in bootstrap's service override) with
# a scheduled single-token generate that stands down while the owner is
# actively chatting, implementation in vps/scripts/keep-warm.sh.
#
# No-local-model hosts (kvm1) have no Ollama to keep warm, skip, and tear
# down any timer left behind by an earlier same-box life as kvm2.
# ------------------------------------------------------------------
if [[ "${HAS_LOCAL_MODEL}" == "false" ]]; then
  log "KVM 1: skipping ollama-keep-warm.timer (no local model)."
  systemctl disable --now ollama-keep-warm.timer 2>/dev/null || true
  rm -f /etc/systemd/system/ollama-keep-warm.service /etc/systemd/system/ollama-keep-warm.timer
  systemctl daemon-reload 2>/dev/null || true
else

log "Installing ollama-keep-warm.timer..."

# Script lives alongside the staged repo so rsync from bootstrap picks it
# up; we copy into /opt/rowboat so the systemd unit has a stable path.
KEEPWARM_SRC="${NEWCOWORKER_REPO_PATH:-/opt/newcoworker-repo}/vps/scripts/keep-warm.sh"
if [[ -f "${KEEPWARM_SRC}" ]]; then
  install -m 0755 "${KEEPWARM_SRC}" /opt/rowboat/keep-warm.sh
else
  log "WARN: ${KEEPWARM_SRC} missing; keep-warm will not be installed on this deploy"
fi

# Dedicated env file, avoids exposing unrelated Rowboat secrets to a
# systemd-invoked script that only needs the 4 keys below.
cat > /opt/rowboat/keep-warm.env <<KWENV
BUSINESS_ID=${BUSINESS_ID}
SUPABASE_URL=${SUPABASE_URL}
SUPABASE_SERVICE_ROLE_KEY=${SUPABASE_SERVICE_KEY}
OLLAMA_MODEL=${OLLAMA_MODEL}
KWENV
chmod 600 /opt/rowboat/keep-warm.env

if [[ -f /opt/rowboat/keep-warm.sh ]]; then
  cat > /etc/systemd/system/ollama-keep-warm.service <<'SERVICE'
[Unit]
Description=Keep Ollama warm for /dashboard/chat
After=network-online.target ollama.service
Wants=ollama.service

[Service]
Type=oneshot
EnvironmentFile=/opt/rowboat/keep-warm.env
ExecStart=/opt/rowboat/keep-warm.sh
# Exit codes other than 0 are already swallowed inside the script so a
# transient ollama restart doesn't flag the unit red.
SuccessExitStatus=0
SERVICE

  cat > /etc/systemd/system/ollama-keep-warm.timer <<'TIMER'
[Unit]
Description=Run ollama-keep-warm every 5 minutes after boot
Requires=ollama-keep-warm.service

[Timer]
# Start soon after boot once Ollama has finished loading, then fire every 5m.
OnBootSec=2min
OnUnitActiveSec=5min
AccuracySec=30s
Unit=ollama-keep-warm.service

[Install]
WantedBy=timers.target
TIMER

  systemctl daemon-reload
  systemctl enable --now ollama-keep-warm.timer
  log "ollama-keep-warm.timer enabled"
else
  log "WARN: skipping ollama-keep-warm.timer install (script missing)"
fi

fi # end HAS_LOCAL_MODEL keep-warm gate

# ------------------------------------------------------------------
# 3. Apply Rowboat stack.
#
# `--force-recreate` is mandatory: without it, `docker compose up` keeps
# the existing container alive when ONLY the env_file changed (compose
# only auto-recreates when image / yaml-level config diff). On a tenant
# re-deploy that rotates secrets (ROWBOAT_GATEWAY_TOKEN,
# STREAM_URL_SIGNING_SECRET) or adds a previously-missing key (the
# late-2025 MONGODB_CONNECTION_STRING / REDIS_URL / AUTH0_* additions),
# the running container would silently fall back to its in-image
# defaults and crash-loop on Redis ECONNREFUSED 127.0.0.1:6379.
#
# `--remove-orphans` drops the legacy `ollama` compose service from
# pre-2026-04 layouts that ran ollama inside the same compose project.
#
# Re-stage the llm-router source from the refreshed repo FIRST. The router's
# compose `build:` context is /opt/rowboat/llm-router, which bootstrap.sh
# populates on first boot but deploy-client.sh historically never refreshed.
# A fleet redeploy (redeploy-deploy-client.ts) re-pins /opt/newcoworker-repo
# to the requested ref, but `docker compose up --build` rebuilds the router
# from the STALE /opt/rowboat/llm-router copy, silently shipping pre-merge
# router code (e.g. the router never picks up exact AI-chat-budget metering)
# while still stamping a fresh image timestamp. Mirror bootstrap.sh's staging
# so every deploy rebuilds the sidecar from THIS deploy's code.
LLM_ROUTER_SRC="${LLM_ROUTER_SRC:-/opt/newcoworker-repo/vps/llm-router}"
LLM_ROUTER_DEST="/opt/rowboat/llm-router"
if [[ -d "${LLM_ROUTER_SRC}" ]]; then
  mkdir -p "${LLM_ROUTER_DEST}"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete --exclude "node_modules" "${LLM_ROUTER_SRC}/" "${LLM_ROUTER_DEST}/"
  else
    cp -R "${LLM_ROUTER_SRC}/." "${LLM_ROUTER_DEST}/"
  fi
  log "llm-router source re-staged at ${LLM_ROUTER_DEST}"
else
  log "WARN: llm-router source not found at ${LLM_ROUTER_SRC}; compose build will reuse existing ${LLM_ROUTER_DEST}"
fi

docker compose -f /opt/rowboat/docker-compose.yml up -d --build --force-recreate --remove-orphans || true
log "Rowboat stack updated."

# Bands align with integration ordering: stack up → HTTP readiness → tunnel → Supabase patch (see vps/integration/README.md).
report_progress 68 "rowboat_stack" "Docker Compose stack updated"

if curl -sf --max-time 15 http://127.0.0.1:3000/health >/dev/null 2>&1 || curl -sf --max-time 15 http://127.0.0.1:3000/ >/dev/null 2>&1; then
  report_progress 78 "rowboat_http" "Rowboat HTTP endpoint reachable"
else
  log "WARN: Rowboat /health HTTP check failed (containers may still be warming)"
fi

# ------------------------------------------------------------------
# 3b. Seed the per-tenant Rowboat project + api_key
#
# Rowboat does not expose a public REST API for project creation, projects
# live as documents in the bundled MongoDB. We use the same pattern the
# integration tests use (see tests/integration/kvm-rowboat/mongo-seed.ts):
# stage a mongosh script, copy it into the mongo container, and run it.
#
# Why this is mandatory: /api/dashboard/chat reads
# `business_configs.rowboat_project_id` and POSTs to
# `https://<biz>.newcoworker.com/api/v1/<projectId>/chat`. Rowboat
# rejects unknown projectIds with HTTP 404, which the dashboard surfaces
# as "your coworker's chat service isn't ready yet", even when every
# container is healthy. Seeding here closes that gap on the deploy path.
#
# Schema notes:
#   * `_id` is the projectId. We use BUSINESS_ID directly so the same
#     identifier flows through Supabase → tunnel hostname → Rowboat URL.
#   * `api_keys` row uses `key = ROWBOAT_GATEWAY_TOKEN` so the bearer
#     the platform Next.js app sends from /api/dashboard/chat
#     authenticates one-shot. Same shared bearer the voice-bridge uses.
#   * `liveWorkflow.agents[0]` is a "conversation" agent populated from
#     the tenant's soul.md / identity.md / memory.md. The platform's
#     chat copy expects a `user_facing` agent; mirror upstream.
#   * Idempotent: deleteMany then insertOne, matched on _id / projectId.
# ------------------------------------------------------------------
log "Seeding Rowboat project ${BUSINESS_ID}..."
SEED_TMP=$(mktemp /tmp/rowboat-seed.XXXXXX.js)
chmod 600 "${SEED_TMP}"

# Build the workflow JSON safely with jq so embedded quotes / newlines in
# the .md vault files don't break mongosh parsing. Empty md files collapse
# to empty strings, which Rowboat tolerates, the agent just runs with
# whatever instructions are non-empty.
# Field order must stay in lockstep with buildAgentInstructions in
# src/lib/vps/sync-vault.ts (identity → profile → soul → website → memory).
ROWBOAT_INSTRUCTIONS=$(jq -nRs --arg soul "$SOUL_MD" --arg id "$IDENTITY_MD" --arg mem "$MEMORY_MD" --arg web "$WEBSITE_MD" --arg profile "$PROFILE_MD" '
  ([$id, $profile, $soul, $web, $mem] | map(select(length > 0)) | join("\n\n"))
' || echo "")
ROWBOAT_INSTRUCTIONS=${ROWBOAT_INSTRUCTIONS:-"You are a professional AI coworker. Reply concisely and helpfully."}
# Vault sync (buildAgentInstructions) also drops memory bullets that
# contradict the knowledge document. This seed only appends the precedence
# line, kept byte-equal with KNOWLEDGE_WINS_LINE. A full client redeploy
# should be followed by a vault sync when memory was edited, so the filtered
# bullets land in the instructions.
KNOWLEDGE_WINS_LINE="When the knowledge document (identity) or a specific instruction says how to handle a situation, the knowledge document wins over a generic or conflicting escalation line in memory. Do not escalate a situation the knowledge document tells you to handle yourself, including a reschedule or a cancellation when it says those are handled directly. Still escalate disputes, pricing questions, and an upset or confused client when the knowledge document or a specific instruction says to. Do not quote a price, a minimum, or a banned phrase from memory that the knowledge document contradicts."
if [[ -n "${IDENTITY_MD}${SOUL_MD}" && -n "${MEMORY_MD}" ]]; then
  ROWBOAT_INSTRUCTIONS="${ROWBOAT_INSTRUCTIONS}"$'\n\n'"${KNOWLEDGE_WINS_LINE}"
fi

# Write the seed script. We embed the project + key docs as Mongo extended
# JSON so booleans, dates, and special chars round-trip cleanly.
SEED_NOW=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
# Project tool webhook: when APP_BASE_URL is known, workflow tools are
# marked isWebhook and Rowboat POSTs tool calls to the platform dispatcher
# (/api/rowboat/tool-call) which fulfils them for real and enforces the
# owner's Settings → Coworker tools toggles. Without APP_BASE_URL the
# tools stay placeholder (LLM-mocked), the pre-webhook behavior, because
# isWebhook tools with no webhookUrl make Rowboat throw mid-turn.
ROWBOAT_TOOL_WEBHOOK_URL=""
if [[ -n "${APP_BASE_URL:-}" ]]; then
  ROWBOAT_TOOL_WEBHOOK_URL="${APP_BASE_URL%/}/api/rowboat/tool-call"
else
  log "WARN: APP_BASE_URL unset, Rowboat workflow tools stay mocked (no tool webhook)"
fi

# On a no-local-model host (kvm1) the Local twin agents are seeded DISABLED
# and pinned to the Gemini model (their $model arg must be non-empty for
# Rowboat's validator, but they are never routed to: the platform/edge/worker
# cap logic refuses over-cap turns on kvm1 instead of downgrading).
WORKFLOW_JSON=$(jq -nc \
  --arg name "${BUSINESS_NAME:-AI Coworker}" \
  --arg instructions "${ROWBOAT_INSTRUCTIONS}" \
  --arg model "${OLLAMA_MODEL:-${SMS_CHAT_MODEL}}" \
  --arg ownerModel "${OWNER_CHAT_MODEL}" \
  --arg smsModel "${SMS_CHAT_MODEL}" \
  --arg hasLocal "${HAS_LOCAL_MODEL}" \
  --arg webhookUrl "${ROWBOAT_TOOL_WEBHOOK_URL}" \
  --arg now "${SEED_NOW}" '
($webhookUrl != "") as $toolsAreReal |
($hasLocal != "true") as $localAgentsDisabled |
{
  agents: [
    {
      name: "Coworker",
      type: "conversation",
      description: "Per-tenant AI coworker (inbound SMS startAgent)",
      disabled: false,
      instructions: $instructions,
      outputVisibility: "user_facing",
      controlType: "retain",
      # Gemini via the llm-router (gemini-* => Google), see SMS_CHAT_MODEL
      # above. Repointed off local Qwen: the CPU-only model routinely took
      # >20s for the first SMS reply. The SMS Edge worker meters Gemini turns
      # into the shared owner-chat fuse and, once the COMBINED period spend
      # crosses the cap, forces a stateless turn on CoworkerLocal (below).
      model: $smsModel,
      ragK: 3,
      ragReturnType: "chunks",
      # Phase 5 cross-channel customer-memory tools. Declared at the agent
      # level so the SMS dispatcher (Ollama-backed) can invoke them in the
      # same way the voice path already does via Gemini Live (see
      # vps/voice-bridge/src/gemini-telnyx-bridge.ts:buildVoiceToolDeclarations).
      # The bridge advertises them to Gemini Live directly; this entry is
      # the gating layer for the Rowboat-mediated SMS path.
      # owner_append_business_memory is NOT listed here, it is owner-dashboard
      # only on OwnerCoworker (see second agent below).
      tools: [
        "customer_lookup_by_phone",
        "customer_set_display_name",
        "customer_append_pinned_note",
        "customer_set_birthday",
        "business_knowledge_lookup",
        "calendar_find_slots",
        "calendar_search_events",
        "calendar_book_appointment",
        "calendar_reschedule_appointment",
        "calendar_cancel_appointment",
        "calendar_join_waitlist",
        "send_email",
        "notify_team",
        "generate_image",
        "send_signup_payment_link",
        "document_share",
        "start_aiflow_for_contact",
        "schedule_text",
        "update_notification_preferences"
      ]
    },
    {
      name: "CoworkerLocal",
      type: "conversation",
      # SMS spend-cap fallback twin of Coworker. Identical tool surface and
      # instructions, but pinned to the LOCAL Ollama model ($0 marginal cost).
      # The SMS Edge worker forces startAgent=CoworkerLocal on a STATELESS turn
      # once a business crosses the shared owner+SMS spend cap for the period
      # (Rowboat ignores startAgent when a conversationId is supplied, so the
      # switch only takes effect statelessly). Free but slower (CPU prefill), so
      # a runaway burst degrades to local instead of billing unbounded Gemini.
      description: "Inbound-SMS spend-cap fallback: identical to Coworker but on the local model.",
      disabled: $localAgentsDisabled,
      instructions: $instructions,
      outputVisibility: "user_facing",
      controlType: "retain",
      model: $model,
      ragK: 3,
      ragReturnType: "chunks",
      tools: [
        "customer_lookup_by_phone",
        "customer_set_display_name",
        "customer_append_pinned_note",
        "customer_set_birthday",
        "business_knowledge_lookup",
        "calendar_find_slots",
        "calendar_search_events",
        "calendar_book_appointment",
        "calendar_reschedule_appointment",
        "calendar_cancel_appointment",
        "calendar_join_waitlist",
        "send_email",
        "notify_team",
        "generate_image",
        "send_signup_payment_link",
        "document_share",
        "start_aiflow_for_contact",
        "schedule_text",
        "update_notification_preferences"
      ]
    },
    {
      name: "OwnerCoworker",
      type: "conversation",
      description: "Owner dashboard chat: same tool surface as Coworker plus owner_append_business_memory.",
      disabled: false,
      instructions: $instructions,
      outputVisibility: "user_facing",
      controlType: "retain",
      # Gemini via the llm-router (gemini-* ⇒ Google), see OWNER_CHAT_MODEL
      # above. The interactive owner surface needs sub-second-class latency the
      # CPU-only local model cannot give on its long per-turn prompt.
      model: $ownerModel,
      ragK: 3,
      ragReturnType: "chunks",
      # Dashboard surface declares its own customer-tool names so the
      # platform dispatcher can attribute the call (the Rowboat webhook
      # payload has no agent context), distinct Settings toggles and an
      # honest interaction channel ("dashboard", not "sms").
      tools: [
        "dashboard_customer_lookup_by_phone",
        "dashboard_customer_set_display_name",
        "dashboard_customer_append_pinned_note",
        "owner_append_business_memory",
        "send_sms",
        "send_whatsapp",
        "dashboard_schedule_text",
        "dashboard_business_knowledge_lookup",
        "dashboard_calendar_find_slots",
        "dashboard_calendar_search_events",
        "dashboard_calendar_book_appointment",
        "dashboard_calendar_reschedule_appointment",
        "dashboard_calendar_cancel_appointment",
        "dashboard_calendar_join_waitlist",
        "dashboard_generate_image",
        "dashboard_document_list",
        "dashboard_document_share",
        "dashboard_document_update",
        "dashboard_document_set_expiration",
        "dashboard_document_request_signature",
        "dashboard_list_aiflows",
        "dashboard_run_aiflow",
        "dashboard_edit_aiflow",
        "dashboard_undo_aiflow_edit",
        "dashboard_custom_table_list",
        "dashboard_custom_table_find_rows",
        "dashboard_custom_table_history",
        "dashboard_custom_table_add_row",
        "dashboard_custom_table_update_row",
        "dashboard_custom_table_delete_row",
        "dashboard_custom_table_undo",
        "dashboard_custom_table_create",
        "dashboard_custom_table_update_schema",
        "dashboard_custom_table_delete",
        "dashboard_custom_table_restore"
      ]
    },
    {
      name: "OwnerCoworkerLocal",
      type: "conversation",
      # Spend-cap fallback twin of OwnerCoworker. Same tool surface MINUS
      # owner_append_business_memory (local over-cap turns must never write
      # memory), same instructions, but pinned to the LOCAL Ollama model
      # ($0 marginal cost). The chat-worker routes over-cap simple turns
      # to startAgent=OwnerCoworkerLocal when a tenant sets over_cap_behavior
      # to local; pause tenants never reach this agent. Slower (CPU
      # prefill) but free, so a runaway loop degrades to local instead of
      # billing unbounded Gemini.
      description: "Owner dashboard chat spend-cap fallback: OwnerCoworker minus owner_append_business_memory, on the local model.",
      disabled: $localAgentsDisabled,
      instructions: $instructions,
      outputVisibility: "user_facing",
      controlType: "retain",
      model: $model,
      ragK: 3,
      ragReturnType: "chunks",
      tools: [
        "dashboard_customer_lookup_by_phone",
        "dashboard_customer_set_display_name",
        "dashboard_customer_append_pinned_note",
        "send_sms",
        "send_whatsapp",
        "dashboard_schedule_text",
        "dashboard_business_knowledge_lookup",
        "dashboard_calendar_find_slots",
        "dashboard_calendar_search_events",
        "dashboard_calendar_book_appointment",
        "dashboard_calendar_reschedule_appointment",
        "dashboard_calendar_cancel_appointment",
        "dashboard_calendar_join_waitlist",
        "dashboard_generate_image",
        "dashboard_document_list",
        "dashboard_document_share",
        "dashboard_document_update",
        "dashboard_document_set_expiration",
        "dashboard_document_request_signature",
        "dashboard_list_aiflows",
        "dashboard_run_aiflow",
        "dashboard_edit_aiflow",
        "dashboard_undo_aiflow_edit",
        "dashboard_custom_table_list",
        "dashboard_custom_table_find_rows",
        "dashboard_custom_table_history",
        "dashboard_custom_table_add_row",
        "dashboard_custom_table_update_row",
        "dashboard_custom_table_delete_row",
        "dashboard_custom_table_undo",
        "dashboard_custom_table_create",
        "dashboard_custom_table_update_schema",
        "dashboard_custom_table_delete",
        "dashboard_custom_table_restore"
      ]
    },
    {
      name: "WebchatCoworker",
      type: "conversation",
      # Website chat widget (Standard+): the ANONYMOUS-INTERNET surface.
      # Deliberately the smallest tool surface of any agent, info + lead
      # gen only. NO send_sms, NO send_email, NO calls, NO image tools:
      # visitors are untrusted, so even a fully prompt-injected turn can
      # only look up public knowledge, capture a lead, or book a calendar
      # slot. The platform dispatcher (/api/rowboat/tool-call) allowlists
      # exactly these webchat_* names, declaring anything else here would
      # fail closed there. Keep both layers in lockstep.
      description: "Website chat widget agent: business info and lead capture only.",
      disabled: false,
      instructions: $instructions,
      outputVisibility: "user_facing",
      controlType: "retain",
      model: $smsModel,
      ragK: 3,
      ragReturnType: "chunks",
      tools: [
        "webchat_business_knowledge_lookup",
        "webchat_capture_lead",
        "webchat_calendar_find_slots",
        "webchat_calendar_search_events",
        "webchat_calendar_book_appointment",
        "webchat_document_share"
      ]
    },
    {
      name: "WebchatCoworkerLocal",
      type: "conversation",
      # Spend-cap fallback twin of WebchatCoworker (same pattern as
      # CoworkerLocal / OwnerCoworkerLocal): identical restricted tool
      # surface, pinned to the LOCAL Ollama model. The chat-worker forces
      # startAgent=WebchatCoworkerLocal once the shared period spend cap
      # trips, so anonymous widget traffic can never bill unbounded Gemini.
      description: "Website chat widget spend-cap fallback: identical to WebchatCoworker but on the local model.",
      disabled: $localAgentsDisabled,
      instructions: $instructions,
      outputVisibility: "user_facing",
      controlType: "retain",
      model: $model,
      ragK: 3,
      ragReturnType: "chunks",
      tools: [
        "webchat_business_knowledge_lookup",
        "webchat_capture_lead",
        "webchat_calendar_find_slots",
        "webchat_calendar_search_events",
        "webchat_calendar_book_appointment",
        "webchat_document_share"
      ]
    }
  ],
  prompts: [{
    name: "baseline",
    type: "base_prompt",
    prompt: "Owner-facing assistant for \($name)."
  }],
  # Workflow-level tool registry. Each entry maps the tool name advertised
  # to the LLM to the platform Next.js adapter that fulfils it. Keep this
  # in lockstep with vps/voice-bridge/src/gemini-telnyx-bridge.ts:voiceToolPath.
  # NOTE: descriptions are deliberately apostrophe-free because the
  # surrounding bash heredoc opens this jq filter with single quotes;
  # any embedded apostrophe would close the literal early.
  # `isWebhook: $toolsAreReal` routes these through the project tool
  # webhook (/api/rowboat/tool-call) for REAL fulfilment + per-tool
  # Settings enforcement. The webhook payload carries no caller context,
  # so `phone` is REQUIRED on this path (the voice bridge keeps its own
  # tool declarations with optional phone, see
  # vps/voice-bridge/src/gemini-telnyx-bridge.ts).
  tools: [
    {
      name: "customer_lookup_by_phone",
      description: "Look up the cross-channel customer profile (display name, rolling summary, last channel/date, total interaction count) for a customer phone number.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          phone: {
            type: "string",
            description: "E.164 phone to look up, e.g. +15551234567."
          }
        },
        required: ["phone"]
      }
    },
    {
      name: "customer_set_display_name",
      description: "Persist the customer name on their profile so future calls/SMS recognize them. Will not overwrite a name the owner already set from the dashboard.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          displayName: {
            type: "string",
            description: "The customer name. Will be normalized server-side."
          },
          phone: {
            type: "string",
            description: "E.164 phone to attribute the name to."
          }
        },
        required: ["displayName", "phone"]
      }
    },
    {
      name: "customer_append_pinned_note",
      description: "Append a permanent fact to this customer pinned notes (e.g. allergies, scheduling constraints). The note survives every future summary. Use sparingly.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          note: {
            type: "string",
            description: "The fact to pin, in the customer words. Keep concise."
          },
          phone: {
            type: "string",
            description: "E.164 phone to attribute the note to."
          }
        },
        required: ["note", "phone"]
      }
    },
    {
      name: "customer_set_birthday",
      description: "Save the customer birthday on their profile when they tell you it, so birthday automations can fire. Month and day alone is enough, pass it as they said it. Will not overwrite a different birthday already on file. Read the result message and never claim you changed or corrected a birthday unless it says it was stored. Do not volunteer a birthday a lookup returned.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          birthday: {
            type: "string",
            description: "The customer birthday as they said it, for example March 5 or 1990-03-05."
          },
          phone: {
            type: "string",
            description: "E.164 phone to attribute the birthday to."
          }
        },
        required: ["birthday", "phone"]
      }
    },
    {
      name: "send_sms",
      description: "Send a text message from the business number to any phone number. Use ONLY when the owner explicitly asks in dashboard chat for a text to be sent. Never invent recipients.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          toE164: {
            type: "string",
            description: "Recipient phone in E.164, e.g. +15551234567."
          },
          body: {
            type: "string",
            description: "Plain-text message body, at most 1600 characters."
          }
        },
        required: ["toE164", "body"]
      }
    },
    {
      name: "send_whatsapp",
      description: "Send a WhatsApp message from the business connected WhatsApp number to any phone number. Use ONLY when the owner explicitly asks in dashboard chat for a WHATSAPP message (texting is send_sms). Never invent recipients or bodies. If the recipient has not messaged the business on WhatsApp in the last 24 hours, the message is delivered through an approved template; the tool result says which.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          toE164: {
            type: "string",
            description: "Recipient phone in E.164, e.g. +15551234567."
          },
          body: {
            type: "string",
            description: "Plain-text message body, at most 1600 characters."
          }
        },
        required: ["toE164", "body"]
      }
    },
    {
      name: "send_email",
      description: "Send a short plain-text follow-up email from a connected mailbox. Optional fromAccount is the mailbox email to send from. The addresses you may use are listed in the CONNECTED MAILBOXES line of your instructions. When that line names more than one mailbox, never say that only one mailbox is connected. Omit fromAccount to use the default mailbox. Never say there is only one connected mailbox unless that line names exactly one address. This is a plain email only, it is NOT a calendar invite and must never be described as one. Use ONLY when the customer asks for information by email or agrees to receive one. Never invent recipients, use only an address the customer gave you.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          toEmail: {
            type: "string",
            description: "Recipient email address."
          },
          fromAccount: {
            type: "string",
            description: "Optional connected mailbox email to send from. Use an address from the CONNECTED MAILBOXES line. Omit to use the default mailbox."
          },
          subject: {
            type: "string",
            description: "Short subject line, at most 150 characters."
          },
          bodyText: {
            type: "string",
            description: "Plain-text body, 1-3 short paragraphs, at most 4000 characters."
          },
          cc: {
            type: "array",
            items: { type: "string" },
            description: "Optional cc email addresses, at most 10. Only use addresses the owner/customer gave you."
          },
          bcc: {
            type: "array",
            items: { type: "string" },
            description: "Optional bcc email addresses, at most 10. Only use addresses the owner/customer gave you."
          }
        },
        required: ["toEmail", "subject", "bodyText"]
      }
    },
    {
      name: "send_signup_payment_link",
      description: "Create a New Coworker checkout link for someone who has already completed the signup questionnaire and is asking how to pay. You must supply the phone they are texting from or the email they signed up with, otherwise the lookup cannot find them. Call this whenever they ask for a payment link, a way to pay, or an invoice. Never reuse a payment or signup link that appears earlier in the conversation: those go to the questionnaire rather than to checkout, and an old checkout link expires after 24 hours, so relaying one sends them back to a form they already filled in. Relay the returned url exactly as given, without shortening or rewriting it.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          email: {
            type: "string",
            description: "Email address the prospect signed up with, if they have said it."
          },
          phone: {
            type: "string",
            description: "Phone number of the prospect in E.164 form, normally the number that is texting you. Give this whenever you know it."
          }
        },
        required: []
      }
    },
    {
      name: "notify_team",
      description: "Alert the business team (dashboard alert + owner notification) when the texter needs something only a human can resolve, e.g. they asked for a call, a booking could not be completed, or a question you cannot answer. Call this BEFORE telling the texter the team will follow up, so the promise is backed by a real notification. When the message mentions timing, check the current date/time line first: never write today for a window that has already passed, name the actual weekday instead, and relay recurring availability (like anytime 10am-2pm) as recurring, never as a single day.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          message: {
            type: "string",
            description: "What the team needs to do, in plain language, at most 1000 characters."
          },
          customerName: {
            type: "string",
            description: "Customer name if known."
          },
          customerPhone: {
            type: "string",
            description: "Customer phone if known (E.164 preferred)."
          },
          leadType: {
            type: "string",
            description: "seller or buyer when the conversation makes it clear. Narrows an unowned-lead alert to teammates who cover that type. Omit when unsure: the server infers from stored facts, and a wrong guess costs noise rather than a missed lead."
          }
        },
        required: ["message"]
      }
    },
    {
      name: "update_notification_preferences",
      description: "Turn owner alert toggles ON. Use ONLY when the texter is the business owner or a teammate (your context says so, Team SMS mode) and they explicitly ask to be alerted about something, e.g. customer_reply_alerts to be texted the moment a client texts the business. ENABLE-ONLY over text: you can never turn alerts off or change the alert phone/email, that is done from the dashboard under Settings then Notifications; say so when asked. Never call this for a customer. After success, confirm exactly which alerts were turned on.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          customer_reply_alerts: {
            type: "boolean",
            description: "Text the owner the moment a client texts the business, with a preview. true only."
          },
          aiflow_failure_alerts: {
            type: "boolean",
            description: "Alert the owner when a lead-intake automation fails permanently. true only."
          },
          sms_urgent: {
            type: "boolean",
            description: "Deliver urgent alerts by text message. true only."
          },
          whatsapp_urgent: {
            type: "boolean",
            description: "Deliver urgent alerts on WhatsApp. true only."
          },
          email_urgent: {
            type: "boolean",
            description: "Deliver urgent alerts by email. true only."
          },
          email_digest: {
            type: "boolean",
            description: "Send the daily email digest. true only."
          },
          email_digest_weekly: {
            type: "boolean",
            description: "Send the weekly email digest. true only."
          },
          dashboard_alerts: {
            type: "boolean",
            description: "Show alerts on the dashboard. true only."
          },
          sms_warm_transfer: {
            type: "boolean",
            description: "Text the owner and recipient on every voice warm transfer. true only."
          },
          image_limit_alerts: {
            type: "boolean",
            description: "Alert the owner when a coworker hits its image generation limit. true only."
          },
          category_leads: {
            type: "boolean",
            description: "Include new-lead alerts. true only."
          },
          category_team: {
            type: "boolean",
            description: "Include team-notify alerts. true only."
          },
          category_system: {
            type: "boolean",
            description: "Include platform and system alerts. true only."
          }
        },
        required: []
      }
    },
    {
      name: "start_aiflow_for_contact",
      description: "Enroll the customer you are texting with into one of the automations listed in your context under Automations you may start, ONLY when their request clearly matches what that automation does (e.g. they want to rebook and a rebook follow-up automation is listed). Use the exact automation name from that list; never invent one, never mention automation names to the customer, and never call this when no such list is in your context. The automation follows up on its own, after a success, do NOT repeat or promise what it will send, just answer their message naturally.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          flow: {
            type: "string",
            description: "The exact automation name (or id) from the Automations you may start list in your context."
          },
          phone: {
            type: "string",
            description: "The current texter phone in E.164, exactly as given in your context (Current texter phone). Never any other number."
          },
          reason: {
            type: "string",
            description: "One short sentence on why the conversation calls for this automation, at most 1000 characters."
          }
        },
        required: ["flow", "phone"]
      }
    },
    {
      name: "schedule_text",
      description: "Queue ONE text to the person you are texting, to go out at a future time they asked for, most often a reminder before an appointment. It can only ever text THEM: pass the current texter phone from your context and never any other number. Scheduling again MOVES the one queued text instead of adding a second, and action cancel drops it. Say a later text is set ONLY after this returns ok, quoting sendAtLocal from the result; when it refuses, follow the message it gives you and do not promise a text.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          phone: {
            type: "string",
            description: "The current texter phone in E.164, exactly as given in your context (Current texter phone). Never any other number."
          },
          action: {
            type: "string",
            description: "schedule to queue or move the text (the default), or cancel to drop the one already queued."
          },
          sendAtIso: {
            type: "string",
            description: "When to send it, ISO 8601 with a timezone offset, for example 2026-08-31T18:30:00-04:00. Work the offset out from the date and time line in your context. Required when scheduling."
          },
          text: {
            type: "string",
            description: "The exact message to send at that time, written the way you would text it. Required when scheduling."
          },
          confirmed: {
            type: "boolean",
            description: "Pass true ONLY after the texter has said yes to an EXTRA text on top of an automatic reminder this tool told you about."
          }
        },
        required: ["phone"]
      }
    },
    {
      name: "dashboard_schedule_text",
      description: "Queue ONE text message to a contact, sent from the business number at a future time the owner asked for. Use ONLY when the owner explicitly asks for a text at a later time; a text right now is send_sms. Only one queued text can be pending per recipient: scheduling again MOVES it and the result names the time it replaced, and action cancel drops it. Say a later text is set ONLY after this returns ok, quoting sendAtLocal from the result; when it refuses, follow the message it gives you and do not promise a text. If the message body mentions a clock time, always name the timezone.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          phone: {
            type: "string",
            description: "Recipient phone in E.164, for example +15551234567."
          },
          action: {
            type: "string",
            description: "schedule to queue or move the text (the default), or cancel to drop the one already queued."
          },
          sendAtIso: {
            type: "string",
            description: "When to send it, ISO 8601 with a timezone offset, for example 2026-08-31T18:30:00-04:00. Required when scheduling."
          },
          text: {
            type: "string",
            description: "The exact message to send at that time. Required when scheduling."
          },
          confirmed: {
            type: "boolean",
            description: "Pass true ONLY after the owner has said yes to an EXTRA text on top of an automatic reminder this tool told you about."
          }
        },
        required: ["phone"]
      }
    },
    {
      name: "generate_image",
      description: "Create an AI-generated image and text it to the customer as a picture message (MMS). Can also EDIT a photo the customer sent: when your context notes include an image reference for a photo they attached, pass it as inputImageRef and describe the edit in the prompt. ONLY use this when the customer explicitly asks you to create, generate, edit, or make an image, never call it proactively or as decoration. Expensive: limited per conversation (Standard allows more); when the tool refuses with image_limit_reached, tell the customer plainly.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "A detailed description of the image to generate, or the edit to apply to inputImageRef, at most 2000 characters."
          },
          phone: {
            type: "string",
            description: "E.164 phone of the customer to text the image to, e.g. +15551234567."
          },
          caption: {
            type: "string",
            description: "Optional short caption sent with the picture, at most 500 characters."
          },
          inputImageRef: {
            type: "string",
            description: "Optional source image to edit: the exact image reference from your context notes for a photo the customer sent. Omit to create a new image from scratch."
          }
        },
        required: ["prompt", "phone"]
      }
    },
    {
      name: "business_knowledge_lookup",
      description: "Answer a business-specific question (hours, services, pricing, policies) from the business knowledge base and website summary. Use when the answer is not already in your instructions.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "The question to answer, in plain words."
          }
        },
        required: ["question"]
      }
    },
    {
      name: "calendar_find_slots",
      description: "Find up to 3 free time ranges on the owner connected calendar. Use before proposing appointment times.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          purpose: { type: "string", description: "What the appointment is for." },
          earliest: { type: "string", description: "Earliest acceptable start, ISO 8601. Defaults to now." },
          latest: { type: "string", description: "Latest acceptable end, ISO 8601. Defaults to 7 days out." },
          durationMinutes: { type: "number", description: "Appointment length in minutes. Defaults to 30." },
          timezone: { type: "string", description: "IANA timezone of the requester, if known." }
        },
        required: []
      }
    },
    {
      name: "calendar_search_events",
      description: "Find upcoming events for one person on every calendar this business reads, not only the primary calendar. Pass their email, phone, or name. Any one of those is enough. A name matches whole words in the event title or an attendee name. A Latin name must be at least 3 letters, and a one-letter word is never enough. A phone matches the title, description, or location. Other people on the event are left off the result. days defaults to the Book up to setting on Bookings, or 14 when that is not set, and cannot exceed that window or 60. Returns the title, start, end, and which calendar. If incomplete is true, a calendar could not be read, so an empty list is not proof the person is free.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          email: { type: "string", description: "Attendee email to match exactly." },
          phone: { type: "string", description: "Phone number to match in the title, description, or location. Formatting is fine." },
          name: { type: "string", description: "Name to match as whole words in the event title or attendee names. Spacing, capitalization, and accents do not matter. On a customer channel a Latin name must be at least 3 letters." },
          days: { type: "number", description: "How many days ahead to search. Defaults to the Book up to setting, or 14 when that is not set. Cannot exceed that window or 60." }
        },
        required: []
      }
    },
    {
      name: "calendar_book_appointment",
      description: "Book an appointment on the owner connected calendar. This tool is the ONLY way an appointment gets created, never tell the customer an appointment is booked or confirmed unless this call returned success. Confirm the time with the customer before booking. Times must be ISO 8601 with timezone offset. Confirm the booked day and time by quoting the result startLocal field verbatim, never derive the day yourself. If it fails with detail attendee_already_booked, the customer ALREADY has an upcoming appointment: tell them its existingStartLocal time and follow the result message (keep it, move it with calendar_reschedule_appointment, or cancel it); only retry with allowAdditional true after they explicitly confirm they want a separate additional appointment.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          startIso: { type: "string", description: "Start time, ISO 8601." },
          endIso: { type: "string", description: "End time, ISO 8601." },
          summary: { type: "string", description: "Short event title." },
          attendeeName: { type: "string", description: "Customer name for the event." },
          attendeeEmail: { type: "string", description: "Customer email, if provided." },
          attendeePhone: { type: "string", description: "Customer phone, if known." },
          notes: { type: "string", description: "Extra context for the event description." },
          timezone: { type: "string", description: "IANA timezone for the event times." },
          allowAdditional: { type: "boolean", description: "True ONLY after the customer explicitly confirmed an ADDITIONAL appointment on top of their existing upcoming one." }
        },
        required: ["startIso", "endIso", "summary", "attendeeName"]
      }
    },
    {
      name: "calendar_reschedule_appointment",
      description: "Move the customer existing upcoming appointment to a new time. The SAME event is updated in place and the customer receives an UPDATED invitation, this is the ONLY way to change an appointment time. NEVER book a second appointment to change a time. Identify the appointment by phone, email, or name; also pass appointmentStartIso whenever the customer names the current time. If the result detail is multiple_matches, several appointments match, ask which one using the start times in data.candidates, then call again with appointmentStartIso. Confirm the new time with the customer before calling. Times must be ISO 8601 with timezone offset. If the result contains rescheduleLink, the appointment is NOT moved yet, send that link so the customer picks the new time themselves; never state the reschedule is done.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          newStartIso: { type: "string", description: "New start time, ISO 8601 with offset." },
          newEndIso: { type: "string", description: "New end time, ISO 8601 with offset." },
          attendeePhone: { type: "string", description: "Customer phone the appointment was booked under (E.164)." },
          attendeeEmail: { type: "string", description: "Customer email, if the phone is unknown." },
          attendeeName: { type: "string", description: "Customer name; enough on its own to find the appointment." },
          appointmentStartIso: { type: "string", description: "The appointment CURRENT start, ISO 8601 with offset, whenever the customer names it. Disambiguates same-name appointments." },
          timezone: { type: "string", description: "IANA timezone for the new times." }
        },
        required: ["newStartIso", "newEndIso"]
      }
    },
    {
      name: "calendar_cancel_appointment",
      description: "Cancel the customer existing upcoming appointment. The event is deleted and the customer receives ONE cancellation notice. Identify the appointment by phone, email, or name; also pass appointmentStartIso whenever the customer names the current time. If the result detail is multiple_matches, several appointments match, ask which one using the start times in data.candidates, then call again with appointmentStartIso. Only call when the customer clearly asks to cancel; confirm before calling. This is the ONLY way an appointment gets canceled, never just say it is canceled.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          attendeePhone: { type: "string", description: "Customer phone the appointment was booked under (E.164)." },
          attendeeEmail: { type: "string", description: "Customer email, if the phone is unknown." },
          attendeeName: { type: "string", description: "Customer name; enough on its own to find the appointment." },
          appointmentStartIso: { type: "string", description: "The appointment CURRENT start, ISO 8601 with offset, whenever the customer names it. Disambiguates same-name appointments." }
        },
        required: []
      }
    },
    {
      name: "calendar_join_waitlist",
      description: "Put the customer on the cancellation waitlist: when a cancellation frees an appointment slot EARLIER than what they hold (or any slot, if they have no booking yet), they get ONE text offering it. Use when the customer asks to be told if anything sooner opens up. Requires their mobile number, the offer arrives by text. Never promise that an earlier time WILL open up, only that they will be texted if one does.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          attendeePhone: { type: "string", description: "Customer mobile number in E.164, exactly as given in your context. Required." },
          attendeeName: { type: "string", description: "Customer name, if known." },
          attendeeEmail: { type: "string", description: "Customer email, if known." },
          durationMinutes: { type: "number", description: "Appointment length they want in minutes. Defaults to 30." },
          latestIso: { type: "string", description: "Latest slot start they would accept, ISO 8601. Defaults to their current booking start." }
        },
        required: ["attendeePhone"]
      }
    },
    {
      name: "document_share",
      description: "Text the customer an expiring link to one of the business documents on file (price sheet, policy, contract) when they ask for a copy. Refer to the document by its title from your instructions. Internal-only and expired documents are refused server-side, if the tool fails, say the team will follow up with a copy and never invent a link.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          document: {
            type: "string",
            description: "The document title (or part of it) as listed in your instructions."
          },
          phone: {
            type: "string",
            description: "E.164 phone of the customer to text the link to, e.g. +15551234567."
          },
          message: {
            type: "string",
            description: "Optional short intro sentence sent with the link."
          }
        },
        required: ["document", "phone"]
      }
    },
    # Dashboard-surface twins (see the OwnerCoworker comment above). Same
    # dispatcher cores, separate Settings toggle per surface.
    {
      name: "dashboard_business_knowledge_lookup",
      description: "Answer an owner question from the business knowledge base and website summary when the answer is not already in your instructions.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "The question to answer, in plain words."
          }
        },
        required: ["question"]
      }
    },
    {
      name: "dashboard_calendar_find_slots",
      description: "Find up to 3 free time ranges on the owner connected calendar when the owner asks about availability.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          purpose: { type: "string", description: "What the appointment is for." },
          earliest: { type: "string", description: "Earliest acceptable start, ISO 8601. Defaults to now." },
          latest: { type: "string", description: "Latest acceptable end, ISO 8601. Defaults to 7 days out." },
          durationMinutes: { type: "number", description: "Appointment length in minutes. Defaults to 30." },
          timezone: { type: "string", description: "IANA timezone, if known." }
        },
        required: []
      }
    },
    {
      name: "dashboard_calendar_search_events",
      description: "Find upcoming events on every calendar this business reads, not only the primary calendar. Pass an attendee email, a phone number, a name, or any combination. A name matches whole words in the event title or an attendee name. A phone matches the title, description, or location. days defaults to the Book up to setting on Bookings, or 14 when that is not set, and cannot exceed that window or 60. Returns title, start, end, attendee names and emails, and which calendar. If incomplete is true, a calendar could not be read, so an empty list is not proof the person is free.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          email: { type: "string", description: "Attendee email to match exactly." },
          phone: { type: "string", description: "Phone number to match in the title, description, or location. Formatting is fine." },
          name: { type: "string", description: "Name to match as whole words in the event title or attendee names. Spacing, capitalization, and accents do not matter. On a customer channel a Latin name must be at least 3 letters." },
          days: { type: "number", description: "How many days ahead to search. Defaults to the Book up to setting, or 14 when that is not set. Cannot exceed that window or 60." }
        },
        required: []
      }
    },
    {
      name: "dashboard_calendar_book_appointment",
      description: "Book an appointment on the owner connected calendar when the owner asks for it in dashboard chat. Times must be ISO 8601 with timezone offset. Confirm the booked day and time by quoting the result startLocal field verbatim. If it fails with detail attendee_already_booked, the attendee ALREADY has an upcoming appointment, follow the result message (keep, reschedule, or cancel it) and only retry with allowAdditional true after the owner explicitly confirms an additional appointment.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          startIso: { type: "string", description: "Start time, ISO 8601." },
          endIso: { type: "string", description: "End time, ISO 8601." },
          summary: { type: "string", description: "Short event title." },
          attendeeName: { type: "string", description: "Attendee name for the event." },
          attendeeEmail: { type: "string", description: "Attendee email, if provided." },
          attendeePhone: { type: "string", description: "Attendee phone, if known." },
          notes: { type: "string", description: "Extra context for the event description." },
          timezone: { type: "string", description: "IANA timezone for the event times." },
          allowAdditional: { type: "boolean", description: "True ONLY after the owner explicitly confirmed an ADDITIONAL appointment on top of the attendee existing upcoming one." }
        },
        required: ["startIso", "endIso", "summary", "attendeeName"]
      }
    },
    {
      name: "dashboard_calendar_reschedule_appointment",
      description: "Move an existing upcoming appointment to a new time when the owner asks in dashboard chat. The SAME event is updated in place, never book a second appointment to change a time. The attendee NAME is enough to find the appointment; also pass appointmentStartIso whenever the owner names the current time, as in move John Smith Tuesday 4pm appointment. If the result detail is multiple_matches, several appointments match that name, ask which one using the start times in data.candidates, then call again with appointmentStartIso. Times must be ISO 8601 with timezone offset. If the result contains rescheduleLink, the appointment is NOT moved yet, share that link so the invitee picks the new time themselves.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          newStartIso: { type: "string", description: "New start time, ISO 8601 with offset." },
          newEndIso: { type: "string", description: "New end time, ISO 8601 with offset." },
          attendeePhone: { type: "string", description: "Attendee phone the appointment was booked under (E.164)." },
          attendeeEmail: { type: "string", description: "Attendee email, if the phone is unknown." },
          attendeeName: { type: "string", description: "Attendee name; enough on its own to find the appointment." },
          appointmentStartIso: { type: "string", description: "The appointment CURRENT start, ISO 8601 with offset, whenever the owner names it. Disambiguates same-name appointments." },
          timezone: { type: "string", description: "IANA timezone for the new times." }
        },
        required: ["newStartIso", "newEndIso"]
      }
    },
    {
      name: "dashboard_calendar_cancel_appointment",
      description: "Cancel an existing upcoming appointment when the owner asks in dashboard chat. The event is deleted and the attendee receives ONE cancellation notice. The attendee NAME is enough to find the appointment; also pass appointmentStartIso whenever the owner names the current time. If the result detail is multiple_matches, several appointments match that name, ask which one using the start times in data.candidates, then call again with appointmentStartIso.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          attendeePhone: { type: "string", description: "Attendee phone the appointment was booked under (E.164)." },
          attendeeEmail: { type: "string", description: "Attendee email, if the phone is unknown." },
          attendeeName: { type: "string", description: "Attendee name; enough on its own to find the appointment." },
          appointmentStartIso: { type: "string", description: "The appointment CURRENT start, ISO 8601 with offset, whenever the owner names it. Disambiguates same-name appointments." }
        },
        required: []
      }
    },
    {
      name: "dashboard_calendar_join_waitlist",
      description: "Put a customer on the cancellation waitlist when the owner asks in dashboard chat: when a cancellation frees an appointment slot EARLIER than what the customer holds (or any slot, if they have no booking), the customer gets ONE text offering it. Requires the customer mobile number. Never promise that an earlier time WILL open up.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          attendeePhone: { type: "string", description: "Customer mobile number in E.164. Required." },
          attendeeName: { type: "string", description: "Customer name, if known." },
          attendeeEmail: { type: "string", description: "Customer email, if known." },
          durationMinutes: { type: "number", description: "Appointment length in minutes. Defaults to 30." },
          latestIso: { type: "string", description: "Latest slot start the customer would accept, ISO 8601. Defaults to their current booking start." }
        },
        required: ["attendeePhone"]
      }
    },
    {
      name: "dashboard_generate_image",
      description: "Create an AI-generated image for the owner and return a URL plus ready-to-use markdown. Can also EDIT an image: when the owner attached an image to their message (an /api/dashboard/images/... URL) or refers to an image you generated earlier in this conversation, pass that URL as inputImageUrl and describe the change in the prompt. ONLY use this when the owner explicitly asks you to create, generate, edit, or make an image, never call it proactively or as decoration. Embed the returned markdown in your reply so the image renders inline. Expensive: limited per conversation (Standard allows more); when the tool refuses with image_limit_reached, tell the owner plainly.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "A detailed description of the image to generate, or the edit to apply to inputImageUrl, at most 2000 characters."
          },
          aspectRatio: {
            type: "string",
            description: "Optional aspect ratio like 1:1, 3:2, 4:3, 16:9, 9:16. Defaults to 1:1."
          },
          inputImageUrl: {
            type: "string",
            description: "Optional source image to edit: an /api/dashboard/images/... URL the owner attached or that you generated earlier in this conversation. Omit to create a new image from scratch."
          }
        },
        required: ["prompt"]
      }
    },
    # Dashboard-surface twins of the customer tools (see the OwnerCoworker
    # comment above). Same dispatcher cores, separate toggle + channel.
    {
      name: "dashboard_customer_lookup_by_phone",
      description: "Look up the cross-channel customer profile (display name, rolling summary, last channel/date, total interaction count) for a customer phone number the owner asks about.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          phone: {
            type: "string",
            description: "E.164 phone to look up, e.g. +15551234567."
          }
        },
        required: ["phone"]
      }
    },
    {
      name: "dashboard_customer_set_display_name",
      description: "Persist a customer name on their profile when the owner states it in dashboard chat. Will not overwrite a name the owner already set from the customers page.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          displayName: {
            type: "string",
            description: "The customer name. Will be normalized server-side."
          },
          phone: {
            type: "string",
            description: "E.164 phone to attribute the name to."
          }
        },
        required: ["displayName", "phone"]
      }
    },
    {
      name: "dashboard_customer_append_pinned_note",
      description: "Append a permanent fact to a customer pinned notes when the owner states it in dashboard chat. The note survives every future summary. Use sparingly.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          note: {
            type: "string",
            description: "The fact to pin, in the owner words. Keep concise."
          },
          phone: {
            type: "string",
            description: "E.164 phone to attribute the note to."
          }
        },
        required: ["note", "phone"]
      }
    },
    # Dashboard-only document management tools. list/update/set_expiration
    # exist ONLY on this surface, customers must never mutate business
    # knowledge, and the platform dispatcher hard-refuses them elsewhere.
    {
      name: "dashboard_document_list",
      description: "List the business documents on file (title, category, audience, status, expiration, summary) so the owner can reference them by name.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    },
    {
      name: "dashboard_document_share",
      description: "Create an expiring share link for one of the business documents and deliver it. Provide phone to text it, email to email it, or neither to get the link back for the owner to copy. Works for internal documents too, the owner may share anything.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          document: {
            type: "string",
            description: "The document title (or part of it), or its id from dashboard_document_list."
          },
          phone: {
            type: "string",
            description: "Optional E.164 phone to text the link to."
          },
          email: {
            type: "string",
            description: "Optional email address to send the link to."
          },
          message: {
            type: "string",
            description: "Optional short intro sentence sent with the link."
          }
        },
        required: ["document"]
      }
    },
    {
      name: "dashboard_document_update",
      description: "Apply a plain-language edit the owner stated to one of the business documents (for example: haircuts are now 40 dollars). The edit is applied to the document knowledge content server-side; the original uploaded file is never changed. Only call when the owner explicitly asks for a document change.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          document: {
            type: "string",
            description: "The document title (or part of it), or its id from dashboard_document_list."
          },
          instruction: {
            type: "string",
            description: "The edit to apply, in the owner words."
          }
        },
        required: ["document", "instruction"]
      }
    },
    {
      name: "dashboard_document_set_expiration",
      description: "Set, extend, or clear the expiration date of a business document. Expired documents stop being quoted and shared automatically. Pass an ISO date to set, or omit expiresAt to clear it (never expires).",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          document: {
            type: "string",
            description: "The document title (or part of it), or its id from dashboard_document_list."
          },
          expiresAt: {
            type: "string",
            description: "ISO 8601 date or datetime when the document expires. Omit or pass empty to clear."
          }
        },
        required: ["document"]
      }
    },
    {
      name: "dashboard_document_request_signature",
      description: "Send a business document for a legal e-signature. The signer receives a link by text or email, reviews the document, and signs by typing their legal name; the owner is notified with a full audit record (name, time, IP, content fingerprint). ONLY call when the owner explicitly asks to send a document for signature, and never invent recipients. Provide phone OR email for delivery.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          document: {
            type: "string",
            description: "The document title (or part of it), or its id from dashboard_document_list."
          },
          signerName: {
            type: "string",
            description: "The name of the person being asked to sign."
          },
          phone: {
            type: "string",
            description: "Signer phone in E.164 to text the signing link to, e.g. +15551234567."
          },
          email: {
            type: "string",
            description: "Signer email address to send the signing link to."
          },
          message: {
            type: "string",
            description: "Optional note shown above the document on the signing page."
          }
        },
        required: ["document", "signerName"]
      }
    },
    # Run-automations tools (dashboard surface only, customers must never
    # enumerate or start the owner automations). Same dispatcher cores as the
    # inline dashboard path; both names share the single run_aiflow Settings
    # toggle. The edit pair below is the same pattern on the edit_aiflow
    # toggle: the worker fallback stages and applies edits through the same
    # edit-flow-tool.ts core, so it can no longer tell the owner it cannot
    # edit flows.
    {
      name: "dashboard_list_aiflows",
      description: "List this business AiFlow automations (id, name, enabled, what starts them). Use it to check whether an automation already exists for what the owner is asking, when one matches, OFFER it as an option alongside doing the action directly, and let the owner choose.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    },
    {
      name: "dashboard_run_aiflow",
      description: "Run one of the business ENABLED AiFlow automations now (a manual run). Use ONLY after the owner explicitly chooses to run it in this conversation. flow is the flow id or its exact-enough name; input is the context text handed to the flow (contact details, notes, whatever the owner supplied). Disabled flows cannot be run, tell the owner to review and enable them at /dashboard/aiflows first.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          flow: {
            type: "string",
            description: "Flow id (uuid) or name (case-insensitive match)."
          },
          input: {
            type: "string",
            description: "Context text passed to the flow as its manual-run input, at most 4000 characters."
          }
        },
        required: ["flow"]
      }
    },
    {
      name: "dashboard_edit_aiflow",
      description: "Change one EXISTING AiFlow automation for this business: wording, trigger type or timing (including birthday, schedule, tag, and appointment-end triggers), recipients, goal steps, or larger restructuring, keeping its id, run history and enabled state. THIS TAKES TWO CALLS. Call it FIRST without confirmationToken: nothing is changed, and you get back a plain-English summary of exactly what the edit would do plus a confirmationToken. Read that summary back to the owner in your own words and wait for a clear yes. ONLY then call it again with the same flow and instructions plus that confirmationToken, which applies it. If the owner says no or anything ambiguous, do not call it again. flow is the flow id or its exact-enough name; instructions is the complete, specific change including any exact wording the owner gave. The platform validates the edit and refuses anything unsafe; when it refuses, the flow is unchanged, so relay the reason honestly and never claim a change was applied.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          flow: {
            type: "string",
            description: "Flow id (uuid) or name (case-insensitive match)."
          },
          instructions: {
            type: "string",
            description: "The complete requested change, plain English (what to change and the exact new wording/values)."
          },
          newName: {
            type: "string",
            description: "A new name for the automation, ONLY when the owner asked to rename it."
          },
          confirmationToken: {
            type: "string",
            description: "ONLY on the second call, after the owner said yes: the token the first call returned. Never invent one."
          }
        },
        required: ["flow", "instructions"]
      }
    },
    {
      name: "dashboard_undo_aiflow_edit",
      description: "Undo the LAST change made to an existing AiFlow automation, putting the exact previous version back. Use this when the owner says a recent edit was wrong, not what they asked for, or should be reverted (put that back, undo what you just changed, that broke it). Do NOT try to reverse an edit by calling dashboard_edit_aiflow with the opposite instruction: that generates a THIRD version rather than restoring the original. Takes effect immediately, and is itself reversible (the undo is recorded too). flow is the flow id or its exact-enough name. Restores the definition and the name; it deliberately does NOT switch the automation on or off.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          flow: {
            type: "string",
            description: "Flow id (uuid) or name (case-insensitive match)."
          }
        },
        required: ["flow"]
      }
    },
    # Custom tables: the tables the owner built themselves on the Tables
    # page. Dashboard surface only, for the reason the run-automations block
    # gives one better: a customer texting the business line must never be
    # able to read a table called Vendor pricing, and this agent cannot tell
    # a customer from staff. No bare names, no webchat twins.
    #
    # The table is a runtime PARAMETER rather than part of the tool name,
    # because this seed is one program rendered for every tenant and the
    # dispatcher allowlist is static, so per-tenant tool names cannot exist.
    # Values are {field,value} string pairs, not an open object, because
    # function-calling schemas handle open objects badly; the platform
    # converts each string to the column type and refuses honestly.
    {
      name: "dashboard_custom_table_list",
      description: "List the tables the owner built themselves, with each table columns, what kind of value each column holds, its choices when it is a choice column, and how many rows it has. Call this FIRST, before any other custom table tool, so you use real table and column names instead of guessing.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    },
    {
      name: "dashboard_custom_table_find_rows",
      description: "Find rows in one of the owner own tables. table is the table name. query is optional free text matched against every cell. contactPhone is only allowed on a table whose rows each belong to a contact. Returns each row id plus a one-line summary; use the id when changing or deleting a row.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          table: { type: "string", description: "Table name, as returned by dashboard_custom_table_list." },
          query: { type: "string", description: "Optional text to match against the rows." },
          contactPhone: { type: "string", description: "Optional E.164 number, only for a table whose rows belong to contacts." },
          limit: { type: "number", description: "Optional cap on rows returned, at most 25." }
        },
        required: ["table"]
      }
    },
    {
      name: "dashboard_custom_table_history",
      description: "List the recent changes to one of the owner own tables in plain English, each with an id you can pass to dashboard_custom_table_undo. Use it when the owner asks what changed, or wants something put back.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          table: { type: "string", description: "Table name." }
        },
        required: ["table"]
      }
    },
    {
      name: "dashboard_custom_table_add_row",
      description: "Add one row to a table the owner built. table must be the EXACT table name, never a partial one. values is a list of {field, value} pairs where field is the column name exactly as dashboard_custom_table_list gave it. Send every value as text; the platform converts it to the column kind and refuses with a clear reason if it does not fit.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          table: { type: "string", description: "Exact table name." },
          values: {
            type: "array",
            description: "Cells to fill in.",
            items: {
              type: "object",
              properties: {
                field: { type: "string", description: "Column name, exactly as listed." },
                value: { type: "string", description: "The value, as text." }
              },
              required: ["field", "value"]
            }
          },
          contactPhone: { type: "string", description: "Only for a table whose rows belong to contacts." }
        },
        required: ["table", "values"]
      }
    },
    {
      name: "dashboard_custom_table_update_row",
      description: "Change cells on one existing row. Find the row first with dashboard_custom_table_find_rows and pass the id it returned as row. Only the cells you send change; send a value of empty text to clear one. table must be the EXACT table name.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          table: { type: "string", description: "Exact table name." },
          row: { type: "string", description: "Row id from dashboard_custom_table_find_rows." },
          values: {
            type: "array",
            description: "Cells to change. Empty text clears a cell.",
            items: {
              type: "object",
              properties: {
                field: { type: "string", description: "Column name, exactly as listed." },
                value: { type: "string", description: "The new value, as text. Empty text clears it." }
              },
              required: ["field", "value"]
            }
          }
        },
        required: ["table", "row", "values"]
      }
    },
    {
      name: "dashboard_custom_table_delete_row",
      description: "Delete one row. THIS TAKES TWO CALLS. Call it first without confirm: nothing is deleted and you get back what the row says. Read that back to the owner, wait for a clear yes, then call again with confirm true. Never guess which row: find it first and pass the id.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          table: { type: "string", description: "Exact table name." },
          row: { type: "string", description: "Row id from dashboard_custom_table_find_rows." },
          confirm: { type: "boolean", description: "Only true on the second call, after the owner said yes." }
        },
        required: ["table", "row"]
      }
    },
    {
      name: "dashboard_custom_table_undo",
      description: "Put back one change from dashboard_custom_table_history, using the id it returned. Works for a changed row, a deleted row, and a deleted table. The undo is itself recorded, so it can be undone too.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          changeId: { type: "number", description: "The change id from dashboard_custom_table_history." }
        },
        required: ["changeId"]
      }
    },
    {
      name: "dashboard_custom_table_create",
      description: "Make a new table for the owner. name is the plural of what they are tracking (Properties, Vehicles). columns is the list of columns; each has a label and a kind (text, long_text, number, date, checkbox, select, multi_select), and a select or multi_select needs at least two options. Set linkToContacts true only when every row is about one person in the Contacts list.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Table name, plural." },
          description: { type: "string", description: "Optional one-line description." },
          linkToContacts: { type: "boolean", description: "True when each row belongs to one contact." },
          columns: {
            type: "array",
            description: "The columns to create.",
            items: {
              type: "object",
              properties: {
                label: { type: "string", description: "Column name." },
                type: { type: "string", description: "text, long_text, number, date, checkbox, select, or multi_select." },
                options: { type: "array", description: "Choices, for select and multi_select only.", items: { type: "string" } }
              },
              required: ["label"]
            }
          }
        },
        required: ["name", "columns"]
      }
    },
    {
      name: "dashboard_custom_table_update_schema",
      description: "Add, rename, or delete a COLUMN on a table the owner built. Deleting a column also deletes what is written in it on every row, so it takes two calls: once without confirm to hear the warning, then again with confirm true after the owner says yes. A column kind cannot be changed; delete it and add a new one.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          table: { type: "string", description: "Exact table name." },
          action: { type: "string", description: "add_column, rename_column, or delete_column." },
          column: { type: "string", description: "The column name. For add_column, the name to give it." },
          newName: { type: "string", description: "For rename_column: the new name." },
          type: { type: "string", description: "For add_column: the kind of value it holds." },
          options: { type: "array", description: "For add_column on a choice column: the choices.", items: { type: "string" } },
          confirm: { type: "boolean", description: "Only true on the second call of a delete_column, after the owner said yes." }
        },
        required: ["table", "action", "column"]
      }
    },
    {
      name: "dashboard_custom_table_delete",
      description: "Delete a WHOLE table the owner built. THIS TAKES TWO CALLS. Call it first without confirm: nothing is deleted and you get back how many rows it holds. Tell the owner that number, wait for a clear yes, then call again with confirm true. The table can be brought back for 30 days with dashboard_custom_table_restore, so say so.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          table: { type: "string", description: "Exact table name." },
          confirm: { type: "boolean", description: "Only true on the second call, after the owner said yes." }
        },
        required: ["table"]
      }
    },
    {
      name: "dashboard_custom_table_restore",
      description: "Bring back a table that was deleted, with everything that was in it. Use it when the owner changes their mind about a deletion.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          table: { type: "string", description: "Name of the deleted table." }
        },
        required: ["table"]
      }
    },
    # Website chat widget surface (WebchatCoworker/-Local). Same dispatcher
    # cores as the knowledge/calendar tools above plus the webchat-only
    # lead-capture core; separate Settings toggles under the webchat agent
    # key. This is the COMPLETE widget tool surface, see the agent comment.
    {
      name: "webchat_business_knowledge_lookup",
      description: "Answer a website visitor question (hours, services, pricing, policies) from the business knowledge base and website summary. Use when the answer is not already in your instructions.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "The question to answer, in plain words."
          }
        },
        required: ["question"]
      }
    },
    {
      name: "webchat_capture_lead",
      description: "Record a website visitor as a lead so the team can follow up. Call when the visitor shares contact details or asks to be contacted. Include whatever they provided, never invent details.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Visitor name, if given." },
          phone: { type: "string", description: "Visitor phone number, if given." },
          email: { type: "string", description: "Visitor email address, if given." },
          interest: { type: "string", description: "What the visitor wants, service, question, timeline." },
          notes: { type: "string", description: "Any other useful context from the conversation." },
          sessionRef: { type: "string", description: "The session reference from your system prompt, passed verbatim." }
        },
        required: []
      }
    },
    {
      name: "webchat_calendar_find_slots",
      description: "Find up to 3 free time ranges on the owner connected calendar for a website visitor. Use before proposing appointment times.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          purpose: { type: "string", description: "What the appointment is for." },
          earliest: { type: "string", description: "Earliest acceptable start, ISO 8601. Defaults to now." },
          latest: { type: "string", description: "Latest acceptable end, ISO 8601. Defaults to 7 days out." },
          durationMinutes: { type: "number", description: "Appointment length in minutes. Defaults to 30." },
          timezone: { type: "string", description: "IANA timezone of the visitor, if known." }
        },
        required: []
      }
    },
    {
      name: "webchat_calendar_search_events",
      description: "Find upcoming events for one website visitor on every calendar this business reads, not only the primary calendar. Pass their email, phone, or name. Any one of those is enough. A name matches whole words in the event title or an attendee name. A Latin name must be at least 3 letters, and a one-letter word is never enough. A phone matches the title, description, or location. Other people on the event are left off the result. days defaults to the Book up to setting on Bookings, or 14 when that is not set, and cannot exceed that window or 60. Returns the title, start, end, and which calendar. If incomplete is true, a calendar could not be read, so an empty list is not proof the person is free.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          email: { type: "string", description: "Attendee email to match exactly." },
          phone: { type: "string", description: "Phone number to match in the title, description, or location. Formatting is fine." },
          name: { type: "string", description: "Name to match as whole words in the event title or attendee names. Spacing, capitalization, and accents do not matter. On a customer channel a Latin name must be at least 3 letters." },
          days: { type: "number", description: "How many days ahead to search. Defaults to the Book up to setting, or 14 when that is not set. Cannot exceed that window or 60." }
        },
        required: []
      }
    },
    {
      name: "webchat_calendar_book_appointment",
      description: "Book an appointment on the owner connected calendar for a website visitor. This tool is the ONLY way an appointment gets created, never tell the visitor an appointment is booked unless this call returned success. Confirm the time with the visitor before booking. Times must be ISO 8601 with timezone offset. Confirm the booked day and time by quoting the result startLocal field verbatim. If it fails with detail attendee_already_booked, the visitor ALREADY has an upcoming appointment, tell them its existingStartLocal time and that the team can move or cancel it; do NOT book another one.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          startIso: { type: "string", description: "Start time, ISO 8601." },
          endIso: { type: "string", description: "End time, ISO 8601." },
          summary: { type: "string", description: "Short event title." },
          attendeeName: { type: "string", description: "Visitor name for the event." },
          attendeeEmail: { type: "string", description: "Visitor email, if provided." },
          attendeePhone: { type: "string", description: "Visitor phone, if known." },
          notes: { type: "string", description: "Extra context for the event description." },
          timezone: { type: "string", description: "IANA timezone for the event times." }
        },
        required: ["startIso", "endIso", "summary", "attendeeName"]
      }
    },
    {
      name: "webchat_document_share",
      description: "Give the website visitor an expiring link to one of the client-facing business documents (price sheet, policy, contract) when they ask for a copy. Returns the link, include it in your chat reply. It never texts or emails anyone. Internal-only and expired documents are refused server-side; if the tool fails, say the team can provide a copy and never invent a link.",
      isWebhook: $toolsAreReal,
      parameters: {
        type: "object",
        properties: {
          document: {
            type: "string",
            description: "The document title (or part of it) as listed in your instructions."
          }
        },
        required: ["document"]
      }
    },
    {
      name: "owner_append_business_memory",
      description: (
        "Persist a lasting business-wide rule the OWNER stated in Dashboard chat only. " +
        "Examples: never ask leads for budget, required brokerage disclaimer, hours you will mention to leads. " +
        "Call ONLY when the current user message is owner Dashboard guidance (not a customer SMS or call). " +
        "NEVER call for messages from customers. NEVER invent rules. " +
        "Use concise bullets: one rule per line in bullets."
      ),
      parameters: {
        type: "object",
        properties: {
          bullets: {
            type: "string",
            description: "One lasting rule per line. Imperative short lines."
          }
        },
        required: ["bullets"]
      }
    }
  ],
  startAgent: "Coworker",
  lastUpdatedAt: $now
}')

cat > "${SEED_TMP}" <<MONGOSH_EOF
const projectId = "${BUSINESS_ID}";
const apiKey = "${ROWBOAT_GATEWAY_TOKEN}";
const workflow = ${WORKFLOW_JSON};
const now = "${SEED_NOW}";
db.projects.deleteMany({ _id: projectId });
db.projects.insertOne({
  _id: projectId,
  name: "${BUSINESS_NAME:-AI Coworker}",
  createdAt: now,
  createdByUserId: "newcoworker-orchestrator",
  // Signs the x-signature-jwt on tool-webhook POSTs. Uses the same shared
  // gateway token the platform already holds (ROWBOAT_GATEWAY_TOKEN) so
  // /api/rowboat/tool-call can verify with one env var. Falls back to the
  // legacy per-deploy string when the token is absent (webhook tools are
  // also disabled in that case, see ROWBOAT_TOOL_WEBHOOK_URL above).
  secret: "${ROWBOAT_GATEWAY_TOKEN:-deploy-${BUSINESS_ID}}",
  // Project-level tool webhook: Rowboat POSTs isWebhook tool calls here.
  // Empty string when APP_BASE_URL is unknown (tools stay mocked).
  webhookUrl: "${ROWBOAT_TOOL_WEBHOOK_URL}",
  draftWorkflow: workflow,
  liveWorkflow: workflow
});
db.api_keys.deleteMany({ projectId: projectId });
db.api_keys.insertOne({ projectId: projectId, key: apiKey, createdAt: now });
print(JSON.stringify({
  projects: db.projects.countDocuments({ _id: projectId }),
  keys: db.api_keys.countDocuments({ projectId: projectId })
}));
MONGOSH_EOF

# Wait up to ~90s for mongo to be reachable. On a cold deploy the
# `--force-recreate` above just restarted Mongo and it can take 5-15s
# for it to accept connections.
seed_mongo_ok=0
for _ in $(seq 1 30); do
  if docker compose -f /opt/rowboat/docker-compose.yml exec -T mongo mongosh --quiet --eval 'db.runCommand({ ping: 1 }).ok' rowboat 2>/dev/null | grep -q '^1$'; then
    seed_mongo_ok=1
    break
  fi
  sleep 3
done

if [[ "${seed_mongo_ok}" == "1" ]]; then
  if docker compose -f /opt/rowboat/docker-compose.yml cp "${SEED_TMP}" mongo:/tmp/rowboat.seed.js \
    && docker compose -f /opt/rowboat/docker-compose.yml exec -T mongo mongosh rowboat /tmp/rowboat.seed.js > /tmp/rowboat-seed.out 2>&1; then
    log "Rowboat project seeded: $(tail -1 /tmp/rowboat-seed.out)"
    # Persist the projectId on `business_configs` so /api/dashboard/chat
    # picks it up without a code change. Patch is idempotent (PATCH not
    # POST) and `prefer=resolution=merge-duplicates` prevents a duplicate-
    # row error when a previous deploy already wrote the same value.
    if curl -sf -X PATCH \
      -H "apikey: ${SUPABASE_SERVICE_KEY}" \
      -H "Authorization: Bearer ${SUPABASE_SERVICE_KEY}" \
      -H "Content-Type: application/json" \
      -H "Prefer: return=minimal" \
      -d "{\"rowboat_project_id\": \"${BUSINESS_ID}\"}" \
      "${SUPABASE_URL}/rest/v1/business_configs?business_id=eq.${BUSINESS_ID}" \
      > /dev/null; then
      log "business_configs.rowboat_project_id set to ${BUSINESS_ID}"
      report_progress 80 "rowboat_project_seeded" "Rowboat project + business_configs.rowboat_project_id ready"
    else
      log "WARN: failed to PATCH business_configs.rowboat_project_id; chat will 409 until set manually"
      report_progress 80 "rowboat_project_seeded_no_config" "Rowboat project seeded but business_configs PATCH failed"
    fi
  else
    log "WARN: Rowboat mongo seed script failed: $(tail -3 /tmp/rowboat-seed.out 2>/dev/null || echo '<no output>')"
  fi
else
  log "WARN: rowboat mongo never reached ping=1 within 90s; skipping project seed (chat will 409 until next deploy)"
fi
rm -f "${SEED_TMP}" /tmp/rowboat-seed.out

# ------------------------------------------------------------------
# 4. Set up cloudflared tunnel
# ------------------------------------------------------------------
if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]]; then
  if [[ -f /etc/systemd/system/cloudflared.service ]]; then
    # `cloudflared service install <TOKEN>` refuses to run when the unit
    # already exists ("cloudflared service is already installed at
    # /etc/systemd/system/cloudflared.service ... if you are really sure,
    # you can do `cloudflared service uninstall`"). Re-running deploy on
    # an already-provisioned VPS used to surface this as a fatal exit
    # code, masking real downstream failures, so same-tenant re-deploys
    # treat the existing unit as a restart.
    #
    # BUT the unit's baked-in token must match the token THIS deploy was
    # given. On a pool-adopted box the unit is left over from the previous
    # tenant, so "just restart" keeps serving the OLD tenant's tunnel while
    # the new tenant's hostnames point at a connector-less tunnel, every
    # request 530s (KYP Ads, Jul 15 2026: the owner's first SMS
    # dead-lettered with rowboat_http_530). Compare tokens and reinstall
    # when they differ.
    EXISTING_TOKEN=$(grep -oE -- '--token[= ][^" ]+' /etc/systemd/system/cloudflared.service 2>/dev/null | head -1 | sed -E 's/^--token[= ]//' || true)
    if [[ "${EXISTING_TOKEN}" == "${CLOUDFLARE_TUNNEL_TOKEN}" ]]; then
      log "cloudflared service already installed with this tunnel token; restarting to pick up any compose changes"
      systemctl enable cloudflared || true
      systemctl restart cloudflared || true
    else
      log "cloudflared unit exists but token differs (adopted/rotated box), reinstalling with this tenant's tunnel token"
      cloudflared service uninstall || true
      systemctl daemon-reload || true
      cloudflared service install "${CLOUDFLARE_TUNNEL_TOKEN}"
      systemctl enable cloudflared
      systemctl restart cloudflared
    fi
  else
    log "Configuring cloudflared tunnel..."
    cloudflared service install "${CLOUDFLARE_TUNNEL_TOKEN}"
    systemctl enable cloudflared
    systemctl start cloudflared
  fi
  log "cloudflared tunnel active."
else
  log "WARN: No CLOUDFLARE_TUNNEL_TOKEN provided. Tunnel not configured."
fi

report_progress 85 "cloudflared" "Tunnel step finished (configured or skipped)"

# ------------------------------------------------------------------
# 5. Register VPS as online in Supabase
# ------------------------------------------------------------------
log "Updating business status in Supabase..."
curl -sf -X PATCH \
  -H "apikey: ${SUPABASE_SERVICE_KEY}" \
  -H "Authorization: Bearer ${SUPABASE_SERVICE_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"status": "online"}' \
  "${SUPABASE_URL}/rest/v1/businesses?id=eq.${BUSINESS_ID}" \
  > /dev/null

report_progress 95 "business_online_patch" "Business status set to online in Supabase"

# ------------------------------------------------------------------
# 6. Voice bridge: sync source into /opt/voice-bridge and (re)start the container.
#
# Rollout rules:
#   * Sync the bridge source from ${VOICE_BRIDGE_SRC} (default
#     /opt/newcoworker-repo/vps/voice-bridge) so `docker compose build` picks
#     up repo updates since the last deploy. If no source exists, we skip the
#     bridge entirely, preserves the "optional sidecar" behavior for VPS
#     hosts that have not yet been staged.
#   * ALWAYS rewrite .env. The previous "if [[ ! -f .env ]]" guard meant
#     STREAM_URL_SIGNING_SECRET / GOOGLE_API_KEY rotations would not reach
#     the container on the next deploy.
#   * Use --force-recreate so a changed .env actually restarts the service
#     even when the image layer is cached.
#   * Health-gate up to ~40s on http://127.0.0.1:8090/, a failed bridge
#     brings this whole phase down loudly instead of silently skipping.
# ------------------------------------------------------------------
VOICE_BRIDGE_SRC="${VOICE_BRIDGE_SRC:-/opt/newcoworker-repo/vps/voice-bridge}"
VOICE_BRIDGE_DEST="/opt/voice-bridge"
NEWCOWORKER_REPO_URL="${NEWCOWORKER_REPO_URL:-https://github.com/newcoworker/newCoworker.git}"
NEWCOWORKER_REPO_REF="${NEWCOWORKER_REPO_REF:-main}"
NEWCOWORKER_REPO_PATH="${NEWCOWORKER_REPO_PATH:-/opt/newcoworker-repo}"

# Keep the staged repo in lockstep with `${NEWCOWORKER_REPO_REF}` on every
# deploy so the voice-bridge rsync below always picks up the latest source.
# bootstrap.sh does the initial clone; this block handles the ongoing pull
# and tolerates the "staging skipped / overridden" case silently. If the
# operator has pointed VOICE_BRIDGE_SRC at a custom path that isn't a git
# checkout, we leave it alone, their sync discipline, their source of truth.
#
# scripts/redeploy-deploy-client.ts unpacks vps/ from the operator machine
# and sets SKIP_STAGED_REPO_GIT_REFRESH=1. The boxes have no GitHub
# credentials. A fetch here fails with "could not read Username for
# 'https://github.com'", and the checkout that follows would replace the
# unpacked tree with whatever origin ref the box already had. Skip only
# when the caller says the tree is already the right commit. Provisioning
# does not set the flag, so a box that still has a checkout keeps refreshing.
if [[ "${SKIP_STAGED_REPO_GIT_REFRESH:-}" == "1" ]]; then
  log "Repo git refresh skipped; using the tree already staged"
else
if [[ "${VOICE_BRIDGE_SRC}" == "${NEWCOWORKER_REPO_PATH}/vps/voice-bridge" ]]; then
  if [[ -d "${NEWCOWORKER_REPO_PATH}/.git" ]]; then
    log "Refreshing repo at ${NEWCOWORKER_REPO_PATH} (ref=${NEWCOWORKER_REPO_REF})..."
    git -C "${NEWCOWORKER_REPO_PATH}" fetch --depth=1 origin "${NEWCOWORKER_REPO_REF}" || \
      log "WARN: git fetch failed; continuing with existing tree at ${NEWCOWORKER_REPO_PATH}"
    git -C "${NEWCOWORKER_REPO_PATH}" checkout -B "${NEWCOWORKER_REPO_REF}" \
        "origin/${NEWCOWORKER_REPO_REF}" || true
  elif command -v git >/dev/null 2>&1; then
    log "Repo missing at ${NEWCOWORKER_REPO_PATH}; cloning..."
    mkdir -p "$(dirname "${NEWCOWORKER_REPO_PATH}")"
    git clone --depth=1 --branch "${NEWCOWORKER_REPO_REF}" \
      "${NEWCOWORKER_REPO_URL}" "${NEWCOWORKER_REPO_PATH}" || \
      log "WARN: git clone failed; voice-bridge sync will be skipped"
  fi
fi
fi

if [[ -d "${VOICE_BRIDGE_SRC}" && -f "${VOICE_BRIDGE_SRC}/docker-compose.yml" ]]; then
  log "Syncing voice-bridge source ${VOICE_BRIDGE_SRC} → ${VOICE_BRIDGE_DEST}..."
  mkdir -p "${VOICE_BRIDGE_DEST}"
  # --delete keeps the staging directory in lockstep with the repo; exclude
  # runtime-only artifacts so `.env` and node_modules rebuilds survive.
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete \
      --exclude ".env" \
      --exclude "node_modules" \
      --exclude "dist" \
      "${VOICE_BRIDGE_SRC}/" "${VOICE_BRIDGE_DEST}/"
  else
    log "rsync not installed; falling back to cp -R (no --delete)"
    cp -R "${VOICE_BRIDGE_SRC}/." "${VOICE_BRIDGE_DEST}/"
  fi
fi

if [[ -f "${VOICE_BRIDGE_DEST}/docker-compose.yml" ]]; then
  log "Starting voice-bridge from ${VOICE_BRIDGE_DEST}..."
  (
    cd "${VOICE_BRIDGE_DEST}"

    # GEMINI_LIVE_ENABLED is the bridge's secondary fine-grained kill switch
    # (primary being an empty GOOGLE_API_KEY). Because we now always rewrite
    # .env on every deploy, necessary so secret rotations like
    # STREAM_URL_SIGNING_SECRET reach the container, we have to explicitly
    # preserve this flag or an operator who SSH'd in and set it to "false"
    # would have Gemini Live silently re-enabled on the next deploy.
    #
    # Precedence:
    #   1. Orchestrator-provided GEMINI_LIVE_ENABLED (centralized control)
    #   2. Existing value in /opt/voice-bridge/.env (per-VPS override)
    #   3. "true" (matches the bridge's in-code default)
    prev_gemini_live_enabled=""
    if [[ -f "${VOICE_BRIDGE_DEST}/.env" ]]; then
      prev_gemini_live_enabled=$(
        grep -E '^GEMINI_LIVE_ENABLED=' "${VOICE_BRIDGE_DEST}/.env" 2>/dev/null \
          | tail -n 1 \
          | cut -d= -f2- \
          | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
      ) || true
    fi
    effective_gemini_live_enabled="${GEMINI_LIVE_ENABLED:-${prev_gemini_live_enabled:-true}}"

    # Same precedence ladder as GEMINI_LIVE_ENABLED above, operator can flip
    # transcription on for a single VPS without losing the flag on redeploy.
    # Default stays "false" so the feature only turns on where explicitly opted
    # in (either via Vercel → orchestrator, or by hand-editing the VPS .env).
    prev_voice_transcription_enabled=""
    if [[ -f "${VOICE_BRIDGE_DEST}/.env" ]]; then
      prev_voice_transcription_enabled=$(
        grep -E '^VOICE_TRANSCRIPTION_ENABLED=' "${VOICE_BRIDGE_DEST}/.env" 2>/dev/null \
          | tail -n 1 \
          | cut -d= -f2- \
          | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
      ) || true
    fi
    effective_voice_transcription_enabled="${VOICE_TRANSCRIPTION_ENABLED:-${prev_voice_transcription_enabled:-false}}"

    prev_bridge_media_wss_origin=""
    if [[ -f "${VOICE_BRIDGE_DEST}/.env" ]]; then
      prev_bridge_media_wss_origin=$(
        grep -E '^BRIDGE_MEDIA_WSS_ORIGIN=' "${VOICE_BRIDGE_DEST}/.env" 2>/dev/null \
          | tail -n 1 \
          | cut -d= -f2- \
          | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
      ) || true
    fi
    # Precedence: deploy env (orchestrator / redeploy-deploy-client.ts), then
    # value already on disk, avoids blanking wss:// on fleet redeploy when the
    # operator shell has no per-tenant origin.
    effective_bridge_media_wss_origin="${BRIDGE_MEDIA_WSS_ORIGIN:-${prev_bridge_media_wss_origin:-}}"

    # Per-box Gemini Live session cap override (ms). Same preserve-existing
    # ladder as GEMINI_LIVE_ENABLED: a box configured with a shorter cap (e.g.
    # the HQ demo line's 5-minute cap) must keep it across fleet redeploys,
    # which always rewrite this .env. Blank = the bridge's in-code default
    # (14 minutes, vps/voice-bridge/src/index.ts).
    prev_gemini_live_session_max_ms=""
    if [[ -f "${VOICE_BRIDGE_DEST}/.env" ]]; then
      prev_gemini_live_session_max_ms=$(
        grep -E '^GEMINI_LIVE_SESSION_MAX_MS=' "${VOICE_BRIDGE_DEST}/.env" 2>/dev/null \
          | tail -n 1 \
          | cut -d= -f2- \
          | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
      ) || true
    fi
    effective_gemini_live_session_max_ms="${GEMINI_LIVE_SESSION_MAX_MS:-${prev_gemini_live_session_max_ms:-}}"

    # Bridge-only SMS auto-reload bearer. Same preserve ladder as the session
    # cap: a blank deploy env (watchdog resume, or a runner that has not been
    # given the secret yet) must not wipe a value already on the box. A
    # non-blank value is the rotation.
    prev_sms_reload_secret=""
    if [[ -f "${VOICE_BRIDGE_DEST}/.env" ]]; then
      prev_sms_reload_secret=$(
        grep -E '^VOICE_BRIDGE_SMS_RELOAD_SECRET=' "${VOICE_BRIDGE_DEST}/.env" 2>/dev/null \
          | tail -n 1 \
          | cut -d= -f2- \
          | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
      ) || true
    fi
    effective_sms_reload_secret="${VOICE_BRIDGE_SMS_RELOAD_SECRET:-${prev_sms_reload_secret:-}}"

    # gemini-3.8-live is the previous script default.
    # gemini-3.1-flash-live-preview is the pre-Sep-22 default still baked # pragma: allowlist secret
    # on boxes that never received 3.8-live. A stale laptop env or
    # .env.example still exporting either id is not a pin. Blank it so
    # the default below writes gemini-live-1. KEEP stays whatever the
    # orchestrator passed: 1 only when the enterprise geminiLiveModel is
    # one of those retired ids.
    if [ "${GEMINI_LIVE_MODEL:-}" = "gemini-3.8-live" ] || [ "${GEMINI_LIVE_MODEL:-}" = "gemini-3.1-flash-live-preview" ]; then # pragma: allowlist secret
      if [ "${GEMINI_LIVE_KEEP_MODEL:-}" != "1" ]; then
        GEMINI_LIVE_MODEL=""
      fi
    fi
    effective_gemini_live_keep_model="${GEMINI_LIVE_KEEP_MODEL:-}"

    cat > .env <<VBENV_EOF
STREAM_URL_SIGNING_SECRET=${STREAM_URL_SIGNING_SECRET:-}
SUPABASE_URL=${SUPABASE_URL:-}
SUPABASE_SERVICE_ROLE_KEY=${SUPABASE_SERVICE_KEY:-}
BUSINESS_ID=${BUSINESS_ID:-}
BRIDGE_MEDIA_WSS_ORIGIN=${effective_bridge_media_wss_origin:-}
GOOGLE_API_KEY=${GOOGLE_API_KEY:-}
GEMINI_LIVE_MODEL=${GEMINI_LIVE_MODEL:-gemini-live-1}
# 1 = honor GEMINI_LIVE_MODEL even when it is a retired fleet default
# (gemini-3.8-live or gemini-3.1-flash-live-preview). The bridge migrates # pragma: allowlist secret
# either id when this flag is unset.
GEMINI_LIVE_KEEP_MODEL=${effective_gemini_live_keep_model}
# Optional prebuilt Gemini Live voice (enterprise voice picker, set from
# businesses.enterprise_models by the orchestrator). Blank = model default.
VOICE_NAME=${VOICE_NAME:-}
GEMINI_LIVE_ENABLED=${effective_gemini_live_enabled}
VOICE_TRANSCRIPTION_ENABLED=${effective_voice_transcription_enabled}
# Optional per-box session cap override (ms); blank = bridge default (14 min).
# Preserved across redeploys, see the precedence ladder above.
GEMINI_LIVE_SESSION_MAX_MS=${effective_gemini_live_session_max_ms}
# TELNYX_API_KEY powers the bridge's Telnyx Call Control actions: the `end_call`
# hangup tool, the `transfer_to_owner` warm transfer, and the missed-call SMS
# fallback (see vps/voice-bridge/src/index.ts). Without it the bridge silently
# omits the hangup tool and every transfer returns "transfer not configured".
TELNYX_API_KEY=${TELNYX_API_KEY:-}

# Vault + Rowboat + platform app endpoints for Gemini Live tool calls.
# VAULT_PATH: where the bridge reads soul/identity/memory/website md.
# ROWBOAT_URL: Rowboat /chat endpoint reachable from the bridge container.
#              Uses Docker DNS via the shared `rowboat_default` network
#              (attached in vps/voice-bridge/docker-compose.yml). The old
#              `host.docker.internal:3000` default does NOT work because
#              Rowboat publishes 127.0.0.1:3000 only, the host gateway
#              IP isn't listening, so every request hangs ~30s and the
#              caller hears silence (May 2026 outage).
# APP_BASE_URL: platform Next.js origin for /api/voice/tools/* adapters.
# ROWBOAT_GATEWAY_TOKEN: shared bearer used by both Rowboat and the bridge
#                        when calling the platform app.
VAULT_PATH=/vault
ROWBOAT_URL=${ROWBOAT_URL:-http://rowboat:3000}
APP_BASE_URL=${APP_BASE_URL:-}
ROWBOAT_GATEWAY_TOKEN=${ROWBOAT_GATEWAY_TOKEN:-}
# Bearer for the residency data-api on this same box (reached at
# data-api:8091 over the shared rowboat_default docker network, NOT via
# loopback: see vps/voice-bridge/src/residency.ts). Blank on a normal
# tenant, and blank here whenever DATA_API_TOKENS is not passed in, because
# it is defaulted further down; vps/voice-bridge/src/residency.ts then falls
# back to ROWBOAT_GATEWAY_TOKEN above, which is the SAME value that default
# produces. Written explicitly so a deal that rotates DATA_API_TOKENS away
# from the gateway token does not leave the bridge presenting a stale bearer
# and silently degrading every caller's history to empty.
DATA_API_TOKENS=${DATA_API_TOKENS:-}
# Bearer for POST /api/internal/usage-pack-auto-reload-now only. Not the
# cron secret. Blank skips the one auto-reload retry. Preserved across
# deploys that do not pass a new value (see the ladder above).
VOICE_BRIDGE_SMS_RELOAD_SECRET=${effective_sms_reload_secret}
VBENV_EOF
    chmod 600 .env

    # Post-write verification: every key below must be present AND non-empty,
    # otherwise the bridge will silently fall into degraded states (no TLS
    # origin → Telnyx 403; blank signing secret → every stream URL rejected;
    # blank supabase creds → heartbeats fail). Emit a WARN-level progress
    # event with the missing key list so Mission Control flags the deploy
    # without SSH. The bridge itself enforces these at startup, but surfacing
    # the list earlier avoids a container crash-loop diagnosis detour.
    #
    # Keep this list in sync with vps/voice-bridge/src/index.ts env reads.
    bridge_required_keys=(
      STREAM_URL_SIGNING_SECRET
      SUPABASE_URL
      SUPABASE_SERVICE_ROLE_KEY
      BUSINESS_ID
      BRIDGE_MEDIA_WSS_ORIGIN
      GEMINI_LIVE_MODEL
      GEMINI_LIVE_ENABLED
      # Rollout flag, not strictly required for bridge function (default "false"
      # disables transcripts and calls still work). Included here so the
      # post-write verification catches accidentally-blank writes, the
      # effective_* fallback above always resolves to "true" or "false", so a
      # blank line would indicate the env block was tampered with.
      VOICE_TRANSCRIPTION_ENABLED
      # Required because every voice tenant is on Telnyx: a blank key disables
      # the AI's hangup (`end_call`) and warm-transfer (`transfer_to_owner`)
      # tools plus the missed-call SMS fallback, all silently.
      TELNYX_API_KEY
    )
    missing_keys=()
    for key in "${bridge_required_keys[@]}"; do
      # Match `KEY=<non-empty>`, a bare `KEY=` counts as missing. Restrict
      # the regex to line-start so a commented `# KEY=foo` doesn't mask a
      # blank real entry (belt-and-braces: we don't write comments above).
      if ! grep -E "^${key}=.+" .env >/dev/null 2>&1; then
        missing_keys+=("$key")
      fi
    done
    if [[ ${#missing_keys[@]} -eq 0 ]]; then
      log "voice-bridge .env: all required keys present"
      # Use a distinct phase so the dashboard can treat this as informational
      # (doesn't override the later ready/unhealthy events). Piggyback on the
      # 96 band so it strictly precedes voice_bridge_ready (98).
      report_progress 96 "voice_bridge_env_verified" \
        "voice-bridge .env has ${#bridge_required_keys[@]} required keys"
    else
      # IFS-join without jq, keeps the message human-readable.
      joined=$(IFS=,; echo "${missing_keys[*]}")
      log "WARN: voice-bridge .env is missing required keys: ${joined}"
      report_progress 96 "voice_bridge_env_incomplete" \
        "voice-bridge .env missing required keys: ${joined}"
    fi

    # Docker must start on boot. The bridge service is restart:
    # unless-stopped, which only helps after a reboot when systemd
    # brings Docker up. bootstrap.sh enables the unit on first install.
    # A later deploy repeats the enable so a box that lost the setting
    # still comes back. This does not power the VM on.
    systemctl enable docker || log "WARN: systemctl enable docker failed"

    if docker compose up -d --build --force-recreate; then
      # Poll liveness endpoint. Dockerfile exposes GET / → 200 OK.
      bridge_ok=0
      for _ in $(seq 1 20); do
        if curl -sf --max-time 3 http://127.0.0.1:8090/ >/dev/null 2>&1; then
          bridge_ok=1
          break
        fi
        sleep 2
      done
      if [[ "$bridge_ok" == "1" ]]; then
        # Progress must stay above step 5's 95 (business_online_patch) to remain
        # monotonic for Mission Control's progress bar. 100 is reserved by
        # `orchestrate.ts` for the terminal success event, so cap bridge
        # outcomes at <=98.
        report_progress 98 "voice_bridge_ready" "voice-bridge container healthy on :8090"
      else
        log "WARN: voice-bridge container started but GET http://127.0.0.1:8090/ never returned 200 within 40s"
        report_progress 97 "voice_bridge_unhealthy" "voice-bridge container started but never reached HTTP 200"
      fi
    else
      log "WARN: voice-bridge compose failed"
      report_progress 96 "voice_bridge_compose_failed" "docker compose up failed"
    fi
  )
else
  log "No ${VOICE_BRIDGE_DEST}/docker-compose.yml and no source at ${VOICE_BRIDGE_SRC}, skipping voice bridge container"
fi

# ------------------------------------------------------------------
# 7. Dashboard chat-worker (Option B): drains dashboard_chat_jobs and
#    writes assistant messages back to Supabase.
#
# Replaces the in-Vercel streaming POST /api/dashboard/chat path that
# was capped by Vercel's maxDuration ceiling and dropped messages on
# any disconnect inside that window. See:
#   - supabase/migrations/20260508000000_dashboard_chat_jobs.sql
#   - vps/chat-worker/worker.mjs
#   - PR #79 cover letter
#
# Same sync model as the voice-bridge above: rsync from the staged repo,
# rewrite .env every deploy (so SUPABASE_SERVICE_KEY rotations land),
# `--force-recreate` so a changed .env restarts the container even when
# the image layer is cached.
# ------------------------------------------------------------------
CHAT_WORKER_SRC="${CHAT_WORKER_SRC:-/opt/newcoworker-repo/vps/chat-worker}"
CHAT_WORKER_DEST="/opt/chat-worker"

if [[ -d "${CHAT_WORKER_SRC}" && -f "${CHAT_WORKER_SRC}/docker-compose.yml" ]]; then
  log "Syncing chat-worker source ${CHAT_WORKER_SRC} → ${CHAT_WORKER_DEST}..."
  mkdir -p "${CHAT_WORKER_DEST}"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete \
      --exclude ".env" \
      --exclude "node_modules" \
      "${CHAT_WORKER_SRC}/" "${CHAT_WORKER_DEST}/"
  else
    log "rsync not installed; falling back to cp -R (no --delete)"
    cp -R "${CHAT_WORKER_SRC}/." "${CHAT_WORKER_DEST}/"
  fi
fi

if [[ -f "${CHAT_WORKER_DEST}/docker-compose.yml" ]]; then
  log "Starting chat-worker from ${CHAT_WORKER_DEST}..."
  (
    cd "${CHAT_WORKER_DEST}"

    # ROWBOAT_PROJECT_ID == BUSINESS_ID in our deployments (the per-tenant
    # Rowboat is keyed by the same UUID), but the worker takes them as
    # separate env vars to keep Rowboat's identifier model decoupled.
    # WORKER_VERCEL_BASE_URL + WORKER_VERCEL_BEARER are passed through
    # only when both are present in the deploy environment. Missing
    # values are equivalent to "rolling-summary callbacks disabled",
    # the worker logs a warn and keeps processing jobs normally.
    # APP_BASE_URL is the canonical source for the Vercel base URL,
    # orchestrate.ts exports it by this name (see line 850 of
    # orchestrate.ts). INTERNAL_CRON_SECRET is the same secret asserted
    # by /api/internal/* routes via assertCronAuth in src/lib/cron-auth.ts.
    # Resolve the owner-rule capture model BEFORE writing .env, the heredoc
    # below only EMITS values, so shell control flow placed inside it would be
    # written to .env as literal text and never run. Defaults to Gemini via the
    # llm-router; the CPU-only local model always timed out (~30s, saving
    # nothing) AND its CPU load inflated concurrent Gemini chat turns from ~7s to
    # ~50s. A gemini-* model needs GOOGLE_API_KEY (the router 503s gemini-*
    # without one), so on a keyless host degrade capture to the local Ollama tag,
    # same fallback policy as OWNER_CHAT_MODEL above.
    # gemini-3.5-flash-lite (GA 2026-07-21): captured rules become durable
    # memory, same quality-tier bump as the platform capture default
    # (src/lib/dashboard-chat/memory-capture.ts).
    MEMORY_CAPTURE_MODEL_DEFAULT="gemini-3.5-flash-lite"
    MEMORY_CAPTURE_MODEL="${MEMORY_CAPTURE_MODEL:-${MEMORY_CAPTURE_MODEL_DEFAULT}}"
    # Match the worker's OWN gemini detection (extractOwnerRule uses
    # /^gemini[-_.]/i, case-insensitive, with -, _, or . as the separator), so
    # any model the worker would route to the router (e.g. "Gemini-…",
    # "gemini_…") also trips the keyless fallback here. Lowercase first, then
    # match the three separators.
    memory_capture_model_lc="$(printf '%s' "${MEMORY_CAPTURE_MODEL}" | tr '[:upper:]' '[:lower:]')"
    case "${memory_capture_model_lc}" in
      gemini-*|gemini_*|gemini.*)
        if [[ -z "${GOOGLE_API_KEY:-}" ]]; then
          if [[ "${HAS_LOCAL_MODEL}" == "false" ]]; then
            # kvm1 has no local tag to degrade capture to; capture is a
            # best-effort background step, so disable it rather than fail.
            log "WARNING: MEMORY_CAPTURE_MODEL=${MEMORY_CAPTURE_MODEL} requires GOOGLE_API_KEY and this host has no local model, disabling owner-rule capture."
            MEMORY_CAPTURE_ENABLED="false"
          else
            log "WARNING: MEMORY_CAPTURE_MODEL=${MEMORY_CAPTURE_MODEL} requires GOOGLE_API_KEY but none is set; falling back to local ${OLLAMA_MODEL} for owner-rule capture."
            MEMORY_CAPTURE_MODEL="${OLLAMA_MODEL}"
          fi
        fi
        ;;
    esac

    # Over-cap owner-chat routing target. On hosts WITH a local model this is
    # the OwnerCoworkerLocal twin (seeded above); on kvm1 it is EMPTY, which
    # tells the worker to REFUSE over-cap turns with an honest "budget used
    # up" reply instead of routing to an agent that cannot run.
    if [[ "${HAS_LOCAL_MODEL}" == "true" ]]; then
      CHAT_WORKER_OWNER_LOCAL_AGENT_VALUE="${CHAT_WORKER_OWNER_LOCAL_AGENT-OwnerCoworkerLocal}"
      CHAT_WORKER_WEBCHAT_LOCAL_AGENT_VALUE="${CHAT_WORKER_WEBCHAT_LOCAL_AGENT-WebchatCoworkerLocal}"
    else
      CHAT_WORKER_OWNER_LOCAL_AGENT_VALUE=""
      CHAT_WORKER_WEBCHAT_LOCAL_AGENT_VALUE=""
    fi

    cat > "${CHAT_WORKER_DEST}/.env" <<CWENV_EOF
SUPABASE_URL=${SUPABASE_URL}
SUPABASE_SERVICE_ROLE_KEY=${SUPABASE_SERVICE_KEY}
ROWBOAT_BASE_URL=http://rowboat:3000
ROWBOAT_PROJECT_ID=${BUSINESS_ID}
ROWBOAT_GATEWAY_TOKEN=${ROWBOAT_GATEWAY_TOKEN}
BUSINESS_ID=${BUSINESS_ID}
WORKER_VERCEL_BASE_URL=${APP_BASE_URL:-${WORKER_VERCEL_BASE_URL:-}}
WORKER_VERCEL_BEARER=${INTERNAL_CRON_SECRET:-${WORKER_VERCEL_BEARER:-}}
# Owner-dashboard entry agent. This same deploy seeds the OwnerCoworker
# agent (above), so the worker routes owner chat to it. Override to ""
# (omit startAgent → workflow default "Coworker") only if intentionally
# running a workflow without OwnerCoworker. NOTE the `-` (not `:-`): an
# operator who explicitly exports CHAT_WORKER_OWNER_START_AGENT="" MUST get
# an empty value preserved (that's the escape hatch), so only an *unset*
# variable falls back to OwnerCoworker.
CHAT_WORKER_OWNER_START_AGENT=${CHAT_WORKER_OWNER_START_AGENT-OwnerCoworker}
# Over-cap fallback agent. Empty on no-local-model hosts (kvm1): the worker
# then refuses over-cap turns instead of downgrading to a local agent.
CHAT_WORKER_OWNER_LOCAL_AGENT=${CHAT_WORKER_OWNER_LOCAL_AGENT_VALUE}
# Website chat widget entry agent (this deploy seeds WebchatCoworker above)
# and its over-cap local twin (empty on kvm1, same semantics as the owner
# pair: the worker refuses over-cap webchat turns instead of downgrading).
CHAT_WORKER_WEBCHAT_START_AGENT=${CHAT_WORKER_WEBCHAT_START_AGENT-WebchatCoworker}
CHAT_WORKER_WEBCHAT_LOCAL_AGENT=${CHAT_WORKER_WEBCHAT_LOCAL_AGENT_VALUE}
# Owner-rule memory capture. After each owner turn the worker runs a background
# extraction over the owner message and, when it states a durable business rule,
# POSTs to WORKER_VERCEL_BASE_URL/api/voice/tools/owner-append-business-memory
# (bearer = ROWBOAT_GATEWAY_TOKEN) to persist it. The capture model is resolved
# above (Gemini via the llm-router by default, with keyless fallback to local).
MEMORY_CAPTURE_ENABLED=${MEMORY_CAPTURE_ENABLED:-true}
MEMORY_CAPTURE_MODEL=${MEMORY_CAPTURE_MODEL}
# Local Ollama (used only when MEMORY_CAPTURE_MODEL is a non-gemini tag) reached
# via the host.docker.internal extra_host wired in docker-compose.yml.
OLLAMA_BASE_URL=${CHAT_WORKER_OLLAMA_BASE_URL:-http://host.docker.internal:11434}
# Google's OpenAI-compatible endpoint + key for a gemini-* capture model. The
# worker calls Google DIRECTLY here (it can reach Google in <1s) rather than via
# the llm-router: POSTing to the router from the worker container hangs (the
# worker is on a different docker network, small GETs pass, POST bodies stall).
GOOGLE_API_KEY=${GOOGLE_API_KEY:-}
MEMORY_CAPTURE_GEMINI_BASE_URL=${MEMORY_CAPTURE_GEMINI_BASE_URL:-https://generativelanguage.googleapis.com/v1beta/openai}
MEMORY_CAPTURE_TIMEOUT_MS=${MEMORY_CAPTURE_TIMEOUT_MS:-30000}
CWENV_EOF
    chmod 600 "${CHAT_WORKER_DEST}/.env"

    if docker compose up -d --build --force-recreate; then
      report_progress 99 "chat_worker_ready" "chat-worker container started"
      log "chat-worker started"
    else
      log "WARN: chat-worker compose failed (chat features will be degraded)"
      report_progress 98 "chat_worker_compose_failed" "docker compose up failed"
    fi
  )
else
  log "No ${CHAT_WORKER_DEST}/docker-compose.yml and no source at ${CHAT_WORKER_SRC}, skipping chat-worker container (dashboard chat will not function until provisioned)"
fi

# ------------------------------------------------------------------
# AiFlow render service (headless Chromium), per-tenant sidecar.
#
# ENTITLEMENT gate (keys on TIER, not VPS_SIZE): standard/enterprise get the
# sidecar, starter does not. This is a plan-feature decision, the June 2026
# KVM2 experiment validated that render runs fine on KVM2 hardware, so a
# standard tenant pinned to a kvm2 box still gets the sidecar. On starter we
# proactively tear any stale container down in case the tenant was downgraded.
#
# Same sync model as voice-bridge / chat-worker: rsync the staged repo source,
# rewrite .env every deploy (so AIFLOW_RENDER_TOKEN rotations land), and
# `--force-recreate` so a changed .env restarts the container. The Cloudflare
# Tunnel publishes it at render-${BUSINESS_ID}.<zone> → 127.0.0.1:8080.
# ------------------------------------------------------------------
AIFLOW_RENDER_SRC="${AIFLOW_RENDER_SRC:-/opt/newcoworker-repo/vps/aiflow-render}"
AIFLOW_RENDER_DEST="/opt/aiflow-render"

if [[ "${TIER}" == "starter" ]]; then
  if [[ -f "${AIFLOW_RENDER_DEST}/docker-compose.yml" ]]; then
    log "TIER=starter: tearing down aiflow-render (not included in the starter plan)..."
    ( cd "${AIFLOW_RENDER_DEST}" && docker compose down --remove-orphans ) || true
  else
    log "TIER=starter: skipping aiflow-render (not included in the starter plan)"
  fi
elif [[ -d "${AIFLOW_RENDER_SRC}" ]]; then
  log "Syncing aiflow-render source ${AIFLOW_RENDER_SRC} → ${AIFLOW_RENDER_DEST}..."
  mkdir -p "${AIFLOW_RENDER_DEST}"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete \
      --exclude ".env" \
      --exclude "node_modules" \
      "${AIFLOW_RENDER_SRC}/" "${AIFLOW_RENDER_DEST}/"
  else
    log "rsync not installed; falling back to cp -R (no --delete)"
    cp -R "${AIFLOW_RENDER_SRC}/." "${AIFLOW_RENDER_DEST}/"
  fi

  (
    cd "${AIFLOW_RENDER_DEST}"
    # AIFLOW_PLATFORM_URL / AIFLOW_GATEWAY_TOKEN reuse the platform origin +
    # shared gateway bearer the rest of the stack already uses for
    # /api/integrations/custom/*, the render service calls
    # /api/integrations/custom/credentials to fetch the tenant's stored login.
    cat > .env <<AIRENV_EOF
PORT=8080
AIFLOW_RENDER_TOKEN=${AIFLOW_RENDER_TOKEN:-}
AIFLOW_PLATFORM_URL=${APP_BASE_URL:-}
AIFLOW_GATEWAY_TOKEN=${ROWBOAT_GATEWAY_TOKEN:-}
AIRENV_EOF
    chmod 600 .env

    if docker compose up -d --build --force-recreate; then
      report_progress 99 "aiflow_render_ready" "aiflow-render container started"
      log "aiflow-render started"
    else
      log "WARN: aiflow-render compose failed (credentialed/SPA browse will be degraded)"
      report_progress 98 "aiflow_render_compose_failed" "docker compose up failed"
    fi
  )
else
  log "No aiflow-render source at ${AIFLOW_RENDER_SRC}, skipping render sidecar"
fi

# ------------------------------------------------------------------
# Residency data API + box-local Postgres (enterprise opt-in).
#
# Gate: the orchestrator passes DATA_RESIDENCY_ENABLED=true ONLY for
# enterprise tenants whose businesses.data_residency_mode is past
# 'supabase'. Everyone else gets a teardown of any stale stack (a tenant
# rolled back to central must not keep serving stale content from the box,
# the named volume, i.e. the data itself, is deliberately preserved for the
# pre-purge rollback window).
#
# Same sync model as the other sidecars: rsync from the staged repo,
# rewrite .env every deploy (bearer-token rotations land), --force-recreate.
# The Postgres password is generated ON THE BOX on first deploy and
# preserved across redeploys, it never leaves the VPS (the platform talks
# to the data-api over the tunnel, never to Postgres directly).
# ------------------------------------------------------------------
DATA_API_SRC="${DATA_API_SRC:-/opt/newcoworker-repo/vps/data-api}"
DATA_API_DEST="/opt/data-api"

if [[ "${DATA_RESIDENCY_ENABLED:-}" != "true" ]]; then
  if [[ -f "${DATA_API_DEST}/docker-compose.yml" ]]; then
    log "DATA_RESIDENCY_ENABLED!=true: tearing down data-api stack (volume preserved)..."
    ( cd "${DATA_API_DEST}" && docker compose down --remove-orphans ) || true
  fi
  # Backup timer follows the stack down (a stopped Postgres can't be dumped).
  systemctl disable --now residency-backup.timer 2>/dev/null || true
  rm -f /etc/systemd/system/residency-backup.service /etc/systemd/system/residency-backup.timer
  systemctl daemon-reload 2>/dev/null || true
elif [[ -d "${DATA_API_SRC}" && -f "${DATA_API_SRC}/docker-compose.yml" ]]; then
  log "Syncing data-api source ${DATA_API_SRC} → ${DATA_API_DEST}..."
  mkdir -p "${DATA_API_DEST}"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete \
      --exclude ".env" \
      --exclude "backup.env" \
      --exclude "backups/" \
      --exclude "node_modules" \
      "${DATA_API_SRC}/" "${DATA_API_DEST}/"
  else
    log "rsync not installed; falling back to cp -R (no --delete)"
    cp -R "${DATA_API_SRC}/." "${DATA_API_DEST}/"
  fi

  (
    cd "${DATA_API_DEST}"

    # Preserve the box-local Postgres password across redeploys; changing it
    # would strand the existing data volume (postgres only reads
    # POSTGRES_PASSWORD on first init). Generated here, never leaves the box.
    prev_pg_password=""
    if [[ -f .env ]]; then
      prev_pg_password=$(grep -E '^POSTGRES_PASSWORD=' .env 2>/dev/null | tail -n 1 | cut -d= -f2-) || true
    fi
    pg_password="${prev_pg_password:-$(openssl rand -hex 24)}"

    cat > .env <<DAENV_EOF
DATA_API_PORT=8091
# Bearer(s) the platform presents. The orchestrator/redeploy passes EVERY
# non-revoked per-tenant gateway token (comma-separated) so a rotation's
# pending/confirmed overlap keeps working; fall back to the single deploy
# token only if the caller predates DATA_API_TOKENS.
DATA_API_TOKENS=${DATA_API_TOKENS:-${ROWBOAT_GATEWAY_TOKEN}}
POSTGRES_PASSWORD=${pg_password}
DATABASE_URL=postgresql://dataapi:${pg_password}@residency-postgres:5432/residency
DAENV_EOF
    chmod 600 .env

    if docker compose up -d --build --force-recreate; then
      # Schema upgrades on an EXISTING volume: the image's initdb hook only
      # runs on first boot, so re-apply the idempotent DDL (IF NOT EXISTS /
      # drop-and-add FKs) directly. The psql apply is RETRIED inside the same
      # loop as the readiness probe, pg_isready can succeed while the server
      # is still mid-crash-recovery, and a transient apply failure must not
      # skip the schema for the whole deploy.
      schema_applied=0
      for _ in $(seq 1 24); do
        if docker compose exec -T residency-postgres pg_isready -U dataapi -d residency >/dev/null 2>&1 \
          && docker compose exec -T residency-postgres psql -U dataapi -d residency -v ON_ERROR_STOP=1 -f /docker-entrypoint-initdb.d/schema.sql >/dev/null 2>&1; then
          schema_applied=1
          break
        fi
        sleep 5
      done
      if [[ "${schema_applied}" == "1" ]]; then
        log "data-api datastore schema applied/refreshed"
      else
        log "WARN: data-api schema apply failed or postgres never became ready"
      fi

      # /v1/health deliberately answers HTTP 200 even when Postgres is down
      # (the tunnel replaces origin 5xx bodies), so readiness must check the
      # JSON body's ok flag, a 200 with ok:false is NOT healthy.
      # Encrypted backup timer (Phase B4): every 6h, pg_dump → gzip →
      # AES-256 → ciphertext-only upload. The passphrase is escrowed
      # centrally (residency_backup_keys) and reaches the box via the
      # deploy env; without it the timer is skipped LOUDLY, an opted-in
      # box without backups is a DR gap, not a default.
      #
      # Gated on THIS deploy's schema apply: dumping an empty/incomplete
      # datastore would upload a "backup" that a later restore could
      # clobber a good box with. No schema, no dump.
      if [[ -n "${RESIDENCY_BACKUP_PASSPHRASE:-}" && "${schema_applied}" == "1" ]]; then
        install -m 0755 "${DATA_API_SRC}/backup.sh" /opt/data-api/backup.sh
        cat > /opt/data-api/backup.env <<RBENV_EOF
BUSINESS_ID=${BUSINESS_ID}
SUPABASE_URL=${SUPABASE_URL}
SUPABASE_SERVICE_KEY=${SUPABASE_SERVICE_KEY}
RESIDENCY_BACKUP_PASSPHRASE=${RESIDENCY_BACKUP_PASSPHRASE}
RESIDENCY_BACKUP_BUCKET=${RESIDENCY_BACKUP_BUCKET:-business-backups}
# central = upload ciphertext to central Storage; onbox = dumps stay on the
# box (in-region even for ciphertext, Canadian/insurance deals).
RESIDENCY_BACKUP_DESTINATION=${RESIDENCY_BACKUP_DESTINATION:-central}
RBENV_EOF
        chmod 600 /opt/data-api/backup.env

        cat > /etc/systemd/system/residency-backup.service <<'RBSVC_EOF'
[Unit]
Description=Encrypted residency datastore backup
After=network-online.target docker.service
Requires=docker.service

[Service]
Type=oneshot
EnvironmentFile=/opt/data-api/backup.env
ExecStart=/opt/data-api/backup.sh
RBSVC_EOF

        cat > /etc/systemd/system/residency-backup.timer <<'RBTMR_EOF'
[Unit]
Description=Run residency-backup every 6 hours
Requires=residency-backup.service

[Timer]
OnBootSec=15min
OnUnitActiveSec=6h
AccuracySec=5min
Unit=residency-backup.service

[Install]
WantedBy=timers.target
RBTMR_EOF

        systemctl daemon-reload
        systemctl enable --now residency-backup.timer
        log "residency-backup.timer enabled (6h cadence, ciphertext-only uploads)"
        # Kick the first backup ASYNCHRONOUSLY (--no-block): a box is never
        # opted-in-yet-unbacked, but a large datastore's dump+upload must not
        # eat the deploy SSH session's fixed timeout. Outcome lands in
        # journalctl -u residency-backup; the timer retries on failure.
        systemctl start --no-block residency-backup.service || true
        report_progress 99 "residency_backup_kicked" "first encrypted backup started in the background (timer maintains 6h cadence)"
      elif [[ -n "${RESIDENCY_BACKUP_PASSPHRASE:-}" ]]; then
        # Schema apply failed above: also stop any EXISTING timer so a
        # stale unit can't keep dumping a datastore in an unknown layout.
        systemctl disable --now residency-backup.timer 2>/dev/null || true
        log "WARN: schema apply failed, residency backups NOT (re)installed this deploy (no dump of an unverified layout)"
        report_progress 98 "residency_backup_skipped_schema" "backups skipped: datastore schema apply failed"
      else
        # No escrow key this deploy: also STOP a previously-installed timer
        # (its preserved backup.env would keep dumping with a key the
        # platform may have rotated away), "skipped" must mean stopped.
        systemctl disable --now residency-backup.timer 2>/dev/null || true
        rm -f /etc/systemd/system/residency-backup.service /etc/systemd/system/residency-backup.timer /opt/data-api/backup.env
        systemctl daemon-reload 2>/dev/null || true
        log "WARN: RESIDENCY_BACKUP_PASSPHRASE unset, residency backups NOT installed (DR gap); any prior timer stopped"
        report_progress 98 "residency_backup_unconfigured" "no backup passphrase provided; encrypted backups skipped (prior timer stopped)"
      fi

      dataapi_ok=0
      for _ in $(seq 1 20); do
        if curl -sf --max-time 3 http://127.0.0.1:8091/v1/health 2>/dev/null | grep -q '"ok":true'; then
          dataapi_ok=1
          break
        fi
        sleep 2
      done
      if [[ "${dataapi_ok}" == "1" && "${schema_applied}" == "1" ]]; then
        report_progress 99 "data_api_ready" "residency data-api healthy on :8091 (schema applied)"
        log "data-api ready"
      elif [[ "${dataapi_ok}" == "1" ]]; then
        # HTTP answers but this deploy's schema apply never succeeded: the
        # box may be serving an OLD layout, which is stale-data risk, not
        # health. Keep the terminal event non-ready so provisioning surfaces
        # it instead of declaring the data plane good.
        log "WARN: data-api answers ok:true but this deploy's schema apply failed, layout may be stale"
        report_progress 98 "data_api_schema_stale" "data-api healthy but schema apply failed (layout may be stale)"
      else
        log "WARN: data-api container started but /v1/health never reported ok:true within 40s (transport up with ok:false = datastore unreachable)"
        report_progress 98 "data_api_unhealthy" "data-api started but /v1/health never reported ok:true"
      fi
    else
      # Stack is in an unknown state, a previously-installed backup timer
      # must not keep dumping it (same posture as the schema-apply gate).
      systemctl disable --now residency-backup.timer 2>/dev/null || true
      log "WARN: data-api compose failed (residency reads/writes will be degraded); backup timer stopped"
      report_progress 98 "data_api_compose_failed" "docker compose up failed (backup timer stopped)"
    fi
  )
else
  log "WARN: DATA_RESIDENCY_ENABLED=true but no data-api source at ${DATA_API_SRC}, skipping"
fi

log "=== Client deployment complete: ${BUSINESS_ID} ==="
