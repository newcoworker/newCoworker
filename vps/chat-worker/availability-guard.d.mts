// Type declarations for availability-guard.mjs. The worker runs the .mjs
// directly under node; these declarations exist so `tsc --noEmit` can import
// the predicate. Keep in sync with availability-guard.mjs.

export const UNVERIFIED_TIME_REPLY: string;

export function mightConfirmTime(reply: string, customerText: string): boolean;
