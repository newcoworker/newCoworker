import { describe, expect, it, vi } from "vitest";
import {
  HOSTINGER_API_ORIGIN,
  interpretHostingerFields,
  hostingerListStatus,
  pickVmRead,
  postHostingerVmAction,
  readHostingerVm,
  staleBridgeConditionPhrase,
  vmPowerFromHostingerState
} from "../supabase/functions/_shared/hostinger_vm_state";

type FetchResult = { ok: boolean; status: number; json: () => Promise<unknown> };

function jsonResponse(status: number, body: unknown): FetchResult {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body)
  };
}

describe("vmPowerFromHostingerState", () => {
  it("maps stopped and suspended to stopped, running to running, and the rest to unknown", () => {
    expect(vmPowerFromHostingerState("  Stopped ")).toBe("stopped");
    expect(vmPowerFromHostingerState("suspended")).toBe("stopped");
    expect(vmPowerFromHostingerState("running")).toBe("running");
    expect(vmPowerFromHostingerState("installing")).toBe("unknown");
    expect(vmPowerFromHostingerState("error")).toBe("unknown");
    expect(vmPowerFromHostingerState("")).toBe("unknown");
    expect(vmPowerFromHostingerState(null)).toBe("unknown");
    expect(vmPowerFromHostingerState(undefined)).toBe("unknown");
  });
});

describe("staleBridgeConditionPhrase", () => {
  it("names a powered-off server and otherwise says the bridge is stale", () => {
    expect(staleBridgeConditionPhrase("stopped")).toBe("server powered off");
    expect(staleBridgeConditionPhrase("running")).toBe("bridge stale");
    expect(staleBridgeConditionPhrase("unknown")).toBe("bridge stale");
    expect(staleBridgeConditionPhrase(undefined)).toBe("bridge stale");
  });
});

describe("readHostingerVm", () => {
  it("does not call Hostinger without a token or a vm id", async () => {
    const fetchImpl = vi.fn();
    await expect(
      readHostingerVm({ token: "  ", vmId: "1", fetchImpl })
    ).resolves.toEqual({ power: "unknown", state: null, reason: "missing_token" });
    await expect(
      readHostingerVm({ token: "tok", vmId: "  ", fetchImpl })
    ).resolves.toEqual({ power: "unknown", state: null, reason: "missing_vm_id" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reads a running VM from the default origin", async () => {
    const fetchImpl = vi.fn(async (_url: string, init: { method: string; headers: Record<string, string> }) => {
      void init;
      return jsonResponse(200, { state: "Running " });
    });
    const read = await readHostingerVm({ token: "tok", vmId: "12/3", fetchImpl });
    expect(read).toEqual({ power: "running", state: "Running ", reason: null });
    const call = fetchImpl.mock.calls[0];
    if (!call) throw new Error("fetch was not called");
    expect(call[0].startsWith(`${HOSTINGER_API_ORIGIN}/api/vps/v1/virtual-machines/`)).toBe(true);
    expect(call[0].endsWith("/12%2F3")).toBe(true);
    expect(call[1]).toMatchObject({
      method: "GET",
      headers: { Authorization: "Bearer tok", Accept: "application/json" }
    });
  });

  it("keeps the raw suspended state and reports power stopped", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { state: "suspended" }));
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "stopped",
      state: "suspended",
      reason: null
    });
  });

  it("returns unknown when the body has no string state", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, null))
      .mockResolvedValueOnce(jsonResponse(200, ["nope"]))
      .mockResolvedValueOnce(jsonResponse(200, { state: 1 }))
      .mockResolvedValueOnce(jsonResponse(200, "hello"));
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "unreadable_body"
    });
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "unreadable_body"
    });
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "state_not_string"
    });
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "unreadable_body"
    });
  });

  it("returns unknown when the JSON body cannot be parsed", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: () => Promise.reject(new Error("bad json"))
    }));
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "unreadable_body"
    });
  });

  it("does not retry a 4xx", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(404, {}));
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "http_404"
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries a 5xx once and then uses the second body", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(500, {}))
      .mockResolvedValueOnce(jsonResponse(200, { state: "stopped" }));
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "stopped",
      state: "stopped",
      reason: null
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("returns unknown after two 5xx responses", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(503, {}));
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "http_503"
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retries a thrown transport error once", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("reset"))
      .mockResolvedValueOnce(jsonResponse(200, { state: "running" }));
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "running",
      state: "running",
      reason: null
    });
  });

  it("returns unknown when both attempts throw", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("reset");
    });
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "transport:reset"
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("names a non-Error throw as transport:threw", async () => {
    const fetchImpl = vi.fn(async () => {
      throw "reset";
    });
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "transport:threw"
    });
  });

  it("reads state from a { data } envelope and ignores a paginated body", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { data: { state: "stopped" } }))
      .mockResolvedValueOnce(jsonResponse(200, []))
      .mockResolvedValueOnce(
        jsonResponse(200, { data: { state: "stopped" }, meta: { total: 1 } })
      )
      .mockResolvedValueOnce(jsonResponse(200, { data: null }))
      .mockResolvedValueOnce(jsonResponse(200, { data: "stopped" }));
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "stopped",
      state: "stopped",
      reason: null
    });
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "state_missing"
    });
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "unreadable_body"
    });
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: null,
      reason: "unreadable_body"
    });
  });

  it("lets a maintenance status win over a running state", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { state: "running", status: "maintenance" })
    );
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl })).resolves.toEqual({
      power: "unknown",
      state: "maintenance",
      reason: "maintenance"
    });
  });

  it("lets a list status of maintenance win over a running detail", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { state: "running" }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          data: [
            null,
            "skip",
            [],
            { id: 8, status: "maintenance" },
            { id: 9, status: " Maintenance " }
          ]
        })
      );
    await expect(
      readHostingerVm({ token: "tok", vmId: "9", baseUrl: "https://example.test/", fetchImpl })
    ).resolves.toEqual({
      power: "unknown",
      state: " Maintenance ",
      reason: "maintenance"
    });
    expect(fetchImpl.mock.calls[1]?.[0]).toBe("https://example.test/api/vps/v1/virtual-machines");

    const ignored = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { state: "running" }))
      .mockResolvedValueOnce(jsonResponse(200, [{ id: 9, status: "running" }]));
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl: ignored })).resolves.toEqual({
      power: "running",
      state: "running",
      reason: null
    });

    const http = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { state: "stopped" }))
      .mockResolvedValueOnce(jsonResponse(503, {}));
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl: http })).resolves.toEqual({
      power: "stopped",
      state: "stopped",
      reason: null
    });

    const badJson = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { state: "running" }))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.reject(new Error("bad"))
      });
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl: badJson })).resolves.toEqual({
      power: "running",
      state: "running",
      reason: null
    });

    const boom = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { state: "running" }))
      .mockRejectedValueOnce(new Error("list down"));
    await expect(readHostingerVm({ token: "tok", vmId: "9", fetchImpl: boom })).resolves.toEqual({
      power: "running",
      state: "running",
      reason: null
    });
  });

  it("uses a custom base and strips one trailing slash", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      void url;
      return jsonResponse(200, { state: "running" });
    });
    await readHostingerVm({
      token: "tok",
      vmId: "9",
      baseUrl: "https://example.test/hostinger/",
      fetchImpl
    });
    const call = fetchImpl.mock.calls[0];
    if (!call) throw new Error("fetch was not called");
    expect(call[0]).toBe("https://example.test/hostinger/api/vps/v1/virtual-machines/9");
  });
});

describe("postHostingerVmAction", () => {
  it("does not POST without a token or a vm id", async () => {
    const fetchImpl = vi.fn();
    await expect(
      postHostingerVmAction({ token: "", vmId: "9", action: "start", fetchImpl })
    ).resolves.toEqual({ ok: false, status: 0 });
    await expect(
      postHostingerVmAction({ token: "tok", vmId: " ", action: "restart", fetchImpl })
    ).resolves.toEqual({ ok: false, status: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("POSTs start and restart once, and reports the status", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    await expect(
      postHostingerVmAction({ token: "tok", vmId: "9", action: "start", fetchImpl })
    ).resolves.toEqual({ ok: true, status: 200 });
    await expect(
      postHostingerVmAction({
        token: "tok",
        vmId: "9",
        action: "restart",
        baseUrl: "https://example.test",
        fetchImpl
      })
    ).resolves.toEqual({ ok: false, status: 500 });
    expect(fetchImpl.mock.calls[0][0]).toBe(
      `${HOSTINGER_API_ORIGIN}/api/vps/v1/virtual-machines/9/start`
    );
    expect(fetchImpl.mock.calls[1][0]).toBe(
      "https://example.test/api/vps/v1/virtual-machines/9/restart"
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("returns status 0 when the POST throws", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("reset");
    });
    await expect(
      postHostingerVmAction({ token: "tok", vmId: "9", action: "start", fetchImpl })
    ).resolves.toEqual({ ok: false, status: 0 });
  });
});

describe("hostingerListStatus", () => {
  it("reads status from a bare list or a data envelope, and ignores the rest", () => {
    expect(hostingerListStatus([{ id: 9, status: "maintenance" }], "9")).toBe("maintenance");
    expect(hostingerListStatus({ data: [{ id: "9", status: "running" }] }, "9")).toBe("running");
    expect(hostingerListStatus({ data: { id: 9 } }, "9")).toBeNull();
    expect(hostingerListStatus(null, "9")).toBeNull();
    expect(hostingerListStatus(1, "9")).toBeNull();
    expect(hostingerListStatus([{ id: 9, status: "maintenance" }], " ")).toBeNull();
    expect(hostingerListStatus([{ id: { nope: true }, status: "maintenance" }], "9")).toBeNull();
    expect(hostingerListStatus([{ id: 4, status: "maintenance" }], "9")).toBeNull();
    expect(hostingerListStatus([{ id: 9, status: 1 }], "9")).toBeNull();
    expect(hostingerListStatus([[{ id: 9, status: "maintenance" }]], "9")).toBeNull();
  });
});

describe("interpretHostingerFields", () => {
  it("prefers maintenance on status, then state, and names a missing or non-string state", () => {
    expect(interpretHostingerFields({ state: "running", status: " Maintenance " })).toEqual({
      power: "unknown",
      state: " Maintenance ",
      reason: "maintenance"
    });
    expect(interpretHostingerFields({ state: "maintenance" })).toEqual({
      power: "unknown",
      state: "maintenance",
      reason: "maintenance"
    });
    expect(interpretHostingerFields({ status: "running" })).toEqual({
      power: "running",
      state: "running",
      reason: null
    });
    expect(interpretHostingerFields({ state: "" })).toEqual({
      power: "unknown",
      state: null,
      reason: "state_missing"
    });
    expect(interpretHostingerFields({ state: 1 })).toEqual({
      power: "unknown",
      state: null,
      reason: "state_not_string"
    });
    expect(interpretHostingerFields({})).toEqual({
      power: "unknown",
      state: null,
      reason: "state_missing"
    });
    expect(interpretHostingerFields({ state: "starting-and-then-some-extra-words-past-forty" })).toMatchObject({
      power: "unknown",
      reason: "unrecognized:starting-and-then-some-extra-words-past-"
    });
  });
});

describe("pickVmRead", () => {
  const running = { power: "running" as const, state: "running", reason: null };
  const maintenance = { power: "unknown" as const, state: "maintenance", reason: "maintenance" };

  it("lets maintenance win over a known power from the other source", () => {
    expect(pickVmRead(maintenance, running)).toEqual({
      power: "unknown",
      state: "maintenance",
      reason: "maintenance"
    });
    expect(pickVmRead(running, maintenance)).toEqual({
      power: "unknown",
      state: "maintenance",
      reason: "maintenance"
    });
  });

  it("prefers a known power, then combines two unknown reasons", () => {
    const unknown = { power: "unknown" as const, state: null, reason: "http_503" };
    expect(pickVmRead(running, unknown)).toEqual(running);
    expect(pickVmRead(unknown, running)).toEqual(running);
    expect(pickVmRead(unknown, { power: "unknown", state: "starting", reason: "unrecognized:starting" })).toEqual({
      power: "unknown",
      state: "starting",
      reason: "platform:http_503;edge:unrecognized:starting"
    });
    expect(
      pickVmRead(
        { power: "unknown", state: "starting", reason: null },
        { power: "unknown", state: null, reason: null }
      )
    ).toEqual({
      power: "unknown",
      state: "starting",
      reason: "platform:unknown;edge:unknown"
    });
    expect(pickVmRead(null, null)).toEqual({ power: "unknown", state: null, reason: "missing_token" });
    expect(pickVmRead(unknown, null)).toEqual(unknown);
    expect(pickVmRead(null, running)).toEqual(running);
  });

  it("clips a combined reason at 180 characters", () => {
    const long = "x".repeat(200);
    const read = pickVmRead(
      { power: "unknown", state: null, reason: long },
      { power: "unknown", state: null, reason: long }
    );
    expect(read.reason?.length).toBe(180);
  });
});
