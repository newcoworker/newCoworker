import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { SUPABASE_URL, serviceDb } from "./harness";

/**
 * The screenshot sweep gate is service-role only. An authenticated session
 * has no table grant and no execute grant, so the Data API returns 42501
 * (permission denied) on select, insert, and the lease RPCs. That is the
 * proof, not an empty RLS result. Proved against the local stack the
 * worker-integration job boots, which applies the migration.
 */

const ANON_KEY = process.env.ITEST_ANON_KEY ?? "";
const MARKER = "emailed-screenshot-backfill";
const HOLDER = `itest-${randomUUID()}`;

function anonClient(accessToken?: string): SupabaseClient {
  if (!ANON_KEY) throw new Error("ITEST_ANON_KEY is not set");
  return createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: accessToken ? { headers: { Authorization: `Bearer ${accessToken}` } } : undefined
  });
}

describe("aiflow screenshot retention gate", () => {
  let service: SupabaseClient;
  let userId = "";

  afterAll(async () => {
    if (!service) return;
    await service.from("aiflow_screenshot_retention").delete().eq("id", MARKER);
    await service.rpc("release_aiflow_screenshot_sweep_lease", { p_holder: HOLDER });
    if (userId) await service.auth.admin.deleteUser(userId);
  });

  it("lets the service role mark and lease, and refuses an authenticated session", async () => {
    service = serviceDb();
    const email = `gate-${randomUUID()}@example.com`;
    const password = "itest-password-1";
    const created = await service.auth.admin.createUser({
      email,
      password,
      email_confirm: true
    });
    expect(created.error).toBeNull();
    userId = created.data.user?.id ?? "";
    expect(userId).not.toBe("");

    const signed = await anonClient().auth.signInWithPassword({ email, password });
    expect(signed.error).toBeNull();
    const access = signed.data.session?.access_token ?? "";
    expect(access).not.toBe("");
    const authed = anonClient(access);

    const hidden = await authed.from("aiflow_screenshot_retention").select("id");
    expect(hidden.error?.code).toBe("42501");
    expect(hidden.data).toBeNull();

    const inserted = await authed.from("aiflow_screenshot_retention").insert({ id: MARKER });
    expect(inserted.error).not.toBeNull();

    const leased = await authed.rpc("try_acquire_aiflow_screenshot_sweep_lease", {
      p_holder: HOLDER,
      p_ttl_seconds: 180
    });
    expect(leased.error).not.toBeNull();

    const anonLease = await anonClient().rpc("try_acquire_aiflow_screenshot_sweep_lease", {
      p_holder: HOLDER,
      p_ttl_seconds: 180
    });
    expect(anonLease.error).not.toBeNull();

    const saved = await authed.rpc("save_aiflow_screenshot_sweep_cursor", {
      p_holder: HOLDER,
      p_prefix: "biz/run"
    });
    expect(saved.error).not.toBeNull();

    const marker = await service.from("aiflow_screenshot_retention").upsert({
      id: MARKER,
      completed_at: new Date().toISOString(),
      details: { itest: true }
    });
    expect(marker.error).toBeNull();

    const acquired = await service.rpc("try_acquire_aiflow_screenshot_sweep_lease", {
      p_holder: HOLDER,
      p_ttl_seconds: 180
    });
    expect(acquired.error).toBeNull();
    expect(acquired.data).toBe(true);

    const second = await service.rpc("try_acquire_aiflow_screenshot_sweep_lease", {
      p_holder: "someone-else",
      p_ttl_seconds: 180
    });
    expect(second.error).toBeNull();
    expect(second.data).toBe(false);
  });
});
