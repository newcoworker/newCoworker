/**
 * The signed-in browser, for the OAuth consent steps.
 *
 * Cross-business connector access needs the same MFA bar as the admin UI.
 * The refresh endpoint has no browser, so the level is read here, at
 * authorize and at approve, and frozen onto the grant.
 */

import { getAuthUser } from "@/lib/auth";
import { parseSessionAal, type AuthenticatorAssuranceLevel } from "@/lib/auth/admin-aal";
import type { SignedInUser } from "@/lib/mcp/oauth-flow";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export async function readBrowserSessionAal(): Promise<AuthenticatorAssuranceLevel | null> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (error || !data) return null;
  return parseSessionAal(data.currentLevel);
}

/** Null when nobody is signed in, or the account has no email. */
export async function signedInMcpUser(): Promise<SignedInUser | null> {
  const user = await getAuthUser();
  if (!user?.email) return null;
  return {
    userId: user.userId,
    email: user.email,
    sessionAal: await readBrowserSessionAal()
  };
}
