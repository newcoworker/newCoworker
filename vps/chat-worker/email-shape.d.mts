// Type declarations for email-shape.mjs (plain-ESM worker module). The worker
// runs the .mjs directly under node; these declarations exist so the
// TypeScript test suite (and `tsc --noEmit`) can import the helper with
// types. Keep in sync with email-shape.mjs, which itself must stay
// identical to supabase/functions/_shared/email_shape.ts.

export function isPlausibleEmail(s: string): boolean;
