# Per-tenant AiFlow run worker.
#
# Runs on each business's VPS and processes ONLY that business's AiFlow runs.
# This replaces the central Supabase Edge Function (ai-flow-worker) for tenants
# that have migrated to VPS workers, eliminating the shared queue where one
# tenant's bulk campaign (e.g., Brett's 671-run BA Fitness backlog, Oct 28 2026)
# could starve other tenants' runs.
#
# Node 24: matches the repo-wide Node 24 runtime (CI + Vercel) and the
# chat-worker service. @supabase/supabase-js >= 2.108 requires Node >= 22.
FROM node:24-alpine

WORKDIR /app

# Install deps in a layer that only invalidates when package*.json changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY worker.mjs ./

# Run as the unprivileged `node` user that comes with the base image.
# The container talks only to Supabase (HTTPS) and, for browse steps, the
# tenant's aiflow-render sidecar over the Docker network. It does not need root.
USER node

# No ports exposed: this is a background worker, not a server. Health is
# reported via heartbeat rows in Supabase (see worker.mjs), not HTTP.
CMD ["node", "worker.mjs"]
