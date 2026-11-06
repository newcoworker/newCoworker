/**
 * record_calendar_circuit takes a row lock. Parallel timeouts must not
 * lose increments, and a timeout must not replace a half-open probe.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { seedBusiness, serviceDb, SUPABASE_URL } from "./harness";
import { useLocalStackEnv } from "./guarded-fetch";
import {
  emptyCircuit,
  noteWorkerPrecheckTimeout
} from "../../supabase/functions/_shared/ai_flows/calendar_circuit";

let db: SupabaseClient;

beforeAll(() => {
  useLocalStackEnv(SUPABASE_URL);
  db = serviceDb();
});

async function noteTimeout(businessId: string, now: string) {
  const { data, error } = await db.rpc("record_calendar_circuit", {
    p_business_id: businessId,
    p_op: "timeout",
    p_calendar_key: "precheck:worker-timeout",
    p_now: now
  });
  if (error) throw new Error(error.message);
  return data as {
    changed: boolean;
    opened: boolean;
    state: string;
    failure_count: number;
    failing_key: string | null;
  };
}

describe("calendar circuit timeout lock", () => {
  it("is not executable by anon or authenticated, and the table has no tenant policy", async () => {
    const url = process.env.ITEST_DB_URL;
    if (!url) {
      throw new Error(
        "ITEST_DB_URL is not set. Privilege checks need the session-mode database URL from supabase status (port 54322)."
      );
    }
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      const { rows } = await client.query<{
        rls: boolean;
        anon_exec: boolean;
        auth_exec: boolean;
        service_exec: boolean;
        public_exec: boolean;
        policies: string;
        anon_select: boolean;
        auth_select: boolean;
      }>(
        `select c.relrowsecurity as rls,
                has_function_privilege('anon', 'public.record_calendar_circuit(uuid,text,text,timestamptz)', 'execute') as anon_exec,
                has_function_privilege('authenticated', 'public.record_calendar_circuit(uuid,text,text,timestamptz)', 'execute') as auth_exec,
                has_function_privilege('service_role', 'public.record_calendar_circuit(uuid,text,text,timestamptz)', 'execute') as service_exec,
                (p.proacl::text ~ '(^|[{,])=X/') as public_exec,
                (select count(*) from pg_policies where schemaname = 'public' and tablename = 'calendar_circuit_breakers')::text as policies,
                has_table_privilege('anon', 'public.calendar_circuit_breakers', 'select') as anon_select,
                has_table_privilege('authenticated', 'public.calendar_circuit_breakers', 'select') as auth_select
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
           join pg_proc p on p.proname = 'record_calendar_circuit'
           join pg_namespace pn on pn.oid = p.pronamespace and pn.nspname = 'public'
          where n.nspname = 'public' and c.relname = 'calendar_circuit_breakers'`
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        rls: true,
        anon_exec: false,
        auth_exec: false,
        service_exec: true,
        public_exec: false,
        policies: "0",
        anon_select: false,
        auth_select: false
      });
    } finally {
      await client.end();
    }
  });

  it("matches the in-process timeout rules, then serializes a burst", async () => {
    const businessId = await seedBusiness(db, "Circuit timeout lockstep");
    let view = emptyCircuit();
    const start = Date.parse("2026-10-31T16:00:00.000Z");
    for (let i = 0; i < 3; i += 1) {
      const nowMs = start + i * 1000;
      const ts = noteWorkerPrecheckTimeout(view, nowMs);
      const sql = await noteTimeout(businessId, new Date(nowMs).toISOString());
      expect(sql.state).toBe(ts.row.state);
      expect(sql.failure_count).toBe(ts.row.failureCount);
      expect(sql.opened).toBe(ts.opened);
      expect(sql.failing_key).toBe(ts.row.failingKey);
      view = ts.row;
    }

    const burst = await seedBusiness(db, "Circuit timeout burst");
    const now = new Date().toISOString();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => noteTimeout(burst, now))
    );
    const row = await db
      .from("calendar_circuit_breakers")
      .select("state, failure_count, failing_key")
      .eq("business_id", burst)
      .single();
    expect(row.error).toBeNull();
    expect(row.data).toMatchObject({
      state: "open",
      failure_count: 3,
      failing_key: "precheck:worker-timeout"
    });
    expect(results.filter((item) => item.opened)).toHaveLength(1);

    const quiet = await seedBusiness(db, "Circuit timeout pair");
    await Promise.all([noteTimeout(quiet, now), noteTimeout(quiet, now)]);
    const pair = await db
      .from("calendar_circuit_breakers")
      .select("state, failure_count")
      .eq("business_id", quiet)
      .single();
    expect(pair.data).toMatchObject({ state: "closed", failure_count: 2 });
  });

  it("leaves an open row and a half-open probe untouched", async () => {
    const openId = await seedBusiness(db, "Circuit timeout open");
    const now = new Date().toISOString();
    const opened = await db.from("calendar_circuit_breakers").insert({
      business_id: openId,
      state: "open",
      failure_count: 3,
      failing_key: "events:primary",
      open_until: new Date(Date.now() + 60_000).toISOString(),
      probe_id: null
    });
    expect(opened.error).toBeNull();
    const openResult = await noteTimeout(openId, now);
    expect(openResult.changed).toBe(false);
    const openRow = await db
      .from("calendar_circuit_breakers")
      .select("state, failure_count, failing_key")
      .eq("business_id", openId)
      .single();
    expect(openRow.data).toMatchObject({
      state: "open",
      failure_count: 3,
      failing_key: "events:primary"
    });

    const probeId = await seedBusiness(db, "Circuit timeout probe");
    const probing = await db.from("calendar_circuit_breakers").insert({
      business_id: probeId,
      state: "half_open",
      failure_count: 3,
      failing_key: "events:primary",
      probe_id: "run-probe",
      probe_until: new Date(Date.now() + 30_000).toISOString(),
      open_until: new Date(Date.now() + 60_000).toISOString()
    });
    expect(probing.error).toBeNull();
    await noteTimeout(probeId, now);
    const probeRow = await db
      .from("calendar_circuit_breakers")
      .select("state, probe_id, failure_count")
      .eq("business_id", probeId)
      .single();
    expect(probeRow.data).toMatchObject({
      state: "half_open",
      probe_id: "run-probe",
      failure_count: 3
    });
  });
});
