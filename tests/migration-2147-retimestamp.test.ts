import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * PR 2 of the tenant VPS execution series: retimestamp the PR #2147
 * migration (scheduled SMS claim business filter).
 *
 * The #2147 migration was stamped 20261028191534, which sorts below the
 * already applied migration 20261028234303 (messenger claim business
 * filter, PR #2150). A stamp below the applied head would fail
 * `supabase db push` after merge, so the file was renamed to a later
 * stamp with its content unchanged. This test pins both halves:
 *
 *   - the renamed file sorts strictly after 20261028234303, and
 *   - its bytes are identical to the original #2147 migration.
 *
 * The original content hash was taken from the file on origin main
 * before the rename (sha256, 2737 bytes). If the SQL ever needs a real
 * change, that is a new migration, not an edit to this hash.
 */

const MIGRATIONS_DIR = join(__dirname, "..", "supabase", "migrations");
const OLD_STAMP = "20261028191534";
const APPLIED_HEAD_STAMP = "20261028234303";
const SUFFIX = "_scheduled_sms_claim_business_filter.sql";
const ORIGINAL_SHA256 =
  "21c444ff88b0aef5230c1ac4ddc40537b552ee5c1b3ae06edc831df5d7f9f8b1";
const ORIGINAL_BYTES = 2737;

function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

function scheduledSmsClaimFile(files: string[]): string {
  const matches = files.filter((f) => f.endsWith(SUFFIX));
  expect(
    matches,
    `expected exactly one ${SUFFIX} migration, found: ${matches.join(", ")}`,
  ).toHaveLength(1);
  return matches[0];
}

describe("PR #2147 migration retimestamp", () => {
  it("the old 20261028191534 filename is gone", () => {
    const files = migrationFiles();
    expect(files).not.toContain(`${OLD_STAMP}${SUFFIX}`);
  });

  it("the renamed file sorts strictly after the applied head 20261028234303", () => {
    const files = migrationFiles();
    const file = scheduledSmsClaimFile(files);
    const stamp = file.split("_")[0];
    expect(stamp > APPLIED_HEAD_STAMP).toBe(true);
    expect(stamp).toMatch(/^\d{14}$/);
    // It must also sort after the messenger migration file itself, not
    // just after its stamp in the abstract.
    expect(file > `${APPLIED_HEAD_STAMP}_messenger_claim_business_filter.sql`).toBe(
      true,
    );
  });

  it("the renamed migration content is byte-identical to the original", () => {
    const files = migrationFiles();
    const file = scheduledSmsClaimFile(files);
    const body = readFileSync(join(MIGRATIONS_DIR, file));
    expect(body.length).toBe(ORIGINAL_BYTES);
    expect(createHash("sha256").update(body).digest("hex")).toBe(
      ORIGINAL_SHA256,
    );
  });

  it("the renamed migration is not empty and still carries its grant", () => {
    const files = migrationFiles();
    const file = scheduledSmsClaimFile(files);
    const body = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    expect(/\S/.test(body)).toBe(true);
    expect(body).toContain("claim_due_scheduled_sms");
    expect(body).toContain(
      "grant execute on function public.claim_due_scheduled_sms(integer, uuid) to service_role",
    );
  });

  it("no duplicate migration version stamps exist", () => {
    const files = migrationFiles();
    const stamps = files.map((f) => f.split("_")[0]);
    expect(new Set(stamps).size).toBe(stamps.length);
  });
});
