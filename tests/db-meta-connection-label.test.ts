/**
 * setMetaConnectionLabel / setMetaConnectionLabelById (PR 4 of 6): the
 * owner-facing label on one connected Page. A blank label stores null.
 * Written fail-first: neither helper exists on main.
 */
import { describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));
vi.mock("@/lib/integrations/secrets", () => ({
  encryptIntegrationSecret: vi.fn((v: string | null | undefined) =>
    v ? `enc(${v})` : null
  ),
  decryptIntegrationSecret: vi.fn((v: string | null | undefined) => {
    if (!v) return null;
    const m = /^enc\((.*)\)$/.exec(v);
    return m ? m[1] : v;
  })
}));

import {
  setMetaConnectionLabel,
  setMetaConnectionLabelById
} from "@/lib/db/meta-connections";

type Chain = {
  select: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  eq: ReturnType<typeof vi.fn>;
  order: ReturnType<typeof vi.fn>;
  limit: ReturnType<typeof vi.fn>;
  single: ReturnType<typeof vi.fn>;
};

function chain(terminal?: unknown): Chain & PromiseLike<unknown> {
  const c = {
    select: vi.fn(() => c),
    update: vi.fn(() => c),
    eq: vi.fn(() => c),
    order: vi.fn(() => c),
    limit: vi.fn(() => c),
    single: vi.fn(),
    then: (resolve: (v: unknown) => unknown) => Promise.resolve(terminal).then(resolve)
  };
  return c as never;
}

function makeDb(c: unknown) {
  return { from: vi.fn(() => c) } as never;
}

const BIZ = "11111111-1111-4111-8111-111111111111";

const ACTIVE = {
  id: "mc-1",
  business_id: BIZ,
  status: "active" as const,
  user_token_encrypted: null,
  page_id: "page-9",
  page_name: "Truly Insurance",
  page_token_encrypted: "enc(page-token)",
  account_name: "Brian Lane",
  meta_user_id: null,
  token_invalid_at: null,
  needs_reauth: false,
  last_healthy_at: null,
  reauth_email_count: 0,
  reauth_email_last_sent_at: null,
  instagram_account_id: null,
  instagram_username: null,
  label: null,
  dataset_id: null,
  capi_enabled: true,
  dm_auto_reply_enabled: true,
  is_active: true,
  created_at: "2026-07-14T00:00:00Z",
  updated_at: "2026-07-14T00:00:00Z"
};

describe("setMetaConnectionLabelById", () => {
  it("stores a trimmed label on the named row and returns the masked row", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    c.single.mockResolvedValue({
      data: { ...ACTIVE, label: "Main Page" },
      error: null
    });
    const pub = await setMetaConnectionLabelById("mc-2", "  Main Page  ", makeDb(c));
    expect(pub.label).toBe("Main Page");
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.label).toBe("Main Page");
    expect(patch.updated_at).toEqual(expect.any(String));
    expect(c.eq).toHaveBeenCalledWith("id", "mc-2");
    expect(c.eq).not.toHaveBeenCalledWith("business_id", BIZ);
  });

  it("stores null for a blank or whitespace-only label", async () => {
    for (const blank of ["", "   "]) {
      const c = chain({ data: [ACTIVE], error: null });
      c.single.mockResolvedValue({ data: { ...ACTIVE, label: null }, error: null });
      const pub = await setMetaConnectionLabelById("mc-2", blank, makeDb(c));
      expect(pub.label).toBeNull();
      const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
      expect(patch.label).toBeNull();
    }
  });

  it("throws on an update error", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    c.single.mockResolvedValue({ data: null, error: { message: "label fail" } });
    await expect(setMetaConnectionLabelById("mc-2", "Main", makeDb(c))).rejects.toThrow(
      /label fail/
    );
  });
});

describe("setMetaConnectionLabel", () => {
  it("delegates to the business first row and stores null for a blank label", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    c.single.mockResolvedValue({ data: { ...ACTIVE, label: null }, error: null });
    const pub = await setMetaConnectionLabel(BIZ, "   ", makeDb(c));
    expect(pub.label).toBeNull();
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.label).toBeNull();
    expect(c.eq).toHaveBeenCalledWith("id", "mc-1");
  });

  it("throws when there is no row to label", async () => {
    const c = chain({ data: [], error: null });
    c.single.mockResolvedValue({ data: ACTIVE, error: null });
    await expect(setMetaConnectionLabel(BIZ, "Main", makeDb(c))).rejects.toThrow(
      /no Meta connection/
    );
    expect(c.update).not.toHaveBeenCalled();
  });
});
