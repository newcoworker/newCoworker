// Type declarations for local-gate.mjs. The worker runs the .mjs
// directly under node; these declarations exist so `tsc --noEmit` can import
// the gate. Keep in sync with local-gate.mjs and with
// src/lib/dashboard-chat/local-gate.ts.

export type OverCapBehavior = "local" | "pause";

export function parseOverCapBehavior(value: unknown): OverCapBehavior;

export const LOCAL_TURN_HONEST_MESSAGE: string;

export const LOCAL_HANDOFF_LINE: string;

export function classifyLocalTurn(message: string): "simple" | "complex";

export function localReplyPassesFilter(reply: string): boolean;
