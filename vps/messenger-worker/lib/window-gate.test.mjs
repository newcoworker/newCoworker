// Tests for the 24h messaging window gate (lib/window-gate.mjs).
// Run: node --test lib/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { MESSENGER_WINDOW_MS, messengerWindowOpen } from "./window-gate.mjs";

const NOW = new Date("2026-10-28T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

test("window constant is exactly 24 hours", () => {
  assert.equal(MESSENGER_WINDOW_MS, 24 * 60 * 60 * 1000);
});

test("open when the last user message is recent", () => {
  assert.equal(
    messengerWindowOpen({ last_user_message_at: iso(NOW.getTime() - 60 * 1000) }, NOW),
    true
  );
});

test("open at exactly 24h (boundary is <=, matching central)", () => {
  assert.equal(
    messengerWindowOpen({ last_user_message_at: iso(NOW.getTime() - MESSENGER_WINDOW_MS) }, NOW),
    true
  );
});

test("closed 1ms past 24h", () => {
  assert.equal(
    messengerWindowOpen({ last_user_message_at: iso(NOW.getTime() - MESSENGER_WINDOW_MS - 1) }, NOW),
    false
  );
});

test("closed for unparseable dates (fail closed)", () => {
  assert.equal(messengerWindowOpen({ last_user_message_at: "not-a-date" }, NOW), false);
  assert.equal(messengerWindowOpen({ last_user_message_at: "" }, NOW), false);
  assert.equal(messengerWindowOpen({}, NOW), false);
  assert.equal(messengerWindowOpen({ last_user_message_at: null }, NOW), false);
});

test("open for future timestamps (clock-skew behavior preserved)", () => {
  assert.equal(
    messengerWindowOpen({ last_user_message_at: iso(NOW.getTime() + 60 * 1000) }, NOW),
    true
  );
});

test("defaults now to the current time", () => {
  const recent = new Date(Date.now() - 1000).toISOString();
  assert.equal(messengerWindowOpen({ last_user_message_at: recent }), true);
});
