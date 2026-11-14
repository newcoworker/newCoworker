/**
 * Strip platform secrets out of a job log before it is stored or returned.
 *
 * The operator's own command output is the point of vps-exec (they may grep
 * a box env on purpose). What must never reach the browser is a credential
 * this process holds: service role, Hostinger, cron bearer, and the rest.
 * PEM blocks are removed too, so an SSH private key cannot ride back in a
 * traceback.
 */

const SECRET_ENV_KEYS = [
  "SUPABASE_SERVICE_ROLE_KEY",
  "HOSTINGER_API_TOKEN",
  "INTERNAL_CRON_SECRET",
  "TELNYX_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_API_KEY_TENANTS",
  "STREAM_URL_SIGNING_SECRET",
  "NOTIFICATIONS_WEBHOOK_TOKEN",
  "AIFLOW_RENDER_TOKEN",
  "VOICE_BRIDGE_SMS_RELOAD_SECRET",
  "PROVISIONING_PROGRESS_TOKEN",
  "RESIDENCY_BACKUP_PASSPHRASE",
  "CLOUDFLARE_TUNNEL_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "ROWBOAT_GATEWAY_TOKEN",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET"
] as const;

const PEM_RE = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;

/** Ignore short values so a flag like "true" is not scrubbed out of the log. */
export function secretValuesFromEnv(env: NodeJS.ProcessEnv): string[] {
  const values: string[] = [];
  for (const key of SECRET_ENV_KEYS) {
    const value = (env[key] ?? "").trim();
    if (value.length >= 12) values.push(value);
  }
  return values;
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text.replace(PEM_RE, "[redacted]");
  const sorted = [...secrets].filter((secret) => secret.length >= 12).sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (!out.includes(secret)) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}
