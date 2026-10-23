import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The calendar-reminder migration must use a word boundary. A substring
 * replace of "in a couple of hours" also rewrites "within a couple of hours"
 * into "with{{trigger.call_when}}". The POSIX \y atom is that boundary when
 * the pattern contains one backslash (standard_conforming_strings on).
 * A doubled backslash matches nothing.
 */
describe("connector reminder migration", () => {
  const sql = readFileSync(
    join(
      __dirname,
      "../supabase/migrations/20261023170433_connector_client_label_and_call_when.sql"
    ),
    "utf8"
  );

  it("rewrites the phrase with a word boundary, not a substring", () => {
    expect(sql).toContain("regexp_replace(");
    expect(sql).toContain("'\\yin a couple of hours\\y'");
    expect(sql).toContain("~* '\\yin a couple of hours\\y'");
    expect(sql).not.toContain("replace(definition::text, 'in a couple of hours'");
    expect(sql).not.toContain("ilike '%in a couple of hours%'");
  });
});
