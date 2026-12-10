/**
 * The knowledge_conflicts table, its columns, its kind check, and its RLS
 * posture are real predicates. A mocked builder cannot prove the table
 * exists or that anon cannot read it. This seeds a business and a conflict
 * row with the service-role client and asserts the persisted shape, then
 * proves the anon key sees nothing.
 */
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { beforeAll, describe, expect, it } from "vitest";
import {
  claimConflictDispatch,
  claimConflictResolution,
  markConflictAlerted,
  markConflictResolved,
  releaseConflictDispatch,
  releaseConflictResolution
} from "@/lib/knowledge-contradictions/store";
import { seedBusiness, serviceDb, SUPABASE_URL } from "./harness";

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

function anonKey(): string {
  const key = process.env.ITEST_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
  if (!key) {
    throw new Error(
      "ITEST_ANON_KEY is not set. Export the anon key from `supabase status`. The service role bypasses RLS."
    );
  }
  return key;
}

function anonClient(): SupabaseClient {
  return createClient(SUPABASE_URL, anonKey(), {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

const CONFLICT_VALUES = [
  {
    displayValue: "$100/week",
    displayValues: ["$100/week"],
    normalized: (100 * 52) / 12,
    locations: [{ source: "identity", location: "identity.md", excerpt: "$100/week", ref: { kind: "identity" } }]
  },
  {
    displayValue: "$200/week",
    displayValues: ["$200/week"],
    normalized: (200 * 52) / 12,
    locations: [
      {
        source: "flow",
        location: "flow KYP Leads",
        excerpt: "$200/week",
        ref: { kind: "flow", flowId: "flow-1", flowName: "KYP Leads", stepId: "s1", field: "body" }
      }
    ]
  }
];

describe("knowledge_conflicts table", () => {
  it("stores and returns a conflict row with its values, status, and timestamps", async () => {
    const biz = await seedBusiness(db, "Knowledge conflicts KYP");
    const { data, error } = await db
      .from("knowledge_conflicts")
      .insert({
        business_id: biz,
        fact_key: "price",
        fact_label: "price",
        kind: "price",
        values: CONFLICT_VALUES,
        status: "open"
      })
      .select()
      .single();
    expect(error).toBeNull();
    expect(data.id).toBeTruthy();
    expect(data.business_id).toBe(biz);
    expect(data.fact_key).toBe("price");
    expect(data.values).toHaveLength(2);
    expect(data.values[0].displayValue).toBe("$100/week");
    expect(data.status).toBe("open");
    expect(data.detected_at).toBeTruthy();
    expect(data.resolved_at).toBeNull();

    const { data: read, error: readErr } = await db
      .from("knowledge_conflicts")
      .select("*")
      .eq("business_id", biz)
      .eq("status", "open");
    expect(readErr).toBeNull();
    expect(read).toHaveLength(1);
    expect(read?.[0]?.id).toBe(data.id);
  });

  it("accepts a dismissed status and rejects an unknown one", async () => {
    const biz = await seedBusiness(db, "Knowledge conflicts dismissed status");
    const { data, error } = await db
      .from("knowledge_conflicts")
      .insert({
        business_id: biz,
        fact_key: "price",
        fact_label: "price",
        kind: "price",
        values: CONFLICT_VALUES,
        status: "dismissed"
      })
      .select()
      .single();
    expect(error).toBeNull();
    expect(data.status).toBe("dismissed");
    const { error: bad } = await db.from("knowledge_conflicts").insert({
      business_id: biz,
      fact_key: "price",
      fact_label: "price",
      kind: "price",
      values: CONFLICT_VALUES,
      status: "ignored"
    });
    expect(bad).not.toBeNull();
    expect(bad?.message).toMatch(/check constraint|violates check/i);
  });

  it("rejects an unknown kind through the check constraint", async () => {
    const biz = await seedBusiness(db, "Knowledge conflicts kind check");
    const { error } = await db.from("knowledge_conflicts").insert({
      business_id: biz,
      fact_key: "price",
      fact_label: "price",
      kind: "not_a_kind",
      values: CONFLICT_VALUES,
      status: "open"
    });
    expect(error).not.toBeNull();
    expect(error?.message).toMatch(/check constraint|violates check/i);
  });

  it("keeps anon clients out: RLS is on and no policy lets anon read rows", async () => {
    const biz = await seedBusiness(db, "Knowledge conflicts RLS");
    const { error: insErr } = await db.from("knowledge_conflicts").insert({
      business_id: biz,
      fact_key: "price",
      fact_label: "price",
      kind: "price",
      values: CONFLICT_VALUES,
      status: "open"
    });
    expect(insErr).toBeNull();

    // RLS is on with no policy for anon, so the Data API returns 42501
    // (permission denied), not an empty result. That is the proof.
    const { data, error } = await anonClient()
      .from("knowledge_conflicts")
      .select("id")
      .eq("business_id", biz);
    expect(error?.code).toBe("42501");
    expect(data).toBeNull();
  });

  it("keeps authenticated clients out too: no policy lets any login read rows", async () => {
    // The table is service-role only: RLS is on with no policy for any
    // role, so even a signed-in user gets 42501. The owner-only gate
    // lives in the API route (ctx.role), not in RLS, and no login can
    // bypass it through the Data API.
    const biz = await seedBusiness(db, "Knowledge conflicts RLS authenticated");
    const { error: insErr } = await db.from("knowledge_conflicts").insert({
      business_id: biz,
      fact_key: "price",
      fact_label: "price",
      kind: "price",
      values: CONFLICT_VALUES,
      status: "open"
    });
    expect(insErr).toBeNull();

    const email = `kc-auth-${randomUUID().slice(0, 8)}@example.com`;
    const loginSecret = randomUUID();
    const created = await db.auth.admin.createUser({
      email,
      password: loginSecret,
      email_confirm: true
    });
    expect(created.error).toBeNull();
    const userId = created.data.user?.id ?? "";
    expect(userId).not.toBe("");
    try {
      const signer = anonClient();
      const signed = await signer.auth.signInWithPassword({ email, password: loginSecret });
      expect(signed.error).toBeNull();
      expect(signed.data.session).not.toBeNull();
      const authenticated = anonClient();
      const session = await authenticated.auth.setSession({
        access_token: signed.data.session?.access_token ?? "",
        refresh_token: signed.data.session?.refresh_token ?? ""
      });
      expect(session.error).toBeNull();
      const { data, error } = await authenticated
        .from("knowledge_conflicts")
        .select("id")
        .eq("business_id", biz);
      expect(error?.code).toBe("42501");
      expect(data).toBeNull();
    } finally {
      await db.auth.admin.deleteUser(userId);
    }
  });

  it("round 6: the dispatch claim is atomic against real Postgres", async () => {
    // The claim's truth is a PostgREST predicate (.is null) plus an
    // update-returning row count, so only the real database can prove
    // it: a mocked builder would happily return whatever it was told.
    const biz = await seedBusiness(db, "Knowledge conflicts dispatch claim");
    const { data: row, error: insErr } = await db
      .from("knowledge_conflicts")
      .insert({
        business_id: biz,
        fact_key: "price",
        fact_label: "price",
        kind: "price",
        values: CONFLICT_VALUES,
        status: "open"
      })
      .select()
      .single();
    expect(insErr).toBeNull();

    const readRow = async () => {
      const { data, error } = await db
        .from("knowledge_conflicts")
        .select("dispatched_at, alerted_at")
        .eq("id", row.id)
        .single();
      expect(error).toBeNull();
      return data as { dispatched_at: string | null; alerted_at: string | null };
    };

    // First claim wins and stamps dispatched_at.
    expect(await claimConflictDispatch(row.id, db)).toBe(true);
    expect((await readRow()).dispatched_at).not.toBeNull();
    expect((await readRow()).alerted_at).toBeNull();
    // Second claim loses: the row is already claimed.
    expect(await claimConflictDispatch(row.id, db)).toBe(false);
    // A release clears the claim, so a fresh claim wins again.
    await releaseConflictDispatch(row.id, db);
    expect((await readRow()).dispatched_at).toBeNull();
    expect(await claimConflictDispatch(row.id, db)).toBe(true);
    // Once alerted, the claim can never win again, and a release
    // never clears a row that already alerted.
    await markConflictAlerted(row.id, db);
    expect(await claimConflictDispatch(row.id, db)).toBe(false);
    await releaseConflictDispatch(row.id, db);
    const kept = await readRow();
    expect(kept.dispatched_at).not.toBeNull();
    expect(kept.alerted_at).not.toBeNull();
  });

  it("round 11: the resolution claim is atomic against real Postgres", async () => {
    // The claim's truth is a PostgREST predicate (status open and no
    // live claim: claimed_by null or claimed_at older than the TTL)
    // plus an update-returning row count, so only the real database
    // can prove it: a mocked builder would happily return whatever
    // it was told. Same shape as the round 6 dispatch claim, with
    // the claim in its own columns instead of a stamp.
    const biz = await seedBusiness(db, "Knowledge conflicts resolution claim");
    const { data: row, error: insErr } = await db
      .from("knowledge_conflicts")
      .insert({
        business_id: biz,
        fact_key: "price",
        fact_label: "price",
        kind: "price",
        values: CONFLICT_VALUES,
        status: "open"
      })
      .select()
      .single();
    expect(insErr).toBeNull();

    const readRow = async () => {
      const { data, error } = await db
        .from("knowledge_conflicts")
        .select("status, resolved_by, resolution_claimed_by, resolution_claimed_at")
        .eq("id", row.id)
        .single();
      expect(error).toBeNull();
      return data as {
        status: string;
        resolved_by: string | null;
        resolution_claimed_by: string | null;
        resolution_claimed_at: string | null;
      };
    };

    // First claim wins and stamps resolution_claimed_by with the
    // actor; resolved_by stays null until the resolution is recorded.
    expect(await claimConflictResolution(row.id, "owner-1", db)).toBe(true);
    expect((await readRow()).resolution_claimed_by).toBe("owner-1");
    expect((await readRow()).resolution_claimed_at).not.toBeNull();
    expect((await readRow()).resolved_by).toBeNull();
    expect((await readRow()).status).toBe("open");
    // Second claim loses: the row is already claimed.
    expect(await claimConflictResolution(row.id, "owner-2", db)).toBe(false);
    // A release by another actor clears nothing, so the claim stands.
    await releaseConflictResolution(row.id, "owner-2", db);
    expect((await readRow()).resolution_claimed_by).toBe("owner-1");
    // A release by the claiming actor clears the claim, so a fresh
    // claim by another actor wins again.
    await releaseConflictResolution(row.id, "owner-1", db);
    expect((await readRow()).resolution_claimed_by).toBeNull();
    expect((await readRow()).resolution_claimed_at).toBeNull();
    expect(await claimConflictResolution(row.id, "owner-2", db)).toBe(true);
    // Round 12: a claim older than the TTL can be taken again.
    // Backdate owner-2's claim past the TTL, so a third actor wins
    // it. This also proves the expiry clause parses against real
    // PostgREST.
    const { error: backdateErr } = await db
      .from("knowledge_conflicts")
      .update({ resolution_claimed_at: new Date(Date.now() - 11 * 60 * 1000).toISOString() })
      .eq("id", row.id);
    expect(backdateErr).toBeNull();
    expect(await claimConflictResolution(row.id, "owner-3", db)).toBe(true);
    // Hand the claim back to owner-2 so the mark below matches it.
    await releaseConflictResolution(row.id, "owner-3", db);
    expect(await claimConflictResolution(row.id, "owner-2", db)).toBe(true);
    // Once resolved, the claim can never win again, and a release
    // never clears a row that already resolved.
    await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-2", edits: [], resolvedAt: new Date().toISOString() },
      db
    );
    expect(await claimConflictResolution(row.id, "owner-3", db)).toBe(false);
    await releaseConflictResolution(row.id, "owner-2", db);
    const kept = await readRow();
    expect(kept.resolved_by).toBe("owner-2");
    expect(kept.resolution_claimed_by).toBeNull();
    expect(kept.resolution_claimed_at).toBeNull();
    expect(kept.status).toBe("resolved");
  });
});
