import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { byTenantReport, loadExistingPhoneKeys, resolveTenant } from "../debug/rekey-email-contacts-to-phone";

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
