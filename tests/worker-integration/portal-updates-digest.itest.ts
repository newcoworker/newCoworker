/**
 * The digest helper's counts are real PostgREST aggregations a mocked
 * builder cannot prove: per-status head counts over the business's full
 * portal_updates set, and an actionable-first table fetch. This seeds rows
 * through the service-role client against the local Supabase stack (every
 * migration applied) and calls the real loadPortalUpdatesDigest against it.
 *
 * The fail-first cases, from the #2303 review: 100 recent posted rows plus
 * one older failed row must still count and show the failure, and 80 posted
 * plus 30 pending must count all 30 pending and show them all.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb } from "./harness";
import { loadPortalUpdatesDigest } from "@/lib/portal-updates/digest";

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

type PortalRowSeed = {
  status: string;
  createdAt: string;
  leadPhone?: string | null;
};

async function seedPortalRows(
  biz: string,
  rows: PortalRowSeed[]
): Promise<string[]> {
  const inserts = rows.map((r) => {
    const runId = randomUUID();
    return {
      business_id: biz,
      run_id: runId,
      flow_id: randomUUID(),
      partner: "referral_exchange",
      state: "nurture",
      reason: "paused",
      reached: false,
      first_name: "Jim",
      lead_phone: r.leadPhone ?? "+14805551234",
      lead_email: "jim@example.com",
      idempotency_key: `${runId}:nurture:referral_exchange`,
      status: r.status,
      attempts: 0,
      dry_run: false,
      created_at: r.createdAt
    };
  });
  const { data, error } = await db.from("portal_updates").insert(inserts).select("id");
  if (error) throw new Error(`seedPortalRows: ${error.message}`);
  return (data as Array<{ id: string }>).map((row) => row.id);
}

async function rowIdsByStatus(biz: string, status: string): Promise<string[]> {
  const { data, error } = await db
    .from("portal_updates")
    .select("id")
    .eq("business_id", biz)
    .eq("status", status);
  if (error) throw new Error(`rowIdsByStatus: ${error.message}`);
  return (data as Array<{ id: string }>).map((row) => row.id);
}

describe("portal-updates digest", () => {
  it("counts and shows an older failed row behind 100 recent posted rows", async () => {
    const biz = await seedBusiness(db, "Portal digest failed");
    const posted = Array.from({ length: 100 }, (_, i) => ({
      status: "posted",
      createdAt: new Date(Date.UTC(2026, 11, 3, 0, i, 0)).toISOString()
    }));
    await seedPortalRows(biz, posted);
    const [failedId] = await seedPortalRows(biz, [
      { status: "failed", createdAt: "2026-12-02T00:00:00.000Z" }
    ]);

    const out = await loadPortalUpdatesDigest(db as never, biz);
    expect(out.counts).toEqual({
      posted: 100,
      pending: 0,
      skipped: 0,
      failed: 1,
      dryRun: 0,
      superseded: 0
    });
    // The failure is actionable, so it leads the table even though it is
    // the oldest row; the table is capped at 100 rows.
    expect(out.rows).toHaveLength(100);
    expect(out.rows[0].id).toBe(failedId);
  });

  it("counts every pending row when posted rows push past the page", async () => {
    const biz = await seedBusiness(db, "Portal digest pending");
    const posted = Array.from({ length: 80 }, (_, i) => ({
      status: "posted",
      createdAt: new Date(Date.UTC(2026, 11, 3, 0, i, 0)).toISOString()
    }));
    const pending = Array.from({ length: 30 }, (_, i) => ({
      status: "pending",
      createdAt: new Date(Date.UTC(2026, 11, 3, 1, i, 0)).toISOString()
    }));
    await seedPortalRows(biz, [...posted, ...pending]);

    const out = await loadPortalUpdatesDigest(db as never, biz);
    expect(out.counts.posted).toBe(80);
    expect(out.counts.pending).toBe(30);
    const pendingIds = await rowIdsByStatus(biz, "pending");
    const shownIds = out.rows.map((r) => r.id as string);
    expect(shownIds).toHaveLength(100);
    for (const id of pendingIds) expect(shownIds).toContain(id);
  });
});
