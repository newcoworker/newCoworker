/**
 * Bearer for app POSTs to the `notifications` Edge function.
 *
 * The function accepts the Edge project's service-role key or
 * `NOTIFICATIONS_WEBHOOK_TOKEN`. Vercel prod's `SUPABASE_SERVICE_ROLE_KEY`
 * is a different secret, so sending it as the bearer is a 401. Prefer the
 * webhook token when it is set to a trimmed, non-empty string. Otherwise
 * fall back to the service-role key (local and preview, where the two match).
 */
export function notificationsWebhookBearer(): string {
  const webhook = process.env.NOTIFICATIONS_WEBHOOK_TOKEN?.trim() ?? "";
  if (webhook) return webhook;
  return process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
}
