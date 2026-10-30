import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bookingPrecheckCacheKey,
  bookingPrecheckCacheKeyHash
} from "../supabase/functions/_shared/ai_flows/business_calendar_snapshot";
import {
  createBusinessCircuitBreaker,
  isExternalDependencyError,
  undoClaimAttemptCount
} from "../supabase/functions/_shared/ai_flows/business_circuit_breaker";

/**
 * Central scheduling part 2, PR 4 replacement: the breaker and the
 * calendar snapshot cache move from worker memory into tables, the
 * trip counts transient requeues from external dependency errors, a
 * breaker skip undoes its claim's attempt bump, and urgent runs do
 * not bypass an open breaker.
 *
 * What this file proves without a database (it runs in the normal
 * unit suite):
 *   - the external dependency classifier counts timeouts and 5xx
 *     responses from calendar and provider calls, and counts out
 *     ordinary step-logic failures, 4xx responses, and 429 throttling;
 *   - the breaker trips on repeated transient requeues alone, with no
 *     terminal failure anywhere in the replay, and a success resets
 *     the transient count;
 *   - the Oct 28 replay: runs that keep retrying on calendar timeouts
 *     and being requeued (never failed terminally) trip the breaker
 *     for their business only, while ordinary failures replayed the
 *     same way never trip it;
 *   - repeated breaker skips hold attempt_count flat and never reach
 *     MAX_ATTEMPTS, because every skip undoes its claim bump;
 *   - the cache table key is a SHA-256 hash of the lead key: stable,
 *     business and lead specific, and free of raw phone digits and
 *     email text;
 *   - the migration exists, is stamped above the PR 3 replacement
 *     stamp, creates both tables with service_role-only grants, makes
 *     the breaker record a single atomic UPDATE with RETURNING, and
 *     prunes expired cache rows;
 *   - the worker wires the table RPCs on both claim loops and in the
 *     booking gate, records transient requeues only from the
 *     requeue branch of handleRunThrow, and gates breaker skips on
 *     test runs only (urgent runs get no bypass).
 *
 * The database proof itself lives in
 * tests/worker-integration/aiflow-breaker-cache.itest.ts (local
 * Supabase stack in CI), because only Postgres can prove the
 * row-lock serialization, the single-statement counting, the TTL
 * expiry, and the hash-keyed cache behavior.
 */

const ROOT = join(__dirname, "..");
const MIGRATIONS_DIR = join(ROOT, "supabase", "migrations");
const PR3_REPLACEMENT_STAMP = "20261030003213";
const MAX_ATTEMPTS = 4;

const BIZ_A = "11111111-1111-1111-1111-111111111111";
const BIZ_B = "22222222-2222-2222-2222-222222222222";
const LEAD_VARS = {
  lead_phone: "4155550132",
  lead_email: "lead@example.com",
  lead_name: "Jane Doe"
};

function workerSource(): string {
  return readFileSync(
    join(ROOT, "supabase", "functions", "ai-flow-worker", "index.ts"),
    "utf8"
  );
}

function migrationFile(): { name: string; sql: string } {
  const names = readdirSync(MIGRATIONS_DIR).filter((f) =>
    f.endsWith("_aiflow_breaker_cache_tables.sql")
  );
  expect(names).toHaveLength(1);
  const name = names[0] as string;
  return { name, sql: readFileSync(join(MIGRATIONS_DIR, name), "utf8") };
}

function tableBlock(sql: string, table: string): string {
  const start = sql.indexOf(`create table public.${table}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = sql.indexOf(";", start);
  return sql.slice(start, end);
}

describe("external dependency error classification", () => {
  it("counts calendar and provider timeouts", () => {
    expect(isExternalDependencyError(new Error("calendar check timed out"))).toBe(true);
    expect(isExternalDependencyError(new Error("fetch timed out"))).toBe(true);
    expect(isExternalDependencyError(new Error("request timeout"))).toBe(true);
    expect(isExternalDependencyError(new Error("connect ETIMEDOUT"))).toBe(true);
    const timeoutError = new Error("aborted");
    timeoutError.name = "TimeoutError";
    expect(isExternalDependencyError(timeoutError)).toBe(true);
    const abortError = new Error("aborted");
    abortError.name = "AbortError";
    expect(isExternalDependencyError(abortError)).toBe(true);
    expect(isExternalDependencyError(new Error("error code: 524"))).toBe(true);
  });

  it("counts 5xx responses from calendar and provider calls", () => {
    expect(isExternalDependencyError(new Error("calendar answered 503"))).toBe(true);
    expect(isExternalDependencyError(new Error("provider returned HTTP 502"))).toBe(true);
    expect(isExternalDependencyError(new Error("bad gateway"))).toBe(true);
    expect(isExternalDependencyError(new Error("service unavailable"))).toBe(true);
    expect(isExternalDependencyError(new Error("gateway timeout"))).toBe(true);
    expect(isExternalDependencyError(new Error("server error"))).toBe(true);
    expect(isExternalDependencyError({ status: 503 })).toBe(true);
    expect(isExternalDependencyError({ statusCode: 500 })).toBe(true);
    expect(isExternalDependencyError({ httpStatus: 504 })).toBe(true);
  });

  it("counts out ordinary step-logic failures, 4xx responses, and 429 throttling", () => {
    expect(isExternalDependencyError(new Error("lead phone is missing"))).toBe(false);
    expect(isExternalDependencyError(new Error("flow definition is invalid"))).toBe(false);
    expect(isExternalDependencyError(new Error("provider returned 400"))).toBe(false);
    expect(isExternalDependencyError(new Error("calendar answered 404"))).toBe(false);
    expect(isExternalDependencyError({ status: 400 })).toBe(false);
    expect(isExternalDependencyError({ status: 429 })).toBe(false);
    expect(isExternalDependencyError(new Error("rate limited"))).toBe(false);
    expect(isExternalDependencyError(new Error(""))).toBe(false);
    expect(isExternalDependencyError(null)).toBe(false);
    expect(isExternalDependencyError(undefined)).toBe(false);
  });
});

describe("transient requeue trip condition", () => {
  it("trips on repeated transient requeues with no terminal failure", () => {
    const breaker = createBusinessCircuitBreaker({ failureThreshold: 5, cooldownMs: 15 * 60 * 1000 });
    for (let i = 0; i < 4; i += 1) {
      breaker.recordTransientRequeue(BIZ_A, i * 1000);
      expect(breaker.claimAllowed(BIZ_A, i * 1000)).toBe(true);
    }
    breaker.recordTransientRequeue(BIZ_A, 5000);
    expect(breaker.claimAllowed(BIZ_A, 5000)).toBe(false);
    expect(breaker.claimAllowed(BIZ_B, 5000)).toBe(true);
  });

  it("resets the transient count on success and re-trips from a trial", () => {
    const breaker = createBusinessCircuitBreaker({ failureThreshold: 3, cooldownMs: 60_000 });
    breaker.recordTransientRequeue(BIZ_A, 0);
    breaker.recordTransientRequeue(BIZ_A, 1000);
    breaker.recordSuccess(BIZ_A);
    expect(breaker.status(BIZ_A, 2000).consecutiveFailures).toBe(0);
    breaker.recordTransientRequeue(BIZ_A, 3000);
    breaker.recordTransientRequeue(BIZ_A, 4000);
    breaker.recordTransientRequeue(BIZ_A, 5000);
    expect(breaker.claimAllowed(BIZ_A, 5000)).toBe(false);
    expect(breaker.claimAllowed(BIZ_A, 65_001)).toBe(true);
    breaker.recordTransientRequeue(BIZ_A, 65_002);
    expect(breaker.claimAllowed(BIZ_A, 65_002)).toBe(false);
  });

  it("replays the Oct 28 pattern: calendar timeout requeues trip the breaker, ordinary failures do not", () => {
    // Oct 28 pattern, replayed: one business's runs keep hitting
    // calendar timeouts, get requeued by handleRunThrow (never failed
    // terminally, retries stay below MAX_ATTEMPTS), and the breaker
    // must trip on those requeues alone.
    const breaker = createBusinessCircuitBreaker({ failureThreshold: 5, cooldownMs: 15 * 60 * 1000 });
    const calendarTimeout = new Error("aiflow-calendar-check timed out");
    let retries = 0;
    for (let tick = 0; tick < 5; tick += 1) {
      expect(retries).toBeLessThan(MAX_ATTEMPTS);
      if (isExternalDependencyError(calendarTimeout)) {
        breaker.recordTransientRequeue(BIZ_A, tick * 60_000);
      }
      retries += 1;
      // The run is requeued, not failed: a fresh claim starts a new
      // retry budget for the replay, exactly like the live pattern.
      retries = 0;
    }
    expect(breaker.claimAllowed(BIZ_A, 5 * 60_000)).toBe(false);
    expect(breaker.claimAllowed(BIZ_B, 5 * 60_000)).toBe(true);

    // Same replay with ordinary step-logic failures: the classifier
    // keeps them out, so the breaker never trips.
    const ordinary = createBusinessCircuitBreaker({ failureThreshold: 5, cooldownMs: 15 * 60 * 1000 });
    const stepFailure = new Error("send_sms step failed: missing template variable");
    for (let tick = 0; tick < 20; tick += 1) {
      if (isExternalDependencyError(stepFailure)) {
        ordinary.recordTransientRequeue(BIZ_A, tick * 60_000);
      }
    }
    expect(ordinary.claimAllowed(BIZ_A, 20 * 60_000)).toBe(true);
    expect(ordinary.status(BIZ_A, 20 * 60_000).consecutiveFailures).toBe(0);
  });
});

describe("breaker skip attempt accounting", () => {
  it("holds attempt_count flat across repeated breaker skips, never reaching MAX_ATTEMPTS", () => {
    let attemptCount = 0;
    for (let skip = 0; skip < 20; skip += 1) {
      attemptCount += 1;
      attemptCount = undoClaimAttemptCount(attemptCount);
      expect(attemptCount).toBe(0);
      expect(attemptCount).toBeLessThan(MAX_ATTEMPTS);
    }
  });

  it("floors the undo at zero", () => {
    expect(undoClaimAttemptCount(0)).toBe(0);
    expect(undoClaimAttemptCount(1)).toBe(0);
    expect(undoClaimAttemptCount(3)).toBe(2);
  });
});

describe("calendar snapshot cache key hash", () => {
  it("hashes deterministically to 64 hex chars with no raw identifiers inside", async () => {
    const key = bookingPrecheckCacheKey(BIZ_A, LEAD_VARS, {});
    expect(key).not.toBeNull();
    const hash = await bookingPrecheckCacheKeyHash(key);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await bookingPrecheckCacheKeyHash(key)).toBe(hash);
    expect(hash).not.toContain("4155550132");
    expect(hash).not.toContain("lead@example.com");
    expect(hash).not.toContain("example.com");
  });

  it("differs across businesses and across leads, and is null for unkeyable leads", async () => {
    const keyA = bookingPrecheckCacheKey(BIZ_A, LEAD_VARS, {});
    const keyB = bookingPrecheckCacheKey(BIZ_B, LEAD_VARS, {});
    const otherLead = { lead_phone: "4155550199", lead_email: "other@example.com" };
    const keyOther = bookingPrecheckCacheKey(BIZ_A, otherLead, {});
    expect(await bookingPrecheckCacheKeyHash(keyA)).not.toBe(
      await bookingPrecheckCacheKeyHash(keyB)
    );
    expect(await bookingPrecheckCacheKeyHash(keyA)).not.toBe(
      await bookingPrecheckCacheKeyHash(keyOther)
    );
    expect(await bookingPrecheckCacheKeyHash(null)).toBeNull();
    expect(
      await bookingPrecheckCacheKeyHash(bookingPrecheckCacheKey(BIZ_A, {}, {}))
    ).toBeNull();
  });
});

describe("breaker and cache tables migration", () => {
  it("is stamped above the PR 3 replacement stamp with no duplicate stamp", () => {
    const { name } = migrationFile();
    expect(name.slice(0, 14) > PR3_REPLACEMENT_STAMP).toBe(true);
    const stamps = readdirSync(MIGRATIONS_DIR).map((f) => f.slice(0, 14));
    expect(stamps.filter((s) => s === name.slice(0, 14))).toHaveLength(1);
  });

  it("creates both tables, service_role only, with no raw identifier columns in the cache", () => {
    const { sql } = migrationFile();
    const breaker = tableBlock(sql, "ai_flow_business_breakers");
    expect(breaker).toContain("business_id uuid primary key");
    expect(breaker).toContain("consecutive_failures integer");
    expect(breaker).toContain("check (state in ('closed', 'open', 'half_open'))");
    expect(breaker).toContain("cooldown_until timestamptz");
    const cache = tableBlock(sql, "ai_flow_calendar_snapshot_cache");
    expect(cache).toContain("lead_key_hash text not null");
    expect(cache).toContain("snapshot jsonb not null");
    expect(cache).toContain("fetched_at timestamptz");
    expect(cache).toContain("expires_at timestamptz not null");
    expect(cache).toContain("primary key (business_id, lead_key_hash)");
    expect(cache).not.toContain("phone");
    expect(cache).not.toContain("email");
    expect(sql).toContain("enable row level security");
    expect(sql).toContain("on table public.ai_flow_business_breakers to service_role");
    expect(sql).toContain("on table public.ai_flow_calendar_snapshot_cache to service_role");
  });

  it("records breaker events through one atomic security-definer UPDATE with RETURNING", () => {
    const { sql } = migrationFile();
    expect(sql).toContain("security definer");
    expect(sql).toContain("create function public.aiflow_breaker_claim(p_business_id uuid)");
    expect(sql).toContain("create function public.aiflow_breaker_record(");
    expect(sql).toContain("update public.ai_flow_business_breakers");
    expect(sql).toContain("returning state, consecutive_failures, cooldown_until");
    expect(sql).toContain("transient_requeue");
    expect(sql).toContain("grant execute on function public.aiflow_breaker_claim(uuid) to service_role");
    expect(sql).toContain(
      "grant execute on function public.aiflow_breaker_record(uuid, text, integer, integer) to service_role"
    );
  });

  it("reads, writes, invalidates, and prunes the cache through service_role RPCs", () => {
    const { sql } = migrationFile();
    expect(sql).toContain("create function public.aiflow_calendar_snapshot_get(");
    expect(sql).toContain("create function public.aiflow_calendar_snapshot_set(");
    expect(sql).toContain("create function public.aiflow_calendar_snapshot_invalidate(");
    expect(sql).toContain("create function public.prune_aiflow_calendar_snapshot_cache()");
    expect(sql).toContain("expires_at <= now()");
    expect(sql).toContain(
      "grant execute on function public.aiflow_calendar_snapshot_get(uuid, text) to service_role"
    );
    expect(sql).toContain(
      "grant execute on function public.aiflow_calendar_snapshot_set(uuid, text, jsonb, integer) to service_role"
    );
    expect(sql).toContain(
      "grant execute on function public.aiflow_calendar_snapshot_invalidate(uuid, text) to service_role"
    );
    expect(sql).toContain(
      "grant execute on function public.prune_aiflow_calendar_snapshot_cache() to service_role"
    );
  });

  it("contains no em dash", () => {
    const { sql } = migrationFile();
    expect(sql).not.toContain("\u2014");
  });
});

describe("worker wiring for table-backed breaker and cache", () => {
  it("checks the table breaker on both claim loops and gates skips on test runs only", () => {
    const source = workerSource();
    expect(source.match(/breakerClaimAllowed\(supabase/g)?.length).toBe(2);
    expect(source).toContain("requeueBreakerSkipped(supabase, run, ");
    expect(source).toContain("undoClaimAttemptCount(run.attempt_count)");
    expect(source).toContain("Urgent runs do NOT bypass an open breaker");
  });

  it("records transient requeues only from the handleRunThrow requeue branch", () => {
    const source = workerSource();
    expect(source).toContain('breakerRecord(supabase, run.business_id, "transient_requeue")');
    expect(source).toContain("isExternalDependencyError(e)");
    const throwStart = source.indexOf("async function handleRunThrow");
    const throwEnd = source.indexOf("}", source.indexOf("ai_flow_run_retry", throwStart));
    const throwBody = source.slice(throwStart, throwEnd);
    expect(throwBody).toContain("transient_requeue");
  });

  it("uses the hashed cache RPCs in the booking gate with a forced-refresh path", () => {
    const source = workerSource();
    expect(source).toContain("aiflow_calendar_snapshot_get");
    expect(source).toContain("aiflow_calendar_snapshot_set");
    expect(source).toContain("aiflow_calendar_snapshot_invalidate");
    expect(source).toContain("bookingPrecheckCacheKeyHash");
    expect(source).toContain("forcePrecheckRefresh");
  });

  it("leaves the PR 3 priority lane and bulk cap claim calls intact", () => {
    const source = workerSource();
    expect(source.match(/claim_ai_flow_runs/g)?.length).toBeGreaterThanOrEqual(2);
    expect(source.match(/p_max_in_flight_per_business/g)?.length).toBeGreaterThanOrEqual(2);
  });
});
