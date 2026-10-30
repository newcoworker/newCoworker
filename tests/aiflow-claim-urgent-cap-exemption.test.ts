import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isUrgentAiFlowTrigger } from "../supabase/functions/_shared/ai_flows/run_urgency";

/**
 * Central scheduling part 1 (PR 3), Product Owner changes on draft
 * PR #2159:
 *
 *   (a) the priority lane is real: every enqueue path marks
 *       time-sensitive runs is_urgent=true through the single helper in
 *       supabase/functions/_shared/ai_flows/run_urgency.ts;
 *   (b) urgent runs are exempt from the per-business bulk cap: the cap
 *       counts running non-urgent runs plus the run's position among
 *       that business's non-urgent queued runs, and urgent runs claim
 *       with no cap check.
 *
 * What this file proves without a database (it runs in the normal unit
 * suite):
 *   - the helper classifies each documented urgent and non-urgent
 *     trigger, and defaults unknown triggers to the normal lane;
 *   - the new migration exists, is stamped above the PR #2159 stamp,
 *     recreates the 3-arg claim with the exemption predicate in both
 *     the locking select and the update, and preserves the PR #2130 /
 *     #2137 / #2159 behavior around it;
 *   - every enqueue path wires the helper (or an explicit bulk
 *     opt-out), so no path decides urgency on its own;
 *   - a spec model transcription of the new SQL semantics pins the
 *     exemption: urgent claims at the cap, the cap still holds for
 *     non-urgent runs, and running urgent runs do not consume the
 *     non-urgent cap.
 *
 * The database proof itself lives in
 * tests/worker-integration/aiflow-fair-claim.itest.ts (local Supabase
 * stack in CI), because only Postgres can prove the window-function
 * ordering, the lock recheck, and the cap counting.
 */

const ROOT = join(__dirname, "..");
const MIGRATIONS_DIR = join(ROOT, "supabase", "migrations");

function migrationFile(): { name: string; sql: string } {
  const names = readdirSync(MIGRATIONS_DIR).filter((f) =>
    f.endsWith("_aiflow_claim_urgent_cap_exemption.sql")
  );
  expect(names).toHaveLength(1);
  const name = names[0] as string;
  return { name, sql: readFileSync(join(MIGRATIONS_DIR, name), "utf8") };
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

describe("priority lane classification helper", () => {
  it("marks inbound customer messages urgent", () => {
    expect(isUrgentAiFlowTrigger({ channel: "email" })).toBe(true);
    expect(isUrgentAiFlowTrigger({ channel: "tenant_email" })).toBe(true);
    expect(isUrgentAiFlowTrigger({ channel: "sms" })).toBe(true);
    expect(isUrgentAiFlowTrigger({}, { channelHint: "sms" })).toBe(true);
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "instagram_dm" })).toBe(true);
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "facebook_messenger" })).toBe(true);
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "whatsapp" })).toBe(true);
  });

  it("marks new and live lead follow-ups urgent", () => {
    expect(isUrgentAiFlowTrigger({ channel: "contact_created" })).toBe(true);
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "facebook_lead_ads" })).toBe(true);
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "homelight" })).toBe(true);
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "contact_form" })).toBe(true);
  });

  it("marks booking and live interaction runs urgent", () => {
    expect(isUrgentAiFlowTrigger({ channel: "calendar" })).toBe(true);
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "acuity" })).toBe(true);
    expect(isUrgentAiFlowTrigger({ channel: "inbound_call_completed" })).toBe(true);
  });

  it("keeps campaign, bulk, scheduled, and internal runs in the normal lane", () => {
    expect(isUrgentAiFlowTrigger({ channel: "schedule" })).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "birthday" })).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "manual" })).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "tag_changed" })).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "owner_assigned" })).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "voice" })).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "prospect_outreach" })).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "backlog_import" })).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "instagram_comment" })).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "facebook_comment" })).toBe(false);
  });

  it("defaults unknown, missing, and unprovable triggers to the normal lane", () => {
    expect(isUrgentAiFlowTrigger({ channel: "webhook", from: "some_bridge" })).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "webhook" })).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "mystery" })).toBe(false);
    expect(isUrgentAiFlowTrigger({})).toBe(false);
    expect(isUrgentAiFlowTrigger(null)).toBe(false);
    expect(isUrgentAiFlowTrigger(undefined)).toBe(false);
    expect(isUrgentAiFlowTrigger("sms" as never)).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: 42 })).toBe(false);
  });

  it("never lets backfill batches or test runs take the lane", () => {
    expect(isUrgentAiFlowTrigger({ channel: "email", backfill_skip_existing: "1" })).toBe(false);
    expect(
      isUrgentAiFlowTrigger({ channel: "sms", backfill_skip_existing: "1" }, { channelHint: "sms" })
    ).toBe(false);
    expect(isUrgentAiFlowTrigger({ channel: "manual", test_mode: true })).toBe(false);
  });
});

describe("urgent cap exemption migration", () => {
  it("is stamped above the PR #2159 stamp with no duplicate stamp", () => {
    const { name } = migrationFile();
    const stamp = name.slice(0, 14);
    expect(stamp > "20261029234214").toBe(true);
    const stamps = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .map((f) => f.slice(0, 14));
    expect(stamps.filter((s) => s === stamp)).toHaveLength(1);
  });

  it("recreates the 3-arg claim with the service_role grant", () => {
    const { sql } = migrationFile();
    const body = norm(sql);
    expect(body).toContain("drop function if exists public.claim_ai_flow_runs(integer, uuid, integer)");
    expect(body).toContain(
      "create function public.claim_ai_flow_runs( p_limit int default 5, p_business_id uuid default null, p_max_in_flight_per_business int default 10 )"
    );
    expect(body).toContain(
      "grant execute on function public.claim_ai_flow_runs(integer, uuid, integer) to service_role"
    );
  });

  it("exempts urgent runs from the cap in both the locking select and the update", () => {
    const { sql } = migrationFile();
    const body = norm(sql);
    expect(body).toContain(
      "count(*) filter (where not r.is_urgent)::int as running_non_urgent_count"
    );
    const exempt =
      "(k.is_urgent or p_max_in_flight_per_business is null or k.running_non_urgent_count + k.rn <= greatest(1, p_max_in_flight_per_business))";
    const occurrences = body.split(exempt).length - 1;
    expect(occurrences).toBe(2);
    expect(body).not.toContain("k.running_count + k.claim_seq");
  });

  it("preserves the priority ordering and fair-claim behavior", () => {
    const { sql } = migrationFile();
    const body = norm(sql);
    expect(body).toContain("partition by r.business_id, r.is_urgent order by r.created_at, r.id");
    expect(body).toContain("order by k.is_urgent desc, k.rn, k.created_at, k.id");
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

describe("every enqueue path wires the single urgency rule", () => {
  it("the Node funnel classifies the trigger with an explicit override", () => {
    const db = read("src/lib/ai-flows/db.ts");
    expect(db).toContain('from "../../../supabase/functions/_shared/ai_flows/run_urgency"');
    expect(db).toContain("const isUrgent = input.isUrgent ?? isUrgentAiFlowTrigger(input.trigger);");
    expect(db).toContain("is_urgent: isUrgent,");
  });

  it("the lead-backlog import opts out on both of its enqueue paths", () => {
    const backlog = read("src/lib/ai-flows/lead-backlog.ts");
    const occurrences = backlog.split("isUrgent: false,").length - 1;
    expect(occurrences).toBe(2);
    const webhook = read("src/lib/ai-flows/webhook-events.ts");
    expect(webhook).toContain("isUrgent: options?.isUrgent,");
  });

  it("the direct edge and worker inserts use the helper", () => {
    const telnyx = read("supabase/functions/telnyx-sms-inbound/index.ts");
    expect(telnyx).toContain('from "../_shared/ai_flows/run_urgency.ts"');
    expect(telnyx).toContain('isUrgentAiFlowTrigger(smsTrigger, { channelHint: "sms" })');
    const contactEvents = read("supabase/functions/_shared/ai_flows/contact_events.ts");
    expect(contactEvents).toContain('from "./run_urgency.ts"');
    expect(contactEvents).toContain("is_urgent: isUrgentAiFlowTrigger(scope),");
    const worker = read("supabase/functions/ai-flow-worker/index.ts");
    expect(worker).toContain('from "../_shared/ai_flows/run_urgency.ts"');
    expect(worker).toContain("isUrgentAiFlowTrigger(scheduleTrigger)");
    expect(worker).toContain("isUrgentAiFlowTrigger(birthdayTrigger)");
    const inboundCall = read("src/lib/ai-flows/inbound-call-completed.ts");
    expect(inboundCall).toContain("is_urgent: isUrgentAiFlowTrigger(scope),");
  });

  it("the live-database integration test carries the exemption cases", () => {
    const itest = read("tests/worker-integration/aiflow-fair-claim.itest.ts");
    expect(itest).toContain("claims an urgent run for a business at its bulk cap");
    expect(itest).toContain("does not count running urgent runs against the non-urgent bulk cap");
  });
});

type SpecRun = {
  id: string;
  business: string;
  urgent: boolean;
  createdAt: number;
};

/**
 * Transcription of the new SQL semantics: per-(business, priority) rank
 * rn, claim order urgent desc then rn then createdAt, and the cap
 * predicate (urgent exempt; otherwise running non-urgent count plus
 * the run's non-urgent rank within its business must stay within the
 * cap). See the helper test header: this pins semantics, it does not
 * execute SQL.
 */
function specClaim(
  queued: SpecRun[],
  runningNonUrgentByBusiness: Record<string, number>,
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
  const eligible = queued.filter((run) => {
    if (run.urgent) return true;
    if (cap === null) return true;
    return (runningNonUrgentByBusiness[run.business] ?? 0) + (rn.get(run.id) ?? 0) <= cap;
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

describe("urgent cap exemption spec model", () => {
  it("an urgent run still claims when the business is at its bulk cap", () => {
    const claimed = specClaim(
      [
        { id: "plain-1", business: "capped", urgent: false, createdAt: 0 },
        { id: "plain-2", business: "capped", urgent: false, createdAt: 1 },
        { id: "urgent-1", business: "capped", urgent: true, createdAt: 2 },
        { id: "free-1", business: "free", urgent: false, createdAt: 3 }
      ],
      { capped: 2 },
      10,
      2
    );
    expect(claimed).toEqual(["urgent-1", "free-1"]);
  });

  it("the bulk cap still holds for non-urgent runs", () => {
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

  it("running urgent runs do not consume the non-urgent cap", () => {
    // The count this model takes is the running NON-URGENT count: a
    // business with urgent runs in flight but zero non-urgent runs in
    // flight passes 0 here, which is exactly the SQL's filter.
    const claimed = specClaim(
      [
        { id: "plain-1", business: "biz", urgent: false, createdAt: 0 },
        { id: "plain-2", business: "biz", urgent: false, createdAt: 1 }
      ],
      { biz: 0 },
      10,
      2
    );
    expect(claimed).toEqual(["plain-1", "plain-2"]);
  });

  it("urgent round-robin fairness still holds at the cap", () => {
    const claimed = specClaim(
      [
        { id: "a1", business: "a", urgent: true, createdAt: 0 },
        { id: "a2", business: "a", urgent: true, createdAt: 1 },
        { id: "b1", business: "b", urgent: true, createdAt: 2 }
      ],
      { a: 10, b: 10 },
      3,
      2
    );
    expect(claimed).toEqual(["a1", "b1", "a2"]);
  });
});
