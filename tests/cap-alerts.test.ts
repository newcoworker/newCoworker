import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  capAlertTaskType,
  claimSmsCapAlertDelivery,
  sendCapAlertOnce,
  smsCapAlertIdempotencyKey,
  smsCapPeriodKey,
  unclaimSmsCapAlertDelivery,
  type CapAlertSupabase
} from "../supabase/functions/_shared/cap_alerts";

function stubSupabase(
  rpcResult: { data: unknown; error: { message: string } | null },
  unmarkResult: { data: unknown; error: { message: string } | null } = { data: null, error: null }
) {
  const rpc = vi.fn(async (fn: string) =>
    fn === "unmark_usage_cap_alert" ? unmarkResult : rpcResult
  );
  return { supabase: { rpc } as unknown as CapAlertSupabase, rpc };
}

const baseOpts = {
  businessId: "biz-1",
  kind: "sms_monthly" as const,
  periodKey: "2026-06-01",
  notifyUrl: "https://x.supabase.co/functions/v1/notifications",
  bearer: "service-key"
};

describe("capAlertTaskType", () => {
  it("maps cap kinds to the notification task types", () => {
    expect(capAlertTaskType("sms_monthly")).toBe("sms_cap_reached");
    expect(capAlertTaskType("chat_spend")).toBe("chat_spend_cap_reached");
    expect(capAlertTaskType("chat_spend_warning")).toBe("chat_spend_cap_warning");
    expect(capAlertTaskType("missed_call_spike")).toBe("missed_call_spike");
  });

  it("locks the owner copy the notifications function sends for the 80% warning", () => {
    const src = readFileSync(
      join(__dirname, "../supabase/functions/notifications/index.ts"),
      "utf8"
    );
    expect(src).toContain(
      "You've used 80% of your AI chat budget this period. Buy a Gemini pack from Billing to avoid slower replies."
    );
  });
});

describe("smsCapPeriodKey", () => {
  it("uses the quota window the metering RPC reported", () => {
    // The text window is anchored to the tenant's Stripe period, so the key
    // has to come from the RPC. Deriving it from `now` would re-alert on the
    // 1st inside one window and stay silent through the real reset.
    expect(smsCapPeriodKey("2026-08-28")).toBe("2026-08-28");
    // Postgres may hand back a full timestamp for a date column.
    expect(smsCapPeriodKey("2026-08-28T00:00:00+00:00")).toBe("2026-08-28");
  });

  it("falls back to the UTC month start when no window is supplied", () => {
    // Covers the deploy gap where new function code runs against the previous
    // RPC, whose result carries no window_start.
    expect(smsCapPeriodKey(null, new Date("2026-06-15T23:59:00Z"))).toBe("2026-06-01");
    expect(smsCapPeriodKey(undefined, new Date("2026-01-01T00:00:00Z"))).toBe("2026-01-01");
  });

  it("falls back rather than trusting a malformed window", () => {
    expect(smsCapPeriodKey("not-a-date", new Date("2026-06-15T00:00:00Z"))).toBe("2026-06-01");
    expect(smsCapPeriodKey("", new Date("2026-06-15T00:00:00Z"))).toBe("2026-06-01");
  });

  it("defaults to now", () => {
    expect(smsCapPeriodKey()).toMatch(/^\d{4}-\d{2}-01$/);
  });
});

describe("smsCapAlertIdempotencyKey", () => {
  it("is stable for one business and window, and distinct across both", () => {
    const key = smsCapAlertIdempotencyKey("biz-1", "2026-11-01");
    expect(smsCapAlertIdempotencyKey("biz-1", "2026-11-01")).toBe(key);
    expect(smsCapAlertIdempotencyKey("biz-1", "2026-12-01")).not.toBe(key);
    expect(smsCapAlertIdempotencyKey("biz-2", "2026-11-01")).not.toBe(key);
    expect(key).toContain("biz-1");
    expect(key).toContain("2026-11-01");
  });
});

describe("claimSmsCapAlertDelivery", () => {
  const claimOpts = {
    businessId: "biz-1",
    kind: "sms_monthly" as const,
    periodKey: "2026-11-01",
    recordId: "record-1"
  };

  it("claims the delivery on first receipt and passes the record id for audit", async () => {
    const rpc = vi.fn(async () => ({ data: true, error: null }));
    const supabase = { rpc } as unknown as CapAlertSupabase;

    await expect(claimSmsCapAlertDelivery(supabase, claimOpts)).resolves.toBe("claimed");
    expect(rpc).toHaveBeenCalledWith("claim_sms_cap_alert_delivery", {
      p_business_id: "biz-1",
      p_cap_kind: "sms_monthly",
      p_period_key: "2026-11-01",
      p_notification_record_id: "record-1"
    });
  });

  it("reports already_delivered on a replay, so the receiver sends nothing", async () => {
    const rpc = vi.fn(async () => ({ data: false, error: null }));
    const supabase = { rpc } as unknown as CapAlertSupabase;

    await expect(claimSmsCapAlertDelivery(supabase, claimOpts)).resolves.toBe(
      "already_delivered"
    );
  });

  it("reports claim_failed (never throws) when the RPC errors", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const rpc = vi.fn(async () => ({ data: null, error: { message: "boom" } }));
      const supabase = { rpc } as unknown as CapAlertSupabase;

      await expect(claimSmsCapAlertDelivery(supabase, claimOpts)).resolves.toBe("claim_failed");
      expect(errSpy).toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("claims without a record id, passing null for the audit column", async () => {
    const rpc = vi.fn(async () => ({ data: true, error: null }));
    const supabase = { rpc } as unknown as CapAlertSupabase;

    await expect(
      claimSmsCapAlertDelivery(supabase, {
        businessId: "biz-1",
        kind: "sms_monthly",
        periodKey: "2026-11-01"
      })
    ).resolves.toBe("claimed");
    expect(rpc).toHaveBeenCalledWith("claim_sms_cap_alert_delivery", {
      p_business_id: "biz-1",
      p_cap_kind: "sms_monthly",
      p_period_key: "2026-11-01",
      p_notification_record_id: null
    });
  });

  it("reports claim_failed (never throws) when the RPC rejects", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const rpc = vi.fn(async () => {
        throw new Error("db down");
      });
      const supabase = { rpc } as unknown as CapAlertSupabase;

      await expect(claimSmsCapAlertDelivery(supabase, claimOpts)).resolves.toBe("claim_failed");
      expect(errSpy).toHaveBeenCalledWith(
        "cap_alert claim failed",
        "sms_monthly",
        "db down"
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  it("reports claim_failed for a non-Error RPC rejection", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const rpc = vi.fn(async () => {
        throw "string failure";
      });
      const supabase = { rpc } as unknown as CapAlertSupabase;

      await expect(claimSmsCapAlertDelivery(supabase, claimOpts)).resolves.toBe("claim_failed");
      expect(errSpy).toHaveBeenCalledWith(
        "cap_alert claim failed",
        "sms_monthly",
        "string failure"
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  it("lets exactly one of two concurrent claims win", async () => {
    // The atomicity lives in Postgres (insert on conflict do nothing); the
    // caller must honor the loser's false instead of treating it as an
    // error and sending anyway. A stateful mock stands in for the RPC.
    let claimed = false;
    const rpc = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (claimed) return { data: false, error: null };
      claimed = true;
      return { data: true, error: null };
    });
    const supabase = { rpc } as unknown as CapAlertSupabase;

    const results = await Promise.all([
      claimSmsCapAlertDelivery(supabase, claimOpts),
      claimSmsCapAlertDelivery(supabase, claimOpts)
    ]);
    expect(results.sort()).toEqual(["already_delivered", "claimed"]);
  });
});

describe("unclaimSmsCapAlertDelivery", () => {
  const unclaimOpts = {
    businessId: "biz-1",
    kind: "sms_monthly" as const,
    periodKey: "2026-11-01"
  };

  it("releases the claim so a redelivery after a Telnyx failure can send", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: null }));
    const supabase = { rpc } as unknown as CapAlertSupabase;

    await expect(unclaimSmsCapAlertDelivery(supabase, unclaimOpts)).resolves.toBeUndefined();
    expect(rpc).toHaveBeenCalledWith("unclaim_sms_cap_alert_delivery", {
      p_business_id: "biz-1",
      p_cap_kind: "sms_monthly",
      p_period_key: "2026-11-01"
    });
  });

  it("never throws when the release RPC errors or rejects", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const errorRpc = vi.fn(async () => ({ data: null, error: { message: "boom" } }));
      await expect(
        unclaimSmsCapAlertDelivery({ rpc: errorRpc } as unknown as CapAlertSupabase, unclaimOpts)
      ).resolves.toBeUndefined();
      expect(errSpy).toHaveBeenCalledWith(
        "cap_alert unclaim failed",
        "sms_monthly",
        "boom"
      );

      const throwingRpc = vi.fn(async () => {
        throw "string failure";
      });
      await expect(
        unclaimSmsCapAlertDelivery(
          { rpc: throwingRpc } as unknown as CapAlertSupabase,
          unclaimOpts
        )
      ).resolves.toBeUndefined();
      expect(errSpy).toHaveBeenCalledWith(
        "cap_alert unclaim failed",
        "sms_monthly",
        "string failure"
      );

      const throwingErrorRpc = vi.fn(async () => {
        throw new Error("db down");
      });
      await expect(
        unclaimSmsCapAlertDelivery(
          { rpc: throwingErrorRpc } as unknown as CapAlertSupabase,
          unclaimOpts
        )
      ).resolves.toBeUndefined();
      expect(errSpy).toHaveBeenCalledWith(
        "cap_alert unclaim failed",
        "sms_monthly",
        "db down"
      );
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("sendCapAlertOnce", () => {
  it("marks the period and POSTs the urgent notification on first hit", async () => {
    const { supabase, rpc } = stubSupabase({ data: true, error: null });
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200 })) as unknown as typeof fetch;

    const result = await sendCapAlertOnce(supabase, { ...baseOpts, fetchFn, payload: { surface: "sms_worker" } });

    expect(result).toBe("sent");
    expect(rpc).toHaveBeenCalledWith("mark_usage_cap_alert", {
      p_business_id: "biz-1",
      p_cap_kind: "sms_monthly",
      p_period_key: "2026-06-01"
    });
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      { headers: Record<string, string>; body: string }
    ];
    expect(url).toBe(baseOpts.notifyUrl);
    expect(init.headers.Authorization).toBe("Bearer service-key");
    const body = JSON.parse(init.body) as {
      type: string;
      table: string;
      record: { business_id: string; task_type: string; status: string; log_payload: Record<string, unknown> };
    };
    expect(body.type).toBe("INSERT");
    expect(body.table).toBe("coworker_logs");
    expect(body.record.business_id).toBe("biz-1");
    expect(body.record.task_type).toBe("sms_cap_reached");
    expect(body.record.status).toBe("urgent_alert");
    expect(body.record.log_payload).toMatchObject({ period_key: "2026-06-01", surface: "sms_worker" });
  });

  it("uses the chat task type for chat_spend and works without extra payload", async () => {
    const { supabase } = stubSupabase({ data: true, error: null });
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200 })) as unknown as typeof fetch;

    const result = await sendCapAlertOnce(supabase, { ...baseOpts, kind: "chat_spend", fetchFn });

    expect(result).toBe("sent");
    const init = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as { body: string };
    const body = JSON.parse(init.body) as { record: { task_type: string; log_payload: Record<string, unknown> } };
    expect(body.record.task_type).toBe("chat_spend_cap_reached");
    expect(body.record.log_payload).toEqual({ period_key: "2026-06-01" });
  });

  it("uses the warning task type for chat_spend_warning", async () => {
    const { supabase } = stubSupabase({ data: true, error: null });
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200 })) as unknown as typeof fetch;

    const result = await sendCapAlertOnce(supabase, {
      ...baseOpts,
      kind: "chat_spend_warning",
      fetchFn
    });

    expect(result).toBe("sent");
    const init = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as { body: string };
    const body = JSON.parse(init.body) as { record: { task_type: string } };
    expect(body.record.task_type).toBe("chat_spend_cap_warning");
  });

  it("defaults to global fetch when no fetchFn is injected", async () => {
    const { supabase } = stubSupabase({ data: true, error: null });
    const globalFetch = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal("fetch", globalFetch);
    try {
      const result = await sendCapAlertOnce(supabase, { ...baseOpts });
      expect(result).toBe("sent");
      expect(globalFetch).toHaveBeenCalledWith(baseOpts.notifyUrl, expect.anything());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("skips the POST when the period was already alerted", async () => {
    const { supabase } = stubSupabase({ data: false, error: null });
    const fetchFn = vi.fn() as unknown as typeof fetch;

    const result = await sendCapAlertOnce(supabase, { ...baseOpts, fetchFn });

    expect(result).toBe("already_alerted");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("returns mark_failed (no POST) when the RPC errors", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { supabase } = stubSupabase({ data: null, error: { message: "boom" } });
    const fetchFn = vi.fn() as unknown as typeof fetch;

    const result = await sendCapAlertOnce(supabase, { ...baseOpts, fetchFn });

    expect(result).toBe("mark_failed");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("rolls the mark back when the notifications POST is non-2xx, so a later cap hit retries", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { supabase, rpc } = stubSupabase({ data: true, error: null });
    const fetchFn = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;

    const result = await sendCapAlertOnce(supabase, { ...baseOpts, fetchFn });

    expect(result).toBe("post_failed");
    expect(rpc).toHaveBeenCalledWith("unmark_usage_cap_alert", {
      p_business_id: "biz-1",
      p_cap_kind: "sms_monthly",
      p_period_key: "2026-06-01"
    });
    errSpy.mockRestore();
  });

  it("logs (but still returns post_failed) when the rollback RPC itself errors", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { supabase } = stubSupabase(
      { data: true, error: null },
      { data: null, error: { message: "unmark boom" } }
    );
    const fetchFn = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;

    const result = await sendCapAlertOnce(supabase, { ...baseOpts, fetchFn });

    expect(result).toBe("post_failed");
    expect(errSpy).toHaveBeenCalledWith("cap_alert unmark failed", "sms_monthly", "unmark boom");
    errSpy.mockRestore();
  });

  it("never throws even when the rollback RPC rejects", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rpc = vi.fn(async (fn: string) => {
      if (fn === "unmark_usage_cap_alert") throw new Error("unmark down");
      return { data: true, error: null };
    });
    const supabase = { rpc } as unknown as CapAlertSupabase;
    const fetchFn = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;

    const result = await sendCapAlertOnce(supabase, { ...baseOpts, fetchFn });

    expect(result).toBe("post_failed");
    expect(errSpy).toHaveBeenCalledWith("cap_alert unmark failed", "sms_monthly", "unmark down");
    errSpy.mockRestore();
  });

  it("handles a non-Error rollback rejection", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rpc = vi.fn(async (fn: string) => {
      if (fn === "unmark_usage_cap_alert") throw "unmark string failure";
      return { data: true, error: null };
    });
    const supabase = { rpc } as unknown as CapAlertSupabase;
    const fetchFn = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;

    const result = await sendCapAlertOnce(supabase, { ...baseOpts, fetchFn });

    expect(result).toBe("post_failed");
    expect(errSpy).toHaveBeenCalledWith(
      "cap_alert unmark failed",
      "sms_monthly",
      "unmark string failure"
    );
    errSpy.mockRestore();
  });

  it("never throws: rolls back the mark when fetch rejects (Error)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { supabase, rpc } = stubSupabase({ data: true, error: null });
    const fetchFn = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const result = await sendCapAlertOnce(supabase, { ...baseOpts, fetchFn });

    expect(result).toBe("post_failed");
    expect(rpc).toHaveBeenCalledWith("unmark_usage_cap_alert", expect.anything());
    errSpy.mockRestore();
  });

  it("never throws: handles non-Error thrown values without rolling back an unclaimed mark", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rpc = vi.fn(async () => {
      throw "string failure";
    });
    const supabase = { rpc } as unknown as CapAlertSupabase;

    const result = await sendCapAlertOnce(supabase, { ...baseOpts });

    expect(result).toBe("post_failed");
    expect(errSpy).toHaveBeenCalledWith("cap_alert unexpected", "sms_monthly", "string failure");
    // The mark RPC threw before claiming, so there is nothing to roll back.
    expect(rpc).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });
});
