/**
 * Notifications Edge auth after the API-key split.
 *
 * The function used to accept only an exact match against the injected
 * SUPABASE_SERVICE_ROLE_KEY or NOTIFICATIONS_WEBHOOK_TOKEN. On projects
 * using the new secret keys, the injected value is `sb_secret_...`, while
 * the voice-bridge still holds the legacy service_role JWT. REST accepts
 * that JWT; the notifications compare 401s it. That is why the owner
 * summary fallback post failed on 2026-12-28.
 */
import { describe, expect, it, vi } from "vitest";
import { verifyNotificationsBearer } from "../supabase/functions/_shared/notifications_bearer";

const JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.sig";
const SECRET = "sb_secret_example_not_a_real_key";
const WEBHOOK = "webhook-token-value";

describe("verifyNotificationsBearer", () => {
  it("accepts the injected service-role secret", async () => {
    await expect(
      verifyNotificationsBearer({
        token: SECRET,
        serviceKey: SECRET,
        webhookToken: WEBHOOK,
        supabaseUrl: "https://example.supabase.co"
      })
    ).resolves.toBe(true); // pragma: allowlist secret
  });

  it("accepts the webhook token", async () => {
    await expect(
      verifyNotificationsBearer({
        token: WEBHOOK,
        serviceKey: SECRET,
        webhookToken: WEBHOOK,
        supabaseUrl: "https://example.supabase.co"
      })
    ).resolves.toBe(true); // pragma: allowlist secret
  });

  it("accepts a legacy service_role JWT that Auth admin still honors", async () => {
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200 }) as Response); // pragma: allowlist secret
    await expect(
      verifyNotificationsBearer({
        token: JWT,
        serviceKey: SECRET,
        webhookToken: WEBHOOK,
        supabaseUrl: "https://example.supabase.co",
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toBe(true); // pragma: allowlist secret
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const firstCall = fetchFn.mock.calls.at(0) as unknown as [string] | undefined;
    const url = String(firstCall?.[0] ?? "");
    expect(url).toContain("/auth/v1/admin/users");
  });

  it("rejects a JWT that Auth admin refuses", async () => {
    const fetchFn = vi.fn(async () => ({ ok: false, status: 403 }) as Response);
    await expect(
      verifyNotificationsBearer({
        token: JWT,
        serviceKey: SECRET,
        webhookToken: WEBHOOK,
        supabaseUrl: "https://example.supabase.co",
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toBe(false);
  });

  it("accepts SUPABASE_SECRET_KEY when it differs from the injected service key", async () => {
    await expect(
      verifyNotificationsBearer({
        token: SECRET,
        serviceKey: "other-injected-key",
        secretKey: SECRET,
        webhookToken: WEBHOOK,
        supabaseUrl: "https://example.supabase.co"
      })
    ).resolves.toBe(true); // pragma: allowlist secret
  });

  it("rejects a JWT when the Auth admin probe throws or the URL is blank", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("network");
    });
    await expect(
      verifyNotificationsBearer({
        token: JWT,
        serviceKey: SECRET,
        webhookToken: WEBHOOK,
        supabaseUrl: "https://example.supabase.co",
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toBe(false);
    await expect(
      verifyNotificationsBearer({
        token: JWT,
        serviceKey: SECRET,
        webhookToken: WEBHOOK,
        supabaseUrl: ""
      })
    ).resolves.toBe(false);
  });

  it("rejects an empty token and an unknown secret", async () => {
    await expect(
      verifyNotificationsBearer({
        token: "",
        serviceKey: SECRET,
        webhookToken: WEBHOOK,
        supabaseUrl: "https://example.supabase.co"
      })
    ).resolves.toBe(false);
    await expect(
      verifyNotificationsBearer({
        token: "not-a-known-secret",
        serviceKey: SECRET,
        webhookToken: WEBHOOK,
        supabaseUrl: "https://example.supabase.co"
      })
    ).resolves.toBe(false);
  });
});
