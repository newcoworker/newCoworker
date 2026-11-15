/**
 * Pins the platform timezone columns. The migration is safe to apply on
 * its own: every new column is nullable, and the file inserts no rows.
 * contacts is residency-moved, so the box schema has to carry the same
 * columns and the same source check or a later contact write wedges replay.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const MIGRATIONS = join(ROOT, "supabase", "migrations");

/** Stored provenance on contacts.timezone_source. Not the runtime order. */
const STORED_TIMEZONE_SOURCES = [
  "owner",
  "contact_said",
  "address",
  "area_code",
  "location",
  "import"
] as const;

function timezoneMigration(): { name: string; sql: string } {
  const names = readdirSync(MIGRATIONS).filter(
    (name) => name.endsWith("_platform_timezone_locations.sql")
  );
  expect(names, "expected one platform_timezone_locations migration").toEqual([
    expect.stringMatching(/^\d{14}_platform_timezone_locations\.sql$/)
  ]);
  const name = names[0];
  return { name, sql: readFileSync(join(MIGRATIONS, name), "utf8") };
}

describe("platform timezone schema", () => {
  const { sql } = timezoneMigration();
  const box = readFileSync(join(ROOT, "vps", "data-api", "schema.sql"), "utf8");

  it("adds nullable contact, location, and teammate zones and inserts nothing", () => {
    expect(sql).toMatch(/alter table public\.contacts\s+add column if not exists timezone text/i);
    expect(sql).toMatch(
      /alter table public\.contacts\s+add column if not exists timezone text,\s+add column if not exists timezone_source text/i
    );
    expect(sql).toMatch(/create table if not exists public\.business_locations\s*\(/i);
    expect(sql).toMatch(
      /alter table public\.ai_flow_team_members\s+add column if not exists timezone text/i
    );
    expect(sql).toMatch(/grant select, insert, update, delete on table public\.business_locations to service_role/i);
    expect(sql).toMatch(/alter table public\.business_locations enable row level security/i);
    expect(sql.toLowerCase()).not.toMatch(/\binsert\s+into\b/);
    expect(sql.toLowerCase()).not.toMatch(/\bupdate\s+public\./);
  });

  it("allows only the stored timezone provenance values", () => {
    for (const source of STORED_TIMEZONE_SOURCES) {
      expect(sql).toContain(`'${source}'`);
    }
    expect(sql).toContain("contacts_timezone_source_check");
    expect(sql).not.toContain("'detected'");
    expect(sql).not.toContain("'owner_set'");
  });

  it("keeps the contact columns and the source check on the residency box", () => {
    expect(box).toContain("timezone text");
    expect(box).toContain("timezone_source text");
    expect(box).toContain(
      "alter table contacts add column if not exists timezone text"
    );
    expect(box).toContain(
      "alter table contacts add column if not exists timezone_source text"
    );
    expect(box).toContain("constraint contacts_timezone_source_check CHECK");
    expect(box).toContain("alter table contacts add constraint contacts_timezone_source_check CHECK");
    expect(box).toContain("constraint contacts_timezone_len_chk CHECK");
    expect(box).toContain("alter table contacts add constraint contacts_timezone_len_chk CHECK");
    for (const source of STORED_TIMEZONE_SOURCES) {
      expect(box).toContain(`'${source}'`);
    }
  });
});
