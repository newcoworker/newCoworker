import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Latest-row lookups on cron_sweep_runs stay correct and index-backed as the
 * ledger grows.
 *
 * On 2026-11-10 the production table held about 401,653 rows. The evidence
 * RPC was DISTINCT ON (sweep) ORDER BY sweep, finished_at DESC with
 * WHERE source <> 'direct'. That cannot ride (sweep, source, finished_at)
 * because the inequality on source is in the middle of the key, so the planner
 * sorted the window, spilled to disk, and the Data API role's 8s statement
 * timeout cancelled the watchdog. A cancelled run writes no row, so those
 * nights had no sweep alerting.
 *
 * A full 401,653-row insert would dominate this serial suite. 50,000 rows,
 * one per minute, is about 35 days: already past the 30-day retention
 * window, and already enough for the old query to sort the whole 8-day
 * window (about 11k rows). The guard is the deployed function's plan, not
 * the wall clock. It must probe cron_sweep_runs_nondirect_latest_idx once
 * per sweep (actual rows 1) and must not Sort, seq-scan, or spill.
 *
 * The UNION's other half is the failing-rows read: non-direct rows in the
 * lookback with ok = false or error_count > 0, newest first, LIMIT 200.
 * On 2026-12-22 production held about 115,510 rows in that 8-day window
 * and only 6 failures. With no matching partial index the planner walked
 * the window, and the Data API 8s statement timeout cancelled the
 * watchdog on 6 of 7 nights. cron_sweep_runs_nondirect_failures_idx
 * matches that predicate, so the failing half is an index scan of the
 * failures themselves, not a filter of every recent row.
 */

const SCALE_ROWS = 50_000;
const LOOKBACK_MINUTES = 8 * 24 * 60;
const BATCH_CAP = 5_000;
const RETENTION = "30 days";

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Rows Removed by Filter"?: number;
  "Temp Written Blocks"?: number;
  "Disk Usage"?: number;
  Plans?: PlanNode[];
};

function dbUrl(): string {
  const url = process.env.ITEST_DB_URL;
  if (!url) {
    throw new Error(
      "ITEST_DB_URL is not set. This plan check opens a session on the local " +
        "database (port 54322 from supabase status). CI exports it before the suite."
    );
  }
  return url;
}

function functionBody(def: string): string {
  const match = def.match(/\$function\$([\s\S]*)\$function\$/) ?? def.match(/\$\$([\s\S]*)\$\$/);
  if (!match?.[1]) throw new Error("pg_get_functiondef had no body");
  return match[1].trim().replace(/;\s*$/, "");
}

function walk(node: PlanNode, visit: (node: PlanNode) => void): void {
  visit(node);
  for (const child of node.Plans ?? []) walk(child, visit);
}

/** explain (format json) returns one array element whose Plan is the root. */
function rootPlan(value: unknown): PlanNode {
  const doc = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  const row = Array.isArray(doc) ? doc[0] : doc;
  const plan = (row as { Plan?: PlanNode } | null)?.Plan;
  if (!plan) throw new Error(`explain JSON had no Plan: ${JSON.stringify(value).slice(0, 300)}`);
  return plan;
}

function problems(plan: PlanNode): string[] {
  const found: string[] = [];
  walk(plan, (node) => {
    if (node["Node Type"].includes("Sort")) found.push(`sort: ${node["Node Type"]}`);
    if (node["Node Type"] === "Seq Scan" && node["Relation Name"] === "cron_sweep_runs") {
      found.push("seq scan on cron_sweep_runs");
    }
    if ((node["Temp Written Blocks"] ?? 0) > 0 || (node["Disk Usage"] ?? 0) > 0) {
      found.push(`spill on ${node["Node Type"]}`);
    }
  });
  return found;
}

describe("cron_sweep_runs latest-row index and retention", () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: dbUrl() });
    await client.connect();
    await client.query("delete from public.cron_sweep_runs where sweep like 'itest-latest-%'");
    await client.query(
      `insert into public.cron_sweep_runs (
         sweep, started_at, finished_at, duration_ms, ok, error_count, errors, summary, source
       )
       select
         'itest-latest-scale-' || lpad((g % 40)::text, 2, '0'),
         now() - (g * interval '1 minute'),
         now() - (g * interval '1 minute'),
         25,
         g % 97 <> 0,
         case when g % 97 = 0 then 1 else 0 end,
         case when g % 97 = 0 then '["scale-boom"]'::jsonb else '[]'::jsonb end,
         '{}'::jsonb,
         case when g % 50 = 0 then 'direct' else 'itest-bridge' end
       from generate_series(1, $1) g`,
      [SCALE_ROWS]
    );
    // A newer direct row must not hide the cron row. A sweep whose only cron
    // row is outside the 8-day window is absent. A failure followed by an ok
    // run still reports the failure. A direct-only sweep is not a schedule.
    await client.query(
      `insert into public.cron_sweep_runs (
         sweep, started_at, finished_at, duration_ms, ok, error_count, errors, summary, source
       ) values
         ('itest-latest-hidden', now() - interval '2 hours', now() - interval '2 hours',
          10, true, 0, '[]', '{"marker":"cron"}', 'itest-bridge'),
         ('itest-latest-hidden', now() - interval '1 minute', now() - interval '1 minute',
          10, true, 0, '[]', '{"marker":"direct"}', 'direct'),
         ('itest-latest-stale', now() - interval '10 days', now() - interval '10 days',
          10, true, 0, '[]', '{}', 'itest-bridge'),
         ('itest-latest-direct-only', now() - interval '1 minute', now() - interval '1 minute',
          10, true, 0, '[]', '{}', 'direct'),
         ('itest-latest-failed', now() - interval '3 hours', now() - interval '3 hours',
          10, false, 1, '["blew up"]', '{}', 'itest-bridge'),
         ('itest-latest-failed', now() - interval '1 hour', now() - interval '1 hour',
          10, true, 0, '[]', '{"marker":"recovered"}', 'itest-bridge'),
         ('itest-latest-rare', now() - interval '1 day', now() - interval '1 day',
          10, true, 0, '[]', '{"marker":"rare-cron"}', 'itest-bridge'),
         ('itest-latest-rare', now() - interval '1 minute', now() - interval '1 minute',
          10, true, 0, '[]', '{"marker":"rare-direct"}', 'direct')`
    );
    await client.query("analyze public.cron_sweep_runs");
  }, 60_000);

  afterAll(async () => {
    if (!client) return;
    await client.query("delete from public.cron_sweep_runs where sweep like 'itest-latest-%'");
    await client.end();
  }, 60_000);

  it("returns the newest non-direct row per sweep inside the lookback, and the failures", async () => {
    await client.query("set statement_timeout = '8s'");
    await client.query("set work_mem = '1MB'");
    try {
      const hidden = await client.query<{ finished_at: Date }>(
        `select finished_at
         from public.cron_sweep_run_evidence($1)
         where sweep = 'itest-latest-hidden'`,
        [LOOKBACK_MINUTES]
      );
      const hiddenStored = await client.query<{ finished_at: Date; source: string }>(
        `select finished_at, source
         from public.cron_sweep_runs
         where sweep = 'itest-latest-hidden'`
      );
      const hiddenCron = hiddenStored.rows.find((row) => row.source !== "direct");
      const hiddenDirect = hiddenStored.rows.find((row) => row.source === "direct");
      expect(hidden.rows).toHaveLength(1);
      expect(new Date(hidden.rows[0].finished_at).getTime()).toBe(
        new Date(hiddenCron?.finished_at ?? 0).getTime()
      );
      expect(new Date(hidden.rows[0].finished_at).getTime()).toBeLessThan(
        new Date(hiddenDirect?.finished_at ?? 0).getTime()
      );

      const stale = await client.query(
        `select 1 from public.cron_sweep_run_evidence($1) where sweep = 'itest-latest-stale'`,
        [LOOKBACK_MINUTES]
      );
      expect(stale.rows).toHaveLength(0);

      const directOnly = await client.query(
        `select 1 from public.cron_sweep_run_evidence($1) where sweep = 'itest-latest-direct-only'`,
        [LOOKBACK_MINUTES]
      );
      expect(directOnly.rows).toHaveLength(0);

      const failed = await client.query<{ ok: boolean; errors: string[] }>(
        `select ok, errors
         from public.cron_sweep_run_evidence($1)
         where sweep = 'itest-latest-failed'
         order by finished_at`,
        [LOOKBACK_MINUTES]
      );
      expect(failed.rows.map((row) => row.ok)).toEqual([false, true]);
      expect(failed.rows[0].errors).toEqual(["blew up"]);
      expect(failed.rows[1].errors).toEqual([]);

      const rare = await client.query<{ finished_at: Date }>(
        `select finished_at
         from public.cron_sweep_run_evidence($1)
         where sweep = 'itest-latest-rare'`,
        [LOOKBACK_MINUTES]
      );
      const rareStored = await client.query<{ finished_at: Date; source: string }>(
        `select finished_at, source
         from public.cron_sweep_runs
         where sweep = 'itest-latest-rare'`
      );
      const rareCron = rareStored.rows.find((row) => row.source !== "direct");
      const rareDirect = rareStored.rows.find((row) => row.source === "direct");
      expect(rare.rows).toHaveLength(1);
      expect(new Date(rare.rows[0].finished_at).getTime()).toBe(
        new Date(rareCron?.finished_at ?? 0).getTime()
      );
      expect(new Date(rare.rows[0].finished_at).getTime()).toBeLessThan(
        new Date(rareDirect?.finished_at ?? 0).getTime()
      );

      // Same answer as DISTINCT ON inside the window, for every scale sweep.
      // The evidence read is one call, not once per sweep.
      const drifted = await client.query<{ sweep: string }>(
        `with evidence as (
           select sweep, finished_at from public.cron_sweep_run_evidence($1)
         ),
         expected as (
           select distinct on (sweep) sweep, finished_at
           from public.cron_sweep_runs
           where sweep like 'itest-latest-scale-%'
             and source <> 'direct'
             and finished_at > now() - make_interval(mins => $1)
           order by sweep, finished_at desc, id desc
         )
         select e.sweep
         from expected e
         where not exists (
           select 1
           from evidence f
           where f.sweep = e.sweep
             and f.finished_at = e.finished_at
         )`,
        [LOOKBACK_MINUTES]
      );
      expect(drifted.rows).toEqual([]);
    } finally {
      await client.query("set statement_timeout = 0");
    }
  });

  it("probes the partial index once per sweep and does not sort or spill", async () => {
    const def = await client.query<{ def: string }>(
      "select pg_get_functiondef('public.cron_sweep_run_evidence(integer)'::regprocedure) as def"
    );
    const body = functionBody(def.rows[0].def);
    expect(body.toLowerCase()).not.toContain("distinct on");
    expect(body).toContain("order by r.sweep, r.finished_at desc, r.id desc");
    expect(body).toContain("limit 1");
    expect(body).toContain("source <> 'direct'");

    await client.query("set statement_timeout = '8s'");
    await client.query("set work_mem = '1MB'");
    try {
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `explain (analyze, format json) ${body.replace(/\bsince_minutes\b/g, String(LOOKBACK_MINUTES))}`
      );
      const plan = rootPlan(explained.rows[0]["QUERY PLAN"]);
      expect(problems(plan)).toEqual([]);

      const probes: PlanNode[] = [];
      walk(plan, (node) => {
        if (node["Index Name"] === "cron_sweep_runs_nondirect_latest_idx") probes.push(node);
      });
      expect(probes.length).toBeGreaterThan(0);
      for (const probe of probes) {
        expect(probe["Actual Rows"] ?? 999).toBeLessThanOrEqual(1);
        expect(probe["Rows Removed by Filter"] ?? 0).toBe(0);
      }

      const failureProbes: PlanNode[] = [];
      walk(plan, (node) => {
        if (node["Index Name"] === "cron_sweep_runs_nondirect_failures_idx") {
          failureProbes.push(node);
        }
      });
      expect(failureProbes.length).toBeGreaterThan(0);
      for (const probe of failureProbes) {
        // LIMIT 200 on the failing half. A walk of the 8-day window would
        // report thousands of actual rows here, which is the timeout.
        expect(probe["Actual Rows"] ?? 999_999).toBeLessThanOrEqual(200);
        expect(probe["Rows Removed by Filter"] ?? 0).toBe(0);
      }
    } finally {
      await client.query("set statement_timeout = 0");
    }
  });

  it("reads sparse failing rows from the failures partial index", async () => {
    // Production shape on 2026-12-22: many recent ok rows, a handful of
    // failures. Walking finished_at and filtering finds those 6 only after
    // scanning the lookback. The partial index must return them directly.
    await client.query("delete from public.cron_sweep_runs where sweep = 'itest-latest-sparse'");
    await client.query(
      `insert into public.cron_sweep_runs (
         sweep, started_at, finished_at, duration_ms, ok, error_count, errors, summary, source
       )
       select
         'itest-latest-sparse',
         now() - (g * interval '1 minute'),
         now() - (g * interval '1 minute'),
         25,
         g > 6,
         case when g <= 6 then 1 else 0 end,
         case when g <= 6 then '["sparse-boom"]'::jsonb else '[]'::jsonb end,
         '{}'::jsonb,
         'itest-bridge'
       from generate_series(1, 20000) g`
    );
    await client.query("analyze public.cron_sweep_runs");

    await client.query("set statement_timeout = '8s'");
    await client.query("set work_mem = '1MB'");
    try {
      const explained = await client.query<{ "QUERY PLAN": unknown }>(
        `explain (analyze, format json)
         select r.sweep, r.finished_at, r.duration_ms, r.ok, r.error_count, r.errors
         from public.cron_sweep_runs r
         where r.source <> 'direct'
           and r.finished_at > now() - make_interval(mins => $1)
           and (r.ok = false or r.error_count > 0)
         order by r.finished_at desc
         limit 200`,
        [LOOKBACK_MINUTES]
      );
      const plan = rootPlan(explained.rows[0]["QUERY PLAN"]);
      expect(problems(plan)).toEqual([]);

      const probes: PlanNode[] = [];
      walk(plan, (node) => {
        if (node["Index Name"] === "cron_sweep_runs_nondirect_failures_idx") {
          probes.push(node);
        }
      });
      expect(probes.length).toBeGreaterThan(0);
      for (const probe of probes) {
        expect(probe["Actual Rows"] ?? 999_999).toBeLessThanOrEqual(200);
        expect(probe["Rows Removed by Filter"] ?? 0).toBe(0);
      }

      const found = await client.query<{ n: string }>(
        `select count(*)::text as n
         from public.cron_sweep_run_evidence($1)
         where sweep = 'itest-latest-sparse'
           and (ok = false or error_count > 0)`,
        [LOOKBACK_MINUTES]
      );
      expect(Number(found.rows[0].n)).toBe(6);
    } finally {
      await client.query("set statement_timeout = 0");
      await client.query("delete from public.cron_sweep_runs where sweep = 'itest-latest-sparse'");
    }
  });

  it("serves the watchdog's other LIMIT 1 lookups from an index", async () => {
    await client.query("set statement_timeout = '8s'");
    await client.query("set work_mem = '1MB'");
    try {
      const oldest = await client.query<{ "QUERY PLAN": unknown }>(
        `explain (analyze, format json)
         select finished_at
         from public.cron_sweep_runs
         where source <> 'direct'
         order by finished_at asc
         limit 1`
      );
      const oldestPlan = rootPlan(oldest.rows[0]["QUERY PLAN"]);
      expect(problems(oldestPlan)).toEqual([]);

      const latest = await client.query<{ "QUERY PLAN": unknown }>(
        `explain (analyze, format json)
         select summary
         from public.cron_sweep_runs
         where sweep = 'itest-latest-rare'
           and source <> 'direct'
         order by finished_at desc
         limit 1`
      );
      const latestPlan = rootPlan(latest.rows[0]["QUERY PLAN"]);
      expect(problems(latestPlan)).toEqual([]);
      const usedPartial = (() => {
        let found = false;
        walk(latestPlan, (node) => {
          if (node["Index Name"] === "cron_sweep_runs_nondirect_latest_idx") {
            found = true;
            expect(node["Actual Rows"] ?? 999).toBeLessThanOrEqual(1);
            expect(node["Rows Removed by Filter"] ?? 0).toBe(0);
          }
        });
        return found;
      })();
      expect(usedPartial).toBe(true);
    } finally {
      await client.query("set statement_timeout = 0");
    }
  });

  it("prunes at most one batch, keeps the last 30 days, and is what cron runs", async () => {
    const def = await client.query<{ def: string }>(
      "select pg_get_functiondef('public.cron_sweep_runs_prune_batch(integer)'::regprocedure) as def"
    );
    const body = functionBody(def.rows[0].def);
    expect(body).toContain(`interval '${RETENTION}'`);
    expect(body).toContain("limit lim");
    expect(body).toContain(String(BATCH_CAP));
    expect(body.toLowerCase()).not.toContain("source");

    const index = await client.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where indexname = 'cron_sweep_runs_nondirect_latest_idx'"
    );
    expect(index.rows[0]?.indexdef ?? "").toContain("sweep");
    expect(index.rows[0]?.indexdef ?? "").toContain("finished_at");
    expect(index.rows[0]?.indexdef ?? "").toContain("direct");

    const failuresIndex = await client.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where indexname = 'cron_sweep_runs_nondirect_failures_idx'"
    );
    expect(failuresIndex.rows[0]?.indexdef ?? "").toContain("finished_at");
    expect(failuresIndex.rows[0]?.indexdef ?? "").toContain("direct");
    expect(failuresIndex.rows[0]?.indexdef ?? "").toContain("ok");
    expect(failuresIndex.rows[0]?.indexdef ?? "").toContain("error_count");

    const job = await client.query<{ schedule: string; command: string }>(
      "select schedule, command from cron.job where jobname = 'cron-sweep-runs-prune'"
    );
    expect(job.rows).toHaveLength(1);
    expect(job.rows[0].schedule).toBe("55 * * * *");
    expect(job.rows[0].command).toContain("cron_sweep_runs_prune_batch");
    expect(job.rows[0].command.toLowerCase()).not.toContain("delete from");

    for (const fn of [
      "public.cron_sweep_run_evidence(integer)",
      "public.cron_sweep_runs_prune_batch(integer)"
    ]) {
      const priv = await client.query<{ role: string; ok: boolean }>(
        `select r.role, has_function_privilege(r.role, $1, 'execute') as ok
         from (values ('service_role'), ('anon'), ('authenticated')) as r(role)`,
        [fn]
      );
      const byRole = Object.fromEntries(priv.rows.map((row) => [row.role, row.ok]));
      expect(byRole.service_role, fn).toBe(true);
      expect(byRole.anon, fn).toBe(false);
      expect(byRole.authenticated, fn).toBe(false);
    }

    await client.query("begin");
    try {
      await client.query(
        `insert into public.cron_sweep_runs (
           sweep, started_at, finished_at, duration_ms, ok, error_count, errors, summary, source
         )
         select
           'itest-latest-prune',
           timestamptz '1990-01-01' + (g || ' minutes')::interval,
           timestamptz '1990-01-01' + (g || ' minutes')::interval,
           1, true, 0, '[]'::jsonb, '{}'::jsonb, 'itest-bridge'
         from generate_series(1, 7) g`
      );
      await client.query(
        `insert into public.cron_sweep_runs (
           sweep, started_at, finished_at, duration_ms, ok, error_count, errors, summary, source
         ) values
           ('itest-latest-prune-recent', now() - interval '1 day', now() - interval '1 day',
            1, true, 0, '[]', '{}', 'itest-bridge'),
           ('itest-latest-prune-boundary', now() - interval '29 days', now() - interval '29 days',
            1, true, 0, '[]', '{}', 'itest-bridge')`
      );

      const counts: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        const left = await client.query<{ n: string }>(
          "select count(*)::text as n from public.cron_sweep_runs where sweep = 'itest-latest-prune'"
        );
        if (Number(left.rows[0].n) === 0) break;
        const deleted = await client.query<{ n: number }>(
          "select public.cron_sweep_runs_prune_batch(2) as n"
        );
        counts.push(deleted.rows[0].n);
        expect(deleted.rows[0].n).toBeGreaterThan(0);
        expect(deleted.rows[0].n).toBeLessThanOrEqual(2);
      }
      expect(counts.length).toBeGreaterThan(1);
      const ancient = await client.query<{ n: string }>(
        "select count(*)::text as n from public.cron_sweep_runs where sweep = 'itest-latest-prune'"
      );
      expect(Number(ancient.rows[0].n)).toBe(0);
      const keepers = await client.query<{ n: string }>(
        `select count(*)::text as n from public.cron_sweep_runs
         where sweep in ('itest-latest-prune-recent', 'itest-latest-prune-boundary')`
      );
      expect(Number(keepers.rows[0].n)).toBe(2);

      // The scale fixture spaces 50,000 rows one minute apart, so several
      // thousand are already older than 30 days. Asking for 100,000 must
      // still stop at the cap, and a zero limit must not delete a batch.
      const expiredScale = SCALE_ROWS - 30 * 24 * 60;
      expect(expiredScale).toBeGreaterThan(BATCH_CAP);
      const capped = await client.query<{ n: number }>(
        "select public.cron_sweep_runs_prune_batch(100000) as n"
      );
      expect(capped.rows[0].n).toBe(BATCH_CAP);
      const one = await client.query<{ n: number }>(
        "select public.cron_sweep_runs_prune_batch(0) as n"
      );
      expect(one.rows[0].n).toBe(1);
      const stillKept = await client.query<{ n: string }>(
        `select count(*)::text as n from public.cron_sweep_runs
         where sweep in ('itest-latest-prune-recent', 'itest-latest-prune-boundary')`
      );
      expect(Number(stillKept.rows[0].n)).toBe(2);
    } finally {
      await client.query("rollback");
    }
  });
});
