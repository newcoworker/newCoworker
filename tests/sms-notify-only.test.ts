import { describe, expect, it, vi } from "vitest";
import {
  decideSmsNotifyOnlyInbound,
  resolveSmsNotifyOnly,
  SMS_NOTIFY_ONLY_PATHS
} from "../supabase/functions/_shared/sms_notify_only";
import { sendCustomerReplyAlert } from "../supabase/functions/_shared/customer_reply_alert";

/**
 * Business-wide notify-only SMS (KYP): a customer inbound never earns a
 * default AI reply on any path that can produce one, the owner is paged
 * once through the existing customer-reply alert, and staff plus scheduled
 * outbound traffic are untouched. The setting is read deterministically
 * per business; trigger matching plays no part.
 */

const BIZ = "00000000-0000-0000-0000-0000000000aa";
const LEAD = "+15555550142";
const JOB = "30000000-0000-0000-0000-0000000000aa";

function settingsDb(row: unknown, error: unknown = null) {
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  const from = (table: string) => {
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "eq"]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ table, name: m, args });
        return builder;
      };
    }
    builder["maybeSingle"] = () => Promise.resolve({ data: row, error });
    return builder;
  };
  return { db: { from }, calls };
}

describe("resolveSmsNotifyOnly", () => {
  it("reads the per-business setting, on and off", async () => {
    const on = settingsDb({ sms_notify_only_enabled: true });
    expect(await resolveSmsNotifyOnly(on.db, BIZ)).toEqual({
      enabled: true,
      readFailed: false
    });
    expect(on.calls[0]).toMatchObject({ table: "business_channel_settings" });

    const off = settingsDb({ sms_notify_only_enabled: false });
    expect(await resolveSmsNotifyOnly(off.db, BIZ)).toEqual({
      enabled: false,
      readFailed: false
    });

    const missing = settingsDb(null);
    expect(await resolveSmsNotifyOnly(missing.db, BIZ)).toEqual({
      enabled: false,
      readFailed: false
    });
  });

  it("a read error is reported, never guessed into either mode", async () => {
    const bad = settingsDb(null, { message: "boom" });
    expect(await resolveSmsNotifyOnly(bad.db, BIZ)).toEqual({
      enabled: false,
      readFailed: true
    });
    const throwing = {
      from: () => {
        throw new Error("boom");
      }
    };
    expect(await resolveSmsNotifyOnly(throwing, BIZ)).toEqual({
      enabled: false,
      readFailed: true
    });
  });
});

describe("decideSmsNotifyOnlyInbound", () => {
  it("suppresses the customer reply and notifies the owner on every inbound path", () => {
    for (const path of SMS_NOTIFY_ONLY_PATHS) {
      expect(
        decideSmsNotifyOnlyInbound({ enabled: true, staffKind: null, path }),
        path
      ).toEqual({ suppressCustomerReply: true, notifyOwner: true, reason: "notify_only" });
    }
  });

  it("covers the named paths explicitly", () => {
    expect([...SMS_NOTIFY_ONLY_PATHS].sort()).toEqual(
      [
        "backstop_reopen",
        "coalesced_burst",
        "default_rowboat",
        "fallback_requeue",
        "safe_mode",
        "wait_for_reply_resumed"
      ].sort()
    );
  });

  it("non-notify businesses reply normally on every path", () => {
    for (const path of SMS_NOTIFY_ONLY_PATHS) {
      expect(
        decideSmsNotifyOnlyInbound({ enabled: false, staffKind: null, path }),
        path
      ).toEqual({ suppressCustomerReply: false, notifyOwner: false, reason: "not_notify_only" });
    }
  });

  it("staff and owner texts are never gated, even when notify-only is on", () => {
    for (const staffKind of ["owner", "team"] as const) {
      expect(
        decideSmsNotifyOnlyInbound({ enabled: true, staffKind, path: "default_rowboat" })
      ).toEqual({ suppressCustomerReply: false, notifyOwner: false, reason: "staff" });
    }
  });
});

describe("notify-only owner alert", () => {
  function alertDb(results: Array<{ data?: unknown; error?: unknown }>) {
    let idx = 0;
    const from = () => {
      const builder: Record<string, unknown> = {};
      for (const m of ["select", "eq", "or", "gte", "limit"]) {
        builder[m] = () => builder;
      }
      builder["maybeSingle"] = () =>
        Promise.resolve(results[idx++] ?? { data: null, error: null });
      builder["then"] = (resolve: (v: unknown) => unknown) =>
        Promise.resolve(results[idx++] ?? { data: null, error: null }).then(resolve);
      return builder;
    };
    return { from };
  }

  const input = (fetchFn: typeof fetch) => ({
    businessId: BIZ,
    contactE164: LEAD,
    inboundPreview: "Are you available Thursday?",
    jobId: JOB,
    notifyUrl: "https://example.supabase.co/functions/v1/notifications",
    bearer: "service-key",
    fetchFn,
    forceNotifyOnly: true
  });

  it("pages the owner even when the reply-alert toggle is off", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    // No prefs read at all under force: contact, job dedupe, coalesce.
    const db = alertDb([
      { data: { display_name: "Synthetic Lead", sms_reply_mode: "auto" }, error: null },
      { data: [], error: null },
      { data: [], error: null }
    ]);
    expect(await sendCustomerReplyAlert(db, input(fetchFn))).toBe("sent");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const body = JSON.parse(
      String(((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit])[1].body)
    );
    expect(body.record.log_payload.contact_e164).toBe(LEAD);
    expect(body.record.log_payload.job_id).toBe(JOB);
  });

  it("still dedupes per job and coalesces per contact, so the owner is paged once", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    const dupDb = alertDb([
      { data: { display_name: null, sms_reply_mode: "auto" }, error: null },
      { data: [{ id: "n1" }], error: null }
    ]);
    expect(await sendCustomerReplyAlert(dupDb, input(fetchFn))).toBe("already_alerted");

    const coalesceDb = alertDb([
      { data: { display_name: null, sms_reply_mode: "auto" }, error: null },
      { data: [], error: null },
      { data: [{ id: "n1" }], error: null }
    ]);
    expect(await sendCustomerReplyAlert(coalesceDb, input(fetchFn))).toBe("coalesced");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("a forward_owner contact still pages under notify-only, no relay prompt is created", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    const db = alertDb([
      { data: { display_name: "Synthetic Lead", sms_reply_mode: "forward_owner" }, error: null },
      { data: [], error: null },
      { data: [], error: null }
    ]);
    expect(await sendCustomerReplyAlert(db, input(fetchFn))).toBe("sent");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("notify-only wiring", () => {
  it("worker gate sits before the suppression requeue and the Rowboat turn", async () => {
    const { readFileSync } = await import("node:fs");
    const worker = readFileSync(
      new URL("../supabase/functions/sms-inbound-worker/index.ts", import.meta.url),
      "utf8"
    );
    const gate = worker.indexOf("Business-wide notify-only gate");
    const suppressBranch = worker.indexOf("AiFlow suppression: a matched flow");
    const requeue = worker.indexOf("requeueUnsuppressed");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(suppressBranch);
    expect(gate).toBeLessThan(requeue);
    // The owner alert is forced for notify-only businesses.
    expect(worker).toContain("forceNotifyOnly: notifyOnly.enabled");
    // Staff jobs never read the setting.
    expect(worker).toContain("job.staff_kind\n      ? { enabled: false, readFailed: false }");
  });

  it("webhook stamps the decision suppressed for notify-only, cadence pause untouched", async () => {
    const { readFileSync } = await import("node:fs");
    const webhook = readFileSync(
      new URL("../supabase/functions/telnyx-sms-inbound/index.ts", import.meta.url),
      "utf8"
    );
    expect(webhook).toContain(
      "if (suppressingRunQueued || waitOwnsCoworker || notifyOnly.enabled)"
    );
    // Wait resume, stop/pause on response, and flow enqueue still run
    // before the decision, so a parked cadence stays parked and the
    // flow itself is kept.
    const pause = webhook.indexOf("await pauseRunsOnResponse(");
    const decision = webhook.indexOf("notifyOnly.enabled)");
    expect(pause).toBeGreaterThan(-1);
    expect(pause).toBeLessThan(decision);
    expect(webhook).toContain("await resumeAwaitingReplyRun(");
    expect(webhook).toContain("evaluateAndEnqueueAiFlows(supabase, businessId");
  });

  it("migration defaults off and turns on KYP only", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const dir = new URL("../supabase/migrations/", import.meta.url);
    const name = readdirSync(dir).find((f) => f.endsWith("_sms_notify_only_mode.sql"));
    expect(name).toBeTruthy();
    const sql = readFileSync(new URL(name as string, dir), "utf8");
    expect(sql).toContain("sms_notify_only_enabled boolean not null default false");
    expect(sql).toContain("056034a7-e84c-444d-8d15-747eeb1fa899");
    expect(sql).toContain("customer_reply_alerts");
  });
});
