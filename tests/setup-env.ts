/**
 * Unit-test environment guard.
 *
 * The repo's routine ops workflow is `set -a; source .env; set +a`, which
 * exports PRODUCTION credentials into the shell. Any `npm test` run from
 * such a shell would hand those live secrets to code under test, which is
 * exactly how the suite once sent real Resend verification emails to the
 * Stripe-fixture address paid@example.com on every run.
 *
 * CI runs the unit suite with none of these variables set, so the suite is
 * env-independent by contract: tests that need a key fake one in their own
 * `beforeEach`. Deleting the live values here makes a local run behave like
 * CI and guarantees no unit test can ever reach a real external service
 * with real credentials, regardless of the invoking shell.
 *
 * Scope: this file is registered via `setupFiles` in vitest.config.ts ONLY.
 * The integration and live-smoke configs (vitest.integration*.config.ts,
 * vitest.gemini-live.config.ts) intentionally keep their environment: they
 * exist to talk to real services.
 */

const LIVE_CREDENTIAL_ENV_VARS = [
  // Email (Resend)
  "RESEND_API_KEY",
  "EMAIL_INBOUND_SECRET",
  "EMAIL_VERIFICATION_TOKEN_SECRET",
  // Stripe
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  // Supabase
  "SUPABASE_SERVICE_ROLE_KEY",
  // Telnyx
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  // Google / Gemini
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "JINA_API_KEY",
  // Web Push (VAPID). The private key signs every push; a test that reaches a
  // real send path must not be able to pick it up from a developer's shell.
  "VAPID_PRIVATE_KEY",
  // GitHub (weekly blog digest, and the fresh-box clone credential)
  "GITHUB_DIGEST_REPO",
  "GITHUB_DIGEST_TOKEN",
  "NEWCOWORKER_REPO_READ_TOKEN", // pragma: allowlist secret
  // VPS providers
  "HOSTINGER_API_TOKEN",
  "OVH_APP_KEY",
  "OVH_APP_SECRET",
  "OVH_CONSUMER_KEY",
  // Cloudflare
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_TUNNEL_TOKEN",
  // Rowboat / platform-internal bearers
  "ROWBOAT_GATEWAY_TOKEN",
  "ROWBOAT_VPS_CHAT_BEARER",
  "INTERNAL_CRON_SECRET",
  "NOTIFICATIONS_WEBHOOK_TOKEN",
  "PROVISIONING_PROGRESS_TOKEN",
  "AIFLOW_RENDER_TOKEN",
  "STREAM_URL_SIGNING_SECRET",
  "INTEGRATIONS_ENCRYPTION_KEY",
  // App-layer secret envelope (flips encrypt-vs-plaintext code paths)
  "SECRETS_ENCRYPTION_KEY",
  // Workspace OAuth / third-party apps
  "MICROSOFT_CLIENT_ID",
  "MICROSOFT_CLIENT_SECRET",
  "SLACK_CLIENT_SECRET",
  // Webhook HMAC key: without this the Slack webhook suite would run against
  // the real Signing Secret for anyone with a sourced .env.
  "SLACK_SIGNING_SECRET",
  // App Manifest API pair (scripts only, never runtime).
  "SLACK_APP_ACCESS_TOKEN",
  "SLACK_APP_REFRESH_TOKEN",
  // Teams bot (Bot Connector), distinct from MICROSOFT_CLIENT_* above. The
  // tenant id is not a secret, but it steers the token endpoint, so leaving
  // it set would let a local run take a different branch from CI.
  "MICROSOFT_APP_ID",
  "MICROSOFT_APP_SECRET",
  "MICROSOFT_APP_TENANT_ID",
  // Google Chat app: the service-account key signs our outbound calls, and
  // the audience is checked on every inbound webhook token.
  "GOOGLE_CHAT_SERVICE_ACCOUNT_KEY",
  "GOOGLE_CHAT_AUDIENCE",
  // Clinic sheet reader. A sourced .env holds the real robot key.
  "CLINIC_SHEETS_SA_KEY_JSON",
  // Clinic sheet push. A sourced .env would make unit tests compare against
  // the real shared secret.
  "CLINIC_SHEET_WEBHOOK_SECRET",
  // First-party Google Workspace OAuth. Shares one client with Supabase
  // "Log in with Google", so a sourced .env holds the REAL verified client:
  // without stripping, any suite touching the authorize URL or a token
  // exchange would run against production credentials.
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "ZOOM_CLIENT_ID",
  "ZOOM_CLIENT_SECRET",
  "CAL_CO_CLIENT_ID",
  "CAL_CO_CLIENT_SECRET",
  // Webhook HMAC key: without this the webhook suite would run against the
  // real Secret Token for anyone with a sourced .env.
  "ZOOM_SECRET_TOKEN",
  // Development Marketplace client, live only while an update is in review.
  "ZOOM_DEV_CLIENT_ID",
  "ZOOM_DEV_CLIENT_SECRET",
  "ZOOM_DEV_SECRET_TOKEN",
  "ZOOM_DEV_OAUTH_BUSINESS_IDS",
  // Admin
  "ADMIN_PASSWORD",
  // Not credentials, but sourced-.env values that flip env-dependent
  // branches (`?? default` arms) and make a local run diverge from CI.
  "NEXT_PUBLIC_APP_URL",
  "GEMINI_SUMMARY_MODEL",
  "GEMINI_ROWBOAT_MODEL"
] as const;

for (const name of LIVE_CREDENTIAL_ENV_VARS) {
  delete process.env[name];
}

// Fresh-box bootstrap refuses to emit a clone script unless a GitHub read
// token is set. Unit tests build that script on the purchase and SSH paths.
// This fixture is not a credential. A test that needs the missing-token
// throw stubs the variable to an empty string.
process.env.NEWCOWORKER_REPO_READ_TOKEN = "test_repo_read_token"; // pragma: allowlist secret
