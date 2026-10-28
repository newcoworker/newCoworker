# Per-tenant coworker reply worker.
#
# Runs on each business's VPS and processes ONLY that business's coworker
# reply jobs. This replaces the central coworker-jobs-sweep / coworker-worker
# path for tenants that have migrated to VPS workers, eliminating the shared
# queue where one tenant's busy channel (e.g., a Slack workspace flood) could
# delay replies for every other tenant.
#
# Chat replies are latency-sensitive (a delayed reply loses a customer), so
# this worker polls tighter than the AiFlow worker and the fallback thresholds
# are shorter. See README.md for the full design.
#
# Node 24: matches the repo-wide Node 24 runtime (CI + Vercel) and the
# aiflow-worker / chat-worker services. @supabase/supabase-js >= 2.108
# requires Node >= 22.
FROM node:24-alpine

WORKDIR /app

# Install deps in a layer that only invalidates when package*.json changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY worker.mjs ./

# Run as the unprivileged `node` user that comes with the base image.
# The container talks only to Supabase (HTTPS) and provider APIs (Slack,
# Telegram, etc. via the channel adapters). It does not need root.
USER node

# No ports exposed: this is a background worker, not a server. Health is
# reported via heartbeat rows in Supabase (see worker.mjs), not HTTP.
CMD ["node", "worker.mjs"]
