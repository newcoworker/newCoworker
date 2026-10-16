import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthUser } from "@/lib/auth";

vi.mock("@/lib/db/business-members", () => ({
  getBusinessRoleForEmail: vi.fn()
}));

import { assertCanOperateMessages } from "@/lib/extension/access";
import * as policy from "@/lib/authz/policy";
import { getBusinessRoleForEmail } from "@/lib/db/business-members";

const BIZ = "11111111-1111-4111-8111-111111111111";

function user(overrides: Partial<AuthUser> = {}): AuthUser {
  return { userId: "22222222-2222-4222-8222-222222222222", email: "owner@example.com", isAdmin: false, ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("assertCanOperateMessages", () => {
  it("lets a platform admin through without a membership lookup", async () => {
    await assertCanOperateMessages(user({ isAdmin: true, email: null }), BIZ);
    expect(getBusinessRoleForEmail).not.toHaveBeenCalled();
  });

  it("lets an owner, manager, or staff member chat", async () => {
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("staff");
    await expect(assertCanOperateMessages(user(), BIZ)).resolves.toBeUndefined();
  });

  it("refuses a login with no email or no role on that business", async () => {
    await expect(assertCanOperateMessages(user({ email: null }), BIZ)).rejects.toMatchObject({ status: 403 });
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce(null);
    await expect(assertCanOperateMessages(user(), BIZ)).rejects.toMatchObject({ status: 403 });
  });

  it("refuses a role the chat permission does not allow", async () => {
    vi.mocked(getBusinessRoleForEmail).mockResolvedValueOnce("staff");
    vi.spyOn(policy, "can").mockReturnValue(false);
    await expect(assertCanOperateMessages(user(), BIZ)).rejects.toMatchObject({ status: 403 });
  });
});
