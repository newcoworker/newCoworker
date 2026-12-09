"use client";

import { useEffect, useState } from "react";
import { SESSION_TIMEOUT_ERROR } from "@/lib/hipaa/session-timeout";
import { useRouter, useSearchParams } from "next/navigation";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { safeAdminNextPath } from "@/lib/auth/admin-aal";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Button } from "@/components/ui/Button";

type AdminLoginFormProps = {
  forceSignOut: boolean;
  adminEmailMissing: boolean;
};

export default function AdminLoginForm({
  forceSignOut,
  adminEmailMissing
}: AdminLoginFormProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // The HIPAA idle logout sends admins here too (an admin timed out while
  // viewing a tenant under view-as), so this page has to explain the sign-out
  // the same way /login does. Whitelisted token, never reflected.
  const [error, setError] = useState(() =>
    searchParams.get("error") === SESSION_TIMEOUT_ERROR
      ? "You were signed out after 30 minutes of inactivity, to protect patient information. Please sign in again."
      : ""
  );
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!forceSignOut) return;

    const signOut = async () => {
      try {
        const supabase = getSupabaseBrowserClient();
        // This browser is not an admin session. `local` ends only that
        // session. The default `global` would also revoke every other device
        // and any Supabase Auth OAuth grant for the same login.
        await supabase.auth.signOut({ scope: "local" });
      } catch {
        // ignore, may fail if no session exists
      }
      setError("This account is not authorized for admin access.");
    };

    signOut();
  }, [forceSignOut]);

  function getSafeNext(): string {
    return safeAdminNextPath(searchParams.get("next"));
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsSubmitting(true);
    setError("");

    const normalizedEmail = email.trim().toLowerCase();

    try {
      const supabase = getSupabaseBrowserClient();
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: normalizedEmail,
        password
      });

      if (signInError) {
        setError(signInError.message);
        return;
      }

      // CASA 3.3.1: password alone is AAL1. Verified MFA factors raise the
      // session to AAL2 before any /admin console route is reachable.
      const { data: aalData } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      const next = getSafeNext();
      // Navigate before refresh so the login RSC cannot race past MFA.
      if (aalData?.currentLevel !== "aal2") {
        router.replace(`/admin/mfa?next=${encodeURIComponent(next)}`);
        router.refresh();
        return;
      }
      router.replace(next);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <Card>
      {adminEmailMissing && (
        <div className="mb-4 rounded-lg bg-spark-orange/10 border border-spark-orange/30 px-3 py-2">
          <p className="text-sm text-spark-orange">
            ADMIN_EMAIL is not configured. Admin access is disabled.
          </p>
        </div>
      )}

      <form className="space-y-4" onSubmit={handleSubmit}>
        <Input
          label="Email"
          id="email"
          type="email"
          autoComplete="off"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="admin@example.com"
        />

        <Input
          label="Password"
          id="password"
          type="password"
          autoComplete="off"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="••••••••"
        />

        {error && (
          <div className="rounded-lg bg-spark-orange/10 border border-spark-orange/30 px-3 py-2">
            <p className="text-sm text-spark-orange">{error}</p>
          </div>
        )}

        <Button
          className="w-full"
          type="submit"
          disabled={isSubmitting || adminEmailMissing}
          loading={isSubmitting}
        >
          {isSubmitting ? "Signing in..." : "Sign in"}
        </Button>
      </form>
    </Card>
  );
}
