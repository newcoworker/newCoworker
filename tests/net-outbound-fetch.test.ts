import http from "node:http";
import { describe, expect, it } from "vitest";
import type { Dispatcher } from "undici";
import {
  buildPinnedAgent,
  createPinnedLookup,
  guardedFetch,
} from "../src/lib/net/outbound-fetch";

type LookupAnswer = { address: string; family: number };

type CannedResponse = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
};

type RecordedRequest = {
  origin: string;
  path: string;
  method: string;
  body: unknown;
};

const PUBLIC = { address: "93.184.216.34", family: 4 };
const PRIVATE = { address: "10.0.0.5", family: 4 };
const LINK_LOCAL = { address: "169.254.169.254", family: 4 };

function makeFakeLookup(answers: LookupAnswer[][]) {
  let calls = 0;
  const lookup = async (
    _hostname: string,
    _options: { all: true },
  ): Promise<LookupAnswer[]> => {
    const answer = answers[Math.min(calls, answers.length - 1)];
    calls += 1;
    return answer.map((a) => ({ ...a }));
  };
  return { lookup, calls: () => calls };
}

function makeFakeDispatcher(
  canned: CannedResponse[] | ((request: RecordedRequest) => CannedResponse),
) {
  const requests: RecordedRequest[] = [];
  let callCount = 0;
  const dispatcher = {
    dispatch(
      options: Dispatcher.DispatchOptions,
      handler: Dispatcher.DispatchHandler,
    ): boolean {
      const request: RecordedRequest = {
        origin: String(options.origin ?? ""),
        path: options.path,
        method: options.method,
        body: options.body ?? null,
      };
      requests.push(request);
      const response =
        typeof canned === "function"
          ? canned(request)
          : canned[Math.min(callCount, canned.length - 1)];
      callCount += 1;
      const controller = { abort: (_reason?: unknown) => undefined };
      handler.onRequestStart?.(
        controller as unknown as Dispatcher.DispatchController,
        null,
      );
      handler.onResponseStart?.(
        controller as unknown as Dispatcher.DispatchController,
        response.status,
        response.headers ?? {},
        "OK",
      );
      if (response.body) {
        handler.onResponseData?.(
          controller as unknown as Dispatcher.DispatchController,
          Buffer.from(response.body),
        );
      }
      handler.onResponseEnd?.(
        controller as unknown as Dispatcher.DispatchController,
        {},
      );
      return true;
    },
    close: () => Promise.resolve(),
    destroy: () => Promise.resolve(),
  };
  return {
    dispatcher: dispatcher as unknown as Dispatcher,
    requests,
    calls: () => callCount,
  };
}

function makeHangingDispatcher() {
  const dispatcher = {
    dispatch(
      _options: Dispatcher.DispatchOptions,
      handler: Dispatcher.DispatchHandler,
    ): boolean {
      const controller = { abort: (_reason?: unknown) => undefined };
      handler.onRequestStart?.(
        controller as unknown as Dispatcher.DispatchController,
        null,
      );
      return true;
    },
    close: () => Promise.resolve(),
    destroy: () => Promise.resolve(),
  };
  return dispatcher as unknown as Dispatcher;
}

describe("guardedFetch happy path", () => {
  it("fetches a public URL and returns the response", async () => {
    const { lookup, calls } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 200, headers: { "content-type": "text/plain" }, body: "ok" },
    ]);
    const response = await guardedFetch(
      "https://example.com/ok",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(calls()).toBe(1);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].origin).toBe("https://example.com");
    expect(fake.requests[0].path).toBe("/ok");
    expect(fake.requests[0].method).toBe("GET");
  });

  it("accepts a URL object", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    const response = await guardedFetch(new URL("https://example.com/ok"), {}, {
      lookup,
      dispatcher: fake.dispatcher,
    });
    expect(response.status).toBe(200);
  });

  it("rejects http by default and allows it with allowHttp", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    await expect(
      guardedFetch(
        "http://example.com/ok",
        {},
        { lookup, dispatcher: fake.dispatcher },
      ),
    ).rejects.toThrow("invalid_url");
    expect(fake.calls()).toBe(0);
    const response = await guardedFetch(
      "http://example.com/ok",
      {},
      { lookup, dispatcher: fake.dispatcher, allowHttp: true },
    );
    expect(response.status).toBe(200);
  });

  it("rejects an already-aborted signal before resolving", async () => {
    const { lookup, calls } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      guardedFetch(
        "https://example.com/ok",
        { signal: controller.signal },
        { lookup, dispatcher: fake.dispatcher },
      ),
    ).rejects.toThrowError(expect.objectContaining({ name: "AbortError" }));
    expect(calls()).toBe(0);
    expect(fake.calls()).toBe(0);
  });

  it("times out a hung request", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    await expect(
      guardedFetch(
        "https://example.com/ok",
        {},
        { lookup, dispatcher: makeHangingDispatcher(), timeoutMs: 50 },
      ),
    ).rejects.toThrowError(expect.objectContaining({ name: "TimeoutError" }));
  });

  it("passes an external signal through to the fetch", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    const controller = new AbortController();
    const response = await guardedFetch(
      "https://example.com/ok",
      { signal: controller.signal },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
  });
});

describe("guardedFetch DNS vetting", () => {
  it("refuses a DNS answer mixing a public address with 10.0.0.5", async () => {
    const { lookup, calls } = makeFakeLookup([[{ ...PUBLIC }, { ...PRIVATE }]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    await expect(
      guardedFetch(
        "https://example.com/ok",
        {},
        { lookup, dispatcher: fake.dispatcher },
      ),
    ).rejects.toThrow("private_address");
    expect(calls()).toBe(1);
    expect(fake.calls()).toBe(0);
  });

  it("refuses a DNS answer that is only a private address", async () => {
    const { lookup } = makeFakeLookup([[PRIVATE]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    await expect(
      guardedFetch(
        "https://example.com/ok",
        {},
        { lookup, dispatcher: fake.dispatcher },
      ),
    ).rejects.toThrow("private_address");
    expect(fake.calls()).toBe(0);
  });

  it("throws dns_failure when the lookup throws", async () => {
    const lookup = async (): Promise<LookupAnswer[]> => {
      throw new Error("ENOTFOUND");
    };
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    await expect(
      guardedFetch(
        "https://example.com/ok",
        {},
        { lookup, dispatcher: fake.dispatcher },
      ),
    ).rejects.toThrow("dns_failure");
    expect(fake.calls()).toBe(0);
  });

  it("throws dns_failure on an empty DNS answer", async () => {
    const { lookup } = makeFakeLookup([[]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    await expect(
      guardedFetch(
        "https://example.com/ok",
        {},
        { lookup, dispatcher: fake.dispatcher },
      ),
    ).rejects.toThrow("dns_failure");
    expect(fake.calls()).toBe(0);
  });

  it("resolves once per hop even when the lookup would answer differently", async () => {
    const { lookup, calls } = makeFakeLookup([[PUBLIC], [PRIVATE]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    const response = await guardedFetch(
      "https://example.com/ok",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(calls()).toBe(1);
  });
});

describe("guardedFetch redirects", () => {
  it("follows a relative redirect on the same origin", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 302, headers: { location: "/next" } },
      { status: 200, body: "landed" },
    ]);
    const response = await guardedFetch(
      "https://example.com/start",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("landed");
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].path).toBe("/next");
    expect(fake.requests[1].origin).toBe("https://example.com");
  });

  it("refuses a redirect to 169.254.169.254", async () => {
    const { lookup, calls } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 302, headers: { location: "https://169.254.169.254/latest" } },
      { status: 200, body: "never" },
    ]);
    await expect(
      guardedFetch(
        "https://example.com/start",
        {},
        { lookup, dispatcher: fake.dispatcher },
      ),
    ).rejects.toThrow("invalid_url");
    expect(calls()).toBe(1);
    expect(fake.calls()).toBe(1);
  });

  it("refuses a redirect to a hostname that resolves to 169.254.169.254", async () => {
    const { lookup, calls } = makeFakeLookup([[PUBLIC], [LINK_LOCAL]]);
    const fake = makeFakeDispatcher([
      { status: 302, headers: { location: "https://internal.example.com/x" } },
      { status: 200, body: "never" },
    ]);
    await expect(
      guardedFetch(
        "https://example.com/start",
        {},
        { lookup, dispatcher: fake.dispatcher },
      ),
    ).rejects.toThrow("private_address");
    expect(calls()).toBe(2);
    expect(fake.calls()).toBe(1);
  });

  it("returns a redirect response with no Location header", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 302, headers: {} }]);
    const response = await guardedFetch(
      "https://example.com/start",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(302);
    expect(fake.calls()).toBe(1);
  });

  it("throws too_many_redirects after maxRedirects", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 302, headers: { location: "/next" } },
    ]);
    await expect(
      guardedFetch(
        "https://example.com/start",
        {},
        { lookup, dispatcher: fake.dispatcher, maxRedirects: 3 },
      ),
    ).rejects.toThrow("too_many_redirects");
    expect(fake.calls()).toBe(4);
  });

  it("downgrades a POST to GET with no body on 303", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 303, headers: { location: "/next" } },
      { status: 200, body: "landed" },
    ]);
    const response = await guardedFetch(
      "https://example.com/start",
      { method: "POST", body: "payload" },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0].method).toBe("POST");
    expect(fake.requests[1].method).toBe("GET");
    expect(fake.requests[1].body).toBeNull();
  });

  it("downgrades a POST to GET on 301 and 302", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher((request) => {
      if (request.path === "/start") {
        return { status: 301, headers: { location: "/next" } };
      }
      return { status: 200, body: "landed" };
    });
    await guardedFetch(
      "https://example.com/start",
      { method: "POST", body: "payload" },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(fake.requests[1].method).toBe("GET");
    expect(fake.requests[1].body).toBeNull();
  });

  it("keeps a GET unchanged on 301 and 302", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher((request) => {
      if (request.path === "/start") {
        return { status: 302, headers: { location: "/next" } };
      }
      return { status: 200, body: "landed" };
    });
    await guardedFetch(
      "https://example.com/start",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(fake.requests[1].method).toBe("GET");
  });

  it("preserves method and body on 307 and 308", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher((request) => {
      if (request.path === "/start") {
        return { status: 307, headers: { location: "/next" } };
      }
      if (request.path === "/next") {
        return { status: 308, headers: { location: "/final" } };
      }
      return { status: 200, body: "landed" };
    });
    const response = await guardedFetch(
      "https://example.com/start",
      { method: "POST", body: "payload" },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(fake.requests).toHaveLength(3);
    expect(fake.requests[1].method).toBe("POST");
    expect(fake.requests[1].body).toBe("payload");
    expect(fake.requests[2].method).toBe("POST");
    expect(fake.requests[2].body).toBe("payload");
  });
});

describe("pinned lookup", () => {
  it("returns the same vetted addresses on repeated calls and never re-consults", async () => {
    const pinned = createPinnedLookup([PUBLIC, { address: "2606:4700::1111", family: 6 }]);
    const first = await new Promise<LookupAnswer[]>((resolve, reject) => {
      pinned("example.com", { all: true, hints: 0 } as never, (err, addresses) =>
        err ? reject(err) : resolve(addresses as LookupAnswer[]),
      );
    });
    const second = await new Promise<LookupAnswer[]>((resolve, reject) => {
      pinned("other.example.com", { all: true, hints: 0 } as never, (err, addresses) =>
        err ? reject(err) : resolve(addresses as LookupAnswer[]),
      );
    });
    expect(first).toEqual([PUBLIC, { address: "2606:4700::1111", family: 6 }]);
    expect(second).toEqual(first);
  });

  it("pins the connection to the vetted address even for an unresolvable hostname", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pinned-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const agent = buildPinnedAgent([{ address: "127.0.0.1", family: 4 }]);
    try {
      const response = await agent.request({
        origin: `http://guarded-test.invalid:${port}`,
        path: "/",
        method: "GET",
      });
      expect(response.statusCode).toBe(200);
      expect(await response.body.text()).toBe("pinned-ok");
      const again = await agent.request({
        origin: `http://guarded-test.invalid:${port}`,
        path: "/",
        method: "GET",
      });
      expect(again.statusCode).toBe(200);
      expect(await again.body.text()).toBe("pinned-ok");
    } finally {
      await agent.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
