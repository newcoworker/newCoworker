import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { seedBusiness, serviceDb } from "./harness";

/**
 * Fair claim + expiry for the Meta Conversion Leads outbox, against the
 * local stack. A mocked query builder cannot prove that an unready
 * business is absent from the claim, that next_attempt_at is honored, or
 * that the batch is round-robin rather than oldest-50.
 */
describe("meta capi drain claim (fairness, readiness, expiry)", () => {
  const db = serviceDb();
  const businessIds: string[] = [];
  const NOW = new Date("2026-10-07T12:00:00.000Z");
  const MIN = new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000);

  async function business(name: string): Promise<string> {
    const id = await seedBusiness(db, name);
    businessIds.push(id);
    return id;
  }

  async function connect(
    businessId: string,
    over: Record<string, unknown> = {}
  ): Promise<void> {
    const { error } = await db.from("meta_connections").insert({
      business_id: businessId,
      status: "active",
      is_active: true,
      capi_enabled: true,
      dataset_id: "ds-itest",
      page_token_encrypted: "enc:v1:itest-page-token",
      ...over
    });
    if (error) throw new Error(`seed connection: ${error.message}`);
  }

  async function enqueue(
    businessId: string,
    rows: Array<{
      key: string;
      createdAt: string;
      eventTime?: string;
      nextAttempt?: string | null;
      status?: string;
    }>
  ): Promise<void> {
    const { error } = await db.from("meta_capi_events").insert(
      rows.map((row) => ({
        business_id: businessId,
        contact_e164: "+16025550100",
        event_name: "Booked",
        event_time: row.eventTime ?? new Date(NOW.getTime() - 60_000).toISOString(),
        dedupe_key: row.key,
        created_at: row.createdAt,
        status: row.status ?? "pending",
        next_attempt_at: row.nextAttempt ?? null
      }))
    );
    if (error) throw new Error(`seed events: ${error.message}`);
  }

  function at(offsetMs: number): string {
    return new Date(NOW.getTime() + offsetMs).toISOString();
  }

  async function claim(limit: number) {
    const { data, error } = await db.rpc("claim_meta_capi_events", {
      p_limit: limit,
      p_now: NOW.toISOString(),
      p_min_event_time: MIN.toISOString()
    });
    if (error) throw new Error(`claim: ${error.message}`);
    return (data ?? []) as Array<{ id: string; business_id: string; dedupe_key: string; status: string }>;
  }

  afterEach(async () => {
    if (businessIds.length === 0) return;
    await db.from("meta_capi_events").delete().in("business_id", businessIds);
    await db.from("meta_connections").delete().in("business_id", businessIds);
  });

  afterAll(async () => {
    if (businessIds.length === 0) return;
    await db.from("businesses").delete().in("id", businessIds);
  });

  it("does not claim an unready tenant ahead of a ready one", async () => {
    const unready = await business("CAPI unready");
    const ready = await business("CAPI ready");
    await connect(unready, { dataset_id: null, page_token_encrypted: null });
    await connect(ready);
    await enqueue(unready, [
      { key: `old-${randomUUID()}`, createdAt: at(-10 * 60_000) },
      { key: `older-${randomUUID()}`, createdAt: at(-20 * 60_000) }
    ]);
    const readyKey = `ready-${randomUUID()}`;
    await enqueue(ready, [{ key: readyKey, createdAt: at(-60_000) }]);

    const rows = await claim(50);
    expect(rows.map((r) => r.dedupe_key)).toEqual([readyKey]);
    expect(rows.every((r) => r.status === "sending")).toBe(true);

    const { data: left } = await db
      .from("meta_capi_events")
      .select("status")
      .eq("business_id", unready);
    expect(left).toEqual([
      expect.objectContaining({ status: "pending" }),
      expect.objectContaining({ status: "pending" })
    ]);
  });

  it("skips every not-ready connection shape and a future next_attempt_at", async () => {
    const shapes: Array<Record<string, unknown>> = [
      { dataset_id: null },
      { dataset_id: "   " },
      { capi_enabled: false },
      { is_active: false },
      { status: "pending" },
      { page_token_encrypted: null },
      { page_token_encrypted: "" }
    ];
    const ready = await business("CAPI ready shape");
    await connect(ready);
    const readyKey = `shape-ready-${randomUUID()}`;
    const futureKey = `shape-future-${randomUUID()}`;
    const dueKey = `shape-due-${randomUUID()}`;
    await enqueue(ready, [
      { key: futureKey, createdAt: at(-30 * 60_000), nextAttempt: at(60 * 60_000) },
      { key: dueKey, createdAt: at(-5 * 60_000), nextAttempt: at(-60_000) },
      { key: readyKey, createdAt: at(-60_000) }
    ]);
    for (const shape of shapes) {
      const id = await business(`CAPI shape ${JSON.stringify(shape)}`);
      await connect(id, shape);
      await enqueue(id, [{ key: `shape-${randomUUID()}`, createdAt: at(-60 * 60_000) }]);
    }

    const rows = await claim(50);
    expect(rows.map((r) => r.dedupe_key).sort()).toEqual([dueKey, readyKey].sort());
    expect(rows.every((r) => r.business_id === ready)).toBe(true);
  });

  it("round-robins a contested batch and gives a lone tenant the whole batch", async () => {
    const tenants = [
      await business("CAPI fair A"),
      await business("CAPI fair B"),
      await business("CAPI fair C")
    ];
    for (const id of tenants) await connect(id);
    const keys: Record<string, string[]> = {};
    for (const [index, id] of tenants.entries()) {
      const mine = [0, 1, 2, 3, 4].map((n) => `fair-${index}-${n}-${randomUUID()}`);
      keys[id] = mine;
      await enqueue(
        id,
        mine.map((key, n) => ({
          key,
          // Tenant 0 is oldest, then 1, then 2. Five events each.
          createdAt: at(-(60 - index * 10) * 60_000 + n * 1000)
        }))
      );
    }

    const rows = await claim(4);
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.business_id, (counts.get(row.business_id) ?? 0) + 1);
    // rn first: one from each tenant, then a second from the oldest tenant.
    // RETURNING order is not the pick order, so compare the set.
    expect(counts.get(tenants[0])).toBe(2);
    expect(counts.get(tenants[1])).toBe(1);
    expect(counts.get(tenants[2])).toBe(1);
    expect(rows.map((r) => r.dedupe_key).sort()).toEqual(
      [keys[tenants[0]][0], keys[tenants[1]][0], keys[tenants[2]][0], keys[tenants[0]][1]].sort()
    );

    // The rest of tenant 0 is still pending. Alone, the next claim fills
    // from that backlog (the other two still have pending rows, so this
    // checks the order, not solitude). Reset the others by deleting them.
    await db.from("meta_capi_events").delete().in("business_id", [tenants[1], tenants[2]]);
    const alone = await claim(50);
    expect(alone.every((r) => r.business_id === tenants[0])).toBe(true);
    expect(alone.map((r) => r.dedupe_key).sort()).toEqual(keys[tenants[0]].slice(2).sort());
  });

  it("counts a business with two ready connections once in the fair claim", async () => {
    // Multi-Meta-Page (PR 2 of 6): the ready query must select distinct
    // business_id. Without it, the business's duplicate ready rows probe
    // its events twice, the duplicates consume the batch limit, and the
    // claim comes back under-filled while the other tenant waits.
    const multi = await business("CAPI multi-connection");
    const single = await business("CAPI single-connection");
    // Two ready connections for one business, each on its own Page. The
    // partial unique index allows at most one unfinished add, so both
    // rows carry a distinct page_id.
    await connect(multi, { page_id: "page-multi-1" });
    await connect(multi, { page_id: "page-multi-2" });
    await connect(single, { page_id: "page-single-1" });
    const multiKeys = [0, 1, 2].map((n) => `multi-${n}-${randomUUID()}`);
    const singleKeys = [0, 1, 2].map((n) => `single-${n}-${randomUUID()}`);
    await enqueue(
      multi,
      multiKeys.map((key, n) => ({ key, createdAt: at(-10 * 60_000 + n * 1000) }))
    );
    await enqueue(
      single,
      singleKeys.map((key, n) => ({ key, createdAt: at(-9 * 60_000 + n * 1000) }))
    );

    const rows = await claim(3);
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.business_id, (counts.get(row.business_id) ?? 0) + 1);
    // rn first: each tenant's oldest, then the oldest tenant's second.
    // RETURNING order is not the pick order, so compare the set.
    expect(rows.length).toBe(3);
    expect(counts.get(multi)).toBe(2);
    expect(counts.get(single)).toBe(1);
    expect(rows.map((r) => r.dedupe_key).sort()).toEqual(
      [multiKeys[0], singleKeys[0], multiKeys[1]].sort()
    );
  });

  it("clamps the batch size and does not claim the same row twice", async () => {
    const id = await business("CAPI clamp");
    await connect(id);
    const keys = [0, 1, 2].map((n) => `clamp-${n}-${randomUUID()}`);
    await enqueue(
      id,
      keys.map((key, n) => ({ key, createdAt: at(-((3 - n) * 60_000)) }))
    );

    const one = await claim(0);
    expect(one.map((r) => r.dedupe_key)).toEqual([keys[0]]);

    const again = await claim(50);
    expect(again.map((r) => r.dedupe_key).sort()).toEqual([keys[1], keys[2]].sort());

    const third = await claim(10000);
    expect(third).toEqual([]);
  });

  it("caps a claim at 200 when the caller asks for more", async () => {
    const id = await business("CAPI upper cap");
    await connect(id);
    await enqueue(
      id,
      Array.from({ length: 201 }, (_, n) => ({
        key: `upper-${n}-${randomUUID()}`,
        createdAt: at(-(201 - n) * 1000)
      }))
    );
    const claimed = await claim(10000);
    expect(claimed).toHaveLength(200);
    const { count, error } = await db
      .from("meta_capi_events")
      .select("id", { count: "exact", head: true })
      .eq("business_id", id)
      .eq("status", "pending");
    if (error) throw new Error(`count pending: ${error.message}`);
    expect(count).toBe(1);
  });

  it("expires pending rows past the window, including unready ones, and still claims the boundary", async () => {
    const ready = await business("CAPI expire ready");
    const unready = await business("CAPI expire unready");
    await connect(ready);
    await connect(unready, { dataset_id: null });
    const oldKey = `old-${randomUUID()}`;
    const boundaryKey = `boundary-${randomUUID()}`;
    const unreadyOld = `unready-old-${randomUUID()}`;
    await enqueue(ready, [
      { key: oldKey, createdAt: at(-8 * 24 * 60 * 60_000), eventTime: at(-8 * 24 * 60 * 60_000) },
      { key: boundaryKey, createdAt: MIN.toISOString(), eventTime: MIN.toISOString() }
    ]);
    await enqueue(unready, [
      {
        key: unreadyOld,
        createdAt: at(-9 * 24 * 60 * 60_000),
        eventTime: at(-9 * 24 * 60 * 60_000)
      }
    ]);

    const { data: expired, error } = await db.rpc("expire_stale_meta_capi_events", {
      p_min_event_time: MIN.toISOString(),
      p_limit: 1
    });
    if (error) throw new Error(`expire: ${error.message}`);
    expect(expired).toBe(1);

    const { data: rest, error: restErr } = await db.rpc("expire_stale_meta_capi_events", {
      p_min_event_time: MIN.toISOString(),
      p_limit: 1000
    });
    if (restErr) throw new Error(`expire rest: ${restErr.message}`);
    expect(rest).toBe(1);

    const { data: statuses } = await db
      .from("meta_capi_events")
      .select("dedupe_key, status, next_attempt_at")
      .in("dedupe_key", [oldKey, boundaryKey, unreadyOld]);
    const byKey = new Map(
      (statuses ?? []).map((row) => [
        (row as { dedupe_key: string }).dedupe_key,
        row as { status: string; next_attempt_at: string | null }
      ])
    );
    expect(byKey.get(oldKey)?.status).toBe("expired");
    expect(byKey.get(unreadyOld)?.status).toBe("expired");
    expect(byKey.get(oldKey)?.next_attempt_at).toBeNull();
    expect(byKey.get(boundaryKey)?.status).toBe("pending");

    const rows = await claim(10);
    expect(rows.map((r) => r.dedupe_key)).toEqual([boundaryKey]);
  });

  it("lets only one of two concurrent claims take each row", async () => {
    const id = await business("CAPI race");
    await connect(id);
    const keys = [0, 1, 2, 3].map((n) => `race-${n}-${randomUUID()}`);
    await enqueue(
      id,
      keys.map((key, n) => ({ key, createdAt: at(-(n + 1) * 60_000) }))
    );

    const [a, b] = await Promise.all([claim(4), claim(4)]);
    const ids = [...a, ...b].map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThan(0);

    const { data } = await db
      .from("meta_capi_events")
      .select("id, status")
      .eq("business_id", id);
    const sending = (data ?? []).filter((row) => (row as { status: string }).status === "sending");
    expect(sending).toHaveLength(ids.length);
  });

  it("reopens only in-window skips that carry the historical identifier error", async () => {
    const id = await business("CAPI reopen");
    const freshKey = `fresh-${randomUUID()}`;
    const secondKey = `second-${randomUUID()}`;
    const staleKey = `stale-${randomUUID()}`;
    const otherKey = `other-${randomUUID()}`;
    const historical = "no meta lead identifiers for this contact";
    const { error } = await db.from("meta_capi_events").insert([
      {
        business_id: id,
        contact_e164: "+16025550100",
        event_name: "New Lead",
        event_time: at(-2 * 24 * 60 * 60_000),
        dedupe_key: freshKey,
        created_at: at(-2 * 24 * 60 * 60_000),
        status: "skipped",
        last_error: historical
      },
      {
        business_id: id,
        contact_e164: "+16025550100",
        event_name: "Contacted",
        event_time: at(-3 * 24 * 60 * 60_000),
        dedupe_key: secondKey,
        created_at: at(-3 * 24 * 60 * 60_000),
        status: "skipped",
        last_error: historical
      },
      {
        business_id: id,
        contact_e164: "+16025550100",
        event_name: "New Lead",
        event_time: at(-8 * 24 * 60 * 60_000),
        dedupe_key: staleKey,
        created_at: at(-8 * 24 * 60 * 60_000),
        status: "skipped",
        last_error: historical
      },
      {
        business_id: id,
        contact_e164: "+16025550100",
        event_name: "New Lead",
        event_time: at(-60_000),
        dedupe_key: otherKey,
        created_at: at(-60_000),
        status: "skipped",
        last_error: "no hashable email or phone"
      }
    ]);
    if (error) throw new Error(`seed skipped: ${error.message}`);

    const { data: count, error: rpcErr } = await db.rpc("reopen_skipped_meta_capi_events", {
      p_min_event_time: MIN.toISOString(),
      p_last_error: historical,
      p_limit: 1
    });
    if (rpcErr) throw new Error(`reopen: ${rpcErr.message}`);
    expect(count).toBe(1);

    // A zero limit is clamped to 1, so the remaining in-window row still moves.
    const { data: clamped, error: clampErr } = await db.rpc("reopen_skipped_meta_capi_events", {
      p_min_event_time: MIN.toISOString(),
      p_last_error: historical,
      p_limit: 0
    });
    if (clampErr) throw new Error(`reopen clamp: ${clampErr.message}`);
    expect(clamped).toBe(1);

    const { data: rows, error: readErr } = await db
      .from("meta_capi_events")
      .select("dedupe_key, status, last_error, next_attempt_at, claimed_at")
      .eq("business_id", id);
    if (readErr) throw new Error(`read: ${readErr.message}`);
    const byKey = new Map(
      (rows ?? []).map((row) => [
        (row as { dedupe_key: string }).dedupe_key,
        row as {
          status: string;
          last_error: string | null;
          next_attempt_at: string | null;
          claimed_at: string | null;
        }
      ])
    );
    expect(byKey.get(freshKey)?.status).toBe("pending");
    expect(byKey.get(secondKey)?.status).toBe("pending");
    expect(byKey.get(freshKey)?.last_error).toBeNull();
    expect(byKey.get(freshKey)?.claimed_at).toBeNull();
    expect(byKey.get(freshKey)?.next_attempt_at).toBeTruthy();
    expect(byKey.get(staleKey)?.status).toBe("skipped");
    expect(byKey.get(staleKey)?.last_error).toBe(historical);
    expect(byKey.get(otherKey)?.status).toBe("skipped");
    expect(byKey.get(otherKey)?.last_error).toBe("no hashable email or phone");

    const { data: again, error: againErr } = await db.rpc("reopen_skipped_meta_capi_events", {
      p_min_event_time: MIN.toISOString(),
      p_last_error: historical,
      p_limit: 10000
    });
    if (againErr) throw new Error(`reopen again: ${againErr.message}`);
    expect(again).toBe(0);
  });
});
