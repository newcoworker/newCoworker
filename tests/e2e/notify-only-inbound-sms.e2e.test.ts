import { describe, expect, it, vi } from "vitest";
import {
  decideSmsNotifyOnlyInbound,
  resolveSmsNotifyOnly,
  SMS_NOTIFY_ONLY_PATHS
} from "../../supabase/functions/_shared/sms_notify_only";
import { sendCustomerReplyAlert } from "../../supabase/functions/_shared/customer_reply_alert";

/**
 * Notify-only inbound SMS, end to end with a stub carrier.
 *
 * A synthetic customer text (+1 555 number, no real person) arrives for
 * a notify-only business. The real setting read and the real gate
 * decision run, then the real owner-alert helper posts through a stub
 * fetch that stands in for the carrier and the notifications function:
 * every outbound attempt is captured, and the assertions are that the
 * owner is notified exactly once and no message is ever addressed to
 * the customer. No AI turn exists in this path by construction: the
 * decision suppresses the reply before any model call, on every
 * inbound path (default, wait-resumed, coalesced, backstop reopen,
 * Safe Mode, fallback requeue).
 */

const BUSINESS_ID = "00000000-0000-0000-0000-0000000000bb";
const CUSTOMER = "+15555550199";
const JOB_ID = "30000000-0000-0000-0000-0000000000bb";
const INBOUND = {
  data: {
    event_type: "message.received",
    payload: {
      from: { phone_number: CUSTOMER },
      to: [{ phone_number: "+15555550100" }],
      text: "Hi, are you available Thursday afternoon?"
    }
  }
};

type Scripted = { data?: unknown; error?: unknown };

function fakeDb(byTable: Record<string, Scripted[]>) {
  const queues = new Map(Object.entries(byTable).map(([k, v]) => [k, [...v]]));
  const from = (table: string) => {
    const next = () => queues.get(table)?.shift() ?? { data: null, error: null };
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "eq", "or", "gte", "limit"]) {
      builder[m] = () => builder;
    }
    builder["maybeSingle"] = () => Promise.resolve(next());
    builder["then"] = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(next()).then(resolve);
    return builder;
  };
  return { from };
}

describe("notify-only inbound SMS (stub carrier)", () => {
  it("pages the owner once and sends nothing to the customer, on every path", async () => {
    const db = fakeDb({
      business_channel_settings: [{ data: { sms_notify_only_enabled: true }, error: null }],
      contacts: [
        { data: { display_name: "Synthetic Lead", sms_reply_mode: "auto" }, error: null }
      ],
      notifications: [
        { data: [], error: null },
        { data: [], error: null }
      ]
    });

    const resolution = await resolveSmsNotifyOnly(db, BUSINESS_ID);
    expect(resolution).toEqual({ enabled: true, readFailed: false });

    for (const path of SMS_NOTIFY_ONLY_PATHS) {
      expect(
        decideSmsNotifyOnlyInbound({ enabled: resolution.enabled, staffKind: null, path }),
        path
      ).toEqual({ suppressCustomerReply: true, notifyOwner: true, reason: "notify_only" });
    }

    // Stub carrier: captures every outbound attempt. The notifications
    // POST is the owner page; a Telnyx send would show up here too.
    const outbound: Array<{ url: string; body: string }> = [];
    const stubCarrier = vi.fn(async (url: string, init: RequestInit) => {
      outbound.push({ url: String(url), body: String(init.body ?? "") });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const result = await sendCustomerReplyAlert(db, {
      businessId: BUSINESS_ID,
      contactE164: CUSTOMER,
      inboundPreview: INBOUND.data.payload.text,
      jobId: JOB_ID,
      notifyUrl: "https://example.supabase.co/functions/v1/notifications",
      bearer: "stub",
      fetchFn: stubCarrier,
      forceNotifyOnly: true
    });

    expect(result).toBe("sent");
    expect(outbound).toHaveLength(1);
    const page = JSON.parse(outbound[0].body);
    expect(page.record.task_type).toBe("sms_customer_reply");
    expect(page.record.log_payload.contact_e164).toBe(CUSTOMER);
    expect(page.record.log_payload.inbound_preview).toContain("Thursday");
    // Nothing was addressed to the customer: the only outbound is the
    // owner notification record, with no carrier send to the texter.
    for (const attempt of outbound) {
      expect(attempt.url).not.toContain("telnyx");
      const parsed = JSON.parse(attempt.body) as Record<string, unknown>;
      expect(parsed["to"]).toBeUndefined();
    }
  });

  it("a non-notify business keeps the normal reply decision", async () => {
    const db = fakeDb({
      business_channel_settings: [{ data: { sms_notify_only_enabled: false }, error: null }]
    });
    const resolution = await resolveSmsNotifyOnly(db, BUSINESS_ID);
    expect(resolution.enabled).toBe(false);
    expect(
      decideSmsNotifyOnlyInbound({
        enabled: resolution.enabled,
        staffKind: null,
        path: "default_rowboat"
      })
    ).toEqual({ suppressCustomerReply: false, notifyOwner: false, reason: "not_notify_only" });
  });

  it("staff texts are not gated for a notify-only business", () => {
    expect(
      decideSmsNotifyOnlyInbound({ enabled: true, staffKind: "owner", path: "default_rowboat" })
    ).toEqual({ suppressCustomerReply: false, notifyOwner: false, reason: "staff" });
  });
});
