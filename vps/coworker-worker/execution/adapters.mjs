// Adapter registry contract for the VPS coworker worker.
//
// Mirrors src/lib/coworker-channels/registry.ts: the lookup returns null
// rather than throwing on an unknown key, because the caller is the shared
// loop draining a queue — a single unrunnable row must fail on its own
// terms (terminal unknown_channel, see loop.mjs) and let the batch
// continue, not take the pass down with it.
//
// What an adapter has to supply, and deliberately nothing more (same seam
// as the central types.ts):
//   - channel: the CoworkerChannel key ("slack" | "telegram" | "teams" |
//     "google_chat").
//   - runJob(job): Promise<boolean>. Runs one claimed job to a terminal
//     state. The adapter owns posting the answer and closing the job out
//     (complete or fail), because only it knows how its provider says
//     things. Returns true when the speaker got an answer, false
//     otherwise. Throwing signals "unexpected"; the loop turns a throw
//     into a retryable worker_crash.
//
// This module ships the registry only. Provider adapters land in Phase 2b
// (Telegram first, then Teams, Google Chat, Slack last — see
// EXECUTION_PORT_PLAN.md). Adapters register via registerAdapter, so the
// loop never imports a provider client it does not need.

const BY_CHANNEL = new Map();

/** Register one adapter. Later registrations for the same channel win. */
export function registerAdapter(adapter) {
  BY_CHANNEL.set(adapter.channel, adapter);
  return adapter;
}

/** Look up the adapter for a channel key; null when unregistered. */
export function coworkerAdapterFor(channel) {
  return BY_CHANNEL.get(channel) ?? null;
}

/** Test helper: clear the registry between tests. */
export function clearAdapters() {
  BY_CHANNEL.clear();
}
