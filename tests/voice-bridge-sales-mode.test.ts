import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { intakeSystemInstruction } from "../vps/voice-bridge/src/intake";
import { systemInstructionForBusiness } from "../vps/voice-bridge/src/system-instruction";
import {
  invalidateVoiceSalesModeCache,
  loadVoiceSalesModePrompt,
  prewarmVoiceSalesMode,
  VOICE_SALES_MODE_CACHE_TTL_MS,
  VOICE_SALES_MODE_TIMEOUT_MS,
  type VoiceSalesSurface
} from "../vps/voice-bridge/src/sales-mode-context";

const BIZ = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const NOTE = "SALES MODE IS ON. Quote only approved prices.";

beforeEach(() => {
  invalidateVoiceSalesModeCache();
});

function okResponse(payload: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => payload
  } as unknown as Response;
}

describe("sales mode on the voice prompt", () => {
  it("leaves the receptionist prompt unchanged when no block is passed", () => {
    const text = systemInstructionForBusiness("Acme", false, false);
    expect(text).not.toContain("SALES MODE IS ON");
  });

  it("appends the block for a customer and skips it for staff", () => {
    const customer = systemInstructionForBusiness(
      "Acme",
      false,
      true,
      undefined,
      undefined,
      null,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      NOTE
    );
    expect(customer).toContain(NOTE);
    const staff = systemInstructionForBusiness(
      "Acme",
      false,
      true,
      undefined,
      undefined,
      null,
      { kind: "owner", name: "Brian" },
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      NOTE
    );
    expect(staff).not.toContain("SALES MODE IS ON");
  });

  it("appends the block to an outbound intake prompt", () => {
    const text = intakeSystemInstruction(
      "Acme",
      "Hi, this is Acme.",
      "America/Phoenix",
      [],
      false,
      undefined,
      true,
      undefined,
      undefined,
      false,
      false,
      undefined,
      false,
      NOTE
    );
    expect(text).toContain(NOTE);
    const plain = intakeSystemInstruction("Acme", "Hi", null, [], false, undefined, true);
    expect(plain).not.toContain("SALES MODE IS ON");
  });
});

describe("loadVoiceSalesModePrompt", () => {
  it("POSTs the internal route and returns the prompt", async () => {
    const fetchImpl = vi.fn(async () => okResponse({ ok: true, data: { prompt: `  ${NOTE}  ` } }));
    const prompt = await loadVoiceSalesModePrompt({
      appBaseUrl: "https://app.example/",
      gatewayToken: "gw",
      businessId: BIZ,
      surface: "voice_inbound",
      fetchImpl: fetchImpl as unknown as typeof fetch
    });
    expect(prompt).toBe(NOTE);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://app.example/api/internal/sales-mode-context",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ businessId: BIZ, surface: "voice_inbound" })
      })
    );
    expect(VOICE_SALES_MODE_TIMEOUT_MS).toBe(5_000);
  });

  it("returns null when the platform is off, unauthorized, or unreachable", async () => {
    expect(
      await loadVoiceSalesModePrompt({
        appBaseUrl: "",
        gatewayToken: "gw",
        businessId: BIZ,
        surface: "voice_outbound"
      })
    ).toBeNull();
    expect(
      await loadVoiceSalesModePrompt({
        appBaseUrl: "https://app.example",
        gatewayToken: "  ",
        businessId: BIZ,
        surface: "voice_outbound"
      })
    ).toBeNull();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const denied = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({}) }) as Response);
    expect(
      await loadVoiceSalesModePrompt({
        appBaseUrl: "https://app.example",
        gatewayToken: "gw",
        businessId: BIZ,
        surface: "voice_outbound",
        fetchImpl: denied as unknown as typeof fetch
      })
    ).toBeNull();

    const empty = vi.fn(async () => okResponse({ data: { prompt: "  " } }));
    expect(
      await loadVoiceSalesModePrompt({
        appBaseUrl: "https://app.example",
        gatewayToken: "gw",
        businessId: BIZ,
        surface: "voice_outbound",
        fetchImpl: empty as unknown as typeof fetch
      })
    ).toBeNull();

    // A blank prompt is a real answer (sales mode off) and would otherwise
    // satisfy the next call from cache. This case is the cold network failure.
    invalidateVoiceSalesModeCache();

    const broken = vi.fn(async () => {
      throw new Error("network");
    });
    expect(
      await loadVoiceSalesModePrompt({
        appBaseUrl: "https://app.example",
        gatewayToken: "gw",
        businessId: BIZ,
        surface: "voice_outbound",
        fetchImpl: broken as unknown as typeof fetch
      })
    ).toBeNull();
    warn.mockRestore();
  });
});

function load(params: {
  fetchImpl: typeof fetch;
  businessId?: string;
  surface?: VoiceSalesSurface;
  now?: () => number;
  appBaseUrl?: string;
  gatewayToken?: string;
}) {
  return loadVoiceSalesModePrompt({
    appBaseUrl: params.appBaseUrl ?? "https://app.example",
    gatewayToken: params.gatewayToken ?? "gw",
    businessId: params.businessId ?? BIZ,
    surface: params.surface ?? "voice_inbound",
    fetchImpl: params.fetchImpl,
    now: params.now
  });
}

function surfacesOf(fetchImpl: { mock: { calls: unknown[][] } }): string[] {
  return fetchImpl.mock.calls.map((call) => {
    const init = call[1] as { body?: string };
    return JSON.parse(init.body ?? "{}").surface as string;
  });
}

async function resolvesWithin<T>(work: Promise<T>, ms: number): Promise<T | "blocked"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"blocked">((resolve) => {
    timer = setTimeout(() => resolve("blocked"), ms);
  });
  const result = await Promise.race([work.then((value) => value), timeout]);
  if (timer) clearTimeout(timer);
  return result;
}

describe("voice sales-mode cache", () => {
  it("fetches on a cold miss and serves the same prompt with no second hop", async () => {
    const fetchImpl = vi.fn(async () => okResponse({ ok: true, data: { prompt: `  ${NOTE}  ` } }));
    const asFetch = fetchImpl as unknown as typeof fetch;
    expect(await load({ fetchImpl: asFetch })).toBe(NOTE);
    expect(await load({ fetchImpl: asFetch })).toBe(NOTE);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const outbound = vi.fn(async () => okResponse({ data: { prompt: "OUTBOUND NOTE" } }));
    expect(await load({ fetchImpl: outbound as unknown as typeof fetch, surface: "voice_outbound" })).toBe(
      "OUTBOUND NOTE"
    );
    expect(outbound).toHaveBeenCalledTimes(1);
    expect(await load({ fetchImpl: asFetch, surface: "voice_inbound" })).toBe(NOTE);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("caches a blank prompt so sales mode off does not refetch every call", async () => {
    const fetchImpl = vi.fn(async () => okResponse({ data: { prompt: "   " } }));
    const asFetch = fetchImpl as unknown as typeof fetch;
    expect(await load({ fetchImpl: asFetch })).toBeNull();
    expect(await load({ fetchImpl: asFetch })).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns the stale prompt immediately and stores the background refresh", async () => {
    let now = 1_000_000;
    const clock = () => now;
    let releaseRefresh: (value: Response) => void = () => {};
    const refreshGate = new Promise<Response>((resolve) => {
      releaseRefresh = resolve;
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(okResponse({ data: { prompt: "OLD" } }))
      .mockImplementationOnce(() => refreshGate);
    const asFetch = fetchImpl as unknown as typeof fetch;

    expect(await load({ fetchImpl: asFetch, now: clock })).toBe("OLD");
    now += VOICE_SALES_MODE_CACHE_TTL_MS;

    const served = await resolvesWithin(load({ fetchImpl: asFetch, now: clock }), 100);
    expect(served).toBe("OLD");
    expect(await load({ fetchImpl: asFetch, now: clock })).toBe("OLD");
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    releaseRefresh(okResponse({ data: { prompt: "NEW" } }));
    await vi.waitFor(async () => {
      expect(await load({ fetchImpl: asFetch, now: clock })).toBe("NEW");
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await load({ fetchImpl: asFetch, now: clock })).toBe("NEW");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps the last good prompt when a refresh fails, and retries later", async () => {
    let now = 5_000;
    const clock = () => now;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(okResponse({ data: { prompt: "KEEP" } }))
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(okResponse({ data: { prompt: null } }));
    const asFetch = fetchImpl as unknown as typeof fetch;

    expect(await load({ fetchImpl: asFetch, now: clock })).toBe("KEEP");
    now += VOICE_SALES_MODE_CACHE_TTL_MS;
    expect(await load({ fetchImpl: asFetch, now: clock })).toBe("KEEP");
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalled();
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The failed refresh did not move the timestamp, so the next call retries.
    expect(await load({ fetchImpl: asFetch, now: clock })).toBe("KEEP");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    await vi.waitFor(async () => {
      expect(await load({ fetchImpl: asFetch, now: clock })).toBeNull();
    });
    const callsAfterOff = fetchImpl.mock.calls.length;
    expect(await load({ fetchImpl: asFetch, now: clock })).toBeNull();
    expect(fetchImpl.mock.calls.length).toBe(callsAfterOff);
    warn.mockRestore();
  });

  it("does not cache a cold-miss failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce(okResponse({ data: { prompt: "RECOVERED" } }));
    const asFetch = fetchImpl as unknown as typeof fetch;
    expect(await load({ fetchImpl: asFetch })).toBeNull();
    expect(await load({ fetchImpl: asFetch })).toBe("RECOVERED");
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const badJson = vi.fn(async () => ({ ok: true, status: 200, json: async () => null }) as Response);
    invalidateVoiceSalesModeCache();
    expect(await load({ fetchImpl: badJson as unknown as typeof fetch })).toBeNull();
    badJson.mockResolvedValueOnce(okResponse({ data: { prompt: "AFTER JSON" } }));
    expect(await load({ fetchImpl: badJson as unknown as typeof fetch })).toBe("AFTER JSON");
    expect(badJson).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("drops one business so the next call refetches, and ignores an in-flight store", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(okResponse({ data: { prompt: "ACME" } }))
      .mockResolvedValueOnce(okResponse({ data: { prompt: "OTHER" } }));
    const asFetch = fetchImpl as unknown as typeof fetch;
    expect(await load({ fetchImpl: asFetch, businessId: BIZ })).toBe("ACME");
    expect(await load({ fetchImpl: asFetch, businessId: OTHER })).toBe("OTHER");

    invalidateVoiceSalesModeCache(BIZ);
    expect(await load({ fetchImpl: asFetch, businessId: OTHER })).toBe("OTHER");
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    fetchImpl.mockResolvedValueOnce(okResponse({ data: { prompt: "ACME 2" } }));
    expect(await load({ fetchImpl: asFetch, businessId: BIZ })).toBe("ACME 2");
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    let release: (value: Response) => void = () => {};
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const slow = vi.fn(() => gate);
    invalidateVoiceSalesModeCache(BIZ);
    const pending = load({ fetchImpl: slow as unknown as typeof fetch, businessId: BIZ });
    invalidateVoiceSalesModeCache(BIZ);
    release(okResponse({ data: { prompt: "LATE" } }));
    await expect(pending).resolves.toBe("LATE");

    slow.mockResolvedValueOnce(okResponse({ data: { prompt: "NEXT" } }));
    expect(await load({ fetchImpl: slow as unknown as typeof fetch, businessId: BIZ })).toBe("NEXT");
    expect(slow).toHaveBeenCalledTimes(2);
  });

  it("prewarms both surfaces so the first call is a hit", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const surface = JSON.parse(String(init?.body ?? "{}")).surface as string;
      return okResponse({ data: { prompt: surface } });
    });
    prewarmVoiceSalesMode({
      appBaseUrl: "https://app.example/",
      gatewayToken: "gw",
      businessId: BIZ,
      fetchImpl: fetchImpl as unknown as typeof fetch
    });
    await vi.waitFor(() => {
      expect(surfacesOf(fetchImpl).sort()).toEqual(["voice_inbound", "voice_outbound"]);
    });
    expect(await load({ fetchImpl: fetchImpl as unknown as typeof fetch, surface: "voice_inbound" })).toBe(
      "voice_inbound"
    );
    expect(
      await load({ fetchImpl: fetchImpl as unknown as typeof fetch, surface: "voice_outbound" })
    ).toBe("voice_outbound");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("prewarms from the bridge process entry", () => {
    const src = readFileSync(join(__dirname, "../vps/voice-bridge/src/index.ts"), "utf8");
    expect(src).toContain("prewarmVoiceSalesMode(");
  });
});
