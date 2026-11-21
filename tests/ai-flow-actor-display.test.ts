import { describe, expect, it, vi } from "vitest";
import {
  UNKNOWN_ACTOR_LABEL,
  isUserIdActor,
  resolveActorDisplayLabels
} from "@/lib/ai-flows/actor-display";
import type { BusinessMemberRow } from "@/lib/db/business-members";

const BIZ = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "aaaaaaaa-1111-4111-8111-111111111111";
const OWNER_ID = "bbbbbbbb-2222-4222-8222-222222222222";
const UNKNOWN_ID = "cccccccc-3333-4333-8333-333333333333";
const ADMIN_ID = "dddddddd-4444-4444-8444-444444444444";

function member(over: Partial<BusinessMemberRow> = {}): BusinessMemberRow {
  return {
    id: "member-1",
    business_id: BIZ,
    email: "teammate@example.com",
    user_id: MEMBER_ID,
    role: "manager",
    status: "active",
    invited_by: "owner@example.com",
    employee_id: null,
    created_at: "2026-08-01T00:00:00Z",
    accepted_at: "2026-08-01T00:00:00Z",
    revoked_at: null,
    ...over
  };
}

describe("isUserIdActor", () => {
  it("matches a stamped auth user id", () => {
    expect(isUserIdActor(MEMBER_ID)).toBe(true);
  });

  it("does not match phones, labels, emails or null", () => {
    expect(isUserIdActor("+15551234567")).toBe(false);
    expect(isUserIdActor("white_glove")).toBe(false);
    expect(isUserIdActor("owner@example.com")).toBe(false);
    expect(isUserIdActor(null)).toBe(false);
  });
});

describe("resolveActorDisplayLabels", () => {
  it("returns an empty map without touching the database when no actor is a user id", async () => {
    const listMembers = vi.fn(async () => []);
    const findEmailById = vi.fn(async () => "never@example.com");
    const labels = await resolveActorDisplayLabels(
      BIZ,
      ["+15551234567", "white_glove", "owner@example.com", null],
      { listMembers, findEmailById }
    );
    expect(labels.size).toBe(0);
    expect(listMembers).not.toHaveBeenCalled();
    expect(findEmailById).not.toHaveBeenCalled();
  });

  it("resolves a teammate through their membership row, with no auth lookup", async () => {
    const listMembers = vi.fn(async () => [member()]);
    const findEmailById = vi.fn(async () => "never@example.com");
    const labels = await resolveActorDisplayLabels(BIZ, [MEMBER_ID], {
      listMembers,
      findEmailById
    });
    expect(labels.get(MEMBER_ID)).toBe("teammate@example.com");
    expect(listMembers).toHaveBeenCalledWith(BIZ);
    expect(findEmailById).not.toHaveBeenCalled();
  });

  it("resolves the owner through the auth lookup when they have no membership row", async () => {
    // The owner is implicit and never has a business_members row.
    const listMembers = vi.fn(async () => [member()]);
    const findEmailById = vi.fn(async (id: string) =>
      id === OWNER_ID ? "owner@example.com" : null
    );
    const labels = await resolveActorDisplayLabels(BIZ, [OWNER_ID], {
      listMembers,
      findEmailById
    });
    expect(labels.get(OWNER_ID)).toBe("owner@example.com");
  });

  it("falls back to a team member when neither lookup matches", async () => {
    const listMembers = vi.fn(async () => [member()]);
    const findEmailById = vi.fn(async () => null);
    const labels = await resolveActorDisplayLabels(BIZ, [UNKNOWN_ID], {
      listMembers,
      findEmailById
    });
    expect(labels.get(UNKNOWN_ID)).toBe(UNKNOWN_ACTOR_LABEL);
  });

  it("falls back to the auth lookup when the membership read throws", async () => {
    // A failed membership read must not 500 the history GET: every id
    // falls through to its auth lookup.
    const listMembers = vi.fn(async () => {
      throw new Error("db down");
    });
    const findEmailById = vi.fn(async (id: string) =>
      id === OWNER_ID ? "owner@example.com" : null
    );
    const labels = await resolveActorDisplayLabels(BIZ, [OWNER_ID, UNKNOWN_ID], {
      listMembers,
      findEmailById
    });
    expect(labels.get(OWNER_ID)).toBe("owner@example.com");
    expect(labels.get(UNKNOWN_ID)).toBe(UNKNOWN_ACTOR_LABEL);
    expect(findEmailById).toHaveBeenCalledWith(OWNER_ID);
    expect(findEmailById).toHaveBeenCalledWith(UNKNOWN_ID);
  });

  it("labels an admin editor as the New Coworker team, never their email", async () => {
    // Admin and white-glove edits run as the admin user; the tenant's
    // history panel must never show the admin's email.
    const listMembers = vi.fn(async () => [member()]);
    const findEmailById = vi.fn(async (id: string) =>
      id === ADMIN_ID ? "admin@newcoworker.com" : null
    );
    const isAdminEmail = vi.fn((email: string | null | undefined) =>
      email === "admin@newcoworker.com"
    );
    const labels = await resolveActorDisplayLabels(BIZ, [ADMIN_ID], {
      listMembers,
      findEmailById,
      isAdminEmail
    });
    expect(labels.get(ADMIN_ID)).toBe("the New Coworker team");
  });

  it("labels an admin editor as the New Coworker team even when they have a membership row", async () => {
    // The admin check used to run only on the auth-lookup path, so an admin
    // with a business_members row showed their email in History.
    const listMembers = vi.fn(async () => [
      member({ user_id: ADMIN_ID, email: "admin@newcoworker.com" })
    ]);
    const findEmailById = vi.fn(async () => "never@example.com");
    const isAdminEmail = vi.fn((email: string | null | undefined) =>
      email === "admin@newcoworker.com"
    );
    const labels = await resolveActorDisplayLabels(BIZ, [ADMIN_ID], {
      listMembers,
      findEmailById,
      isAdminEmail
    });
    expect(labels.get(ADMIN_ID)).toBe("the New Coworker team");
    expect(findEmailById).not.toHaveBeenCalled();
  });

  it("renders the Rowboat dashboard-chat system label in words, without touching the database", async () => {
    // The Rowboat webhook carries no caller identity, so its confirmed edits
    // stamp the dashboard_chat system label; History must show words, not
    // the snake_case label.
    const listMembers = vi.fn(async () => []);
    const findEmailById = vi.fn(async () => "never@example.com");
    const labels = await resolveActorDisplayLabels(BIZ, ["dashboard_chat"], {
      listMembers,
      findEmailById
    });
    expect(labels.get("dashboard_chat")).toBe("dashboard chat");
    expect(listMembers).not.toHaveBeenCalled();
    expect(findEmailById).not.toHaveBeenCalled();
  });

  it("still shows the owner's email when the admin check is not the owner", async () => {
    const listMembers = vi.fn(async () => [member()]);
    const findEmailById = vi.fn(async (id: string) =>
      id === OWNER_ID ? "owner@example.com" : null
    );
    const isAdminEmail = vi.fn(() => false);
    const labels = await resolveActorDisplayLabels(BIZ, [OWNER_ID], {
      listMembers,
      findEmailById,
      isAdminEmail
    });
    expect(labels.get(OWNER_ID)).toBe("owner@example.com");
  });

  it("falls back to a team member when the auth lookup throws", async () => {
    const listMembers = vi.fn(async () => [member()]);
    const findEmailById = vi.fn(async () => {
      throw new Error("auth down");
    });
    const labels = await resolveActorDisplayLabels(BIZ, [UNKNOWN_ID], {
      listMembers,
      findEmailById
    });
    expect(labels.get(UNKNOWN_ID)).toBe(UNKNOWN_ACTOR_LABEL);
  });

  it("ignores membership rows with no bound user id", async () => {
    // An invited member who never logged in has user_id null; their row
    // must not claim an unrelated user id.
    const listMembers = vi.fn(async () => [member({ user_id: null, email: "invited@example.com" })]);
    const findEmailById = vi.fn(async () => null);
    const labels = await resolveActorDisplayLabels(BIZ, [UNKNOWN_ID], {
      listMembers,
      findEmailById
    });
    expect(labels.get(UNKNOWN_ID)).toBe(UNKNOWN_ACTOR_LABEL);
    expect(findEmailById).toHaveBeenCalledWith(UNKNOWN_ID);
  });

  it("resolves each distinct id once, and leaves non-id actors out of the map", async () => {
    const listMembers = vi.fn(async () => [member()]);
    const findEmailById = vi.fn(async (id: string) =>
      id === OWNER_ID ? "owner@example.com" : null
    );
    const labels = await resolveActorDisplayLabels(
      BIZ,
      [MEMBER_ID, OWNER_ID, OWNER_ID, "+15551234567", "white_glove", null],
      { listMembers, findEmailById }
    );
    expect(labels.get(MEMBER_ID)).toBe("teammate@example.com");
    expect(labels.get(OWNER_ID)).toBe("owner@example.com");
    expect(labels.has("+15551234567")).toBe(false);
    expect(labels.has("white_glove")).toBe(false);
    expect(findEmailById).toHaveBeenCalledTimes(1);
    expect(findEmailById).toHaveBeenCalledWith(OWNER_ID);
  });
});
