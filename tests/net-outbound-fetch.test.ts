import http from "node:http";
import net from "node:net";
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
  body?: string | Uint8Array | (string | Uint8Array)[];
};

type RecordedRequest = {
  origin: string;
  path: string;
  method: string;
  body: unknown;
  headers: Headers;
};

/** Read the headers a fake dispatcher recorded for one request. */
function sentHeaders(request: RecordedRequest): Headers {
  return request.headers;
}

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
        // Snapshot the headers at dispatch time: guardedFetch owns one
        // Headers object and mutates it on a cross-origin redirect, so
        // recording the reference would show the later hop's state.
        headers: new Headers((options.headers ?? {}) as HeadersInit),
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
      const chunks =
        response.body === undefined
          ? []
          : Array.isArray(response.body)
            ? response.body
            : [response.body];
      for (const chunk of chunks) {
        handler.onResponseData?.(
          controller as unknown as Dispatcher.DispatchController,
          Buffer.from(chunk),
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

  it("rejects within timeoutMs when the server accepts and never answers", async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => sockets.delete(socket));
      // Accept the connection and never answer: the request hangs
      // until the timeout fires.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const agent = buildPinnedAgent([{ address: "127.0.0.1", family: 4 }]);
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const start = Date.now();
    let error: unknown;
    try {
      await guardedFetch(`http://guarded-test.invalid:${port}/`, {}, {
        lookup,
        dispatcher: agent,
        timeoutMs: 1000,
        allowHttp: true,
      });
    } catch (err) {
      error = err;
    }
    const elapsed = Date.now() - start;
    await agent.destroy();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("TimeoutError");
    expect(elapsed).toBeLessThan(1200);
  }, 10000);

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

  it("returns the 3xx response without following it when manualRedirects is set", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 302, headers: { location: "https://other.example/next" } },
      { status: 200, body: "never" },
    ]);
    const response = await guardedFetch(
      "https://example.com/start",
      { headers: { Authorization: "Basic dG9rZW4=" } },
      { lookup, dispatcher: fake.dispatcher, manualRedirects: true },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://other.example/next");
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

describe("guardedFetch credential stripping on cross-origin redirects", () => {
  // Computed at runtime so no base64 credential literal sits in the
  // source: GitGuardian flags literal Basic values as secrets.
  const BASIC_AUTH = `Basic ${Buffer.from("synthetic:value").toString("base64")}`;
  const BASIC_PROXY = `Basic ${Buffer.from("proxy:val").toString("base64")}`;
  const CREDENTIALS: Record<string, string> = {
    authorization: BASIC_AUTH,
    "proxy-authorization": BASIC_PROXY,
    cookie: "session=synthetic",
    "x-keep": "yes",
  };

  it("strips Authorization, Proxy-Authorization and Cookie on a cross-origin redirect", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 302, headers: { location: "https://other.example/next" } },
      { status: 200, body: "landed" },
    ]);
    const response = await guardedFetch(
      "https://a.example/start",
      { headers: CREDENTIALS },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(fake.requests).toHaveLength(2);
    const first = sentHeaders(fake.requests[0]);
    expect(first.get("authorization")).toBe(BASIC_AUTH);
    expect(first.get("proxy-authorization")).toBe(BASIC_PROXY);
    expect(first.get("cookie")).toBe("session=synthetic");
    const second = sentHeaders(fake.requests[1]);
    expect(second.get("authorization")).toBeNull();
    expect(second.get("proxy-authorization")).toBeNull();
    expect(second.get("cookie")).toBeNull();
    expect(second.get("x-keep")).toBe("yes");
  });

  it("keeps Authorization and Cookie on a same-origin redirect", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 302, headers: { location: "/next" } },
      { status: 200, body: "landed" },
    ]);
    const response = await guardedFetch(
      "https://a.example/start",
      { headers: new Headers(CREDENTIALS) },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(fake.requests).toHaveLength(2);
    const second = sentHeaders(fake.requests[1]);
    expect(second.get("authorization")).toBe(BASIC_AUTH);
    expect(second.get("proxy-authorization")).toBe(BASIC_PROXY);
    expect(second.get("cookie")).toBe("session=synthetic");
    expect(second.get("x-keep")).toBe("yes");
  });
});

describe("guardedFetch binary bodies and size limits", () => {
  it("returns binary response bytes intact instead of decoding them as UTF-8", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const bytes = new Uint8Array([0xff, 0xd8, 0x00, 0x80, 0xfe]);
    const fake = makeFakeDispatcher([{ status: 200, body: bytes }]);
    const response = await guardedFetch(
      "https://example.com/img",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    const out = new Uint8Array(await response.arrayBuffer());
    expect([...out]).toEqual([0xff, 0xd8, 0x00, 0x80, 0xfe]);
  });

  it("rejects with body_too_large when a single chunk exceeds maxBytes", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "0123456789ABCDEF" }]);
    await expect(
      guardedFetch(
        "https://example.com/big",
        {},
        { lookup, dispatcher: fake.dispatcher, maxBytes: 10 },
      ),
    ).rejects.toThrow("body_too_large");
  });

  it("rejects with body_too_large when chunks accumulate past maxBytes", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 200, body: ["0123456789", "ABCDEF", "GHIJKL"] },
    ]);
    await expect(
      guardedFetch(
        "https://example.com/big",
        {},
        { lookup, dispatcher: fake.dispatcher, maxBytes: 10 },
      ),
    ).rejects.toThrow("body_too_large");
  });

  it("accepts a body exactly at maxBytes", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "0123456789" }]);
    const response = await guardedFetch(
      "https://example.com/ok",
      {},
      { lookup, dispatcher: fake.dispatcher, maxBytes: 10 },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("0123456789");
  });

  it("does not send Accept-Encoding even when the caller passes one", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    const response = await guardedFetch(
      "https://example.com/ok",
      { headers: { "accept-encoding": "gzip, br" } },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(sentHeaders(fake.requests[0]).get("accept-encoding")).toBeNull();
  });

  it("does not send Accept-Encoding by default", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    await guardedFetch(
      "https://example.com/ok",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(sentHeaders(fake.requests[0]).get("accept-encoding")).toBeNull();
  });
});

describe("pinned lookup edge cases", () => {
  const V6 = { address: "2606:4700::1111", family: 6 };

  function callPinned(
    pinned: ReturnType<typeof createPinnedLookup>,
    hostname: string,
    options: unknown,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      (pinned as (...a: unknown[]) => void)(
        hostname,
        options,
        (err: unknown, addresses: unknown) =>
          err ? reject(err) : resolve(addresses),
      );
    });
  }

  it("answers a two-argument call, where the callback is the second argument", async () => {
    const pinned = createPinnedLookup([PUBLIC, V6]);
    // A two-argument call carries no options, so it is the
    // single-address form: the first vetted address, not the array.
    const answer = await new Promise<string>((resolve, reject) => {
      (pinned as (...a: unknown[]) => void)("example.com", (err: unknown, address: unknown) =>
        err ? reject(err) : resolve(address as string),
      );
    });
    expect(answer).toBe("93.184.216.34");
  });

  it("throws when called with no callback at all", () => {
    const pinned = createPinnedLookup([PUBLIC]);
    expect(() =>
      (pinned as (...a: unknown[]) => void)("example.com", { all: true }),
    ).toThrow("pinned lookup requires a callback");
  });

  it("filters by family when one is requested", async () => {
    const pinned = createPinnedLookup([PUBLIC, V6]);
    const v4 = (await callPinned(pinned, "example.com", { all: true, family: 4 })) as LookupAnswer[];
    expect(v4).toEqual([PUBLIC]);
    const v6 = (await callPinned(pinned, "example.com", { all: true, family: 6 })) as LookupAnswer[];
    expect(v6).toEqual([V6]);
  });

  it("answers the single-address form and reports ENOTFOUND on an empty list", async () => {
    const pinned = createPinnedLookup([PUBLIC, V6]);
    const single = (await callPinned(pinned, "example.com", {})) as string;
    expect(single).toBe("93.184.216.34");
    const empty = createPinnedLookup([]);
    await expect(
      callPinned(empty, "example.com", { all: true }),
    ).rejects.toMatchObject({ code: "ENOTFOUND" });
    await expect(
      callPinned(empty, "example.com", {}),
    ).rejects.toMatchObject({ code: "ENOTFOUND" });
  });

  it("tolerates a null options object", async () => {
    const pinned = createPinnedLookup([PUBLIC]);
    // A null options object means "no options": the single-address form.
    const answer = (await callPinned(pinned, "example.com", null)) as string;
    expect(answer).toBe("93.184.216.34");
  });
});

describe("guardedFetch dispatcher edge cases", () => {
  function makeErrorDispatcher(error: unknown) {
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
        handler.onResponseError?.(
          controller as unknown as Dispatcher.DispatchController,
          error as Error,
        );
        return true;
      },
      close: () => Promise.resolve(),
      destroy: () => Promise.resolve(),
    };
    return dispatcher as unknown as Dispatcher;
  }

  function makeThrowingDispatcher(thrown: unknown) {
    const dispatcher = {
      dispatch(): boolean {
        throw thrown;
      },
      close: () => Promise.resolve(),
      destroy: () => Promise.resolve(),
    };
    return dispatcher as unknown as Dispatcher;
  }

  function makeRawChunkDispatcher(chunk: Uint8Array, headers: unknown) {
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
        handler.onResponseStart?.(
          controller as unknown as Dispatcher.DispatchController,
          200,
          headers as never,
          "OK",
        );
        handler.onResponseData?.(
          controller as unknown as Dispatcher.DispatchController,
          // The chunk is genuinely a Uint8Array at runtime here (the
          // non-Buffer path under test); the handler type says Buffer.
          chunk as unknown as Buffer,
        );
        // A duplicate end is a no-op: the first end already resolved.
        handler.onResponseEnd?.(
          controller as unknown as Dispatcher.DispatchController,
          {},
        );
        handler.onResponseEnd?.(
          controller as unknown as Dispatcher.DispatchController,
          {},
        );
        return true;
      },
      close: () => Promise.resolve(),
      destroy: () => Promise.resolve(),
    };
    return dispatcher as unknown as Dispatcher;
  }

  it("rejects when the dispatcher reports a response error", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    await expect(
      guardedFetch(
        "https://example.com/ok",
        {},
        { lookup, dispatcher: makeErrorDispatcher(new Error("boom")) },
      ),
    ).rejects.toThrow("boom");
  });

  it("ignores a response error that arrives after the response already ended", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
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
        handler.onResponseStart?.(
          controller as unknown as Dispatcher.DispatchController,
          200,
          {},
          "OK",
        );
        handler.onResponseData?.(
          controller as unknown as Dispatcher.DispatchController,
          Buffer.from("hi"),
        );
        handler.onResponseEnd?.(
          controller as unknown as Dispatcher.DispatchController,
          {},
        );
        // A late error after the end is a no-op: the response won.
        handler.onResponseError?.(
          controller as unknown as Dispatcher.DispatchController,
          new Error("too late"),
        );
        return true;
      },
      close: () => Promise.resolve(),
      destroy: () => Promise.resolve(),
    } as unknown as Dispatcher;
    const response = await guardedFetch(
      "https://example.com/ok",
      {},
      { lookup, dispatcher },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hi");
  });

  it("treats null response headers as no headers", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const response = await guardedFetch(
      "https://example.com/ok",
      {},
      {
        lookup,
        dispatcher: makeRawChunkDispatcher(new Uint8Array([104, 105]), null),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hi");
    // No dispatcher headers were sent, and a Buffer body adds no
    // default content-type of its own.
    expect(response.headers.get("x-never-sent")).toBeNull();
  });

  it("rejects with a plain Error when dispatch throws a non-Error", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    await expect(
      guardedFetch(
        "https://example.com/ok",
        {},
        { lookup, dispatcher: makeThrowingDispatcher("kaboom") },
      ),
    ).rejects.toThrow("kaboom");
  });

  it("buffers a non-Buffer Uint8Array chunk and ignores a duplicate end", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const response = await guardedFetch(
      "https://example.com/ok",
      {},
      {
        lookup,
        dispatcher: makeRawChunkDispatcher(new Uint8Array([104, 105]), {}),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hi");
  });

  it("reads headers given as a flat array and as multi-value or undefined entries", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const arrayHeaders = await guardedFetch(
      "https://example.com/ok",
      {},
      {
        lookup,
        dispatcher: makeRawChunkDispatcher(
          new Uint8Array([]),
          ["content-type", "text/plain", "x-a", "b"],
        ),
      },
    );
    expect(arrayHeaders.headers.get("content-type")).toBe("text/plain");
    expect(arrayHeaders.headers.get("x-a")).toBe("b");
    const objectHeaders = await guardedFetch(
      "https://example.com/ok",
      {},
      {
        lookup,
        dispatcher: makeRawChunkDispatcher(new Uint8Array([]), {
          "x-multi": ["a", "b"],
          "x-undef": undefined,
        }),
      },
    );
    expect(objectHeaders.headers.get("x-multi")).toBe("a, b");
    expect(objectHeaders.headers.get("x-undef")).toBeNull();
  });

  it("returns a 200 with a Location header as-is instead of following it", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 200, headers: { location: "/elsewhere" }, body: "here" },
    ]);
    const response = await guardedFetch(
      "https://example.com/ok",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("here");
    expect(fake.calls()).toBe(1);
  });

  it("rejects a redirect Location the URL parser cannot parse", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 302, headers: { location: "http://[::1" } },
      { status: 200, body: "never" },
    ]);
    await expect(
      guardedFetch(
        "https://example.com/start",
        {},
        { lookup, dispatcher: fake.dispatcher },
      ),
    ).rejects.toThrow("invalid_url");
    expect(fake.calls()).toBe(1);
  });

  it("aborts when the signal fires during the lookup, before any dispatch", async () => {
    const controller = new AbortController();
    const lookup = async (): Promise<LookupAnswer[]> => {
      controller.abort();
      return [PUBLIC];
    };
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    await expect(
      guardedFetch(
        "https://example.com/ok",
        { signal: controller.signal },
        { lookup, dispatcher: fake.dispatcher },
      ),
    ).rejects.toThrowError(expect.objectContaining({ name: "AbortError" }));
    expect(fake.calls()).toBe(0);
  });

  it("aborts mid-flight when the external signal fires, even before onRequestStart", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const silent = {
      dispatch(): boolean {
        return true;
      },
      close: () => Promise.resolve(),
      destroy: () => Promise.resolve(),
    } as unknown as Dispatcher;
    const controller = new AbortController();
    const pending = guardedFetch(
      "https://example.com/ok",
      { signal: controller.signal },
      { lookup, dispatcher: silent, timeoutMs: 5000 },
    );
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toThrowError(
      expect.objectContaining({ name: "AbortError" }),
    );
  });

  it("falls back to the real DNS lookup when none is injected", async () => {
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    let response: Response | undefined;
    let error: unknown;
    try {
      response = await guardedFetch(
        "https://example.com/ok",
        {},
        { dispatcher: fake.dispatcher },
      );
    } catch (err) {
      error = err;
    }
    if (response) {
      // Real DNS: example.com resolves to public addresses, so the
      // fake dispatcher answers.
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ok");
    } else {
      // This sandbox's resolver answers 198.18.x.x (benchmarking
      // range) for every name, so the vetting refuses; an environment
      // without DNS fails the lookup instead. Either way the default
      // lookup ran.
      expect((error as Error).message).toMatch(/^(private_address|dns_failure)$/);
    }
  });

  it("fetches from a local server through a pinned agent", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("local-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const agent = buildPinnedAgent([{ address: "127.0.0.1", family: 4 }]);
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    try {
      const response = await guardedFetch(`http://guarded-test.invalid:${port}/`, {}, {
        lookup,
        dispatcher: agent,
        allowHttp: true,
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("local-ok");
    } finally {
      await agent.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("pinned lookup", () => {
  it("returns the same vetted addresses on repeated calls and never re-consults", async () => {
    const pinned = createPinnedLookup([PUBLIC, { address: "2606:4700::1111", family: 6 }]);
    const first = await new Promise<LookupAnswer[]>((resolve, reject) => {
      pinned(
        "example.com",
        { all: true, hints: 0 } as never,
        (err: NodeJS.ErrnoException | null, addresses: LookupAnswer[]) =>
          err ? reject(err) : resolve(addresses as LookupAnswer[]),
      );
    });
    const second = await new Promise<LookupAnswer[]>((resolve, reject) => {
      pinned(
        "other.example.com",
        { all: true, hints: 0 } as never,
        (err: NodeJS.ErrnoException | null, addresses: LookupAnswer[]) =>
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

describe("guardedFetch null-body statuses", () => {
  it("returns a 204 response with a null body instead of throwing", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 204, body: "ignored" }]);
    const response = await guardedFetch(
      "https://example.com/empty",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe("");
  });

  it("returns a 205 response with a null body instead of throwing", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 205, body: "ignored" }]);
    const response = await guardedFetch(
      "https://example.com/empty",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(205);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe("");
  });

  it("returns a 304 response with a null body instead of throwing", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 304, body: "ignored" }]);
    const response = await guardedFetch(
      "https://example.com/empty",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(304);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe("");
  });

  it("still returns a short body on 200", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    const response = await guardedFetch(
      "https://example.com/ok",
      {},
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });
});

describe("guardedFetch DNS timeout", () => {
  it("rejects with TimeoutError when the lookup never resolves", async () => {
    const lookup = (): Promise<LookupAnswer[]> =>
      new Promise<LookupAnswer[]>(() => {});
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    const start = Date.now();
    let error: unknown;
    try {
      await guardedFetch(
        "https://example.com/ok",
        {},
        { lookup, dispatcher: fake.dispatcher, timeoutMs: 50 },
      );
    } catch (err) {
      error = err;
    }
    const elapsed = Date.now() - start;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("TimeoutError");
    expect(elapsed).toBeLessThan(2000);
    expect(fake.calls()).toBe(0);
  });

  it("still resolves when the lookup finishes in time", async () => {
    const lookup = async (): Promise<LookupAnswer[]> => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return [PUBLIC];
    };
    const fake = makeFakeDispatcher([{ status: 200, body: "ok" }]);
    const response = await guardedFetch(
      "https://example.com/ok",
      {},
      { lookup, dispatcher: fake.dispatcher, timeoutMs: 1000 },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });
});

describe("guardedFetch redirect body headers", () => {
  it("drops content-type and content-length when a 303 downgrades POST to GET", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 303, headers: { location: "/next" } },
      { status: 200, body: "landed" },
    ]);
    const response = await guardedFetch(
      "https://example.com/start",
      {
        method: "POST",
        body: "payload",
        headers: { "content-type": "application/json", "content-length": "7" },
      },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].method).toBe("GET");
    expect(fake.requests[1].body).toBeNull();
    const second = sentHeaders(fake.requests[1]);
    expect(second.get("content-type")).toBeNull();
    expect(second.get("content-length")).toBeNull();
  });

  it("drops content-type and content-length when a 301 downgrades POST to GET", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 301, headers: { location: "/next" } },
      { status: 200, body: "landed" },
    ]);
    const response = await guardedFetch(
      "https://example.com/start",
      {
        method: "POST",
        body: "payload",
        headers: { "content-type": "application/json", "content-length": "7" },
      },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].method).toBe("GET");
    expect(fake.requests[1].body).toBeNull();
    const second = sentHeaders(fake.requests[1]);
    expect(second.get("content-type")).toBeNull();
    expect(second.get("content-length")).toBeNull();
  });

  it("drops content-type and content-length when a 302 downgrades POST to GET", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 302, headers: { location: "/next" } },
      { status: 200, body: "landed" },
    ]);
    const response = await guardedFetch(
      "https://example.com/start",
      {
        method: "POST",
        body: "payload",
        headers: { "content-type": "application/json", "content-length": "7" },
      },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].method).toBe("GET");
    expect(fake.requests[1].body).toBeNull();
    const second = sentHeaders(fake.requests[1]);
    expect(second.get("content-type")).toBeNull();
    expect(second.get("content-length")).toBeNull();
  });

  it("keeps a HEAD request as HEAD on 303 with no body", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 303, headers: { location: "/next" } },
      { status: 200, body: "landed" },
    ]);
    const response = await guardedFetch(
      "https://example.com/start",
      { method: "HEAD" },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].method).toBe("HEAD");
    expect(fake.requests[1].body).toBeNull();
  });

  it("keeps content-type and content-length when 307 preserves the POST body", async () => {
    const { lookup } = makeFakeLookup([[PUBLIC]]);
    const fake = makeFakeDispatcher([
      { status: 307, headers: { location: "/next" } },
      { status: 200, body: "landed" },
    ]);
    const response = await guardedFetch(
      "https://example.com/start",
      {
        method: "POST",
        body: "payload",
        headers: { "content-type": "application/json", "content-length": "7" },
      },
      { lookup, dispatcher: fake.dispatcher },
    );
    expect(response.status).toBe(200);
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].method).toBe("POST");
    expect(fake.requests[1].body).toBe("payload");
    const second = sentHeaders(fake.requests[1]);
    expect(second.get("content-type")).toBe("application/json");
    expect(second.get("content-length")).toBe("7");
  });
});
