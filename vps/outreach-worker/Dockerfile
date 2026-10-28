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
# Node 24: matches the repo-wide Node 24 runtime (CI + Vercel) and the
# chat-worker / aiflow-worker services. @supabase/supabase-js >= 2.108
# requires Node >= 22.
FROM node:24-alpine

WORKDIR /app

# Install deps in a layer that only invalidates when package*.json changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY worker.mjs ./

# Run as the unprivileged `node` user that comes with the base image.
# The container talks only to Supabase (HTTPS), the Places API, Gemini,
# and the tenant's mailbox provider (HTTPS). It does not need root.
USER node

# No ports exposed: this is a background worker, not a server. Health is
# reported via heartbeat rows in Supabase (see worker.mjs), not HTTP.
CMD ["node", "worker.mjs"]
