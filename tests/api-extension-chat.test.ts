import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/extension/access", () => ({
  assertCanOperateMessages: vi.fn(async () => undefined)
}));

vi.mock("@/app/api/dashboard/chat/route", () => ({
  handleDashboardChatPost: vi.fn(),
  loadDashboardChatView: vi.fn()
}));

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn()
}));

vi.mock("@/lib/db/dashboard-chat-jobs", () => ({
  getChatJobById: vi.fn(),
  serializeChatJobStatus: vi.fn((row: { id: string; status: string }) => ({ id: row.id, status: row.status }))
}));

vi.mock("@/lib/dashboard/active-business", () => ({
  listAccessibleBusinesses: vi.fn()
}));

import { GET as listBusinesses } from "@/app/api/extension/businesses/route";
import { GET as readChat, POST as postChat } from "@/app/api/extension/chat/route";
import { GET as readJob } from "@/app/api/extension/jobs/[jobId]/route";
import { handleDashboardChatPost, loadDashboardChatView } from "@/app/api/dashboard/chat/route";
import { assertCanOperateMessages } from "@/lib/extension/access";
import { issueSessionTokens } from "@/lib/extension/tokens";
import { listAccessibleBusinesses } from "@/lib/dashboard/active-business";
import { getChatJobById } from "@/lib/db/dashboard-chat-jobs";
import { rateLimit } from "@/lib/rate-limit";
import { DASHBOARD_CHAT_RATE } from "@/lib/dashboard-chat/rate";

const USER = "11111111-1111-4111-8111-111111111111";
const BIZ = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const JOB = "44444444-4444-4444-8444-444444444444";
const ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

function bearer() {
  const tokens = issueSessionTokens({ userId: USER, email: "owner@example.com" });
  return `Bearer ${tokens!.accessToken}`;
}

function authed(url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("authorization", bearer());
  headers.set("origin", ORIGIN);
  return new Request(url, { ...init, headers });
}

const savedSecret = process.env.EXTENSION_AUTH_SECRET;

beforeEach(() => {
  process.env.EXTENSION_AUTH_SECRET = "test-extension-secret";
  vi.mocked(rateLimit).mockReturnValue({ success: true, limit: 30, remaining: 29, reset: 0 });
  vi.mocked(handleDashboardChatPost).mockResolvedValue(
    new Response(JSON.stringify({ ok: true, data: { threadId: "t", mode: "inline", messages: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    })
  );
  vi.mocked(loadDashboardChatView).mockResolvedValue({
    threadId: "t",
    messages: [],
    isPaused: false,
    customerChannelsEnabled: true,
    pendingJob: null
  });
});

afterEach(() => {
  if (savedSecret === undefined) delete process.env.EXTENSION_AUTH_SECRET;
  else process.env.EXTENSION_AUTH_SECRET = savedSecret;
  delete process.env.ADMIN_EMAIL;
});

describe("POST /api/extension/chat", () => {
  const page = {
    url: "https://www.homelight.com/lead/1",
    title: "Jordan Example",
    text: "Phone: 555-0100"
  };

  it("requires a token", async () => {
    const res = await postChat(new Request("https://www.example.com/api/extension/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ businessId: BIZ, message: "hi" })
    }));
    expect(res.status).toBe(401);
    expect(handleDashboardChatPost).not.toHaveBeenCalled();
  });

  it("feeds the page snapshot into the dashboard chat pipeline for that business", async () => {
    const res = await postChat(authed("https://www.example.com/api/extension/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ businessId: BIZ, message: "add this as a new client", pageContext: page })
    }));
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(assertCanOperateMessages).toHaveBeenCalledWith(
      expect.objectContaining({ email: "owner@example.com" }),
      BIZ
    );
    expect(rateLimit).toHaveBeenCalledWith(`dashboard-chat:${BIZ}`, DASHBOARD_CHAT_RATE);
    const [request, caller] = vi.mocked(handleDashboardChatPost).mock.calls[0];
    expect(caller).toEqual({
      user: expect.objectContaining({ userId: USER, email: "owner@example.com" }),
      rateLimitAlreadyChecked: true
    });
    const forwarded = await request.json();
    expect(forwarded).toEqual({
      businessId: BIZ,
      message: "add this as a new client",
      pageContext: page
    });
  });

  it("omits the page when the owner did not attach one", async () => {
    await postChat(authed("https://www.example.com/api/extension/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ businessId: BIZ, message: "what's on my calendar tomorrow", pageContext: null })
    }));
    const [request] = vi.mocked(handleDashboardChatPost).mock.calls[0];
    const forwarded = await request.json();
    expect(forwarded.pageContext).toBeUndefined();
    expect(forwarded.message).toBe("what's on my calendar tomorrow");
  });

  it("rejects a page URL that is not http or https", async () => {
    const res = await postChat(authed("https://www.example.com/api/extension/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        businessId: BIZ,
        message: "hi",
        pageContext: { url: "javascript:alert(1)", title: "x", text: "y" }
      })
    }));
    expect(res.status).toBe(400);
    expect(handleDashboardChatPost).not.toHaveBeenCalled();
  });

  it("does not run a turn when the login cannot chat for that business", async () => {
    vi.mocked(assertCanOperateMessages).mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
    const res = await postChat(authed("https://www.example.com/api/extension/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ businessId: OTHER, message: "hi" })
    }));
    expect(res.status).toBe(403);
    expect(handleDashboardChatPost).not.toHaveBeenCalled();
    expect(rateLimit).not.toHaveBeenCalled();
  });

  it("shares the dashboard chat rate limit", async () => {
    vi.mocked(rateLimit).mockReturnValueOnce({ success: false, limit: 30, remaining: 0, reset: 0 });
    const res = await postChat(authed("https://www.example.com/api/extension/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ businessId: BIZ, message: "hi" })
    }));
    expect(res.status).toBe(429);
    expect(handleDashboardChatPost).not.toHaveBeenCalled();
  });
});

describe("GET /api/extension/chat", () => {
  it("returns the active dashboard thread for a business the login can open", async () => {
    const res = await readChat(authed(`https://www.example.com/api/extension/chat?businessId=${BIZ}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.threadId).toBe("t");
    expect(loadDashboardChatView).toHaveBeenCalledWith(BIZ);
  });

  it("404s when the business does not exist", async () => {
    vi.mocked(loadDashboardChatView).mockResolvedValueOnce(null);
    const res = await readChat(authed(`https://www.example.com/api/extension/chat?businessId=${BIZ}`));
    expect(res.status).toBe(404);
  });
});

describe("GET /api/extension/businesses", () => {
  it("lists businesses the login can chat for", async () => {
    vi.mocked(listAccessibleBusinesses).mockResolvedValueOnce([
      { businessId: BIZ, name: "Amy Laidlaw", tier: "standard", role: "owner", created_at: "2026-01-01" },
      { businessId: OTHER, name: "Other", tier: "standard", role: "staff", created_at: "2026-02-01" }
    ]);
    const res = await listBusinesses(authed("https://www.example.com/api/extension/businesses"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.businesses).toEqual([
      { id: BIZ, name: "Amy Laidlaw", role: "owner" },
      { id: OTHER, name: "Other", role: "staff" }
    ]);
    expect(body.data.user.email).toBe("owner@example.com");
  });

  it("requires a token", async () => {
    const res = await listBusinesses(new Request("https://www.example.com/api/extension/businesses"));
    expect(res.status).toBe(401);
  });
});

describe("GET /api/extension/jobs/[jobId]", () => {
  it("returns a job only when the login can chat for that job's business", async () => {
    vi.mocked(getChatJobById).mockResolvedValueOnce({ id: JOB, business_id: BIZ, status: "processing" } as never);
    const res = await readJob(authed(`https://www.example.com/api/extension/jobs/${JOB}`), {
      params: Promise.resolve({ jobId: JOB })
    });
    expect(res.status).toBe(200);
    expect(assertCanOperateMessages).toHaveBeenCalledWith(expect.objectContaining({ email: "owner@example.com" }), BIZ);
    const body = await res.json();
    expect(body.data).toEqual({ id: JOB, status: "processing" });
  });

  it("hides a missing job and a job on a business the login cannot open", async () => {
    vi.mocked(getChatJobById).mockResolvedValueOnce(null);
    const missing = await readJob(authed(`https://www.example.com/api/extension/jobs/${JOB}`), {
      params: Promise.resolve({ jobId: JOB })
    });
    expect(missing.status).toBe(404);

    vi.mocked(getChatJobById).mockResolvedValueOnce({ id: JOB, business_id: OTHER, status: "done" } as never);
    vi.mocked(assertCanOperateMessages).mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
    const forbidden = await readJob(authed(`https://www.example.com/api/extension/jobs/${JOB}`), {
      params: Promise.resolve({ jobId: JOB })
    });
    expect(forbidden.status).toBe(403);
  });

  it("lets a platform admin read a job without a membership check", async () => {
    process.env.ADMIN_EMAIL = "owner@example.com";
    vi.mocked(getChatJobById).mockResolvedValueOnce({ id: JOB, business_id: OTHER, status: "done" } as never);
    const res = await readJob(authed(`https://www.example.com/api/extension/jobs/${JOB}`), {
      params: Promise.resolve({ jobId: JOB })
    });
    expect(res.status).toBe(200);
    expect(assertCanOperateMessages).not.toHaveBeenCalled();
  });
});
