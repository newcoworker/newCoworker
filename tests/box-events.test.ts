import { describe, expect, it } from "vitest";
import {
  BOX_TIMELINE_SAMPLE_KINDS,
  BOX_TIMELINE_SIGNAL_KINDS,
  buildAdminTimeline,
  insertBoxEvents,
  listBoxEvents,
  redactBoxEventBody,
  type BoxEventRow
} from "@/lib/vps/box-events";

const NOW = Date.parse("2026-10-17T12:00:00.000Z");
const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";

function insertDb(opts?: { insertError?: string; pruneError?: string }) {
  const inserted: unknown[] = [];
  let cutoff = "";
  let inserts = 0;
  return {
    inserted,
    cutoff: () => cutoff,
    inserts: () => inserts,
    from: () => ({
      insert: async (rows: unknown[]) => {
        inserts += 1;
        inserted.push(...rows);
        return { error: opts?.insertError ? { message: opts.insertError } : null };
      },
      delete: () => ({
        lt: async (_column: string, value: string) => {
          cutoff = value;
          return { error: opts?.pruneError ? { message: opts.pruneError } : null };
        }
      })
    })
  };
}

function listDb(result: { data: BoxEventRow[] | null; error: { message: string } | null }) {
  const calls: string[] = [];
  const query = {
    eq: () => query,
    gte: () => query,
    in: (_column: string, values: readonly string[]) => {
      calls.push(values.join(","));
      return query;
    },
    order: () => query,
    limit: async () => result
  };
  return { calls, from: () => ({ select: () => query }) };
}

describe("redactBoxEventBody", () => {
  it("strips keys, bearers, and assignment secrets, and caps the length", () => {
    const key = "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----";
    expect(redactBoxEventBody(`prefix ${key} suffix`)).toBe("prefix [redacted key] suffix");
    const bearer = redactBoxEventBody("Authorization: Bearer abcdefghijkl");
    expect(bearer).not.toContain("abcdefghijkl");
    expect(bearer).toContain("[redacted]");
    expect(redactBoxEventBody("bearer abcdefghijkl")).toContain("bearer [redacted]");
    expect(redactBoxEventBody("api_key=supersecret")).toContain("[redacted]");
    expect(redactBoxEventBody("token: supersecret")).toContain("[redacted]");
    expect(redactBoxEventBody('password "supersecret"')).toContain("[redacted]");
    expect(redactBoxEventBody("cpu_pct=4")).toBe("cpu_pct=4");
    expect(redactBoxEventBody("x".repeat(25_000)).length).toBe(24_000);
  });
});

describe("insertBoxEvents", () => {
  it("stores a redacted row and prunes anything older than 30 days", async () => {
    const db = insertDb();
    const saved = await insertBoxEvents(
      db,
      BIZ,
      [
        {
          kind: "kernel_ring",
          observedAt: "2026-10-17T11:00:00.000Z",
          body: "token=supersecret and fine"
        }
      ],
      NOW
    );
    expect(saved).toEqual({ inserted: 1, dropped: 0 });
    expect(db.inserted[0]).toMatchObject({
      business_id: BIZ,
      kind: "kernel_ring",
      body: expect.stringContaining("[redacted]")
    });
    expect(Date.parse(db.cutoff())).toBe(NOW - 30 * 24 * 60 * 60 * 1000);
  });

  it("drops a bad kind, a bad stamp, a blank body, a far-future stamp, and the overflow", async () => {
    const db = insertDb();
    const saved = await insertBoxEvents(
      db,
      BIZ,
      [
        { kind: "nope", observedAt: "2026-10-17T11:00:00.000Z", body: "x" },
        { kind: "boot", observedAt: "not-a-date", body: "reboot" },
        { kind: "boot", observedAt: "2026-10-17T11:00:00.000Z", body: "   " },
        { kind: "boot", observedAt: "2026-10-19T12:00:00.000Z", body: "reboot" },
        { kind: "boot", observedAt: "2026-10-17T11:00:00.000Z", body: 12 as unknown as string },
        ...Array.from({ length: 20 }, () => ({
          kind: "boot",
          observedAt: "2026-10-17T11:00:00.000Z",
          body: "reboot"
        }))
      ],
      NOW
    );
    expect(saved.inserted).toBe(20);
    expect(saved.dropped).toBe(5);
  });

  it("does not insert when every event was dropped", async () => {
    const db = insertDb();
    const saved = await insertBoxEvents(
      db,
      BIZ,
      [{ kind: "nope", observedAt: "2026-10-17T11:00:00.000Z", body: "x" }],
      NOW
    );
    expect(saved).toEqual({ inserted: 0, dropped: 1 });
    expect(db.inserts()).toBe(0);
  });

  it("throws when the insert or the prune fails", async () => {
    const event = { kind: "boot", observedAt: "2026-10-17T11:00:00.000Z", body: "reboot" };
    await expect(insertBoxEvents(insertDb({ insertError: "nope" }), BIZ, [event], NOW)).rejects.toThrow(
      "insertBoxEvents: nope"
    );
    await expect(insertBoxEvents(insertDb({ pruneError: "locked" }), BIZ, [event], NOW)).rejects.toThrow(
      "insertBoxEvents prune: locked"
    );
  });
});

describe("listBoxEvents", () => {
  it("returns rows and can filter kinds", async () => {
    const row: BoxEventRow = {
      id: "1",
      business_id: BIZ,
      kind: "boot",
      observed_at: "2026-10-17T11:00:00.000Z",
      body: "reboot",
      created_at: "2026-10-17T11:00:01.000Z"
    };
    const db = listDb({ data: [row], error: null });
    expect(await listBoxEvents(db, BIZ, "2026-10-01T00:00:00.000Z")).toEqual([row]);
    expect(await listBoxEvents(db, BIZ, "2026-10-01T00:00:00.000Z", { kinds: ["boot"], limit: 5 })).toEqual([
      row
    ]);
    expect(db.calls).toEqual(["boot"]);
    const empty = listDb({ data: null, error: null });
    expect(await listBoxEvents(empty, BIZ, "2026-10-01T00:00:00.000Z", { kinds: [] })).toEqual([]);
  });

  it("throws on a read error", async () => {
    const db = listDb({ data: null, error: { message: "down" } });
    await expect(listBoxEvents(db, BIZ, "2026-10-01T00:00:00.000Z")).rejects.toThrow("listBoxEvents: down");
  });
});

describe("buildAdminTimeline", () => {
  it("marks events near an outage and names the cause", () => {
    const built = buildAdminTimeline(
      [
        { observedAt: "2026-10-17T11:00:00.000Z", kind: "kernel_ring", body: "Out of memory" },
        { observedAt: "2026-10-17T08:00:00.000Z", kind: "host_metrics", body: "cpu_pct=1" },
        { observedAt: "nope", kind: "boot", body: "reboot" }
      ],
      [
        { at: "not-a-date", label: "ignored" },
        { at: "2026-10-17T11:05:00.000Z", label: "voice_bridge_stale" },
        { at: "2026-10-17T11:06:00.000Z", label: "later" }
      ]
    );
    expect(built.likelyCause).toBe("The kernel OOM killer ran, or a container was OOM-killed.");
    expect(built.entries[0]).toMatchObject({ kind: "kernel_ring", nearOutage: true, outageLabel: "voice_bridge_stale" });
    expect(built.entries.find((entry) => entry.kind === "host_metrics")?.nearOutage).toBe(false);
    expect(built.entries.find((entry) => entry.kind === "boot")?.nearOutage).toBe(false);
    expect(BOX_TIMELINE_SIGNAL_KINDS).not.toContain("host_metrics");
    expect(BOX_TIMELINE_SIGNAL_KINDS).not.toContain("container_stats");
    expect(BOX_TIMELINE_SIGNAL_KINDS).not.toContain("ntp");
    expect(BOX_TIMELINE_SIGNAL_KINDS).not.toContain("disk_health");
    expect(BOX_TIMELINE_SIGNAL_KINDS).not.toContain("bridge_log");
    expect(BOX_TIMELINE_SIGNAL_KINDS).toContain("boot");
    expect(BOX_TIMELINE_SAMPLE_KINDS).toEqual([
      "host_metrics",
      "container_stats",
      "ntp",
      "disk_health",
      "bridge_log"
    ]);
  });

  it("sorts undated rows without throwing", () => {
    const built = buildAdminTimeline(
      [
        { observedAt: "nope", kind: "journal_excerpt", body: "a" },
        { observedAt: "also", kind: "journal_excerpt", body: "b" }
      ],
      []
    );
    expect(built.entries).toHaveLength(2);
    expect(built.likelyCause).toBe("No single cause stood out in the shipped evidence.");
  });
});
