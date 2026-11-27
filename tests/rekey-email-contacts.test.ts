import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { byTenantReport, loadExistingPhoneKeys, main, resolveTenant } from "../debug/rekey-email-contacts-to-phone";

/**
 * main() builds its client with createClient, so the apply-guard tests
 * below drive it through a fake client. The resolveTenant/byTenantReport
 * tests above pass their own fake db directly and never call createClient.
 */
const { fakeDbHolder } = vi.hoisted(() => ({
  fakeDbHolder: { db: null as unknown }
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => fakeDbHolder.db
}));

/**
 * Coverage for the rekey script's tenant lookup
 * (debug/rekey-email-contacts-to-phone.ts).
 *
 * The lookup resolves a --tenant argument (a business UUID or a business
 * name) to exactly one business. A name is dangerous input for a PostgREST
 * ilike pattern: `%` and `_` are LIKE wildcards (escaped by
 * emailIlikePattern), and `*` is translated to `%` by PostgREST while
 * parsing the pattern, before SQL ever sees it, so it CANNOT be escaped
 * (see the isEmailKeyAddress comment in contact_key.ts, which refuses `*`
 * in email keys for exactly this reason). A business NAME, unlike an email
 * address, can contain `*`, so the lookup must not trust ilike for the
 * exact-name step.
 *
 * The mock below simulates PostgREST ilike faithfully, including the `*`
 * to `%` translation, so the `*` tests genuinely fail on the old code
 * (which ilike-matched the exact name) and pass on the fixed code (which
 * exact-matches the name with .eq).
 */

type BusinessRow = { id: string; name: string };

/** SQL LIKE match with PostgREST's `*` to `%` translation applied first. */
function postgrestIlikeMatch(value: string, pattern: string): boolean {
  const translated = pattern.replace(/\*/g, "%");
  let re = "^";
  for (let i = 0; i < translated.length; i++) {
    const ch = translated[i]!;
    if (ch === "%") re += ".*";
    else if (ch === "_") re += ".";
    else if (ch === "\\" && i + 1 < translated.length) {
      re += translated[i + 1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i++;
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re, "i").test(value);
}

/** Minimal Supabase client over an in-memory businesses table. */
function makeDb(businesses: BusinessRow[]): SupabaseClient {
  return {
    from(table: string) {
      if (table !== "businesses") throw new Error(`unexpected table ${table}`);
      let rows = [...businesses];
      const builder: Record<string, unknown> = {
        select() {
          return builder;
        },
        eq(col: string, value: string) {
          rows = rows.filter((r) => (r as Record<string, string>)[col] === value);
          return builder;
        },
        ilike(col: string, pattern: string) {
          rows = rows.filter((r) =>
            postgrestIlikeMatch((r as Record<string, string>)[col]!, pattern)
          );
          return builder;
        },
        async maybeSingle() {
          return { data: rows[0] ?? null, error: null };
        },
        then(resolve: (v: unknown) => void, reject: (e: unknown) => void) {
          return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
        }
      };
      return builder;
    }
  } as unknown as SupabaseClient;
}

const ESCAPE_GYM: BusinessRow = { id: "11111111-1111-1111-1111-111111111111", name: "Zq_Escape Gym" };
const X_ESCAPE_GYM: BusinessRow = { id: "22222222-2222-2222-2222-222222222222", name: "ZqXEscape Gym" };
const PCT_ESCAPE_GYM: BusinessRow = { id: "33333333-3333-3333-3333-333333333333", name: "Zq%Escape Gym" };
const STAR_ESCAPE_GYM: BusinessRow = { id: "44444444-4444-4444-4444-444444444444", name: "Zq*Escape Gym" };
const BA_FITNESS: BusinessRow = { id: "55555555-5555-5555-5555-555555555555", name: "BA Fitness" };

let exitSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // resolveTenant calls fail(), which is console.error + process.exit.
  // Turn the exit into a thrown error so the failure is assertable.
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as never);
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  exitSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("resolveTenant", () => {
  it("resolves a UUID to the business", async () => {
    const db = makeDb([BA_FITNESS]);
    await expect(resolveTenant(db, BA_FITNESS.id)).resolves.toEqual({
      id: BA_FITNESS.id,
      name: "BA Fitness"
    });
  });

  it("resolves an exact business name", async () => {
    const db = makeDb([BA_FITNESS]);
    await expect(resolveTenant(db, "BA Fitness")).resolves.toEqual({
      id: BA_FITNESS.id,
      name: "BA Fitness"
    });
  });

  it("still resolves a name typed in the wrong case, via the fuzzy fallback", async () => {
    const db = makeDb([BA_FITNESS]);
    await expect(resolveTenant(db, "ba fitness")).resolves.toEqual({
      id: BA_FITNESS.id,
      name: "BA Fitness"
    });
  });

  it("a literal underscore matches literally, not as a wildcard", async () => {
    const db = makeDb([ESCAPE_GYM, X_ESCAPE_GYM]);
    await expect(resolveTenant(db, "Zq_Escape Gym")).resolves.toEqual({
      id: ESCAPE_GYM.id,
      name: "Zq_Escape Gym"
    });
  });

  it("a literal percent matches literally, not as a wildcard", async () => {
    const db = makeDb([PCT_ESCAPE_GYM, X_ESCAPE_GYM]);
    await expect(resolveTenant(db, "Zq%Escape Gym")).resolves.toEqual({
      id: PCT_ESCAPE_GYM.id,
      name: "Zq%Escape Gym"
    });
  });

  it("a literal asterisk matches literally, not as a wildcard", async () => {
    // FAILS on the old code: the exact step ilike-matched "Zq*Escape Gym",
    // PostgREST translated `*` to `%`, and the pattern matched BOTH
    // businesses, so the lookup exited with "expected exactly one".
    const db = makeDb([STAR_ESCAPE_GYM, X_ESCAPE_GYM]);
    await expect(resolveTenant(db, "Zq*Escape Gym")).resolves.toEqual({
      id: STAR_ESCAPE_GYM.id,
      name: "Zq*Escape Gym"
    });
  });

  it("never returns a different tenant for a starred name that does not exist", async () => {
    // FAILS on the old code: the exact step ilike-matched "Zq*Escape Gym",
    // PostgREST translated `*` to `%`, and the pattern matched the one
    // business "ZqXEscape Gym", so the script would have rekeyed the WRONG
    // tenant's contacts. The lookup must fail instead.
    const db = makeDb([X_ESCAPE_GYM]);
    await expect(resolveTenant(db, "Zq*Escape Gym")).rejects.toThrow("process.exit(2)");
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Zq*Escape Gym"));
  });

  it("a starred name typed in the wrong case fails loudly instead of wildcard-matching", async () => {
    // The exact step is case-sensitive (.eq), and the fuzzy fallback cannot
    // run for a name containing `*` because PostgREST would translate it to
    // `%`. Fail closed with a message telling the operator to use the exact
    // name or the business UUID.
    const db = makeDb([STAR_ESCAPE_GYM]);
    await expect(resolveTenant(db, "zq*escape gym")).rejects.toThrow("process.exit(2)");
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("cannot be used in a pattern match")
    );
  });
});

describe("byTenantReport", () => {
  const BIZ_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const BIZ_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const PHONE_1 = "+16025551001";
  const PHONE_2 = "+16025551002";
  const PHONE_3 = "+16025551003";

  it("counts candidates, do-not-contact rows, and predicted merges per tenant", () => {
    const rows = [
      { business_id: BIZ_A, phone: PHONE_1, do_not_contact: true },
      { business_id: BIZ_A, phone: PHONE_2, do_not_contact: false },
      { business_id: BIZ_B, phone: PHONE_3, do_not_contact: null }
    ];
    // PHONE_1 already exists as a phone-keyed contact in BIZ_A, so that
    // candidate would merge instead of promoting in place.
    const existing = new Set([`${BIZ_A}:${PHONE_1}`]);
    expect(byTenantReport(rows, existing)).toEqual([
      { business_id: BIZ_A, count: 2, doNotContact: 1, predictedMerge: 1 },
      { business_id: BIZ_B, count: 1, doNotContact: 0, predictedMerge: 0 }
    ]);
  });

  it("two candidates sharing one phone in a business: the second is a predicted merge", () => {
    // At apply time the first promotes in place and the second folds into
    // it, so the dry run must predict one merge even though no phone-keyed
    // contact exists yet.
    const rows = [
      { business_id: BIZ_A, phone: PHONE_1, do_not_contact: false },
      { business_id: BIZ_A, phone: PHONE_1, do_not_contact: true }
    ];
    expect(byTenantReport(rows, new Set())).toEqual([
      { business_id: BIZ_A, count: 2, doNotContact: 1, predictedMerge: 1 }
    ]);
  });

  it("the same phone in a different business is not a merge", () => {
    const rows = [
      { business_id: BIZ_A, phone: PHONE_1, do_not_contact: false },
      { business_id: BIZ_B, phone: PHONE_1, do_not_contact: false }
    ];
    expect(byTenantReport(rows, new Set())).toEqual([
      { business_id: BIZ_A, count: 1, doNotContact: 0, predictedMerge: 0 },
      { business_id: BIZ_B, count: 1, doNotContact: 0, predictedMerge: 0 }
    ]);
  });

  it("an existing phone key in another business does not merge this one", () => {
    const rows = [{ business_id: BIZ_A, phone: PHONE_1, do_not_contact: false }];
    const existing = new Set([`${BIZ_B}:${PHONE_1}`]);
    expect(byTenantReport(rows, existing)).toEqual([
      { business_id: BIZ_A, count: 1, doNotContact: 0, predictedMerge: 0 }
    ]);
  });

  it("sorts by candidate count descending and returns an empty array for no rows", () => {
    const rows = [
      { business_id: BIZ_B, phone: PHONE_3, do_not_contact: false },
      { business_id: BIZ_A, phone: PHONE_1, do_not_contact: false },
      { business_id: BIZ_A, phone: PHONE_2, do_not_contact: false }
    ];
    expect(byTenantReport(rows, new Set())).toEqual([
      { business_id: BIZ_A, count: 2, doNotContact: 0, predictedMerge: 0 },
      { business_id: BIZ_B, count: 1, doNotContact: 0, predictedMerge: 0 }
    ]);
    expect(byTenantReport([], new Set())).toEqual([]);
  });
});

describe("module import leaves .env credentials unset", () => {
  it("importing the module does not reload credentials the unit setup stripped", async () => {
    // tests/setup-env.ts deletes the live credentials so no unit test can
    // reach a real service. The rekey module used to call loadEnv() at
    // module scope, which re-read the repo .env on import and put them
    // right back. Prove the import leaves them unset: a fresh .env in a
    // temp cwd is the trap, and a fresh module registry re-runs the
    // module-scope code against it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rekey-env-"));
    try {
      fs.writeFileSync(
        path.join(dir, ".env"),
        "SUPABASE_SERVICE_ROLE_KEY=test-key-from-dotenv\n" +
          "NEXT_PUBLIC_SUPABASE_URL=https://example.supabase.co\n"
      );
      const prevCwd = process.cwd();
      process.chdir(dir);
      try {
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        delete process.env.SUPABASE_URL;
        vi.resetModules();
        await import("../debug/rekey-email-contacts-to-phone");
        expect(process.env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
        expect(process.env.NEXT_PUBLIC_SUPABASE_URL).toBeUndefined();
        expect(process.env.SUPABASE_URL).toBeUndefined();
      } finally {
        process.chdir(prevCwd);
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        delete process.env.SUPABASE_URL;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("loadExistingPhoneKeys", () => {
  type ContactRow = { business_id: string; customer_e164: string };

  /**
   * Minimal Supabase client over an in-memory contacts table, with
   * PostgREST's 1000-row response cap simulated faithfully: a single
   * response never carries more than 1000 rows, however wide the
   * requested range is.
   */
  function makeContactsDb(rows: ContactRow[]): {
    db: SupabaseClient;
    rangeCalls: () => number;
    orders: () => Array<{ column: string; ascending: boolean }>;
  } {
    let rangeCalls = 0;
    const orders: Array<{ column: string; ascending: boolean }> = [];
    const db = {
      from(table: string) {
        if (table !== "contacts") throw new Error(`unexpected table ${table}`);
        let filtered = [...rows];
        let rangeStart = 0;
        let rangeEnd = Number.POSITIVE_INFINITY;
        const builder: Record<string, unknown> = {
          select() {
            return builder;
          },
          in(col: string, values: string[]) {
            filtered = filtered.filter((r) => values.includes((r as Record<string, string>)[col]!));
            return builder;
          },
          eq(col: string, value: string) {
            filtered = filtered.filter((r) => (r as Record<string, string>)[col] === value);
            return builder;
          },
          order(col: string, opts?: { ascending?: boolean }) {
            orders.push({ column: col, ascending: opts?.ascending ?? true });
            return builder;
          },
          range(from: number, to: number) {
            rangeCalls += 1;
            rangeStart = from;
            rangeEnd = to;
            return builder;
          },
          then(resolve: (v: unknown) => void, reject: (e: unknown) => void) {
            // Apply the requested order before slicing, as Postgres does:
            // without an order the rows come back in insertion order, and
            // a range page can then skip or repeat rows across requests.
            const sorted = [...filtered].sort((a, b) => {
              for (const { column, ascending } of orders) {
                const av = (a as Record<string, string>)[column]!;
                const bv = (b as Record<string, string>)[column]!;
                if (av !== bv) return ascending ? (av < bv ? -1 : 1) : av < bv ? 1 : -1;
              }
              return 0;
            });
            const page = sorted.slice(rangeStart, rangeEnd + 1).slice(0, 1000);
            return Promise.resolve({ data: page, error: null }).then(resolve, reject);
          }
        };
        return builder;
      }
    } as unknown as SupabaseClient;
    return { db, rangeCalls: () => rangeCalls, orders: () => [...orders] };
  }

  function candidate(phone: string, businessId: string) {
    return {
      id: `id-${businessId.slice(0, 8)}-${phone.slice(-4)}`,
      business_id: businessId,
      customer_e164: `email:${phone}@example.com`,
      email: `${phone}@example.com`,
      display_name: null,
      alias_e164s: [phone],
      do_not_contact: false,
      phone
    };
  }

  const BIZ_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const BIZ_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const BIZ_C = "cccccccc-cccc-cccc-cccc-cccccccccccc";

  function phones(n: number): string[] {
    return Array.from({ length: n }, (_, i) => `+1602555${String(1000 + i).padStart(4, "0")}`);
  }

  it("paginates past PostgREST's 1000-row cap without --tenant", async () => {
    // FAILS on the old code: one unpaged select per 500-phone chunk, so
    // the 1500 matching rows (500 phones in each of 3 businesses) come
    // back truncated to 1000 and predictedMerge is silently undercounted.
    const ps = phones(500);
    const rows: ContactRow[] = [];
    for (const biz of [BIZ_A, BIZ_B, BIZ_C]) {
      for (const phone of ps) rows.push({ business_id: biz, customer_e164: phone });
    }
    const { db, rangeCalls } = makeContactsDb(rows);
    const keys = await loadExistingPhoneKeys(db, null, ps.map((phone) => candidate(phone, BIZ_A)));
    expect(keys.size).toBe(1500);
    expect(keys.has(`${BIZ_C}:${ps[499]!}`)).toBe(true);
    expect(rangeCalls()).toBeGreaterThan(1);
  });

  it("stops after a full final page", async () => {
    // Exactly 1000 matching rows: the first page is full, the second
    // comes back empty, and the scan terminates with all 1000 keys.
    const ps = phones(500);
    const rows: ContactRow[] = [];
    for (const biz of [BIZ_A, BIZ_B]) {
      for (const phone of ps) rows.push({ business_id: biz, customer_e164: phone });
    }
    const { db, rangeCalls } = makeContactsDb(rows);
    const keys = await loadExistingPhoneKeys(db, null, ps.map((phone) => candidate(phone, BIZ_A)));
    expect(keys.size).toBe(1000);
    expect(rangeCalls()).toBe(2);
  });

  it("a small result set needs one short page", async () => {
    const ps = phones(3);
    const rows: ContactRow[] = ps.map((phone) => ({ business_id: BIZ_A, customer_e164: phone }));
    const { db, rangeCalls } = makeContactsDb(rows);
    const keys = await loadExistingPhoneKeys(db, null, ps.map((phone) => candidate(phone, BIZ_A)));
    expect(keys).toEqual(new Set(ps.map((phone) => `${BIZ_A}:${phone}`)));
    expect(rangeCalls()).toBe(1);
  });

  it("still scopes to one tenant when --tenant is passed", async () => {
    const ps = phones(500);
    const rows: ContactRow[] = [];
    for (const biz of [BIZ_A, BIZ_B]) {
      for (const phone of ps) rows.push({ business_id: biz, customer_e164: phone });
    }
    const { db } = makeContactsDb(rows);
    const keys = await loadExistingPhoneKeys(db, BIZ_A, ps.map((phone) => candidate(phone, BIZ_A)));
    expect(keys.size).toBe(500);
    expect([...keys].every((key) => key.startsWith(`${BIZ_A}:`))).toBe(true);
  });

  it("orders by business then phone so pages cannot skip or repeat rows", async () => {
    // FAILS on the un-ordered scan: Postgres does not guarantee row order
    // without ORDER BY, so offset pages can skip or repeat rows across
    // requests. (business_id, customer_e164) is unique per contact, so
    // ordering by both is a total order.
    const ps = phones(3);
    const rows: ContactRow[] = ps.map((phone) => ({ business_id: BIZ_A, customer_e164: phone }));
    const { db, orders } = makeContactsDb(rows);
    await loadExistingPhoneKeys(db, null, ps.map((phone) => candidate(phone, BIZ_A)));
    expect(orders()).toEqual([
      { column: "business_id", ascending: true },
      { column: "customer_e164", ascending: true }
    ]);
  });
});

/**
 * The --apply pre-write guards, driven through main() end to end against a
 * fake Supabase client that records every rpc call, so a test can assert a
 * refused --apply performed no writes.
 *
 * A candidate is an email-keyed contact with a dialable phone alias. It is
 * a predicted merge when a phone-keyed contact with its phone already
 * exists in the same business.
 */
type RekeyCandidateRow = {
  id: string;
  business_id: string;
  customer_e164: string;
  email: string | null;
  display_name: string | null;
  alias_e164s: string[] | null;
  do_not_contact: boolean | null;
};

type PhoneKeyRow = { business_id: string; customer_e164: string };

function makeMainDb(opts: {
  businesses: BusinessRow[];
  candidates: RekeyCandidateRow[];
  phoneKeys: PhoneKeyRow[];
}): { db: SupabaseClient; rpcCalls: Array<{ name: string; args: Record<string, string> }> } {
  const rpcCalls: Array<{ name: string; args: Record<string, string> }> = [];

  function contactsBuilder() {
    let likePattern: string | null = null;
    let inValues: string[] | null = null;
    const eqFilters: Array<[string, string]> = [];
    let gtId: string | null = null;
    let limitN: number | null = null;
    // loadExistingPhoneKeys pages with .range() past PostgREST's 1000-row
    // cap; the candidate scan never calls it, so the default is the whole
    // filtered set.
    let rangeStart = 0;
    let rangeEnd = Number.POSITIVE_INFINITY;
    const builder: Record<string, unknown> = {
      select() {
        return builder;
      },
      like(_col: string, pattern: string) {
        likePattern = pattern;
        return builder;
      },
      in(_col: string, values: string[]) {
        inValues = values;
        return builder;
      },
      eq(col: string, value: string) {
        eqFilters.push([col, value]);
        return builder;
      },
      gt(_col: string, value: string) {
        gtId = value;
        return builder;
      },
      order() {
        return builder;
      },
      limit(n: number) {
        limitN = n;
        return builder;
      },
      range(from: number, to: number) {
        rangeStart = from;
        rangeEnd = to;
        return builder;
      },
      then(resolve: (v: unknown) => void, reject: (e: unknown) => void) {
        let data: unknown[];
        if (likePattern !== null) {
          // Candidate scan: email-keyed contacts, ordered by id, paged.
          const prefix = likePattern.replace(/%$/, "");
          let rows = opts.candidates.filter((r) => r.customer_e164.startsWith(prefix));
          for (const [col, v] of eqFilters) {
            rows = rows.filter((r) => String((r as unknown as Record<string, unknown>)[col]) === v);
          }
          if (gtId) rows = rows.filter((r) => r.id > gtId!);
          rows = [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
          if (limitN !== null) rows = rows.slice(0, limitN);
          data = rows;
        } else {
          // Phone-key scan: existing phone-keyed contacts for these phones.
          let rows = [...opts.phoneKeys];
          if (inValues) rows = rows.filter((r) => inValues!.includes(r.customer_e164));
          for (const [col, v] of eqFilters) {
            rows = rows.filter((r) => String((r as unknown as Record<string, unknown>)[col]) === v);
          }
          data = rows;
        }
        return Promise.resolve({ data: data.slice(rangeStart, rangeEnd + 1), error: null }).then(
          resolve,
          reject
        );
      }
    };
    return builder;
  }

  const db = {
    from(table: string) {
      if (table === "businesses") return makeDb(opts.businesses).from(table);
      if (table === "contacts") return contactsBuilder();
      throw new Error(`unexpected table ${table}`);
    },
    async rpc(name: string, args: Record<string, string>) {
      rpcCalls.push({ name, args });
      const candidate = opts.candidates.find((c) => c.customer_e164 === args.p_email_key);
      const existing = opts.phoneKeys.find(
        (k) => k.business_id === args.p_business_id && k.customer_e164 === args.p_phone
      );
      // A merge folds into the existing phone-keyed contact; otherwise the
      // candidate promotes in place.
      const survivorId = existing ? `phone-contact-for-${args.p_phone}` : candidate?.id;
      return { data: [{ id: survivorId, customer_e164: args.p_phone }], error: null };
    }
  };
  return { db: db as unknown as SupabaseClient, rpcCalls };
}

describe("apply guards", () => {
  const BIZ_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const PHONE_1 = "+16025551001";
  const PHONE_2 = "+16025551002";

  const candidate = (id: string, email: string, phone: string): RekeyCandidateRow => ({
    id,
    business_id: BIZ_A,
    customer_e164: `email:${email}`,
    email,
    display_name: null,
    alias_e164s: [phone],
    do_not_contact: false
  });

  let logSpy: ReturnType<typeof vi.spyOn>;
  let savedArgv: string[];
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    savedArgv = process.argv;
    // Full snapshot, not just the two Supabase variables: main() used to
    // re-read the repo .env and write back every credential
    // tests/setup-env.ts stripped, and the old two-variable restore let
    // those live secrets stay in the test worker (Bugbot mQDo).
    savedEnv = { ...process.env };
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
  });

  afterEach(() => {
    logSpy.mockRestore();
    process.argv = savedArgv;
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  function runMain(flags: string[]): Promise<void> {
    process.argv = ["node", "rekey-email-contacts-to-phone.ts", ...flags];
    // main() takes an injectable env loader: the unit suite passes a
    // no-op so main() can never re-read the repo .env and put back the
    // live credentials tests/setup-env.ts stripped (Bugbot mQDo).
    return main(() => {});
  }

  it("refuses --apply when the prediction shows merges, with no writes", async () => {
    // FAILS on the old code: there is no guard, so main() proceeds to the
    // write loop and calls the promote rpc.
    const { db, rpcCalls } = makeMainDb({
      businesses: [{ id: BIZ_A, name: "Biz A" }],
      candidates: [candidate("c1", "alice@example.com", PHONE_1)],
      phoneKeys: [{ business_id: BIZ_A, customer_e164: PHONE_1 }]
    });
    fakeDbHolder.db = db;
    await expect(runMain(["--tenant", BIZ_A, "--apply"])).rejects.toThrow("process.exit(1)");
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("merge"));
    expect(rpcCalls).toHaveLength(0);
  });

  it("--allow-merge proceeds when merges are predicted", async () => {
    const { db, rpcCalls } = makeMainDb({
      businesses: [{ id: BIZ_A, name: "Biz A" }],
      candidates: [candidate("c1", "alice@example.com", PHONE_1)],
      phoneKeys: [{ business_id: BIZ_A, customer_e164: PHONE_1 }]
    });
    fakeDbHolder.db = db;
    await runMain(["--tenant", BIZ_A, "--apply", "--allow-merge"]);
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]!.name).toBe("promote_email_contact_to_phone");
  });

  it("an --expect mismatch aborts --apply with no writes", async () => {
    // FAILS on the old code: there is no --expect, so main() proceeds to
    // the write loop and calls the promote rpc twice.
    const { db, rpcCalls } = makeMainDb({
      businesses: [{ id: BIZ_A, name: "Biz A" }],
      candidates: [
        candidate("c1", "alice@example.com", PHONE_1),
        candidate("c2", "bob@example.com", PHONE_2)
      ],
      phoneKeys: []
    });
    fakeDbHolder.db = db;
    await expect(runMain(["--tenant", BIZ_A, "--apply", "--expect", "3"])).rejects.toThrow(
      "process.exit(1)"
    );
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("--expect 3"));
    expect(rpcCalls).toHaveLength(0);
  });

  it("a matching --expect proceeds", async () => {
    const { db, rpcCalls } = makeMainDb({
      businesses: [{ id: BIZ_A, name: "Biz A" }],
      candidates: [
        candidate("c1", "alice@example.com", PHONE_1),
        candidate("c2", "bob@example.com", PHONE_2)
      ],
      phoneKeys: []
    });
    fakeDbHolder.db = db;
    await runMain(["--tenant", BIZ_A, "--apply", "--expect", "2"]);
    expect(rpcCalls).toHaveLength(2);
  });

  it("a valueless --expect is a usage error, with no writes", async () => {
    // FAILS on the old code: arg("expect") returns null when the next word
    // is missing, so expect stays null, the guard is skipped, and main()
    // proceeds to the write loop and calls the promote rpc twice.
    const { db, rpcCalls } = makeMainDb({
      businesses: [{ id: BIZ_A, name: "Biz A" }],
      candidates: [
        candidate("c1", "alice@example.com", PHONE_1),
        candidate("c2", "bob@example.com", PHONE_2)
      ],
      phoneKeys: []
    });
    fakeDbHolder.db = db;
    await expect(runMain(["--tenant", BIZ_A, "--apply", "--expect"])).rejects.toThrow(
      "process.exit(2)"
    );
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("--expect"));
    expect(rpcCalls).toHaveLength(0);
  });

  it("--expect followed by another flag is a usage error, with no writes", async () => {
    // FAILS on the old code: arg("expect") returns null when the next word
    // starts with "--", so expect stays null, the guard is skipped, and
    // main() proceeds to the write loop and calls the promote rpc twice.
    const { db, rpcCalls } = makeMainDb({
      businesses: [{ id: BIZ_A, name: "Biz A" }],
      candidates: [
        candidate("c1", "alice@example.com", PHONE_1),
        candidate("c2", "bob@example.com", PHONE_2)
      ],
      phoneKeys: []
    });
    fakeDbHolder.db = db;
    await expect(runMain(["--tenant", BIZ_A, "--expect", "--apply"])).rejects.toThrow(
      "process.exit(2)"
    );
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("--expect"));
    expect(rpcCalls).toHaveLength(0);
  });

  it("--expect=abc is a usage error, with no writes", async () => {
    // FAILS on the old code: arg("expect") looks for the exact token
    // "--expect" and never sees "--expect=abc", so expect stays null, the
    // guard is skipped, and main() proceeds to the write loop and calls
    // the promote rpc twice.
    const { db, rpcCalls } = makeMainDb({
      businesses: [{ id: BIZ_A, name: "Biz A" }],
      candidates: [
        candidate("c1", "alice@example.com", PHONE_1),
        candidate("c2", "bob@example.com", PHONE_2)
      ],
      phoneKeys: []
    });
    fakeDbHolder.db = db;
    await expect(runMain(["--tenant", BIZ_A, "--apply", "--expect=abc"])).rejects.toThrow(
      "process.exit(2)"
    );
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("--expect"));
    expect(rpcCalls).toHaveLength(0);
  });

  it("--expect=2 proceeds with 2 contacts", async () => {
    // Pin: the equals form is accepted and the count guard holds, so the
    // write loop runs. Passes on the old code too, for the wrong reason:
    // the old arg() never sees "--expect=2", so expect stays null and the
    // guard is skipped entirely.
    const { db, rpcCalls } = makeMainDb({
      businesses: [{ id: BIZ_A, name: "Biz A" }],
      candidates: [
        candidate("c1", "alice@example.com", PHONE_1),
        candidate("c2", "bob@example.com", PHONE_2)
      ],
      phoneKeys: []
    });
    fakeDbHolder.db = db;
    await runMain(["--tenant", BIZ_A, "--apply", "--expect=2"]);
    expect(rpcCalls).toHaveLength(2);
  });

  it("--expect=3 refuses when there are 2 candidates, with no writes", async () => {
    // FAILS on the old code: arg("expect") never sees "--expect=3", so
    // expect stays null, the guard is skipped, and main() proceeds to the
    // write loop and calls the promote rpc twice.
    const { db, rpcCalls } = makeMainDb({
      businesses: [{ id: BIZ_A, name: "Biz A" }],
      candidates: [
        candidate("c1", "alice@example.com", PHONE_1),
        candidate("c2", "bob@example.com", PHONE_2)
      ],
      phoneKeys: []
    });
    fakeDbHolder.db = db;
    await expect(runMain(["--tenant", BIZ_A, "--apply", "--expect=3"])).rejects.toThrow(
      "process.exit(1)"
    );
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("--expect 3"));
    expect(rpcCalls).toHaveLength(0);
  });

  it("main() does not reload credentials the unit setup stripped", async () => {
    // FAILS on the old code (Bugbot mQDo): main() called the real
    // loadEnv(), which re-read the repo .env and wrote back every
    // credential tests/setup-env.ts stripped. A fresh .env in a temp cwd
    // is the trap: loadEnv() looks at cwd first, so the sentinel lands
    // in process.env if main() reads it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rekey-env-main-"));
    try {
      fs.writeFileSync(
        path.join(dir, ".env"),
        "RESEND_API_KEY=sentinel-from-dotenv\n" +
          "NEXT_PUBLIC_SUPABASE_URL=https://example.supabase.co\n" +
          "SUPABASE_SERVICE_ROLE_KEY=test-service-role-key\n"
      );
      const prevCwd = process.cwd();
      process.chdir(dir);
      try {
        delete process.env.RESEND_API_KEY;
        const { db } = makeMainDb({
          businesses: [{ id: BIZ_A, name: "Biz A" }],
          candidates: [],
          phoneKeys: []
        });
        fakeDbHolder.db = db;
        await runMain(["--tenant", BIZ_A, "--dry-run"]);
        expect(process.env.RESEND_API_KEY).toBeUndefined();
      } finally {
        process.chdir(prevCwd);
        delete process.env.RESEND_API_KEY;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
