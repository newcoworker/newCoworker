import { afterEach, describe, expect, it, vi } from "vitest";
import { retrySmsReserveAfterAutoReload } from "../supabase/functions/_shared/sms_cap_recovery";

const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";

function rpcOk(reserve: unknown) {
  return vi.fn(async () => ({ data: reserve, error: null }));
}

function grantedFetch(outcome = "granted") {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: { outcome } })
  })) as unknown as typeof fetch;
}

describe("retrySmsReserveAfterAutoReload", () => {
  afterEach(() => {
    delete (globalThis as { Deno?: unknown }).Deno;
    vi.unstubAllGlobals();
  });

  it("does nothing when the platform URL or cron bearer is missing", async () => {
    const rpc = rpcOk({ ok: true });
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc
      })
    ).resolves.toBeNull();
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc,
        appUrl: "https://app.example",
        bearer: "   "
      })
    ).resolves.toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("returns null when the reload request fails", async () => {
    const rpc = rpcOk({ ok: true });
    const fetchFn = vi.fn(async () => {
      throw new Error("network");
    }) as unknown as typeof fetch;
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc,
        appUrl: "https://app.example",
        bearer: "secret",
        fetchFn
      })
    ).resolves.toBeNull();

    const bad = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc,
        appUrl: "https://app.example",
        bearer: "secret",
        fetchFn: bad
      })
    ).resolves.toBeNull();

    const badJson = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("not json");
      }
    })) as unknown as typeof fetch;
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc,
        appUrl: "https://app.example",
        bearer: "secret",
        fetchFn: badJson
      })
    ).resolves.toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("sends the business id and retries the reserve when the pack is granted", async () => {
    const rpc = rpcOk({ ok: true, source: "bonus", window_start: "2026-08-28" });
    const fetchFn = grantedFetch();
    const sleep = vi.fn();
    const reserve = await retrySmsReserveAfterAutoReload({
      businessId: BIZ,
      textUnits: 2.2,
      destinationE164: "+15551234567",
      rpc,
      appUrl: " https://app.example/ ",
      bearer: " secret ",
      fetchFn,
      sleep
    });
    expect(reserve).toEqual({ ok: true, source: "bonus", window_start: "2026-08-28" });
    expect(sleep).not.toHaveBeenCalled();
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit
    ];
    expect(url).toBe("https://app.example/api/internal/usage-pack-auto-reload-now");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
    expect((init.headers as Record<string, string>).Origin).toBe("https://app.example");
    expect(JSON.parse(init.body as string)).toEqual({ businessId: BIZ, category: "sms" });
    expect(rpc).toHaveBeenCalledWith("try_reserve_sms_outbound_slot", {
      p_business_id: BIZ,
      p_text_units: 2.2,
      p_destination_e164: "+15551234567"
    });
  });

  it("waits out an in-flight purchase and uses the reserve that lands", async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: { ok: false, reason: "monthly_sms_limit" }, error: null })
      .mockResolvedValueOnce({ data: { ok: true, source: "bonus" }, error: null });
    const sleep = vi.fn(async () => {});
    const reserve = await retrySmsReserveAfterAutoReload({
      businessId: BIZ,
      textUnits: 1,
      destinationE164: "+15551234567",
      rpc,
      appUrl: "https://app.example",
      bearer: "secret",
      fetchFn: grantedFetch("in_flight"),
      sleep
    });
    expect(reserve).toEqual({ ok: true, source: "bonus" });
    expect(sleep).toHaveBeenCalledWith(1500);
  });

  it("returns null when the pack was granted but the reserve is still refused", async () => {
    const rpc = vi.fn(async () => ({
      data: { ok: false, reason: "monthly_sms_limit" },
      error: null
    }));
    const sleep = vi.fn(async () => {});
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc,
        appUrl: "https://app.example",
        bearer: "secret",
        fetchFn: grantedFetch("granted"),
        sleep
      })
    ).resolves.toBeNull();
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("retries the reserve once without waiting when reload cannot help", async () => {
    const rpc = rpcOk({ ok: true, source: "bonus" });
    const sleep = vi.fn();
    const reserve = await retrySmsReserveAfterAutoReload({
      businessId: BIZ,
      textUnits: 1,
      destinationE164: "+15551234567",
      rpc,
      appUrl: "https://app.example",
      bearer: "secret",
      fetchFn: grantedFetch("not_armed"),
      sleep
    });
    expect(reserve).toEqual({ ok: true, source: "bonus" });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("returns null when reload cannot help and the reserve is still refused", async () => {
    const rpc = vi.fn(async () => ({ data: { ok: false }, error: null }));
    const sleep = vi.fn();
    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({})
    })) as unknown as typeof fetch;
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc,
        appUrl: "https://app.example",
        bearer: "secret",
        fetchFn,
        sleep
      })
    ).resolves.toBeNull();
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("treats a reserve error or a non-object payload as no reserve", async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: null, error: { message: "rpc down" } })
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: "nope", error: null });
    const sleep = vi.fn(async () => {});
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc,
        appUrl: "https://app.example",
        bearer: "secret",
        fetchFn: grantedFetch("granted"),
        sleep
      })
    ).resolves.toBeNull();
    // First call errors, second is the post-wait retry and returns null data,
    // so the string payload is never reached. A separate call covers it.
    const stringRpc = vi.fn(async () => ({ data: "nope", error: null }));
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc: stringRpc,
        appUrl: "https://app.example",
        bearer: "secret",
        fetchFn: grantedFetch("not_armed"),
        sleep
      })
    ).resolves.toBeNull();
    expect(stringRpc).toHaveBeenCalledTimes(1);
  });

  it("uses the global fetch when none is injected", async () => {
    const fetchFn = vi.fn(async () => ({ ok: false, status: 503 }));
    vi.stubGlobal("fetch", fetchFn);
    const rpc = rpcOk({ ok: true });
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc,
        appUrl: "https://app.example",
        bearer: "secret"
      })
    ).resolves.toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("waits with the real timer when no sleep is injected", async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: { ok: false }, error: null })
      .mockResolvedValueOnce({ data: { ok: true, source: "bonus" }, error: null });
    const reserve = await retrySmsReserveAfterAutoReload({
      businessId: BIZ,
      textUnits: 1,
      destinationE164: "+15551234567",
      rpc,
      appUrl: "https://app.example",
      bearer: "secret",
      fetchFn: grantedFetch("in_flight")
    });
    expect(reserve).toEqual({ ok: true, source: "bonus" });
  });

  it("reads the platform URL from Deno when the caller does not pass one", async () => {
    (globalThis as { Deno?: unknown }).Deno = {};
    const rpc = rpcOk({ ok: true });
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc
      })
    ).resolves.toBeNull();

    (globalThis as { Deno?: unknown }).Deno = { env: {} };
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc
      })
    ).resolves.toBeNull();

    (globalThis as { Deno?: unknown }).Deno = { env: { get: () => undefined } };
    await expect(
      retrySmsReserveAfterAutoReload({
        businessId: BIZ,
        textUnits: 1,
        destinationE164: "+15551234567",
        rpc
      })
    ).resolves.toBeNull();

    const fetchFn = grantedFetch();
    (globalThis as { Deno?: unknown }).Deno = {
      env: {
        get: (name: string) =>
          name === "NEXT_PUBLIC_APP_URL" ? " https://from-deno.example " : " deno-secret "
      }
    };
    const reserve = await retrySmsReserveAfterAutoReload({
      businessId: BIZ,
      textUnits: 1,
      destinationE164: "+15551234567",
      rpc,
      fetchFn
    });
    expect(reserve).toEqual({ ok: true });
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit
    ];
    expect(url).toBe("https://from-deno.example/api/internal/usage-pack-auto-reload-now");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer deno-secret");
  });
});
