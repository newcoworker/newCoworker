/**
 * Shared constants for the missed-callback reminder.
 *
 * Kept in their own module on purpose: the Notifications-page settings
 * component is a client component, so it cannot import the sweep module
 * (which pulls in the server-only Supabase client). Both the client
 * component and the server code import these from here.
 */

/** Default window (hours) after an unparseable agreement. */
export const MISSED_CALLBACK_DEFAULT_WINDOW_HOURS = 24;
/** Longest configurable window: one week. */
export const MISSED_CALLBACK_MAX_WINDOW_HOURS = 168;
/** Marker on an agreed-callback to-do: the AI promised a callback. */
export const AGREED_CALLBACK_MARKER = "[agreed-callback]";
/** Marker the sweep appends when the reminder goes out. */
export const MISSED_CALLBACK_REMINDED_MARKER = "[missed-callback-reminded]";
/** Marker the sweep appends when a platform call to the contact is found. */
export const MISSED_CALLBACK_CALL_FOUND_MARKER = "[missed-callback-call-found]";
