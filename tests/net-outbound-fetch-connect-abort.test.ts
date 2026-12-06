import { beforeEach, describe, expect, it, vi } from "vitest";
import { Agent } from "undici";
import { guardedFetch } from "../src/lib/net/outbound-fetch";

type LookupAnswer = { address: string; family: number };

type MockAgentRecord = {
  options: unknown;
  handler: {
    onResponseError?: (controller: unknown, err: Error) => void;
  } | null;
  destroyed: boolean;
};

// Mock undici's Agent for this file only: the mock never opens a socket.
// Its dispatch hangs in the connect phase (onRequestStart is never
// called), and destroying it errors the pending request synchronously
// with ClientDestroyedError, the way the real Agent does. That is the
// exact shape the connect-phase abort contract has to survive.
// Instances are carried on the class itself so the tests can read them
// back through the mocked Agent import.
vi.mock("undici", () => {
  class MockAgent {
    static instances: MockAgentRecord[] = [];
    options: unknown;
    handler: MockAgentRecord["handler"] = null;
    destroyed = false;
    constructor(options: unknown) {
      this.options = options;
      MockAgent.instances.push(this as unknown as MockAgentRecord);
    }
    dispatch(
      _options: unknown,
      handler: MockAgentRecord["handler"],
    ): boolean {
      this.handler = handler;
      return true;
    }
    close(): Promise<void> {
      return Promise.resolve();
    }
    destroy(): Promise<void> {
      this.destroyed = true;
      if (this.handler?.onResponseError) {
        const err = new Error("The client is destroyed") as Error & {
          code: string;
        };
        err.name = "ClientDestroyedError";
        err.code = "UND_ERR_DESTROYED";
        this.handler.onResponseError(null, err);
      }
      return Promise.resolve();
    }
  }
  return { Agent: MockAgent };
});

const MockAgentClass = Agent as unknown as {
  instances: MockAgentRecord[];
};

const PUBLIC: LookupAnswer = { address: "93.184.216.34", family: 4 };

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
  return lookup;
}

function callPinnedLookup(
  lookup: (...args: unknown[]) => void,
  hostname: string,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    lookup(
      hostname,
      { all: true },
      (err: unknown, addresses: unknown) =>
        err ? reject(err) : resolve(addresses),
    );
  });
}

describe("guardedFetch connect-phase abort contract", () => {
  beforeEach(() => {
    MockAgentClass.instances.length = 0;
  });

  it("rejects with TimeoutError when the deadline fires during connect", async () => {
    const lookup = makeFakeLookup([[PUBLIC]]);
    const start = Date.now();
    let error: unknown;
    try {
      await guardedFetch("https://blackhole.test:81/", {}, { lookup, timeoutMs: 800 });
    } catch (err) {
      error = err;
    }
    const elapsed = Date.now() - start;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("TimeoutError");
    expect((error as Error).message).toBe("guardedFetch timed out");
    expect(elapsed).toBeLessThan(1000);
    expect(MockAgentClass.instances).toHaveLength(1);
    expect(MockAgentClass.instances[0].destroyed).toBe(true);
  }, 10000);

  it("rejects with the caller's reason when an external abort fires during connect", async () => {
    const lookup = makeFakeLookup([[PUBLIC]]);
    const controller = new AbortController();
    const start = Date.now();
    let error: unknown;
    const pending = guardedFetch(
      "https://blackhole.test:81/",
      { signal: controller.signal },
      { lookup, timeoutMs: 10000 },
    );
    setTimeout(() => controller.abort(new Error("caller stopped it")), 200);
    try {
      await pending;
    } catch (err) {
      error = err;
    }
    const elapsed = Date.now() - start;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("caller stopped it");
    expect(elapsed).toBeLessThan(1000);
    expect(MockAgentClass.instances).toHaveLength(1);
    expect(MockAgentClass.instances[0].destroyed).toBe(true);
  }, 10000);
});

describe("guardedFetch builds a pinned agent (hermetic)", () => {
  beforeEach(() => {
    MockAgentClass.instances.length = 0;
  });

  it("builds a pinned agent when no dispatcher is injected", async () => {
    const lookup = makeFakeLookup([[PUBLIC]]);
    let error: unknown;
    try {
      // The mock Agent never answers a dispatch, so the request times
      // out; what matters here is that guardedFetch built the agent
      // and reached the network stage past the guards.
      await guardedFetch("https://example.com:8443/", {}, { lookup, timeoutMs: 200 });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    // Exactly one agent was built, and no real socket was opened: the
    // mock Agent has no network code at all.
    expect(MockAgentClass.instances).toHaveLength(1);
    const options = MockAgentClass.instances[0].options as {
      connect: { lookup: (...args: unknown[]) => void };
    };
    const pinnedLookup = options.connect.lookup;
    expect(typeof pinnedLookup).toBe("function");
    // The pinned lookup answers only the vetted address, whatever the
    // hostname, and never consults real DNS.
    expect(await callPinnedLookup(pinnedLookup, "example.com")).toEqual([PUBLIC]);
    expect(await callPinnedLookup(pinnedLookup, "other.example.com")).toEqual([PUBLIC]);
  }, 10000);
});
