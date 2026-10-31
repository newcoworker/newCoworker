import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServerClient: vi.fn() }));

import { getAuthUser } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { readBrowserSessionAal, signedInMcpUser } from "@/lib/mcp/browser-session";

function session(level: string | null, error: { message: string } | null = null) {
  vi.mocked(createSupabaseServerClient).mockResolvedValue({
    auth: {
      mfa: {
        getAuthenticatorAssuranceLevel: vi.fn(async () => ({
          data: level == null ? null : { currentLevel: level },
          error
        }))
      }
    }
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("readBrowserSessionAal", () => {
  it("keeps aal1 and aal2 and drops anything else", async () => {
    session("aal2");
    expect(await readBrowserSessionAal()).toBe("aal2");
    session("aal1");
    expect(await readBrowserSessionAal()).toBe("aal1");
    session("aal3");
    expect(await readBrowserSessionAal()).toBeNull();
    session(null);
    expect(await readBrowserSessionAal()).toBeNull();
    session("aal2", { message: "mfa down" });
    expect(await readBrowserSessionAal()).toBeNull();
  });
});

describe("signedInMcpUser", () => {
  it("is null without a signed-in email", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    expect(await signedInMcpUser()).toBeNull();
    expect(createSupabaseServerClient).not.toHaveBeenCalled();

    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u1",
      email: null,
      isAdmin: false
    });
    expect(await signedInMcpUser()).toBeNull();
  });

  it("returns the login and the session level", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u1",
      email: "owner@example.com",
      isAdmin: false
    });
    session("aal2");
    expect(await signedInMcpUser()).toEqual({
      userId: "u1",
      email: "owner@example.com",
      sessionAal: "aal2"
    });
  });
});
