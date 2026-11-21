/**
 * Tests for the Messenger lead-capture core
 * (src/lib/messenger/lead-capture.ts): actionable-content gate,
 * conversation-ref validation (cross-tenant refs dropped), best-effort
 * merges, and the cross-channel contact promotion.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const insertCoworkerLogMock = vi.fn();
vi.mock("@/lib/db/logs", () => ({
  insertCoworkerLog: (row: unknown) => insertCoworkerLogMock(row)
}));

const getConversationMock = vi.fn();
const updateContactMock = vi.fn();
vi.mock("@/lib/messenger/db", () => ({
  getMessengerConversationById: (id: string) => getConversationMock(id),
  updateMessengerConversationContact: (id: string, contact: unknown) =>
    updateContactMock(id, contact)
}));

const ensureCapturedContactMock = vi.fn();
vi.mock("@/lib/customer-memory/capture-contact", () => ({
  ensureCapturedContact: (businessId: string, input: unknown) =>
    ensureCapturedContactMock(businessId, input),
  CAPTURE_INVALID_EMAIL_MESSAGE:
    "The email address could not be saved because it does not look like a valid email address. " +
    "Ask the person to repeat it slowly; do not guess a correction or save a different address."
}));

vi.mock("@/lib/telnyx/assign-did", () => ({
  coerceOwnerPhoneToE164: (phone: string | null) =>
    phone && phone.replace(/\D/g, "").length >= 10
      ? `+1${phone.replace(/\D/g, "").slice(-10)}`
      : null
}));

import { captureMessengerLead } from "@/lib/messenger/lead-capture";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONV_ID = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  insertCoworkerLogMock.mockReset().mockResolvedValue(undefined);
  getConversationMock.mockReset();
  updateContactMock.mockReset().mockResolvedValue(undefined);
  ensureCapturedContactMock.mockReset().mockResolvedValue({ created: true, emailInvalid: false });
});

describe("captureMessengerLead", () => {
  it("rejects an empty capture", async () => {
    const res = await captureMessengerLead(BIZ, { name: "  ", notes: "" });
    expect(res).toEqual({ ok: false, detail: "empty_capture" });
    expect(insertCoworkerLogMock).not.toHaveBeenCalled();
  });

  it("logs the lead with validated conversation attribution and merges contact", async () => {
    getConversationMock.mockResolvedValue({ id: CONV_ID, business_id: BIZ });
    const res = await captureMessengerLead(BIZ, {
      name: "Jane Doe",
      phone: "555-123-4567",
      email: "jane@x.com",
      interest: "meta ads management",
      sessionRef: CONV_ID
    });
    expect(res.ok).toBe(true);

    const logged = insertCoworkerLogMock.mock.calls[0][0] as {
      task_type: string;
      log_payload: Record<string, unknown>;
    };
    expect(logged.task_type).toBe("messenger");
    expect(logged.log_payload.conversationId).toBe(CONV_ID);
    expect(updateContactMock).toHaveBeenCalledWith(CONV_ID, {
      name: "Jane Doe",
      phone: "555-123-4567"
    });
    expect(ensureCapturedContactMock).toHaveBeenCalledWith(BIZ, {
      e164: "+15551234567",
      name: "Jane Doe",
      email: "jane@x.com",
      channel: "messenger"
    });
  });

  it("flags an invalid email instead of saving it, and tells the model to ask again", async () => {
    ensureCapturedContactMock.mockResolvedValueOnce({ created: true, emailInvalid: true });
    const res = await captureMessengerLead(BIZ, {
      name: "Carol Libby",
      phone: "555-123-4567",
      email: "carollibby49@ioud"
    });
    expect(res).toMatchObject({
      ok: true,
      data: { emailInvalid: true }
    });
    expect((res as { message?: string }).message).toContain("repeat it");
    expect((res as { message?: string }).message).toContain("do not guess");
  });

  it("drops a cross-tenant conversation ref but still logs the lead", async () => {
    getConversationMock.mockResolvedValue({ id: CONV_ID, business_id: "other-biz" });
    const res = await captureMessengerLead(BIZ, { interest: "hello", sessionRef: CONV_ID });
    expect(res.ok).toBe(true);
    const logged = insertCoworkerLogMock.mock.calls[0][0] as {
      log_payload: Record<string, unknown>;
    };
    expect(logged.log_payload.conversationId).toBeNull();
    expect(updateContactMock).not.toHaveBeenCalled();
  });

  it("ignores malformed refs and survives a lookup failure", async () => {
    const res = await captureMessengerLead(BIZ, {
      interest: "x",
      sessionRef: "not-a-uuid"
    });
    expect(res.ok).toBe(true);
    expect(getConversationMock).not.toHaveBeenCalled();

    getConversationMock.mockRejectedValue(new Error("db down"));
    const res2 = await captureMessengerLead(BIZ, { interest: "x", sessionRef: CONV_ID });
    expect(res2.ok).toBe(true);

    getConversationMock.mockRejectedValue("plain string failure");
    const res3 = await captureMessengerLead(BIZ, { interest: "x", sessionRef: CONV_ID });
    expect(res3.ok).toBe(true);
  });

  it("degrades silently when the conversation merge fails (lead already logged)", async () => {
    getConversationMock.mockResolvedValue({ id: CONV_ID, business_id: BIZ });
    updateContactMock.mockRejectedValue(new Error("merge fail"));

    const res = await captureMessengerLead(BIZ, {
      phone: "5551234567",
      email: "j@x.com",
      sessionRef: CONV_ID
    });
    expect(res.ok).toBe(true);
    // Contact promotion still runs, its own failures are swallowed inside
    // ensureCapturedContact, so the capture surface never needs a guard.
    expect(ensureCapturedContactMock).toHaveBeenCalledTimes(1);

    // Non-Error merge failure shape.
    updateContactMock.mockRejectedValue("merge string fail");
    const res2 = await captureMessengerLead(BIZ, {
      phone: "5551234567",
      email: "j@x.com",
      sessionRef: CONV_ID
    });
    expect(res2.ok).toBe(true);
  });

  it("tags the promotion channel per platform (whatsapp vs messenger default)", async () => {
    await captureMessengerLead(
      BIZ,
      { name: "Jane", phone: "5551234567" },
      { channel: "whatsapp" }
    );
    expect(ensureCapturedContactMock).toHaveBeenCalledWith(BIZ, {
      e164: "+15551234567",
      name: "Jane",
      email: null,
      channel: "whatsapp"
    });

    ensureCapturedContactMock.mockClear();
    await captureMessengerLead(BIZ, { name: "Jane", phone: "5551234567" });
    expect(ensureCapturedContactMock).toHaveBeenCalledWith(BIZ, {
      e164: "+15551234567",
      name: "Jane",
      email: null,
      channel: "messenger"
    });
  });

  it("flags an invalid email on an email-only capture (no phone, so no promotion runs)", async () => {
    // Bugbot thread: email-only captures never reached ensureCapturedContact,
    // so carollibby49@ioud returned a quiet success with no emailInvalid flag.
    const res = await captureMessengerLead(BIZ, {
      name: "Carol Libby",
      email: "carollibby49@ioud"
    });
    expect(res).toMatchObject({
      ok: true,
      data: { emailInvalid: true }
    });
    expect((res as { message?: string }).message).toContain("repeat it");
    expect(ensureCapturedContactMock).not.toHaveBeenCalled();
  });

  it("flags an invalid email when the phone does not coerce to E.164", async () => {
    const res = await captureMessengerLead(BIZ, {
      name: "Carol Libby",
      phone: "12",
      email: "carollibby49@ioud"
    });
    expect(res).toMatchObject({
      ok: true,
      data: { emailInvalid: true }
    });
    expect(ensureCapturedContactMock).not.toHaveBeenCalled();
  });

  it("passes a valid email on an email-only capture without the flag", async () => {
    const res = await captureMessengerLead(BIZ, { name: "Jane", email: "jane@x.com" });
    expect(res).toEqual({ ok: true, data: { logId: expect.any(String) } });
    expect(ensureCapturedContactMock).not.toHaveBeenCalled();
  });

  it("skips the contact promotion for uncoercible phones", async () => {
    const res = await captureMessengerLead(BIZ, { name: "Jane", phone: "12" });
    expect(res.ok).toBe(true);
    expect(ensureCapturedContactMock).not.toHaveBeenCalled();
  });
});
