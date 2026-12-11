import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rowboat/gateway-token", () => ({
  verifyRowboatGatewayToken: vi.fn().mockReturnValue(true),
  verifyGatewayTokenForBusiness: vi.fn().mockResolvedValue(true)
}));

vi.mock("@/lib/db/logs", () => ({
  insertCoworkerLog: vi.fn()
}));

vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: vi.fn()
}));

vi.mock("@/lib/db/agent-tool-settings", () => ({
  isAgentToolEnabled: vi.fn()
}));

vi.mock("@/lib/customer-memory/db", () => ({
  linkCustomerEmail: vi.fn()
}));

vi.mock("@/lib/db/contact-language", () => ({
  persistDetectedContactLanguage: vi.fn()
}));
vi.mock("@/lib/customer-memory/capture-contact", () => ({
  ensureCapturedContact: vi.fn(),
  CAPTURE_INVALID_EMAIL_MESSAGE:
    "The email address could not be saved because it does not look like a valid email address. " +
    "Ask the person to repeat it slowly; do not guess a correction or save a different address."
}));

import { POST } from "@/app/api/voice/tools/capture/route";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { insertCoworkerLog } from "@/lib/db/logs";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { isAgentToolEnabled } from "@/lib/db/agent-tool-settings";
import { linkCustomerEmail } from "@/lib/customer-memory/db";
import { ensureCapturedContact } from "@/lib/customer-memory/capture-contact";
import { persistDetectedContactLanguage } from "@/lib/db/contact-language";

const BIZ = "11111111-1111-4111-8111-111111111111";

function req(body: unknown) {
  return new Request("http://localhost/api/voice/tools/capture", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      authorization: "Bearer gw"
    },
    body: JSON.stringify(body)
  });
}

describe("api/voice/tools/capture route", () => {
  const original = process.env;
  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...original, ROWBOAT_GATEWAY_TOKEN: "gw" };
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(true);
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(ensureCapturedContact).mockResolvedValue({ created: true, emailInvalid: false });
    vi.mocked(linkCustomerEmail).mockResolvedValue({ linked: true, invalidEmail: false });
  });
  afterEach(() => {
    process.env = original;
  });

  it("401s without gateway token", async () => {
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValueOnce(false);
    const r = await POST(req({ businessId: BIZ, args: { name: "Alex" } }));
    expect(r.status).toBe(401);
  });

  it("returns tool_disabled when the owner turned the tool off (Settings → Coworker tools)", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(false);
    const r = await POST(req({ businessId: BIZ, args: { name: "Alex" } }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: false, detail: "tool_disabled" });
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenCalledWith(
      BIZ,
      "voice",
      "capture_caller_details"
    );
    expect(insertCoworkerLog).not.toHaveBeenCalled();
  });

  /**
   * Voice was the ONE channel that never learned a caller's language, so
   * someone who spoke Spanish on the phone still got English texts afterward.
   */
  describe("caller language", () => {
    it("persists the language the caller is speaking, keyed on the trusted caller id", async () => {
      const r = await POST(
        req({
          businessId: BIZ,
          callerE164: "+16025551212",
          args: { name: "Alex", language: "es" }
        })
      );
      expect(r.status).toBe(200);
      expect(persistDetectedContactLanguage).toHaveBeenCalledWith(BIZ, "+16025551212", "es");
    });

    it("is enough on its own to be a useful capture (no other field needed)", async () => {
      const r = await POST(
        req({ businessId: BIZ, callerE164: "+16025551212", args: { language: "es" } })
      );
      expect(r.status).toBe(200);
      await expect(r.json()).resolves.toMatchObject({ ok: true });
    });

    it("writes nothing when the model omitted the language", async () => {
      await POST(req({ businessId: BIZ, callerE164: "+16025551212", args: { name: "Alex" } }));
      expect(persistDetectedContactLanguage).not.toHaveBeenCalled();
    });

    it("falls back to the number the caller asked to be reached at", async () => {
      await POST(
        req({ businessId: BIZ, args: { phone: "+14805559999", language: "es" } })
      );
      expect(persistDetectedContactLanguage).toHaveBeenCalledWith(BIZ, "+14805559999", "es");
    });

    it("rejects a language outside the supported set", async () => {
      const r = await POST(
        req({ businessId: BIZ, callerE164: "+16025551212", args: { language: "fr" } })
      );
      expect(r.status).toBe(400);
      expect(persistDetectedContactLanguage).not.toHaveBeenCalled();
    });

    it("never fails the capture when the language write throws (mid-call)", async () => {
      vi.mocked(persistDetectedContactLanguage).mockRejectedValueOnce(new Error("db down"));
      const r = await POST(
        req({
          businessId: BIZ,
          callerE164: "+16025551212",
          args: { name: "Alex", language: "es" }
        })
      );
      expect(r.status).toBe(200);
      await expect(r.json()).resolves.toMatchObject({ ok: true });
    });
  });

  it("logs but does not dispatch for non-urgent capture", async () => {
    const r = await POST(req({ businessId: BIZ, args: { name: "Alex", reason: "callback" } }));
    expect(r.status).toBe(200);
    expect(insertCoworkerLog).toHaveBeenCalledWith(
      expect.objectContaining({ business_id: BIZ, status: "success" })
    );
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("dispatches urgent notification when urgency==='high'", async () => {
    const r = await POST(
      req({
        businessId: BIZ,
        args: { name: "Alex", reason: "burst pipe", urgency: "high" }
      })
    );
    expect(r.status).toBe(200);
    expect(insertCoworkerLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "urgent_alert" })
    );
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        kind: "voice_capture",
        summary: expect.stringContaining("burst pipe")
      })
    );
    // Deliberately NOT contact-scoped: a capture is a brand-new caller, so
    // nobody owns them and there is nothing to redirect to. Pinned because
    // adding contactE164 here would silently reroute the owner's capture
    // feed to whichever teammate happened to own a repeat caller.
    const arg = vi.mocked(dispatchUrgentNotification).mock.calls[0][0];
    expect(arg).not.toHaveProperty("contactE164");
  });

  it("still returns success when dispatch throws (caller is mid-call)", async () => {
    vi.mocked(dispatchUrgentNotification).mockRejectedValueOnce(new Error("down"));
    const r = await POST(
      req({
        businessId: BIZ,
        args: { name: "Alex", urgency: "high", reason: "fire" }
      })
    );
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.ok).toBe(true);
  });

  it("rejects empty captures", async () => {
    const r = await POST(req({ businessId: BIZ, args: {} }));
    const body = await r.json();
    expect(body.ok).toBe(false);
    expect(body.detail).toBe("empty_capture");
    expect(insertCoworkerLog).not.toHaveBeenCalled();
    expect(ensureCapturedContact).not.toHaveBeenCalled();
  });

  it("does not create a contact when the caller is partner staff", async () => {
    const r = await POST(
      req({
        businessId: BIZ,
        callerE164: "+16025550100",
        args: { name: "Dana", phone: "5551234567", reason: "I'm with clever" }
      })
    );
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.data.partnerStaff).toBe("Clever");
    expect(ensureCapturedContact).not.toHaveBeenCalled();
    expect(linkCustomerEmail).not.toHaveBeenCalled();
  });

  it("still pages the owner when partner staff is marked urgent", async () => {
    const r = await POST(
      req({
        businessId: BIZ,
        callerE164: "+16025550100",
        args: { name: "Dana", reason: "I'm with clever", urgency: "high" }
      })
    );
    expect(r.status).toBe(200);
    expect(ensureCapturedContact).not.toHaveBeenCalled();
    expect(dispatchUrgentNotification).toHaveBeenCalled();
  });

  it("promotes the number the caller asked to be reached at (coerced) to a contact", async () => {
    const r = await POST(
      req({
        businessId: BIZ,
        callerE164: "+16025550100",
        args: {
          name: "Alex",
          phone: "(555) 123-4567",
          email: "alex@example.com",
          reason: "pricing"
        }
      })
    );
    expect(r.status).toBe(200);
    expect(ensureCapturedContact).toHaveBeenCalledWith(BIZ, {
      e164: "+15551234567",
      name: "Alex",
      email: "alex@example.com",
      channel: "voice"
    });
    // The caller id differs from the reach-back number: the email is ALSO
    // linked to the caller-id profile the call itself created.
    expect(linkCustomerEmail).toHaveBeenCalledWith(BIZ, "+16025550100", "alex@example.com");
  });

  it("falls back to the trusted caller id when no phone was captured (no duplicate email link)", async () => {
    const r = await POST(
      req({
        businessId: BIZ,
        callerE164: "+16025550100",
        args: { name: "Alex", email: "alex@example.com" }
      })
    );
    expect(r.status).toBe(200);
    expect(ensureCapturedContact).toHaveBeenCalledWith(BIZ, {
      e164: "+16025550100",
      name: "Alex",
      email: "alex@example.com",
      channel: "voice"
    });
    // Same number: ensureCapturedContact already linked the email.
    expect(linkCustomerEmail).not.toHaveBeenCalled();
  });

  it("flags an invalid email in the tool result so the model asks the caller to repeat it", async () => {
    // The arg-level zod check already rejects a dotless domain, so the flag
    // reaches the route through the capture result (a shape the arg check
    // accepts but the contact-key gate refuses). The capture still succeeds:
    // the call log is written, only the email is unsaved.
    vi.mocked(ensureCapturedContact).mockResolvedValueOnce({
      created: true,
      emailInvalid: true
    });
    const r = await POST(
      req({
        businessId: BIZ,
        callerE164: "+16025550100",
        args: { name: "Carol", email: "carol@example.com" }
      })
    );
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ ok: true, data: { emailInvalid: true } });
    expect(body.message).toContain("repeat it");
    expect(body.message).toContain("do not guess");
  });

  it("skips contact promotion when there is no usable number", async () => {
    const r = await POST(
      req({ businessId: BIZ, args: { name: "Alex", reason: "callback" } })
    );
    expect(r.status).toBe(200);
    expect(ensureCapturedContact).not.toHaveBeenCalled();
    expect(linkCustomerEmail).not.toHaveBeenCalled();
  });

  it("still returns success when the caller-id email link fails (caller is mid-call)", async () => {
    vi.mocked(linkCustomerEmail).mockRejectedValueOnce(new Error("link down"));
    const r = await POST(
      req({
        businessId: BIZ,
        callerE164: "+16025550100",
        args: { phone: "5551234567", email: "alex@example.com" }
      })
    );
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.ok).toBe(true);
  });
});
