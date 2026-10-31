/**
 * record_calendar_circuit changes one business's breaker. Signed-in and
 * anonymous callers must not be able to run it, and the table stays
 * service-role only under RLS with no tenant policy.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MIGRATIONS = join(process.cwd(), "supabase/migrations");
const FN = "public.record_calendar_circuit(uuid, text, text, timestamptz)";

function withoutComments(sql: string): string {
  return sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
}

function migrationSql(): string {
  return readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql"))
    .map((name) => withoutComments(readFileSync(join(MIGRATIONS, name), "utf8")))
    .join("\n");
}

describe("calendar circuit grants", () => {
  it("revokes public execute before granting service_role", () => {
    const sql = withoutComments(
      readFileSync(
        join(MIGRATIONS, "20261031171200_record_calendar_circuit_atomic.sql"),
        "utf8"
      )
    );
    const revokeAt = sql.indexOf(`revoke all on function ${FN} from public, anon, authenticated`);
    const grantAt = sql.indexOf(`grant execute on function ${FN} to service_role`);
    expect(revokeAt).toBeGreaterThan(-1);
    expect(grantAt).toBeGreaterThan(revokeAt);
  });

  it("keeps the breaker table on RLS with no anon or authenticated access", () => {
    const sql = migrationSql();
    expect(sql).toMatch(
      /alter table public\.calendar_circuit_breakers enable row level security/i
    );
    expect(sql).not.toMatch(/create policy[^;]*calendar_circuit_breakers/i);
    for (const stmt of sql.split(";")) {
      if (!/calendar_circuit_breakers/i.test(stmt)) continue;
      if (!/^\s*grant\b/i.test(stmt.trim())) continue;
      expect(stmt.toLowerCase()).not.toMatch(/\banon\b/);
      expect(stmt.toLowerCase()).not.toMatch(/\bauthenticated\b/);
      expect(stmt.toLowerCase()).toMatch(/\bservice_role\b/);
    }
  });
});
