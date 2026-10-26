import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyInboundCallCompleted } from "../vps/voice-bridge/src/inbound-call-completed-notify";

const input = {
  appBaseUrl: "https://app.example/",
  gatewayToken: "tok",
  businessId: "11111111-1111-4111-8111-111111111111",
  transcriptId: "22222222-2222-4222-8222-222222222222",
  status: "completed"
};

describe("notifyInboundCallCompleted", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does nothing without a completed call or a destination", async () => {
    const fetchImpl = vi.fn();
    await notifyInboundCallCompleted({ ...input, status: "errored", fetchImpl });
    await notifyInboundCallCompleted({ ...input, appBaseUrl: "  ", fetchImpl });
    await notifyInboundCallCompleted({ ...input, gatewayToken: "", fetchImpl });
    await notifyInboundCallCompleted({ ...input, businessId: "", fetchImpl });
    await notifyInboundCallCompleted({ ...input, transcriptId: "", fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("posts once on success and retries once on failure", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response("ok", { status: 200 })
    );
    await notifyInboundCallCompleted({ ...input, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][0])).toBe(
      "https://app.example/api/internal/inbound-call-completed"
    );
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);

    const flaky = vi
      .fn()
      .mockResolvedValueOnce(new Response("no", { status: 500 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    await notifyInboundCallCompleted({ ...input, fetchImpl: flaky });
    expect(flaky).toHaveBeenCalledTimes(2);

    const down = vi.fn(async () => {
      throw new Error("network");
    });
    await expect(notifyInboundCallCompleted({ ...input, fetchImpl: down })).resolves.toBeUndefined();
    expect(down).toHaveBeenCalledTimes(2);
  });

  it("aborts a stalled attempt and retries once", async () => {
    const fetchImpl = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing signal"));
            return;
          }
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        })
    );
    await notifyInboundCallCompleted({ ...input, fetchImpl, timeoutMs: 20 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retries when the error is not an Error", async () => {
    const down = vi.fn(async () => {
      throw "nope";
    });
    await notifyInboundCallCompleted({ ...input, fetchImpl: down });
    expect(down).toHaveBeenCalledTimes(2);
  });
});
