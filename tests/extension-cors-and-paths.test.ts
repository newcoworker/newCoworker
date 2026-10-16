import { describe, expect, it } from "vitest";
import { applyExtensionCors } from "@/lib/extension/cors";
import { isExtensionBearerApiPath } from "@/lib/extension/paths";
import { DASHBOARD_CHAT_RATE } from "@/lib/dashboard-chat/rate";

const ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

describe("extension CORS", () => {
  function allowOrigin(origin: string | null): string | null {
    const headers = origin ? { origin } : undefined;
    const response = applyExtensionCors(
      new Request("https://www.example.com/api/extension/chat", { headers }),
      new Response(null, { status: 204 })
    );
    return response.headers.get("access-control-allow-origin");
  }

  it("allows a chrome-extension origin and no one else", () => {
    expect(allowOrigin(null)).toBeNull();
    expect(allowOrigin("https://evil.example")).toBeNull();
    expect(allowOrigin("chrome-extension://short")).toBeNull();
    expect(allowOrigin(`chrome-extension://${"q".repeat(32)}`)).toBeNull();
    expect(allowOrigin(ORIGIN)).toBe(ORIGIN);
  });

  it("copies the response and adds the allow header", async () => {
    const request = new Request("https://www.example.com/api/extension/chat", {
      headers: { origin: ORIGIN }
    });
    const response = applyExtensionCors(
      request,
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual({ ok: true });

    const bare = applyExtensionCors(new Request("https://www.example.com/api/extension/chat"), new Response(null, { status: 204 }));
    expect(bare.headers.get("access-control-allow-origin")).toBeNull();
    expect(bare.headers.get("cache-control")).toBe("no-store");
  });
});

describe("extension API paths", () => {
  it("matches the extension prefix and not a lookalike", () => {
    expect(isExtensionBearerApiPath("/api/extension/chat")).toBe(true);
    expect(isExtensionBearerApiPath("/api/extension/auth/token")).toBe(true);
    expect(isExtensionBearerApiPath("/api/extension")).toBe(false);
    expect(isExtensionBearerApiPath("/api/extension-evil")).toBe(false);
    expect(isExtensionBearerApiPath("/api/dashboard/chat")).toBe(false);
  });
});

describe("dashboard chat rate", () => {
  it("is the shared 30 messages per five minutes bucket", () => {
    expect(DASHBOARD_CHAT_RATE).toEqual({ interval: 5 * 60 * 1000, maxRequests: 30 });
  });
});
