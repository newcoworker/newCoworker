/**
 * The bridge's operational SMS meter: every successful bridge send
 * (missed-call fallback, intake lead summary, transfer pre-alert) counts
 * against the tenant's operational pool through the same RPC the
 * notifications function uses. These sends used to claim "tracked on the
 * Edge/web side" while nothing counted them.
 */
import { describe, expect, it, vi } from "vitest";

import {
  deliverBridgeOperationalSms,
  meterBridgeOperationalSms
} from "../vps/voice-bridge/src/telnyx-call-actions";
import { smsTextUnits } from "../vps/voice-bridge/src/sms-text-units";

const BIZ = "11111111-1111-4111-8111-111111111111";
const TO = "+16025550199";
const FROM = "+16025550100";
const NOTIFY_URL = "https://x.supabase.co/functions/v1/notifications";

/** Route by URL: Telnyx sends vs the cap-alert POST to notifications. */
function routedFetch(opts: {
  telnyx?: { ok: boolean; status: number; body: string };
  notify?: { ok: boolean; status: number };
}): { fetchImpl: typeof fetch; calls: Array<{ url: string }> } {
  const calls: Array<{ url: string }> = [];
  const fetchImpl = vi.fn(async (url: string) => {
    calls.push({ url });
    if (String(url).includes("/functions/v1/notifications")) {
      const n = opts.notify ?? { ok: true, status: 200 };
      return { ok: n.ok, status: n.status, text: async () => "{}" };
    }
    const t = opts.telnyx ?? { ok: true, status: 200, body: JSON.stringify({ data: { id: "msg-1" } }) };
    return { ok: t.ok, status: t.status, text: async () => t.body };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

type RpcCall = [string, Record<string, unknown>];

/**
 * Bridge client stub: the reserve RPC answers per test, every other RPC
 * answers null, and history inserts land in `logs`.
 */
function bridgeStub(opts: {
  reserve?: (args: Record<string, unknown>) => { data: unknown; error: { message: string } | null };
  mark?: boolean;
  onInsert?: (values: Record<string, unknown>) => void;
  rpcThrows?: (fn: string) => boolean;
}) {
  const rpcCalls: RpcCall[] = [];
  const logs: Array<Record<string, unknown>> = [];
  let marked = false;
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push([fn, args]);
    if (opts.rpcThrows?.(fn)) throw new Error(`${fn} down`);
    if (fn === "try_reserve_sms_outbound_slot") {
      return opts.reserve
        ? opts.reserve(args)
        : { data: { ok: true, source: "plan" }, error: null };
    }
    if (fn === "mark_usage_cap_alert") {
      if (marked) return { data: false, error: null };
      marked = true;
      return { data: opts.mark ?? true, error: null };
    }
    if (fn === "unmark_usage_cap_alert") {
      marked = false;
      return { data: null, error: null };
    }
    return { data: null, error: null };
  });
  const supabase = {
    rpc,
    from: () => ({
      insert: async (values: Record<string, unknown>) => {
        logs.push(values);
        opts.onInsert?.(values);
        return { error: null };
      }
    })
  };
  return { supabase, rpcCalls, logs, rpc };
}

const baseParams = {
  supabase: null as never,
  apiKey: "key_test",
  businessId: BIZ,
  toE164: TO,
  fromE164: FROM,
  text: "intake summary",
  source: "voice_owner_summary" as const,
  capAlertNotifyUrl: NOTIFY_URL,
  capAlertBearer: "service-key"
};

describe("deliverBridgeOperationalSms hard stop", () => {
  it("reserves before sending, counts the reserve, and never double-meters", async () => {
    const { supabase, rpcCalls, logs } = bridgeStub({});
    const { fetchImpl, calls } = routedFetch({});

    const res = await deliverBridgeOperationalSms({
      ...baseParams,
      supabase: supabase as never,
      fetchImpl
    });

    expect(res.ok).toBe(true);
    expect(res.capped).toBe(false);
    const reserve = rpcCalls.find(([fn]) => fn === "try_reserve_sms_outbound_slot");
    expect(reserve).toBeDefined();
    expect(reserve?.[1]).toEqual({
      p_business_id: BIZ,
      p_text_units: smsTextUnits("intake summary"),
      p_destination_e164: TO
    });
    // The reserve already counted the units; a post-send meter would double
    // count the same text.
    expect(rpcCalls.some(([fn]) => fn === "meter_sms_operational_send")).toBe(false);
    expect(calls.some((c) => c.url === "https://api.telnyx.com/v2/messages")).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.source).toBe("voice_owner_summary");
  });

  it("refuses at the monthly cap: no Telnyx send, no history row, one cap alert", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { supabase, rpcCalls, logs } = bridgeStub({
        reserve: () => ({ data: { ok: false, reason: "monthly_sms_limit" }, error: null })
      });
      const { fetchImpl } = routedFetch({});

      const res = await deliverBridgeOperationalSms({
        ...baseParams,
        supabase: supabase as never,
        fetchImpl
      });

      expect(res.ok).toBe(false);
      expect(res.capped).toBe(true);
      expect(fetchImpl).not.toHaveBeenCalledWith(
        "https://api.telnyx.com/v2/messages",
        expect.anything()
      );
      expect(logs).toHaveLength(0);
      expect(rpcCalls).toContainEqual([
        "mark_usage_cap_alert",
        {
          p_business_id: BIZ,
          p_cap_kind: "sms_monthly",
          p_period_key: expect.stringMatching(/^\d{4}-\d{2}-01$/)
        }
      ]);
      const notifyCall = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.find(
        ([url]) => String(url) === NOTIFY_URL
      );
      expect(notifyCall).toBeDefined();
      const body = JSON.parse(
        (notifyCall?.[1] as { body: string }).body
      ) as { record: { task_type: string; log_payload: Record<string, unknown> } };
      expect(body.record.task_type).toBe("sms_cap_reached");
      expect(body.record.log_payload).toMatchObject({ surface: "voice_owner_summary" });
    } finally {
      errSpy.mockRestore();
    }
  });

  it("does not post a second cap alert when the window was already alerted", async () => {
    const { supabase } = bridgeStub({
      reserve: () => ({ data: { ok: false, reason: "monthly_sms_limit" }, error: null }),
      mark: false
    });
    const { fetchImpl } = routedFetch({});

    const res = await deliverBridgeOperationalSms({
      ...baseParams,
      supabase: supabase as never,
      fetchImpl
    });

    expect(res).toMatchObject({ ok: false, capped: true });
    expect(
      (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([url]) => String(url) === NOTIFY_URL
      )
    ).toHaveLength(0);
  });

  it("rolls the cap-alert mark back when the alert POST fails, so the next refusal retries", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { supabase, rpcCalls } = bridgeStub({
        reserve: () => ({ data: { ok: false, reason: "monthly_sms_limit" }, error: null })
      });
      const { fetchImpl } = routedFetch({ notify: { ok: false, status: 500 } });

      const first = await deliverBridgeOperationalSms({
        ...baseParams,
        supabase: supabase as never,
        fetchImpl
      });
      expect(first).toMatchObject({ ok: false, capped: true });
      expect(rpcCalls).toContainEqual([
        "unmark_usage_cap_alert",
        { p_business_id: BIZ, p_cap_kind: "sms_monthly", p_period_key: expect.any(String) }
      ]);

      // The rollback freed the guard, so the next capped refusal alerts again.
      const notifyPosts = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([url]) => String(url) === NOTIFY_URL
      );
      expect(notifyPosts).toHaveLength(1);
      const second = await deliverBridgeOperationalSms({
        ...baseParams,
        supabase: supabase as never,
        fetchImpl
      });
      expect(second).toMatchObject({ ok: false, capped: true });
      expect(
        (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
          ([url]) => String(url) === NOTIFY_URL
        )
      ).toHaveLength(2);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("still refuses when no cap-alert config is wired, and says so", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { supabase, logs } = bridgeStub({
        reserve: () => ({ data: { ok: false, reason: "monthly_sms_limit" }, error: null })
      });
      const { fetchImpl } = routedFetch({});

      const res = await deliverBridgeOperationalSms({
        ...baseParams,
        supabase: supabase as never,
        capAlertNotifyUrl: undefined,
        capAlertBearer: undefined,
        fetchImpl
      });

      expect(res).toMatchObject({ ok: false, capped: true });
      expect(logs).toHaveLength(0);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("refuses (fail closed, no alert) when the reserve RPC errors or throws", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const errored = bridgeStub({
        reserve: () => ({ data: null, error: { message: "rls" } })
      });
      const { fetchImpl } = routedFetch({});
      const resErr = await deliverBridgeOperationalSms({
        ...baseParams,
        supabase: errored.supabase as never,
        fetchImpl
      });
      expect(resErr).toMatchObject({ ok: false, capped: false });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(errored.rpcCalls.some(([fn]) => fn === "mark_usage_cap_alert")).toBe(false);

      const throwing = bridgeStub({ rpcThrows: (fn) => fn === "try_reserve_sms_outbound_slot" });
      const resThrow = await deliverBridgeOperationalSms({
        ...baseParams,
        supabase: throwing.supabase as never,
        fetchImpl: routedFetch({}).fetchImpl
      });
      expect(resThrow).toMatchObject({ ok: false, capped: false });
    } finally {
      errSpy.mockRestore();
    }
  });

  it("releases the reservation when Telnyx rejects, and refunds bonus on a bonus reserve", async () => {
    const { supabase, rpcCalls, logs } = bridgeStub({
      reserve: () => ({ data: { ok: true, source: "bonus" }, error: null })
    });
    const { fetchImpl } = routedFetch({
      telnyx: { ok: false, status: 422, body: "rejected" }
    });

    const res = await deliverBridgeOperationalSms({
      ...baseParams,
      supabase: supabase as never,
      fetchImpl
    });

    expect(res.ok).toBe(false);
    expect(res.capped).toBe(false);
    expect(logs).toHaveLength(0);
    expect(rpcCalls).toContainEqual([
      "release_sms_outbound_slot",
      {
        p_business_id: BIZ,
        p_refund_bonus: true,
        p_text_units: smsTextUnits("intake summary")
      }
    ]);
  });

  it("releases a plan-sourced reservation without a bonus refund on a Telnyx throw", async () => {
    const { supabase, rpcCalls } = bridgeStub({});
    const throwingFetch = vi.fn(async (url: string) => {
      if (url === "https://api.telnyx.com/v2/messages") throw new Error("socket hang up");
      return { ok: true, status: 200, text: async () => "{}" };
    }) as unknown as typeof fetch;

    const res = await deliverBridgeOperationalSms({
      ...baseParams,
      supabase: supabase as never,
      fetchImpl: throwingFetch
    });

    expect(res.ok).toBe(false);
    expect(rpcCalls).toContainEqual([
      "release_sms_outbound_slot",
      {
        p_business_id: BIZ,
        p_refund_bonus: false,
        p_text_units: smsTextUnits("intake summary")
      }
    ]);
  });
});

describe("meterBridgeOperationalSms", () => {
  it("passes the send's billable text units, never a flat 1", async () => {
    // #1189 re-denominated the enforced ledger in carrier parts; the bridge
    // was the last sender still metering every send as one unit, so a
    // 3000-char intake transcript SMS (about 20 GSM parts) recorded as 1.
    const rpc = vi.fn(async () => ({ data: { counted: true }, error: null }));
    await meterBridgeOperationalSms({ rpc }, BIZ, 9);
    expect(rpc).toHaveBeenCalledWith("meter_sms_operational_send", {
      p_business_id: BIZ,
      p_text_units: 9
    });
  });

  it("never throws: an rpc error or a thrown client only warns", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        meterBridgeOperationalSms(
          { rpc: vi.fn(async () => ({ data: null, error: { message: "rls" } })) },
          BIZ,
          1
        )
      ).resolves.toBeUndefined();

      await expect(
        meterBridgeOperationalSms(
          {
            rpc: vi.fn(() => {
              throw new Error("socket hang up");
            }) as never
          },
          BIZ,
          1
        )
      ).resolves.toBeUndefined();

      await expect(
        meterBridgeOperationalSms(
          {
            rpc: vi.fn(() => {
              throw "string blast";
            }) as never
          },
          BIZ,
          1
        )
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
