import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { byTenantReport, resolveTenant } from "../debug/rekey-email-contacts-to-phone";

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
