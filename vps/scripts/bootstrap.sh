#!/usr/bin/env bash
# bootstrap.sh, Full server hardening + Ollama + Rowboat + cloudflared
# Run as root on a fresh Ubuntu 24.04 KVM VPS
# Usage: TIER=starter VPS_SIZE=kvm1 ./bootstrap.sh
#
# TIER (starter|standard) is the ENTITLEMENT axis, it no longer drives any
# hardware decision here. VPS_SIZE (kvm1|kvm2|kvm4|kvm8) is the HARDWARE axis:
# ZRAM, Ollama tuning + model pulls, and the Rowboat compose profile all key
# on it. When VPS_SIZE is unset we fall back to starter→kvm1, standard→kvm8.
# The standard half is deliberately NOT DEFAULT_TIER_VPS_SIZE (a NEW standard
# provision is kvm2, and the orchestrator always passes VPS_SIZE explicitly):
# the unset fallback only guards manual runs, where kvm8 matches the legacy
# no-pin standard boxes (src/lib/vps/size.ts resolveDeployedVpsSize). Either
# guess can miss the box you are on, so always set VPS_SIZE.
#
# kvm1 (1 vCPU / 4GB, starter default since Jul 2026): ZRAM on, NO Ollama,
# AI is Gemini-only with the shared budget fuse; a fuse trip means no AI
# until the period resets (accepted trade-off, fleet economics Phase E).

set -euo pipefail

TIER="${TIER:-standard}"
if [[ -z "${VPS_SIZE:-}" ]]; then
  if [[ "$TIER" == "starter" ]]; then VPS_SIZE="kvm1"; else VPS_SIZE="kvm8"; fi
fi
if [[ "$VPS_SIZE" != "kvm1" && "$VPS_SIZE" != "kvm2" && "$VPS_SIZE" != "kvm4" && "$VPS_SIZE" != "kvm8" ]]; then
  echo "FATAL: VPS_SIZE must be kvm1, kvm2, kvm4, or kvm8 (got '$VPS_SIZE')" >&2
  exit 1
fi
# Child scripts (ensure-host-persistence.sh) do not see an unexported
# fallback. The starter to kvm1 assignment above would otherwise stay here.
export VPS_SIZE
CLOUDFLARED_VERSION="2025.4.0"
LOG_FILE="/var/log/newcoworker-bootstrap.log"

# Rowboat upstream pinning.
#
# We deploy from a fork (`brianlane/rowboat`) reset to a known-good SHA so
# upstream refactors (e.g. the late-2025 pivot to an Electron desktop app
# that moved the server Dockerfile from the repo root to apps/rowboat/) do
# not silently break production builds on every redeploy. The same SHA is
# stamped in vps/integration/real/rowboat-git-ref so integration + prod stay
# bit-identical.
#
# Override via env if you ever need to bump (test on a fresh VPS first):
#   ROWBOAT_GIT_URL=... ROWBOAT_GIT_REF=... bash bootstrap.sh
ROWBOAT_GIT_URL="${ROWBOAT_GIT_URL:-https://github.com/brianlane/rowboat.git}"
ROWBOAT_GIT_REF="${ROWBOAT_GIT_REF:-f422019ed5d316e402487423fda717d9e9ae091b}"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG_FILE"; }

log "=== New Coworker VPS Bootstrap (TIER=${TIER}, VPS_SIZE=${VPS_SIZE}) ==="

# ------------------------------------------------------------------
# 1. System hardening
# ------------------------------------------------------------------
log "Hardening system..."

# Race protection, see `buildDefaultPostInstallScript` in
# src/lib/hostinger/provision.ts for the full rationale. We do NOT call
# `cloud-init status --wait` here: bootstrap.sh is invoked downstream of
# the slim PIS loader, which itself runs inside cloud-init's `runcmd`
# stage on the PIS path. Calling `cloud-init status --wait` from inside
# `runcmd` self-deadlocks (cloud-init can't reach `done` until `runcmd`
# returns, but `runcmd` is waiting on this wait → infinite hang).
#
# The orchestrator's SSH-bootstrap path gates first-boot completion in
# `buildBootstrapSshCommand` (src/lib/provisioning/orchestrate.ts) via
# the SSH command prefix, so by the time we reach this script over SSH
# cloud-init has already signalled `done`.
#
# Defence-in-depth: `-o DPkg::Lock::Timeout=300` tells apt to retry-
# with-backoff for up to 5 minutes when a competing apt (cloud-init's
# apt module, unattended-upgrades, etc.) holds /var/lib/dpkg/
# lock-frontend, instead of failing immediately under `set -euo
# pipefail`. Safe under both PIS and SSH paths.
APT_LOCK_OPTS=(-o DPkg::Lock::Timeout=300)

apt-get "${APT_LOCK_OPTS[@]}" update -qq
# Not zram-config: that package and zram-setup.service both claim zram0,
# and the loser fails every minute. ensure-host-persistence.sh owns zram.
apt-get "${APT_LOCK_OPTS[@]}" install -y -qq ufw fail2ban unattended-upgrades curl wget git jq

# UFW firewall, Cloudflare Tunnel (cloudflared) handles all public traffic
# via an outbound dial, so the only port that needs to be reachable from the
# internet is SSH. 80/443 are intentionally closed: nothing on the VPS
# listens on them, and leaving them open is a latent footgun if a future
# service ever binds 0.0.0.0 by accident.
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp   # SSH (orchestrator deploy + operator escape hatch)
# Allow the Docker bridge subnet to reach Ollama on 11434. Without this,
# the dockerised llm-router (which resolves Ollama via the
# `host.docker.internal=host-gateway` extra_host) gets dropped at the
# host's INPUT chain because UFW's default-deny applies to traffic
# arriving from any interface, including the docker0 bridge. Symptom
# without this rule: rowboat-app → llm-router → 502 "fetch failed
# upstream: ollama" on every chat turn even though Ollama is healthy on
# the host. /16 covers both the default Docker bridge subnet (172.17/16)
# and the customised one configured by daemon.json (172.16/16).
ufw allow from 172.16.0.0/12 to any port 11434 comment 'docker bridge -> ollama'
# Close legacy rules from older bootstraps (idempotent; UFW ignores absent
# rules). Keeps state in sync with intent on re-bootstrapped hosts that
# were provisioned before this tightening landed.
ufw delete allow 80/tcp 2>/dev/null || true
ufw delete allow 443/tcp 2>/dev/null || true
ufw --force enable

# fail2ban, block brute-force SSH
systemctl enable fail2ban
systemctl start fail2ban

# Automatic security updates
dpkg-reconfigure -plow unattended-upgrades > /dev/null 2>&1

# SSH hardening, a drop-in under /etc/ssh/sshd_config.d/ takes precedence
# over the main sshd_config (sshd reads .d files first, first match wins).
# Using a drop-in makes this idempotent across re-bootstraps and keeps the
# main sshd_config untouched for operator inspection.
#
# IMPORTANT: PermitRootLogin stays at `prohibit-password` because the
# orchestrator SSHes in as root with a per-VPS ed25519 key (see
# src/lib/hostinger/provision.ts, keypair stored in the `vps_ssh_keys`
# table). Flipping to `no` would break every subsequent deploy.
mkdir -p /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/10-newcoworker.conf <<'SSHD_EOF'
# Managed by vps/scripts/bootstrap.sh. Re-bootstrap to regenerate.
PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
ChallengeResponseAuthentication no
PermitEmptyPasswords no
UsePAM yes
X11Forwarding no
AllowTcpForwarding no
MaxAuthTries 3
LoginGraceTime 30
ClientAliveInterval 300
ClientAliveCountMax 2
SSHD_EOF
chmod 0644 /etc/ssh/sshd_config.d/10-newcoworker.conf

# Validate the merged config before reloading sshd, a typo here would
# prevent sshd from starting on the next reboot and lock us out of the VPS.
# If validation fails, remove the drop-in so the host stays reachable; the
# operator can diagnose via /var/log/newcoworker-bootstrap.log.
if sshd -t 2>/tmp/sshd-test.err; then
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
  log "SSH hardened via /etc/ssh/sshd_config.d/10-newcoworker.conf"
else
  log "WARN: sshd -t rejected drop-in; removing to avoid lockout. stderr: $(cat /tmp/sshd-test.err 2>/dev/null)"
  rm -f /etc/ssh/sshd_config.d/10-newcoworker.conf
fi

log "System hardening complete."

# ------------------------------------------------------------------
# 2. ZRAM (mandatory for the small boxes, KVM 1 4GB and KVM 2 8GB)
# ------------------------------------------------------------------
if [[ "$VPS_SIZE" == "kvm1" || "$VPS_SIZE" == "kvm2" ]]; then
  log "Configuring ZRAM (mandatory for ${VPS_SIZE} low-RAM hardware)..."
  # Hostinger's Ubuntu-Docker template ships a minimal kernel package set:
  # the zram module lives in linux-modules-extra, which is NOT installed.
  # Without this, `modprobe zram` FATALs and (under `set -euo pipefail`)
  # kills the whole bootstrap before Docker/Ollama/Rowboat ever install.
  if ! modprobe zram 2>/dev/null; then
    log "zram module missing, installing linux-modules-extra-$(uname -r)..."
    apt-get "${APT_LOCK_OPTS[@]}" install -y -qq "linux-modules-extra-$(uname -r)"
    modprobe zram
  fi
  # Idempotency: a prior bootstrap run (e.g. Hostinger post-install followed
  # by the orchestrator's SSH re-run) leaves zram0 initialized and swapping;
  # writing comp_algorithm to an initialized device fails EBUSY and would
  # kill the whole re-run under `set -euo pipefail`.
  if swapon --show=NAME --noheadings 2>/dev/null | grep -q '^/dev/zram0$'; then
    log "ZRAM swap already active on /dev/zram0, skipping device init."
  else
    echo lz4 > /sys/block/zram0/comp_algorithm
    echo 4G > /sys/block/zram0/disksize
    mkswap /dev/zram0
    swapon -p 100 /dev/zram0
  fi

  log "ZRAM device is active. Persistence is applied below."
fi

# Swapfile in fstab, a zram unit that does not cycle with multi-user.target,
# and /run/sshd via tmpfiles.d. Idempotent. See ensure-host-persistence.sh.
bash "$(dirname "$0")/ensure-host-persistence.sh"

# ------------------------------------------------------------------
# 3. Docker
# ------------------------------------------------------------------
log "Installing Docker..."
if ! command -v docker &>/dev/null; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable docker
systemctl start docker
usermod -aG docker ubuntu 2>/dev/null || true
log "Docker installed."

# ------------------------------------------------------------------
# 4. Ollama (hardware-aware configuration; SKIPPED entirely on KVM 1)
# ------------------------------------------------------------------
# KVM 1 (1 vCPU / 4GB) ships NO local model: AI is Gemini-only via the
# llm-router, and the shared budget fuse REFUSES over-cap turns instead of
# degrading to a local agent. Skipping the install saves ~2GB of model on
# the 50GB disk and all of Ollama's resident memory.
if [[ "$VPS_SIZE" == "kvm1" ]]; then
  log "KVM 1: skipping Ollama install (Gemini-only AI, no local fallback)."
else

log "Installing Ollama..."
if ! command -v ollama &>/dev/null; then
  curl -fsSL https://ollama.ai/install.sh | sh
fi

# Hardware-specific Ollama tuning
mkdir -p /etc/systemd/system/ollama.service.d

if [[ "$VPS_SIZE" == "kvm2" ]]; then
  # KVM 2 (2 vCPU, 8GB RAM), Resource-First config
  # Llama 3.2 3B (~2 GiB typical in Ollama); strict single-model enforcement
  # TurboQuant KV cache compression: reduces active memory per conversation ~75%
  # Dynamic VRAM / Weight Streaming: loads weights just-in-time from NVMe
  cat > /etc/systemd/system/ollama.service.d/override.conf <<'EOF'
[Service]
Environment="OLLAMA_NUM_PARALLEL=1"
Environment="OLLAMA_MAX_LOADED_MODELS=1"
Environment="OMP_NUM_THREADS=2"
# Bind to all interfaces so the dockerised llm-router can reach Ollama via the
# `host.docker.internal` extra_host (resolves to the docker bridge IP). UFW's
# default-deny on the public interface still blocks external 11434 access;
# only the loopback + docker bridge paths are reachable.
Environment="OLLAMA_HOST=0.0.0.0:11434"
# Context window for every model load. Ollama defaults to 4096, which is too
# thin for the local twin agents: the system preamble + agent instructions +
# owner preamble alone eat ~2.5k tokens, and OwnerCoworkerLocal also carries
# retained history plus 3 RAG chunks, so the prompt gets TRUNCATED and the
# model "forgets" earlier turns (observed on business 621a5b0d, June 2026).
# KVM 8 has carried 16384 since that incident; KVM 2 became the Standard
# default in Jul 2026 and never inherited the setting, so every box in the
# fleet ran at 4096. 8192, not 16384, because this box has 2 vCPUs: prefill
# is CPU-bound (~2.7k tokens measured at ~16s warm in
# debug/.bench-results-kvm2-local.json), so a 16k prompt would take minutes.
# 8192 is the balanced point, enough for instructions + preamble + a real
# history tail, without inviting a prompt this CPU cannot prefill in time.
# Costs memory only: with q4_0 KV cache and NUM_PARALLEL=1 this is ~0.2 GB.
# Applies to the OpenAI-compatible /v1 path the llm-router uses (which cannot
# pass num_ctx per request), so an env default is the ONLY way to set it.
Environment="OLLAMA_CONTEXT_LENGTH=8192"
# TurboQuant KV cache compression, ACTIVE: quantizes KV cache to 4-bit,
# reducing active memory per conversation by ~75% (critical for 8GB KVM 2).
# OLLAMA_KV_CACHE_TYPE is a live Ollama env var (supported since Ollama 0.3+).
Environment="OLLAMA_KV_CACHE_TYPE=q4_0"
# Flash Attention, ACTIVE: enables memory-efficient attention computation
# (prerequisite for Dynamic VRAM / Weight Streaming on llama.cpp backend).
Environment="OLLAMA_FLASH_ATTENTION=1"
# Keep the owner's primary model resident so /dashboard/chat feels instant.
# -1 = never unload. Paired with the ollama-keep-warm.timer single-token ping
# that only fires when the owner has NOT chatted in the last 180s.
Environment="OLLAMA_KEEP_ALIVE=-1"
EOF
# Copyable env list for Compose / docs: vps/fragments/starter-ollama-container.env
elif [[ "$VPS_SIZE" == "kvm4" ]]; then
  # KVM 4 (4 vCPU, 16GB RAM), same llama3.2:3b model as KVM 2 (only KVM 8
  # carries qwen), with headroom for one extra parallel slot on the bigger box.
  cat > /etc/systemd/system/ollama.service.d/override.conf <<'EOF'
[Service]
Environment="OLLAMA_NUM_PARALLEL=2"
Environment="OLLAMA_MAX_LOADED_MODELS=1"
Environment="OMP_NUM_THREADS=4"
# Bind to all interfaces so the dockerised llm-router can reach Ollama via the
# `host.docker.internal` extra_host (resolves to the docker bridge IP). UFW's
# default-deny on the public interface still blocks external 11434 access;
# only the loopback + docker bridge paths are reachable.
Environment="OLLAMA_HOST=0.0.0.0:11434"
# Context window for every model load (see the KVM 2 block for why an env
# default is the only lever on the /v1 path). 16384 here rather than KVM 2's
# 8192: 4 vCPUs prefill roughly twice as fast, so the bigger ceiling stays
# inside a usable reply time. With q4_0 KV cache across 2 parallel slots this
# is ~0.3 GB of the 16 GB on this box.
Environment="OLLAMA_CONTEXT_LENGTH=16384"
# TurboQuant KV cache, ACTIVE
Environment="OLLAMA_KV_CACHE_TYPE=q4_0"
# Flash Attention, ACTIVE
Environment="OLLAMA_FLASH_ATTENTION=1"
# Keep the owner's primary model resident (see starter tier comment above).
Environment="OLLAMA_KEEP_ALIVE=-1"
EOF
else
  # KVM 8 (8 vCPU, 32GB RAM), full model set, higher parallelism
  cat > /etc/systemd/system/ollama.service.d/override.conf <<'EOF'
[Service]
Environment="OLLAMA_NUM_PARALLEL=3"
Environment="OLLAMA_MAX_LOADED_MODELS=2"
Environment="OMP_NUM_THREADS=8"
# Bind to all interfaces so the dockerised llm-router can reach Ollama via the
# `host.docker.internal` extra_host (resolves to the docker bridge IP). UFW's
# default-deny on the public interface still blocks external 11434 access;
# only the loopback + docker bridge paths are reachable.
Environment="OLLAMA_HOST=0.0.0.0:11434"
# Default context window for every model load (qwen3:4b-instruct ships at
# Ollama's 4096 default, which is too thin: system preamble + agent
# instructions + owner preamble alone eat ~2.5k tokens, leaving almost no
# room for conversation history → the model "forgot" earlier turns (observed
# on business 621a5b0d, June 2026). 16384 gives ~4x headroom so the resent
# recent-turn tail + rolling summary fit comfortably. This is a CEILING, not
# a target, actual prefill cost on this CPU-only box tracks the REAL prompt
# size (which the app caps), and with q4_0 KV cache 16384 tokens is only
# ~0.6 GB across the 3 parallel slots, trivial on 32 GB. Applies to the
# OpenAI-compatible /v1 path the llm-router uses (which can't pass num_ctx
# per-request). Raise toward 20480 only if real prompts grow and you accept
# slower CPU prefill; 16384 is the balanced default.
Environment="OLLAMA_CONTEXT_LENGTH=16384"
# TurboQuant KV cache, ACTIVE: reduces KV cache memory ~75% (beneficial on KVM 8 too)
Environment="OLLAMA_KV_CACHE_TYPE=q4_0"
# Flash Attention, ACTIVE
Environment="OLLAMA_FLASH_ATTENTION=1"
# Keep the owner's primary model resident (see starter tier comment above).
Environment="OLLAMA_KEEP_ALIVE=-1"
EOF
fi

systemctl daemon-reload
systemctl enable ollama
# `restart`, NOT `start`: on an adoption-pool re-bootstrap the service is
# already running, and `start` is a silent no-op, the refreshed drop-in
# above (OLLAMA_HOST etc.) never reached the live process, leaving Ollama
# loopback-bound and the llm-router fallback broken (Amy/Truly/KYP drift,
# July 2026). `restart` applies the config; on a fresh box it just starts.
systemctl restart ollama

# Hardware-aware model pulls
log "Pre-pulling AI models for VPS_SIZE=${VPS_SIZE} (background)..."
if [[ "$VPS_SIZE" == "kvm2" || "$VPS_SIZE" == "kvm4" ]]; then
  # KVM 2 / KVM 4: single model, Llama 3.2 3B (only KVM8 hardware uses qwen3:4b-instruct)
  (
    sleep 10
    ollama pull llama3.2:3b || true
    log "${VPS_SIZE} model ready: llama3.2:3b"
  ) &
else
  # KVM 8 (CPU): primary **`qwen3:4b-instruct`** for Rowboat → Ollama; optional larger tags for experiments / GPU.
  (
    sleep 10
    ollama pull qwen3:4b-instruct || true
    ollama pull llama4:9b   || true
    ollama pull qwen3.5:35b-a3b || true
    log "KVM 8 models pre-pulled (primary: qwen3:4b-instruct)."
  ) &
fi

fi # end of the KVM1 Ollama skip opened at section 4

# ------------------------------------------------------------------
# 5. LLM path: Rowboat → Ollama only (no Bifrost). Remove legacy Bifrost container if present.
# ------------------------------------------------------------------
systemctl disable --now bifrost 2>/dev/null || true
rm -f /etc/systemd/system/bifrost.service
systemctl daemon-reload 2>/dev/null || true
docker rm -f bifrost 2>/dev/null || true
rm -rf /opt/bifrost 2>/dev/null || true
log "LLM traffic: Rowboat uses PROVIDER_BASE_URL → host Ollama OpenAI API (http://127.0.0.1:11434/v1)."

# ------------------------------------------------------------------
# 6. Rowboat (agent runtime, replaces OpenClaw)
# ------------------------------------------------------------------
log "Installing Rowboat..."
mkdir -p /opt/rowboat/vault /opt/rowboat/memory /opt/rowboat/logs

# Clone Rowboat from the pinned fork.
#
# Pin to the SHA in ${ROWBOAT_GIT_REF}. Without an explicit checkout we'd
# track whatever upstream calls `main` today, and as of late-2025 that is
# the Electron desktop-app refactor, the server Dockerfile moved from the
# repo root to apps/rowboat/, breaking every `docker compose up --build`
# call here (the failure is silent because the surrounding `|| true`).
# Pinning + apps/rowboat-context (see compose templates below) keep prod
# building the version our /api/dashboard/chat URL contract was designed
# against.
if [[ ! -d /opt/rowboat/src/.git ]]; then
  git clone "${ROWBOAT_GIT_URL}" /opt/rowboat/src
fi
git -C /opt/rowboat/src remote set-url origin "${ROWBOAT_GIT_URL}"
git -C /opt/rowboat/src fetch --depth=1 origin "${ROWBOAT_GIT_REF}" || \
  git -C /opt/rowboat/src fetch origin "${ROWBOAT_GIT_REF}"
git -C /opt/rowboat/src checkout --detach "${ROWBOAT_GIT_REF}"
log "Rowboat checked out at ${ROWBOAT_GIT_REF} from ${ROWBOAT_GIT_URL}"

# Build the Docker Compose stack
cd /opt/rowboat/src
cp .env.example .env 2>/dev/null || true

# Stage the llm-router source from the checked-out repo so the compose
# `build:` directive below can reuse the same Dockerfile across tiers.
#
# We tolerate a missing source tree for air-gapped recovery reboots: the
# router service stays in compose either way, and bootstrap's
# `docker compose up` will surface a build failure loudly. deploy-client.sh
# re-runs compose on every deploy and so will recover once the repo appears.
LLM_ROUTER_SRC="${LLM_ROUTER_SRC:-/opt/newcoworker-repo/vps/llm-router}"
LLM_ROUTER_DEST="/opt/rowboat/llm-router"
if [[ -d "${LLM_ROUTER_SRC}" ]]; then
  mkdir -p "${LLM_ROUTER_DEST}"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete \
      --exclude "node_modules" \
      "${LLM_ROUTER_SRC}/" "${LLM_ROUTER_DEST}/"
  else
    cp -R "${LLM_ROUTER_SRC}/." "${LLM_ROUTER_DEST}/"
  fi
  log "llm-router source staged at ${LLM_ROUTER_DEST}"
else
  log "WARN: llm-router source not found at ${LLM_ROUTER_SRC}; compose build will fail until repo is staged"
fi

# Hardware-aware Rowboat docker-compose
#
# Build context note: upstream Rowboat keeps the server Dockerfile under
# apps/rowboat/Dockerfile, NOT at the repo root. Pointing `context:` at the
# repo root, as we did before late-2025, fails with `failed to read
# dockerfile: open Dockerfile: no such file or directory`. Because
# `docker compose up --build` is wrapped in `|| true` (preserving the rest
# of bootstrap on a partial Rowboat failure), that error was silently
# swallowed and chat was permanently broken. apps/rowboat is the correct
# context for both `rowboat` and `jobs-worker`.
if [[ "$VPS_SIZE" == "kvm1" || "$VPS_SIZE" == "kvm2" ]]; then
  # KVM 1 / KVM 2: slim stack, no qdrant, constrained mongo, no rag-worker.
  # On KVM 1 the llm-router's OLLAMA_URL points at nothing (no host Ollama);
  # that's fine, no seeded agent routes a local tag there, gemini-* traffic
  # goes straight to Google.
  cat > /opt/rowboat/docker-compose.yml <<'REOF'
services:
  rowboat:
    build:
      context: /opt/rowboat/src/apps/rowboat
      dockerfile: Dockerfile
    container_name: rowboat
    restart: always
    env_file: /opt/rowboat/.env
    extra_hosts:
      - "host.docker.internal:host-gateway"
    ports:
      - "127.0.0.1:3000:3000"
    volumes:
      - /opt/rowboat/vault:/vault:ro
      - /opt/rowboat/memory:/memory
    mem_limit: 1536m
    depends_on:
      - llm-router
      - mongo
      - redis

  llm-router:
    build:
      context: /opt/rowboat/llm-router
    container_name: llm-router
    restart: always
    env_file: /opt/rowboat/.env
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      # Ollama runs on the host via systemd; route traffic back out through
      # the docker host-gateway so the container can reach 127.0.0.1:11434.
      OLLAMA_URL: http://host.docker.internal:11434
      LLM_ROUTER_PORT: 11435
    ports:
      - "127.0.0.1:11435:11435"
    mem_limit: 128m

  mongo:
    image: mongo:7
    container_name: rowboat-mongo
    restart: always
    volumes:
      - rowboat_mongo:/data/db
    mem_limit: 400m

  redis:
    image: redis:7-alpine
    container_name: rowboat-redis
    restart: always
    mem_limit: 100m

# Ollama: host systemd only (§4). Rowboat routes LLM traffic through the
# llm-router sidecar (PROVIDER_BASE_URL=http://llm-router:11435/v1) which
# forwards llama*/qwen* to Ollama and gemini-* to Google.

volumes:
  rowboat_mongo:
REOF
else
  # KVM 8: full stack with qdrant for RAG
  cat > /opt/rowboat/docker-compose.yml <<'REOF'
services:
  rowboat:
    build:
      context: /opt/rowboat/src/apps/rowboat
      dockerfile: Dockerfile
    container_name: rowboat
    restart: always
    env_file: /opt/rowboat/.env
    extra_hosts:
      - "host.docker.internal:host-gateway"
    ports:
      - "127.0.0.1:3000:3000"
    volumes:
      - /opt/rowboat/vault:/vault:ro
      - /opt/rowboat/memory:/memory
    depends_on:
      - llm-router
      - mongo
      - redis

  llm-router:
    build:
      context: /opt/rowboat/llm-router
    container_name: llm-router
    restart: always
    env_file: /opt/rowboat/.env
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      OLLAMA_URL: http://host.docker.internal:11434
      LLM_ROUTER_PORT: 11435
    ports:
      - "127.0.0.1:11435:11435"

  jobs-worker:
    build:
      # Same fork pin + apps/rowboat context as `rowboat`, but with
      # scripts.Dockerfile (the upstream pin ships a separate dockerfile for
      # background jobs that includes node-cron + the worker entry script).
      # Pointing this at the bare `Dockerfile` would build the web app and
      # then no-op on `npm run jobs-worker`.
      context: /opt/rowboat/src/apps/rowboat
      dockerfile: scripts.Dockerfile
    container_name: rowboat-jobs
    restart: always
    env_file: /opt/rowboat/.env
    extra_hosts:
      - "host.docker.internal:host-gateway"
    depends_on:
      - mongo
      - redis
      - qdrant
    command: ["npm", "run", "jobs-worker"]

  mongo:
    image: mongo:7
    container_name: rowboat-mongo
    restart: always
    volumes:
      - rowboat_mongo:/data/db

  redis:
    image: redis:7-alpine
    container_name: rowboat-redis
    restart: always

  qdrant:
    image: qdrant/qdrant:latest
    container_name: rowboat-qdrant
    restart: always
    volumes:
      - rowboat_qdrant:/qdrant/storage

# Ollama: host systemd only (§4). Rowboat / jobs-worker route LLM traffic
# through the llm-router sidecar (PROVIDER_BASE_URL=http://llm-router:11435/v1).

volumes:
  rowboat_mongo:
  rowboat_qdrant:
REOF
fi

docker compose -f /opt/rowboat/docker-compose.yml up --build -d --remove-orphans || true
log "Rowboat stack deployed."

# ------------------------------------------------------------------
# 7. cloudflared (Cloudflare Tunnel)
# ------------------------------------------------------------------
log "Installing cloudflared..."
CF_URL="https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64.deb"
wget -q "$CF_URL" -O /tmp/cloudflared.deb
# apt-get (with the lock-timeout opts), NOT raw `dpkg -i`: dpkg does not honor
# DPkg::Lock::Timeout, so a re-run racing unattended-upgrades for the dpkg
# lock exits 2 and kills the bootstrap under `set -euo pipefail`.
apt-get "${APT_LOCK_OPTS[@]}" install -y /tmp/cloudflared.deb
rm /tmp/cloudflared.deb

log "cloudflared installed (tunnel credentials required via deploy-client.sh)."

# ------------------------------------------------------------------
# 7b. Stage newCoworker repo for voice-bridge source sync
#
# `deploy-client.sh` reads the voice-bridge source from
# ${VOICE_BRIDGE_SRC:-/opt/newcoworker-repo/vps/voice-bridge} on every deploy
# (see §6 of that script). Clone a shallow copy here so the first deploy for
# this VPS has a source to rsync from. Operators can override the default
# path by exporting VOICE_BRIDGE_SRC from the orchestrator, but the 90% case
# is "the repo checked out at the canonical path" and we handle it here.
#
# Overridable via env for forks / private mirrors:
#   NEWCOWORKER_REPO_URL, git URL (default: the private newCoworker repo) // pragma: allowlist secret
#   NEWCOWORKER_REPO_REF, branch/tag/sha to check out (default: main)
#   NEWCOWORKER_REPO_PATH, filesystem destination (default: /opt/newcoworker-repo)
# ------------------------------------------------------------------
NEWCOWORKER_REPO_URL="${NEWCOWORKER_REPO_URL:-https://github.com/newcoworker/newCoworker.git}"
NEWCOWORKER_REPO_REF="${NEWCOWORKER_REPO_REF:-main}"
NEWCOWORKER_REPO_PATH="${NEWCOWORKER_REPO_PATH:-/opt/newcoworker-repo}"

log "Staging newCoworker repo at ${NEWCOWORKER_REPO_PATH} (ref=${NEWCOWORKER_REPO_REF})..."
mkdir -p "$(dirname "${NEWCOWORKER_REPO_PATH}")"
if [[ -d "${NEWCOWORKER_REPO_PATH}/.git" ]]; then
  # Idempotent re-bootstrap: fast-forward the existing checkout instead of
  # re-cloning. This keeps any local hooks and avoids re-downloading the pack.
  git -C "${NEWCOWORKER_REPO_PATH}" fetch --depth=1 origin "${NEWCOWORKER_REPO_REF}" || true
  git -C "${NEWCOWORKER_REPO_PATH}" checkout -B "${NEWCOWORKER_REPO_REF}" \
      "origin/${NEWCOWORKER_REPO_REF}" || true
else
  # `--depth=1 --branch` is much faster and avoids ~100 MB of history we never
  # need on a VPS. The repo is private. The slim post-install loader clones it
  # with a one-shot askpass credential before this script runs, so this branch
  # is only a missing checkout. A failure here warns and continues. Do not put
  # a token in this URL: the loader already treats a failed clone as fatal.
  git clone --depth=1 --branch "${NEWCOWORKER_REPO_REF}" \
    "${NEWCOWORKER_REPO_URL}" "${NEWCOWORKER_REPO_PATH}" || \
    log "WARN: git clone ${NEWCOWORKER_REPO_URL} failed; voice-bridge source will be missing until deploy-client.sh re-syncs."
fi

# ------------------------------------------------------------------
# 8. Heartbeat cron
# ------------------------------------------------------------------
log "Setting up heartbeat cron..."
mkdir -p /opt/newcoworker/scripts
cp /opt/rowboat/crontab /opt/newcoworker/scripts/ 2>/dev/null || true
# Install the heartbeat script the cron line below targets. Historically
# this was missing (only the crontab file was copied), so the monitor
# silently never ran on fresh boxes until the first deploy-client run,
# which ALSO didn't install it before Jul 2026. deploy-client.sh now
# refreshes it on every deploy; this bootstrap copy covers the window
# between first boot and the first deploy.
if [[ -f "${NEWCOWORKER_REPO_PATH:-/opt/newcoworker-repo}/vps/scripts/heartbeat.sh" ]]; then
  install -m 0755 "${NEWCOWORKER_REPO_PATH:-/opt/newcoworker-repo}/vps/scripts/heartbeat.sh" \
    /opt/newcoworker/scripts/heartbeat.sh
fi

(crontab -l 2>/dev/null || echo "") | \
  grep -v heartbeat | \
  { cat; echo "*/2 * * * * /opt/newcoworker/scripts/heartbeat.sh >> /var/log/heartbeat.log 2>&1"; } | \
  crontab -

if [[ -f "$(dirname "$0")/ensure-box-telemetry.sh" ]]; then
  bash "$(dirname "$0")/ensure-box-telemetry.sh" || log "WARN: box telemetry install failed"
fi

log "=== Bootstrap complete. Tier=${TIER}, VPS size=${VPS_SIZE}. Reboot recommended. ==="
