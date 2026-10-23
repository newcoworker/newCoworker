/**
 * List-contacts client. The published catalog is empty, so the default
 * call must not touch the network. A test catalog proves the request
 * shape for the day the portal fills the path in.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { listAgelessContacts, type AgelessFetch } from "@/lib/ageless/client";
import type { AgelessApiCatalog } from "@/lib/ageless/catalog";

const CATALOG: AgelessApiCatalog = {
  listContactsPath: "/v1/contacts",
  apiKeyHeader: "X-Api-Key",
  apiKeyPrefix: "Bearer ",
  sinceQueryParam: "updated_since"
};

const BASE = "https://api.example.com/root";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("listAgelessContacts", () => {
  it("does not fetch while the catalog, key, or base URL is missing", async () => {
    const fetchImpl = vi.fn<AgelessFetch>();
    const unpublished = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: BASE,
      since: null,
      fetchImpl
    });
    expect(unpublished).toMatchObject({ ok: false, reason: "api_unpublished" });

    const partial = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: BASE,
      since: null,
      catalog: { ...CATALOG, listContactsPath: null },
      fetchImpl
    });
    expect(partial).toMatchObject({ ok: false, reason: "api_unpublished" });

    const noKey = await listAgelessContacts({
      apiKey: "   ",
      apiBaseUrl: BASE,
      since: null,
      catalog: CATALOG,
      fetchImpl
    });
    expect(noKey).toMatchObject({ ok: false, reason: "missing_credentials" });

    const nullKey = await listAgelessContacts({
      apiKey: null,
      apiBaseUrl: BASE,
      since: null,
      catalog: CATALOG,
      fetchImpl
    });
    expect(nullKey).toMatchObject({ ok: false, reason: "missing_credentials" });

    const noBase = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: "  ",
      since: null,
      catalog: CATALOG,
      fetchImpl
    });
    expect(noBase).toMatchObject({ ok: false, reason: "missing_base_url" });

    const nullBase = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: null,
      since: null,
      catalog: CATALOG,
      fetchImpl
    });
    expect(nullBase).toMatchObject({ ok: false, reason: "missing_base_url" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a private host and a non-public URL before fetching", async () => {
    const fetchImpl = vi.fn<AgelessFetch>();
    const priv = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: "https://10.0.0.5",
      since: null,
      catalog: CATALOG,
      fetchImpl
    });
    expect(priv).toMatchObject({
      ok: false,
      reason: "base_url_rejected",
      message: "API base URL is a private host"
    });
    const bad = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: "http://api.example.com",
      since: null,
      catalog: CATALOG,
      fetchImpl
    });
    expect(bad).toMatchObject({
      ok: false,
      reason: "base_url_rejected",
      message: "API base URL is not a public https URL"
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("GETs the published path with the key header and the since cursor", async () => {
    const fetchImpl = vi.fn<AgelessFetch>(async () =>
      jsonResponse({
        contacts: "nope",
        data: [
          { name: "Ada", phone: "+15555550103" },
          { score: 1 }
        ]
      })
    );
    vi.stubGlobal("fetch", () => {
      throw new Error("global fetch");
    });
    const result = await listAgelessContacts({
      apiKey: "  secret  ",
      apiBaseUrl: `${BASE}/`,
      since: "2026-10-22T00:00:00.000Z",
      catalog: CATALOG,
      fetchImpl
    });
    expect(result).toMatchObject({
      ok: true,
      skipped: 1,
      leads: [{ name: "Ada", phoneE164: "+15555550103" }]
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.example.com/root/v1/contacts?updated_since=2026-10-22T00%3A00%3A00.000Z");
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("manual");
    expect(init.headers).toEqual({ accept: "application/json", "X-Api-Key": "Bearer secret" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("uses global fetch when no implementation is passed, and sends a raw key", async () => {
    const fetchMock = vi.fn(async () => jsonResponse([{ name: "Ada", email: "ada@example.com" }]));
    vi.stubGlobal("fetch", fetchMock);
    const result = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: BASE,
      since: "",
      catalog: { ...CATALOG, listContactsPath: "v1/contacts", apiKeyPrefix: "" }
    });
    expect(result).toMatchObject({ ok: true, skipped: 0, leads: [{ email: "ada@example.com" }] });
    const call = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[0];
    expect(call?.[0]).toBe("https://api.example.com/root/v1/contacts");
    expect((call?.[1]?.headers as Record<string, string> | undefined)?.["X-Api-Key"]).toBe("secret");
  });

  it("treats 204 as an empty list and reports redirects, HTTP errors, and bad JSON", async () => {
    const empty = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: BASE,
      since: null,
      catalog: CATALOG,
      fetchImpl: async () => new Response(null, { status: 204 })
    });
    expect(empty).toEqual({ ok: true, leads: [], skipped: 0 });

    const redirected = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: BASE,
      since: null,
      catalog: CATALOG,
      fetchImpl: async () => new Response(null, { status: 302 })
    });
    expect(redirected).toMatchObject({ ok: false, reason: "http_error", status: 302, message: "Ageless API redirected" });

    const http = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: BASE,
      since: null,
      catalog: CATALOG,
      fetchImpl: async () => new Response("no", { status: 500 })
    });
    expect(http).toMatchObject({ ok: false, reason: "http_error", status: 500, message: "Ageless API returned 500" });

    const badJson = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: BASE,
      since: null,
      catalog: CATALOG,
      fetchImpl: async () => new Response("not-json", { status: 200 })
    });
    expect(badJson).toMatchObject({ ok: false, reason: "invalid_response", message: "Ageless API did not return JSON" });

    for (const body of [null, 42, { contacts: "nope" }]) {
      const missing = await listAgelessContacts({
        apiKey: "secret",
        apiBaseUrl: BASE,
        since: null,
        catalog: CATALOG,
        fetchImpl: async () => jsonResponse(body)
      });
      expect(missing).toMatchObject({ ok: false, reason: "invalid_response" });
    }
  });

  it("maps timeouts, thrown errors, and non-errors to http_error", async () => {
    const aborted = new Error("aborted");
    aborted.name = "AbortError";
    const timeout = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: BASE,
      since: null,
      catalog: CATALOG,
      fetchImpl: async () => {
        throw aborted;
      }
    });
    expect(timeout).toMatchObject({ ok: false, reason: "http_error", message: "Ageless API timed out" });

    const failed = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: BASE,
      since: null,
      catalog: CATALOG,
      fetchImpl: async () => {
        throw new Error("socket hang up");
      }
    });
    expect(failed).toMatchObject({ ok: false, reason: "http_error", message: "socket hang up" });

    const unknown = await listAgelessContacts({
      apiKey: "secret",
      apiBaseUrl: BASE,
      since: null,
      catalog: CATALOG,
      fetchImpl: async () => {
        throw 1;
      }
    });
    expect(unknown).toMatchObject({ ok: false, reason: "http_error", message: "Ageless API unreachable" });
  });

  it("reads the other list keys the portal might use", async () => {
    for (const key of ["results", "patients", "items", "leads"] as const) {
      const result = await listAgelessContacts({
        apiKey: "secret",
        apiBaseUrl: BASE,
        since: null,
        catalog: CATALOG,
        fetchImpl: async () => jsonResponse({ [key]: [{ email: "ada@example.com" }] })
      });
      expect(result).toMatchObject({ ok: true, leads: [{ email: "ada@example.com" }] });
    }
  });
});
