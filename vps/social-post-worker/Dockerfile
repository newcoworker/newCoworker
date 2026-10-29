# Per-tenant social post worker.
#
# Runs on each business's VPS and publishes ONLY that business's scheduled
# Instagram/Facebook posts. This replaces the central per-minute
# social-post-sweep (Supabase Edge Function -> Next.js internal route ->
# processSocialPostSweep in src/lib/social/publish.ts) for tenants that
# have migrated to VPS workers, eliminating the shared queue where one
# tenant's bulk scheduled posts could delay another tenant's posts.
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
# The container talks only to Supabase (HTTPS) and the Meta Graph API
# (HTTPS). It does not need root.
USER node

# No ports exposed: this is a background worker, not a server. Health is
# reported via heartbeat rows in Supabase (see worker.mjs), not HTTP.
CMD ["node", "worker.mjs"]
