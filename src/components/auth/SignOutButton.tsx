"use client";

import type { PropsWithChildren } from "react";
import { clearConfidentialBrowserStorage } from "@/lib/auth/clear-confidential-storage";

type SignOutButtonProps = PropsWithChildren<{
  className?: string;
  /**
   * `local` (the default) ends only this browser. `global` is the
   * danger-zone "Sign out of all sessions" action: every Supabase Auth
   * refresh token for this login, including other devices and connected
   * apps. The route ignores any other posted value.
   */
  scope?: "local" | "global";
}>;

/**
 * Clears confidential browser storage, then submits the server sign-out
 * form so this browser's Supabase session is revoked and the browser is
 * redirected. Pass `scope="global"` only for an explicit sign-out of every
 * session.
 */
export function SignOutButton({ className, children, scope = "local" }: SignOutButtonProps) {
  return (
    <form
      action="/api/auth/signout"
      method="POST"
      onSubmit={() => {
        clearConfidentialBrowserStorage();
      }}
    >
      {scope === "global" ? <input type="hidden" name="scope" value="global" /> : null}
      <button type="submit" className={className}>
        {children}
      </button>
    </form>
  );
}
