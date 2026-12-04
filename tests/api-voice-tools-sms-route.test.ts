import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rowboat/gateway-token", () => ({
  verifyRowboatGatewayToken: vi.fn().mockReturnValue(true),
  verifyGatewayTokenForBusiness: vi.fn().mockResolvedValue(true)
}));

vi.mock("@/lib/db/agent-tool-settings", () => ({
  isAgentToolEnabled: vi.fn()
}));

vi.mock("@/lib/telnyx/messaging", () => ({
  getTelnyxMessagingForBusiness: vi.fn(),
  sendTelnyxSms: vi.fn()
}));

vi.mock("@/lib/sms/opt-outs", () => ({
  checkSmsOptOut: vi.fn()
}));

vi.mock("@/lib/do-not-contact/guard", () => ({
  checkDoNotContactByPhone: vi.fn(),
  checkDoNotContactByEmail: vi.fn()
}));

vi.mock("@/lib/db/businesses", () => ({
  getSmsShorteningSettings: vi.fn()
}));

const { insertMock, fromMock } = vi.hoisted(() => {
  const insertMock = vi.fn();
  const fromMock = vi.fn(() => ({ insert: insertMock }));
  return { insertMock, fromMock };
});

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => ({ from: fromMock }))
}));

import { POST } from "@/app/api/voice/tools/sms/route";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { getSmsShorteningSettings } from "@/lib/db/businesses";
import { isAgentToolEnabled } from "@/lib/db/agent-tool-settings";
import { getTelnyxMessagingForBusiness, sendTelnyxSms } from "@/lib/telnyx/messaging";
import { checkSmsOptOut } from "@/lib/sms/opt-outs";
import { checkDoNotContactByPhone } from "@/lib/do-not-contact/guard";

const BIZ = "11111111-1111-4111-8111-111111111111";

function req(body: unknown) {
  return new Request("http://localhost/api/voice/tools/sms", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer gw"
    },
    body: JSON.stringify(body)
  });
}

describe("POST /api/voice/tools/sms", () => {
  const OLD = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...OLD, ROWBOAT_GATEWAY_TOKEN: "gw" };
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(true);
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(getTelnyxMessagingForBusiness).mockResolvedValue({
      apiKey: "k",
      messagingProfileId: "mp",
      fromE164: "+15550001111"
    });
    vi.mocked(sendTelnyxSms).mockResolvedValue({ id: "msg_1", channel: "sms" });
    vi.mocked(checkSmsOptOut).mockResolvedValue({ ok: true, optedOut: false });
    vi.mocked(checkDoNotContactByPhone).mockResolvedValue({
      ok: true,
      blocked: false,
      matchedBy: null
    });
    vi.mocked(getSmsShorteningSettings).mockResolvedValue({
      shorteningEnabled: true,
      neverShortenDomains: []
    });
    insertMock.mockResolvedValue({ error: null });
  });

  afterEach(() => {
    process.env = OLD;
  });

  it("sends metered SMS to the caller ANI and logs it to sms_outbound_log", async () => {
    const res = await POST(
      req({
        businessId: BIZ,
        callerE164: "+15555550100",
        args: { body: "See you tomorrow" }
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, data: { messageId: "msg_1", toE164: "+15555550100" } });
    expect(sendTelnyxSms).toHaveBeenCalledWith(
      expect.anything(),
      "+15555550100",
      "See you tomorrow",
      { meterBusinessId: BIZ }
    );
    expect(fromMock).toHaveBeenCalledWith("sms_outbound_log");
    expect(insertMock).toHaveBeenCalledWith({
      business_id: BIZ,
      to_e164: "+15555550100",
      from_e164: "+15550001111",
      body: "See you tomorrow",
      source: "voice_follow_up",
      run_id: null,
      flow_id: null,
      telnyx_message_id: "msg_1",
      channel: "sms"
    });
  });

  it("still succeeds when the outbound log insert fails (the SMS already went out)", async () => {
    insertMock.mockResolvedValueOnce({ error: { message: "insert denied" } });
    const res = await POST(
      req({ businessId: BIZ, callerE164: "+15555550100", args: { body: "hi" } })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });

  it("does not log when the Telnyx send fails", async () => {
    vi.mocked(sendTelnyxSms).mockRejectedValueOnce(new Error("Monthly SMS limit reached"));
    const res = await POST(
      req({ businessId: BIZ, callerE164: "+15555550100", args: { body: "hi" } })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: false, detail: "sms_quota_blocked" });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("returns no_destination when neither toE164 nor callerE164 is present", async () => {
    const res = await POST(req({ businessId: BIZ, args: { body: "hi" } }));
    const body = await res.json();
    expect(body).toEqual({ ok: false, detail: "no_destination" });
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("refuses to text a number on the STOP list (recipient_opted_out)", async () => {
    vi.mocked(checkSmsOptOut).mockResolvedValue({ ok: true, optedOut: true });
    const res = await POST(
      req({ businessId: BIZ, callerE164: "+15555550100", args: { body: "hi" } })
    );
    const body = await res.json();
    expect(body).toEqual({ ok: false, detail: "recipient_opted_out" });
    expect(sendTelnyxSms).not.toHaveBeenCalled();
    expect(checkSmsOptOut).toHaveBeenCalledWith(BIZ, "+15555550100");
  });

  it("fails CLOSED when the opt-out check errors (never 'couldn't check, send anyway')", async () => {
    vi.mocked(checkSmsOptOut).mockResolvedValue({ ok: false, error: "db down" });
    const res = await POST(
      req({ businessId: BIZ, callerE164: "+15555550100", args: { body: "hi" } })
    );
    const body = await res.json();
    expect(body).toEqual({ ok: false, detail: "opt_out_check_failed" });
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("refuses a tag-only do-not-contact recipient (do_not_contact)", async () => {
    vi.mocked(checkDoNotContactByPhone).mockResolvedValue({
      ok: true,
      blocked: true,
      matchedBy: "tag"
    });
    const res = await POST(
      req({ businessId: BIZ, callerE164: "+15555550100", args: { body: "hi" } })
    );
    const body = await res.json();
    expect(body).toEqual({ ok: false, detail: "do_not_contact" });
    expect(sendTelnyxSms).not.toHaveBeenCalled();
    expect(checkDoNotContactByPhone).toHaveBeenCalledWith(BIZ, "+15555550100");
  });

  it("fails CLOSED when the do-not-contact check errors", async () => {
    vi.mocked(checkDoNotContactByPhone).mockResolvedValue({ ok: false, error: "db down" });
    const res = await POST(
      req({ businessId: BIZ, callerE164: "+15555550100", args: { body: "hi" } })
    );
    const body = await res.json();
    expect(body).toEqual({ ok: false, detail: "do_not_contact_check_failed" });
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("canonicalizes a formatted model-supplied number before the opt-out check and the send", async () => {
    const res = await POST(
      req({ businessId: BIZ, args: { toE164: "(602) 555-0147", body: "hi" } })
    );
    const body = await res.json();
    expect(body.ok).toBe(true);
    // Both the STOP-list check and Telnyx get the canonical E.164 form,
    // formatting must never let a stopped number slip past the exact match.
    expect(checkSmsOptOut).toHaveBeenCalledWith(BIZ, "+16025550147");
    expect(sendTelnyxSms).toHaveBeenCalledWith(expect.anything(), "+16025550147", "hi", {
      meterBusinessId: BIZ
    });
  });

  it("sends the URL untouched when the business turned shortening off", async () => {
    // The setup strips NEXT_PUBLIC_APP_URL, so pin it: without a base URL
    // shortening no-ops on its own and this test would prove nothing.
    process.env.NEXT_PUBLIC_APP_URL = "https://www.newcoworker.com";
    vi.mocked(getSmsShorteningSettings).mockResolvedValue({
      shorteningEnabled: false,
      neverShortenDomains: []
    });
    const longUrl =
      "https://calendly.com/d/abc-def/30-minute-meeting?month=2026-08&utm_source=sms";
    const res = await POST(
      req({ businessId: BIZ, callerE164: "+15555550100", args: { body: `Book here: ${longUrl}` } })
    );
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(getSmsShorteningSettings).toHaveBeenCalledWith(BIZ, expect.anything());
    expect(sendTelnyxSms).toHaveBeenCalledWith(
      expect.anything(),
      "+15555550100",
      `Book here: ${longUrl}`,
      { meterBusinessId: BIZ }
    );
    expect(fromMock).not.toHaveBeenCalledWith("sms_links");
  });

  it("sends an excluded-domain URL untouched while shortening is otherwise on", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://www.newcoworker.com";
    vi.mocked(getSmsShorteningSettings).mockResolvedValue({
      shorteningEnabled: true,
      neverShortenDomains: ["calendly.com"]
    });
    const longUrl =
      "https://calendly.com/d/abc-def/30-minute-meeting?month=2026-08&utm_source=sms";
    const res = await POST(
      req({ businessId: BIZ, callerE164: "+15555550100", args: { body: `Book here: ${longUrl}` } })
    );
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(sendTelnyxSms).toHaveBeenCalledWith(
      expect.anything(),
      "+15555550100",
      `Book here: ${longUrl}`,
      { meterBusinessId: BIZ }
    );
    expect(fromMock).not.toHaveBeenCalledWith("sms_links");
  });

  it("shortens a long URL when shortening is on and no domain is excluded", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://www.newcoworker.com";
    const longUrl =
      "https://calendly.com/d/abc-def/30-minute-meeting?month=2026-08&utm_source=sms";
    const res = await POST(
      req({ businessId: BIZ, callerE164: "+15555550100", args: { body: `Book here: ${longUrl}` } })
    );
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(fromMock).toHaveBeenCalledWith("sms_links");
    const sent = vi.mocked(sendTelnyxSms).mock.calls[0][2] as string;
    expect(sent).toMatch(/^Book here: https:\/\/www\.newcoworker\.com\/s\/[a-z2-7]{8}$/);
  });

  it("refuses an unnormalizable destination instead of sending it unchecked", async () => {
    const res = await POST(
      req({ businessId: BIZ, args: { toE164: "not-a-number-at-all", body: "hi" } })
    );
    const body = await res.json();
    expect(body).toEqual({ ok: false, detail: "invalid_destination" });
    expect(checkSmsOptOut).not.toHaveBeenCalled();
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });
});
