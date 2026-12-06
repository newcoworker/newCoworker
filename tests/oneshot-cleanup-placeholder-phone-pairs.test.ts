import { describe, expect, it } from "vitest";

import {
  buildBackupPayload,
  findPlaceholderPhonePairs,
  formatReadBack,
  parseCleanupArgs,
  type CleanupContactRow,
  type FoldResult
} from "../scripts/oneshot/cleanup-placeholder-phone-contact-pairs-definition";

/**
 * Fail-first coverage for scripts/oneshot/cleanup-placeholder-phone-contact-pairs.ts.
 * The runner script itself is a thin shell over these pure functions (it does
 * the live Supabase read and the per-pair fold); arg refusal, pair finding,
 * the backup payload, and the read-back text all live here so they are
 * testable without a database. The script is never run with --apply against
 * a real database in tests.
 */

const BIZ = "00000000-0000-0000-0000-000000000001";

function row(over: Partial<CleanupContactRow> & { customer_e164: string }): CleanupContactRow {
  return {
    id: over.id ?? `id-${over.customer_e164}`,
    business_id: over.business_id ?? BIZ,
    customer_e164: over.customer_e164,
    email: "email" in over ? (over.email ?? null) : "jane@example.com",
    created_at: over.created_at ?? "2026-11-21T10:00:00.000Z",
    updated_at: over.updated_at ?? null
  };
}

function placeholder(email = "jane@example.com") {
  return row({ customer_e164: `email:${email}`, email });
}

function phone(number = "+16025551234", email = "jane@example.com") {
  return row({ customer_e164: number, email });
}

describe("parseCleanupArgs", () => {
  it("dry run is the default: no --apply, no writes implied", () => {
    const args = parseCleanupArgs(["--business", BIZ]);
    expect(args).toEqual({ apply: false, businessId: BIZ, backupPath: null });
  });

  it("accepts --apply with --business", () => {
    const args = parseCleanupArgs(["--apply", "--business", BIZ]);
    expect(args.apply).toBe(true);
    expect(args.businessId).toBe(BIZ);
  });

  it("accepts --business=<id> and --backup <path>", () => {
    const args = parseCleanupArgs([
      "--apply",
      `--business=${BIZ}`,
      "--backup",
      "/tmp/pairs.json"
    ]);
    expect(args).toEqual({ apply: true, businessId: BIZ, backupPath: "/tmp/pairs.json" });
  });

  it("refuses --apply without --business", () => {
    expect(() => parseCleanupArgs(["--apply"])).toThrow("--business");
  });

  it("refuses --all, always", () => {
    expect(() => parseCleanupArgs(["--apply", "--all"])).toThrow("--all");
    expect(() => parseCleanupArgs(["--all"])).toThrow("--all");
    expect(() => parseCleanupArgs(["--business", "all"])).toThrow("--all");
  });

  it("refuses a missing or malformed --business value", () => {
    expect(() => parseCleanupArgs(["--apply", "--business"])).toThrow("--business");
    expect(() => parseCleanupArgs(["--business", "not-a-uuid"])).toThrow("--business");
  });

  it("refuses unknown options", () => {
    expect(() => parseCleanupArgs(["--business", BIZ, "--force"])).toThrow("Unknown option");
  });
});

describe("findPlaceholderPhonePairs", () => {
  it("pairs one placeholder with one phone-keyed contact sharing the email", () => {
    const { pairs, skipped } = findPlaceholderPhonePairs([placeholder(), phone()]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.email).toBe("jane@example.com");
    expect(pairs[0]?.placeholder.customer_e164).toBe("email:jane@example.com");
    expect(pairs[0]?.phone.customer_e164).toBe("+16025551234");
    expect(skipped).toHaveLength(0);
  });

  it("matches emails case-insensitively", () => {
    const { pairs } = findPlaceholderPhonePairs([
      placeholder("Jane@Example.com"),
      phone("+16025551234", "jane@example.com")
    ]);
    expect(pairs).toHaveLength(1);
  });

  it("skips a placeholder with no phone-keyed contact", () => {
    const { pairs, skipped } = findPlaceholderPhonePairs([placeholder()]);
    expect(pairs).toHaveLength(0);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.reason).toMatch(/no phone/i);
  });

  it("skips a placeholder shared by two phones (ambiguous, needs owner review)", () => {
    const { pairs, skipped } = findPlaceholderPhonePairs([
      placeholder(),
      phone("+16025551234"),
      phone("+17025550000")
    ]);
    expect(pairs).toHaveLength(0);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.reason).toMatch(/multiple phones/i);
  });

  it("skips a group with two placeholders for one phone", () => {
    const { pairs, skipped } = findPlaceholderPhonePairs([
      placeholder(),
      row({ id: "ph-2", customer_e164: "email:jane@example.com" }),
      phone()
    ]);
    expect(pairs).toHaveLength(0);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.reason).toMatch(/multiple placeholders/i);
  });

  it("ignores phone-only groups and contacts without an email", () => {
    const { pairs, skipped } = findPlaceholderPhonePairs([
      phone("+15550001111", "a@example.com"),
      phone("+16025551234", "a@example.com"),
      row({ customer_e164: "+17025550000", email: null })
    ]);
    expect(pairs).toHaveLength(0);
    expect(skipped).toHaveLength(0);
  });

  it("finds several pairs across different emails", () => {
    const { pairs } = findPlaceholderPhonePairs([
      placeholder("jane@example.com"),
      phone("+16025551234", "jane@example.com"),
      placeholder("bob@example.com"),
      phone("+17025550000", "bob@example.com")
    ]);
    expect(pairs).toHaveLength(2);
  });
});

describe("buildBackupPayload", () => {
  it("records the business, the pairs, and both rows of each pair", () => {
    const { pairs } = findPlaceholderPhonePairs([placeholder(), phone()]);
    const payload = buildBackupPayload(BIZ, pairs, "2026-11-23T02:00:00.000Z");
    expect(payload.business_id).toBe(BIZ);
    expect(payload.generated_at).toBe("2026-11-23T02:00:00.000Z");
    expect(payload.pairs).toHaveLength(1);
    expect(payload.pairs[0]?.email).toBe("jane@example.com");
    expect(payload.pairs[0]?.placeholder.customer_e164).toBe("email:jane@example.com");
    expect(payload.pairs[0]?.phone.customer_e164).toBe("+16025551234");
    expect(JSON.parse(JSON.stringify(payload))).toEqual(payload);
  });
});

describe("formatReadBack", () => {
  it("prints counts plus a sample of what changed", () => {
    const results: FoldResult[] = [
      {
        email: "jane@example.com",
        placeholderKey: "email:jane@example.com",
        placeholderId: "ph-1",
        phoneKey: "+16025551234",
        phoneId: "pn-1",
        status: "folded"
      },
      {
        email: "bob@example.com",
        placeholderKey: "email:bob@example.com",
        placeholderId: "ph-2",
        phoneKey: "+17025550000",
        phoneId: "pn-2",
        status: "already_gone"
      },
      {
        email: "amy@example.com",
        placeholderKey: "email:amy@example.com",
        placeholderId: "ph-3",
        phoneKey: "+18025550000",
        phoneId: "pn-3",
        status: "failed",
        detail: "boom"
      }
    ];
    const text = formatReadBack(results);
    expect(text).toContain("folded: 1");
    expect(text).toContain("already gone: 1");
    expect(text).toContain("failed: 1");
    expect(text).toContain("email:jane@example.com");
    expect(text).toContain("+16025551234");
    expect(text).toContain("already gone");
    expect(text).toContain("boom");
  });

  it("says so when nothing changed", () => {
    expect(formatReadBack([])).toContain("folded: 0");
  });
});
