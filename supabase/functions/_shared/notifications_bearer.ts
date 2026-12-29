/**
 * Auth for POSTs to the notifications Edge function.
 *
 * The function accepts the injected service-role key or
 * NOTIFICATIONS_WEBHOOK_TOKEN. After the project moved to the new API
 * keys, the injected SUPABASE_SERVICE_ROLE_KEY is the `sb_secret_...`
 * value. External callers (voice-bridge, older VPS env files) still hold
 * the legacy service_role JWT. REST and Auth admin still accept that JWT,
 * but an exact string compare against the injected secret 401s it. That
 * is why the owner-summary email fallback failed on 2026-12-28.
 *
 * A JWT that does not match the known secrets is accepted only when
 * Auth admin honors it as a service-role credential. The anon key is
 * refused there (403), so a public JWT cannot post alerts.
 */

import { sha256Utf8, timingSafeEqualBytes } from "./cron_auth.ts";

export type NotificationsBearerInput = {
  token: string;
  serviceKey: string;
  secretKey?: string;
  webhookToken: string;
  supabaseUrl: string;
  fetchFn?: typeof fetch;
};

async function tokenMatches(token: string, secret: string): Promise<boolean> {
  if (!secret) return false;
  const [tokenHash, secretHash] = await Promise.all([sha256Utf8(token), sha256Utf8(secret)]);
  return timingSafeEqualBytes(tokenHash, secretHash);
}

function looksLikeJwt(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((part) => part.length > 0);
}

async function jwtIsServiceRole(
  token: string,
  supabaseUrl: string,
  fetchFn: typeof fetch
): Promise<boolean> {
  const base = supabaseUrl.replace(/\/$/, "");
  if (!base) return false;
  try {
    const res = await fetchFn(`${base}/auth/v1/admin/users?page=1&per_page=1`, {
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: token
      }
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function verifyNotificationsBearer(
  input: NotificationsBearerInput
): Promise<boolean> {
  const token = input.token.trim();
  if (!token) return false;

  if (await tokenMatches(token, input.serviceKey.trim())) return true; // pragma: allowlist secret
  if (await tokenMatches(token, (input.secretKey ?? "").trim())) return true; // pragma: allowlist secret
  if (await tokenMatches(token, input.webhookToken.trim())) return true; // pragma: allowlist secret

  if (!looksLikeJwt(token)) return false;
  return jwtIsServiceRole(token, input.supabaseUrl, input.fetchFn ?? fetch);
}
