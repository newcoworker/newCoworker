/**
 * Central scheduling part 2 (PR 4): per-business calendar snapshot cache
 * plus per-business circuit breaker for the central ai-flow-worker.
 *
 * What this file proves without a database (it runs in the normal unit
 * suite):
 *   - the cache reuses a booked/clear read inside its TTL and refreshes
 *     after expiry, never serves a stale-forever snapshot, never caches
 *     an unread read, and never leaks a snapshot across businesses or
 *     across leads (the key is business plus the exact lead identifiers
 *     the booking-precheck route matches on);
 *   - the breaker trips at a configurable consecutive-failure threshold,
 *     stops claims for that business only, keeps other businesses
 *     claiming, allows a trial after a configurable cooldown, resumes
 *     on trial success, and re-trips on continued failure;
 *   - the worker wires both in (cache in front of the booking gate with
 *     a forced-refresh path, breaker after both claim calls with a
 *     requeue that burns no attempt), and the PR 3 priority lane and
 *     bulk cap calls are untouched.
 *
 * The worker's serve loop itself is not executed here (it needs Deno
 * and a Supabase client); the wiring assertions below pin the exact
 * integration points, and the pure modules carry the behavior.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bookingPrecheckCacheKey,
  CALENDAR_SNAPSHOT_TTL_MS_DEFAULT,
  createBusinessCalendarSnapshotCache,
  resolveCalendarSnapshotTtlMs
} from "../supabase/functions/_shared/ai_flows/business_calendar_snapshot";
import {
  BREAKER_COOLDOWN_MS_DEFAULT,
  BREAKER_FAILURE_THRESHOLD_DEFAULT,
  createBusinessCircuitBreaker,
  resolveBreakerCooldownMs,
  resolveBreakerFailureThreshold
} from "../supabase/functions/_shared/ai_flows/business_circuit_breaker";
import type { BookingPrecheckRead } from "../supabase/functions/_shared/ai_flows/booking_precheck_hold";

const BOOKED: BookingPrecheckRead = { kind: "booked" };
const CLEAR: BookingPrecheckRead = { kind: "clear" };
const UNREAD: BookingPrecheckRead = { kind: "unread", cause: "timeout" };

const BIZ_A = "11111111-1111-1111-1111-111111111111";
const BIZ_B = "22222222-2222-2222-2222-222222222222";
const LEAD_VARS = {
  lead_phone: "4155550132",
  lead_email: "lead@example.com",
  lead_name: "Jane Doe"
};
const EMPTY_TRIGGER = {};

function workerSource(): string {
  return readFileSync(
    join(__dirname, "..", "supabase", "functions", "ai-flow-worker", "index.ts"),
    "utf8"
  );
}

function moduleSource(name: string): string {
  return readFileSync(
    join(__dirname, "..", "supabase", "functions", "_shared", "ai_flows", name),
    "utf8"
  );
}

function countOccurrences(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

describe("calendar snapshot cache", () => {
  it("reuses a booked read inside its TTL and refreshes after expiry", () => {
    const cache = createBusinessCalendarSnapshotCache(60_000);
    const key = bookingPrecheckCacheKey(BIZ_A, LEAD_VARS, EMPTY_TRIGGER);
    expect(key).not.toBeNull();
    expect(cache.set(key, BOOKED, 1000)).toBe(true);
    expect(cache.get(key, 1000 + 59_999)).toEqual(BOOKED);
    expect(cache.get(key, 1000 + 60_000)).toBeNull();
    expect(cache.size()).toBe(0);
  });

  it("reuses a clear read inside its TTL and overwrites on a fresh set", () => {
    const cache = createBusinessCalendarSnapshotCache(60_000);
    const key = bookingPrecheckCacheKey(BIZ_A, LEAD_VARS, EMPTY_TRIGGER);
    expect(cache.set(key, CLEAR, 500)).toBe(true);
    expect(cache.get(key, 600)).toEqual(CLEAR);
    expect(cache.set(key, BOOKED, 700)).toBe(true);
    expect(cache.get(key, 800)).toEqual(BOOKED);
  });

  it("misses on unknown keys and null keys, and falls back to live fetch", () => {
    const cache = createBusinessCalendarSnapshotCache(60_000);
    expect(cache.get("no-such-key", 1000)).toBeNull();
    expect(cache.get(null, 1000)).toBeNull();
    // The gate's fallback shape: a miss means fetch live, then store.
    let fetches = 0;
    const gateRead = (key: string | null, nowMs: number): BookingPrecheckRead => {
      const cached = cache.get(key, nowMs);
      if (cached) return cached;
      fetches += 1;
      const read = CLEAR;
      cache.set(key, read, nowMs);
      return read;
    };
    const key = bookingPrecheckCacheKey(BIZ_A, LEAD_VARS, EMPTY_TRIGGER);
    expect(gateRead(key, 1000)).toEqual(CLEAR);
    expect(gateRead(key, 2000)).toEqual(CLEAR);
    expect(fetches).toBe(1);
    expect(gateRead(key, 1000 + 60_000)).toEqual(CLEAR);
    expect(fetches).toBe(2);
  });

  it("never caches an unread read and invalidates on a fresh unread", () => {
    const cache = createBusinessCalendarSnapshotCache(60_000);
    const key = bookingPrecheckCacheKey(BIZ_A, LEAD_VARS, EMPTY_TRIGGER);
    expect(cache.set(key, UNREAD, 1000)).toBe(false);
    expect(cache.get(key, 1001)).toBeNull();
    expect(cache.size()).toBe(0);
    expect(cache.set(key, CLEAR, 2000)).toBe(true);
    cache.invalidate(key);
    expect(cache.get(key, 2001)).toBeNull();
    expect(cache.size()).toBe(0);
  });

  it("never leaks a snapshot across businesses", () => {
    const cache = createBusinessCalendarSnapshotCache(60_000);
    const keyA = bookingPrecheckCacheKey(BIZ_A, LEAD_VARS, EMPTY_TRIGGER);
    const keyB = bookingPrecheckCacheKey(BIZ_B, LEAD_VARS, EMPTY_TRIGGER);
    expect(keyA).not.toBeNull();
    expect(keyB).not.toBeNull();
    expect(keyA).not.toBe(keyB);
    expect(cache.set(keyA, BOOKED, 1000)).toBe(true);
    expect(cache.get(keyB, 1001)).toBeNull();
    expect(cache.get(keyA, 1001)).toEqual(BOOKED);
  });

  it("never leaks a snapshot across leads of one business", () => {
    const otherLead = { ...LEAD_VARS, lead_phone: "4155550143" };
    const keyA = bookingPrecheckCacheKey(BIZ_A, LEAD_VARS, EMPTY_TRIGGER);
    const keyOther = bookingPrecheckCacheKey(BIZ_A, otherLead, EMPTY_TRIGGER);
    expect(keyA).not.toBe(keyOther);
    const nameVariant = { ...LEAD_VARS, lead_name: "John Smith" };
    expect(bookingPrecheckCacheKey(BIZ_A, nameVariant, EMPTY_TRIGGER)).not.toBe(keyA);
    const otherEmail = { ...LEAD_VARS, lead_email: "other@example.com" };
    expect(bookingPrecheckCacheKey(BIZ_A, otherEmail, EMPTY_TRIGGER)).not.toBe(keyA);
  });

  it("keys one lead identically regardless of identifier order, case, or source", () => {
    const reordered = {
      contact_phone: "4155550132",
      customer_email: "lead@example.com",
      customer_name: "Jane Doe"
    };
    const upperEmail = { ...LEAD_VARS, lead_email: "LEAD@Example.com" };
    const triggerPhone = { from: "4155550132" };
    const base = bookingPrecheckCacheKey(BIZ_A, LEAD_VARS, EMPTY_TRIGGER);
    expect(bookingPrecheckCacheKey(BIZ_A, reordered, EMPTY_TRIGGER)).toBe(base);
    expect(bookingPrecheckCacheKey(BIZ_A, upperEmail, EMPTY_TRIGGER)).toBe(base);
    expect(bookingPrecheckCacheKey(BIZ_A, {}, triggerPhone)).not.toBeNull();
    expect(
      bookingPrecheckCacheKey(
        BIZ_A,
        { lead_email: "lead@example.com", lead_name: "Jane Doe" },
        triggerPhone
      )
    ).toBe(bookingPrecheckCacheKey(BIZ_A, LEAD_VARS, EMPTY_TRIGGER));
  });

  it("refuses keys for leads that cannot be keyed safely", () => {
    expect(bookingPrecheckCacheKey(BIZ_A, { lead_name: "Jane Doe" }, EMPTY_TRIGGER)).toBeNull();
    expect(bookingPrecheckCacheKey(BIZ_A, { lead_phone: "not a phone" }, EMPTY_TRIGGER)).toBeNull();
    expect(bookingPrecheckCacheKey(BIZ_A, { lead_phone: "" }, EMPTY_TRIGGER)).toBeNull();
    expect(bookingPrecheckCacheKey(BIZ_A, {}, EMPTY_TRIGGER)).toBeNull();
    expect(bookingPrecheckCacheKey("", LEAD_VARS, EMPTY_TRIGGER)).toBeNull();
  });

  it("resolves the TTL from env values, with zero disabling the cache", () => {
    expect(CALENDAR_SNAPSHOT_TTL_MS_DEFAULT).toBe(300_000);
    expect(resolveCalendarSnapshotTtlMs(undefined)).toBe(300_000);
    expect(resolveCalendarSnapshotTtlMs("60000")).toBe(60_000);
    expect(resolveCalendarSnapshotTtlMs("90.9")).toBe(90);
    expect(resolveCalendarSnapshotTtlMs("not-a-number")).toBe(300_000);
    expect(resolveCalendarSnapshotTtlMs("-5")).toBe(300_000);
    expect(resolveCalendarSnapshotTtlMs("0")).toBe(0);
    const disabled = createBusinessCalendarSnapshotCache(0);
    const key = bookingPrecheckCacheKey(BIZ_A, LEAD_VARS, EMPTY_TRIGGER);
    expect(disabled.set(key, CLEAR, 1000)).toBe(false);
    expect(disabled.get(key, 1001)).toBeNull();
  });
});

describe("business circuit breaker", () => {
  it("starts closed and allows claims", () => {
    const breaker = createBusinessCircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
    expect(breaker.claimAllowed(BIZ_A, 0)).toBe(true);
    expect(breaker.status(BIZ_A, 0)).toEqual({
      state: "closed",
      consecutiveFailures: 0,
      openUntilMs: null
    });
  });

  it("trips at the threshold and stops claims for that business only", () => {
    const breaker = createBusinessCircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
    breaker.recordFailure(BIZ_A, 100);
    breaker.recordFailure(BIZ_A, 200);
    expect(breaker.claimAllowed(BIZ_A, 300)).toBe(true);
    breaker.recordFailure(BIZ_A, 300);
    expect(breaker.claimAllowed(BIZ_A, 301)).toBe(false);
    expect(breaker.status(BIZ_A, 301)).toEqual({
      state: "open",
      consecutiveFailures: 3,
      openUntilMs: 1300
    });
    expect(breaker.claimAllowed(BIZ_B, 301)).toBe(true);
    expect(breaker.status(BIZ_B, 301).state).toBe("closed");
  });

  it("a tripped breaker overrides priority: urgent runs skip too, others proceed", () => {
    const breaker = createBusinessCircuitBreaker({ failureThreshold: 2, cooldownMs: 60_000 });
    breaker.recordFailure(BIZ_A, 0);
    breaker.recordFailure(BIZ_A, 10);
    const runs = [
      { id: "urgent-a", businessId: BIZ_A, urgent: true },
      { id: "normal-b", businessId: BIZ_B, urgent: false },
      { id: "normal-a", businessId: BIZ_A, urgent: false }
    ];
    const decisions = runs.map((run) => ({
      id: run.id,
      decision: breaker.claimAllowed(run.businessId, 20) ? "execute" : "skip"
    }));
    expect(decisions).toEqual([
      { id: "urgent-a", decision: "skip" },
      { id: "normal-b", decision: "execute" },
      { id: "normal-a", decision: "skip" }
    ]);
  });

  it("allows a trial after cooldown and resumes on success", () => {
    const breaker = createBusinessCircuitBreaker({ failureThreshold: 2, cooldownMs: 1000 });
    breaker.recordFailure(BIZ_A, 0);
    breaker.recordFailure(BIZ_A, 10);
    expect(breaker.claimAllowed(BIZ_A, 1009)).toBe(false);
    expect(breaker.status(BIZ_A, 1009).state).toBe("open");
    expect(breaker.status(BIZ_A, 1010).state).toBe("halfOpen");
    expect(breaker.claimAllowed(BIZ_A, 1010)).toBe(true);
    expect(breaker.status(BIZ_A, 1011).state).toBe("halfOpen");
    breaker.recordSuccess(BIZ_A);
    expect(breaker.status(BIZ_A, 1012)).toEqual({
      state: "closed",
      consecutiveFailures: 0,
      openUntilMs: null
    });
    expect(breaker.claimAllowed(BIZ_A, 1012)).toBe(true);
  });

  it("re-trips immediately when the trial keeps failing", () => {
    const breaker = createBusinessCircuitBreaker({ failureThreshold: 2, cooldownMs: 1000 });
    breaker.recordFailure(BIZ_A, 0);
    breaker.recordFailure(BIZ_A, 10);
    expect(breaker.claimAllowed(BIZ_A, 1010)).toBe(true);
    breaker.recordFailure(BIZ_A, 1020);
    expect(breaker.claimAllowed(BIZ_A, 1021)).toBe(false);
    expect(breaker.status(BIZ_A, 1021)).toEqual({
      state: "open",
      consecutiveFailures: 2,
      openUntilMs: 2020
    });
  });

  it("a success below the threshold resets the consecutive count", () => {
    const breaker = createBusinessCircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
    breaker.recordFailure(BIZ_A, 0);
    breaker.recordFailure(BIZ_A, 10);
    breaker.recordSuccess(BIZ_A);
    breaker.recordFailure(BIZ_A, 20);
    breaker.recordFailure(BIZ_A, 30);
    expect(breaker.claimAllowed(BIZ_A, 40)).toBe(true);
    breaker.recordFailure(BIZ_A, 40);
    expect(breaker.claimAllowed(BIZ_A, 41)).toBe(false);
  });

  it("failures and successes while open do not move the cooldown", () => {
    const breaker = createBusinessCircuitBreaker({ failureThreshold: 1, cooldownMs: 1000 });
    breaker.recordFailure(BIZ_A, 0);
    expect(breaker.status(BIZ_A, 10).openUntilMs).toBe(1000);
    breaker.recordFailure(BIZ_A, 500);
    breaker.recordSuccess(BIZ_A);
    expect(breaker.status(BIZ_A, 600)).toEqual({
      state: "open",
      consecutiveFailures: 1,
      openUntilMs: 1000
    });
    expect(breaker.claimAllowed(BIZ_A, 999)).toBe(false);
    expect(breaker.claimAllowed(BIZ_A, 1000)).toBe(true);
  });

  it("resolves threshold and cooldown from env values", () => {
    expect(BREAKER_FAILURE_THRESHOLD_DEFAULT).toBe(5);
    expect(BREAKER_COOLDOWN_MS_DEFAULT).toBe(900_000);
    expect(resolveBreakerFailureThreshold(undefined)).toBe(5);
    expect(resolveBreakerFailureThreshold("3")).toBe(3);
    expect(resolveBreakerFailureThreshold("2.9")).toBe(2);
    expect(resolveBreakerFailureThreshold("0")).toBe(5);
    expect(resolveBreakerFailureThreshold("abc")).toBe(5);
    expect(resolveBreakerCooldownMs(undefined)).toBe(900_000);
    expect(resolveBreakerCooldownMs("60000")).toBe(60_000);
    expect(resolveBreakerCooldownMs("0")).toBe(0);
    expect(resolveBreakerCooldownMs("-1")).toBe(900_000);
    expect(resolveBreakerCooldownMs("abc")).toBe(900_000);
    const floored = createBusinessCircuitBreaker({ failureThreshold: 0, cooldownMs: -5 });
    for (let i = 0; i < 4; i += 1) floored.recordFailure(BIZ_A, i);
    expect(floored.claimAllowed(BIZ_A, 10)).toBe(true);
    floored.recordFailure(BIZ_A, 10);
    expect(floored.claimAllowed(BIZ_A, 11)).toBe(false);
  });
});

describe("worker wiring", () => {
  it("reads the cache and breaker env vars", () => {
    const source = workerSource();
    expect(source).toContain("AIFLOW_CALENDAR_SNAPSHOT_TTL_MS");
    expect(source).toContain("AIFLOW_BREAKER_FAILURE_THRESHOLD");
    expect(source).toContain("AIFLOW_BREAKER_COOLDOWN_MS");
  });

  it("checks the breaker on both claim loops and requeues skips without burning an attempt", () => {
    const source = workerSource();
    expect(countOccurrences(source, "breakerClaimAllowed(supabase")).toBe(2);
    expect(source).toContain("requeueBreakerSkipped");
    expect(source).toContain("breakerSkipped");
    expect(source).toContain("undoClaimAttemptCount(run.attempt_count)");
  });

  it("records breaker failures on terminal failure and successes on completion", () => {
    const source = workerSource();
    expect(source).toContain("recordBreakerFailureForRun");
    expect(source).toContain('breakerRecord(supabase, run.business_id, "success")');
    expect(source).toContain('breakerRecord(supabase, run.business_id, "failure")');
    expect(source).toContain("isTestRunRow");
  });

  it("puts the snapshot cache in front of the booking gate with a forced-refresh path", () => {
    const source = workerSource();
    expect(source).toContain("aiflow_calendar_snapshot_get");
    expect(source).toContain("aiflow_calendar_snapshot_set");
    expect(source).toContain("aiflow_calendar_snapshot_invalidate");
    expect(source).toContain("bookingPrecheckCacheKeyHash");
    expect(source).toContain("forcePrecheckRefresh");
    expect(source).toContain("BOOKING_PRECHECK_UNREAD_SINCE_VAR");
    expect(source).toContain("bookingPrecheckCacheKey");
  });

  it("leaves the PR 3 priority lane and bulk cap claim calls intact", () => {
    const source = workerSource();
    expect(countOccurrences(source, "p_max_in_flight_per_business")).toBeGreaterThanOrEqual(2);
    expect(countOccurrences(source, "claim_ai_flow_runs")).toBeGreaterThanOrEqual(2);
  });

  it("new modules contain no em dash", () => {
    const emDash = "\u2014";
    expect(moduleSource("business_calendar_snapshot.ts")).not.toContain(emDash);
    expect(moduleSource("business_circuit_breaker.ts")).not.toContain(emDash);
  });
});
