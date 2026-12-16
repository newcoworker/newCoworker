import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ requireBusinessRole: vi.fn() }));
vi.mock("@/lib/db/social-replies", () => ({
  isSocialReplyAutoPositive: vi.fn(),
  listSocialReplyQueue: vi.fn(),
  updateSocialReplyAutoPositive: vi.fn()
}));
vi.mock("@/lib/social/engagement-runtime", () => ({
  approveSocialReply: vi.fn(),
  dismissSocialReply: vi.fn()
}));

import { GET, POST, PUT } from "@/app/api/dashboard/social-replies/route";
import { requireBusinessRole } from "@/lib/auth";
import {
  isSocialReplyAutoPositive,
  listSocialReplyQueue,
  updateSocialReplyAutoPositive
} from "@/lib/db/social-replies";
import { approveSocialReply, dismissSocialReply } from "@/lib/social/engagement-runtime";

const BIZ = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireBusinessRole).mockResolvedValue({} as never);
});

describe("dashboard social replies route", () => {
  it("lists pending drafts for the business", async () => {
    vi.mocked(isSocialReplyAutoPositive).mockResolvedValue(false);
    vi.mocked(listSocialReplyQueue).mockResolvedValue([{ id: ID }] as never);
    const res = await GET(new Request(`http://localhost/api/dashboard/social-replies?businessId=${BIZ}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.autoPositive).toBe(false);
    expect(body.data.drafts).toEqual([{ id: ID }]);
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_settings");
  });

  it("rejects a missing business id", async () => {
    const res = await GET(new Request("http://localhost/api/dashboard/social-replies"));
    expect(res.status).toBe(400);
    expect(listSocialReplyQueue).not.toHaveBeenCalled();
  });

  it("saves the auto-praise switch", async () => {
    const res = await PUT(
      new Request("http://localhost/api/dashboard/social-replies", {
        method: "PUT",
        body: JSON.stringify({ businessId: BIZ, autoPositive: true }) // pragma: allowlist secret
      })
    );
    expect(res.status).toBe(200);
    expect(updateSocialReplyAutoPositive).toHaveBeenCalledWith(BIZ, true); // pragma: allowlist secret
  });

  it("does not write when the caller cannot manage settings", async () => {
    vi.mocked(requireBusinessRole).mockRejectedValue(new Error("forbidden"));
    const res = await PUT(
      new Request("http://localhost/api/dashboard/social-replies", {
        method: "PUT",
        body: JSON.stringify({ businessId: BIZ, autoPositive: false })
      })
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(updateSocialReplyAutoPositive).not.toHaveBeenCalled();
  });

  it("approves and dismisses a draft", async () => {
    vi.mocked(approveSocialReply).mockResolvedValue({
      ok: true, // pragma: allowlist secret
      alreadyPosted: false,
      graphReplyId: "g-1"
    });
    const approved = await POST(
      new Request("http://localhost/api/dashboard/social-replies", {
        method: "POST",
        body: JSON.stringify({ businessId: BIZ, action: "approve", id: ID, text: "Thanks!" })
      })
    );
    expect(approved.status).toBe(200);
    expect(approveSocialReply).toHaveBeenCalledWith(BIZ, ID, "Thanks!", { confirmUncertain: false });
    const approvedBody = await approved.json();
    expect(approvedBody.data.posted).toBe(true); // pragma: allowlist secret

    vi.mocked(dismissSocialReply).mockResolvedValue(true); // pragma: allowlist secret
    const dismissed = await POST(
      new Request("http://localhost/api/dashboard/social-replies", {
        method: "POST",
        body: JSON.stringify({ businessId: BIZ, action: "dismiss", id: ID })
      })
    );
    expect(dismissed.status).toBe(200);

    vi.mocked(approveSocialReply).mockResolvedValue({ ok: false, reason: "not_claimed" });
    const missed = await POST(
      new Request("http://localhost/api/dashboard/social-replies", {
        method: "POST",
        body: JSON.stringify({ businessId: BIZ, action: "approve", id: ID })
      })
    );
    expect(missed.status).toBe(409);

    vi.mocked(dismissSocialReply).mockResolvedValue(false);
    const gone = await POST(
      new Request("http://localhost/api/dashboard/social-replies", {
        method: "POST",
        body: JSON.stringify({ businessId: BIZ, action: "dismiss", id: ID })
      })
    );
    expect(gone.status).toBe(409);
  });

  it("rejects a bad action", async () => {
    const res = await POST(
      new Request("http://localhost/api/dashboard/social-replies", {
        method: "POST",
        body: JSON.stringify({ businessId: BIZ, action: "delete", id: ID })
      })
    );
    expect(res.status).toBe(400);
    expect(approveSocialReply).not.toHaveBeenCalled();
  });
});
