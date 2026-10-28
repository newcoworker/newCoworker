// Tests for lib/telnyx.mjs (Telnyx send seam).
// Run: node --test lib/telnyx.test.mjs  (from vps/scheduled-sms-worker/)
// Zero dependencies: node:test + node:assert only. Telnyx is stubbed with a
// fake fetch; no real API calls are made.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  toTelnyxIdempotencyKey,
  TELNYX_IDEMPOTENCY_KEY_PATTERN,
  sendTelnyxSms,
} from './telnyx.mjs';

test('toTelnyxIdempotencyKey: colons and plus become dashes, stable across retries', () => {
  const key = toTelnyxIdempotencyKey('scheduled_sms:11111111-2222-3333-4444-555555555555');
  assert.match(key, TELNYX_IDEMPOTENCY_KEY_PATTERN);
  assert.equal(key, toTelnyxIdempotencyKey('scheduled_sms:11111111-2222-3333-4444-555555555555'));
  assert.equal(key, 'scheduled_sms-11111111-2222-3333-4444-555555555555');
});

test('toTelnyxIdempotencyKey: empty input omits the header', () => {
  assert.equal(toTelnyxIdempotencyKey(null), undefined);
  assert.equal(toTelnyxIdempotencyKey(undefined), undefined);
  assert.equal(toTelnyxIdempotencyKey('   '), undefined);
});

test('toTelnyxIdempotencyKey: overlong keys truncate to 255', () => {
  const key = toTelnyxIdempotencyKey('x'.repeat(300));
  assert.equal(key.length, 255);
  assert.match(key, TELNYX_IDEMPOTENCY_KEY_PATTERN);
});

test('sendTelnyxSms: posts the right payload, omits from when empty', async () => {
  let seen;
  const fakeFetch = async (url, opts) => {
    seen = { url, opts, body: JSON.parse(opts.body) };
    return { ok: true, status: 200, text: async () => '{"data":{"id":"msg_123"}}' };
  };
  const res = await sendTelnyxSms({
    apiKey: 'KEY_test',
    messagingProfileId: 'profile_123',
    fromE164: '',
    toE164: '+16025551234',
    text: 'Hello',
    idempotencyKey: 'scheduled_sms:abc',
    fetchImpl: fakeFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.channel, 'sms');
  assert.equal(seen.url, 'https://api.telnyx.com/v2/messages');
  assert.equal(seen.body.messaging_profile_id, 'profile_123');
  assert.equal(seen.body.text, 'Hello');
  assert.deepEqual(seen.body.to, [{ type: 'sms', address: '+16025551234' }]);
  assert.equal('from' in seen.body, false); // empty from omitted, pool picks
  assert.equal(seen.opts.headers['Idempotency-Key'], 'scheduled_sms-abc');
  assert.equal(seen.opts.headers.Authorization, 'Bearer KEY_test');
});

test('sendTelnyxSms: includes from when a dedicated number is configured', async () => {
  let seen;
  const fakeFetch = async (_url, opts) => {
    seen = JSON.parse(opts.body);
    return { ok: true, status: 200, text: async () => '{"data":{"id":"msg_1"}}' };
  };
  await sendTelnyxSms({
    apiKey: 'KEY_test',
    messagingProfileId: 'profile_123',
    fromE164: '+16025559999',
    toE164: '+16025551234',
    text: 'Hello',
    fetchImpl: fakeFetch,
  });
  assert.deepEqual(seen.from, { type: 'sms', address: '+16025559999' });
});

test('sendTelnyxSms: non-2xx surfaces ok=false for the caller to release the slot', async () => {
  const fakeFetch = async () => ({
    ok: false,
    status: 400,
    text: async () => '{"errors":[{"code":"10015"}]}',
  });
  const res = await sendTelnyxSms({
    apiKey: 'KEY_test',
    messagingProfileId: 'profile_123',
    toE164: '+16025551234',
    text: 'Hello',
    fetchImpl: fakeFetch,
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 400);
});

test('sendTelnyxSms: missing key or profile throws before any HTTP call', async () => {
  await assert.rejects(
    sendTelnyxSms({ apiKey: '', messagingProfileId: 'p', toE164: '+1', text: 'x' }),
    /missing apiKey/,
  );
  await assert.rejects(
    sendTelnyxSms({ apiKey: 'k', messagingProfileId: '', toE164: '+1', text: 'x' }),
    /missing messagingProfileId/,
  );
});
