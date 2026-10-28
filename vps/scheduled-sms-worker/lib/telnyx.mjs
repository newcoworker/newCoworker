// Minimal Telnyx send seam for the per-tenant VPS scheduled-SMS worker.
//
// Ported from supabase/functions/_shared/telnyx_sms_compliance.ts
// (telnyxSendSms) and telnyx_idempotency_key.ts. This is the HTTP boundary
// only: one text to one recipient, with the idempotency key encoded to the
// Telnyx-allowed charset so stale-claim retries dedupe instead of
// double-texting the customer.
//
// Deliberately OUT of scope for this foundation (Phase 2):
//   - RCS-first sends (resolveRcsAgentId + POST /v2/messages/rcs with SMS
//     fallback). The central sweep sends RCS-first when the tenant has an
//     approved RCS agent id and the send is a single-recipient, no-media
//     text with a concrete fromE164. The VPS worker must add this before
//     the HQ pilot or RCS tenants silently downgrade to SMS.
//   - Group MMS (toE164 array) and mediaUrls. Scheduled SMS rows are
//     single-recipient texts today; MMS arrives via the media path.
//   - International gateway from-number resolution (alpha sender).
//   - Telnyx error classification (permanent vs retryable, 40302
//     "Message too large", 400 code 10015). Phase 2 ports
//     telnyx_permanent_failure.ts so failed rows fail fast instead of
//     retrying a send Telnyx will never accept.

/** Telnyx max length for `Idempotency-Key`. */
export const TELNYX_IDEMPOTENCY_KEY_MAX = 255;

/** Allowed charset after encoding: letters, numbers, hyphen, underscore. */
export const TELNYX_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,255}$/;

/**
 * Encode a caller logical key into a Telnyx-accepted `Idempotency-Key`.
 * Empty / whitespace-only input omits the header (returns undefined).
 * The mapping is deterministic: retries of the same logical send reuse
 * the same encoded value.
 *
 * Logical keys may contain colons or E.164 `+` (scheduled sends use
 * `scheduled_sms:<id>`). Telnyx allows only `[A-Za-z0-9_-]{1,255}` and
 * 400s code 10015 otherwise.
 */
export function toTelnyxIdempotencyKey(raw) {
  if (raw == null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, TELNYX_IDEMPOTENCY_KEY_MAX);
}

/** Telnyx REST base. Overridable ONLY so tests can point sends at a local fake. */
export function telnyxApiBase() {
  const raw = process.env.TELNYX_API_BASE;
  return (raw ?? 'https://api.telnyx.com').replace(/\/+$/, '');
}

/**
 * Send one SMS via Telnyx.
 *
 * Returns { ok, status, body, channel: 'sms' }. `ok` is false on any
 * non-2xx response; the caller (Phase 2 dispatchOne) releases the reserved
 * metered slot and marks the row failed. The `from` key is OMITTED when
 * fromE164 is empty/undefined so Telnyx picks a sender from the messaging
 * profile's number pool (sending "" would 400).
 */
export async function sendTelnyxSms(params) {
  const {
    apiKey,
    messagingProfileId,
    fromE164,
    toE164,
    text,
    idempotencyKey,
    fetchImpl = fetch,
  } = params;
  if (!apiKey) throw new Error('telnyx: missing apiKey');
  if (!messagingProfileId) throw new Error('telnyx: missing messagingProfileId');
  if (!toE164) throw new Error('telnyx: missing toE164');

  const payload = {
    messaging_profile_id: messagingProfileId,
    to: [{ type: 'sms', address: toE164 }],
    text,
  };
  // Omit `from` entirely when empty: Telnyx picks from the profile pool.
  if (fromE164) payload.from = { type: 'sms', address: fromE164 };

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
  const encodedKey = toTelnyxIdempotencyKey(idempotencyKey);
  if (encodedKey) headers['Idempotency-Key'] = encodedKey;

  const res = await fetchImpl(`${telnyxApiBase()}/v2/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const body = await res.text();
  return { ok: res.ok, status: res.status, body, channel: 'sms' };
}
