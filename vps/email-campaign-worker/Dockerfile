# Per-tenant email campaign sender worker.
#
# Runs on each business's VPS and sends ONLY that business's email campaigns.
# This replaces the central per-minute email-campaign-sweep (pg_cron -> Edge
# -> /api/internal/email-campaign-sweep -> src/lib/campaigns/send.ts) for
# tenants that have migrated to VPS workers, eliminating the shared sweep
# where one tenant's large campaign (50 sends per campaign per pass, up to
# 20 campaigns per pass, all businesses) could delay another tenant's
# campaign sends.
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
# The container talks only to Supabase (HTTPS) and Resend (HTTPS).
# It does not need root.
USER node

# No ports exposed: this is a background worker, not a server. Health is
# reported via heartbeat rows in Supabase (see worker.mjs), not HTTP.
CMD ["node", "worker.mjs"]
