import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BOX_TIMELINE_ANCHOR_KINDS,
  BOX_TIMELINE_REPEAT_KINDS,
  BOX_TIMELINE_SAMPLE_KINDS,
  buildAdminTimeline,
  insertBoxEvents,
  listBoxEvents,
  redactBoxEventBody,
  selectTimelineEntries,
  type BoxEventRow,
  type TimelineEntry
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
    or: (filter: string) => {
      calls.push(filter);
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

  it("redacts fake PEM blocks, two blocks, and an unterminated block", () => {
    const fake = ["AAAA", "BBBB", "CCCC"].join("\n");
    const block = `-----BEGIN RSA PRIVATE KEY-----\n${fake}\n-----END RSA PRIVATE KEY-----`;
    expect(redactBoxEventBody(`prefix ${block} suffix`)).toBe("prefix [redacted key] suffix");
    expect(redactBoxEventBody(`${block} middle ${block}`)).toBe("[redacted key] middle [redacted key]");
    expect(redactBoxEventBody(`prefix -----BEGIN RSA PRIVATE KEY-----\n${fake} tail`)).toBe(
      "prefix [redacted key]"
    );
  });

  it("leaves a non-key PEM block alone", () => {
    const cert = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
    expect(redactBoxEventBody(cert)).toBe(cert);
  });

  it("skips a non-key END line and redacts through the real END", () => {
    const fake = ["AAAA", "BBBB"].join("\n");
    const input =
      `-----BEGIN RSA PRIVATE KEY-----\n${fake}\n-----END CERTIFICATE-----\n${fake}\n` +
      "-----END RSA PRIVATE KEY-----";
    expect(redactBoxEventBody(input)).toBe("[redacted key]");
  });

  it("redacts many unterminated key blocks in linear time", () => {
    const input = ("-----BEGIN RSA PRIVATE KEY-----\n" + "x".repeat(100)).repeat(5000);
    const started = performance.now();
    const out = redactBoxEventBody(input);
    expect(performance.now() - started).toBeLessThan(50);
    expect(out).toBe("[redacted key]");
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
    const needles = listDb({ data: [row], error: null });
    await listBoxEvents(needles, BIZ, "2026-10-01T00:00:00.000Z", {
      kinds: ["kernel_ring"],
      bodyNeedles: ["out of memory", ","]
    });
    expect(needles.calls).toEqual(["kernel_ring", "body.ilike.*out of memory*"]);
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
      ],
      Date.parse("2026-10-17T12:00:00.000Z")
    );
    expect(built.likelyCause).toBe("The kernel OOM killer ran, or a container was OOM-killed.");
    expect(built.entries[0]).toMatchObject({ kind: "kernel_ring", nearOutage: true, outageLabel: "voice_bridge_stale" });
    expect(built.entries.find((entry) => entry.kind === "host_metrics")?.nearOutage).toBe(false);
    expect(built.entries.find((entry) => entry.kind === "boot")?.nearOutage).toBe(false);
    expect(BOX_TIMELINE_ANCHOR_KINDS).toContain("boot");
    expect(BOX_TIMELINE_ANCHOR_KINDS).not.toContain("host_metrics");
    expect(BOX_TIMELINE_REPEAT_KINDS).not.toContain("host_metrics");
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
    expect(built.likelyCause).toBe("No box evidence has been shipped yet.");
  });

  it("keeps a days-old boot on the list and out of the cause line", () => {
    const now = Date.parse("2026-10-17T12:00:00.000Z");
    const old = buildAdminTimeline(
      [
        { observedAt: "2026-10-14T12:00:00.000Z", kind: "boot", body: "packages_pending=yes" },
        { observedAt: "2026-10-17T13:00:00.000Z", kind: "boot", body: "future" },
        { observedAt: "2026-10-17T11:30:00.000Z", kind: "host_metrics", body: "cpu_pct=4" }
      ],
      [],
      now
    );
    expect(old.entries.filter((entry) => entry.kind === "boot")).toHaveLength(2);
    expect(old.likelyCause).toBe("No single cause stood out in the shipped evidence.");
    const recent = buildAdminTimeline(
      [{ observedAt: "2026-10-17T11:00:00.000Z", kind: "boot", body: "packages_pending=yes" }],
      [],
      now
    );
    expect(recent.likelyCause).toBe("The box rebooted.");
  });
});

function entry(partial: Pick<TimelineEntry, "at" | "kind" | "body">): TimelineEntry {
  return { nearOutage: false, outageLabel: null, ...partial };
}

describe("selectTimelineEntries", () => {
  it("keeps an old boot and spreads two hours of host samples", () => {
    const metrics = Array.from({ length: 120 }, (_, index) =>
      entry({
        at: new Date(Date.parse("2026-10-17T12:00:00.000Z") - index * 60_000).toISOString(),
        kind: "host_metrics",
        body: `cpu=${index}`
      })
    );
    const boot = entry({ at: "2026-10-17T06:00:00.000Z", kind: "boot", body: "packages_pending=no" });
    const logs = Array.from({ length: 10 }, (_, index) =>
      entry({
        at: new Date(Date.parse("2026-10-17T11:00:00.000Z") - index * 60_000).toISOString(),
        kind: "bridge_log",
        body: `log ${index}`
      })
    );
    const picked = selectTimelineEntries([boot, { ...boot }, ...metrics, ...logs]);
    const shownMetrics = picked.filter((row) => row.kind === "host_metrics");
    expect(picked.filter((row) => row.kind === "boot")).toHaveLength(1);
    expect(shownMetrics).toHaveLength(12);
    expect(shownMetrics[0]?.body).toBe("cpu=0");
    expect(shownMetrics.at(-1)?.body).toBe("cpu=119");
    expect(picked.filter((row) => row.kind === "bridge_log")).toHaveLength(8);
  });

  it("keeps a short sample and caps a repeating flood", () => {
    const short = selectTimelineEntries([
      entry({ at: "nope", kind: "boot", body: "a" }),
      entry({ at: "2026-10-17T12:00:00.000Z", kind: "host_metrics", body: "cpu=1" }),
      entry({ at: "2026-10-17T11:00:00.000Z", kind: "host_metrics", body: "cpu=2" })
    ]);
    expect(short.filter((row) => row.kind === "host_metrics")).toHaveLength(2);
    expect(short.some((row) => row.kind === "boot")).toBe(true);
    const flood = Array.from({ length: 41 }, (_, index) =>
      entry({
        at: new Date(Date.parse("2026-10-17T12:00:00.000Z") - index * 1000).toISOString(),
        kind: "ssh_auth",
        body: `failed=${index}`
      })
    );
    const kernels = Array.from({ length: 21 }, (_, index) =>
      entry({
        at: new Date(Date.parse("2026-10-17T11:00:00.000Z") - index * 1000).toISOString(),
        kind: "kernel_ring",
        body: `oom ${index}`
      })
    );
    const hostinger = Array.from({ length: 13 }, (_, index) =>
      entry({
        at: new Date(Date.parse("2026-10-17T11:30:00.000Z") - index * 1000).toISOString(),
        kind: index % 2 === 0 ? "hostinger_state" : "hostinger_actions",
        body: `state=${index}`
      })
    );
    const boot = entry({ at: "2026-10-10T12:00:00.000Z", kind: "boot", body: "old boot" });
    const picked = selectTimelineEntries([boot, ...flood, ...kernels, ...hostinger]);
    expect(picked.filter((row) => row.kind === "ssh_auth")).toHaveLength(8);
    expect(picked.filter((row) => row.kind === "kernel_ring")).toHaveLength(20);
    expect(picked.filter((row) => row.kind === "hostinger_state" || row.kind === "hostinger_actions")).toHaveLength(12);
    expect(picked.some((row) => row.kind === "boot")).toBe(true);
    const samples = Array.from({ length: 10 }, (_, index) =>
      entry({
        at: new Date(Date.parse("2026-10-17T12:00:00.000Z") - index * 60_000).toISOString(),
        kind: "ntp",
        body: `offset_ms=${index}`
      })
    );
    const restart = entry({
      at: "2026-10-17T11:40:00.000Z",
      kind: "container_stats",
      body: "voice-bridge restart_count=2 restart_count_increased=1"
    });
    const withRestart = selectTimelineEntries([...samples, restart]);
    expect(withRestart.some((row) => row.body.includes("restart_count_increased=1"))).toBe(true);
    expect(withRestart.filter((row) => row.kind === "ntp")).toHaveLength(8);
  });

  it("loads anchors, kernel lines, and two hours of host samples on the admin page", () => {
    const page = readFileSync(
      join(__dirname, "../src/app/admin/(protected)/[businessId]/page.tsx"),
      "utf8"
    );
    expect(page).toContain("BOX_TIMELINE_ANCHOR_KINDS");
    expect(page).toContain("BOX_TIMELINE_HOSTINGER_KINDS");
    expect(page).toContain("BOX_CAUSE_KERNEL_NEEDLES");
    expect(page).toContain("BOX_CAUSE_CONTAINER_NEEDLES");
    expect(page).toContain("The cause line uses the last 6 hours.");
    expect(page).toContain("limit: 120");
    expect(page).toContain("selectTimelineEntries");
    expect(page).not.toContain("boxTimeline.slice(0, 50)");
    expect(BOX_TIMELINE_REPEAT_KINDS).toContain("kernel_ring");
    expect(BOX_TIMELINE_SAMPLE_KINDS).toContain("host_metrics");
  });
});
