// Tests for lib/dispatch.mjs (ported pure helpers).
// Run: node --test lib/dispatch.test.mjs  (from vps/scheduled-sms-worker/)
// Zero dependencies: node:test + node:assert only.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  scheduledSmsTierAllowed,
  gsmSafeSmsText,
  dispatchBody,
  smsSegmentCount,
  smsTextUnits,
  smsDestinationCountry,
  smsDestinationMultiplier,
  SMS_DESTINATION_DENYLIST,
  scheduledSmsUnits,
} from './dispatch.mjs';

test('tier gate: only standard and enterprise may send scheduled SMS, except a held MCP text on Starter', () => {
  assert.equal(scheduledSmsTierAllowed('standard'), true);
  assert.equal(scheduledSmsTierAllowed('enterprise'), true);
  assert.equal(scheduledSmsTierAllowed('starter'), false);
  assert.equal(scheduledSmsTierAllowed(null), false);
  assert.equal(scheduledSmsTierAllowed(undefined), false);
  // A held MCP text is a deferral of a send the owner already asked for,
  // not the Standard queue-for-later perk, so it still dispatches on Starter.
  assert.equal(scheduledSmsTierAllowed('starter', 'mcp'), true);
  assert.equal(scheduledSmsTierAllowed('standard', 'mcp'), true);
  assert.equal(scheduledSmsTierAllowed('enterprise', 'mcp'), true);
  assert.equal(scheduledSmsTierAllowed(null, 'mcp'), false);
  assert.equal(scheduledSmsTierAllowed(undefined, 'mcp'), false);
  // Every other creator still fails on Starter.
  assert.equal(scheduledSmsTierAllowed('starter', 'owner'), false);
  assert.equal(scheduledSmsTierAllowed('starter', 'sms_coworker'), false);
  assert.equal(scheduledSmsTierAllowed('starter', 'warm_call_followup'), false);
});

test('gsmSafeSmsText: smart punctuation normalizes to ASCII', () => {
  assert.equal(gsmSafeSmsText('\u2018quoted\u2019'), "'quoted'");
  assert.equal(gsmSafeSmsText('\u201Cdouble\u201D'), '"double"');
  assert.equal(gsmSafeSmsText('a\u2014b'), 'a-b');
  assert.equal(gsmSafeSmsText('wait\u2026'), 'wait...');
  // U+202F (narrow no-break space before AM/PM from Intl) becomes a space.
  assert.equal(gsmSafeSmsText('10\u202FAM'), '10 AM');
  // Plain ASCII passes through untouched.
  assert.equal(gsmSafeSmsText('Hello, plain text.'), 'Hello, plain text.');
});

test('gsmSafeSmsText: short emoji messages keep emoji (UCS-2 deliverable)', () => {
  const body = 'Reminder tomorrow 😊';
  assert.equal(gsmSafeSmsText(body), body);
});

test('gsmSafeSmsText: long non-ASCII messages strip symbols to stay sendable', () => {
  const long = `x`.repeat(700) + ' 😊';
  const out = gsmSafeSmsText(long);
  assert.equal(/[^\x00-\x7F]/.test(out), false);
  assert.ok(out.length <= 1500);
});

test('dispatchBody: coworker and warm-call bodies get GSM-normalized, owner bodies verbatim', () => {
  const curly = 'It\u2019s time';
  assert.equal(dispatchBody({ body: curly, created_by: 'sms_coworker' }), "It's time");
  assert.equal(dispatchBody({ body: curly, created_by: 'warm_call_followup' }), "It's time");
  // A held MCP text is model-written too, so it gets the same pass.
  assert.equal(dispatchBody({ body: curly, created_by: 'mcp' }), "It's time");
  assert.equal(dispatchBody({ body: curly, created_by: 'owner' }), curly);
  assert.equal(dispatchBody({ body: curly, created_by: null }), curly);
});

test('smsSegmentCount: GSM 160/153, UCS-2 70/67', () => {
  assert.equal(smsSegmentCount(''), 0);
  assert.equal(smsSegmentCount('x'.repeat(160)), 1);
  assert.equal(smsSegmentCount('x'.repeat(161)), 2);
  assert.equal(smsSegmentCount('x'.repeat(153 * 2)), 2);
  // One non-ASCII char forces UCS-2 for the whole message.
  assert.equal(smsSegmentCount('x'.repeat(70) + 'é'), 2);
  assert.equal(smsSegmentCount('é'.repeat(70)), 1);
});

test('smsTextUnits: parts for SMS, flat 2.2 for MMS', () => {
  assert.equal(smsTextUnits('short'), 1);
  assert.equal(smsTextUnits('x'.repeat(161)), 2);
  assert.equal(smsTextUnits('caption', { mediaCount: 1 }), 2.2);
});

test('smsDestinationCountry: longest-prefix match, null for unknown', () => {
  assert.equal(smsDestinationCountry('+16025551234'), 'US');
  assert.equal(smsDestinationCountry('+442071234567'), 'GB');
  assert.equal(smsDestinationCountry('+12425551234'), 'BS'); // 1242 beats 1
  assert.equal(smsDestinationCountry('+881123456789'), null); // satellite: no entry
  assert.equal(smsDestinationCountry('not a number'), null);
  assert.equal(smsDestinationCountry(null), null);
});

test('smsDestinationMultiplier: above-floor countries, 1 otherwise', () => {
  assert.equal(smsDestinationMultiplier('GB'), 6.3);
  assert.equal(smsDestinationMultiplier('DK'), 18.3);
  assert.equal(smsDestinationMultiplier('US'), 1);
  assert.equal(smsDestinationMultiplier(null), 1);
});

test('denylist: embargo / toll-fraud destinations refused at reserve', () => {
  for (const iso of ['CU', 'KP', 'SO', 'SL', 'GN', 'GW', 'ST']) {
    assert.ok(SMS_DESTINATION_DENYLIST.has(iso), iso);
  }
  assert.equal(SMS_DESTINATION_DENYLIST.has('US'), false);
});

test('scheduledSmsUnits: metered value matches the central sweep formula', () => {
  // Owner US text, 1 segment: 1 * 1 = 1.
  assert.equal(scheduledSmsUnits({ body: 'hi', to_e164: '+16025551234', created_by: 'owner' }), 1);
  // Coworker GB text with a curly apostrophe: normalized to GSM, 1 segment * 6.3.
  assert.equal(
    scheduledSmsUnits({ body: 'It\u2019s time', to_e164: '+442071234567', created_by: 'sms_coworker' }),
    6.3,
  );
  // Long US text: 2 segments * 1.
  assert.equal(
    scheduledSmsUnits({ body: 'x'.repeat(200), to_e164: '+16025551234', created_by: 'owner' }),
    2,
  );
});
