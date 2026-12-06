import { describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));

import { lookup } from "node:dns/promises";
import type { Dispatcher } from "undici";
import { assertPublicFeedUrl, fetchIcsFeed } from "@/lib/setmore/feed";

const FEED_MAX_BYTES = 2_000_000;

const PUBLIC = async () => ["1.1.1.1"];

const FEED_PUBLIC = "93.184.216.34";
const FEED_PRIVATE = "10.0.0.5";

/** Stateful fake DNS for the guardedFetch path: one answer list per call. */
function makeFeedLookup(answers: string[][]) {
  let calls = 0;
  return async (_hostname: string): Promise<string[]> => {
    const answer = answers[Math.min(calls, answers.length - 1)];
    calls += 1;
    return [...answer];
  };
}

type CannedFeedResponse = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
};

/**
 * Minimal fake undici dispatcher for the guardedFetch path. Drives the
 * dispatch handler the same way the real agent would (request start,
 * response start, data, end) so guardedFetch sees a faithful hop.
 */
function makeFeedDispatcher(canned: CannedFeedResponse[]) {
  const requests: Array<{ origin: string; path: string }> = [];
  let calls = 0;
  const dispatcher = {
    dispatch(
      options: Dispatcher.DispatchOptions,
      handler: Dispatcher.DispatchHandler
    ): boolean {
      requests.push({ origin: String(options.origin ?? ""), path: options.path });
      const response = canned[Math.min(calls, canned.length - 1)];
      calls += 1;
      const controller = { abort: (_reason?: unknown) => undefined };
      handler.onRequestStart?.(
        controller as unknown as Dispatcher.DispatchController,
        null
      );
      handler.onResponseStart?.(
        controller as unknown as Dispatcher.DispatchController,
        response.status,
        response.headers ?? {},
        "OK"
      );
      if (response.body !== undefined) {
        handler.onResponseData?.(
          controller as unknown as Dispatcher.DispatchController,
          Buffer.from(response.body)
        );
      }
      handler.onResponseEnd?.(
        controller as unknown as Dispatcher.DispatchController,
        {}
      );
      return true;
    }
  };
  return {
    dispatcher: dispatcher as unknown as Dispatcher,
    requests,
    calls: () => calls
  };
}

function errorDetail(result: Awaited<ReturnType<typeof fetchIcsFeed>>): string {
  if (result.kind !== "error") throw new Error(`expected an error, got ${result.kind}`);
  return result.detail;
}

function response(status: number, body = "BEGIN:VCALENDAR", headers: Record<string, string> = {}) {
  return new Response(body, { status, headers });
}

describe("assertPublicFeedUrl", () => {
  it("refuses an empty feed, a private answer, and an empty DNS result", async () => {
    await expect(assertPublicFeedUrl("   ")).rejects.toThrow(/empty/);
    await expect(assertPublicFeedUrl("https://setmore.com/feed.ics", async () => ["10.0.0.1"])).rejects.toThrow(
      /public/
    );
    await expect(assertPublicFeedUrl("https://setmore.com/feed.ics", async () => [])).rejects.toThrow(/public/);
    await expect(
      assertPublicFeedUrl("https://setmore.com/feed.ics", async () => ["::ffff:169.254.169.254"])
    ).rejects.toThrow(/public/);
    await expect(assertPublicFeedUrl("https://[::ffff:127.0.0.1]/secret.ics", PUBLIC)).rejects.toThrow(/public/);
  });

  it("accepts a public host and a public IP literal without DNS", async () => {
    expect(await assertPublicFeedUrl("https://setmore.com/feed.ics", PUBLIC)).toBe(
      "https://setmore.com/feed.ics"
    );
    expect(await assertPublicFeedUrl("https://8.8.8.8/feed.ics", async () => {
      throw new Error("dns should not run");
    })).toBe("https://8.8.8.8/feed.ics");
  });
});

describe("fetchIcsFeed", () => {
  it("returns the body and etag", async () => {
    const fetchImpl = vi.fn(async () => response(200, "CAL", { etag: "abc" }));
    const result = await fetchIcsFeed("https://setmore.com/feed.ics", { fetchImpl, lookup: PUBLIC });
    expect(result).toEqual({ kind: "ok", body: "CAL", etag: "abc", url: "https://setmore.com/feed.ics" });
  });

  it("sends If-None-Match and honors 304", async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      expect((init.headers as Record<string, string>)["if-none-match"]).toBe("abc");
      return {
        status: 304,
        ok: false,
        headers: { get: () => null },
        text: async () => ""
      } as unknown as Response;
    });
    const result = await fetchIcsFeed("https://setmore.com/feed.ics", {
      etag: "abc",
      fetchImpl,
      lookup: PUBLIC
    });
    expect(result).toEqual({ kind: "not_modified" });
  });

  it("follows a relative redirect onto a public host", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response(302, "", { location: "/next.ics" }))
      .mockResolvedValueOnce(response(200, "BODY"));
    const result = await fetchIcsFeed("https://cdn.example/old.ics", { fetchImpl, lookup: PUBLIC });
    expect(result).toMatchObject({ kind: "ok", body: "BODY", url: "https://cdn.example/next.ics" });
  });

  it("stops on a missing location, too many hops, a private hop, and a bad status", async () => {
    const missing = vi.fn(async () => response(302, ""));
    expect(
      errorDetail(await fetchIcsFeed("https://setmore.com/a.ics", { fetchImpl: missing, lookup: PUBLIC }))
    ).toMatch(/redirected/);

    const loop = vi.fn(async () => response(302, "", { location: "https://setmore.com/b.ics" }));
    expect(
      errorDetail(await fetchIcsFeed("https://setmore.com/a.ics", { fetchImpl: loop, lookup: PUBLIC }))
    ).toMatch(/redirected/);

    const priv = vi.fn(async () => response(302, "", { location: "https://127.0.0.1/secret.ics" }));
    expect(
      errorDetail(await fetchIcsFeed("https://setmore.com/a.ics", { fetchImpl: priv, lookup: PUBLIC }))
    ).toMatch(/public|https/);

    const down = vi.fn(async () => response(500, "nope"));
    expect(
      errorDetail(await fetchIcsFeed("https://setmore.com/a.ics", { fetchImpl: down, lookup: PUBLIC }))
    ).toMatch(/500/);
  });

  it("reports a fetch failure, a huge declared length, and a huge body", async () => {
    expect(
      errorDetail(
        await fetchIcsFeed("https://setmore.com/a.ics", {
          fetchImpl: async () => {
            throw new Error("timed out");
          },
          lookup: PUBLIC
        })
      )
    ).toBe("timed out");
    expect(
      errorDetail(
        await fetchIcsFeed("https://setmore.com/a.ics", {
          fetchImpl: async () => {
            throw "down";
          },
          lookup: PUBLIC
        })
      )
    ).toBe("feed fetch failed");
    expect(
      errorDetail(
        await fetchIcsFeed("https://setmore.com/a.ics", {
          fetchImpl: async () => response(200, "", { "content-length": String(FEED_MAX_BYTES + 1) }),
          lookup: PUBLIC
        })
      )
    ).toMatch(/too large/);
    expect(
      errorDetail(
        await fetchIcsFeed("https://setmore.com/a.ics", {
          fetchImpl: async () => response(200, "x".repeat(FEED_MAX_BYTES + 1)),
          lookup: PUBLIC
        })
      )
    ).toMatch(/too large/);
  });

  it("returns the blocked-host message and a non-error lookup failure", async () => {
    const blocked = await fetchIcsFeed("https://localhost/feed.ics", { lookup: PUBLIC });
    expect(blocked.kind).toBe("error");
    const weird = await fetchIcsFeed("https://setmore.com/a.ics", {
      lookup: async () => {
        throw "nope";
      }
    });
    expect(weird).toEqual({ kind: "error", detail: "nope" });
  });

  it("uses the default DNS lookup when the caller does not inject one", async () => {
    vi.mocked(lookup).mockResolvedValue([{ address: "1.1.1.1", family: 4 }] as never);
    const fetchImpl = vi.fn(async () => response(200, "CAL"));
    const result = await fetchIcsFeed("https://setmore.com/feed.ics", { fetchImpl });
    expect(result).toMatchObject({ kind: "ok", body: "CAL" });
    expect(lookup).toHaveBeenCalled();
  });

  it("reports a non-error thrown while checking a redirect", async () => {
    let calls = 0;
    const lookupImpl = async () => {
      calls += 1;
      if (calls > 1) throw "dns string";
      return ["1.1.1.1"];
    };
    const fetchImpl = vi.fn(async () => response(302, "", { location: "https://cdn.example/next.ics" }));
    const result = await fetchIcsFeed("https://setmore.com/a.ics", { fetchImpl, lookup: lookupImpl });
    expect(result).toEqual({ kind: "error", detail: "dns string" });
  });

  it("ignores a non-numeric content length and a null etag", async () => {
    const fetchImpl = vi.fn(async () => response(200, "OK", { "content-length": "nope" }));
    const result = await fetchIcsFeed("https://setmore.com/a.ics", { fetchImpl, lookup: PUBLIC });
    expect(result).toMatchObject({ kind: "ok", body: "OK", etag: null });
  });
});

describe("guardedFetch adoption (CodeQL #126)", () => {
  it("refuses a public-looking host that resolves to 10.0.0.5", async () => {
    // The pre-check sees the public answer first; guardedFetch re-resolves
    // and pins the connection, so the private second answer is refused
    // before any bytes leave the process. This is the TOCTOU the
    // pre-check alone cannot close.
    const { dispatcher, calls } = makeFeedDispatcher([{ status: 200, body: "CAL" }]);
    const res = await fetchIcsFeed("https://feed.example.com/feed.ics", {
      lookup: makeFeedLookup([[FEED_PUBLIC], [FEED_PRIVATE]]),
      dispatcher
    });
    expect(res).toEqual({ kind: "error", detail: "private_address" });
    expect(calls()).toBe(0);
  });

  it("refuses a redirect to http://169.254.169.254/", async () => {
    const { dispatcher, calls } = makeFeedDispatcher([
      { status: 302, headers: { location: "http://169.254.169.254/latest" } }
    ]);
    const res = await fetchIcsFeed("https://feed.example.com/feed.ics", {
      lookup: makeFeedLookup([[FEED_PUBLIC]]),
      dispatcher
    });
    expect(res).toEqual({ kind: "error", detail: "invalid_url" });
    expect(calls()).toBe(1);
  });

  it("refuses a redirect to a host that resolves private on the second lookup", async () => {
    const { dispatcher, calls } = makeFeedDispatcher([
      { status: 302, headers: { location: "https://evil.example.com/feed.ics" } }
    ]);
    const res = await fetchIcsFeed("https://feed.example.com/feed.ics", {
      lookup: makeFeedLookup([[FEED_PUBLIC], [FEED_PUBLIC], [FEED_PRIVATE]]),
      dispatcher
    });
    expect(res).toEqual({ kind: "error", detail: "private_address" });
    expect(calls()).toBe(1);
  });

  it("fetches through guardedFetch when the host stays public", async () => {
    const { dispatcher, requests } = makeFeedDispatcher([
      { status: 200, body: "CAL", headers: { etag: '"v1"' } }
    ]);
    const res = await fetchIcsFeed("https://feed.example.com/feed.ics", {
      lookup: makeFeedLookup([[FEED_PUBLIC]]),
      dispatcher
    });
    expect(res).toMatchObject({ kind: "ok", body: "CAL", etag: '"v1"' });
    expect(requests).toHaveLength(1);
    expect(requests[0].origin).toBe("https://feed.example.com");
    expect(requests[0].path).toBe("/feed.ics");
  });
});
