/**
 * POST /api/dashboard/social-posts: the Post to picker (PR 6). A post may
 * name the Meta connection (Facebook Page) it publishes from; the pick is
 * validated against the business before anything is stored.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(async () => ({ userId: "u-1", isAdmin: true })),
  requireBusinessRole: vi.fn(async () => ({}))
}));
vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(() => ({ success: true }))
}));
vi.mock("@/lib/image-tools/handlers", () => ({
  normalizeImageRef: vi.fn(() => null)
}));
vi.mock("@/lib/plans/marketing-automation", () => ({
  marketingAutomationAllowedForBusiness: vi.fn(async () => true),
  MARKETING_AUTOMATION_UPGRADE_MESSAGE: "Upgrade to publish."
}));
const insertSocialPost = vi.fn(async (row: unknown) => ({ id: "p-1", ...(row as object) }));
vi.mock("@/lib/social/db", () => ({
  insertSocialPost: (...a: [unknown]) => insertSocialPost(...a),
  listSocialPosts: vi.fn(async () => []),
  SOCIAL_CAPTION_MAX_LENGTH: 2200
}));
const getPublicMetaConnectionById = vi.fn();
vi.mock("@/lib/db/meta-connections", () => ({
  getPublicMetaConnectionById: (...a: unknown[]) => getPublicMetaConnectionById(...a)
}));

import { POST } from "@/app/api/dashboard/social-posts/route";

const BIZ = "11111111-1111-4111-8111-111111111111";
const OTHER_BIZ = "22222222-2222-4222-8222-222222222222";
const CONN = "33333333-3333-4333-8333-333333333333";

function post(body: unknown) {
  return new Request("http://localhost/api/dashboard/social-posts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

const BODY = { businessId: BIZ, mediaUrl: "https://cdn.test/photo.jpg", caption: "Hi" };

beforeEach(() => {
  vi.clearAllMocks();
  getPublicMetaConnectionById.mockResolvedValue({
    id: CONN,
    business_id: BIZ,
    status: "active",
    is_active: true,
    page_id: "page-B",
    page_name: "Second Page"
  });
});

describe("POST /api/dashboard/social-posts (Post to picker)", () => {
  it("stores the picked connection on the post", async () => {
    const res = await POST(post({ ...BODY, connectionId: CONN }));
    expect(res.status).toBe(200);
    expect(getPublicMetaConnectionById).toHaveBeenCalledWith(CONN);
    expect(insertSocialPost).toHaveBeenCalledWith(
      expect.objectContaining({ business_id: BIZ, meta_connection_id: CONN })
    );
  });

  it("stores no pick when none is sent (first live connection, as before)", async () => {
    const res = await POST(post(BODY));
    expect(res.status).toBe(200);
    expect(getPublicMetaConnectionById).not.toHaveBeenCalled();
    expect(insertSocialPost).toHaveBeenCalledWith(
      expect.not.objectContaining({ meta_connection_id: expect.anything() })
    );
  });

  it("refuses a connection from another business without storing", async () => {
    getPublicMetaConnectionById.mockResolvedValue({
      id: CONN,
      business_id: OTHER_BIZ,
      status: "active",
      is_active: true,
      page_id: "page-B",
      page_name: "Second Page"
    });
    const res = await POST(post({ ...BODY, connectionId: CONN }));
    expect(res.status).toBe(400);
    expect(insertSocialPost).not.toHaveBeenCalled();
  });

  it("refuses an unknown connection without storing", async () => {
    getPublicMetaConnectionById.mockResolvedValue(null);
    const res = await POST(post({ ...BODY, connectionId: CONN }));
    expect(res.status).toBe(400);
    expect(insertSocialPost).not.toHaveBeenCalled();
  });
});
