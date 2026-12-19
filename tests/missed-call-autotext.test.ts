import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  MISSED_CALL_AUTOTEXT_WINDOW_SECONDS,
  buildMissedCallAutotextMessage,
  missedCallAutotextTierAllowed,
  sendMissedCallAutotext,
  type AutotextSupabase
} from "../supabase/functions/_shared/missed_call_autotext";

type RpcResult = { data: unknown; error: { message: string } | null };

function makeSupabase(overrides: {
  business?: RpcResult;
  channelSettings?: RpcResult;
  telnyxSettings?: RpcResult;
  contacts?: RpcResult;
  /** Queued results per table, consumed in call order (brand reads). */
  tables?: Record<string, RpcResult[]>;
  rpc?: (fn: string, args: Record<string, unknown>) => RpcResult;
}) {
  const updateEq = vi.fn().mockResolvedValue({ data: null, error: null });
  const update = vi.fn().mockReturnValue({ eq: updateEq });
  const deleteEq = vi.fn().mockResolvedValue({ data: null, error: null });
  const deleteFn = vi.fn().mockReturnValue({ eq: deleteEq });
  const insert = vi.fn().mockResolvedValue({ data: null, error: null });
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    if (overrides.rpc) return overrides.rpc(fn, args);
    if (fn === "sms_is_opted_out") return { data: false, error: null };
    if (fn === "try_mark_missed_call_autotext") return { data: "ledger-1", error: null };
    if (fn === "try_reserve_sms_outbound_slot") {
      return { data: { ok: true, source: "included" }, error: null };
    }
    return { data: null, error: null };
  });
  const queues = new Map(
    Object.entries(overrides.tables ?? {}).map(([k, v]) => [k, [...v]])
  );
  const nextResult = (table: string, list: boolean): RpcResult => {
    const queued = queues.get(table)?.shift();
    if (queued) return queued;
    if (table === "businesses") {
      return overrides.business ?? { data: { tier: "standard", name: "Sunrise Realty" }, error: null };
    }
    if (table === "business_channel_settings") {
      return overrides.channelSettings ?? { data: null, error: null };
    }
    if (table === "business_telnyx_settings") {
      return (
        overrides.telnyxSettings ?? {
          data: {
            telnyx_messaging_profile_id: "prof_biz",
            telnyx_sms_from_e164: "+15550001111"
          },
          error: null
        }
      );
    }
    if (table === "contacts" && list) {
      return overrides.contacts ?? { data: [], error: null };
    }
    return { data: list ? [] : null, error: null };
  };
  const from = vi.fn((table: string) => {
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "eq", "neq", "in", "or", "order", "limit"]) {
      builder[m] = vi.fn(() => builder);
    }
    builder.maybeSingle = vi.fn(async () => nextResult(table, false));
    builder.then = (
      resolve: (v: RpcResult) => unknown,
      reject?: (e: unknown) => unknown
    ) => Promise.resolve(nextResult(table, true)).then(resolve, reject);
    builder.update = update;
    builder.delete = deleteFn;
    builder.insert = insert;
    return builder;
  });
  return {
    supabase: { from, rpc } as unknown as AutotextSupabase,
    from,
    rpc,
    update,
    updateEq,
    deleteFn,
    deleteEq,
    insert
  };
}

function okFetch(mid = "msg_1") {
  return vi.fn().mockResolvedValue({
    ok: true,
    json: vi.fn().mockResolvedValue({ data: { id: mid } })
  }) as unknown as typeof fetch;
}

const baseOpts = {
  businessId: "biz-1",
  callerE164: "+15551234567",
  reason: "concurrent_limit" as const,
  telnyxApiKey: "key_1",
  defaultMessagingProfileId: "prof_env",
  defaultFromE164: "+15559990000"
};

describe("missed-call auto-text helper", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("missedCallAutotextTierAllowed gates on standard/enterprise", () => {
    expect(missedCallAutotextTierAllowed("standard")).toBe(true);
    expect(missedCallAutotextTierAllowed("enterprise")).toBe(true);
    expect(missedCallAutotextTierAllowed("starter")).toBe(false);
    expect(missedCallAutotextTierAllowed(null)).toBe(false);
    expect(missedCallAutotextTierAllowed(undefined)).toBe(false);
  });

  it("buildMissedCallAutotextMessage includes the business name when present", () => {
    expect(buildMissedCallAutotextMessage("Sunrise Realty")).toBe(
      "Sorry we missed your call! This is Sunrise Realty. Reply here and we'll help you by text."
    );
    expect(buildMissedCallAutotextMessage("  ")).toBe(
      "Sorry we missed your call! Reply here and we'll help you by text."
    );
    expect(buildMissedCallAutotextMessage(null)).toContain("Sorry we missed your call!");
  });

  it("sends the auto-text and records the Telnyx message id on the ledger row", async () => {
    const { supabase, rpc, update, updateEq, insert } = makeSupabase({});
    const fetchFn = okFetch("msg_42");

    const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, fetchFn });

    expect(outcome).toEqual({ status: "sent", telnyxMessageId: "msg_42" });
    expect(rpc).toHaveBeenCalledWith("try_mark_missed_call_autotext", {
      p_business_id: "biz-1",
      p_caller_e164: "+15551234567",
      p_reason: "concurrent_limit",
      p_window_seconds: MISSED_CALL_AUTOTEXT_WINDOW_SECONDS
    });
    expect(rpc).toHaveBeenCalledWith("try_reserve_sms_outbound_slot", {
      p_business_id: "biz-1",
      p_text_units: 1,
      p_destination_e164: "+15551234567"
    });
    const [url, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://api.telnyx.com/v2/messages");
    const body = JSON.parse((init as { body: string }).body);
    expect(body).toEqual({
      to: "+15551234567",
      from: "+15550001111",
      text: "Sorry we missed your call! This is Sunrise Realty. Reply here and we'll help you by text.",
      messaging_profile_id: "prof_biz"
    });
    expect(update).toHaveBeenCalledWith({ telnyx_message_id: "msg_42" });
    expect(updateEq).toHaveBeenCalledWith("id", "ledger-1");
    expect(insert).toHaveBeenCalledWith({
      business_id: "biz-1",
      to_e164: "+15551234567",
      from_e164: "+15550001111",
      body: "Sorry we missed your call! This is Sunrise Realty. Reply here and we'll help you by text.",
      source: "missed_call_autotext",
      run_id: null,
      flow_id: null,
      telnyx_message_id: "msg_42",
      channel: "sms"
    });
  });

  it("still reports sent when the dashboard history insert throws", async () => {
    const { supabase, insert } = makeSupabase({});
    insert.mockRejectedValueOnce(new Error("log down"));
    const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, fetchFn: okFetch("msg_7") });
    expect(outcome).toEqual({ status: "sent", telnyxMessageId: "msg_7" });
    expect(insert).toHaveBeenCalled();
  });

  it("falls back to env messaging profile + from number when tenant settings are empty", async () => {
    const { supabase } = makeSupabase({
      telnyxSettings: { data: { telnyx_messaging_profile_id: "", telnyx_sms_from_e164: null }, error: null }
    });
    const fetchFn = okFetch();

    const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, fetchFn });

    expect(outcome.status).toBe("sent");
    const body = JSON.parse(
      ((fetchFn as ReturnType<typeof vi.fn>).mock.calls[0][1] as { body: string }).body
    );
    expect(body.from).toBe("+15559990000");
    expect(body.messaging_profile_id).toBe("prof_env");
  });

  it("sends without a ledger update when Telnyx returns no message id", async () => {
    const { supabase, update, insert } = makeSupabase({});
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ data: {} })
    }) as unknown as typeof fetch;

    const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, fetchFn });
    expect(outcome).toEqual({ status: "sent" });
    expect(update).not.toHaveBeenCalled();
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ source: "missed_call_autotext", telnyx_message_id: null })
    );
  });

  it("uses global fetch and the nameless copy when fetchFn/business name are absent", async () => {
    const { supabase } = makeSupabase({
      business: { data: { tier: "standard" }, error: null }
    });
    const globalFetch = okFetch("msg_global");
    vi.stubGlobal("fetch", globalFetch);
    try {
      const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts });
      expect(outcome).toEqual({ status: "sent", telnyxMessageId: "msg_global" });
      const body = JSON.parse(
        ((globalFetch as ReturnType<typeof vi.fn>).mock.calls[0][1] as { body: string }).body
      );
      expect(body.text).toBe("Sorry we missed your call! Reply here and we'll help you by text.");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("tolerates a non-JSON Telnyx success body", async () => {
    const { supabase } = makeSupabase({});
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockRejectedValue(new Error("bad json"))
    }) as unknown as typeof fetch;

    const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, fetchFn });
    expect(outcome).toEqual({ status: "sent" });
  });

  it("skips anonymous / malformed callers", async () => {
    const { supabase, rpc } = makeSupabase({});
    for (const callerE164 of [null, "", "anonymous", "15551234567", "+1555"]) {
      const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, callerE164 });
      expect(outcome).toEqual({ status: "skipped", reason: "no_caller" });
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it("skips starter-tier businesses", async () => {
    const { supabase } = makeSupabase({
      business: { data: { tier: "starter", name: "Solo Shop" }, error: null }
    });
    const outcome = await sendMissedCallAutotext(supabase, baseOpts);
    expect(outcome).toEqual({ status: "skipped", reason: "tier" });
  });

  it("fails when the business lookup errors", async () => {
    const { supabase } = makeSupabase({
      business: { data: null, error: { message: "db down" } }
    });
    const outcome = await sendMissedCallAutotext(supabase, baseOpts);
    expect(outcome).toEqual({ status: "failed", reason: "business_lookup:db down" });
  });

  it("skips when the per-tenant kill switch is off", async () => {
    const { supabase } = makeSupabase({
      channelSettings: { data: { missed_call_autotext_enabled: false }, error: null }
    });
    const outcome = await sendMissedCallAutotext(supabase, baseOpts);
    expect(outcome).toEqual({ status: "skipped", reason: "disabled" });
  });

  it("treats a missing channel-settings row as enabled", async () => {
    const { supabase } = makeSupabase({ channelSettings: { data: null, error: null } });
    const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, fetchFn: okFetch() });
    expect(outcome.status).toBe("sent");
  });

  it("skips opted-out callers and opt-out lookup failures", async () => {
    const optedOut = makeSupabase({
      rpc: (fn) =>
        fn === "sms_is_opted_out" ? { data: true, error: null } : { data: null, error: null }
    });
    expect(await sendMissedCallAutotext(optedOut.supabase, baseOpts)).toEqual({
      status: "skipped",
      reason: "opt_out"
    });

    const lookupFail = makeSupabase({
      rpc: (fn) =>
        fn === "sms_is_opted_out"
          ? { data: null, error: { message: "rpc down" } }
          : { data: null, error: null }
    });
    expect(await sendMissedCallAutotext(lookupFail.supabase, baseOpts)).toEqual({
      status: "skipped",
      reason: "opt_out_lookup_failed"
    });
  });

  it("skips a DNC-tagged contact before claiming the dedup row", async () => {
    const { supabase, rpc } = makeSupabase({
      contacts: { data: [{ do_not_contact: false, tags: ["Do Not Contact"] }], error: null }
    });
    const fetchFn = okFetch("msg_dnc");

    const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, fetchFn });
    expect(outcome).toEqual({ status: "skipped", reason: "do_not_contact" });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalledWith("try_mark_missed_call_autotext", expect.anything());
  });

  it("fails closed when the DNC lookup errors", async () => {
    const { supabase } = makeSupabase({
      contacts: { data: null, error: { message: "contacts down" } }
    });
    const fetchFn = okFetch("msg_dnc_err");

    const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, fetchFn });
    expect(outcome).toEqual({ status: "skipped", reason: "do_not_contact_lookup_failed" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("skips when the caller was already texted within the window", async () => {
    const { supabase } = makeSupabase({
      rpc: (fn) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_mark_missed_call_autotext") return { data: null, error: null };
        return { data: null, error: null };
      }
    });
    const outcome = await sendMissedCallAutotext(supabase, baseOpts);
    expect(outcome).toEqual({ status: "skipped", reason: "deduped" });
  });

  it("fails when the dedup claim errors", async () => {
    const { supabase } = makeSupabase({
      rpc: (fn) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_mark_missed_call_autotext") {
          return { data: null, error: { message: "lock timeout" } };
        }
        return { data: null, error: null };
      }
    });
    const outcome = await sendMissedCallAutotext(supabase, baseOpts);
    expect(outcome).toEqual({ status: "failed", reason: "dedup:lock timeout" });
  });

  it("skips when messaging is not configured or the caller IS the business number", async () => {
    const noKey = makeSupabase({});
    expect(
      await sendMissedCallAutotext(noKey.supabase, { ...baseOpts, telnyxApiKey: "" })
    ).toEqual({ status: "skipped", reason: "no_messaging" });
    expect(noKey.deleteEq).toHaveBeenCalledWith("id", "ledger-1");

    const noProfile = makeSupabase({
      telnyxSettings: { data: null, error: null }
    });
    expect(
      await sendMissedCallAutotext(noProfile.supabase, {
        ...baseOpts,
        defaultMessagingProfileId: "",
        defaultFromE164: ""
      })
    ).toEqual({ status: "skipped", reason: "no_messaging" });
    expect(noProfile.deleteEq).toHaveBeenCalledWith("id", "ledger-1");

    const selfCall = makeSupabase({
      telnyxSettings: {
        data: { telnyx_messaging_profile_id: "prof_biz", telnyx_sms_from_e164: "+15551234567" },
        error: null
      }
    });
    expect(await sendMissedCallAutotext(selfCall.supabase, baseOpts)).toEqual({
      status: "skipped",
      reason: "no_messaging"
    });
    expect(selfCall.deleteEq).toHaveBeenCalledWith("id", "ledger-1");
  });

  it("skips when the monthly SMS cap refuses the slot", async () => {
    const { supabase, deleteEq } = makeSupabase({
      rpc: (fn) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_mark_missed_call_autotext") return { data: "ledger-1", error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: false, reason: "monthly_sms_limit" }, error: null };
        }
        return { data: null, error: null };
      }
    });
    const outcome = await sendMissedCallAutotext(supabase, baseOpts);
    expect(outcome).toEqual({ status: "skipped", reason: "sms_cap:monthly_sms_limit" });
    expect(deleteEq).toHaveBeenCalledWith("id", "ledger-1");
  });

  it("reports a generic cap reason when the reserve RPC returns an empty payload", async () => {
    const { supabase, deleteEq } = makeSupabase({
      rpc: (fn) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_mark_missed_call_autotext") return { data: "ledger-1", error: null };
        if (fn === "try_reserve_sms_outbound_slot") return { data: null, error: null };
        return { data: null, error: null };
      }
    });
    const outcome = await sendMissedCallAutotext(supabase, baseOpts);
    expect(outcome).toEqual({ status: "skipped", reason: "sms_cap:monthly_sms_limit" });
    expect(deleteEq).toHaveBeenCalledWith("id", "ledger-1");
  });

  it("fails when the reserve RPC errors", async () => {
    const { supabase, deleteEq } = makeSupabase({
      rpc: (fn) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_mark_missed_call_autotext") return { data: "ledger-1", error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: null, error: { message: "rpc down" } };
        }
        return { data: null, error: null };
      }
    });
    const outcome = await sendMissedCallAutotext(supabase, baseOpts);
    expect(outcome).toEqual({ status: "failed", reason: "sms_reserve:rpc down" });
    expect(deleteEq).toHaveBeenCalledWith("id", "ledger-1");
  });

  it("releases the metered slot (refunding bonus texts) when Telnyx rejects the send", async () => {
    const releaseCalls: Array<Record<string, unknown>> = [];
    const { supabase, insert } = makeSupabase({
      rpc: (fn, args) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_mark_missed_call_autotext") return { data: "ledger-1", error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: true, source: "bonus" }, error: null };
        }
        if (fn === "release_sms_outbound_slot") {
          releaseCalls.push(args);
          return { data: null, error: null };
        }
        return { data: null, error: null };
      }
    });
    const fetchFn = vi.fn().mockResolvedValue({ ok: false, status: 422 }) as unknown as typeof fetch;

    const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, fetchFn });
    expect(outcome).toEqual({ status: "failed", reason: "telnyx_422" });
    expect(releaseCalls).toEqual([{ p_business_id: "biz-1", p_refund_bonus: true, p_text_units: 1 }]);
    expect(insert).not.toHaveBeenCalled();

    const charged: Array<Record<string, unknown>> = [];
    const chargedDb = makeSupabase({
      rpc: (fn, args) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_mark_missed_call_autotext") return { data: "ledger-1", error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: true, source: "plan", charge_id: "chg-auto" }, error: null };
        }
        if (fn === "release_sms_outbound_slot") {
          charged.push(args);
          return { data: null, error: null };
        }
        return { data: null, error: null };
      }
    });
    expect(
      await sendMissedCallAutotext(chargedDb.supabase, { ...baseOpts, fetchFn })
    ).toEqual({ status: "failed", reason: "telnyx_422" });
    expect(charged).toEqual([
      {
        p_business_id: "biz-1",
        p_refund_bonus: false,
        p_text_units: 1,
        p_charge_id: "chg-auto"
      }
    ]);
  });

  it("refunds the reserve charge id when Telnyx rejects or the fetch throws", async () => {
    const releaseCalls: Array<Record<string, unknown>> = [];
    const rpc = (fn: string, args: Record<string, unknown>) => {
      if (fn === "sms_is_opted_out") return { data: false, error: null };
      if (fn === "try_mark_missed_call_autotext") return { data: "ledger-1", error: null };
      if (fn === "try_reserve_sms_outbound_slot") {
        return { data: { ok: true, source: "split", charge_id: "ch-auto" }, error: null };
      }
      if (fn === "release_sms_outbound_slot") {
        releaseCalls.push(args);
        return { data: null, error: null };
      }
      return { data: null, error: null };
    };
    const rejected = makeSupabase({ rpc });
    const rejectFetch = vi.fn().mockResolvedValue({ ok: false, status: 422 }) as unknown as typeof fetch;
    expect(await sendMissedCallAutotext(rejected.supabase, { ...baseOpts, fetchFn: rejectFetch })).toEqual({
      status: "failed",
      reason: "telnyx_422"
    });

    const thrown = makeSupabase({ rpc });
    const throwFetch = vi.fn().mockRejectedValue(new Error("network down")) as unknown as typeof fetch;
    expect(await sendMissedCallAutotext(thrown.supabase, { ...baseOpts, fetchFn: throwFetch })).toEqual({
      status: "failed",
      reason: "network down"
    });
    expect(releaseCalls).toEqual([
      { p_business_id: "biz-1", p_refund_bonus: true, p_text_units: 1, p_charge_id: "ch-auto" },
      { p_business_id: "biz-1", p_refund_bonus: true, p_text_units: 1, p_charge_id: "ch-auto" }
    ]);
  });

  it("releases the metered slot but keeps the dedup row when fetch itself throws", async () => {
    const releaseCalls: Array<Record<string, unknown>> = [];
    const { supabase, deleteFn } = makeSupabase({
      rpc: (fn, args) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_mark_missed_call_autotext") return { data: "ledger-1", error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: true, source: "included" }, error: null };
        }
        if (fn === "release_sms_outbound_slot") {
          releaseCalls.push(args);
          return { data: null, error: null };
        }
        return { data: null, error: null };
      }
    });
    const fetchFn = vi.fn().mockRejectedValue(new Error("network down")) as unknown as typeof fetch;

    const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, fetchFn });
    expect(outcome).toEqual({ status: "failed", reason: "network down" });
    expect(releaseCalls).toEqual([{ p_business_id: "biz-1", p_refund_bonus: false, p_text_units: 1 }]);
    expect(deleteFn).not.toHaveBeenCalled();

    const charged: Array<Record<string, unknown>> = [];
    const chargedDb = makeSupabase({
      rpc: (fn, args) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_mark_missed_call_autotext") return { data: "ledger-1", error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: true, source: "bonus", charge_id: "chg-throw" }, error: null };
        }
        if (fn === "release_sms_outbound_slot") {
          charged.push(args);
          return { data: null, error: null };
        }
        return { data: null, error: null };
      }
    });
    expect(
      await sendMissedCallAutotext(chargedDb.supabase, { ...baseOpts, fetchFn })
    ).toEqual({ status: "failed", reason: "network down" });
    expect(charged).toEqual([
      {
        p_business_id: "biz-1",
        p_refund_bonus: true,
        p_text_units: 1,
        p_charge_id: "chg-throw"
      }
    ]);
  });

  it("stringifies non-Error fetch throws while releasing the slot", async () => {
    const { supabase } = makeSupabase({});
    const fetchFn = vi.fn().mockRejectedValue("socket reset") as unknown as typeof fetch;

    const outcome = await sendMissedCallAutotext(supabase, { ...baseOpts, fetchFn });
    expect(outcome).toEqual({ status: "failed", reason: "socket reset" });
  });

  it("returns failed on unexpected throws instead of propagating", async () => {
    const supabase = {
      from: () => {
        throw new Error("boom");
      },
      rpc: vi.fn()
    } as unknown as AutotextSupabase;

    const outcome = await sendMissedCallAutotext(supabase, baseOpts);
    expect(outcome).toEqual({ status: "failed", reason: "boom" });
  });

  it("stringifies non-Error throws", async () => {
    const supabase = {
      from: () => {
        throw "string boom";
      },
      rpc: vi.fn()
    } as unknown as AutotextSupabase;

    const outcome = await sendMissedCallAutotext(supabase, baseOpts);
    expect(outcome).toEqual({ status: "failed", reason: "string boom" });
  });
});

describe("missed-call autotext brand separation", () => {
  const BRAND_CONFIG = {
    brands: [
      { key: "brandx", displayName: "Brand X", numbers: ["+15550001001"] },
      { key: "brandy", displayName: "Brand Y", numbers: ["+15550001002"] }
    ]
  };
  const brandedBusiness = {
    data: { tier: "standard", name: "Example Co", brand_config: BRAND_CONFIG },
    error: null
  };

  it("buildMissedCallAutotextMessage appends the booking link only when given", () => {
    expect(
      buildMissedCallAutotextMessage("Brand Y", "https://www.example.com/book/brand-y")
    ).toBe(
      "Sorry we missed your call! This is Brand Y. Reply here and we'll help you by text, or book here: https://www.example.com/book/brand-y"
    );
    expect(buildMissedCallAutotextMessage("Brand Y", "  ")).toBe(
      "Sorry we missed your call! This is Brand Y. Reply here and we'll help you by text."
    );
  });

  it("texts as the called brand with its booking link", async () => {
    const { supabase, insert } = makeSupabase({
      business: brandedBusiness,
      tables: {
        // DNC guard list read, then the brand contact read.
        contacts: [
          { data: [], error: null },
          { data: null, error: null }
        ],
        sms_rowboat_threads: [{ data: [], error: null }],
        voice_handoff_sessions: [{ data: [], error: null }],
        booking_pages: [
          {
            data: [
              { enabled: true, slug: "example", token: null, brand_name: null, is_primary: true },
              { enabled: true, slug: "brand-y", token: null, brand_name: "Brand Y", is_primary: false }
            ],
            error: null
          }
        ]
      }
    });
    const fetchFn = okFetch("msg_brand");
    const outcome = await sendMissedCallAutotext(supabase, {
      ...baseOpts,
      businessNumberE164: "+15550001002",
      callControlId: null,
      appOrigin: "https://www.example.com",
      fetchFn
    });
    expect(outcome.status).toBe("sent");
    const body = JSON.parse(
      ((fetchFn as ReturnType<typeof vi.fn>).mock.calls[0][1] as { body: string }).body
    );
    expect(body.text).toBe(
      "Sorry we missed your call! This is Brand Y. Reply here and we'll help you by text, or book here: https://www.example.com/book/brand-y"
    );
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ body: body.text, source: "missed_call_autotext" })
    );
  });

  it("the session stamp names the brand when no DID is available", async () => {
    const { supabase } = makeSupabase({
      business: brandedBusiness,
      tables: {
        voice_handoff_sessions: [
          { data: { context: { brand: "brandx" } }, error: null }
        ],
        booking_pages: [{ data: [], error: null }]
      }
    });
    const fetchFn = okFetch();
    const outcome = await sendMissedCallAutotext(supabase, {
      ...baseOpts,
      callControlId: "call-1",
      appOrigin: "https://www.example.com",
      fetchFn
    });
    expect(outcome.status).toBe("sent");
    const body = JSON.parse(
      ((fetchFn as ReturnType<typeof vi.fn>).mock.calls[0][1] as { body: string }).body
    );
    expect(body.text).toBe(
      "Sorry we missed your call! This is Brand X. Reply here and we'll help you by text."
    );
  });

  it("unresolved brand on an active tenant keeps the business copy", async () => {
    const { supabase } = makeSupabase({
      business: brandedBusiness,
      tables: {
        contacts: [
          { data: [], error: null },
          { data: null, error: null }
        ],
        sms_rowboat_threads: [{ data: [], error: null }],
        voice_handoff_sessions: [{ data: [], error: null }]
      }
    });
    const fetchFn = okFetch();
    const outcome = await sendMissedCallAutotext(supabase, {
      ...baseOpts,
      businessNumberE164: "+15550009999",
      appOrigin: "https://www.example.com",
      fetchFn
    });
    expect(outcome.status).toBe("sent");
    const body = JSON.parse(
      ((fetchFn as ReturnType<typeof vi.fn>).mock.calls[0][1] as { body: string }).body
    );
    expect(body.text).toBe(
      "Sorry we missed your call! This is Example Co. Reply here and we'll help you by text."
    );
  });
});

describe("forwarded missed call autotext wiring", () => {
  it("passes the dialed business number on every forwarded path", () => {
    const callEnd = readFileSync(
      "supabase/functions/telnyx-voice-call-end/index.ts",
      "utf8"
    );
    // logForwardedCallOutcome forwards it into sendMissedCallAutotext,
    // the handoff chain reads it off the session context, and the
    // warm-transfer leg carries it in its wt client_state.
    expect(callEnd).toContain("businessNumberE164: args.businessNumberE164 ?? null");
    expect(callEnd).toContain("businessNumberE164: sessCtx.to_e164 || null");
    expect(callEnd).toContain("businessNumberE164: wt.businessNumberE164 ?? null");
    const inbound = readFileSync(
      "supabase/functions/telnyx-voice-inbound/index.ts",
      "utf8"
    );
    expect(inbound.match(/businessNumberE164: toE164/g)).toHaveLength(4);
  });
});
