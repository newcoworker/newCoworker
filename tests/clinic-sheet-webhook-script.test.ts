import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLINIC_SHEET_TARGETS } from "@/lib/clinic-sheets/config";
import { siteUrl } from "@/lib/marketing/site-url";

const scriptPath = join(__dirname, "../scripts/clinic-sheets/clinic-sheet-webhook.gs");

describe("clinic sheet Apps Script", () => {
  const source = readFileSync(scriptPath, "utf8");

  it("names each configured spreadsheet and posts to the production webhook", () => {
    expect(source).toContain(siteUrl("/api/webhooks/clinic-sheet-row"));
    expect(source).toContain("Extensions > Apps Script");
    expect(source).toContain("Script properties");
    expect(source).toContain('getProperty("CLINIC_SHEET_WEBHOOK_SECRET")');
    expect(source).toContain("setupTrigger");
    expect(source).toContain("X-Clinic-Sheet-Secret");
    for (const target of CLINIC_SHEET_TARGETS) {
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
