/**
 * Node-side do-not-contact guard (src/lib/do-not-contact/guard.ts): the
 * same { ok } result shape as checkSmsOptOut, so every Node send site can
 * fail closed on a lookup error without catching throws itself.
 *
 * Fail-first: the module does not exist yet on main.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const createClient = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: (...args: unknown[]) => createClient(...args)
}));

import {
  checkDoNotContactByEmail,
  checkDoNotContactByPhone
} from "@/lib/do-not-contact/guard";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+13025659889";
const EMAIL = "margarita@example.com";

type DbResult = { data: unknown; error: { message: string } | null };

function client(results: DbResult[]) {
  let i = 0;
  return {
    from() {
      const b: Record<string, unknown> = {};
      const self = () => b;
      b.select = self;
      b.eq = self;
      b.ilike = self;
      b.or = self;
      b.limit = self;
      b.then = (resolve: (v: unknown) => unknown) => {
        const result = results[i++] ?? { data: null, error: { message: "unscripted" } };
        return Promise.resolve(result).then(resolve);
      };
      return b;
    }
  };
}

const ok = (data: unknown): DbResult => ({ data, error: null });
const bad = (message: string): DbResult => ({ data: null, error: { message } });

beforeEach(() => {
  vi.clearAllMocks();
  createClient.mockReset();
});

describe("checkDoNotContactByPhone", () => {
  it("reports blocked with the tag detail for a tag-only contact", async () => {
    const db = client([ok([{ do_not_contact: false, tags: ["Do Not Contact"] }])]);
    await expect(checkDoNotContactByPhone(BIZ, PHONE, db as never)).resolves.toEqual({
      ok: true,
      blocked: true,
      matchedBy: "tag"
    });
    expect(createClient).not.toHaveBeenCalled();
  });

  it("reports blocked with the flag detail for a flagged contact", async () => {
    const db = client([ok([{ do_not_contact: true, tags: [] }])]);
    await expect(checkDoNotContactByPhone(BIZ, PHONE, db as never)).resolves.toEqual({
      ok: true,
      blocked: true,
      matchedBy: "flag"
    });
  });

  it("reports clear for an unflagged, untagged contact", async () => {
    const db = client([ok([{ do_not_contact: false, tags: ["Contacted"] }])]);
    await expect(checkDoNotContactByPhone(BIZ, PHONE, db as never)).resolves.toEqual({
      ok: true,
      blocked: false,
      matchedBy: null
    });
  });

  it("fails closed (ok false) when the lookup throws", async () => {
    const db = client([bad("db down")]);
    await expect(checkDoNotContactByPhone(BIZ, PHONE, db as never)).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("db down")
    });
  });

  it("reports the raw value when the lookup throws a non-Error", async () => {
    const db = { from: () => { throw "db down"; } };
    await expect(checkDoNotContactByPhone(BIZ, PHONE, db as never)).resolves.toEqual({
      ok: false,
      error: "db down"
    });
  });

  it("builds the service client when none is passed", async () => {
    const db = client([ok([])]);
    createClient.mockResolvedValue(db);
    await expect(checkDoNotContactByPhone(BIZ, PHONE)).resolves.toEqual({
      ok: true,
      blocked: false,
      matchedBy: null
    });
    expect(createClient).toHaveBeenCalledTimes(1);
  });
});

describe("checkDoNotContactByEmail", () => {
  it("reports blocked with the tag detail for a tag-only contact", async () => {
    const db = client([ok([{ do_not_contact: false, tags: ["dnc"] }])]);
    await expect(checkDoNotContactByEmail(BIZ, EMAIL, db as never)).resolves.toEqual({
      ok: true,
      blocked: true,
      matchedBy: "tag"
    });
  });

  it("reports clear for an unflagged, untagged address", async () => {
    const db = client([ok([{ do_not_contact: false, tags: [] }])]);
    await expect(checkDoNotContactByEmail(BIZ, EMAIL, db as never)).resolves.toEqual({
      ok: true,
      blocked: false,
      matchedBy: null
    });
  });

  it("fails closed (ok false) when the lookup throws", async () => {
    const db = client([bad("db down")]);
    await expect(checkDoNotContactByEmail(BIZ, EMAIL, db as never)).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("db down")
    });
  });

  it("builds the service client when none is passed", async () => {
    const db = client([ok([])]);
    createClient.mockResolvedValue(db);
    await expect(checkDoNotContactByEmail(BIZ, EMAIL)).resolves.toEqual({
      ok: true,
      blocked: false,
      matchedBy: null
    });
    expect(createClient).toHaveBeenCalledTimes(1);
  });
});
