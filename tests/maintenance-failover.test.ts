import { describe, expect, it, vi } from "vitest";
import {
  applyFailedJob,
  applyReadyJob,
  canReleaseTempBox,
  chooseFailoverPoolVm,
  failoverPurchaseHostname,
  failoverRowFromDb,
  failoverRowToDb,
  parseFailoverSpendPolicy,
  quoteMonthlyPriceCents,
  runFailoverSweep,
  FAILOVER_LEASE_MS,
  type FailoverCandidate,
  type FailoverRow
} from "@/lib/vps/maintenance-failover";

const NOW = Date.parse("2026-10-17T12:00:00.000Z");
const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const LEASE_MS = FAILOVER_LEASE_MS;
const GRACE_MS = 30 * 60 * 1000;

function row(partial: Partial<FailoverRow> = {}): FailoverRow {
  return {
    id: "row-1",
    businessId: BIZ,
    homeVmId: "100",
    tempVmId: null,
    plan: "kvm2",
    phase: "seek",
    detail: "",
    attemptCount: 0,
    purchaseCount: 0,
    spendCents: null,
    lockedUntil: null,
    homeMediaOrigin: null,
    homeRouteOrigin: null,
    tempMediaOrigin: null,
    lastEmailStep: null,
    cooldownUntil: null,
    stepStartedAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    ...partial
  };
}

function candidate(partial: Partial<FailoverCandidate> = {}): FailoverCandidate {
  return {
    businessId: BIZ,
    vmId: "100",
    vmState: "maintenance",
    streak: 2,
    plan: "kvm2",
    ...partial
  };
}

type Deps = Parameters<typeof runFailoverSweep>[0]["deps"];

function deps(partial: Partial<Deps> = {}): Deps {
  return {
    claimPool: vi.fn(async () => null),
    policyFor: () => ({
      maxPurchaseCents: null,
      windowCapCents: null,
      allowlistedPlans: ["kvm2"]
    }),
    quoteCents: vi.fn(async () => 1000),
    windowSpentCents: vi.fn(async () => 0),
    repointToTemp: vi.fn(async () => ({
      origin: "wss://voice.example",
      homeMedia: "wss://home.example",
      homeRoute: "wss://route.example"
    })),
    restoreHomeRouting: vi.fn(async () => undefined),
    heartbeatFreshSince: vi.fn(async () => false),
    readVmState: vi.fn(async () => "maintenance"),
    releaseTemp: vi.fn(async () => ({ ok: true, detail: "pooled" })),
    ...partial
  };
}

async function sweep(args: {
  candidates?: FailoverCandidate[];
  openRows?: FailoverRow[];
  locked?: boolean;
  insert?: FailoverRow | "conflict";
  d?: Deps;
}) {
  const insertOpen = vi.fn(async () => args.insert ?? row({ id: "new", phase: "seek" }));
  const outcomes = await runFailoverSweep({
    candidates: args.candidates ?? [],
    openRows: args.openRows ?? [],
    migrationLocked: async () => args.locked ?? false,
    insertOpen,
    nowMs: NOW,
    deps: args.d ?? deps()
  });
  return { outcomes, insertOpen };
}

describe("failover policy and pool choice", () => {
  it("refuses a purchase unless the cap and the allowlist both allow this plan", () => {
    expect(parseFailoverSpendPolicy({ spendCapCents: "12a" }, "kvm2").maxPurchaseCents).toBeNull();
    expect(parseFailoverSpendPolicy({ spendCapCents: "" }, "kvm2").maxPurchaseCents).toBeNull();
    expect(parseFailoverSpendPolicy({ spendCapCents: "1".repeat(400) }, "kvm2").maxPurchaseCents).toBeNull();
    expect(parseFailoverSpendPolicy({ spendCapCents: "0" }, "kvm2").maxPurchaseCents).toBe(0);
    const listed = parseFailoverSpendPolicy(
      { spendCapCents: "1500", windowCapCents: "9000", allowlistedPlans: " kvm2, kvm8 " },
      "kvm1"
    );
    expect(listed).toEqual({
      maxPurchaseCents: 1500,
      windowCapCents: 9000,
      allowlistedPlans: ["kvm2", "kvm8"]
    });
    expect(parseFailoverSpendPolicy({ allowlistedPlans: " , " }, "kvm2").allowlistedPlans).toEqual([
      "kvm2"
    ]);
  });

  it("quotes a monthly catalog price and skips everything else", () => {
    const itemId = "hostingercom-vps-kvm2-usd-1m";
    expect(
      quoteMonthlyPriceCents(
        [{ id: "other", prices: [{ id: itemId, price: 1299, period: 1, period_unit: "month" }] }],
        "kvm2"
      )
    ).toBe(1299);
    expect(
      quoteMonthlyPriceCents(
        [{ id: itemId, prices: [{ id: "year", price: 100, period: 1, period_unit: "year" }] }],
        "kvm2"
      )
    ).toBeNull();
    expect(
      quoteMonthlyPriceCents(
        [{ id: itemId, prices: [{ price: Number.NaN, period: 1, period_unit: "month" }] }],
        "kvm2"
      )
    ).toBeNull();
    expect(
      quoteMonthlyPriceCents(
        [{ id: itemId, prices: [{ price: 800, period: 1, period_unit: "month" }] }],
        "kvm2"
      )
    ).toBe(800);
    expect(quoteMonthlyPriceCents([], "kvm8")).toBeNull();
    expect(quoteMonthlyPriceCents([{ id: itemId }], "kvm2")).toBeNull();
  });

  it("picks the first running pool vm that is not home", () => {
    expect(
      chooseFailoverPoolVm({
        homeVmId: "100",
        candidates: [
          { vmId: " ", state: "running" },
          { vmId: "100", state: "running" },
          { vmId: "200", state: "stopped" },
          { vmId: "300", state: " Running " }
        ]
      })
    ).toBe("300");
    expect(chooseFailoverPoolVm({ homeVmId: "100", candidates: [] })).toBeNull();
    expect(
      chooseFailoverPoolVm({ homeVmId: "100", candidates: [{ vmId: "200", state: null }] })
    ).toBeNull();
  });

  it("releases only a temp box assigned to this tenant", () => {
    expect(
      canReleaseTempBox({ businessId: BIZ, homeVmId: "100", tempVmId: null, assignedBusinessId: BIZ })
    ).toBe(false);
    expect(
      canReleaseTempBox({ businessId: BIZ, homeVmId: "100", tempVmId: "100", assignedBusinessId: BIZ })
    ).toBe(false);
    expect(
      canReleaseTempBox({ businessId: BIZ, homeVmId: "100", tempVmId: "200", assignedBusinessId: "other" })
    ).toBe(false);
    expect(
      canReleaseTempBox({ businessId: BIZ, homeVmId: "100", tempVmId: "200", assignedBusinessId: BIZ })
    ).toBe(true);
  });

  it("does not use the reconciler hostname prefix", () => {
    expect(failoverPurchaseHostname("nc-abc.example.com")).toBe("fo-abc.example.com");
    expect(failoverPurchaseHostname("box.example.com")).toBe("fo-box.example.com");
    expect(failoverPurchaseHostname("  ")).toBe("fo-temp.invalid");
  });
});

describe("failover rows", () => {
  it("rejects a row that is not a failover and fills defaults", () => {
    expect(failoverRowFromDb({ phase: "nope" })).toBeNull();
    expect(failoverRowFromDb({ phase: 1 })).toBeNull();
    expect(failoverRowFromDb({ phase: "seek", id: "", business_id: "b", home_vm_id: "h", plan: "kvm2" })).toBeNull();
    expect(failoverRowFromDb({ phase: "seek", id: 1, business_id: "b", home_vm_id: "h", plan: "kvm2" })).toBeNull();
    expect(failoverRowFromDb({ phase: "seek", id: "i", business_id: "", home_vm_id: "h", plan: "kvm2" })).toBeNull();
    expect(failoverRowFromDb({ phase: "seek", id: "i", business_id: 1, home_vm_id: "h", plan: "kvm2" })).toBeNull();
    expect(failoverRowFromDb({ phase: "seek", id: "i", business_id: "b", home_vm_id: "", plan: "kvm2" })).toBeNull();
    expect(failoverRowFromDb({ phase: "seek", id: "i", business_id: "b", home_vm_id: 1, plan: "kvm2" })).toBeNull();
    expect(failoverRowFromDb({ phase: "seek", id: "i", business_id: "b", home_vm_id: "h", plan: "" })).toBeNull();
    expect(failoverRowFromDb({ phase: "seek", id: "i", business_id: "b", home_vm_id: "h", plan: 1 })).toBeNull();
    const parsed = failoverRowFromDb({
      id: "i",
      business_id: "b",
      home_vm_id: "h",
      plan: "kvm2",
      phase: "active",
      temp_vm_id: 4,
      detail: 4,
      attempt_count: "x",
      purchase_count: "x",
      spend_cents: "x",
      locked_until: 1
    });
    expect(parsed).toMatchObject({
      id: "i",
      phase: "active",
      tempVmId: null,
      detail: "",
      attemptCount: 0,
      purchaseCount: 0,
      spendCents: null,
      lockedUntil: null
    });
    const stamped = failoverRowFromDb({
      id: "i",
      business_id: "b",
      home_vm_id: "h",
      plan: "kvm2",
      phase: "active",
      locked_until: "2026-10-17T00:00:00.000Z",
      home_media_origin: "wss://home",
      home_route_origin: "wss://route",
      temp_media_origin: "wss://temp",
      last_email_step: "opened",
      cooldown_until: "2026-10-17T01:00:00.000Z",
      step_started_at: "2026-10-17T00:30:00.000Z"
    });
    expect(stamped).toMatchObject({
      lockedUntil: "2026-10-17T00:00:00.000Z",
      homeMediaOrigin: "wss://home",
      homeRouteOrigin: "wss://route",
      tempMediaOrigin: "wss://temp",
      lastEmailStep: "opened",
      cooldownUntil: "2026-10-17T01:00:00.000Z",
      stepStartedAt: "2026-10-17T00:30:00.000Z"
    });
    const round = failoverRowToDb(row({ tempVmId: "200", spendCents: 10 }));
    expect(round.temp_vm_id).toBe("200");
    expect(round.spend_cents).toBe(10);
    expect(failoverRowFromDb(round)?.tempVmId).toBe("200");
  });

  it("patches a finished job without wiping an existing temp vm", () => {
    const ready = applyReadyJob(row({ purchaseCount: 0 }), {
      tempVmId: "200",
      spendCents: 900,
      origin: "wss://voice.example"
    });
    expect(ready).toMatchObject({
      detail: "job:ready",
      tempVmId: "200",
      spendCents: 900,
      purchaseCount: 1,
      tempMediaOrigin: "wss://voice.example"
    });
    const kept = applyReadyJob(row({ tempVmId: "200", purchaseCount: 2 }), {
      tempVmId: "",
      spendCents: null,
      origin: null
    });
    expect(kept.tempVmId).toBe("200");
    expect(kept.purchaseCount).toBe(2);
    expect(kept.spendCents).toBeNull();

    const charged = applyFailedJob(row(), "boom", "201");
    expect(charged.detail).toBe("job:failed:boom");
    expect(charged.tempVmId).toBe("201");
    expect(charged.purchaseCount).toBe(1);
    const existing = applyFailedJob(row({ tempVmId: "200" }), "x".repeat(400), null);
    expect(existing.tempVmId).toBe("200");
    expect(existing.detail.length).toBeLessThan(320);
  });
});

describe("runFailoverSweep", () => {
  it("does not open a failover for stopped, hung, or unreadable boxes", async () => {
    const states = ["stopped", "running", "unknown", "suspended", "", null];
    for (const vmState of states) {
      const { outcomes, insertOpen } = await sweep({
        candidates: [candidate({ vmState })]
      });
      expect(outcomes[0]).toMatchObject({ phase: "skipped", reason: "not_maintenance" });
      expect(insertOpen).not.toHaveBeenCalled();
    }
  });

  it("skips maintenance that is not ready to open", async () => {
    const cases: Array<{ partial: Partial<FailoverCandidate>; locked?: boolean; reason: string }> = [
      { partial: { streak: 1 }, reason: "observing" },
      { partial: { streak: null }, reason: "history_unread" },
      { partial: { vmId: "  " }, reason: "no_vm" },
      { partial: { plan: "nope" }, reason: "bad_plan" },
      { partial: {}, locked: true, reason: "migration_locked" }
    ];
    for (const item of cases) {
      const { outcomes } = await sweep({
        candidates: [candidate(item.partial)],
        locked: item.locked
      });
      expect(outcomes[0].reason).toBe(item.reason);
    }
  });

  it("opens maintenance and claims a pool box", async () => {
    const d = deps({ claimPool: vi.fn(async () => "200") });
    const { outcomes, insertOpen } = await sweep({
      candidates: [candidate()],
      d
    });
    expect(insertOpen).toHaveBeenCalledTimes(1);
    const opened = outcomes.find((item) => item.reason === "opened");
    const advanced = outcomes.find((item) => item.startJob === "adopt");
    expect(opened?.email?.step).toBe("opened");
    expect(advanced?.row).toMatchObject({ phase: "adopt", tempVmId: "200", detail: "job:running" });
    expect(advanced?.email?.step).toBe("claimed_pool");
  });

  it("does not insert again when a failover is already open, and ignores a conflict", async () => {
    const open = row({ phase: "active" });
    const already = await sweep({
      candidates: [candidate()],
      openRows: [open]
    });
    expect(already.insertOpen).not.toHaveBeenCalled();
    expect(already.outcomes.some((item) => item.reason === "opened")).toBe(false);
    expect(already.outcomes[0].phase).toBe("active");

    const conflict = await sweep({
      candidates: [candidate()],
      insert: "conflict"
    });
    expect(conflict.outcomes).toEqual([]);
  });

  it("advances at most three open rows", async () => {
    const openRows = [1, 2, 3, 4].map((n) =>
      row({ id: `row-${n}`, businessId: `${BIZ}-${n}`, phase: "active" })
    );
    const { outcomes } = await sweep({ openRows });
    expect(outcomes).toHaveLength(3);
  });

  it("blocks a purchase when the cap, allowlist, quote, or window says no", async () => {
    const blocked = async (d: Deps, step: string) => {
      const { outcomes } = await sweep({ openRows: [row()], d });
      expect(outcomes[0].startJob).toBeNull();
      expect(outcomes[0].email?.step).toBe(step);
      expect(outcomes[0].row?.phase).toBe("seek");
    };
    await blocked(deps(), "purchase_blocked:cap_unconfigured");
    await blocked(
      deps({
        policyFor: () => ({ maxPurchaseCents: 0, windowCapCents: null, allowlistedPlans: ["kvm2"] })
      }),
      "purchase_blocked:cap_unconfigured"
    );
    await blocked(
      deps({
        policyFor: () => ({ maxPurchaseCents: 5000, windowCapCents: null, allowlistedPlans: ["kvm8"] })
      }),
      "purchase_blocked:not_allowlisted"
    );
    await blocked(
      deps({
        policyFor: () => ({ maxPurchaseCents: 5000, windowCapCents: null, allowlistedPlans: ["kvm2"] }),
        quoteCents: async () => null
      }),
      "purchase_blocked:no_quote"
    );
    await blocked(
      deps({
        policyFor: () => ({ maxPurchaseCents: 5000, windowCapCents: null, allowlistedPlans: ["kvm2"] }),
        quoteCents: async () => Number.NaN
      }),
      "purchase_blocked:no_quote"
    );
    await blocked(
      deps({
        policyFor: () => ({ maxPurchaseCents: 5000, windowCapCents: null, allowlistedPlans: ["kvm2"] }),
        quoteCents: async () => -1
      }),
      "purchase_blocked:no_quote"
    );
    await blocked(
      deps({
        policyFor: () => ({ maxPurchaseCents: 500, windowCapCents: null, allowlistedPlans: ["kvm2"] }),
        quoteCents: async () => 900
      }),
      "purchase_blocked:over_purchase_cap"
    );
    await blocked(
      deps({
        policyFor: () => ({ maxPurchaseCents: 5000, windowCapCents: null, allowlistedPlans: ["kvm2"] }),
        quoteCents: async () => 900,
        windowSpentCents: async () => 4500
      }),
      "purchase_blocked:over_window_cap"
    );
    await blocked(
      deps({
        policyFor: () => ({ maxPurchaseCents: 5000, windowCapCents: 1000, allowlistedPlans: ["kvm2"] }),
        quoteCents: async () => 900,
        windowSpentCents: async () => 200
      }),
      "purchase_blocked:over_window_cap"
    );
    const again = await sweep({
      openRows: [row({ lastEmailStep: "purchase_blocked:cap_unconfigured" })]
    });
    expect(again.outcomes[0].email).toBeNull();

    const capped = await sweep({
      openRows: [row({ purchaseCount: 1 })],
      d: deps({
        policyFor: () => ({ maxPurchaseCents: 5000, windowCapCents: null, allowlistedPlans: ["kvm2"] })
      })
    });
    expect(capped.outcomes[0].email?.step).toBe("purchase_blocked:purchase_cap");
  });

  it("starts a purchase when the pool is empty and the cap allows it", async () => {
    const allow = () => ({ maxPurchaseCents: 5000, windowCapCents: null, allowlistedPlans: ["kvm2"] });
    const homeAgain = await sweep({
      openRows: [row()],
      d: deps({ claimPool: vi.fn(async () => "100"), policyFor: allow })
    });
    expect(homeAgain.outcomes[0].startJob).toBe("purchase");
    expect(homeAgain.outcomes[0].row).toMatchObject({
      phase: "purchase",
      purchaseCount: 1,
      detail: "job:running"
    });

    const named = await sweep({
      openRows: [row({ homeVmId: "" })],
      d: deps({ claimPool: vi.fn(async () => null), policyFor: allow })
    });
    expect(named.outcomes[0].email?.text).toContain("Home VM unknown");
    expect(named.outcomes[0].email?.text).toContain("Temp VM none");
  });

  it("ignores a running job and a cooldown, and resumes a lost job", async () => {
    const running = await sweep({
      openRows: [row({ phase: "adopt", tempVmId: "200", detail: "job:running" })]
    });
    expect(running.outcomes[0]).toMatchObject({ startJob: null, email: null, phase: "adopt" });

    const lost = await sweep({
      openRows: [
        row({
          phase: "adopt",
          tempVmId: "200",
          detail: "job:running",
          stepStartedAt: new Date(NOW - LEASE_MS - 1).toISOString()
        })
      ]
    });
    expect(lost.outcomes[0].row).toMatchObject({ phase: "adopt", detail: "job_lost" });
    expect(lost.outcomes[0].email?.step).toBe("retry:adopt");

    const unstamped = await sweep({
      openRows: [row({ phase: "seek", detail: "job:running", stepStartedAt: null })]
    });
    expect(unstamped.outcomes[0].email?.step).toBe("retry:seek");

    const cooling = await sweep({
      openRows: [row({ cooldownUntil: new Date(NOW + 1000).toISOString(), phase: "repoint" })]
    });
    expect(cooling.outcomes[0]).toMatchObject({ startJob: null, email: null, phase: "repoint" });

    const expired = await sweep({
      openRows: [
        row({
          phase: "repoint",
          cooldownUntil: "not-a-date"
        })
      ]
    });
    expect(expired.outcomes[0].phase).toBe("verify");
  });

  it("moves a finished purchase or adopt into a deploy, and a failed purchase back to seek", async () => {
    const ready = await sweep({
      openRows: [row({ phase: "purchase", detail: "job:ready", tempVmId: "200", purchaseCount: 1 })]
    });
    expect(ready.outcomes[0]).toMatchObject({ phase: "deploy_temp", startJob: "deploy_temp" });
    expect(ready.outcomes[0].row?.attemptCount).toBe(0);

    const adopted = await sweep({
      openRows: [row({ phase: "adopt", detail: "job:ready", tempVmId: "200" })]
    });
    expect(adopted.outcomes[0].startJob).toBe("deploy_temp");

    const redeployed = await sweep({
      openRows: [row({ phase: "deploy_temp", detail: "job:ready", tempVmId: "200" })]
    });
    expect(redeployed.outcomes[0].row?.phase).toBe("verify");
    expect(redeployed.outcomes[0].email?.step).toBe("repointed");

    const readyOnVerify = await sweep({
      openRows: [
        row({ phase: "verify", detail: "job:ready", stepStartedAt: new Date(NOW).toISOString() })
      ]
    });
    expect(readyOnVerify.outcomes[0].phase).toBe("verify");
    expect(readyOnVerify.outcomes[0].startJob).toBeNull();

    const failedBuy = await sweep({
      openRows: [row({ phase: "purchase", detail: "job:failed:card" })]
    });
    expect(failedBuy.outcomes[0].row).toMatchObject({ phase: "seek", attemptCount: 1 });
    expect(failedBuy.outcomes[0].email?.step).toBe("retry:seek");

    const charged = await sweep({
      openRows: [row({ phase: "purchase", detail: "job:failed:", tempVmId: "200" })]
    });
    expect(charged.outcomes[0].row?.phase).toBe("deploy_temp");

    const missing = await sweep({
      openRows: [row({ phase: "adopt", tempVmId: null })]
    });
    expect(missing.outcomes[0].row?.detail).toBe("missing_temp_vm");
    expect(missing.outcomes[0].email?.step).toBe("retry:adopt");

    const third = await sweep({
      openRows: [row({ phase: "deploy_temp", tempVmId: null, attemptCount: 2 })]
    });
    expect(third.outcomes[0].row?.phase).toBe("failed");
    expect(third.outcomes[0].email?.step).toBe("failed");
  });

  it("repoints, waits for a heartbeat, and goes active", async () => {
    const pointed = await sweep({ openRows: [row({ phase: "repoint", tempVmId: "200" })] });
    expect(pointed.outcomes[0].row).toMatchObject({
      phase: "verify",
      homeMediaOrigin: "wss://home.example",
      homeRouteOrigin: "wss://route.example",
      tempMediaOrigin: "wss://voice.example",
      attemptCount: 0
    });
    expect(pointed.outcomes[0].email?.step).toBe("repointed");

    const kept = await sweep({
      openRows: [
        row({
          phase: "repoint",
          homeMediaOrigin: "wss://kept",
          homeRouteOrigin: "wss://kept-route"
        })
      ]
    });
    expect(kept.outcomes[0].row?.homeMediaOrigin).toBe("wss://kept");
    expect(kept.outcomes[0].row?.homeRouteOrigin).toBe("wss://kept-route");

    const unchanged = await sweep({
      openRows: [row({ phase: "repoint", tempMediaOrigin: "wss://old" })],
      d: deps({
        repointToTemp: async () => ({
          origin: "",
          homeMedia: "wss://home.example",
          homeRoute: "wss://route.example"
        })
      })
    });
    expect(unchanged.outcomes[0].row?.tempMediaOrigin).toBe("wss://old");
    expect(unchanged.outcomes[0].email?.text).toContain("tunnel hostname unchanged");

    const emptyRestore = await sweep({
      openRows: [row({ phase: "repoint" })],
      d: deps({
        repointToTemp: async () => {
          throw new Error("");
        }
      })
    });
    expect(emptyRestore.outcomes[0].row?.detail).toBe("repoint_threw");

    const threw = await sweep({
      openRows: [row({ phase: "repoint" })],
      d: deps({
        repointToTemp: async () => {
          throw new Error("route down");
        }
      })
    });
    expect(threw.outcomes[0].row?.detail).toBe("route down");
    const text = await sweep({
      openRows: [row({ phase: "repoint" })],
      d: deps({
        repointToTemp: async () => {
          throw "nope";
        }
      })
    });
    expect(text.outcomes[0].row?.detail).toBe("repoint_threw");

    const waiting = await sweep({
      openRows: [row({ phase: "verify", stepStartedAt: new Date(NOW - 1000).toISOString() })]
    });
    expect(waiting.outcomes[0]).toMatchObject({ phase: "verify", email: null, startJob: null });

    const fromUpdated = await sweep({
      openRows: [row({ phase: "verify", stepStartedAt: null, updatedAt: new Date(NOW).toISOString() })]
    });
    expect(fromUpdated.outcomes[0].phase).toBe("verify");

    const staleStamp = await sweep({
      openRows: [row({ phase: "verify", stepStartedAt: "not-a-date" })]
    });
    expect(staleStamp.outcomes[0].row?.detail).toBe("heartbeat_not_fresh");

    const late = await sweep({
      openRows: [row({ phase: "verify", stepStartedAt: new Date(NOW - GRACE_MS).toISOString() })]
    });
    expect(late.outcomes[0].row?.detail).toBe("heartbeat_not_fresh");

    const fresh = await sweep({
      openRows: [row({ phase: "verify" })],
      d: deps({ heartbeatFreshSince: async () => true })
    });
    expect(fresh.outcomes[0].row?.phase).toBe("active");
    expect(fresh.outcomes[0].email?.step).toBe("active");
  });

  it("fails back only when the home vm is running, and returns the temp box", async () => {
    const stay = await sweep({
      openRows: [row({ phase: "active", tempVmId: "200" })],
      d: deps({ readVmState: async () => null })
    });
    expect(stay.outcomes[0]).toMatchObject({ phase: "active", startJob: null, email: null });

    const back = await sweep({
      openRows: [row({ phase: "active", tempVmId: "200" })],
      d: deps({ readVmState: async () => " Running " })
    });
    expect(back.outcomes[0].startJob).toBe("quiesce_temp");
    expect(back.outcomes[0].email?.step).toBe("failback_started");
    expect(back.outcomes[0].email?.text).toContain("home state  Running ");

    const mailed = await sweep({
      openRows: [row({ phase: "active", tempVmId: "200", lastEmailStep: "failback_started" })],
      d: deps({ readVmState: async () => "running" })
    });
    expect(mailed.outcomes[0].email?.step).toBe("job:quiesce_temp");

    const quiesced = await sweep({
      openRows: [row({ phase: "quiesce_temp", detail: "job:ready", tempVmId: "200" })]
    });
    expect(quiesced.outcomes[0].startJob).toBe("deploy_home");

    const homeReady = await sweep({
      openRows: [row({ phase: "deploy_home", detail: "job:ready", tempVmId: "200" })]
    });
    expect(homeReady.outcomes[0].phase).toBe("verify_home");

    const reverted = await sweep({
      openRows: [row({ phase: "deploy_home", detail: "job:failed:ssh", tempVmId: "200" })]
    });
    expect(reverted.outcomes[0].row).toMatchObject({ phase: "restore_temp", cooldownUntil: null });
    expect(reverted.outcomes[0].email?.step).toBe("failback_reverted");

    const gaveUp = await sweep({
      openRows: [
        row({ phase: "verify_home", detail: "job:failed:ssh", tempVmId: "200", attemptCount: 2 })
      ]
    });
    expect(gaveUp.outcomes[0].row?.phase).toBe("failed");
    expect(gaveUp.outcomes[0].email?.step).toBe("failed");

    const homeMiss = await sweep({
      openRows: [
        row({
          phase: "verify_home",
          tempVmId: "200",
          stepStartedAt: new Date(NOW - GRACE_MS).toISOString()
        })
      ]
    });
    expect(homeMiss.outcomes[0].row).toMatchObject({ phase: "restore_temp", cooldownUntil: null });
    expect(homeMiss.outcomes[0].email?.step).toBe("failback_reverted");

    const homeGaveUp = await sweep({
      openRows: [
        row({
          phase: "verify_home",
          tempVmId: "200",
          attemptCount: 2,
          stepStartedAt: new Date(NOW - GRACE_MS).toISOString()
        })
      ]
    });
    expect(homeGaveUp.outcomes[0].row?.phase).toBe("failed");
    expect(homeGaveUp.outcomes[0].email?.step).toBe("failed");

    const done = await sweep({
      openRows: [row({ phase: "verify_home", tempVmId: "200" })],
      d: deps({ heartbeatFreshSince: async () => true })
    });
    expect(done.outcomes[0].row?.phase).toBe("completed");
    expect(done.outcomes[0].email?.step).toBe("returned_to_pool");

    const refused = await sweep({
      openRows: [row({ phase: "release", tempVmId: "200" })],
      d: deps({ releaseTemp: async () => ({ ok: false, detail: "release_refused" }) })
    });
    expect(refused.outcomes[0].row?.detail).toBe("release_refused");

    const restoreNamed = await sweep({
      openRows: [row({ phase: "release", tempVmId: "200" })],
      d: deps({
        restoreHomeRouting: async () => {
          throw new Error("restore down");
        }
      })
    });
    expect(restoreNamed.outcomes[0].row?.detail).toBe("restore down");
    const restore = await sweep({
      openRows: [row({ phase: "release", tempVmId: "200" })],
      d: deps({
        restoreHomeRouting: async () => {
          throw new Error("");
        }
      })
    });
    expect(restore.outcomes[0].row?.detail).toBe("restore_routing_threw");
    const restoreText = await sweep({
      openRows: [row({ phase: "release", tempVmId: "200" })],
      d: deps({
        restoreHomeRouting: async () => {
          throw "nope";
        }
      })
    });
    expect(restoreText.outcomes[0].row?.detail).toBe("restore_routing_threw");
  });

  it("uses the job email when the pool-claim mail was already sent", async () => {
    const d = deps({ claimPool: vi.fn(async () => "200") });
    const { outcomes } = await sweep({
      openRows: [row({ lastEmailStep: "claimed_pool" })],
      d
    });
    expect(outcomes[0].email?.step).toBe("job:adopt");
  });

  it("closes an open failover when the home vm is running again", async () => {
    const claimPool = vi.fn(async () => "200");
    const recovered = await sweep({
      openRows: [row({ phase: "seek" })],
      d: deps({ claimPool, readVmState: async () => "running" })
    });
    expect(claimPool).not.toHaveBeenCalled();
    expect(recovered.outcomes[0].row).toMatchObject({ phase: "completed", detail: "home_recovered" });
    expect(recovered.outcomes[0].email?.step).toBe("home_recovered");

    const held = await sweep({
      openRows: [row({ phase: "adopt", tempVmId: "200" })],
      d: deps({ readVmState: async () => " Running " })
    });
    expect(held.outcomes[0].row?.phase).toBe("completed");
    expect(held.outcomes[0].email?.step).toBe("returned_to_pool");

    const routed = await sweep({
      openRows: [row({ phase: "verify", tempVmId: "200" })],
      d: deps({ readVmState: async () => "running", heartbeatFreshSince: async () => false })
    });
    expect(routed.outcomes[0].startJob).toBe("quiesce_temp");
    expect(routed.outcomes[0].email?.step).toBe("failback_started");

    const alreadyMailed = await sweep({
      openRows: [row({ phase: "verify", tempVmId: "200", lastEmailStep: "failback_started" })],
      d: deps({ readVmState: async () => "running" })
    });
    expect(alreadyMailed.outcomes[0].email?.step).toBe("job:quiesce_temp");

    const verifyNoTemp = await sweep({
      openRows: [row({ phase: "verify", tempVmId: null })],
      d: deps({ readVmState: async () => "running" })
    });
    expect(verifyNoTemp.outcomes[0].row).toMatchObject({ phase: "completed", detail: "home_recovered" });

    const preCutover = await sweep({
      openRows: [row({ phase: "deploy_temp", tempVmId: "200" })],
      d: deps({ readVmState: async () => "running" })
    });
    expect(preCutover.outcomes[0].row?.phase).toBe("completed");
    expect(preCutover.outcomes[0].email?.step).toBe("returned_to_pool");
  });

  it("keeps the temp box when a failback revert meets a running home vm", async () => {
    const releaseTemp = vi.fn(async () => ({ ok: true, detail: "pooled" }));
    const homeRunning = deps({ readVmState: async () => "running", releaseTemp });
    const missed = await sweep({
      openRows: [
        row({
          phase: "verify_home",
          tempVmId: "200",
          attemptCount: 1,
          homeMediaOrigin: "wss://home.example",
          stepStartedAt: new Date(NOW - GRACE_MS).toISOString()
        })
      ],
      d: homeRunning
    });
    expect(missed.outcomes[0].row).toMatchObject({ phase: "restore_temp", attemptCount: 2 });
    expect(releaseTemp).not.toHaveBeenCalled();

    const redeploy = await sweep({
      openRows: [missed.outcomes[0].row!],
      d: homeRunning
    });
    expect(redeploy.outcomes[0]).toMatchObject({ phase: "restore_temp", startJob: "deploy_temp" });
    expect(releaseTemp).not.toHaveBeenCalled();

    const pointed = await sweep({
      openRows: [{ ...redeploy.outcomes[0].row!, detail: "job:ready" }],
      d: homeRunning
    });
    expect(pointed.outcomes[0].row).toMatchObject({ phase: "restore_verify", attemptCount: 2 });
    expect(pointed.outcomes[0].startJob).toBeNull();
    expect(releaseTemp).not.toHaveBeenCalled();

    const quiet = await sweep({
      openRows: [
        row({
          phase: "restore_verify",
          tempVmId: "200",
          attemptCount: 2,
          stepStartedAt: new Date(NOW).toISOString()
        })
      ],
      d: homeRunning
    });
    expect(quiet.outcomes[0].row).toMatchObject({ phase: "restore_verify", attemptCount: 2 });
    expect(quiet.outcomes[0].startJob).toBeNull();

    const stillDown = await sweep({
      openRows: [
        row({
          phase: "restore_verify",
          tempVmId: "200",
          attemptCount: 1,
          stepStartedAt: new Date(NOW - GRACE_MS).toISOString()
        })
      ],
      d: homeRunning
    });
    expect(stillDown.outcomes[0].row).toMatchObject({
      phase: "restore_temp",
      attemptCount: 2,
      cooldownUntil: null
    });
    expect(releaseTemp).not.toHaveBeenCalled();

    const back = await sweep({
      openRows: [pointed.outcomes[0].row!],
      d: deps({
        readVmState: async () => "running",
        releaseTemp,
        heartbeatFreshSince: async () => true
      })
    });
    expect(back.outcomes[0].row).toMatchObject({ phase: "active", attemptCount: 2 });
    expect(back.outcomes[0].startJob).toBeNull();
    expect(releaseTemp).not.toHaveBeenCalled();
  });

  it("does not advance a finished row that was passed in", async () => {
    const { outcomes } = await sweep({
      openRows: [row({ phase: "completed" }), row({ id: "live", phase: "failed" })]
    });
    expect(outcomes).toEqual([]);
  });
});
