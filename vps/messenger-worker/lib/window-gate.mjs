// 24-hour standard messaging window gate, ported exactly from
// src/lib/messenger/db.ts (messengerWindowOpen + MESSENGER_WINDOW_MS).
//
// Meta policy: replies only inside the 24h standard messaging window.
// Beyond it, nudges ride SMS once a phone is captured; this worker never
// sends outside the window.
//
// Pure function, zero dependencies. Semantics preserved deliberately,
// including the two edge cases that look like bugs but are load-bearing:
//   - An unparseable or missing last_user_message_at closes the window
//     (fail closed: never send on a conversation with no clock).
//   - A last_user_message_at in the future (clock skew) leaves the window
//     open, because now - last is negative and therefore <= WINDOW_MS.
//     Do not "fix" this without changing the central worker too, or the
//     VPS worker and the central worker will disagree on the same job.

/** Meta's standard messaging window: 24 hours in milliseconds. */
export const MESSENGER_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Is the messaging window open for this conversation?
 *
 * @param {object} conversation - Pick of the conversation row; only
 *   `last_user_message_at` (ISO string) is read.
 * @param {Date} [now] - Defaults to the current time. Injectable for tests.
 * @returns {boolean} true when now - last_user_message_at <= 24h.
 */
export function messengerWindowOpen(conversation, now = new Date()) {
  const last = Date.parse(conversation.last_user_message_at);
  if (!Number.isFinite(last)) return false;
  return now.getTime() - last <= MESSENGER_WINDOW_MS;
}
