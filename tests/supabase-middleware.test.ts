import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("@supabase/ssr", () => ({
  createServerClient: vi.fn()
}));

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn().mockReturnValue({ success: true, limit: 60, remaining: 59, reset: Date.now() + 60000 }),
  RATE_LIMITS: {
    AUTH: { interval: 900_000, maxRequests: 5 },
    API: { interval: 60_000, maxRequests: 60 },
    WEBHOOK: { interval: 60_000, maxRequests: 100 },
    CSP_REPORT: { interval: 60_000, maxRequests: 30 },
  }
}));

import { createServerClient } from "@supabase/ssr";
import { rateLimit } from "@/lib/rate-limit";
import { proxy } from "../src/proxy";

function makeRequest(
  pathname: string,
  options?: { method?: string; headers?: Record<string, string>; cookies?: Record<string, string> },
): NextRequest {
  const url = `http://localhost:3000${pathname}`;
  const req = new NextRequest(url, {
    method: options?.method,
    headers: options?.headers,
  });
  if (options?.cookies) {
    for (const [name, value] of Object.entries(options.cookies)) {
      req.cookies.set(name, value);
    }
  }
  return req;
}

function mockSupabaseWithUser(user: Record<string, unknown> | null) {
  // proxy.ts now gates on getClaims() (local JWT verification, no network hop).
  // Mirror the user shape into claims so existing expectations hold. Admin
  // console access also requires JWT aal=aal2; default admin fixtures to aal2
  // so pre-existing admin-routing tests keep describing the happy path.
  const claims = user
    ? {
        sub: user.id as string,
        email: (user.email as string | undefined) ?? null,
        aal:
          (user.aal as string | undefined) ??
          (typeof user.email === "string" &&
          user.email.toLowerCase() === "admin@newcoworker.com"
            ? "aal2"
            : "aal1")
      }
    : null;
  const client = {
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user }, error: null }),
      getClaims: vi.fn().mockResolvedValue({ data: claims ? { claims } : null, error: null }),
    },
  };
  vi.mocked(createServerClient).mockImplementation((_url, _key, options) => {
    const cookieFns = options?.cookies as { getAll?: () => unknown } | undefined;
    cookieFns?.getAll?.();
    return client as never;
  });
  return client;
}

describe("proxy", () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    process.env = {
      ...OLD_ENV,
      NEXT_PUBLIC_SUPABASE_URL: "https://mock.supabase.co",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "mock_anon_key",
      NEXT_PUBLIC_APP_URL: "http://localhost:3000",
      ADMIN_EMAIL: "admin@newcoworker.com"
    };
    vi.clearAllMocks();
    vi.mocked(rateLimit).mockReturnValue({ success: true, limit: 60, remaining: 59, reset: Date.now() + 60000 });
  });

  afterEach(() => {
    process.env = OLD_ENV;
  });

  // --- /es SEO mirrors ---

  it("rewrites /es/pricing to /pricing and pins the Spanish locale cookie", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/es/pricing");
    const res = await proxy(req);
    expect(res.headers.get("x-middleware-rewrite")).toContain("/pricing");
    expect(res.headers.get("x-middleware-rewrite")).not.toContain("/es/");
    expect(res.cookies.get("NEXT_LOCALE")?.value).toBe("es");
    expect(res.headers.get("x-middleware-request-x-pathname")).toBe("/es/pricing");
  });

  it("rate-limits /es mirrors like their canonical paths (AUTH bucket for /es/login POST)", async () => {
    mockSupabaseWithUser(null);
    await proxy(makeRequest("/es/login", { method: "POST" }));
    expect(rateLimit).toHaveBeenCalledWith(
      expect.stringContaining("auth"),
      expect.objectContaining({ maxRequests: 5 })
    );

    vi.mocked(rateLimit).mockReturnValueOnce({
      success: false,
      limit: 60,
      remaining: 0,
      reset: Date.now() + 60000
    });
    const limited = await proxy(makeRequest("/es/pricing"));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBeTruthy();
  });

  it("does not rewrite non-marketing /es paths or English URLs", async () => {
    mockSupabaseWithUser(null);
    const dashboard = await proxy(makeRequest("/es/dashboard"));
    expect(dashboard.cookies.get("NEXT_LOCALE")).toBeUndefined();
    const english = await proxy(makeRequest("/pricing"));
    expect(english.headers.get("x-middleware-rewrite")).toBeNull();
    expect(english.cookies.get("NEXT_LOCALE")).toBeUndefined();
  });

  // --- CSRF protection ---

  it("blocks POST to /api without origin header", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/checkout", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.message).toBe("CSRF validation failed");
  });

  it("allows POST to /api with valid origin", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/checkout", {
      method: "POST",
      headers: { origin: "http://localhost:3000" },
    });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST when Origin matches Host even if NEXT_PUBLIC_APP_URL differs (e.g. preview)", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://www.newcoworker.com";
    delete process.env.VERCEL_URL;
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/checkout", {
      method: "POST",
      headers: {
        origin: "https://preview-branch-xyz.vercel.app",
        host: "preview-branch-xyz.vercel.app",
        "x-forwarded-proto": "https",
      },
    });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST from 127.0.0.1 when Host is localhost (loopback normalization)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/checkout", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        host: "localhost:3000",
      },
    });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api with Vercel URL origin", async () => {
    process.env.VERCEL_URL = "my-app.vercel.app";
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/checkout", {
      method: "POST",
      headers: { origin: "https://my-app.vercel.app" },
    });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api/oauth/token without origin (OAuth client, not a browser)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/oauth/token", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("still enforces CSRF on the consent decision (cookie-authed form post)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/oauth/decision", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).toBe(403);
  });

  it("allows POST to /api/webhooks without origin (skip CSRF)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/webhooks/stripe", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  // The browser posts CSP violation reports itself, not from page script, and
  // sends no Origin. Without the exemption the report-only bake would collect
  // nothing while looking like it worked.
  it("allows POST to /api/extension/chat without a site origin (extension bearer, not a cookie)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/extension/chat", {
      method: "POST",
      headers: { origin: "chrome-extension://abcdefghijklmnopqrstuvwxyzabcdef" }
    });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api/security/csp-report without origin (skip CSRF)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/security/csp-report", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api/notifications/unsubscribe without origin (RFC 8058 one-click)", async () => {
    // Gmail and Apple Mail POST List-Unsubscribe-Post server-to-server with
    // no Origin. Without this the native Unsubscribe control 403s, which is
    // the opt-out path the header itself advertises.
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/notifications/unsubscribe?bid=x", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api/rowboat without origin (token-authed external route)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/rowboat", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api/voice/tools without origin (bearer-authed VPS tool adapter)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/voice/tools/owner-append-business-memory", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api/internal without origin (bearer-authed worker/cron callback)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/internal/dashboard-chat-summarize", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api/integrations/custom/credentials without origin (bearer-authed render service)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/integrations/custom/credentials?businessId=00000000-0000-0000-0000-000000000000", {
      method: "POST"
    });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api/aiflows/send-owner-email without origin (bearer-authed ai-flow-worker)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/aiflows/send-owner-email", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api/vps/box-telemetry without origin (gateway-token-authed collector)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/vps/box-telemetry", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api/vps/posture without origin (gateway-token-authed heartbeat report)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/vps/posture", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("allows POST to /api/email/inbound without origin (bearer-authed Cloudflare email worker)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/email/inbound", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("still enforces CSRF on other /api/aiflows POSTs (dashboard, cookie-authed)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/aiflows/compile", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.message).toBe("CSRF validation failed");
  });

  it("still enforces CSRF on other /api/integrations POSTs (dashboard, cookie-authed)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/integrations/custom", { method: "POST" });
    const res = await proxy(req);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.message).toBe("CSRF validation failed");
  });

  it("allows GET to /api without origin (CSRF only for state-changing)", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/business/status");
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("validates referer when origin is absent", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/checkout", {
      method: "POST",
      headers: { referer: "http://localhost:3000/onboard" },
    });
    const res = await proxy(req);
    expect(res.status).not.toBe(403);
  });

  it("rejects POST with mismatched origin", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/checkout", {
      method: "POST",
      headers: { origin: "https://evil-site.com" },
    });
    const res = await proxy(req);
    expect(res.status).toBe(403);
  });

  it("uses Vercel fallback and still rejects wrong origin", async () => {
    process.env.VERCEL_URL = "my-app.vercel.app";
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/checkout", {
      method: "POST",
      headers: { origin: "https://evil.com" },
    });
    const res = await proxy(req);
    expect(res.status).toBe(403);
  });

  // --- Rate limiting ---

  it("returns 429 when rate limit exceeded", async () => {
    vi.mocked(rateLimit).mockReturnValue({ success: false, limit: 5, remaining: 0, reset: Date.now() + 60000 });
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/test");
    const res = await proxy(req);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
  });

  // Reports must not share API's bucket, or a strict report-only policy would
  // burn a real user's 60/min allowance and start 429ing their dashboard.
  it("gives CSP reports their own rate-limit bucket", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/security/csp-report", { method: "POST" });
    await proxy(req);
    expect(vi.mocked(rateLimit)).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ maxRequests: 30 })
    );
  });

  it("drops an over-budget CSP report with 204, never 429", async () => {
    vi.mocked(rateLimit).mockReturnValue({ success: false, limit: 30, remaining: 0, reset: Date.now() + 60000 });
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/security/csp-report", { method: "POST" });
    const res = await proxy(req);
    // A 429 with Retry-After would make browsers retry, amplifying exactly
    // the traffic the cap exists to contain.
    expect(res.status).toBe(204);
    expect(res.headers.get("Retry-After")).toBeNull();
  });

  it("uses AUTH rate limit for POST /login", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/login", {
      method: "POST",
      headers: { origin: "http://localhost:3000" },
    });
    await proxy(req);
    expect(rateLimit).toHaveBeenCalledWith(expect.stringContaining("auth"), expect.objectContaining({ maxRequests: 5 }));
  });

  it("uses WEBHOOK rate limit for /api/webhooks", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/webhooks/stripe", { method: "POST" });
    await proxy(req);
    expect(rateLimit).toHaveBeenCalledWith(expect.stringContaining("webhook"), expect.objectContaining({ maxRequests: 100 }));
  });

  // --- Session / Auth ---

  it("allows unauthenticated access to public routes", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/onboard");
    const res = await proxy(req);
    expect(res.status).toBe(200);
  });

  it("skips Supabase entirely on public marketing pages (no client, no getClaims)", async () => {
    mockSupabaseWithUser(null);
    for (const path of ["/", "/pricing", "/features", "/faq", "/onboard"]) {
      const req = makeRequest(path);
      const res = await proxy(req);
      expect(res.status).toBe(200);
    }
    expect(createServerClient).not.toHaveBeenCalled();
  });

  it("still runs the Supabase session refresh on session-consuming routes", async () => {
    // /oauth/consent and /contact read the session in their server
    // components (read-only cookies there), so the middleware must keep
    // refreshing for them, otherwise rotated refresh tokens are lost.
    for (const path of ["/dashboard", "/api/business/status", "/oauth/consent", "/contact"]) {
      vi.mocked(createServerClient).mockClear();
      const client = mockSupabaseWithUser({ id: "u-1", email: "user@test.com" });
      const req = makeRequest(path);
      await proxy(req);
      expect(createServerClient).toHaveBeenCalledTimes(1);
      expect(client.auth.getClaims).toHaveBeenCalledTimes(1);
    }
  });

  it("returns response when env vars missing (no supabase)", async () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    const req = makeRequest("/about");
    const res = await proxy(req);
    expect(res).toBeInstanceOf(NextResponse);
  });

  it("redirects unauthenticated user from /dashboard to /login", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/dashboard");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("/login");
    expect(decodeURIComponent(location)).toContain("redirectTo=/dashboard");
  });

  it("allows unauthenticated user to access questionnaire", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/onboard/questionnaire?tier=starter");
    const res = await proxy(req);
    expect(res.status).toBe(200);
  });

  it("allows unauthenticated user to access /onboard/success (post-payment landing)", async () => {
    // Stripe redirects back here with `?session_id=` BEFORE the user has
    // created their password. /api/onboard/finalize-signup verifies the
    // Stripe-signed session id, and /api/onboard/set-password mints the
    // auth user. Both run before any session cookie exists.
    mockSupabaseWithUser(null);
    const req = makeRequest("/onboard/success?session_id=cs_test_abc");
    const res = await proxy(req);
    expect(res.status).toBe(200);
  });

  it("redirects unauthenticated user from /admin to /admin/login", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/admin");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/admin/login");
  });

  it("redirects non-admin from /admin to /admin/login", async () => {
    mockSupabaseWithUser({ id: "u-1", email: "notadmin@test.com" });
    const req = makeRequest("/admin");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/admin/login");
  });

  it("allows aal2 admin to access /admin", async () => {
    mockSupabaseWithUser({ id: "admin-1", email: "admin@newcoworker.com", aal: "aal2" });
    const req = makeRequest("/admin");
    const res = await proxy(req);
    expect(res.status).toBe(200);
  });

  it("redirects aal1 admin from /admin to /admin/mfa", async () => {
    mockSupabaseWithUser({ id: "admin-1", email: "admin@newcoworker.com", aal: "aal1" });
    const req = makeRequest("/admin");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/admin/mfa");
  });

  it("preserves query string when sending aal1 admin to MFA", async () => {
    mockSupabaseWithUser({ id: "admin-1", email: "admin@newcoworker.com", aal: "aal1" });
    const req = makeRequest("/admin/activity?types=calls");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("/admin/mfa");
    expect(decodeURIComponent(location)).toContain("/admin/activity?types=calls");
  });

  it("allows aal1 admin to access /admin/mfa", async () => {
    mockSupabaseWithUser({ id: "admin-1", email: "admin@newcoworker.com", aal: "aal1" });
    const req = makeRequest("/admin/mfa");
    const res = await proxy(req);
    expect(res.status).toBe(200);
  });

  it("redirects aal2 admin from /admin/mfa to the safe next path", async () => {
    mockSupabaseWithUser({ id: "admin-1", email: "admin@newcoworker.com", aal: "aal2" });
    const req = makeRequest("/admin/mfa?next=%2Fadmin%2Fclients");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/admin/clients");
  });

  it("redirects authenticated aal2 admin away from /admin/login to /admin", async () => {
    mockSupabaseWithUser({ id: "admin-1", email: "admin@newcoworker.com", aal: "aal2" });
    const req = makeRequest("/admin/login");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/admin/dashboard");
  });

  it("redirects authenticated aal2 admin from /admin/login to the safe next path", async () => {
    mockSupabaseWithUser({ id: "admin-1", email: "admin@newcoworker.com", aal: "aal2" });
    const req = makeRequest("/admin/login?next=%2Fadmin%2Fclients");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/admin/clients");
  });

  it("redirects authenticated aal1 admin from /admin/login to /admin/mfa", async () => {
    mockSupabaseWithUser({ id: "admin-1", email: "admin@newcoworker.com", aal: "aal1" });
    const req = makeRequest("/admin/login?next=%2Fadmin%2Fclients");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/admin/mfa");
    expect(res.headers.get("location")).toContain("next=");
  });

  it("allows unauthenticated access to /admin/login", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/admin/login");
    const res = await proxy(req);
    expect(res.status).toBe(200);
  });

  it("redirects when ADMIN_EMAIL not set and user tries /admin", async () => {
    delete process.env.ADMIN_EMAIL;
    mockSupabaseWithUser({ id: "u-1", email: "user@test.com" });
    const req = makeRequest("/admin");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/admin/login");
  });

  it("redirects admin users from /dashboard to /admin", async () => {
    mockSupabaseWithUser({ id: "admin-1", email: "admin@newcoworker.com" });
    const req = makeRequest("/dashboard");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/admin");
  });

  it("does not let aal1 admin bypass MFA via a leftover view-as cookie", async () => {
    mockSupabaseWithUser({ id: "admin-1", email: "admin@newcoworker.com", aal: "aal1" });
    const req = makeRequest("/dashboard", {
      cookies: { admin_view_as: "biz-1" }
    });
    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/admin/mfa");
  });

  it("allows aal2 admin with view-as cookie onto /dashboard", async () => {
    mockSupabaseWithUser({ id: "admin-1", email: "admin@newcoworker.com", aal: "aal2" });
    const req = makeRequest("/dashboard", {
      cookies: { admin_view_as: "biz-1" }
    });
    const res = await proxy(req);
    expect(res.status).toBe(200);
  });

  it("allows authenticated non-admin to access /dashboard", async () => {
    mockSupabaseWithUser({ id: "u-1", email: "user@test.com" });
    const req = makeRequest("/dashboard");
    const res = await proxy(req);
    expect(res.status).toBe(200);
  });

  it("invokes cookie getAll and setAll handlers", async () => {
    let getAllCalled = false;
    let setAllCalled = false;
    vi.mocked(createServerClient).mockImplementation((_url, _key, options) => {
      const cookies = options?.cookies as {
        getAll?: () => unknown;
        setAll?: (rows: { name: string; value: string; options?: Record<string, unknown> }[]) => void;
      };
      cookies?.getAll?.();
      getAllCalled = true;
      cookies?.setAll?.([
        { name: "sb-token", value: "x", options: { path: "/" } },
        { name: "sb-token", value: "", options: { path: "/", maxAge: 0 } },
      ]);
      setAllCalled = true;
      return {
        auth: {
          getUser: vi
            .fn()
            .mockResolvedValue({ data: { user: { id: "u-1", email: "user@test.com" } }, error: null }),
          getClaims: vi
            .fn()
            .mockResolvedValue({ data: { claims: { sub: "u-1", email: "user@test.com" } }, error: null }),
        },
      } as never;
    });

    const req = makeRequest("/dashboard");
    await proxy(req);
    expect(getAllCalled).toBe(true);
    expect(setAllCalled).toBe(true);
  });

  it("handles invalid URLs in origin matching gracefully", async () => {
    mockSupabaseWithUser(null);
    const req = makeRequest("/api/checkout", {
      method: "POST",
      headers: { origin: "not-a-url" },
    });
    const res = await proxy(req);
    expect(res.status).toBe(403);
  });

  it("does not redirect non-admin from /admin/login", async () => {
    mockSupabaseWithUser({ id: "u-1", email: "user@test.com" });
    const req = makeRequest("/admin/login");
    const res = await proxy(req);
    expect(res.status).toBe(200);
  });

  // --- AI traffic notes ---

  describe("AI traffic", () => {
    /** A NextFetchEvent stand-in that just collects the scheduled promises. */
    function makeEvent() {
      const scheduled: Promise<unknown>[] = [];
      return {
        event: { waitUntil: (p: Promise<unknown>) => scheduled.push(p) } as never,
        scheduled
      };
    }

    it("schedules a note when an AI crawler fetches a marketing page", async () => {
      mockSupabaseWithUser(null);
      const { event, scheduled } = makeEvent();
      const req = makeRequest("/pricing", {
        headers: { "user-agent": "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)" }
      });
      await proxy(req, event);
      expect(scheduled).toHaveLength(1);
      // The write swallows its own errors, so settling is the contract.
      await expect(Promise.all(scheduled)).resolves.toBeDefined();
    });

    it("schedules a note when a visitor arrives from an AI answer", async () => {
      mockSupabaseWithUser(null);
      const { event, scheduled } = makeEvent();
      await proxy(
        makeRequest("/", { headers: { referer: "https://chatgpt.com/c/abc" } }),
        event
      );
      expect(scheduled).toHaveLength(1);
      await Promise.all(scheduled);
    });

    it("stays out of the way of ordinary traffic", async () => {
      mockSupabaseWithUser(null);
      const { event, scheduled } = makeEvent();
      await proxy(makeRequest("/pricing", { headers: { "user-agent": "Mozilla/5.0" } }), event);
      // A crawler on an authenticated path is noise: robots.txt disallows it.
      await proxy(
        makeRequest("/dashboard", { headers: { "user-agent": "GPTBot/1.2" } }),
        event
      );
      // Crawlers read; they do not POST.
      await proxy(
        makeRequest("/pricing", { method: "POST", headers: { "user-agent": "GPTBot/1.2" } }),
        event
      );
      expect(scheduled).toHaveLength(0);
    });

    it("still serves the page when no fetch event is available to schedule on", async () => {
      mockSupabaseWithUser(null);
      const res = await proxy(
        makeRequest("/pricing", { headers: { "user-agent": "GPTBot/1.2" } })
      );
      expect(res.status).toBe(200);
    });
  });
});
