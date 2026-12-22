import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Source pins for the SMS reply decision gate and suppressed backstop.
 *
 * The race: the webhook inserted a pending suppressed job, the worker
 * claimed and closed it suppressed_by_ai_flow during evaluation, and the
 * later unsuppress could not undo the close. The fix spans a migration
 * (claim gate, reopening unsuppress), the webhook (decision stamp in both
 * directions), and the worker (backstop sweep). The SQL behavior itself
 * is pinned by the worker-integration suite against a real database;
 * these pins guard the structural claims unit tests cannot reach.
 */

const ROOT = join(__dirname, "..");
const migrationName = readdirSync(join(ROOT, "supabase/migrations")).find((name) =>
  name.endsWith("_sms_reply_decision_final.sql")
);
const migration = readFileSync(join(ROOT, "supabase/migrations", migrationName ?? ""), "utf8");
const webhook = readFileSync(join(ROOT, "supabase/functions/telnyx-sms-inbound/index.ts"), "utf8");
const worker = readFileSync(join(ROOT, "supabase/functions/sms-inbound-worker/index.ts"), "utf8");
const notifications = readFileSync(join(ROOT, "supabase/functions/notifications/index.ts"), "utf8");

describe("reply decision migration", () => {
  it("adds the decision, owner, and backstop marker columns plus the sweep index", () => {
    expect(migrationName).toBeTruthy();
    expect(migration).toContain("add column if not exists reply_decision_final_at timestamptz");
    expect(migration).toContain("add column if not exists suppressing_run_ids uuid[]");
    expect(migration).toContain("add column if not exists suppressed_backstop_at timestamptz");
    expect(migration).toContain("sms_inbound_jobs_suppressed_backstop_idx");
    // Historical suppressed closes are marked handled, not paged on deploy.
    expect(migration).toContain("set suppressed_backstop_at = pg_catalog.now()");
  });

  it("claim skips non-final customer jobs with a 60 second fallback, staff exempt", () => {
    const claim = migration.slice(migration.indexOf("create or replace function claim_sms_inbound_jobs"));
    expect(claim).toContain("j.staff_kind is not null");
    expect(claim).toContain("j.reply_decision_final_at is not null");
    expect(claim).toContain("j.created_at <= pg_catalog.now() - interval '60 seconds'");
    // Per-contact serialization and the quiet window survive the rewrite.
    expect(claim).toContain("reply_not_before");
    expect(claim).toContain("p.status = 'processing'");
    expect(claim).toContain("for update skip locked");
  });

  it("unsuppress reopens only a non-final suppressed close, never a flow-owned row", () => {
    const unsuppress = migration.slice(
      migration.indexOf("create or replace function public.unsuppress_and_slide_sms_reply"),
      migration.indexOf("create or replace function claim_sms_inbound_jobs")
    );
    expect(unsuppress).toContain("if v_job.suppressing_run_ids is not null then");
    expect(unsuppress).toContain("v_job.last_error is distinct from 'suppressed_by_ai_flow'");
    expect(unsuppress).toContain("v_job.reply_decision_final_at is not null");
    expect(unsuppress).toContain("status = 'pending'");
    expect(unsuppress).toContain("suppress_reply = false");
    expect(unsuppress).toContain("last_error = null");
    expect(unsuppress).toContain("reply_decision_final_at = pg_catalog.now()");
    // Lock order: the contact open set before the target row, then slide.
    expect(unsuppress.indexOf("status in ('pending', 'processing')")).toBeLessThan(
      unsuppress.indexOf("where id = v_id\n  for update")
    );
    expect(unsuppress).toContain("slide_sms_reply_window");
  });

  it("stale claimed and confirming reclaims stamp their unsuppress final", () => {
    const reclaim = migration.slice(
      migration.indexOf("create or replace function sms_reclaim_stale_processing_jobs")
    );
    expect(reclaim).toContain("suppressing_run_ids = null");
    expect(reclaim).toContain("reply_decision_final_at = now()");
    expect(reclaim).toContain("grant execute on function sms_reclaim_stale_processing_jobs(interval) to service_role");
  });

  it("grants every replaced function to service_role", () => {
    expect(migration).toContain(
      "grant execute on function public.unsuppress_and_slide_sms_reply(uuid, text, text) to service_role"
    );
    expect(migration).toContain(
      "grant execute on function public.claim_sms_inbound_jobs(integer) to service_role"
    );
  });
});

describe("webhook decision stamps", () => {
  it("evaluate returns suppressing run ids, including duplicate owners", () => {
    expect(webhook).toContain("suppressingRunIds: string[]");
    expect(webhook).toContain('.select("id").single()');
    expect(webhook).toContain('.eq("dedupe_key", ctx.eventId)');
    expect(webhook).toContain("activeRun.id");
  });

  it("known-decision inserts stamp final at insert", () => {
    // Staff gate, Safe Mode done, staff wait, duplicate audit rows, offer
    // audit row, explicit-stop settle, and the Safe Mode explicit-stop
    // deferred pending job all carry the stamp; the main customer insert
    // is the one non-final row.
    const stamps = webhook.match(/reply_decision_final_at: new Date\(\)\.toISOString\(\)/g) ?? [];
    expect(stamps.length).toBeGreaterThanOrEqual(7);
    expect(webhook).toContain("Explicit stop already stored and confirmed");
    expect(webhook).toContain("Staff decision is known at insert");
  });

  it("a taken-over claim restarts with no decision and no owner", () => {
    expect(webhook).toContain("reply_decision_final_at: null,\n            suppressing_run_ids: null");
  });
});

describe("worker backstop wiring", () => {
  it("sweeps before the claim and reports the summary", () => {
    const sweep = worker.indexOf("runSuppressedSmsBackstopSweep(supabase, supabaseUrl, serviceKey)");
    const claim = worker.indexOf('supabase.rpc("claim_sms_inbound_jobs"');
    expect(sweep).toBeGreaterThan(-1);
    expect(claim).toBeGreaterThan(sweep);
    expect(worker).toContain("backstop\n    }");
  });

  it("checks owning-run outbound evidence and delivered notifications", () => {
    expect(worker).toContain('.from("sms_outbound_log")');
    expect(worker).toContain('.in("run_id", runIds)');
    expect(worker).toContain('.eq("payload->>jobId", candidate.id)');
    // An alert stamped only with a runId must not count as handling a
    // different inbound job, so notifications match on jobId alone.
    expect(worker).not.toContain('.in("payload->>runId", runIds)');
    // Owning-run evidence carries the scheduled resume so a queued run
    // parked by sleep or quiet hours waits instead of paging the owner,
    // plus claimed_at/updated_at so the window survives the claim that
    // clears the schedule and the awaiting park that clears the claim.
    expect(worker).toContain(
      '.select("status, earliest_claim_at, claimed_at, updated_at")'
    );
    expect(worker).toContain('table: "sms_outbound_log"');
    expect(worker).toContain('table: "notifications"');
  });

  it("claims and releases the marker around the team alert", () => {
    expect(worker).toContain('.is("suppressed_backstop_at", null)');
    expect(worker).toContain('.eq("suppressed_backstop_at", claimedAtIso)');
    expect(worker).toContain("SMS_SUPPRESSED_BACKSTOP_TASK_TYPE");
  });

  it("re-reads a suppressed job before closing it, so a late unsuppress requeues", () => {
    const branch = worker.indexOf("if (job.suppress_reply) {");
    const reread = worker.indexOf("suppressed job re-read", branch);
    const close = worker.indexOf('"suppressed_by_ai_flow"', branch);
    expect(branch).toBeGreaterThan(-1);
    expect(reread).toBeGreaterThan(branch);
    expect(close).toBeGreaterThan(reread);
    expect(worker).toContain("sms_worker_suppressed_reopened");
  });

  it("JobRow carries the new columns", () => {
    expect(worker).toContain("reply_decision_final_at?: string | null");
    expect(worker).toContain("suppressing_run_ids?: string[] | null");
    expect(worker).toContain("suppressed_backstop_at?: string | null");
  });
});

describe("backstop alert routing", () => {
  it("notifications summarizes and stamps the backstop alert", () => {
    expect(notifications).toContain('record.task_type === "sms_suppressed_unhandled"');
    expect(notifications).toContain("did not reply or alert the team");
    expect(notifications).toContain("runIds: Array.isArray(record.log_payload.run_ids)");
  });
});
