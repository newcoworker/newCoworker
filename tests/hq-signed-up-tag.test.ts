import { beforeEach, describe, expect, it, vi } from "vitest";

const warnSpy = vi.fn();
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: (...args: unknown[]) => warnSpy(...args), error: vi.fn() }
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

vi.mock("@/lib/contacts/edit-events", () => ({
  fireTagChangeEvents: vi.fn()
}));

import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import { ensureHqSignedUpTag } from "@/lib/marketing/hq-signed-up-tag";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { fireTagChangeEvents } from "@/lib/contacts/edit-events";

const PHONE = "+16025550100";
const EMAIL = "lead@example.com";

type ArmResult = { data: unknown; error: { message: string } | null } | "throw" | "throw-string";

function contact(over: Record<string, unknown> = {}) {
  return {
    id: "c1",
    customer_e164: PHONE,
    alias_e164s: ["+15550001111", "", 2],
    tags: ["VIP", 1],
    email: EMAIL,
    type: "customer",
    ...over
  };
}

function fakeDb(opts: {
  phone?: ArmResult;
  email?: ArmResult;
  key?: ArmResult;
  update?: ArmResult;
  throwOnFrom?: unknown;
}) {
  const updates: Array<Record<string, unknown>> = [];
  const arms: string[] = [];
  const from = () => {
    if (opts.throwOnFrom) throw opts.throwOnFrom;
    let arm = "key";
    const api: Record<string, unknown> = {};
    const chain = () => api;
    api.select = chain;
    api.eq = (column: string) => {
      if (column === "customer_e164") arm = "key";
      return api;
    };
    api.or = () => {
      arm = "phone";
      return api;
    };
    api.ilike = () => {
      arm = "email";
      return api;
    };
    api.limit = () => {
      arms.push(arm);
      const which = arm === "phone" ? opts.phone : arm === "email" ? opts.email : opts.key;
      if (which === "throw") throw new Error(`${arm} blew up`);
      if (which === "throw-string") throw `${arm} string`;
      return Promise.resolve(which ?? { data: [], error: null });
    };
    api.update = (payload: Record<string, unknown>) => {
      updates.push(payload);
      const upd: Record<string, unknown> = {};
      upd.eq = () => upd;
      upd.select = () => {
        if (opts.update === "throw") throw new Error("write blew up");
        if (opts.update === "throw-string") throw "write string";
        return Promise.resolve(opts.update ?? { data: [{ id: "wrote" }], error: null });
      };
      return upd;
    };
    return api;
  };
  return { db: { from }, updates, arms };
}

beforeEach(() => {
  warnSpy.mockReset();
  vi.mocked(fireTagChangeEvents).mockReset();
  vi.mocked(fireTagChangeEvents).mockResolvedValue(undefined);
  vi.mocked(createSupabaseServiceClient).mockReset();
});

describe("ensureHqSignedUpTag", () => {
  it("does nothing when there is no usable email or phone", async () => {
    const db = fakeDb({});
    expect(await ensureHqSignedUpTag({ email: "  ", phone: "5188192" }, db.db as never)).toBe(0);
    expect(await ensureHqSignedUpTag({ email: "pending+x@onboarding.local" }, db.db as never)).toBe(0);
    expect(db.arms).toEqual([]);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("tags the phone match and the email-keyed match, once each, and fires the goal", async () => {
    const emailKey = contact({
      id: "c-email",
      customer_e164: `email:${EMAIL}`,
      alias_e164s: null,
      tags: null,
      type: null
    });
    const db = fakeDb({
      phone: {
        data: [
          null,
          { id: "", customer_e164: PHONE },
          { id: "c1", customer_e164: "" },
          { id: "c1", customer_e164: 5 },
          contact(),
          contact({ id: "c-owner", type: "owner" }),
          contact({ id: "c-employee", type: "  EMPLOYEE  " }),
          contact({ id: "c-kept", tags: ["signed up"] })
        ],
        error: null
      },
      email: { data: [contact(), emailKey], error: null },
      key: { data: [emailKey], error: null }
    });

    expect(await ensureHqSignedUpTag({ email: `  ${EMAIL.toUpperCase()}  `, phone: "(602) 555-0100" }, db.db as never)).toBe(2);
    expect(db.arms).toEqual(["phone", "email", "key"]);
    expect(db.updates).toHaveLength(2);
    expect(db.updates[0].tags).toEqual(["VIP", "Signed up"]);
    expect(db.updates[1].tags).toEqual(["Signed up"]);
    expect(fireTagChangeEvents).toHaveBeenCalledTimes(2);
    expect(fireTagChangeEvents).toHaveBeenCalledWith(HQ_BUSINESS_ID, {
      canonicalE164: PHONE,
      aliasE164s: ["+15550001111"],
      previousTags: ["VIP"],
      nextTags: ["VIP", "Signed up"]
    });
    expect(fireTagChangeEvents).toHaveBeenCalledWith(HQ_BUSINESS_ID, {
      canonicalE164: `email:${EMAIL}`,
      aliasE164s: [],
      previousTags: [],
      nextTags: ["Signed up"]
    });
  });

  it("still tags by email when the phone lookup fails, and skips an address that cannot be a contact key", async () => {
    const db = fakeDb({
      phone: { data: null, error: { message: "phone down" } },
      email: { data: [contact({ customer_e164: PHONE })], error: null }
    });
    expect(await ensureHqSignedUpTag({ email: "a@b", phone: PHONE }, db.db as never)).toBe(1);
    expect(db.arms).toEqual(["phone", "email"]);
    expect(warnSpy).toHaveBeenCalledWith(
      "hq signed up tag: contact lookup failed",
      expect.objectContaining({ label: "phone", error: "phone down" })
    );
  });

  it("logs a thrown lookup and a full page, and still tags what came back", async () => {
    const page = Array.from({ length: 10 }, (_, i) => contact({ id: `p${i}`, customer_e164: `+160255501${String(i).padStart(2, "0")}` }));
    const db = fakeDb({
      phone: "throw-string",
      email: "throw",
      key: { data: page, error: null }
    });
    expect(await ensureHqSignedUpTag({ email: EMAIL, phone: PHONE }, db.db as never)).toBe(10);
    expect(warnSpy).toHaveBeenCalledWith(
      "hq signed up tag: contact lookup failed",
      expect.objectContaining({ label: "phone", error: "phone string" })
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "hq signed up tag: contact lookup failed",
      expect.objectContaining({ label: "email", error: "email blew up" })
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "hq signed up tag: contact lookup hit its page cap",
      expect.objectContaining({ label: "email-key", limit: 10 })
    );
  });

  it("does not fire when the write errors, matches nothing, or the tag cap is full", async () => {
    const full = Array.from({ length: 25 }, (_, i) => `tag${i}`);
    const capped = fakeDb({
      phone: { data: [contact({ tags: full })], error: null }
    });
    expect(await ensureHqSignedUpTag({ phone: PHONE }, capped.db as never)).toBe(0);
    expect(capped.updates).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith(
      "hq signed up tag: tag cap blocked the write",
      expect.objectContaining({ contactId: "c1" })
    );

    const errored = fakeDb({
      phone: { data: [contact()], error: null },
      update: { data: null, error: { message: "write down" } }
    });
    expect(await ensureHqSignedUpTag({ phone: PHONE }, errored.db as never)).toBe(0);
    expect(fireTagChangeEvents).not.toHaveBeenCalled();

    const empty = fakeDb({
      phone: { data: [contact()], error: null },
      update: { data: [], error: null }
    });
    expect(await ensureHqSignedUpTag({ phone: PHONE }, empty.db as never)).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(
      "hq signed up tag: tag write matched no row",
      expect.objectContaining({ contactId: "c1" })
    );

    const shape = fakeDb({
      phone: { data: [contact()], error: null },
      update: { data: { id: "not-a-page" }, error: null }
    });
    expect(await ensureHqSignedUpTag({ phone: PHONE }, shape.db as never)).toBe(0);
  });

  it("logs a thrown write and a thrown goal event without failing the tag", async () => {
    const thrown = fakeDb({
      phone: { data: [contact()], error: null },
      update: "throw-string"
    });
    expect(await ensureHqSignedUpTag({ phone: PHONE }, thrown.db as never)).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(
      "hq signed up tag: tag write failed",
      expect.objectContaining({ error: "write string" })
    );

    const eventDown = fakeDb({ phone: { data: [contact()], error: null }, update: "throw" });
    expect(await ensureHqSignedUpTag({ phone: PHONE }, eventDown.db as never)).toBe(0);

    vi.mocked(fireTagChangeEvents).mockRejectedValueOnce("event string");
    const tagged = fakeDb({ phone: { data: [contact()], error: null } });
    expect(await ensureHqSignedUpTag({ phone: PHONE }, tagged.db as never)).toBe(1);
    expect(warnSpy).toHaveBeenCalledWith(
      "hq signed up tag: tag event failed",
      expect.objectContaining({ error: "event string" })
    );

    vi.mocked(fireTagChangeEvents).mockRejectedValueOnce(new Error("event down"));
    const taggedErr = fakeDb({ phone: { data: [contact()], error: null } });
    expect(await ensureHqSignedUpTag({ phone: PHONE }, taggedErr.db as never)).toBe(1);
  });

  it("matches by email alone, and ignores a lookup page that is not an array", async () => {
    const db = fakeDb({
      email: { data: [contact()], error: null },
      key: { data: null, error: null }
    });
    expect(
      await ensureHqSignedUpTag({ email: EMAIL, phone: "5188192" }, db.db as never)
    ).toBe(1);
    expect(db.arms).toEqual(["email", "key"]);
  });

  it("builds its own client when the caller does not pass one", async () => {
    const db = fakeDb({ phone: { data: [contact()], error: null } });
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(db.db as never);
    expect(await ensureHqSignedUpTag({ phone: PHONE })).toBe(1);
    expect(createSupabaseServiceClient).toHaveBeenCalledTimes(1);
    expect(db.updates).toHaveLength(1);
  });

  it("logs client construction failures and still returns zero", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce(new Error("no client"));
    expect(await ensureHqSignedUpTag({ email: EMAIL })).toBe(0);
    vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("no client");
    expect(await ensureHqSignedUpTag({ email: EMAIL })).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(
      "hq signed up tag: unexpected failure",
      expect.objectContaining({ error: "no client" })
    );
  });
});
