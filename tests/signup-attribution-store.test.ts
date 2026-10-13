import { beforeEach, describe, expect, it, vi } from "vitest";

const warnSpy = vi.fn();
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: (...a: unknown[]) => warnSpy(...a), error: vi.fn() }
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import { ensureSignupAttribution } from "@/lib/marketing/signup-attribution-store";
import { SIGNUP_ATTRIBUTION_COOKIE } from "@/lib/marketing/signup-attribution";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const BIZ = "11111111-1111-4111-8111-111111111111";
const LEAD = "1993202861289031";

type Result = { data: unknown; error: { message: string } | null; throw?: unknown };

function cookieHeader(search: string): string {
  const payload = {
    first: {
      at: "2026-10-01T00:00:00.000Z",
      utm_source: "newsletter",
      landing: "/pricing"
    },
    last: {
      at: "2026-10-02T00:00:00.000Z",
      utm_source: "newsletter",
      landing: "/pricing"
    },
    captured_at: "2026-10-01T00:00:00.000Z"
  };
  if (search) {
    const params = new URLSearchParams(search);
    payload.last = {
      at: "2026-10-13T00:00:00.000Z",
      utm_source: params.get("utm_source") ?? "newsletter",
      landing: "/signup"
    } as typeof payload.last;
  }
  return `${SIGNUP_ATTRIBUTION_COOKIE}=${encodeURIComponent(JSON.stringify(payload))}`;
}

function fakeDb(opts: {
  business: Result;
  leads?: Result[];
  updateError?: { message: string } | null;
  throwOnFrom?: unknown;
}) {
  const updates: unknown[] = [];
  const eqs: Array<{ table: string; column: string; value: unknown }> = [];
  let leadCalls = 0;
  const from = (table: string) => {
    if (opts.throwOnFrom) throw opts.throwOnFrom;
    const api: Record<string, unknown> = {};
    const chain = () => api;
    for (const method of ["select", "not", "order", "limit", "is"]) api[method] = chain;
    api.eq = (column: string, value: unknown) => {
      eqs.push({ table, column, value });
      return api;
    };
    api.update = (payload: unknown) => {
      updates.push(payload);
      api.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data: null, error: opts.updateError ?? null }).then(resolve);
      return api;
    };
    api.maybeSingle = async () => {
      if (table === "lead_submissions") {
        const row = opts.leads?.[leadCalls] ?? { data: null, error: null };
        leadCalls += 1;
        if (row.throw) throw row.throw;
        return row;
      }
      return opts.business;
    };
    return api;
  };
  return {
    db: { from },
    updates,
    eqs,
    leadCalls: () => leadCalls
  };
}

beforeEach(() => {
  warnSpy.mockReset();
  vi.mocked(createSupabaseServiceClient).mockReset();
});

describe("ensureSignupAttribution", () => {
  it("returns null when the business cannot be read", async () => {
    const missing = fakeDb({ business: { data: null, error: null } });
    expect(
      await ensureSignupAttribution({ businessId: BIZ, cookieHeader: cookieHeader("") }, missing.db as never)
    ).toBeNull();
    expect(missing.updates).toHaveLength(0);

    const broken = fakeDb({ business: { data: null, error: { message: "read down" } } });
    expect(await ensureSignupAttribution({ businessId: BIZ }, broken.db as never)).toBeNull();
    expect(warnSpy).toHaveBeenCalled();

    const thrown = fakeDb({ business: { data: null, error: null }, throwOnFrom: new Error("client down") });
    expect(await ensureSignupAttribution({ businessId: BIZ }, thrown.db as never)).toBeNull();

    const raw = fakeDb({ business: { data: null, error: null }, throwOnFrom: "client string" });
    expect(await ensureSignupAttribution({ businessId: BIZ }, raw.db as never)).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      "signup attribution: unexpected failure",
      expect.objectContaining({ error: "client string" })
    );
  });

  it("stores the cookie and does nothing when there is no signal at all", async () => {
    const empty = fakeDb({
      business: { data: { signup_attribution: null, phone: null, owner_email: "pending+x@onboarding.local" }, error: null }
    });
    expect(
      await ensureSignupAttribution(
        { businessId: BIZ, email: null, phone: null },
        empty.db as never
      )
    ).toBeNull();
    expect(empty.updates).toHaveLength(0);
    expect(empty.leadCalls()).toBe(0);

    const stored = fakeDb({
      business: {
        data: { signup_attribution: null, phone: "555", owner_email: "owner@example.com" },
        error: null
      }
    });
    const next = await ensureSignupAttribution(
      {
        businessId: BIZ,
        email: "pending+x@onboarding.local",
        phone: "not-a-phone",
        cookieHeader: cookieHeader("")
      },
      stored.db as never
    );
    expect(next?.first.utm_source).toBe("newsletter");
    expect(stored.updates).toHaveLength(1);
    expect(stored.leadCalls()).toBe(1);
    expect(stored.eqs.some((call) => call.column === "email" && call.value === "owner@example.com")).toBe(
      true
    );
  });

  it("matches an HQ Meta lead by email, then by phone, and keeps the first match", async () => {
    const byEmail = fakeDb({
      business: {
        data: { signup_attribution: null, phone: "+16025551234", owner_email: "owner@example.com" },
        error: null
      },
      leads: [{ data: { id: "sub-1", leadgen_id: LEAD }, error: null }]
    });
    const emailHit = await ensureSignupAttribution(
      { businessId: BIZ, email: "Owner@Example.com", cookieHeader: cookieHeader("") },
      byEmail.db as never
    );
    expect(emailHit?.meta_lead).toEqual({
      leadgen_id: LEAD,
      matched_on: "email",
      submission_id: "sub-1"
    });
    expect(byEmail.leadCalls()).toBe(1);

    const byPhone = fakeDb({
      business: {
        data: { signup_attribution: null, phone: "+16025551234", owner_email: null },
        error: null
      },
      leads: [
        { data: null, error: null },
        { data: { id: "sub-2", leadgen_id: LEAD }, error: null }
      ]
    });
    const phoneHit = await ensureSignupAttribution(
      { businessId: BIZ, email: "owner@example.com", phone: "+16025551234" },
      byPhone.db as never
    );
    expect(phoneHit?.meta_lead?.matched_on).toBe("phone");
    expect(byPhone.eqs.some((call) => call.column === "phone_e164" && call.value === "+16025551234")).toBe(
      true
    );

    const ignored = fakeDb({
      business: { data: { signup_attribution: null, phone: null, owner_email: null }, error: null },
      leads: [{ data: { id: "", leadgen_id: "nope" }, error: null }]
    });
    const noLead = await ensureSignupAttribution(
      {
        businessId: BIZ,
        email: "owner@example.com",
        phone: "+16025551234",
        cookieHeader: cookieHeader("")
      },
      ignored.db as never
    );
    expect(noLead?.meta_lead).toBeUndefined();
    expect(ignored.leadCalls()).toBe(2);
  });

  it("still stores the visit when a lead lookup fails, and still returns the value when the write fails", async () => {
    const lookupDown = fakeDb({
      business: {
        data: { signup_attribution: null, phone: "+16025551234", owner_email: "owner@example.com" },
        error: null
      },
      leads: [
        { data: null, error: { message: "email down" } },
        { data: null, error: { message: "phone down" } }
      ]
    });
    const saved = await ensureSignupAttribution(
      { businessId: BIZ, email: "owner@example.com", phone: "+16025551234", cookieHeader: cookieHeader("") },
      lookupDown.db as never
    );
    expect(saved?.first.utm_source).toBe("newsletter");
    expect(saved?.meta_lead).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      "signup attribution: meta lead email lookup failed",
      expect.objectContaining({ error: "email down" })
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "signup attribution: meta lead phone lookup failed",
      expect.objectContaining({ error: "phone down" })
    );

    warnSpy.mockClear();
    const rawLookup = fakeDb({
      business: {
        data: { signup_attribution: null, phone: "+16025551234", owner_email: null },
        error: null
      },
      leads: [{ data: null, error: null, throw: "email string" }, { data: null, error: null, throw: "phone string" }]
    });
    await ensureSignupAttribution(
      { businessId: BIZ, email: "owner@example.com", phone: "+16025551234", cookieHeader: cookieHeader("") },
      rawLookup.db as never
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "signup attribution: meta lead email lookup failed",
      expect.objectContaining({ error: "email string" })
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "signup attribution: meta lead phone lookup failed",
      expect.objectContaining({ error: "phone string" })
    );

    const writeDown = fakeDb({
      business: {
        data: { signup_attribution: { nope: true }, phone: null, owner_email: "owner@example.com" },
        error: null
      },
      updateError: { message: "write down" }
    });
    const returned = await ensureSignupAttribution(
      { businessId: BIZ, email: "not-an-email", cookieHeader: cookieHeader("utm_source=facebook") },
      writeDown.db as never
    );
    expect(returned?.last.utm_source).toBe("facebook");
    expect(warnSpy).toHaveBeenCalledWith(
      "signup attribution: write failed",
      expect.objectContaining({ businessId: BIZ })
    );
  });

  it("does not overwrite first touch, does not requery a known lead, and skips HQ itself", async () => {
    const existing = {
      first: { at: "2026-10-01T00:00:00.000Z", utm_source: "newsletter", landing: "/pricing" },
      last: { at: "2026-10-02T00:00:00.000Z", utm_source: "newsletter", landing: "/pricing" },
      captured_at: "2026-10-01T00:00:00.000Z",
      meta_lead: { leadgen_id: LEAD, matched_on: "email", submission_id: "sub-1" }
    };
    const same = fakeDb({
      business: {
        data: { signup_attribution: existing, phone: "+16025551234", owner_email: "owner@example.com" },
        error: null
      }
    });
    const unchanged = await ensureSignupAttribution(
      { businessId: BIZ, email: "owner@example.com", cookieHeader: cookieHeader("") },
      same.db as never
    );
    expect(unchanged?.first.utm_source).toBe("newsletter");
    expect(same.updates).toHaveLength(0);
    expect(same.leadCalls()).toBe(0);

    const moved = fakeDb({
      business: {
        data: {
          signup_attribution: {
            first: existing.first,
            last: existing.last,
            captured_at: existing.captured_at
          },
          phone: null,
          owner_email: "owner@example.com"
        },
        error: null
      },
      leads: [{ data: { id: "sub-9", leadgen_id: "1234567890" }, error: null }]
    });
    const updated = await ensureSignupAttribution(
      { businessId: BIZ, email: "owner@example.com", cookieHeader: cookieHeader("utm_source=facebook") },
      moved.db as never
    );
    expect(updated?.first.utm_source).toBe("newsletter");
    expect(updated?.last.utm_source).toBe("facebook");
    expect(updated?.meta_lead?.leadgen_id).toBe("1234567890");
    expect(moved.updates).toHaveLength(1);

    const hq = fakeDb({
      business: {
        data: { signup_attribution: null, phone: "+16025551234", owner_email: "owner@example.com" },
        error: null
      }
    });
    await ensureSignupAttribution(
      { businessId: HQ_BUSINESS_ID, email: "owner@example.com", cookieHeader: cookieHeader("") },
      hq.db as never
    );
    expect(hq.leadCalls()).toBe(0);
  });

  it("uses the service client when the caller does not pass one", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    expect(await ensureSignupAttribution({ businessId: BIZ })).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      "signup attribution: unexpected failure",
      expect.objectContaining({ businessId: BIZ })
    );
  });
});
