/**
 * Unit tests for the CI render-smoke check (scripts/ci/render-smoke-lib.ts).
 *
 * The check builds the app, starts it against a local Supabase, signs in as
 * a Starter / Standard / Enterprise fixture user, and fetches every dashboard
 * route, failing on any server render error. These tests cover the pure
 * helpers only (marker detection, the local-only URL guard, the @supabase/ssr
 * session-cookie encoding, and the server-log scan); the job itself is the
 * integration test.
 *
 * Marker note: the bare word "digest" is deliberately NOT a marker. It
 * appears in normal dashboard content (the calls page "AI digest", the
 * aiflows portal-updates digest, notification digest event labels), so
 * matching it would false-positive. The error digest is detected by its
 * full label instead ("Error reference:" / "Referencia del error:").
 */
import { describe, expect, it } from "vitest";

import {
  RENDER_ERROR_MARKERS,
  RENDER_SMOKE_ROUTES,
  buildSsrSessionCookies,
  chunkCookieValue,
  findRenderErrorMarkers,
  findServerLogErrors,
  findServerLogErrorsSince,
  isLocalAppUrl,
  isLocalSupabaseUrl,
  isLoginRedirect,
  ssrStorageKey
} from "../scripts/ci/render-smoke-lib";

describe("findRenderErrorMarkers", () => {
  it("flags the branded English error heading", () => {
    expect(
      findRenderErrorMarkers("<h1>Something went wrong on our side</h1>")
    ).toEqual(["Something went wrong on our side"]);
  });

  it("flags the branded Spanish error heading", () => {
    expect(
      findRenderErrorMarkers("<h1>Algo salió mal de nuestro lado</h1>")
    ).toEqual(["Algo salió mal de nuestro lado"]);
  });

  it("flags the Next.js default error boundary text", () => {
    expect(findRenderErrorMarkers("<div>Application error: a client-side exception has occurred</div>")).toEqual([
      "Application error"
    ]);
  });

  it("flags the English error digest label", () => {
    expect(findRenderErrorMarkers("<p>Error reference: abc123</p>")).toEqual([
      "Error reference:"
    ]);
  });

  it("flags the Spanish error digest label", () => {
    expect(findRenderErrorMarkers("<p>Referencia del error: abc123</p>")).toEqual([
      "Referencia del error:"
    ]);
  });

  it("reports every marker present, in marker order", () => {
    const body =
      '<h1 class="mt-6 text-2xl font-semibold text-parchment">Something went wrong on our side</h1>' +
      "<p>Error reference: abc123</p><div>Application error.</div>";
    expect(findRenderErrorMarkers(body)).toEqual([
      "Something went wrong on our side",
      "Application error",
      "Error reference:"
    ]);
  });

  it("does not flag the error strings inside the client messages bundle", () => {
    // errorPage ships to the client on every page (GLOBAL_CLIENT_MESSAGE_PATHS),
    // so a healthy page's HTML carries these strings in its messages JSON.
    // Only the RENDERED error boundary (h1 heading, digest with a real value)
    // counts as a render error.
    const bundle =
      '<script>self.__next_f.push([1,"errorPage:{\\"heading\\":\\"Something went wrong on our side\\",' +
      '\\"body\\":\\"The page hit an error while loading.\\",' +
      '\\"digest\\":\\"Error reference: {digest}\\"}"])</script>' +
      "<h1>Dashboard</h1><p>Welcome back.</p>";
    expect(findRenderErrorMarkers(bundle)).toEqual([]);
  });

  it("does not flag a bare heading outside an h1", () => {
    expect(findRenderErrorMarkers("<p>Something went wrong on our side</p>")).toEqual([]);
  });

  it("flags the React server-to-client function rejection (#2412)", () => {
    // The HTML render succeeds (SSR calls the function fine), so no error
    // boundary appears; the rejection surfaces in the RSC payload embedded
    // in the page.
    const body =
      '<script>self.__next_f.push([1,"E:Functions cannot be passed directly to Client Components unless you explicitly expose it by marking it with \'use server\'."])</script>' +
      "<h1>Webchat</h1>";
    expect(findRenderErrorMarkers(body)).toEqual(["passed directly to Client Components"]);
  });

  it("does not flag the digest placeholder", () => {
    expect(findRenderErrorMarkers("<p>Error reference: {digest}</p>")).toEqual([]);
    expect(findRenderErrorMarkers("<p>Referencia del error: {digest}</p>")).toEqual([]);
  });

  it("is clean for a normal dashboard body", () => {
    const body =
      "<h1>Dashboard</h1><p>Welcome back. Your AI digest is ready. " +
      "Daily digests, weekly check-ins, and alerts.</p>";
    expect(findRenderErrorMarkers(body)).toEqual([]);
  });

  it("does not flag the bare word digest in normal content", () => {
    // The calls page renders an "AI digest" perk and the aiflows portal
    // page renders a digest surface; neither is a render error.
    expect(findRenderErrorMarkers("AI digest (Standard+ perk)")).toEqual([]);
    expect(findRenderErrorMarkers("Pending portal updates digest")).toEqual([]);
    expect(findRenderErrorMarkers("digest event labels")).toEqual([]);
  });

  it("is clean for an empty body", () => {
    expect(findRenderErrorMarkers("")).toEqual([]);
  });
});

describe("isLocalSupabaseUrl", () => {
  it("accepts the local Supabase API URL", () => {
    expect(isLocalSupabaseUrl("http://127.0.0.1:54321")).toBe(true);
  });

  it("accepts localhost", () => {
    expect(isLocalSupabaseUrl("http://localhost:54321")).toBe(true);
  });

  it("rejects a hosted Supabase URL", () => {
    expect(isLocalSupabaseUrl("https://abcxyz.supabase.co")).toBe(false);
  });

  it("rejects https even on a local host", () => {
    expect(isLocalSupabaseUrl("https://127.0.0.1:54321")).toBe(false);
  });

  it("rejects a non-local LAN host", () => {
    expect(isLocalSupabaseUrl("http://192.168.1.10:54321")).toBe(false);
  });

  it("rejects garbage", () => {
    expect(isLocalSupabaseUrl("not a url")).toBe(false);
    expect(isLocalSupabaseUrl("")).toBe(false);
  });
});

describe("isLocalAppUrl", () => {
  it("accepts the local app URL", () => {
    expect(isLocalAppUrl("http://localhost:3000")).toBe(true);
    expect(isLocalAppUrl("http://127.0.0.1:3000")).toBe(true);
  });

  it("rejects a production host", () => {
    expect(isLocalAppUrl("https://www.newcoworker.com")).toBe(false);
    expect(isLocalAppUrl("https://app.newcoworker.com")).toBe(false);
  });
});

describe("ssrStorageKey", () => {
  it("derives sb-127-auth-token for the local stack", () => {
    expect(ssrStorageKey("http://127.0.0.1:54321")).toBe("sb-127-auth-token");
  });

  it("derives the project ref from a hosted URL", () => {
    expect(ssrStorageKey("https://abcxyz.supabase.co")).toBe("sb-abcxyz-auth-token");
  });
});

describe("buildSsrSessionCookies", () => {
  const session = {
    access_token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.signature",
    refresh_token: "refresh-token-abc",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: 1800000000,
    user: { id: "user-id-1", email: "render-smoke-standard@example.com" }
  };

  it("produces one base64- cookie for a short session", () => {
    const cookies = buildSsrSessionCookies(session, "http://127.0.0.1:54321");
    expect(cookies).toHaveLength(1);
    expect(cookies[0].name).toBe("sb-127-auth-token");
    expect(cookies[0].value.startsWith("base64-")).toBe(true);
    const decoded = Buffer.from(
      cookies[0].value.slice("base64-".length),
      "base64url"
    ).toString("utf8");
    expect(JSON.parse(decoded)).toMatchObject({
      access_token: session.access_token,
      refresh_token: session.refresh_token
    });
  });

  it("chunks a long session into numbered cookies that reassemble", () => {
    const longSession = {
      ...session,
      access_token: `eyJ.${"a".repeat(5000)}`,
      user: { ...session.user, app_metadata: { note: "x".repeat(2000) } }
    };
    const cookies = buildSsrSessionCookies(longSession, "http://127.0.0.1:54321");
    expect(cookies.length).toBeGreaterThan(1);
    expect(cookies[0].name).toBe("sb-127-auth-token.0");
    expect(cookies[1].name).toBe("sb-127-auth-token.1");
    // The chunk values, re-encoded and joined, must be exactly the
    // single-cookie value @supabase/ssr would have written.
    const expectedValue = `base64-${Buffer.from(JSON.stringify(longSession), "utf8").toString("base64url")}`;
    const reassembled = cookies.map((c) => encodeURIComponent(c.value)).join("");
    expect(reassembled).toBe(encodeURIComponent(expectedValue));
  });
});

describe("chunkCookieValue", () => {
  it("returns a single cookie when the value fits", () => {
    expect(chunkCookieValue("sb-127-auth-token", "base64-abc")).toEqual([
      { name: "sb-127-auth-token", value: "base64-abc" }
    ]);
  });

  it("splits a long value into numbered chunks that reassemble exactly", () => {
    const value = `base64-${"n".repeat(6000)}`;
    const chunks = chunkCookieValue("sb-127-auth-token", value);
    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach((chunk, i) => {
      expect(chunk.name).toBe(`sb-127-auth-token.${i}`);
      expect(encodeURIComponent(chunk.value).length).toBeLessThanOrEqual(3180);
    });
    const reassembled = chunks.map((c) => encodeURIComponent(c.value)).join("");
    expect(reassembled).toBe(encodeURIComponent(value));
  });

  it("does not split on a percent-escape boundary", () => {
    // A value whose URI-encoded form is all %XX escapes (multi-byte chars).
    const value = "é".repeat(2000);
    const chunks = chunkCookieValue("sb-127-auth-token", value);
    chunks.forEach((chunk) => {
      expect(() => decodeURIComponent(encodeURIComponent(chunk.value))).not.toThrow();
    });
    const reassembled = chunks.map((c) => encodeURIComponent(c.value)).join("");
    expect(reassembled).toBe(encodeURIComponent(value));
  });

  it("trims a chunk head that ends mid-escape instead of cutting the escape", () => {
    // The 3180-char boundary lands inside the %C3 of an "é": the "%" sits
    // at index 3178, inside the last 3 chars of the head, so the head is
    // trimmed to the ASCII run before it.
    const value = `${"a".repeat(3178)}${"é".repeat(100)}`;
    const chunks = chunkCookieValue("sb-127-auth-token", value);
    expect(chunks).toHaveLength(2);
    expect(chunks[0].value).toBe("a".repeat(3178));
    expect(chunks[1].value).toBe("é".repeat(100));
    const reassembled = chunks.map((c) => encodeURIComponent(c.value)).join("");
    expect(reassembled).toBe(encodeURIComponent(value));
  });

  it("trims a split multi-byte head that fails to decode", () => {
    // The 3180-char boundary lands after the %C3 of an "é" (the "%" sits at
    // index 3177, NOT inside the last 3 chars, so the escape trim above does
    // not fire) and the head ends mid-character, so decodeURIComponent
    // throws and the recovery path trims the dangling %XX instead.
    const value = `${"a".repeat(3177)}é${"b".repeat(100)}`;
    const chunks = chunkCookieValue("sb-127-auth-token", value);
    expect(chunks).toHaveLength(2);
    expect(chunks[0].value).toBe("a".repeat(3177));
    expect(chunks[1].value).toBe(`é${"b".repeat(100)}`);
    const reassembled = chunks.map((c) => encodeURIComponent(c.value)).join("");
    expect(reassembled).toBe(encodeURIComponent(value));
  });

  it("throws when a chunk head is too short to trim a dangling escape", () => {
    // A 3-char chunk head "%C3" fails to decode and has no room to trim
    // (length 3 is not > 3), so the URIError propagates.
    expect(() => chunkCookieValue("sb-127-auth-token", "éé", 3)).toThrow(URIError);
  });
});

describe("isLoginRedirect", () => {
  const appUrl = "http://localhost:3000";

  it("flags the absolute login Location the proxy sends", () => {
    // src/proxy.ts builds the unauthenticated redirect with
    // NextResponse.redirect on a cloned nextUrl, so the Location is absolute.
    expect(
      isLoginRedirect("http://localhost:3000/login?redirectTo=%2Fdashboard%2Fwebchat", appUrl)
    ).toBe(true);
  });

  it("flags a relative login redirect", () => {
    expect(isLoginRedirect("/login?redirectTo=/dashboard", appUrl)).toBe(true);
    expect(isLoginRedirect("/login", appUrl)).toBe(true);
  });

  it("does not flag a plan-gate redirect to another dashboard page", () => {
    expect(isLoginRedirect("http://localhost:3000/dashboard/billing", appUrl)).toBe(false);
    expect(isLoginRedirect("/dashboard/billing", appUrl)).toBe(false);
  });

  it("does not flag a path that merely starts with /login", () => {
    expect(isLoginRedirect("/loginx", appUrl)).toBe(false);
    expect(isLoginRedirect("http://localhost:3000/login-help", appUrl)).toBe(false);
  });

  it("does not flag a null or unparseable Location", () => {
    expect(isLoginRedirect(null, appUrl)).toBe(false);
    expect(isLoginRedirect("http://[", appUrl)).toBe(false);
  });
});

describe("findServerLogErrorsSince", () => {
  it("finds Error lines written after the baseline when earlier lines are multibyte", () => {
    // logBaseline records a BYTE offset; slicing the decoded string by it
    // drops the "Error:" prefix whenever non-ASCII text before the baseline
    // makes byte and char counts differ (here 72 bytes vs 67 chars).
    const before = "- ready started server on 0.0.0.0:3000\nGET /dashboard 200 — café ☕\n";
    const after = "Error: Cannot read properties of undefined (reading 'map')\n";
    const log = Buffer.from(`${before}${after}`, "utf8");
    const baseline = Buffer.byteLength(before, "utf8");
    expect(findServerLogErrorsSince(log, baseline)).toEqual([
      "Error: Cannot read properties of undefined (reading 'map')"
    ]);
  });

  it("is clean when nothing after the baseline is an error", () => {
    const before = "GET /dashboard 200 — café ☕\n";
    const after = "GET /dashboard/webchat 200 in 98ms\n";
    const log = Buffer.from(`${before}${after}`, "utf8");
    expect(findServerLogErrorsSince(log, Buffer.byteLength(before, "utf8"))).toEqual([]);
  });

  it("finds all errors from a zero baseline", () => {
    const log = Buffer.from("Error: first\n- ok\nError: second\n", "utf8");
    expect(findServerLogErrorsSince(log, 0)).toEqual(["Error: first", "Error: second"]);
  });

  it("is clean for a baseline at the end of the log", () => {
    const log = Buffer.from("Error: before the check\n", "utf8");
    expect(findServerLogErrorsSince(log, log.length)).toEqual([]);
  });
});

describe("findServerLogErrors", () => {
  it("finds Error: lines", () => {
    const log = [
      "- ready started server on 0.0.0.0:3000",
      "Error: Cannot read properties of undefined (reading 'map')",
      "    at DashboardWebchatPage (./src/app/dashboard/webchat/page.tsx:42:11)",
      "- info: compiled successfully"
    ].join("\n");
    expect(findServerLogErrors(log)).toEqual([
      "Error: Cannot read properties of undefined (reading 'map')"
    ]);
  });

  it("is clean for a normal server log", () => {
    const log = [
      "- ready started server on 0.0.0.0:3000",
      "GET /dashboard 200 in 123ms",
      "GET /dashboard/webchat 200 in 98ms"
    ].join("\n");
    expect(findServerLogErrors(log)).toEqual([]);
  });

  it("is clean for an empty log", () => {
    expect(findServerLogErrors("")).toEqual([]);
  });
});

describe("RENDER_SMOKE_ROUTES", () => {
  it("covers the brief's dashboard routes", () => {
    const paths = RENDER_SMOKE_ROUTES.map((r) => r.path);
    for (const path of [
      "/dashboard",
      "/dashboard/webchat",
      "/dashboard/messenger",
      "/dashboard/whatsapp",
      "/dashboard/messages",
      "/dashboard/customers",
      "/dashboard/calls",
      "/dashboard/agents",
      "/dashboard/aiflows",
      "/dashboard/analytics",
      "/dashboard/bookings",
      "/dashboard/billing",
      "/dashboard/settings",
      "/dashboard/notifications",
      "/dashboard/memory",
      "/dashboard/tasks"
    ]) {
      expect(paths).toContain(path);
    }
  });

  it("covers the settings subpages", () => {
    const paths = RENDER_SMOKE_ROUTES.map((r) => r.path);
    for (const sub of ["account", "business", "channels", "coworker", "number", "sidebar", "team"]) {
      expect(paths).toContain(`/dashboard/settings/${sub}`);
    }
  });

  it("covers the public pricing pages", () => {
    const byPath = new Map(RENDER_SMOKE_ROUTES.map((r) => [r.path, r]));
    expect(byPath.get("/pricing")?.public).toBe(true);
    expect(byPath.get("/es/pricing")?.public).toBe(true);
  });

  it("marks every dashboard route as authenticated", () => {
    for (const route of RENDER_SMOKE_ROUTES) {
      if (route.path.startsWith("/dashboard")) {
        expect(route.public).not.toBe(true);
      }
    }
  });

  it("lists the error markers the check looks for", () => {
    expect(RENDER_ERROR_MARKERS).toEqual([
      "Something went wrong on our side",
      "Algo salió mal de nuestro lado",
      "Application error",
      "Error reference:",
      "Referencia del error:",
      "passed directly to Client Components"
    ]);
  });
});
