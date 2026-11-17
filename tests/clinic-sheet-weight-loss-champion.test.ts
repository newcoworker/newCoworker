/**
 * Pins the Weight Loss Champion seed migration: one business_locations
 * row carrying the clinic's wall clock (America/Denver), and one
 * clinic_sheet_targets row pointing at it for the "New Patients" tab.
 * Same exists guard and on-conflict-do-nothing pattern as the original
 * clinic_sheet_targets seed, so a fresh local stack and a re-run are
 * both safe.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const MIGRATIONS = join(ROOT, "supabase", "migrations");

const BUSINESS_ID = "d2d421a8-47ef-4a1d-b8af-7e86a02a95f1";
const SPREADSHEET_ID = "1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE";
const SHEET_GID = 38901107;

function weightLossChampionMigration(): { name: string; sql: string } {
  const names = readdirSync(MIGRATIONS).filter((name) =>
    name.endsWith("_clinic_sheet_weight_loss_champion.sql")
  );
  expect(names, "expected one clinic_sheet_weight_loss_champion migration").toEqual([
    expect.stringMatching(/^\d{14}_clinic_sheet_weight_loss_champion\.sql$/)
  ]);
  const name = names[0];
  return { name, sql: readFileSync(join(MIGRATIONS, name), "utf8") };
}

describe("Weight Loss Champion sheet seed", () => {
  const { name, sql } = weightLossChampionMigration();

  it("stamps after the clinic_sheet_targets migration", () => {
    const targets = readdirSync(MIGRATIONS).filter((file) =>
      file.endsWith("_clinic_sheet_targets.sql")
    );
    expect(targets).toHaveLength(1);
    expect(name > targets[0], "seed must sort after the table migration").toBe(true);
  });

  it("seeds the location row with the Denver wall clock", () => {
    expect(sql).toContain(`'${BUSINESS_ID}'`);
    expect(sql).toContain("('Weight Loss Champion', 'America/Denver')");
    expect(sql).toMatch(
      /insert into public\.business_locations \(business_id, name, timezone\)/i
    );
  });

  it("seeds the target row for the New Patients tab, no 10-Day rule", () => {
    expect(sql).toContain(`'${SPREADSHEET_ID}'`);
    expect(sql).toContain(String(SHEET_GID));
    expect(sql).toContain(
      `('Weight Loss Champion', '${SPREADSHEET_ID}', ${SHEET_GID}, false)`
    );
    expect(sql).toMatch(
      /insert into public\.clinic_sheet_targets\s+\(business_id, location_id, spreadsheet_id, sheet_gid, clinic_name, require_10_day\)/i
    );
  });

  it("seeds nothing on a fresh local stack without the BA Fitness business row", () => {
    // Same guard as the original seed: supabase/seed.sql creates only
    // Mock Realty, so an unguarded insert would fail the business_id
    // foreign key and break `supabase start`. The targets insert joins
    // the location seeded here, so it writes nothing when that is absent.
    expect(sql).toMatch(
      /where exists \(\s*select 1 from public\.businesses\s+where id = 'd2d421a8-47ef-4a1d-b8af-7e86a02a95f1'\s*\)/i
    );
  });

  it("is idempotent: both inserts are on-conflict-do-nothing", () => {
    expect(sql).toMatch(/on conflict \(business_id, lower\(name\)\) do nothing/i);
    expect(sql).toMatch(/on conflict \(spreadsheet_id, sheet_gid\) do nothing/i);
  });

  it("seeds only Weight Loss Champion and does not touch the live flow or any other table", () => {
    expect(sql).not.toContain("Eros Vitality");
    expect(sql).not.toContain("New Jersey Weight Loss Company");
    expect(sql).not.toContain("Dane Functional Health");
    expect(sql.toLowerCase()).not.toContain("ai_flows");
    expect(sql.toLowerCase()).not.toContain("create table");
    expect(sql).not.toMatch(/alter table/i);
  });
});
