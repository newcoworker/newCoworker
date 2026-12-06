import { describe, expect, it, vi } from "vitest";
import {
  meterOperationalSms,
  releaseOperationalSms,
  sendOperationalSms,
  sendQuotaReservedSms,
  type OperationalMeterSupabase
} from "../supabase/functions/_shared/sms_operational_meter.ts";

const BIZ = "11111111-1111-4111-8111-111111111111";

function supa(rpcImpl: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>): OperationalMeterSupabase & { rpc: ReturnType<typeof vi.fn> } {
  return { rpc: vi.fn(rpcImpl) };
}

describe("meterOperationalSms", () => {
  it("counts and surfaces the ledger source", async () => {
    const s = supa(async () => ({ data: { counted: true, source: "overage" }, error: null }));
    expect(await meterOperationalSms(s, BIZ)).toEqual({ counted: true, detail: "overage", textUnits: 1 });
    expect(s.rpc).toHaveBeenCalledWith("meter_sms_operational_send", { p_business_id: BIZ, p_text_units: 1 });
  });

  it("defaults the source to plan when the RPC omits it", async () => {
    const s = supa(async () => ({ data: { counted: true }, error: null }));
    expect(await meterOperationalSms(s, BIZ)).toEqual({ counted: true, detail: "plan", textUnits: 1 });
  });

  it("keeps a string charge id on the outcome and drops a blank one", async () => {
    const withId = supa(async () => ({
      data: { counted: true, source: "plan", charge_id: "chg-1" },
      error: null
    }));
    expect(await meterOperationalSms(withId, BIZ, 2)).toEqual({
      counted: true,
      detail: "plan",
      textUnits: 2,
      chargeId: "chg-1"
    });
    const blank = supa(async () => ({
      data: { counted: true, source: "bonus", charge_id: "" },
      error: null
    }));
    expect(await meterOperationalSms(blank, BIZ)).toEqual({
      counted: true,
      detail: "bonus",
      textUnits: 1
    });
  });

  it("reports not-counted reasons without throwing", async () => {
    const s = supa(async () => ({ data: { counted: false, reason: "no_business" }, error: null }));
    expect(await meterOperationalSms(s, BIZ)).toEqual({ counted: false, detail: "no_business", textUnits: 1 });

    const empty = supa(async () => ({ data: null, error: null }));
    expect(await meterOperationalSms(empty, BIZ)).toEqual({ counted: false, detail: "not_counted", textUnits: 1 });
  });

  it("never throws: RPC errors and thrown shapes become outcomes", async () => {
    const rpcErr = supa(async () => ({ data: null, error: { message: "db down" } }));
    expect(await meterOperationalSms(rpcErr, BIZ)).toEqual({
      counted: false,
      detail: "rpc_error:db down",
      textUnits: 1
    });

    const throwing = supa(async () => {
      throw new Error("boom");
    });
    expect(await meterOperationalSms(throwing, BIZ)).toEqual({
      counted: false,
      detail: "error:boom",
      textUnits: 1
    });

    const throwingString = supa(async () => {
      throw "plain";
    });
    expect(await meterOperationalSms(throwingString, BIZ)).toEqual({
      counted: false,
      detail: "error:plain",
      textUnits: 1
    });
  });
});

describe("releaseOperationalSms", () => {
  it("skips entirely when nothing was counted", async () => {
    const s = supa(async () => ({ data: null, error: null }));
    await releaseOperationalSms(s, BIZ, { counted: false, detail: "no_business", textUnits: 0 });
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it("releases with a bonus refund when the meter consumed a bonus text", async () => {
    const s = supa(async () => ({ data: null, error: null }));
    await releaseOperationalSms(s, BIZ, { counted: true, detail: "bonus", textUnits: 1 });
    expect(s.rpc).toHaveBeenCalledWith("release_sms_outbound_slot", {
      p_business_id: BIZ,
      p_refund_bonus: true,
      p_text_units: 1
    });

    await releaseOperationalSms(s, BIZ, { counted: true, detail: "plan", textUnits: 1 });
    expect(s.rpc).toHaveBeenLastCalledWith("release_sms_outbound_slot", {
      p_business_id: BIZ,
      p_refund_bonus: false,
      p_text_units: 1
    });

    await releaseOperationalSms(s, BIZ, {
      counted: true,
      detail: "plan",
      textUnits: 2,
      chargeId: "chg-1"
    });
    expect(s.rpc).toHaveBeenLastCalledWith("release_sms_outbound_slot", {
      p_business_id: BIZ,
      p_refund_bonus: false,
      p_text_units: 2,
      p_charge_id: "chg-1"
    });
  });

  it("never throws on release failures (Error, string, rpc error)", async () => {
    const rpcErr = supa(async () => ({ data: null, error: { message: "x" } }));
    await expect(
      releaseOperationalSms(rpcErr, BIZ, { counted: true, detail: "plan", textUnits: 1 })
    ).resolves.toBeUndefined();

    const throwing = supa(async () => {
      throw new Error("boom");
    });
    await expect(
      releaseOperationalSms(throwing, BIZ, { counted: true, detail: "plan", textUnits: 1 })
    ).resolves.toBeUndefined();

    const throwingString = supa(async () => {
      throw "plain";
    });
    await expect(
      releaseOperationalSms(throwingString, BIZ, { counted: true, detail: "plan", textUnits: 1 })
    ).resolves.toBeUndefined();
  });
});

describe("sendOperationalSms", () => {
  const sendParams = (fetchImpl: typeof fetch) => ({
    apiKey: "k",
    messagingProfileId: "p",
    fromE164: "+14385550109",
    toE164: "+15145550118",
    text: "hello",
    fetchImpl
  });

  const okFetch = () =>
    vi.fn(async () => new Response(JSON.stringify({ data: { id: "m1" } }), { status: 200 }));
  const failFetch = () => vi.fn(async () => new Response("err", { status: 500 }));

  it("meters then sends; success keeps the counted slot", async () => {
    const s = supa(async (fn) =>
      fn === "meter_sms_operational_send"
        ? { data: { counted: true, source: "plan" }, error: null }
        : { data: null, error: null }
    );
    const res = await sendOperationalSms(s, BIZ, sendParams(okFetch() as unknown as typeof fetch));
    expect(res.ok).toBe(true);
    expect(s.rpc).toHaveBeenCalledWith("meter_sms_operational_send", { p_business_id: BIZ, p_text_units: 1 });
    expect(s.rpc).not.toHaveBeenCalledWith("release_sms_outbound_slot", expect.anything());
  });

  it("releases the counted slot when the send never left Telnyx", async () => {
    const s = supa(async (fn) =>
      fn === "meter_sms_operational_send"
        ? { data: { counted: true, source: "bonus" }, error: null }
        : { data: null, error: null }
    );
    const res = await sendOperationalSms(s, BIZ, sendParams(failFetch() as unknown as typeof fetch));
    expect(res.ok).toBe(false);
    expect(s.rpc).toHaveBeenCalledWith("release_sms_outbound_slot", {
      p_business_id: BIZ,
      p_refund_bonus: true,
      p_text_units: 1
    });
  });

  it("skips metering entirely for sends with no routable tenant", async () => {
    const s = supa(async () => ({ data: null, error: null }));
    const ok = await sendOperationalSms(s, null, sendParams(okFetch() as unknown as typeof fetch));
    expect(ok.ok).toBe(true);
    const fail = await sendOperationalSms(s, null, sendParams(failFetch() as unknown as typeof fetch));
    expect(fail.ok).toBe(false);
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it("releases the counted slot when the send transport THROWS (network error)", async () => {
    const s = supa(async (fn) =>
      fn === "meter_sms_operational_send"
        ? { data: { counted: true, source: "plan" }, error: null }
        : { data: null, error: null }
    );
    const throwingFetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      sendOperationalSms(s, BIZ, sendParams(throwingFetch as unknown as typeof fetch))
    ).rejects.toThrow("fetch failed");
    expect(s.rpc).toHaveBeenCalledWith("release_sms_outbound_slot", {
      p_business_id: BIZ,
      p_refund_bonus: false,
      p_text_units: 1
    });
  });

  it("rethrows a transport error without releasing when no tenant was metered", async () => {
    const s = supa(async () => ({ data: null, error: null }));
    const throwingFetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      sendOperationalSms(s, null, sendParams(throwingFetch as unknown as typeof fetch))
    ).rejects.toThrow("fetch failed");
    expect(s.rpc).not.toHaveBeenCalled();
  });
});

describe("sendQuotaReservedSms", () => {
  const sendParams = (fetchImpl: typeof fetch) => ({
    apiKey: "k",
    messagingProfileId: "p",
    fromE164: "+14385550109",
    toE164: "+15145550118",
    text: "hello",
    fetchImpl
  });

  const okFetch = () =>
    vi.fn(async () => new Response(JSON.stringify({ data: { id: "m1" } }), { status: 200 }));
  const failFetch = () => vi.fn(async () => new Response("err", { status: 500 }));

  const reserveOk = (source = "plan") => ({
    data: { ok: true, source, window_start: "2026-11-01T00:00:00Z" },
    error: null
  });
  const reserveCapped = () => ({
    data: { ok: false, reason: "monthly_sms_limit", window_start: "2026-11-01T00:00:00Z" },
    error: null
  });
  const markOk = () => ({ data: true, error: null });
  const notifyOkFetch = () =>
    vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

  it("reserves then sends; success keeps the reserved slot", async () => {
    const telnyx = okFetch();
    const s = supa(async (fn) => (fn === "try_reserve_sms_outbound_slot" ? reserveOk() : { data: null, error: null }));
    const res = await sendQuotaReservedSms(
      s,
      BIZ,
      sendParams(telnyx as unknown as typeof fetch),
      { notifyUrl: "https://supa.example/functions/v1/notifications", bearer: "svc" }
    );
    expect(res.ok).toBe(true);
    expect(res.capped).toBe(false);
    expect(s.rpc).toHaveBeenCalledWith("try_reserve_sms_outbound_slot", {
      p_business_id: BIZ,
      p_text_units: 1,
      p_destination_e164: "+15145550118"
    });
    expect(s.rpc).not.toHaveBeenCalledWith("release_sms_outbound_slot", expect.anything());
    expect(telnyx).toHaveBeenCalledTimes(1);
  });

  it("refuses at the monthly cap without calling Telnyx and fires the cap alert once", async () => {
    const telnyx = okFetch();
    const notifyFetch = notifyOkFetch();
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") return reserveCapped();
      if (fn === "mark_usage_cap_alert") return markOk();
      return { data: null, error: null };
    });
    const res = await sendQuotaReservedSms(
      s,
      BIZ,
      sendParams(telnyx as unknown as typeof fetch),
      {
        notifyUrl: "https://supa.example/functions/v1/notifications",
        bearer: "svc",
        surface: "teammate_sms",
        fetchFn: notifyFetch as unknown as typeof fetch
      }
    );
    expect(res).toEqual({
      ok: false,
      status: 0,
      body: "",
      channel: "sms",
      capped: true,
      reason: "monthly_sms_limit"
    });
    expect(telnyx).not.toHaveBeenCalled();
    expect(s.rpc).toHaveBeenCalledWith("mark_usage_cap_alert", {
      p_business_id: BIZ,
      p_cap_kind: "sms_monthly",
      p_period_key: "2026-11-01"
    });
    expect(notifyFetch).toHaveBeenCalledTimes(1);
    const [url, init] = notifyFetch.mock.calls[0] as unknown as [string, { body: string }];
    expect(url).toBe("https://supa.example/functions/v1/notifications");
    expect(JSON.parse(init.body).record.task_type).toBe("sms_cap_reached");
    expect(JSON.parse(init.body).record.log_payload.surface).toBe("teammate_sms");
  });

  it("skips the cap alert post when no notify URL/bearer is configured", async () => {
    const telnyx = okFetch();
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") return reserveCapped();
      return { data: null, error: null };
    });
    const res = await sendQuotaReservedSms(s, BIZ, sendParams(telnyx as unknown as typeof fetch));
    expect(res.capped).toBe(true);
    expect(res.reason).toBe("monthly_sms_limit");
    expect(telnyx).not.toHaveBeenCalled();
    expect(s.rpc).not.toHaveBeenCalledWith("mark_usage_cap_alert", expect.anything());
  });

  it("falls back to Deno env for the cap-alert URL and bearer", async () => {
    const telnyx = okFetch();
    const notifyFetch = notifyOkFetch();
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") return reserveCapped();
      if (fn === "mark_usage_cap_alert") return markOk();
      return { data: null, error: null };
    });
    const denoGlobal = globalThis as { Deno?: unknown };
    const prevDeno = denoGlobal.Deno;
    denoGlobal.Deno = {
      env: {
        get: (key: string) =>
          key === "SUPABASE_URL"
            ? "https://supa.example/"
            : key === "SUPABASE_SERVICE_ROLE_KEY"
              ? "  svc-key  "
              : undefined
      }
    };
    try {
      const res = await sendQuotaReservedSms(
        s,
        BIZ,
        sendParams(telnyx as unknown as typeof fetch),
        { surface: "teammate_sms", fetchFn: notifyFetch as unknown as typeof fetch }
      );
      expect(res.capped).toBe(true);
      expect(res.reason).toBe("monthly_sms_limit");
      expect(telnyx).not.toHaveBeenCalled();
      expect(notifyFetch).toHaveBeenCalledTimes(1);
      const [url, init] = notifyFetch.mock.calls[0] as unknown as [
        string,
        { body: string; headers: Record<string, string> }
      ];
      expect(url).toBe("https://supa.example/functions/v1/notifications");
      expect(init.headers.Authorization).toBe("Bearer svc-key");
      expect(JSON.parse(init.body).record.task_type).toBe("sms_cap_reached");
      expect(JSON.parse(init.body).record.log_payload.surface).toBe("teammate_sms");
    } finally {
      denoGlobal.Deno = prevDeno;
    }
  });

  it("skips the cap alert when Deno env has no URL or key", async () => {
    const telnyx = okFetch();
    const notifyFetch = notifyOkFetch();
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") return reserveCapped();
      return { data: null, error: null };
    });
    const denoGlobal = globalThis as { Deno?: unknown };
    const prevDeno = denoGlobal.Deno;
    denoGlobal.Deno = { env: { get: (_key: string) => undefined } };
    try {
      const res = await sendQuotaReservedSms(
        s,
        BIZ,
        sendParams(telnyx as unknown as typeof fetch),
        { fetchFn: notifyFetch as unknown as typeof fetch }
      );
      expect(res.capped).toBe(true);
      expect(res.reason).toBe("monthly_sms_limit");
      expect(telnyx).not.toHaveBeenCalled();
      expect(notifyFetch).not.toHaveBeenCalled();
      expect(s.rpc).not.toHaveBeenCalledWith("mark_usage_cap_alert", expect.anything());
    } finally {
      denoGlobal.Deno = prevDeno;
    }
  });

  it("skips the cap alert when Deno env has no get function", async () => {
    const telnyx = okFetch();
    const notifyFetch = notifyOkFetch();
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") return reserveCapped();
      return { data: null, error: null };
    });
    const denoGlobal = globalThis as { Deno?: unknown };
    const prevDeno = denoGlobal.Deno;
    denoGlobal.Deno = { env: {} };
    try {
      const res = await sendQuotaReservedSms(
        s,
        BIZ,
        sendParams(telnyx as unknown as typeof fetch),
        { fetchFn: notifyFetch as unknown as typeof fetch }
      );
      expect(res.capped).toBe(true);
      expect(res.reason).toBe("monthly_sms_limit");
      expect(telnyx).not.toHaveBeenCalled();
      expect(notifyFetch).not.toHaveBeenCalled();
      expect(s.rpc).not.toHaveBeenCalledWith("mark_usage_cap_alert", expect.anything());
    } finally {
      denoGlobal.Deno = prevDeno;
    }
  });

  it("does not repost the cap alert when the window already alerted", async () => {
    const telnyx = okFetch();
    const notifyFetch = notifyOkFetch();
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") return reserveCapped();
      if (fn === "mark_usage_cap_alert") return { data: false, error: null };
      return { data: null, error: null };
    });
    const res = await sendQuotaReservedSms(
      s,
      BIZ,
      sendParams(telnyx as unknown as typeof fetch),
      {
        notifyUrl: "https://supa.example/functions/v1/notifications",
        bearer: "svc",
        fetchFn: notifyFetch as unknown as typeof fetch
      }
    );
    expect(res.capped).toBe(true);
    expect(notifyFetch).not.toHaveBeenCalled();
  });

  it("recovers after a successful auto-reload and sends", async () => {
    const telnyx = okFetch();
    let reserves = 0;
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") {
        reserves += 1;
        return reserves === 1 ? reserveCapped() : reserveOk();
      }
      return { data: null, error: null };
    });
    const reloadFetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: { outcome: "already_ok" } }), { status: 200 })
    );
    const res = await sendQuotaReservedSms(
      s,
      BIZ,
      sendParams(telnyx as unknown as typeof fetch),
      {
        appUrl: "https://app.example.com",
        cronBearer: "cron-secret",
        fetchFn: reloadFetch as unknown as typeof fetch
      }
    );
    expect(res.ok).toBe(true);
    expect(res.capped).toBe(false);
    expect(reloadFetch).toHaveBeenCalledWith(
      "https://app.example.com/api/internal/usage-pack-auto-reload-now",
      expect.objectContaining({ method: "POST" })
    );
    expect(telnyx).toHaveBeenCalledTimes(1);
  });

  it("refuses without sending when the reserve RPC errors or throws", async () => {
    const telnyx = okFetch();
    const rpcErr = supa(async () => ({ data: null, error: { message: "db down" } }));
    const resErr = await sendQuotaReservedSms(rpcErr, BIZ, sendParams(telnyx as unknown as typeof fetch));
    expect(resErr).toEqual({
      ok: false,
      status: 0,
      body: "",
      channel: "sms",
      capped: false,
      reason: "sms_reserve_failed"
    });
    expect(telnyx).not.toHaveBeenCalled();

    const throwing = supa(async () => {
      throw new Error("boom");
    });
    const resThrow = await sendQuotaReservedSms(throwing, BIZ, sendParams(telnyx as unknown as typeof fetch));
    expect(resThrow.capped).toBe(false);
    expect(resThrow.reason).toBe("sms_reserve_failed");
    expect(telnyx).not.toHaveBeenCalled();
  });

  it("refuses when the reserve RPC throws a non-Error", async () => {
    const telnyx = okFetch();
    const throwing = supa(async () => {
      throw "plain";
    });
    const res = await sendQuotaReservedSms(throwing, BIZ, sendParams(telnyx as unknown as typeof fetch));
    expect(res).toEqual({
      ok: false,
      status: 0,
      body: "",
      channel: "sms",
      capped: false,
      reason: "sms_reserve_failed"
    });
    expect(telnyx).not.toHaveBeenCalled();
  });

  it("refuses when the reserve RPC returns no data", async () => {
    const telnyx = okFetch();
    const s = supa(async () => ({ data: null, error: null }));
    const res = await sendQuotaReservedSms(s, BIZ, sendParams(telnyx as unknown as typeof fetch));
    expect(res).toEqual({
      ok: false,
      status: 0,
      body: "",
      channel: "sms",
      capped: false,
      reason: "sms_reserve_failed"
    });
    expect(telnyx).not.toHaveBeenCalled();
  });

  it("accepts an array recipient, using the first entry", async () => {
    const telnyx = okFetch();
    const s = supa(async (fn) => (fn === "try_reserve_sms_outbound_slot" ? reserveOk() : { data: null, error: null }));
    const res = await sendQuotaReservedSms(s, BIZ, {
      ...sendParams(telnyx as unknown as typeof fetch),
      toE164: ["+15145550118"]
    });
    expect(res.ok).toBe(true);
    expect(res.capped).toBe(false);
    expect(s.rpc).toHaveBeenCalledWith("try_reserve_sms_outbound_slot", {
      p_business_id: BIZ,
      p_text_units: 1,
      p_destination_e164: "+15145550118"
    });
    expect(telnyx).toHaveBeenCalledTimes(1);
  });

  it("falls back to an empty recipient when the array recipient is empty", async () => {
    const telnyx = okFetch();
    const s = supa(async (fn) => (fn === "try_reserve_sms_outbound_slot" ? reserveOk() : { data: null, error: null }));
    const res = await sendQuotaReservedSms(s, BIZ, {
      ...sendParams(telnyx as unknown as typeof fetch),
      toE164: []
    });
    expect(res.ok).toBe(true);
    expect(res.capped).toBe(false);
    expect(s.rpc).toHaveBeenCalledWith("try_reserve_sms_outbound_slot", {
      p_business_id: BIZ,
      p_text_units: 1,
      p_destination_e164: ""
    });
  });

  it("defaults the counted detail to plan when the reserve omits the source", async () => {
    const s = supa(async (fn) =>
      fn === "try_reserve_sms_outbound_slot"
        ? { data: { ok: true, window_start: "2026-11-01T00:00:00Z" }, error: null }
        : { data: null, error: null }
    );
    const res = await sendQuotaReservedSms(
      s,
      BIZ,
      sendParams(failFetch() as unknown as typeof fetch),
      { notifyUrl: "https://supa.example/functions/v1/notifications", bearer: "svc" }
    );
    expect(res.ok).toBe(false);
    expect(res.capped).toBe(false);
    expect(s.rpc).toHaveBeenCalledWith("release_sms_outbound_slot", {
      p_business_id: BIZ,
      p_refund_bonus: false,
      p_text_units: 1
    });
  });

  it("passes non-cap refusal reasons through without a cap alert", async () => {
    const telnyx = okFetch();
    const notifyFetch = notifyOkFetch();
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") {
        return { data: { ok: false, reason: "destination_blocked" }, error: null };
      }
      return { data: null, error: null };
    });
    const res = await sendQuotaReservedSms(
      s,
      BIZ,
      sendParams(telnyx as unknown as typeof fetch),
      {
        notifyUrl: "https://supa.example/functions/v1/notifications",
        bearer: "svc",
        fetchFn: notifyFetch as unknown as typeof fetch
      }
    );
    expect(res).toEqual({
      ok: false,
      status: 0,
      body: "",
      channel: "sms",
      capped: false,
      reason: "destination_blocked"
    });
    expect(telnyx).not.toHaveBeenCalled();
    expect(notifyFetch).not.toHaveBeenCalled();
    expect(s.rpc).not.toHaveBeenCalledWith("mark_usage_cap_alert", expect.anything());
  });

  it("refunds the reserved charge when the send never left Telnyx", async () => {
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") {
        return {
          data: { ok: true, source: "bonus", charge_id: "chg-quota", window_start: "2026-11-01T00:00:00Z" },
          error: null
        };
      }
      return { data: null, error: null };
    });
    const res = await sendQuotaReservedSms(
      s,
      BIZ,
      sendParams(failFetch() as unknown as typeof fetch),
      { notifyUrl: "https://supa.example/functions/v1/notifications", bearer: "svc" }
    );
    expect(res.ok).toBe(false);
    expect(res.capped).toBe(false);
    expect(s.rpc).toHaveBeenCalledWith("release_sms_outbound_slot", {
      p_business_id: BIZ,
      p_refund_bonus: true,
      p_text_units: 1,
      p_charge_id: "chg-quota"
    });
  });

  it("omits a blank reserved charge id from the release", async () => {
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") {
        return {
          data: { ok: true, source: "plan", charge_id: "", window_start: "2026-11-01T00:00:00Z" },
          error: null
        };
      }
      return { data: null, error: null };
    });
    const res = await sendQuotaReservedSms(
      s,
      BIZ,
      sendParams(failFetch() as unknown as typeof fetch),
      { notifyUrl: "https://supa.example/functions/v1/notifications", bearer: "svc" }
    );
    expect(res.ok).toBe(false);
    expect(s.rpc).toHaveBeenCalledWith("release_sms_outbound_slot", {
      p_business_id: BIZ,
      p_refund_bonus: false,
      p_text_units: 1
    });
  });

  it("refunds the reserved charge when the send transport throws", async () => {
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") {
        return {
          data: { ok: true, source: "split", charge_id: "chg-throw", window_start: "2026-11-01T00:00:00Z" },
          error: null
        };
      }
      return { data: null, error: null };
    });
    const throwingFetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      sendQuotaReservedSms(
        s,
        BIZ,
        sendParams(throwingFetch as unknown as typeof fetch),
        { notifyUrl: "https://supa.example/functions/v1/notifications", bearer: "svc" }
      )
    ).rejects.toThrow("fetch failed");
    expect(s.rpc).toHaveBeenCalledWith("release_sms_outbound_slot", {
      p_business_id: BIZ,
      p_refund_bonus: true,
      p_text_units: 1,
      p_charge_id: "chg-throw"
    });
  });

  it("releases the reserved slot when the send never left Telnyx", async () => {
    const s = supa(async (fn) => {
      if (fn === "try_reserve_sms_outbound_slot") return reserveOk("bonus");
      return { data: null, error: null };
    });
    const res = await sendQuotaReservedSms(
      s,
      BIZ,
      sendParams(failFetch() as unknown as typeof fetch),
      { notifyUrl: "https://supa.example/functions/v1/notifications", bearer: "svc" }
    );
    expect(res.ok).toBe(false);
    expect(res.capped).toBe(false);
    expect(s.rpc).toHaveBeenCalledWith("release_sms_outbound_slot", {
      p_business_id: BIZ,
      p_refund_bonus: true,
      p_text_units: 1
    });
  });

  it("releases the reserved slot when the send transport THROWS", async () => {
    const s = supa(async (fn) => (fn === "try_reserve_sms_outbound_slot" ? reserveOk() : { data: null, error: null }));
    const throwingFetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      sendQuotaReservedSms(
        s,
        BIZ,
        sendParams(throwingFetch as unknown as typeof fetch),
        { notifyUrl: "https://supa.example/functions/v1/notifications", bearer: "svc" }
      )
    ).rejects.toThrow("fetch failed");
    expect(s.rpc).toHaveBeenCalledWith("release_sms_outbound_slot", {
      p_business_id: BIZ,
      p_refund_bonus: false,
      p_text_units: 1
    });
  });

  it("sends unmetered when there is no routable tenant", async () => {
    const telnyx = okFetch();
    const s = supa(async () => ({ data: null, error: null }));
    const res = await sendQuotaReservedSms(s, null, sendParams(telnyx as unknown as typeof fetch));
    expect(res.ok).toBe(true);
    expect(res.capped).toBe(false);
    expect(s.rpc).not.toHaveBeenCalled();
    expect(telnyx).toHaveBeenCalledTimes(1);
  });

  it("counts media in the reserved units", async () => {
    const telnyx = okFetch();
    const s = supa(async (fn) => (fn === "try_reserve_sms_outbound_slot" ? reserveOk() : { data: null, error: null }));
    const res = await sendQuotaReservedSms(
      s,
      BIZ,
      {
        ...sendParams(telnyx as unknown as typeof fetch),
        text: "x".repeat(200),
        mediaUrls: ["https://example.com/a.jpg"]
      },
      { notifyUrl: "https://supa.example/functions/v1/notifications", bearer: "svc" }
    );
    expect(res.ok).toBe(true);
    // Any media makes the whole message one MMS at the flat MMS rate.
    expect(s.rpc).toHaveBeenCalledWith("try_reserve_sms_outbound_slot", {
      p_business_id: BIZ,
      p_text_units: 2.2,
      p_destination_e164: "+15145550118"
    });
  });
});
