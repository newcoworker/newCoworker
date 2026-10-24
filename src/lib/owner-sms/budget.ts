/**
 * Time bounds for an owner SMS turn.
 *
 * The edge worker aborts the HTTP call at 75s (OWNER_SMS_TURN_TIMEOUT_MS).
 * Raising that abort is the wrong knob: a turn that waits the whole abort
 * and then falls through to Rowboat no longer fits the 150s Edge ceiling
 * (see sms_inbound_budget.ts). Slow turns instead return `accepted` inside
 * OWNER_SMS_INLINE_SYNC_MS and finish on this function, whose maxDuration
 * is OWNER_SMS_FUNCTION_MAX_MS. The model budget stops short of that so
 * the reply can still be stored.
 */

/** How long the route waits before accepting a still-running turn. */
export const OWNER_SMS_INLINE_SYNC_MS = 50_000;

/**
 * Model budget for one owner SMS turn, including one empty-reply retry.
 * Under the 300s function limit, with room for context load and the
 * cache write that happens after the model returns.
 */
export const OWNER_SMS_TURN_BUDGET_MS = 240_000;

/** Do not start the empty-reply retry with less time than this. */
export const OWNER_SMS_EMPTY_RETRY_MIN_MS = 10_000;

/** Route `maxDuration`. Vercel kills the function at this many milliseconds. */
export const OWNER_SMS_FUNCTION_MAX_MS = 300_000;
