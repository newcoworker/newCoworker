/**
 * Pins the clinic_sheet_targets table: one row per polled tab, pointing
 * at the business_locations row whose timezone is that clinic's wall
 * clock. Seeds the three sheets the code used to hardcode, and nothing
 * else. No Weight Loss Champion row.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const MIGRATIONS = join(ROOT, "supabase", "migrations");

const BUSINESS_ID = "d2d421a8-47ef-4a1d-b8af-7e86a02a95f1";

const SEED = [
  {
    clinic: "New Jersey Weight Loss Company",
    spreadsheetId: "1Tkrjlaw9ja-q8d9POQjft1gqVDMsjj-b6IQqnqLJnSI",
    sheetGid: 660314714,
    require10Day: false,
    timezone: "America/New_York"
  },
  {
    clinic: "Eros Vitality",
    spreadsheetId: "1_9n-2eJeK6wLQ_KNa4k427SxJUaZhsbkY5cjTPPime8",
    sheetGid: 38901107,
    require10Day: false,
    timezone: "America/New_York"
  },
  {
    clinic: "Dane Functional Health",
    spreadsheetId: "1vq2cHQnbVWmS1vyuTi6SJRBctBbyFEO1BzXLZm1QyAA",
    sheetGid: 38901107,
    require10Day: true,
    timezone: "America/Los_Angeles"
  }
] as const;

function targetsMigration(): { name: string; sql: string } {
  const names = readdirSync(MIGRATIONS).filter((name) =>
    name.endsWith("_clinic_sheet_targets.sql")
  );
  expect(names, "expected one clinic_sheet_targets migration").toEqual([
    expect.stringMatching(/^\d{14}_clinic_sheet_targets\.sql$/)
  ]);
  const name = names[0];
  return { name, sql: readFileSync(join(MIGRATIONS, name), "utf8") };
}

describe("clinic sheet targets schema", () => {
  const { sql } = targetsMigration();

  it("creates the table keyed to business_locations with a service-role grant", () => {
    expect(sql).toMatch(/create table if not exists public\.clinic_sheet_targets\s*\(/i);
    expect(sql).toMatch(
      /business_id uuid not null references public\.businesses \(id\) on delete cascade/i
    );
    expect(sql).toMatch(
      /location_id uuid not null references public\.business_locations \(id\) on delete cascade/i
    );
    expect(sql).toMatch(/spreadsheet_id text not null/i);
    expect(sql).toMatch(/sheet_gid integer not null/i);
    expect(sql).toMatch(/clinic_name text not null/i);
    expect(sql).toMatch(/require_10_day boolean not null default false/i);
    expect(sql).toMatch(
      /create unique index if not exists clinic_sheet_targets_spreadsheet_gid_idx\s+on public\.clinic_sheet_targets \(spreadsheet_id, sheet_gid\)/i
    );
    expect(sql).toMatch(/alter table public\.clinic_sheet_targets enable row level security/i);
    expect(sql).toMatch(
      /grant select, insert, update, delete on table public\.clinic_sheet_targets to service_role/i
    );
  });

  it("seeds exactly the three clinics, on location rows with their zones", () => {
    for (const target of SEED) {
      expect(sql).toContain(`'${target.clinic}'`);
      expect(sql).toContain(`'${target.spreadsheetId}'`);
      expect(sql).toContain(String(target.sheetGid));
      expect(sql).toContain(`'${target.timezone}'`);
    }
    expect(sql).toContain(`'${BUSINESS_ID}'`);
    expect(sql).toContain("('Dane Functional Health', '1vq2cHQnbVWmS1vyuTi6SJRBctBbyFEO1BzXLZm1QyAA', 38901107, true)");
    expect(sql).not.toContain("Weight Loss Champion");
    expect(sql).not.toContain("America/Chicago");
  });

  it("does not touch the live flow definition or any other table", () => {
    expect(sql.toLowerCase()).not.toContain("ai_flows");
    expect(sql.toLowerCase()).not.toContain("4ad64fd1");
    expect(sql).not.toMatch(/alter table public\.business_locations\s+add column/i);
  });

  it("seeds nothing on a fresh local stack without the BA Fitness business row", () => {
    // supabase/seed.sql creates only Mock Realty, so an unguarded seed
    // insert would fail the business_id foreign key and break
    // `supabase start` (Worker Integration job). The locations seed
    // runs only when the business row exists; the targets seed joins
    // those locations, so it writes nothing when they are absent.
    expect(sql).toMatch(
      /where exists \(\s*select 1 from public\.businesses\s+where id = 'd2d421a8-47ef-4a1d-b8af-7e86a02a95f1'\s*\)/i
    );
  });
});
