/**
 * @vitest-environment happy-dom
 *
 * A signed-in non-admin who opens /admin/login is signed out of this
 * browser only. The default Supabase scope would also end every other
 * device and any connected app on that login.
 */
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import { mount, unmount } from "./dashboard-client-render";

const signOut = vi.hoisted(() => vi.fn().mockResolvedValue({ error: null }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => ({ get: () => null })
}));

vi.mock("@/lib/supabase/browser", () => ({
  getSupabaseBrowserClient: () => ({ auth: { signOut } })
}));

import AdminLoginForm from "@/app/admin/login/AdminLoginForm";

describe("AdminLoginForm force sign-out", () => {
  let root: Root | null = null;

  afterEach(async () => {
    if (root) await unmount(root);
    root = null;
    signOut.mockReset();
    signOut.mockResolvedValue({ error: null });
  });

  it("ends only this browser when the signed-in user is not an admin", async () => {
    root = await mount(
      createElement(AdminLoginForm, { forceSignOut: true, adminEmailMissing: false }) // pragma: allowlist secret
    );
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(document.body.textContent).toContain(
      "This account is not authorized for admin access."
    );
  });

  it("does not sign out someone who is allowed to use the admin form", async () => {
    root = await mount(
      createElement(AdminLoginForm, { forceSignOut: false, adminEmailMissing: false })
    );
    expect(signOut).not.toHaveBeenCalled();
  });

  it("still explains the refusal when the local sign-out throws", async () => {
    signOut.mockRejectedValueOnce(new Error("no session"));
    root = await mount(
      createElement(AdminLoginForm, { forceSignOut: true, adminEmailMissing: false }) // pragma: allowlist secret
    );
    expect(signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(document.body.textContent).toContain(
      "This account is not authorized for admin access."
    );
  });
});
