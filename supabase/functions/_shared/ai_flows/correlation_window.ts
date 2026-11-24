/**
 * Correlation-window assembly for the live SMS trigger path.
 *
 * The webhook persists the inbound job BEFORE evaluating AiFlow triggers
 * (#1842), so a sibling "text then link" webhook can see the row. The
 * loaded rows therefore already carry the current text, and the caller
 * must not append a second copy or the window double-counts it.
 *
 * The naive skip-append had a hole: the loaded row keeps its created_at,
 * which trails the evaluation instant by the persist-then-eval gap, and
 * messagesInWindow drops anything older than nowMs minus the flow's
 * window. With correlationWindowMinutes 0 the row was dropped, the window
 * came back empty, and contains/has_url triggers never matched. That
 * silently killed Amy Laidlaw's Clever Cue Text flow (0-minute window) for
 * 122 missed LIVE TRANSFER texts, and her Clever Lead - Accept flow for
 * 77 missed invites.
 *
 * The fix stamps the already-present row at the evaluation instant instead
 * of appending. The stamp is semantically identical to an append for
 * trigger evaluation: the text appears once, last, at nowMs, exactly where
 * an append would place it. A genuinely duplicate text sent twice keeps
 * the same property: the stamped copy carries the current text, so the
 * window reads the same as if the current message had been appended.
 * messagesInWindow stays strict (no epsilon); the stamping happens here,
 * at assembly, not in the filter.
 */
import type { CorrelationMessage } from "./types.ts";

/**
 * Fold the current inbound into the sender's loaded job rows (oldest
 * first). When the sender's most recent loaded message already has the
 * current text, stamp that message at `nowMs` and return the rows
 * unchanged apart from the stamp. Otherwise append the current message
 * at `nowMs`. Never mutates the input array or its messages.
 */
export function buildCorrelationMessages(args: {
  messages: CorrelationMessage[];
  current: { text: string; from: string };
  nowMs: number;
}): CorrelationMessage[] {
  const { messages, current, nowMs } = args;
  let lastFromSender = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].from === current.from) {
      lastFromSender = i;
      break;
    }
  }
  if (lastFromSender >= 0 && messages[lastFromSender].text === current.text) {
    const stamped = messages.slice();
    stamped[lastFromSender] = { ...messages[lastFromSender], atMs: nowMs };
    return stamped;
  }
  return [...messages, { text: current.text, from: current.from, atMs: nowMs }];
}
