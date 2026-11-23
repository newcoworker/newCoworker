import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockCreateClient = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: mockCreateClient
}));

import { POST } from "@/app/api/internal/chat-cap-alert/route";

const BUSINESS_ID = "11111111-1111-4111-8111-111111111111";
const PERIOD_START = "2026-11-01T00:00:00.000Z";

function post(body: unknown, bearer = "test-secret") {
  return POST(
    new Request("https://app.example/api/internal/chat-cap-alert", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`
      },
      body: JSON.stringify(body)
    })
  );
}

function stubDb(markResult: { data: unknown; error: { message: string } | null }) {
  const rpc = vi.fn(async (fn: string) => {
    if (fn === "mark_usage_cap_alert") return markResult;
    if (fn === "unmark_usage_cap_alert") return { data: null, error: null };
    return { data: null, error: null };
  });
  return { rpc };
}

describe("POST /api/internal/chat-cap-alert", () => {
  const savedCron = process.env.INTERNAL_CRON_SECRET;
  const savedSbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const savedSvcKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const savedHook = process.env.NOTIFICATIONS_WEBHOOK_TOKEN;

  beforeEach(() => {
    process.env.INTERNAL_CRON_SECRET = "test-secret";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://sb.example";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "svc-key";
    delete process.env.NOTIFICATIONS_WEBHOOK_TOKEN;
    vi.restoreAllMocks();
  });

  afterEach(() => {
    if (savedCron === undefined) delete process.env.INTERNAL_CRON_SECRET;
    else process.env.INTERNAL_CRON_SECRET = savedCron;
    if (savedSbUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = savedSbUrl;
    if (savedSvcKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = savedSvcKey;
    if (savedHook === undefined) delete process.env.NOTIFICATIONS_WEBHOOK_TOKEN;
    else process.env.NOTIFICATIONS_WEBHOOK_TOKEN = savedHook;
    vi.restoreAllMocks();
  });

  it("rejects a missing or wrong bearer with 403", async () => {
    const noAuth = await POST(new Request("https://app.example/api/internal/chat-cap-alert"));
    expect(noAuth.status).toBe(403);
    const wrong = await post({}, "nope");
    expect(wrong.status).toBe(403);
  });

  it("rejects an invalid body with 400", async () => {
    const missing = await post({ businessId: BUSINESS_ID });
    expect(missing.status).toBe(400);
    const badBehavior = await post({
      businessId: BUSINESS_ID,
      periodStart: PERIOD_START,
      surface: "dashboard_chat",
      over_cap_behavior: "banana"
    });
    expect(badBehavior.status).toBe(400);
    const badId = await post({
      businessId: "not-a-uuid",
      periodStart: PERIOD_START,
      surface: "dashboard_chat",
      over_cap_behavior: "local"
    });
    expect(badId.status).toBe(400);
  });

  it("fires the chat_spend alert with the surface and behavior in the payload", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const db = stubDb({ data: true, error: null });
    mockCreateClient.mockResolvedValue(db);

    const res = await post({
      businessId: BUSINESS_ID,
      periodStart: PERIOD_START,
      surface: "dashboard_chat",
      over_cap_behavior: "pause"
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; data: { alerted: boolean; result: string } };
    expect(json.ok).toBe(true);
    expect(json.data).toEqual({ alerted: true, result: "sent" });

    expect(db.rpc).toHaveBeenCalledWith("mark_usage_cap_alert", {
      p_business_id: BUSINESS_ID,
      p_cap_kind: "chat_spend",
      p_period_key: PERIOD_START
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://sb.example/functions/v1/notifications",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer svc-key" })
      })
    );
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      record: { task_type: string; log_payload: Record<string, unknown> };
    };
    expect(body.record.task_type).toBe("chat_spend_cap_reached");
    expect(body.record.log_payload).toMatchObject({
      surface: "dashboard_chat",
      over_cap_behavior: "pause",
      period_key: PERIOD_START
    });
  });

  it("returns 200 with alerted false when the alert was already sent this period", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const db = stubDb({ data: false, error: null });
    mockCreateClient.mockResolvedValue(db);

    const res = await post({
      businessId: BUSINESS_ID,
      periodStart: PERIOD_START,
      surface: "dashboard_chat",
      over_cap_behavior: "local"
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; data: { alerted: boolean; result: string } };
    expect(json.ok).toBe(true);
    expect(json.data).toEqual({ alerted: false, result: "already_alerted" });
    // Dedupe claimed the period already, so no notification goes out.
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
