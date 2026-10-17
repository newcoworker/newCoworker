import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { OpsJobRow } from "@/lib/admin/ops-jobs";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import {
  resumePendingVpsSwaps,
  runSwapPhase,
  swapJobTouches,
  type SwapEngineDeps
} from "@/lib/vps/swap-tenants";

type SwapBusiness = NonNullable<Awaited<ReturnType<SwapEngineDeps["loadBusiness"]>>>;
type SwapInventory = NonNullable<Awaited<ReturnType<SwapEngineDeps["loadInventory"]>>>;
type SwapKey = NonNullable<Awaited<ReturnType<SwapEngineDeps["loadKey"]>>>;
type SwapBackupRecord = {
  source: "fresh" | "stored";
  storagePath: string;
  sha256: string;
  sizeBytes: number;
  createdAt: string | null;
};
type SwapSide = {
  businessId: string;
  businessName: string;
  tier: string;
  fromVm: number;
  toVm: number;
  toPlan: string;
  toBillingSubscriptionId: string | null;
  backup: SwapBackupRecord;
  deploy: "not_started" | "done";
};

function saved(params: Record<string, unknown>): {
  backedUp: boolean;
  assigned: boolean;
  sides: SwapSide[];
} {
  return params.swap as { backedUp: boolean; assigned: boolean; sides: SwapSide[] };
}

const KYP = "056034a7-e84c-444d-8d15-747eeb1fa899";
const SCAR = "6cc2d7ba-a007-49d4-93a4-586967e147f1";
const NOW = new Date("2026-10-17T08:00:00.000Z");

function job(partial: Partial<OpsJobRow> = {}): OpsJobRow {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    kind: "swap_vps",
    scope: "tenant",
    business_id: KYP,
    dry_run: false,
    params: { otherBusinessId: SCAR },
    status: "running",
    actor_email: "ops@example.com",
    log: "",
    step_index: 0,
    step_total: 3,
    targets: [],
    results: [],
    inflight_index: null,
    error: null,
    lease_until: null,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    started_at: NOW.toISOString(),
    finished_at: null,
    ...partial
  };
}

function business(partial: Partial<SwapBusiness> & Pick<SwapBusiness, "id" | "name">): SwapBusiness {
  return {
    status: "online",
    tier: "standard",
    vpsProvider: "hostinger",
    residencyMode: "supabase",
    hostingerVpsId: null,
    ...partial
  };
}

function backup(partial: Partial<SwapBackupRecord> = {}): SwapBackupRecord {
  return {
    source: "fresh",
    storagePath: "056034a7/latest.tar.gz",
    sha256: "a".repeat(64),
    sizeBytes: 10,
    createdAt: "2026-07-28T00:00:00.000Z",
    ...partial
  };
}

function side(partial: Partial<SwapSide> = {}): SwapSide {
  return {
    businessId: KYP,
    businessName: "KYP Ads",
    tier: "standard",
    fromVm: 2019601,
    toVm: 2017320,
    toPlan: "kvm2",
    toBillingSubscriptionId: "bill-scar",
    backup: backup(),
    deploy: "not_started",
    ...partial
  };
}

function world() {
  const businesses = new Map<string, SwapBusiness>([
    [KYP, business({ id: KYP, name: "KYP Ads", hostingerVpsId: "2019601", tier: "standard" })],
    [SCAR, business({ id: SCAR, name: "Scar Fairy", hostingerVpsId: "2017320", tier: "enterprise" })]
  ]);
  const inventory = new Map<number, SwapInventory & { notes?: string }>([
    [
      2019601,
      {
        vmId: 2019601,
        plan: "kvm4",
        state: "assigned",
        assignedBusinessId: KYP,
        billingSubscriptionId: "bill-kyp"
      }
    ],
    [
      2017320,
      {
        vmId: 2017320,
        plan: "kvm2",
        state: "assigned",
        assignedBusinessId: SCAR,
        billingSubscriptionId: "bill-scar"
      }
    ]
  ]);
  const keys = new Map<string, SwapKey>([
    ["2019601", { id: "key-kyp", businessId: KYP }],
    ["2017320", { id: "key-scar", businessId: SCAR }]
  ]);
  const probes = new Map<number, { reachable: boolean; ipv4: string | null } | "throw">([
    [2019601, { reachable: false, ipv4: null }],
    [2017320, { reachable: true, ipv4: "203.0.113.20" }]
  ]);
  const stored = new Map<string, Omit<SwapBackupRecord, "source"> | null>([
    [
      KYP,
      {
        storagePath: "kyp/latest.tar.gz",
        sha256: "b".repeat(64),
        sizeBytes: 28,
        createdAt: "2026-07-28T12:00:00.000Z"
      }
    ],
    [SCAR, null]
  ]);
  const calls: string[] = [];
  const logs: string[] = [];
  const heldLocks = new Set<string>();
  const deps: SwapEngineDeps = {
    now: () => NOW,
    log: (line) => logs.push(line),
    loadBusiness: async (id) => businesses.get(id) ?? null,
    loadInventory: async (vmId) => inventory.get(vmId) ?? null,
    loadKey: async (vpsId) => keys.get(vpsId) ?? null,
    probe: async (vmId) => {
      const probed = probes.get(vmId);
      if (probed === "throw" || !probed) throw new Error(`probe ${vmId}`);
      return probed;
    },
    latestBackup: async (id) => stored.get(id) ?? null,
    backupFresh: async (input) => {
      calls.push(`backup:${input.businessId}:${input.vpsHost}`);
      if (input.businessId === "boom") throw new Error("backup failed");
      return { storagePath: `${input.businessId}/fresh.tar.gz`, sha256: "c".repeat(64), sizeBytes: 4 };
    },
    setVpsPointer: async (id, vmId, plan) => {
      calls.push(`pointer:${id}:${vmId}:${plan}`);
      const row = businesses.get(id);
      if (!row) throw new Error("missing business");
      if (id === "pointer-boom") throw new Error("pointer failed");
      row.hostingerVpsId = vmId;
    },
    reassignInventory: async (input) => {
      calls.push(`inventory:${input.vmId}:${input.fromBusinessId}:${input.toBusinessId}`);
      if (input.notes.includes("THROW")) throw new Error("inventory failed");
      const row = inventory.get(input.vmId);
      if (!row) throw new Error("missing inventory");
      row.assignedBusinessId = input.toBusinessId;
      row.notes = input.notes;
    },
    reassignKey: async (keyId, businessId) => {
      calls.push(`key:${keyId}:${businessId}`);
      for (const key of keys.values()) {
        if (key.id === keyId) key.businessId = businessId;
      }
    },
    setBillingLink: async (id, billing) => {
      calls.push(`billing:${id}:${billing}`);
    },
    restore: async (input) => {
      calls.push(`restore:${input.businessId}:${input.vpsHost}`);
    },
    openTunnel: async (id, tier) => {
      calls.push(`tunnel:${id}:${tier}`);
      return { token: `token-${id}`, voiceHostname: `${id}.voice.example` };
    },
    redeploy: async (input) => {
      calls.push(`redeploy:${input.businessId}:${input.vpsId}:${input.tunnelToken}`);
      if (input.businessId === "redeploy-throw") throw new Error("redeploy exploded");
      if (input.tunnelToken === "bad") return { ok: false, detail: "" };
      if (input.tunnelToken === "bad-detail") return { ok: false, detail: "disk full" };
      return { ok: true, detail: "ok" };
    },
    reconnectTelnyx: async (input) => {
      calls.push(`telnyx:${input.businessId}:${input.voiceHostname}`);
    },
    renewLock: async (id) => {
      calls.push(`renew:${id}`);
      return heldLocks.has(id);
    },
    claimLock: async (id) => {
      calls.push(`claim:${id}`);
      heldLocks.add(id);
      return true;
    },
    releaseLock: async (id) => {
      calls.push(`release:${id}`);
      heldLocks.delete(id);
    }
  };
  return { businesses, inventory, keys, probes, stored, calls, logs, deps, heldLocks };
}

describe("swap checkpoint", () => {
  async function resume(params: Record<string, unknown>, probeResult = false) {
    const probed: number[] = [];
    const kicked: string[] = [];
    const result = await resumePendingVpsSwaps({
      jobs: [{ id: "shape", params }],
      probe: async (vmId) => {
        probed.push(vmId);
        return probeResult;
      },
      kick: async (id) => {
        kicked.push(id);
      }
    });
    return { probed, kicked, result };
  }

  it("treats a bad checkpoint as nothing left to deploy", async () => {
    const shapes: Record<string, unknown>[] = [
      {},
      { swap: null },
      { swap: [] },
      { swap: "no" },
      { swap: { backedUp: false, assigned: false, sides: [] } },
      { swap: { backedUp: true, assigned: "yes", sides: [] } },
      { swap: { backedUp: true, assigned: false, sides: "no" } },
      { swap: { backedUp: true, assigned: false, sides: [side()] } }
    ];
    const good = side();
    const badBackup = side({ backup: { ...backup(), source: "nope" as "fresh" } });
    shapes.push({ swap: { backedUp: true, assigned: false, sides: [badBackup, good] } });
    shapes.push({ swap: { backedUp: true, assigned: true, sides: [good, badBackup] } });
    for (const broken of [
      side({ businessId: 1 as unknown as string }),
      side({ businessName: 1 as unknown as string }),
      side({ tier: 1 as unknown as string }),
      side({ fromVm: "1" as unknown as number }),
      side({ toVm: "1" as unknown as number }),
      side({ toPlan: 1 as unknown as string }),
      side({ toBillingSubscriptionId: 1 as unknown as string }),
      side({ deploy: "later" as "done" }),
      side({ backup: { ...backup(), storagePath: 1 as unknown as string } }),
      side({ backup: { ...backup(), sha256: 1 as unknown as string } }),
      side({ backup: { ...backup(), sizeBytes: "1" as unknown as number } }),
      side({ backup: { ...backup(), createdAt: 1 as unknown as string } }),
      side({ backup: { ...backup(), source: "stored", createdAt: false as unknown as null } })
    ]) {
      shapes.push({ swap: { backedUp: true, assigned: false, sides: [broken, good] } });
    }
    for (const params of shapes) {
      const { probed, kicked } = await resume(params);
      expect(probed).toEqual([]);
      expect(kicked).toEqual(["shape"]);
    }
    const storedSide = side({ backup: backup({ source: "stored", createdAt: null }) });
    const pending = await resume({
      swap: { backedUp: true, assigned: true, sides: [good, storedSide] }
    });
    expect(pending.probed).toEqual([2017320, 2017320]);
    expect(pending.kicked).toEqual([]);
    const finished = await resume({
      swap: {
        backedUp: true,
        assigned: true,
        sides: [side({ deploy: "done", toVm: 9 }), side({ deploy: "done" })]
      }
    });
    expect(finished.probed).toEqual([]);
    expect(finished.kicked).toEqual(["shape"]);
  });

  it("matches either tenant, ignoring case", () => {
    expect(swapJobTouches({ business_id: null, params: {} }, [KYP])).toBe(false);
    expect(swapJobTouches({ business_id: KYP, params: { otherBusinessId: "" } }, [SCAR])).toBe(false);
    expect(swapJobTouches({ business_id: KYP, params: { otherBusinessId: 4 } }, [SCAR])).toBe(false);
    expect(swapJobTouches({ business_id: KYP.toUpperCase(), params: {} }, [KYP])).toBe(true);
    expect(
      swapJobTouches({ business_id: "other", params: { otherBusinessId: SCAR.toUpperCase() } }, [SCAR])
    ).toBe(true);
  });
});

describe("runSwapPhase", () => {
  it("moves KYP onto Scar Fairy's VM and waits for the maintenance VM", async () => {
    const { deps, calls, logs, businesses, inventory, keys } = world();
    const row = job();
    expect(await runSwapPhase(row, deps)).toBe("next");
    expect(calls.filter((call) => call.startsWith("backup:"))).toEqual([
      "backup:6cc2d7ba-a007-49d4-93a4-586967e147f1:203.0.113.20"
    ]);
    expect(logs.some((line) => line.includes("kyp/latest.tar.gz"))).toBe(true);
    expect(logs.some((line) => line.includes("No VM is stopped"))).toBe(true);
    expect(row.params.otherBusinessId).toBe(SCAR);
    const checkpoint = saved(row.params);
    expect(checkpoint?.sides[0]).toMatchObject({
      businessId: KYP,
      fromVm: 2019601,
      toVm: 2017320,
      toPlan: "kvm2",
      toBillingSubscriptionId: "bill-scar",
      backup: { source: "stored" }
    });
    expect(checkpoint?.sides[1].backup.source).toBe("fresh");

    row.step_index = 1;
    expect(await runSwapPhase(row, deps)).toBe("next");
    expect(businesses.get(KYP)?.hostingerVpsId).toBe("2017320");
    expect(businesses.get(SCAR)?.hostingerVpsId).toBe("2019601");
    expect(inventory.get(2017320)?.assignedBusinessId).toBe(KYP);
    expect(inventory.get(2019601)?.assignedBusinessId).toBe(SCAR);
    expect(keys.get("2017320")?.businessId).toBe(KYP);
    expect(keys.get("2019601")?.businessId).toBe(SCAR);
    expect(calls).toContain(`billing:${KYP}:bill-scar`);
    expect(calls).toContain(`billing:${SCAR}:bill-kyp`);
    const note = inventory.get(2017320)?.notes ?? "";
    expect(note).toContain("VM was not stopped");
    expect(note).toContain("Renewal was not turned off");
    expect(note).toContain("ops@example.com");

    row.step_index = 2;
    expect(await runSwapPhase(row, deps)).toBe("again");
    expect(calls).toContain(`restore:${KYP}:203.0.113.20`);
    expect(calls).toContain(`tunnel:${KYP}:standard`);
    expect(calls).toContain(`redeploy:${KYP}:2017320:token-${KYP}`);
    expect(calls).toContain(`telnyx:${KYP}:${KYP}.voice.example`);
    const restoreAt = calls.indexOf(`restore:${KYP}:203.0.113.20`);
    const tunnelAt = calls.indexOf(`tunnel:${KYP}:standard`);
    const redeployAt = calls.indexOf(`redeploy:${KYP}:2017320:token-${KYP}`);
    const telnyxAt = calls.indexOf(`telnyx:${KYP}:${KYP}.voice.example`);
    expect(restoreAt).toBeLessThan(tunnelAt);
    expect(tunnelAt).toBeLessThan(redeployAt);
    expect(redeployAt).toBeLessThan(telnyxAt);
    expect(saved(row.params)?.sides.map((item) => item.deploy)).toEqual([
      "done",
      "not_started"
    ]);

    expect(await runSwapPhase(row, deps)).toBe("wait");
    expect(logs.at(-1)).toMatch(/2019601 not reachable/);
    expect(saved(row.params)?.sides[1].deploy).toBe("not_started");
  });

  it("swaps the same pair back once both VMs answer", async () => {
    const box = world();
    const first = job();
    await runSwapPhase(first, box.deps);
    first.step_index = 1;
    await runSwapPhase(first, box.deps);
    box.probes.set(2019601, { reachable: true, ipv4: "203.0.113.61" });
    const back = job();
    expect(await runSwapPhase(back, box.deps)).toBe("next");
    expect(box.calls.filter((call) => call.startsWith("backup:")).length).toBeGreaterThanOrEqual(2);
    back.step_index = 1;
    expect(await runSwapPhase(back, box.deps)).toBe("next");
    expect(box.businesses.get(KYP)?.hostingerVpsId).toBe("2019601");
    expect(box.businesses.get(SCAR)?.hostingerVpsId).toBe("2017320");
    expect(box.inventory.get(2019601)?.assignedBusinessId).toBe(KYP);
    expect(box.keys.get("2019601")?.businessId).toBe(KYP);
  });

  it("refuses an unreachable tenant with no stored backup before any assignment", async () => {
    const box = world();
    box.stored.set(KYP, null);
    const row = job();
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(row.results).toEqual([
      expect.objectContaining({ ok: false, detail: expect.stringMatching(/no stored backup/) })
    ]);
    expect(row.params.swap).toBeUndefined();
    expect(box.calls.some((call) => call.startsWith("pointer:"))).toBe(false);
  });

  it("does not record a checkpoint when the fresh backup throws", async () => {
    const box = world();
    box.businesses.get(SCAR)!.id = "boom";
    box.inventory.get(2017320)!.assignedBusinessId = "boom";
    const row = job({ params: { otherBusinessId: "boom" } });
    box.businesses.set("boom", box.businesses.get(SCAR)!);
    await expect(runSwapPhase(row, box.deps)).rejects.toThrow(/backup failed/);
    expect(row.params.swap).toBeUndefined();
  });

  it("dry-run reports the plan and writes nothing", async () => {
    const box = world();
    const row = job({ dry_run: true, step_index: 2 });
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(row.results[0]).toMatchObject({ businessId: KYP, ok: true, detail: "dry-run" });
    expect(box.calls).toEqual([]);
    expect(box.logs.some((line) => line.includes("No VM would be stopped"))).toBe(true);
    expect(box.logs.some((line) => line.includes("Would restore"))).toBe(true);
    expect(box.logs.some((line) => line.includes("would back up"))).toBe(true);
  });

  it("dry-run refuses a job that does not name this tenant", async () => {
    const box = world();
    const row = job({ dry_run: true, business_id: null });
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(row.results[0]).toMatchObject({ businessId: "", ok: false });
    expect(box.calls).toEqual([]);
  });

  it("dry-run fails closed on the same guards as a live run", async () => {
    const box = world();
    box.stored.set(KYP, null);
    const row = job({ dry_run: true });
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(row.results[0]?.ok).toBe(false);
    box.stored.set(KYP, { storagePath: "p", sha256: "s", sizeBytes: 1, createdAt: null });
    const named = job({ dry_run: true });
    expect(await runSwapPhase(named, box.deps)).toBe("next");
    expect(box.logs.some((line) => line.includes("unknown time"))).toBe(true);
  });

  it("fails closed before it touches either VM", async () => {
    const cases: Array<{ tweak: (box: ReturnType<typeof world>, row: OpsJobRow) => void; match: RegExp }> = [
      { tweak: (_box, row) => (row.business_id = null), match: /this tenant and the other/ },
      { tweak: (_box, row) => (row.params = {}), match: /this tenant and the other/ },
      { tweak: (_box, row) => (row.params = { otherBusinessId: "" }), match: /this tenant and the other/ },
      { tweak: (_box, row) => (row.params = { otherBusinessId: KYP.toUpperCase() }), match: /different tenant/ },
      { tweak: (box) => box.businesses.delete(KYP), match: /not found/ },
      { tweak: (box) => box.businesses.delete(SCAR), match: /other tenant was not found/ },
      { tweak: (box) => (box.businesses.get(KYP)!.hostingerVpsId = null), match: /no Hostinger VM/ },
      { tweak: (box) => (box.businesses.get(SCAR)!.hostingerVpsId = "abc"), match: /no Hostinger VM/ },
      { tweak: (box) => (box.businesses.get(SCAR)!.hostingerVpsId = "0"), match: /no Hostinger VM/ },
      {
        tweak: (box) => (box.businesses.get(SCAR)!.hostingerVpsId = "9".repeat(20)),
        match: /no Hostinger VM/
      },
      { tweak: (box) => (box.businesses.get(SCAR)!.hostingerVpsId = "2019601"), match: /same VM/ },
      { tweak: (box) => (box.businesses.get(KYP)!.status = "wiped"), match: /wiped/ },
      { tweak: (box) => (box.businesses.get(SCAR)!.vpsProvider = "byos"), match: /not on Hostinger/ },
      {
        tweak: (box) => (box.businesses.get(SCAR)!.residencyMode = "vps"),
        match: /keeps data on the box/
      },
      { tweak: (box) => (box.businesses.get(KYP)!.id = HQ_BUSINESS_ID), match: /shares VM/ },
      { tweak: (box) => (box.businesses.get(KYP)!.hostingerVpsId = "1806097"), match: /shares VM/ },
      { tweak: (box) => box.inventory.delete(2017320), match: /no inventory row/ },
      { tweak: (box) => (box.inventory.get(2019601)!.state = "available"), match: /not assigned/ },
      { tweak: (box) => (box.inventory.get(2019601)!.assignedBusinessId = SCAR), match: /not assigned/ },
      { tweak: (box) => (box.inventory.get(2017320)!.plan = "kvm9"), match: /no usable plan/ }
    ];
    for (const item of cases) {
      const box = world();
      const row = job();
      item.tweak(box, row);
      if (box.businesses.get(KYP)?.id === HQ_BUSINESS_ID) {
        box.businesses.set(HQ_BUSINESS_ID, box.businesses.get(KYP)!);
        row.business_id = HQ_BUSINESS_ID;
        box.inventory.get(2019601)!.assignedBusinessId = HQ_BUSINESS_ID;
      }
      const tick = await runSwapPhase(row, box.deps);
      expect(tick).toBe("next");
      const detail = row.results[0]?.detail ?? box.logs.join("\n");
      if (item.match.source.includes("would move")) {
        expect(row.results[0]?.ok).toBe(true);
      } else {
        expect(detail).toMatch(item.match);
        expect(box.calls.some((call) => call.startsWith("pointer:"))).toBe(false);
      }
    }
  });

  it("treats a missing residency mode as central supabase data", async () => {
    const box = world();
    box.businesses.get(KYP)!.residencyMode = null;
    const row = job();
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(saved(row.params)?.backedUp).toBe(true);
    expect(row.results).toEqual([]);
  });

  it("does not assign when the second tenant has no backup", async () => {
    const box = world();
    box.probes.set(2017320, { reachable: false, ipv4: null });
    box.stored.set(SCAR, null);
    const row = job();
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(row.results[0]?.detail).toMatch(/Scar Fairy/);
    expect(row.params.swap).toBeUndefined();
  });

  it("records an unknown time when the stored backup has no timestamp", async () => {
    const box = world();
    box.stored.set(KYP, {
      storagePath: "kyp/latest.tar.gz",
      sha256: "b".repeat(64),
      sizeBytes: 28,
      createdAt: null
    });
    const row = job();
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(box.logs.some((line) => line.includes("unknown time"))).toBe(true);
    expect(saved(row.params)?.sides[0].backup.createdAt).toBeNull();
  });

  it("uses a stored backup when the probe has an address but the box is down", async () => {
    const box = world();
    box.probes.set(2019601, { reachable: false, ipv4: "203.0.113.61" });
    const row = job();
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(saved(row.params)?.sides[0].backup.source).toBe("stored");
    box.probes.set(2019601, "throw");
    const thrown = job();
    expect(await runSwapPhase(thrown, box.deps)).toBe("next");
    expect(saved(thrown.params)?.sides[0].backup.source).toBe("stored");
    box.probes.set(2019601, { reachable: true, ipv4: null });
    const blank = job();
    expect(await runSwapPhase(blank, box.deps)).toBe("next");
    expect(saved(blank.params)?.sides[0].backup.source).toBe("stored");
  });

  it("skips a backup or assignment that was already recorded", async () => {
    const box = world();
    const row = job();
    await runSwapPhase(row, box.deps);
    box.calls.length = 0;
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(box.logs.at(-1)).toBe("backup already recorded");
    expect(box.calls).toEqual([`renew:${KYP}`, `renew:${SCAR}`]);
    row.step_index = 1;
    const checkpoint = saved(row.params);
    if (!checkpoint) throw new Error("checkpoint");
    checkpoint.assigned = true;
    row.params = { ...row.params, swap: checkpoint };
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(box.logs.at(-1)).toBe("assignment already recorded");
  });

  it("retries assignment without marking it done when a write throws", async () => {
    const box = world();
    const row = job();
    await runSwapPhase(row, box.deps);
    row.step_index = 1;
    box.deps.reassignInventory = async () => {
      throw "inventory string";
    };
    expect(await runSwapPhase(row, box.deps)).toBe("wait");
    expect(saved(row.params)?.assigned).toBe(false);
    expect(box.logs.at(-1)).toMatch(/assignment failed: inventory string/);
    box.deps.reassignInventory = async () => {
      throw new Error("inventory failed");
    };
    expect(await runSwapPhase(row, box.deps)).toBe("wait");
    expect(box.calls.some((call) => call.startsWith("pointer:"))).toBe(false);
  });

  it("refuses a missing, foreign, or already-correct ssh key before writing", async () => {
    const missing = world();
    const row = job();
    await runSwapPhase(row, missing.deps);
    row.step_index = 1;
    missing.keys.delete("2017320");
    expect(await runSwapPhase(row, missing.deps)).toBe("next");
    expect(row.results[0]?.detail).toMatch(/no active ssh key/);

    const foreign = world();
    const foreignRow = job();
    await runSwapPhase(foreignRow, foreign.deps);
    foreignRow.step_index = 1;
    foreign.keys.set("2019601", { id: "key-other", businessId: "someone-else" });
    expect(await runSwapPhase(foreignRow, foreign.deps)).toBe("next");
    expect(foreignRow.results[0]?.detail).toMatch(/belongs to someone-else/);
    expect(foreign.calls.some((call) => call.startsWith("pointer:"))).toBe(false);

    const same = world();
    same.keys.set("2017320", { id: "key-scar", businessId: KYP });
    same.inventory.get(2017320)!.billingSubscriptionId = null;
    const sameRow = job();
    await runSwapPhase(sameRow, same.deps);
    sameRow.step_index = 1;
    expect(await runSwapPhase(sameRow, same.deps)).toBe("next");
    expect(same.calls.some((call) => call.startsWith("key:key-scar"))).toBe(false);
    expect(same.logs.some((line) => line.includes("no Hostinger billing id"))).toBe(true);
    expect(same.calls.some((call) => call.startsWith(`billing:${KYP}`))).toBe(false);
  });

  it("waits when the deploy cannot finish and does not mark that side done", async () => {
    const box = world();
    const row = job();
    await runSwapPhase(row, box.deps);
    row.step_index = 1;
    await runSwapPhase(row, box.deps);
    row.step_index = 2;
    box.businesses.get(KYP)!.hostingerVpsId = "999";
    expect(await runSwapPhase(row, box.deps)).toBe("wait");
    expect(saved(row.params)?.sides[0].deploy).toBe("not_started");

    box.businesses.get(KYP)!.hostingerVpsId = "2017320";
    box.deps.redeploy = async () => ({ ok: false, detail: "" });
    expect(await runSwapPhase(row, box.deps)).toBe("wait");
    expect(box.logs.at(-1)).toMatch(/redeploy failed/);

    box.deps.redeploy = async () => ({ ok: false, detail: "disk full" });
    expect(await runSwapPhase(row, box.deps)).toBe("wait");
    expect(box.logs.at(-1)).toMatch(/disk full/);

    box.deps.redeploy = async () => {
      throw "deploy string";
    };
    expect(await runSwapPhase(row, box.deps)).toBe("wait");
    box.deps.redeploy = async () => {
      throw new Error("deploy exploded");
    };
    expect(await runSwapPhase(row, box.deps)).toBe("wait");
    expect(saved(row.params)?.sides[0].deploy).toBe("not_started");

    box.businesses.delete(KYP);
    expect(await runSwapPhase(row, box.deps)).toBe("wait");
    expect(box.logs.at(-1)).toMatch(/not on vm 2017320/);
  });

  it("finishes when every side is already installed", async () => {
    const box = world();
    const installed = side({ deploy: "done" });
    const other = side({
      businessId: SCAR,
      businessName: "Scar Fairy",
      fromVm: 2017320,
      toVm: 2019601,
      deploy: "done"
    });
    const row = job({
      step_index: 4,
      params: {
        otherBusinessId: SCAR,
        swap: { backedUp: true, assigned: true, sides: [installed, other] }
      }
    });
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(row.results[0]).toMatchObject({ ok: true, detail: "swapped" });
    expect(box.calls.filter((call) => call.startsWith("release:"))).toEqual([
      `release:${KYP}`,
      `release:${SCAR}`
    ]);
    const missing = job({ step_index: 1, params: { otherBusinessId: SCAR } });
    expect(await runSwapPhase(missing, box.deps)).toBe("next");
    expect(missing.results[0]?.detail).toMatch(/backup checkpoint missing/);
    const unassigned = job({
      step_index: 2,
      params: {
        otherBusinessId: SCAR,
        swap: { backedUp: true, assigned: false, sides: [installed, other] }
      }
    });
    expect(await runSwapPhase(unassigned, box.deps)).toBe("next");
    expect(unassigned.results[0]?.detail).toMatch(/assignment checkpoint missing/);
    const unnamed = job({
      business_id: null,
      step_index: 4,
      params: {
        otherBusinessId: SCAR,
        swap: { backedUp: true, assigned: true, sides: [installed, other] }
      }
    });
    expect(await runSwapPhase(unnamed, box.deps)).toBe("next");
    expect(unnamed.results[0]).toEqual({ businessId: "", ok: true, detail: "swapped" });
  });

  it("finishes when the deferred VM comes back", async () => {
    const box = world();
    const row = job();
    await runSwapPhase(row, box.deps);
    row.step_index = 1;
    await runSwapPhase(row, box.deps);
    row.step_index = 2;
    expect(await runSwapPhase(row, box.deps)).toBe("again");
    box.probes.set(2019601, { reachable: true, ipv4: "203.0.113.61" });
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(row.results[0]).toEqual({ businessId: KYP, ok: true, detail: "swapped" });
    expect(saved(row.params)?.sides.every((entry) => entry.deploy === "done")).toBe(true);

    const unnamed = job();
    await runSwapPhase(unnamed, box.deps);
    unnamed.step_index = 1;
    await runSwapPhase(unnamed, box.deps);
    unnamed.step_index = 2;
    await runSwapPhase(unnamed, box.deps);
    unnamed.business_id = null;
    expect(await runSwapPhase(unnamed, box.deps)).toBe("next");
    expect(unnamed.results[0]).toEqual({ businessId: "", ok: true, detail: "swapped" });
  });

  it("holds the migration lease and will not start over a hardware move", async () => {
    const box = world();
    const row = job();
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(box.calls.filter((call) => call.startsWith("claim:"))).toEqual([`claim:${KYP}`, `claim:${SCAR}`]);
    expect(box.calls.some((call) => call.startsWith("release:"))).toBe(false);

    const busy = world();
    busy.deps.claimLock = async (id) => {
      busy.calls.push(`claim:${id}`);
      return id === KYP;
    };
    const blocked = job();
    expect(await runSwapPhase(blocked, busy.deps)).toBe("next");
    expect(blocked.results[0]?.detail).toMatch(/hardware migration/);
    expect(busy.calls.some((call) => call.startsWith("backup:"))).toBe(false);
    expect(busy.calls.filter((call) => call.startsWith("release:"))).toEqual([`release:${KYP}`]);

    const mid = world();
    const midRow = job();
    await runSwapPhase(midRow, mid.deps);
    mid.calls.length = 0;
    mid.deps.renewLock = async (id) => {
      mid.calls.push(`renew:${id}`);
      return id !== KYP;
    };
    mid.deps.claimLock = async (id) => {
      mid.calls.push(`claim:${id}`);
      return false;
    };
    midRow.step_index = 1;
    expect(await runSwapPhase(midRow, mid.deps)).toBe("wait");
    expect(mid.calls.filter((call) => call.startsWith("renew:"))).toEqual([
      `renew:${KYP}`,
      `renew:${SCAR}`
    ]);
    expect(mid.calls.filter((call) => call.startsWith("claim:"))).toEqual([`claim:${KYP}`]);
    expect(mid.logs.at(-1)).toMatch(/held by a hardware migration/);
    expect(mid.calls.some((call) => call.startsWith("pointer:"))).toBe(false);

    const shaken = world();
    const shakenRow = job();
    await runSwapPhase(shakenRow, shaken.deps);
    shaken.calls.length = 0;
    shaken.deps.renewLock = async (id) => {
      shaken.calls.push(`renew:${id}`);
      if (id === KYP) throw new Error("renew down");
      return true;
    };
    shakenRow.step_index = 1;
    expect(await runSwapPhase(shakenRow, shaken.deps)).toBe("wait");
    expect(shaken.calls.filter((call) => call.startsWith("renew:"))).toEqual([
      `renew:${KYP}`,
      `renew:${SCAR}`
    ]);
    expect(shaken.logs.some((line) => line.includes("could not be renewed: renew down"))).toBe(true);

    const claimDown = world();
    const claimRow = job();
    await runSwapPhase(claimRow, claimDown.deps);
    claimDown.calls.length = 0;
    claimDown.deps.renewLock = async (id) => {
      claimDown.calls.push(`renew:${id}`);
      return false;
    };
    claimDown.deps.claimLock = async (id) => {
      claimDown.calls.push(`claim:${id}`);
      if (id === KYP) throw new Error("claim down");
      return true;
    };
    claimRow.step_index = 1;
    expect(await runSwapPhase(claimRow, claimDown.deps)).toBe("wait");
    expect(claimDown.calls.filter((call) => call.startsWith("claim:"))).toEqual([
      `claim:${KYP}`,
      `claim:${SCAR}`
    ]);
    expect(claimDown.logs.some((line) => line.includes("could not be claimed: claim down"))).toBe(true);

    const adopted = world();
    adopted.deps.renewLock = async (id) => {
      adopted.calls.push(`renew:${id}`);
      return true;
    };
    adopted.deps.claimLock = async (id) => {
      adopted.calls.push(`claim:${id}`);
      return false;
    };
    const adoptedRow = job();
    expect(await runSwapPhase(adoptedRow, adopted.deps)).toBe("next");
    expect(saved(adoptedRow.params)?.backedUp).toBe(true);
    expect(adopted.calls.filter((call) => call.startsWith("renew:"))).toEqual([
      `renew:${KYP}`,
      `renew:${SCAR}`
    ]);
    expect(adopted.calls.some((call) => call.startsWith("claim:"))).toBe(false);

    const freshDown = world();
    freshDown.deps.renewLock = async (id) => {
      freshDown.calls.push(`renew:${id}`);
      if (id === SCAR) throw new Error("renew down");
      return false;
    };
    await expect(runSwapPhase(job(), freshDown.deps)).rejects.toThrow(/renew down/);
    expect(freshDown.calls.filter((call) => call.startsWith("release:"))).toEqual([`release:${KYP}`]);

    const reclaim = world();
    const reclaimRow = job();
    await runSwapPhase(reclaimRow, reclaim.deps);
    reclaim.heldLocks.clear();
    reclaim.calls.length = 0;
    reclaimRow.step_index = 1;
    expect(await runSwapPhase(reclaimRow, reclaim.deps)).toBe("next");
    expect(reclaim.calls.filter((call) => call.startsWith("claim:"))).toEqual([
      `claim:${KYP}`,
      `claim:${SCAR}`
    ]);

    const half = world();
    half.deps.claimLock = async (id) => {
      half.calls.push(`claim:${id}`);
      if (id === SCAR) throw new Error("lock db");
      return true;
    };
    await expect(runSwapPhase(job(), half.deps)).rejects.toThrow(/lock db/);
    expect(half.calls.filter((call) => call.startsWith("release:"))).toEqual([`release:${KYP}`]);

    const done = world();
    done.deps.releaseLock = async (id) => {
      done.calls.push(`release:${id}`);
      throw new Error("release down");
    };
    const finished = job({
      step_index: 4,
      params: {
        otherBusinessId: SCAR,
        swap: {
          backedUp: true,
          assigned: true,
          sides: [
            side({ deploy: "done" }),
            side({
              businessId: SCAR,
              businessName: "Scar Fairy",
              fromVm: 2017320,
              toVm: 2019601,
              deploy: "done"
            })
          ]
        }
      }
    });
    expect(await runSwapPhase(finished, done.deps)).toBe("next");
    expect(finished.results[0]?.detail).toBe("swapped");
    expect(done.logs.filter((line) => line.includes("could not release"))).toHaveLength(2);
  });

  it("replaces an earlier result when a later guard fails", async () => {
    const box = world();
    const row = job({ results: [{ businessId: KYP, ok: true, detail: "old" }] });
    row.business_id = null;
    expect(await runSwapPhase(row, box.deps)).toBe("next");
    expect(row.results).toEqual([{ businessId: "", ok: false, detail: expect.any(String) }]);
  });
});

describe("resumePendingVpsSwaps", () => {
  it("kicks a job whose VM answers and records probe or kick errors", async () => {
    const pending = {
      id: "job-1",
      params: {
        swap: {
          backedUp: true,
          assigned: true,
          sides: [side({ deploy: "not_started", toVm: 2019601 }), side({ deploy: "done" })]
        }
      }
    };
    const idle = { id: "job-2", params: {} };
    const second = {
      id: "job-3",
      params: {
        swap: {
          backedUp: true,
          assigned: true,
          sides: [side({ deploy: "not_started", toVm: 5 }), side({ deploy: "not_started", toVm: 6 })]
        }
      }
    };
    const kicked: string[] = [];
    const waiting = await resumePendingVpsSwaps({
      jobs: [pending],
      probe: async () => false,
      kick: async (id) => {
        kicked.push(id);
      }
    });
    expect(waiting).toEqual({ kicked: [], waiting: ["job-1"], errors: [] });

    const ready = await resumePendingVpsSwaps({
      jobs: [idle, pending],
      probe: async (vmId) => vmId === 2019601,
      kick: async (id) => {
        kicked.push(id);
      }
    });
    expect(ready.kicked).toEqual(["job-2", "job-1"]);

    const noisy = await resumePendingVpsSwaps({
      jobs: [second, pending],
      probe: async (vmId) => {
        if (vmId === 5) throw new Error("probe down");
        if (vmId === 6) throw "probe string";
        return vmId === 2019601;
      },
      kick: async (id) => {
        if (id === "job-1") throw new Error("kick down");
        throw "kick string";
      }
    });
    expect(noisy.kicked).toEqual([]);
    expect(noisy.waiting).toEqual(["job-3"]);
    expect(noisy.errors.join("\n")).toMatch(/probe down/);
    expect(noisy.errors.join("\n")).toMatch(/probe string/);
    expect(noisy.errors.join("\n")).toMatch(/kick down/);
  });
});

describe("swap sources", () => {
  it("does not stop a VM or turn renewal off", () => {
    for (const file of ["src/lib/vps/swap-tenants.ts", "src/lib/vps/swap-writes.ts", "src/lib/vps/swap-live.ts"]) {
      const text = readFileSync(join(process.cwd(), file), "utf8");
      expect(text).not.toMatch(/stopVirtualMachine\(|setAutoRenew\(|releaseVpsToPool\(/);
    }
  });
});
