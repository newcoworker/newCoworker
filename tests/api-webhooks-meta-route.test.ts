/**
 * POST /api/webhooks/meta status contract for leadgen durability.
 * Signature stays the gate. A lead that was not stored answers 503 so
 * Meta redelivers. A stored lead never does, even when processing waits.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const afterMock = vi.fn();
vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    after: (cb: () => unknown) => afterMock(cb)
  };
});

const verifyMock = vi.fn();
vi.mock("@/lib/meta/client", () => ({
  verifyMetaWebhookSignature: (...args: unknown[]) => verifyMock(...args)
}));

const parseMock = vi.fn();
const processMock = vi.fn();
vi.mock("@/lib/meta/webhook", () => ({
  META_WEBHOOK_MAX_BODY_BYTES: 64 * 1024,
  parseMetaWebhookBody: (...args: unknown[]) => parseMock(...args),
  processMetaWebhookEvents: (...args: unknown[]) => processMock(...args)
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { POST } from "@/app/api/webhooks/meta/route";

function post(body = '{"object":"page","entry":[]}') {
  return new Request("https://app.test/api/webhooks/meta", {
    method: "POST",
    body,
    headers: { "x-hub-signature-256": "sha256=abc" }
  });
}

const STORED = {
  handled: 1,
  messagesEnqueued: 0,
  messagesRateLimited: 0,
  leadgenUnrecorded: 0
};

beforeEach(() => {
  afterMock.mockReset();
  verifyMock.mockReset().mockReturnValue(true);
  parseMock.mockReset().mockReturnValue({
    leadgen: [],
    messages: [],
    comments: [],
    echoes: [],
    referrals: [],
    templateStatuses: [],
    messageStatuses: []
  });
  processMock.mockReset().mockResolvedValue(STORED);
});

describe("POST /api/webhooks/meta", () => {
  it("refuses a bad signature before parsing", async () => {
    verifyMock.mockReturnValue(false);
    const res = await POST(post());
    expect(res.status).toBe(401);
    expect(parseMock).not.toHaveBeenCalled();
    expect(processMock).not.toHaveBeenCalled();
  });

  it("answers 503 when a leadgen event was not stored", async () => {
    processMock.mockResolvedValue({ ...STORED, handled: 0, leadgenUnrecorded: 1 });
    const res = await POST(post());
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("DB_ERROR");
  });

  it("prefers 503 over 429 when a lead was not stored and messages were shed", async () => {
    processMock.mockResolvedValue({
      ...STORED,
      messagesRateLimited: 2,
      leadgenUnrecorded: 1
    });
    const res = await POST(post());
    expect(res.status).toBe(503);
  });

  it("still answers 429 when every lead was stored but messages were shed", async () => {
    processMock.mockResolvedValue({ ...STORED, messagesRateLimited: 1 });
    const res = await POST(post());
    expect(res.status).toBe(429);
  });

  it("answers 200 once the lead is durable and kicks the reply worker", async () => {
    processMock.mockResolvedValue({ ...STORED, messagesEnqueued: 1 });
    const res = await POST(post());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.handled).toBe(1);
    expect(afterMock).toHaveBeenCalledTimes(1);
  });
});
