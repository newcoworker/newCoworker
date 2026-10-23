/**
 * Inbound Ageless delivery: the per-business token, the parser, the
 * contact write, and the last_webhook_at stamp.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/ageless-connections", () => ({
  getAgelessConnection: vi.fn(),
  stampAgelessWebhook: vi.fn()
}));
vi.mock("@/lib/ageless/ingest", () => ({ ingestAgelessLead: vi.fn() }));

import { getAgelessConnection, stampAgelessWebhook } from "@/lib/db/ageless-connections";
import type { AgelessConnectionRow } from "@/lib/db/ageless-connections";
import { ingestAgelessLead } from "@/lib/ageless/ingest";
import { deliverAgelessWebhook } from "@/lib/ageless/webhook";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";

const CONN: AgelessConnectionRow = {
  id: "row-1",
  business_id: BIZ,
  api_base_url: null,
  webhook_token: "token-token-token-token",
  is_active: true,
  last_webhook_at: null,
  last_poll_at: null,
  last_poll_status: null,
  created_at: "",
  updated_at: "",
  apiKey: null
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(logger, "warn").mockImplementation(() => {});
  vi.mocked(getAgelessConnection).mockResolvedValue(CONN);
  vi.mocked(stampAgelessWebhook).mockResolvedValue(undefined);
  vi.mocked(ingestAgelessLead).mockResolvedValue({
    ok: true,
    contactId: "c1",
    contactKey: "+13054885455",
    created: true,
    flowEnqueued: 1,
    tierBlocked: false,
    flowError: null
  });
});

describe("deliverAgelessWebhook", () => {
  it("refuses a missing or paused connection and a bad token with the same 401", async () => {
    vi.mocked(getAgelessConnection).mockResolvedValueOnce(null);
    const missing = await deliverAgelessWebhook({ businessId: BIZ, presented: "token-token-token-token", body: {} });
    expect(missing).toEqual({ ok: false, http: 401, message: "Invalid webhook token" });

    vi.mocked(getAgelessConnection).mockResolvedValueOnce({ ...CONN, is_active: false });
    const paused = await deliverAgelessWebhook({ businessId: BIZ, presented: CONN.webhook_token, body: {} });
    expect(paused).toEqual({ ok: false, http: 401, message: "Invalid webhook token" });

    const conflict = await deliverAgelessWebhook({ businessId: BIZ, presented: "conflict", body: {} });
    expect(conflict).toEqual({ ok: false, http: 401, message: "Invalid webhook token" });
    const wrong = await deliverAgelessWebhook({ businessId: BIZ, presented: "nope", body: {} });
    expect(wrong).toEqual({ ok: false, http: 401, message: "Invalid webhook token" });
    expect(logger.warn).toHaveBeenCalledWith("ageless webhook refused", { businessId: BIZ, reason: "connection" });
    expect(logger.warn).toHaveBeenCalledWith("ageless webhook refused", { businessId: BIZ, reason: "token" });
    expect(ingestAgelessLead).not.toHaveBeenCalled();
  });

  it("returns 400 when the body is not a lead", async () => {
    const bad = await deliverAgelessWebhook({
      businessId: BIZ,
      presented: CONN.webhook_token,
      body: []
    });
    expect(bad).toEqual({ ok: false, http: 400, message: "not_an_object" });
    const empty = await deliverAgelessWebhook({
      businessId: BIZ,
      presented: CONN.webhook_token,
      body: { score: 1 }
    });
    expect(empty).toEqual({ ok: false, http: 400, message: "no_contact_fields" });
    expect(ingestAgelessLead).not.toHaveBeenCalled();
  });

  it("accepts a name-only lead without stamping, because it was not filed", async () => {
    vi.mocked(ingestAgelessLead).mockResolvedValue({ ok: false, reason: "missing_phone_and_email" });
    const result = await deliverAgelessWebhook({
      businessId: BIZ,
      presented: CONN.webhook_token,
      body: { name: "Ada" }
    });
    expect(result).toEqual({
      ok: true,
      filed: false,
      reason: "missing_phone_and_email",
      contactId: null,
      flowEnqueued: 0,
      tierBlocked: false,
      flowError: null
    });
    expect(stampAgelessWebhook).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith("ageless webhook had no phone or email", { businessId: BIZ });
  });

  it("files the lead and stamps last_webhook_at", async () => {
    const result = await deliverAgelessWebhook({
      businessId: BIZ,
      presented: CONN.webhook_token,
      body: { name: "Ada", phone: "+13054885455", email: "ada@example.com" }
    });
    expect(result).toEqual({
      ok: true,
      filed: true,
      reason: null,
      contactId: "c1",
      flowEnqueued: 1,
      tierBlocked: false,
      flowError: null
    });
    expect(stampAgelessWebhook).toHaveBeenCalledWith(BIZ, expect.any(String));
    expect(ingestAgelessLead).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ name: "Ada", phoneE164: "+13054885455", email: "ada@example.com" })
    );
  });

  it("lets a stamp failure surface", async () => {
    vi.mocked(stampAgelessWebhook).mockRejectedValue(new Error("stamp"));
    await expect(
      deliverAgelessWebhook({
        businessId: BIZ,
        presented: CONN.webhook_token,
        body: { name: "Ada", phone: "+13054885455" }
      })
    ).rejects.toThrow("stamp");
  });
});
