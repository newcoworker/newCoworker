import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { siteUrl } from "@/lib/marketing/site-url";

const scriptPath = join(__dirname, "../scripts/clinic-sheets/clinic-sheet-webhook.gs");
const MIGRATIONS = join(__dirname, "../supabase/migrations");

/**
 * The seeded clinic_sheet_targets rows are the source of truth for which
 * spreadsheets the Apps Script has to name: one tuple per clinic in the
 * migration seed, (clinic name, spreadsheet id, gid, require 10-Day).
 */
function seededTargets(): Array<{ clinicName: string; spreadsheetId: string }> {
  const names = readdirSync(MIGRATIONS).filter((name) =>
    name.endsWith("_clinic_sheet_targets.sql")
  );
  expect(names, "expected one clinic_sheet_targets migration").toHaveLength(1);
  const sql = readFileSync(join(MIGRATIONS, names[0]), "utf8");
  const targets: Array<{ clinicName: string; spreadsheetId: string }> = [];
  const tuple = /\('([^']+)',\s*'([A-Za-z0-9_-]+)',\s*\d+,\s*(?:true|false)\)/g;
  for (const match of sql.matchAll(tuple)) {
    targets.push({ clinicName: match[1], spreadsheetId: match[2] });
  }
  expect(targets, "expected three seeded clinic targets").toHaveLength(3);
  return targets;
}

describe("clinic sheet Apps Script", () => {
  const source = readFileSync(scriptPath, "utf8");

  it("names each configured spreadsheet and posts to the production webhook", () => {
    expect(source).toContain(siteUrl("/api/webhooks/clinic-sheet-row"));
    expect(source).toContain("Extensions > Apps Script");
    expect(source).toContain("Script properties");
    expect(source).toContain('getProperty("CLINIC_SHEET_WEBHOOK_SECRET")');
    expect(source).toContain("setupTrigger");
    expect(source).toContain("X-Clinic-Sheet-Secret");
    for (const target of seededTargets()) {
      expect(source).toContain(target.spreadsheetId);
      expect(source).toContain(target.clinicName);
    }
  });

  it("keeps the secret out of the script source", () => {
    expect(source).not.toContain("SHARED_SECRET");
    expect(source).not.toContain("PASTE-SHARED-SECRET");
    expect(source).not.toContain("secret:");
    expect(source).not.toContain("\u2014");
  });
});
