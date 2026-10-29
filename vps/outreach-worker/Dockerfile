# Per-tenant Outreach (Prospecting) worker.
#
# Runs on each business's VPS and sends prospecting outreach ONLY for that
# business. This replaces the central sweep (pg_cron every 5 min -> Edge
# `outreach-sweep` -> POST /api/internal/outreach-sweep ->
# processOutreachSweep() in src/lib/outreach/sweep.ts) for tenants that have
# migrated to VPS workers, eliminating the shared central pass where one
# tenant's outreach volume could delay another tenant's discovery, drafting,
# sending, or follow-ups.
#
# Per-tenant outreach-worker image. Slim runtime: no app build step, just
# `node worker.mjs` against small ESM scripts. Mirrors vps/chat-worker.
#
# Node 24: matches the repo-wide Node 24 runtime (CI + Vercel) and the
# chat-worker / aiflow-worker services. @supabase/supabase-js >= 2.108
# requires Node >= 22. Keep this >= the engines floor in package.json.
FROM node:24-alpine

WORKDIR /app

# Install deps in a layer that only invalidates when package*.json changes.
# Phase 1 has no runtime dependencies of its own, so this layer is kept so
# later phases (Supabase client) slot in without a Dockerfile change.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Copy worker.mjs to /app (where CMD expects it) and src/ to /app/src
# (where worker.mjs imports ./src/gates.mjs from). These must be separate
# COPY lines: a multi-source COPY into ./src/ would put worker.mjs at
# /app/src/worker.mjs and leave /app/worker.mjs missing, so CMD would fail.
COPY worker.mjs ./
COPY src/ ./src/

# Run as the unprivileged `node` user that comes with the base image.
# The container talks only to Supabase (HTTPS), the Places API, Gemini,
# and the tenant's mailbox provider (HTTPS). It does not need root.
USER node

# No ports exposed: this is a background worker, not a server. Health is
# reported via heartbeat rows in Supabase (see worker.mjs), not HTTP;
# Phase 1 reports health as container running until heartbeats land.
# Worker stays in the foreground, structured-logs to stdout, and is
# orchestrated by docker-compose's `restart: unless-stopped` policy.
# SIGTERM-driven graceful shutdown is implemented in worker.mjs.
CMD ["node", "worker.mjs"]
