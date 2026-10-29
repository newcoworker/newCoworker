import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Central scheduling part 1 (PR 3): priority lane plus per-business bulk
 * cap on claim_ai_flow_runs, layered on the PR #2130 fair claim and the
 * PR #2137 business filter.
 *
 * What this file proves without a database (it runs in the normal unit
 * suite):
 *   - the new migration exists, is stamped above the main head, adds
 *     is_urgent, drops the old 2-arg signature, and recreates the
 *     function with the 3-arg signature and a default cap of 10;
 *   - the SQL orders urgent first and round-robins within each
 *     priority, and applies the cap predicate in both the locking
 *     select and the update;
 *   - the PR #2130 / #2137 behavior is preserved in the same SQL
 *     (queued filter, quiet-hour deferral, business filter,
 *     SKIP LOCKED, pinned search_path, service_role grant);
 *   - the central worker passes the env-overridable cap on both of
 *     its claim calls;
 *   - the live-database integration test was updated to the new
 *     signature and carries priority and cap cases.
 *
 * The database proof itself lives in
 * tests/worker-integration/aiflow-fair-claim.itest.ts (local Supabase
 * stack in CI), because only Postgres can prove the window-function
 * ordering, the lock recheck, and the cap counting. The spec model
 * below is NOT that proof: it is a plain transcription of the SQL's
 * documented ordering (urgent first, per-(business, priority) round
 * robin, per-business claim-order cap) used to pin the intended
 * semantics in the unit suite so a future edit that changes the SQL
 * ordering without updating this file is visible in both places.
 */

const ROOT = join(__dirname, "..");
const MIGRATIONS_DIR = join(ROOT, "supabase", "migrations");

function migrationFile(): { name: string; sql: string } {
  const names = readdirSync(MIGRATIONS_DIR).filter((f) =>
    f.endsWith("_aiflow_claim_priority_lane_bulk_cap.sql")
  );
  expect(names).toHaveLength(1);
  const name = names[0] as string;
  return { name, sql: readFileSync(join(MIGRATIONS_DIR, name), "utf8") };
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

describe("aiflow claim priority lane and bulk cap migration", () => {
  it("is stamped above the main migration head with no duplicate stamp", () => {
    const { name } = migrationFile();
    const stamp = name.slice(0, 14);
    expect(stamp > "20261028234303").toBe(true);
    const stamps = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .map((f) => f.slice(0, 14));
    expect(stamps.filter((s) => s === stamp)).toHaveLength(1);
  });

  it("adds is_urgent with a safe default and recreates the claim with a cap parameter", () => {
    const { sql } = migrationFile();
    const body = norm(sql);
    expect(body).toContain(
      "alter table public.ai_flow_runs add column if not exists is_urgent boolean not null default false"
    );
    expect(body).toContain("drop function if exists public.claim_ai_flow_runs(integer, uuid)");
    expect(body).toContain(
      "create function public.claim_ai_flow_runs( p_limit int default 5, p_business_id uuid default null, p_max_in_flight_per_business int default 10 )"
    );
    expect(body).toContain(
      "grant execute on function public.claim_ai_flow_runs(integer, uuid, integer) to service_role"
    );
  });

  it("orders urgent first with per-priority round-robin fairness", () => {
    const { sql } = migrationFile();
    const body = norm(sql);
    expect(body).toContain("partition by r.business_id, r.is_urgent order by r.created_at, r.id");
    expect(body).toContain(
      "partition by r.business_id order by r.is_urgent desc, r.created_at, r.id"
    );
    expect(body).toContain("order by k.is_urgent desc, k.rn, k.created_at, k.id");
  });

  it("applies the bulk cap in both the locking select and the update", () => {
    const { sql } = migrationFile();
    const body = norm(sql);
    const cap =
      "k.running_count + k.claim_seq <= greatest(1, p_max_in_flight_per_business)";
    const occurrences = body.split(cap).length - 1;
    expect(occurrences).toBe(2);
    expect(body).toContain("count(*)::int as running_count");
    expect(body).toContain("where r.status = 'running'");
    expect(body).toContain("p_max_in_flight_per_business is null");
  });

  it("preserves the fair-claim and business-filter behavior", () => {
    const { sql } = migrationFile();
    const body = norm(sql);
    expect(body).toContain("where r.status = 'queued'");
    expect(body).toContain(
      "and (r.earliest_claim_at is null or r.earliest_claim_at <= now())"
    );
    expect(body).toContain("and (p_business_id is null or r.business_id = p_business_id)");
    expect(body).toContain("for update of r skip locked");
    expect(body).toContain("set search_path = pg_catalog, public");
    expect(body).toContain("attempt_count = r.attempt_count + 1");
    expect(body).toContain("earliest_claim_at = null");
  });

  it("has no em dash in the migration", () => {
    const { sql } = migrationFile();
    expect(sql).not.toContain("\u2014");
  });
});

describe("central worker passes the configurable cap", () => {
  it("reads AIFLOW_MAX_IN_FLIGHT_PER_BUSINESS and passes it on both claim calls", () => {
    const worker = readFileSync(
      join(ROOT, "supabase", "functions", "ai-flow-worker", "index.ts"),
      "utf8"
    );
    expect(worker).toContain('Deno.env.get("AIFLOW_MAX_IN_FLIGHT_PER_BUSINESS")');
    const occurrences = worker.split("p_max_in_flight_per_business: MAX_IN_FLIGHT_PER_BUSINESS")
      .length - 1;
    expect(occurrences).toBe(2);
  });
});

describe("live-database integration test covers the new behavior", () => {
  it("uses the 3-arg signature and carries priority and cap cases", () => {
    const itest = readFileSync(
      join(ROOT, "tests", "worker-integration", "aiflow-fair-claim.itest.ts"),
      "utf8"
    );
    expect(itest).toContain("claim_ai_flow_runs(integer, uuid, integer)");
    expect(itest).toContain("claims urgent runs before non-urgent runs");
    expect(itest).toContain("round-robins urgent runs across businesses");
    expect(itest).toContain("claims nothing for a business at its bulk cap");
    expect(itest).not.toContain("claim_ai_flow_runs(integer, uuid)'");
  });
});

type SpecRun = {
  id: string;
  business: string;
  urgent: boolean;
  createdAt: number;
};

/**
 * Transcription of the SQL ordering: per-(business, priority) rank rn,
 * per-business claim-order sequence claim_seq (urgent first, then
 * oldest), claim order urgent desc then rn then createdAt, and the
 * cap predicate running + claim_seq <= cap. See the file header:
 * this pins semantics, it does not execute SQL.
 */
function specClaim(
  queued: SpecRun[],
  runningByBusiness: Record<string, number>,
  limit: number,
  cap: number | null
): string[] {
  const byKey = new Map<string, SpecRun[]>();
  for (const run of queued) {
    const key = `${run.business}:${run.urgent ? "u" : "n"}`;
    byKey.set(key, [...(byKey.get(key) ?? []), run]);
  }
  const rn = new Map<string, number>();
  for (const runs of byKey.values()) {
    runs
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .forEach((run, i) => rn.set(run.id, i + 1));
  }
  const byBusiness = new Map<string, SpecRun[]>();
  for (const run of queued) {
    byBusiness.set(run.business, [...(byBusiness.get(run.business) ?? []), run]);
  }
  const claimSeq = new Map<string, number>();
  for (const runs of byBusiness.values()) {
    runs
      .sort(
        (a, b) =>
          Number(b.urgent) - Number(a.urgent) ||
          a.createdAt - b.createdAt ||
          a.id.localeCompare(b.id)
      )
      .forEach((run, i) => claimSeq.set(run.id, i + 1));
  }
  const eligible = queued.filter((run) => {
    if (cap === null) return true;
    return (runningByBusiness[run.business] ?? 0) + (claimSeq.get(run.id) ?? 0) <= cap;
  });
  eligible.sort(
    (a, b) =>
      Number(b.urgent) - Number(a.urgent) ||
      (rn.get(a.id) ?? 0) - (rn.get(b.id) ?? 0) ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id)
  );
  return eligible.slice(0, Math.max(1, limit)).map((run) => run.id);
}

describe("claim ordering spec model", () => {
  it("urgent runs claim before non-urgent runs", () => {
    const claimed = specClaim(
      [
        { id: "bulk-old", business: "bulk", urgent: false, createdAt: 0 },
        { id: "bulk-old-2", business: "bulk", urgent: false, createdAt: 1 },
        { id: "urgent-new", business: "other", urgent: true, createdAt: 60 },
        { id: "urgent-new-2", business: "third", urgent: true, createdAt: 61 }
      ],
      {},
      4,
      10
    );
    expect(claimed).toEqual(["urgent-new", "urgent-new-2", "bulk-old", "bulk-old-2"]);
  });

  it("fairness still holds among same-priority runs across businesses", () => {
    const claimed = specClaim(
      [
        { id: "a1", business: "a", urgent: true, createdAt: 0 },
        { id: "a2", business: "a", urgent: true, createdAt: 1 },
        { id: "b1", business: "b", urgent: true, createdAt: 2 },
        { id: "b2", business: "b", urgent: true, createdAt: 3 }
      ],
      {},
      3,
      10
    );
    expect(claimed).toEqual(["a1", "b1", "a2"]);
  });

  it("a business at its bulk cap cannot claim more while another below its cap still can", () => {
    const claimed = specClaim(
      [
        { id: "capped-1", business: "capped", urgent: false, createdAt: 0 },
        { id: "capped-2", business: "capped", urgent: false, createdAt: 1 },
        { id: "free-1", business: "free", urgent: false, createdAt: 2 }
      ],
      { capped: 2 },
      10,
      2
    );
    expect(claimed).toEqual(["free-1"]);
  });

  it("non-urgent fairness is unchanged from the PR #2130 round-robin", () => {
    const claimed = specClaim(
      [
        { id: "bulk-1", business: "bulk", urgent: false, createdAt: 0 },
        { id: "bulk-2", business: "bulk", urgent: false, createdAt: 1 },
        { id: "bulk-3", business: "bulk", urgent: false, createdAt: 2 },
        { id: "other-1", business: "other", urgent: false, createdAt: 3 }
      ],
      {},
      3,
      10
    );
    expect(claimed).toEqual(["bulk-1", "other-1", "bulk-2"]);
  });
});
