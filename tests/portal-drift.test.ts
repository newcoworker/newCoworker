import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearDriftAlert,
  PORTAL_DRIFT_BUDGET_MS,
  PORTAL_DRIFT_FETCH_MS,
  canonicalLabels,
  diffPortalSnapshot,
  fetchPortalSnapshot,
  portalStructureHash,
  runPortalDriftSweep,
  type PortalDriftDb,
  type PortalLabel,
  type PortalWatch
} from "../supabase/functions/_shared/ai_flows/portal_drift";

const BIZ = "11111111-1111-4111-8111-111111111111";

function watch(partial: Partial<PortalWatch> = {}): PortalWatch {
  return {
    id: "watch-1",
    businessId: BIZ,
    portalKey: "clever-accept",
    url: "https://portal.example.com/lead/1",
    integrationLabel: "Clever",
    expectedLabels: [],
    alertPending: false,
    ...partial
  };
}

function labels(...names: string[]): PortalLabel[] {
  return names.map((name) => ({ role: "button", name }));
}

type Query = { data: unknown; error: { message: string } | null };

function chain(result: Query) {
  const self = {
    eq: () => self,
    order: () => self,
    limit: () => self,
    then: (
      onFulfilled: (value: Query) => unknown,
      onRejected?: (reason: unknown) => unknown
    ) => Promise.resolve(result).then(onFulfilled, onRejected)
  };
  return self;
}

function makeDb(opts: {
  watches?: Query;
  previous?: Query;
  insertError?: string;
  updateError?: string;
  explode?: "error" | "string";
}) {
  const inserts: { table: string; row: Record<string, unknown> }[] = [];
  const updates: string[] = [];
  const db = {
    inserts,
    updates,
    from(table: string) {
      if (opts.explode && table === "browse_portal_watches") {
        throw opts.explode === "string" ? "nope" : new Error("watch query exploded");
      }
      return {
        select: () =>
          chain(
            table === "browse_portal_snapshots"
              ? (opts.previous ?? { data: [], error: null })
              : (opts.watches ?? { data: [], error: null })
          ),
        insert: async (row: Record<string, unknown>) => {
          inserts.push({ table, row });
          if (opts.insertError && table === "browse_portal_snapshots") {
            return { error: { message: opts.insertError } };
          }
          return { error: null };
        },
        update: (row: Record<string, unknown>) => {
          updates.push(JSON.stringify(row));
          return chain({
            data: null,
            error: opts.updateError ? { message: opts.updateError } : null
          });
        }
      };
    }
  };
  return db as PortalDriftDb & typeof db;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(body === null ? "" : JSON.stringify(body), { status });
}

const deps = {
  nowMs: 1_000,
  renderUrl: "https://render.example/{businessId}/render",
  renderToken: "tok",
  nowImpl: () => 1_000
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("portal snapshot diff", () => {
  it("canonicalizes labels and ignores banner buttons in the hash", () => {
    const many = Array.from({ length: 81 }, (_, i) => ({
      role: i === 0 ? "  " : "button",
      name: i === 1 ? "  " : `Label ${String(i).padStart(2, "0")}`
    }));
    many.unshift({ role: "button", name: "Label 03" });
    many.unshift({ role: "button", name: "Label 03" });
    const canon = canonicalLabels(many);
    expect(canon).toHaveLength(80);
    expect(canon[0]?.role).toBe("button");
    expect(canon.some((label) => label.name === "Label 02")).toBe(true); // pragma: allowlist secret
    const withClose = labels("Accept", "Close", "ok", "No");
    const without = labels("Accept");
    expect(portalStructureHash(withClose)).toBe(portalStructureHash(without));
    expect(portalStructureHash(labels("Browse", "Accept"))).toBe(
      portalStructureHash(labels("Accept", "Browse"))
    );
  });

  it("flags a real label change once, and stays quiet when the hash matches", () => {
    const next = labels("Continue", "Accept");
    const hash = portalStructureHash(next);
    const acceptHash = portalStructureHash(labels("Accept"));
    const lostClose = diffPortalSnapshot(
      acceptHash,
      labels("Accept"),
      labels("Accept", "Close"),
      ["Close"]
    );
    expect(portalStructureHash(labels("Accept", "Close"))).toBe(portalStructureHash(labels("Accept")));
    expect(lostClose.drifted).toBe(true); // pragma: allowlist secret
    expect(lostClose.detail).toContain("Close");
    expect(diffPortalSnapshot(acceptHash, labels("Accept"), null, ["Accept"]).changed).toBe(false);
    expect(diffPortalSnapshot(hash, next, labels("Accept", "Continue", "Close"), ["Accept"])).toEqual({
      hash,
      drifted: false,
      changed: false,
      detail: ""
    });
    const first = diffPortalSnapshot(null, next, null, []);
    expect(first.changed).toBe(true); // pragma: allowlist secret
    expect(first.drifted).toBe(false);
    expect(first.detail).toBe("");
    const missing = diffPortalSnapshot(null, labels("Next"), null, ["", "Accept", "!!!"]);
    expect(missing.drifted).toBe(true); // pragma: allowlist secret
    expect(missing.detail).toContain("Missing expected: Accept");
    expect(missing.detail).not.toContain("!!!");
    const moved = diffPortalSnapshot("old", labels("Continue"), labels("Next"), []);
    expect(moved.drifted).toBe(true); // pragma: allowlist secret
    expect(moved.detail).toContain("Added: Continue");
    expect(moved.detail).toContain("Removed: Next");
    const roleOnly = diffPortalSnapshot(
      "different",
      [{ role: "button", name: "Accept" }],
      [{ role: "link", name: "Accept" }],
      []
    );
    expect(roleOnly.changed).toBe(true); // pragma: allowlist secret
    expect(roleOnly.drifted).toBe(false);
    const crowded = diffPortalSnapshot(
      "old",
      Array.from({ length: 9 }, (_, i) => ({ role: "button", name: `Added control number ${i} extra words` })),
      Array.from({ length: 9 }, (_, i) => ({ role: "button", name: `Removed control number ${i} extra words` })),
      Array.from({ length: 9 }, (_, i) => `Expected control number ${i} that is quite long`)
    );
    expect(crowded.detail.length).toBeLessThanOrEqual(500);
    expect(crowded.detail).toContain("Added control number 0");
    expect(crowded.detail).not.toContain("Added control number 8");
  });
});

describe("fetchPortalSnapshot", () => {
  it("refuses a missing renderer, a bad business id, and an unsafe url", async () => {
    await expect(
      fetchPortalSnapshot({ ...deps, renderUrl: null }, watch())
    ).resolves.toEqual({ ok: false, error: "render_not_configured" });
    await expect(
      fetchPortalSnapshot(deps, watch({ businessId: "not-a-uuid" }))
    ).resolves.toEqual({ ok: false, error: "unsafe_business_id" });
    await expect(
      fetchPortalSnapshot(deps, watch({ url: "http://127.0.0.1/lead" }))
    ).resolves.toEqual({ ok: false, error: "unsafe_url" });
  });

  it("posts a click-free snapshot and classifies the answer", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const body = JSON.parse(String(init.body));
      const marker = new URL(String(body.url)).searchParams.get("marker");
      if (marker === "http") return jsonResponse({ error: "nope" }, 502);
      if (marker === "text") return new Response("not-json", { status: 200 });
      if (marker === "empty") return jsonResponse(null, 200);
      if (marker === "login") return jsonResponse({ error: "login_failed" });
      if (marker === "detail") return jsonResponse({ error: "login_failed", detail: "bad password" });
      if (marker === "nolabels") return jsonResponse({ finalUrl: "https://portal.example.com/lead/1" });
      if (marker === "nourl") {
        return jsonResponse({
          labels: [
            { role: "button", name: "Accept" },
            { name: "Save" },
            { role: "button", name: 4 },
            { name: "" },
            null
          ]
        });
      }
      return jsonResponse({
        finalUrl: "https://portal.example.com/after",
        labels: [{ role: "button", name: "Accept" }]
      });
    });
    const base = { ...deps, fetchImpl: fetchImpl as typeof fetch };
    const refused = await fetchPortalSnapshot(base, watch({ url: "https://portal.example.com/lead/1?marker=http" }));
    expect(refused).toEqual({ ok: false, error: "render_http_502" });
    expect(calls[0]?.url).toContain(BIZ);
    const sent = JSON.parse(String(calls[0]?.init.body));
    expect(sent.snapshot).toBe(true); // pragma: allowlist secret
    expect(sent.actions).toBeUndefined();
    expect(sent.auth).toEqual({ integrationLabel: "Clever" });
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe("Bearer tok");

    await expect(
      fetchPortalSnapshot(base, watch({ url: "https://portal.example.com/m?marker=text" }))
    ).resolves.toEqual({ ok: false, error: "render_bad_body" });
    await expect(
      fetchPortalSnapshot(base, watch({ url: "https://portal.example.com/m?marker=empty" }))
    ).resolves.toEqual({ ok: false, error: "render_bad_body" });
    await expect(
      fetchPortalSnapshot(base, watch({ url: "https://portal.example.com/m?marker=login" }))
    ).resolves.toEqual({ ok: false, error: "login_failed" });
    await expect(
      fetchPortalSnapshot(base, watch({ url: "https://portal.example.com/m?marker=detail" }))
    ).resolves.toEqual({ ok: false, error: "login_failed: bad password" });
    await expect(
      fetchPortalSnapshot(base, watch({ url: "https://portal.example.com/m?marker=nolabels" }))
    ).resolves.toEqual({ ok: false, error: "render_no_labels" });
    const noUrl = await fetchPortalSnapshot(
      { ...base, renderToken: "" },
      watch({
        url: "https://portal.example.com/m?marker=nourl",
        integrationLabel: null
      })
    );
    expect(noUrl.ok).toBe(true); // pragma: allowlist secret
    if (noUrl.ok) {
      expect(noUrl.finalUrl).toContain("portal.example.com");
      expect(noUrl.labels).toEqual([
        { role: "button", name: "Accept" },
        { role: "button", name: "Save" }
      ]);
    }
    const last = calls.at(-1);
    expect((last?.init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(JSON.parse(String(last?.init.body)).auth).toBeUndefined();

    const throwing = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    await expect(
      fetchPortalSnapshot({ ...deps, fetchImpl: throwing as typeof fetch }, watch())
    ).resolves.toEqual({ ok: false, error: "socket hang up" });
    const stringThrow = vi.fn(async () => {
      throw "nope";
    });
    await expect(
      fetchPortalSnapshot({ ...deps, fetchImpl: stringThrow as typeof fetch }, watch())
    ).resolves.toEqual({ ok: false, error: "render_failed" });
  });

  it("aborts a snapshot that never returns", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("The operation was aborted"));
          });
        })
    );
    const pending = fetchPortalSnapshot(
      { ...deps, fetchImpl: fetchImpl as typeof fetch },
      watch()
    );
    await vi.advanceTimersByTimeAsync(PORTAL_DRIFT_FETCH_MS);
    await expect(pending).resolves.toEqual({ ok: false, error: "The operation was aborted" });
  });

  it("uses the global fetch when none is injected", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ labels: [], finalUrl: "https://portal.example.com/lead/1" }));
    vi.stubGlobal("fetch", fetchImpl);
    const shot = await fetchPortalSnapshot(
      { nowMs: 1, renderUrl: "https://render.example/render", renderToken: "" },
      watch({ integrationLabel: null })
    );
    expect(shot.ok).toBe(true); // pragma: allowlist secret
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

describe("runPortalDriftSweep", () => {
  function okFetch(body: unknown) {
    return vi.fn(async () => jsonResponse(body));
  }

  it("stops when the watch query fails or the renderer is not configured", async () => {
    await expect(runPortalDriftSweep(makeDb({ explode: "error" }), deps)).resolves.toEqual({
      ok: false,
      error: "watch query exploded"
    });
    await expect(runPortalDriftSweep(makeDb({ explode: "string" }), deps)).resolves.toEqual({
      ok: false,
      error: "watch_query_failed"
    });
    await expect(
      runPortalDriftSweep(makeDb({ watches: { data: [], error: { message: "permission denied" } } }), deps)
    ).resolves.toEqual({ ok: false, error: "permission denied" });
    await expect(
      runPortalDriftSweep(makeDb({ watches: { data: [], error: null } }), { ...deps, renderUrl: null })
    ).resolves.toMatchObject({ ok: true, watched: 0, errors: [] }); // pragma: allowlist secret
    const present = watch();
    await expect(
      runPortalDriftSweep(makeDb({ watches: { data: [presentRow(present)], error: null } }), {
        ...deps,
        renderUrl: null
      })
    ).resolves.toMatchObject({ ok: true, watched: 1, skipped: 1, errors: ["render_not_configured"] }); // pragma: allowlist secret
  });

  it("stores a baseline, a drift, and an unchanged page", async () => {
    const next = labels("Continue");
    const previousHash = portalStructureHash(labels("Next"));
    const sameHash = portalStructureHash(next);
    const baseline = makeDb({ watches: { data: [presentRow(watch({ id: "base", portalKey: "base" }))], error: null } });
    const baselineResult = await runPortalDriftSweep(baseline, {
      ...deps,
      fetchImpl: okFetch({ labels: next, finalUrl: "https://portal.example.com/base" }) as typeof fetch,
      maxSnapshots: 4,
      budgetMs: 50_000
    });
    expect(baselineResult).toMatchObject({ ok: true, snapshotted: 1, drifted: [], unchanged: 0 }); // pragma: allowlist secret
    expect(baseline.inserts.some((row) => row.table === "browse_portal_snapshots")).toBe(true); // pragma: allowlist secret
    expect(baseline.inserts.some((row) => row.table === "browse_heal_events")).toBe(false);

    const driftedDb = makeDb({
      watches: { data: [presentRow(watch({ id: "drift", portalKey: "drift" }))], error: null },
      previous: { data: [{ structure_hash: previousHash, labels: labels("Next") }], error: null }
    });
    const drifted = await runPortalDriftSweep(driftedDb, {
      ...deps,
      renderToken: "",
      fetchImpl: okFetch({ labels: next, finalUrl: "https://portal.example.com/drift" }) as typeof fetch
    });
    expect(drifted.ok).toBe(true); // pragma: allowlist secret
    if (drifted.ok) {
      expect(drifted.drifted).toHaveLength(1);
      expect(drifted.drifted[0]?.detail).toContain("Continue");
    }
    expect(driftedDb.inserts.some((row) => row.table === "browse_heal_events")).toBe(true); // pragma: allowlist secret
    expect(driftedDb.inserts.some((row) => row.table === "system_logs")).toBe(true); // pragma: allowlist secret

    const sameDb = makeDb({
      watches: { data: [presentRow(watch({ id: "same", portalKey: "same" }))], error: null },
      previous: { data: [{ structure_hash: sameHash, labels: next }], error: null }
    });
    const same = await runPortalDriftSweep(sameDb, {
      ...deps,
      fetchImpl: okFetch({ labels: next }) as typeof fetch,
      nowImpl: () => 1_000
    });
    expect(same).toMatchObject({ ok: true, unchanged: 1, snapshotted: 1 }); // pragma: allowlist secret
    expect(sameDb.inserts.some((row) => row.table === "browse_portal_snapshots")).toBe(false);
    expect(sameDb.updates.length).toBeGreaterThan(0);
  });

  it("repeats a stored drift whose dashboard note was not sent", async () => {
    const next = labels("Continue");
    const hash = portalStructureHash(next);
    const pending = makeDb({
      watches: {
        data: [presentRow(watch({ id: "again", portalKey: "again", alertPending: true }))], // pragma: allowlist secret
        error: null
      },
      previous: {
        data: [{ structure_hash: hash, labels: next, drifted: true, drift_detail: "Removed: Next" }], // pragma: allowlist secret
        error: null
      }
    });
    const result = await runPortalDriftSweep(pending, {
      ...deps,
      fetchImpl: okFetch({ labels: next }) as typeof fetch
    });
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (result.ok) {
      expect(result.drifted).toEqual([
        { businessId: BIZ, portalKey: "again", watchId: "again", detail: "Removed: Next" }
      ]);
      expect(result.unchanged).toBe(0);
    }
    expect(pending.inserts.some((row) => row.table === "browse_portal_snapshots")).toBe(false);

    const quietHash = portalStructureHash([{ role: "link", name: "Accept" }]);
    const kept = makeDb({
      watches: {
        data: [presentRow(watch({ id: "kept", portalKey: "kept", alertPending: true }))], // pragma: allowlist secret
        error: null
      },
      previous: {
        data: [
          {
            structure_hash: quietHash,
            labels: [{ role: "link", name: "Accept" }],
            drifted: true, // pragma: allowlist secret
            drift_detail: ""
          }
        ],
        error: null
      },
      updateError: "pending touch failed"
    });
    const keptResult = await runPortalDriftSweep(kept, {
      ...deps,
      fetchImpl: okFetch({
        labels: [{ role: "button", name: "Accept" }],
        finalUrl: "https://portal.example.com/kept"
      }) as typeof fetch
    });
    expect(keptResult.ok).toBe(true); // pragma: allowlist secret
    if (keptResult.ok) {
      expect(keptResult.drifted[0]?.detail).toContain("dashboard note");
      expect(keptResult.errors).toContain("kept: pending touch failed");
    }
    expect(kept.inserts.some((row) => row.table === "browse_portal_snapshots")).toBe(false);

    const keptQuiet = makeDb({
      watches: {
        data: [presentRow(watch({ id: "kept", portalKey: "kept", alertPending: true }))], // pragma: allowlist secret
        error: null
      },
      previous: {
        data: [
          {
            structure_hash: quietHash,
            labels: [{ role: "link", name: "Accept" }],
            drifted: true, // pragma: allowlist secret
            drift_detail: "Removed: Next"
          }
        ],
        error: null
      }
    });
    const keptQuietResult = await runPortalDriftSweep(keptQuiet, {
      ...deps,
      fetchImpl: okFetch({
        labels: [{ role: "button", name: "Accept" }],
        finalUrl: "https://portal.example.com/kept"
      }) as typeof fetch
    });
    expect(keptQuietResult.ok).toBe(true); // pragma: allowlist secret
    if (keptQuietResult.ok) expect(keptQuietResult.errors).toEqual([]);

    const held = makeDb({
      watches: {
        data: [presentRow(watch({ id: "held", portalKey: "held", alertPending: true }))], // pragma: allowlist secret
        error: null
      },
      previous: {
        data: [{ structure_hash: hash, labels: next, drifted: false, drift_detail: "" }], // pragma: allowlist secret
        error: null
      }
    });
    const quiet = await runPortalDriftSweep(held, {
      ...deps,
      fetchImpl: okFetch({ labels: next }) as typeof fetch
    });
    expect(quiet).toMatchObject({ ok: true, unchanged: 1, drifted: [] }); // pragma: allowlist secret

    const blank = makeDb({
      watches: {
        data: [presentRow(watch({ id: "blank", portalKey: "blank", alertPending: true }))], // pragma: allowlist secret
        error: null
      },
      previous: {
        data: [{ structure_hash: hash, labels: next, drifted: true }], // pragma: allowlist secret
        error: null
      }
    });
    const blankResult = await runPortalDriftSweep(blank, {
      ...deps,
      fetchImpl: okFetch({ labels: next }) as typeof fetch
    });
    expect(blankResult.ok).toBe(true); // pragma: allowlist secret
    if (blankResult.ok) expect(blankResult.drifted[0]?.detail).toContain("dashboard note");
  });

  it("clears a delivered alert and does not throw when the clear fails", async () => {
    const okDb = makeDb({});
    await clearDriftAlert(okDb, "watch-1");
    expect(okDb.updates.some((row) => row.includes("alert_pending"))).toBe(true); // pragma: allowlist secret

    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const bad = makeDb({ updateError: "clear failed" });
    await clearDriftAlert(bad, "watch-1");
    const exploding = makeDb({ explode: "string" });
    await clearDriftAlert(exploding, "watch-1");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("does not store a new baseline when the previous snapshot cannot be read", async () => {
    const db = makeDb({
      watches: { data: [presentRow(watch({ portalKey: "history" }))], error: null },
      previous: { data: null, error: { message: "previous failed" } }
    });
    const result = await runPortalDriftSweep(db, {
      ...deps,
      fetchImpl: okFetch({ labels: labels("Continue"), finalUrl: "https://portal.example.com/lead/1" }) as typeof fetch
    });
    expect(result.ok).toBe(true); // pragma: allowlist secret
    if (result.ok) {
      expect(result.snapshotted).toBe(0);
      expect(result.skipped).toBe(1);
      expect(result.drifted).toEqual([]);
      expect(result.errors).toContain("history: previous failed");
    }
    expect(db.inserts.some((row) => row.table === "browse_portal_snapshots")).toBe(false);
    expect(db.inserts.some((row) => row.table === "system_logs")).toBe(true); // pragma: allowlist secret
    expect(db.updates.some((row) => row.includes("last_snapshot_at"))).toBe(true); // pragma: allowlist secret

    const stuck = makeDb({
      watches: { data: [presentRow(watch({ portalKey: "history" }))], error: null },
      previous: { data: null, error: { message: "previous failed" } },
      updateError: "history touch failed"
    });
    const stuckResult = await runPortalDriftSweep(stuck, {
      ...deps,
      fetchImpl: okFetch({ labels: labels("Continue"), finalUrl: "https://portal.example.com/lead/1" }) as typeof fetch
    });
    expect(stuckResult.ok).toBe(true); // pragma: allowlist secret
    if (stuckResult.ok) expect(stuckResult.errors).toContain("history: history touch failed");
  });

  it("records a failed read, a bad snapshot write, and a touch failure", async () => {
    const quietFail = makeDb({ watches: { data: [presentRow(watch({ portalKey: "quiet" }))], error: null } });
    const quietFailResult = await runPortalDriftSweep(quietFail, {
      ...deps,
      fetchImpl: vi.fn(async () => jsonResponse({ error: "render_failed" })) as typeof fetch
    });
    expect(quietFailResult.ok).toBe(true); // pragma: allowlist secret
    if (quietFailResult.ok) expect(quietFailResult.errors).toEqual(["quiet: render_failed"]);

    const failed = makeDb({
      watches: { data: [presentRow(watch())], error: null },
      updateError: "clock write failed"
    });
    const failedResult = await runPortalDriftSweep(failed, {
      ...deps,
      fetchImpl: vi.fn(async () => jsonResponse({ error: "login_failed" })) as typeof fetch
    });
    expect(failedResult.ok).toBe(true); // pragma: allowlist secret
    if (failedResult.ok) {
      expect(failedResult.skipped).toBe(1);
      expect(failedResult.errors.some((line) => line.includes("login_failed"))).toBe(true); // pragma: allowlist secret
      expect(failedResult.errors.some((line) => line.includes("clock write failed"))).toBe(true); // pragma: allowlist secret
    }

    const insertFailed = makeDb({
      watches: { data: [presentRow(watch({ portalKey: "base" }))], error: null },
      insertError: "snapshot insert failed"
    });
    const insertResult = await runPortalDriftSweep(insertFailed, {
      ...deps,
      fetchImpl: okFetch({ labels: labels("Accept"), finalUrl: "https://portal.example.com/a" }) as typeof fetch
    });
    expect(insertResult.ok).toBe(true); // pragma: allowlist secret
    if (insertResult.ok) expect(insertResult.errors).toContain("base: snapshot insert failed");
    expect(insertFailed.updates.some((row) => row.includes("last_snapshot_at"))).toBe(true); // pragma: allowlist secret

    const insertTouch = makeDb({
      watches: { data: [presentRow(watch({ portalKey: "base" }))], error: null },
      insertError: "snapshot insert failed",
      updateError: "insert touch failed"
    });
    const insertTouchResult = await runPortalDriftSweep(insertTouch, {
      ...deps,
      fetchImpl: okFetch({ labels: labels("Accept"), finalUrl: "https://portal.example.com/a" }) as typeof fetch
    });
    expect(insertTouchResult.ok).toBe(true); // pragma: allowlist secret
    if (insertTouchResult.ok) expect(insertTouchResult.errors).toContain("base: insert touch failed");

    const touch = makeDb({
      watches: { data: [presentRow(watch({ portalKey: "same" }))], error: null },
      previous: {
        data: [{ structure_hash: portalStructureHash(labels("Accept")), labels: labels("Accept") }],
        error: null
      },
      updateError: "touch failed"
    });
    const touchResult = await runPortalDriftSweep(touch, {
      ...deps,
      fetchImpl: okFetch({ labels: labels("Accept") }) as typeof fetch
    });
    expect(touchResult.ok).toBe(true); // pragma: allowlist secret
    if (touchResult.ok) expect(touchResult.errors).toContain("same: touch failed");

    const driftTouch = makeDb({
      watches: { data: [presentRow(watch({ portalKey: "drift" }))], error: null },
      previous: { data: [{ structure_hash: "old", labels: labels("Next") }], error: null },
      updateError: "drift touch failed"
    });
    const driftTouchResult = await runPortalDriftSweep(driftTouch, {
      ...deps,
      fetchImpl: okFetch({ labels: labels("Continue") }) as typeof fetch
    });
    expect(driftTouchResult.ok).toBe(true); // pragma: allowlist secret
    if (driftTouchResult.ok) {
      expect(driftTouchResult.drifted).toHaveLength(1);
      expect(driftTouchResult.errors).toContain("drift: drift touch failed");
    }
  });

  it("defers the rest of the list when the cap or the budget is hit", async () => {
    const two = {
      data: [presentRow(watch({ id: "a", portalKey: "a" })), presentRow(watch({ id: "b", portalKey: "b" }))],
      error: null
    };
    const capped = await runPortalDriftSweep(makeDb({ watches: two }), {
      ...deps,
      maxSnapshots: 1,
      nowImpl: () => 1_000,
      fetchImpl: okFetch({ labels: labels("Accept"), finalUrl: "https://portal.example.com/a" }) as typeof fetch
    });
    expect(capped).toMatchObject({ ok: true, snapshotted: 1, deferred: 1 }); // pragma: allowlist secret

    const late = await runPortalDriftSweep(makeDb({ watches: two }), {
      ...deps,
      nowMs: 1_000,
      nowImpl: () => 1_000 + PORTAL_DRIFT_BUDGET_MS + 5,
      fetchImpl: okFetch({ labels: [] }) as typeof fetch
    });
    expect(late).toMatchObject({ ok: true, snapshotted: 0, deferred: 2 }); // pragma: allowlist secret
  });

  it("drops malformed watches and treats a missing previous row as a baseline", async () => {
    const expected = Array.from({ length: 21 }, (_, i) => `Expected ${i}`);
    const odd = {
      ...presentRow(
        watch({
          id: "odd",
          portalKey: "odd",
          integrationLabel: "   ",
          expectedLabels: expected
        })
      ),
      expected_labels: ["  ", "!!!", 4, ...expected]
    };
    const missing = await runPortalDriftSweep(
      makeDb({ watches: { data: null, error: null } }),
      deps
    );
    expect(missing).toMatchObject({ ok: true, watched: 0 }); // pragma: allowlist secret
    const empty = await runPortalDriftSweep(
      makeDb({
        watches: { data: [presentRow(watch({ id: "clock", portalKey: "clock" }))], error: null }
      }),
      {
        nowMs: Date.now(),
        renderUrl: "https://render.example/render",
        renderToken: "",
        maxSnapshots: 1,
        budgetMs: 60_000,
        fetchImpl: okFetch({ labels: [], finalUrl: "https://portal.example.com/lead/1" }) as typeof fetch
      }
    );
    expect(empty).toMatchObject({ ok: true, watched: 1, snapshotted: 1 }); // pragma: allowlist secret

    for (const previous of [
      { data: { nope: true }, error: null }, // pragma: allowlist secret
      { data: [], error: null },
      { data: [], error: null },
      { data: [null], error: null },
      { data: [{ structure_hash: "" }], error: null },
      { data: [{ structure_hash: 12, labels: [] }], error: null },
      { data: [{ structure_hash: "abc", labels: "nope" }], error: null }
    ] as Query[]) {
      const one = makeDb({
        watches: {
          data: [
            null,
            { id: 7, business_id: BIZ, portal_key: "p", url: "https://portal.example.com/a" },
            { id: "i", business_id: 7, portal_key: "p", url: "https://portal.example.com/a" },
            { id: "i", business_id: BIZ, portal_key: 5, url: "https://portal.example.com/a" },
            { id: "i", business_id: BIZ, portal_key: "p", url: 9 },
            odd
          ],
          error: null
        },
        previous
      });
      const result = await runPortalDriftSweep(one, {
        ...deps,
        fetchImpl: okFetch({ labels: labels("Expected 0"), finalUrl: "https://portal.example.com/odd" }) as typeof fetch
      });
      expect(result.ok).toBe(true); // pragma: allowlist secret
      if (result.ok) expect(result.watched).toBe(1);
    }
  });
});

function presentRow(item: PortalWatch): Record<string, unknown> {
  return {
    id: item.id,
    business_id: item.businessId,
    portal_key: item.portalKey,
    url: item.url,
    integration_label: item.integrationLabel,
    expected_labels: item.expectedLabels,
    ...(item.alertPending ? { alert_pending: true } : {}) // pragma: allowlist secret
  };
}
