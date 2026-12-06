/**
 * Bearer auth for POST /api/internal/usage-pack-auto-reload-now from the
 * voice bridge only.
 *
 * The bridge retries one SMS pack purchase when a send hits the monthly
 * cap, the same retry the Edge senders do. Those senders present
 * INTERNAL_CRON_SECRET, which also opens every other internal route. That
 * secret does not belong on a customer VPS. This token is checked only by
 * that one route, so a bridge that is copied cannot call the rest of
 * /api/internal. Rotate it by changing the Vercel value and the value the
 * full client deploy writes into /opt/voice-bridge/.env. The two must match.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export function assertVoiceBridgeSmsReloadAuth(request: Request): boolean {
  const secret = (process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET ?? "").trim();
  if (!secret) return false;

  const raw = request.headers.get("authorization");
  if (!raw) return false;
  const token = raw.replace(/^Bearer\s+/i, "").trim();
  /* v8 ignore next -- Fetch Headers normalize whitespace-only authorization values before this guard. */
  if (!token) return false;

  // Both operands are 32-byte SHA-256 digests, so timingSafeEqual's
  // equal-length precondition always holds and it can never throw here.
  const digestToken = createHash("sha256").update(token, "utf8").digest();
  const digestSecret = createHash("sha256").update(secret, "utf8").digest();
  return timingSafeEqual(digestToken, digestSecret);
}
