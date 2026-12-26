import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  provisionVpsForBusiness,
  buildDefaultPostInstallScript,
  REPO_REQUIRED_ENV,
  VPS_REPO_PATH,
  chargedVirtualMachineId,
  resolvePriceItemId,
  hostingerTermForBillingPeriod,
  hostingerTermMonths,
  vpsPriceItemId,
  DEFAULT_TEMPLATE_ID,
  DEFAULT_US_DATA_CENTER_ID,
  DEFAULT_TIER_PRICE_ITEM,
  VPS_SIZE_PRICE_ITEM,
  assertPurchasePreconditions,
  defaultPurchaseHostname,
  isValidHostingerHostname,
  truncateBusinessId
} from "@/lib/hostinger/provision";
import type { HostingerClient } from "@/lib/hostinger/client";
import { createHostingerPurchaseLockStore } from "@/lib/db/hostinger-purchase-locks";

function makeClientStub<T extends Record<string, unknown> = Record<string, never>>(
  overrides: T = {} as T
) {
  return {
    createPublicKey: vi.fn().mockResolvedValue({ id: 9, name: "k", key: "ssh-ed25519 AAA k" }),
    // Hostinger post-install-script registration. Default success returns a
    // resource id; tests that exercise the 403 chicken-and-egg fallback
    // override this with a rejection. All tests that DON'T pass an
    // `input.postInstallScript` won't hit this stub at all because
    // provisionVpsForBusiness only calls it when content is provided.
    createPostInstallScript: vi
      .fn()
      .mockResolvedValue({ id: 555, name: "pis", content: "#!/bin/bash" }),
    purchaseVirtualMachine: vi.fn().mockResolvedValue({
      orderId: "o1",
      virtualMachines: [{ id: 42, state: "initial" }]
    }),
    // Standalone /setup for a payment_initiated VM Hostinger created
    // without running the purchase-embedded setup (KYP, Nov 27 2026).
    setupVirtualMachine: vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" }),
    deletePublicKey: vi.fn().mockResolvedValue(undefined),
    getVirtualMachine: vi.fn(),
    installMonarx: vi.fn().mockResolvedValue({ id: 1, name: "a", state: "initiated" }),
    // Pre-charge preconditions. Defaults are the healthy account: every size
    // at every term present in the catalog, one usable card.
    listCatalog: vi.fn().mockResolvedValue([fullVpsCatalogItem()]),
    listPaymentMethods: vi.fn().mockResolvedValue([usablePaymentMethod()]),
    ...overrides
  } as T & {
    createPublicKey: ReturnType<typeof vi.fn>;
    createPostInstallScript: ReturnType<typeof vi.fn>;
    purchaseVirtualMachine: ReturnType<typeof vi.fn>;
    setupVirtualMachine: ReturnType<typeof vi.fn>;
    deletePublicKey: ReturnType<typeof vi.fn>;
    getVirtualMachine: ReturnType<typeof vi.fn>;
    installMonarx: ReturnType<typeof vi.fn>;
    listCatalog: ReturnType<typeof vi.fn>;
    listPaymentMethods: ReturnType<typeof vi.fn>;
  };
}

/** Every VPS SKU we can derive, so precondition checks pass by default. */
function fullVpsCatalogItem() {
  return {
    id: "hostingercom-vps",
    name: "VPS",
    category: "VPS",
    prices: ["kvm1", "kvm2", "kvm4", "kvm8"].flatMap((size) =>
      ["1m", "1y", "2y"].map((term) => ({
        id: `hostingercom-vps-${size}-usd-${term}`,
        name: `${size} ${term}`,
        price: 2449,
        first_period_price: 1399,
        period: 1,
        period_unit: "month",
        currency: "USD"
      }))
    )
  };
}

function usablePaymentMethod(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: "Visa",
    identifier: "4242",
    payment_method: "card",
    is_default: true,
    is_expired: false,
    is_suspended: false,
    ...overrides
  };
}

/**
 * Minimal HostingerApiError-shaped stub. We don't import the real class to
 * keep this test decoupled from the client module, provisionVpsForBusiness
 * checks `err.name === "HostingerApiError"` duck-typed for the same reason
 * (see the `errStatus` helper in src/lib/hostinger/provision.ts).
 */
class FakeHostingerApiError extends Error {
  readonly endpoint: string;
  readonly status: number;
  readonly body: unknown;
  constructor(endpoint: string, status: number, body: unknown) {
    super(`Hostinger API ${endpoint} → HTTP ${status}`);
    this.name = "HostingerApiError";
    this.endpoint = endpoint;
    this.status = status;
    this.body = body;
  }
}

const fakeKeypair = {
  publicKey: "ssh-ed25519 AAAA test-comment\n",
  privateKeyPem: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n",
  fingerprintSha256: "SHA256:abcdef"
};

/**
 * In-memory purchase lock: single non-blocking claim, JS-atomic
 * check-and-set. Module scope so every provisionVpsForBusiness call site
 * can inject a fresh one: the lock dep is required since round 2, and a
 * call without it fails closed instead of buying unserialized.
 */
function makeFakePurchaseLock() {
  let heldBy: string | null = null;
  const events: string[] = [];
  return {
    events,
    lock: {
      acquire: async ({ businessId }: { businessId: string }) => {
        if (heldBy !== null) return null;
        heldBy = businessId;
        events.push(`acquired:${businessId}`);
        return {
          release: async () => {
            heldBy = null;
            events.push(`released:${businessId}`);
          },
          heartbeat: async () => true
        };
      }
    }
  };
}

/**
 * Deterministic virtual clock for the three-buyer harness. One clock
 * drives everything the harness and the provisioner read time from: the
 * buyers' `sleep` and `now`, box visibility (`visibleAtMs`), the /setup
 * hostname-change delay, the lock lease expiry, and `created_at`. Real
 * time never enters the test, so no wall-clock jitter can move a
 * boundary: a timer fires exactly when the virtual clock reaches its due
 * time, and the clock only advances when every buyer is waiting on a
 * virtual sleep. A sleep advances the clock by exactly its delay: the
 * main-CI flake (run 47242567211, attempt 2) came from the two real
 * clocks disagreeing at the 1ms boundary (a real `setTimeout` can
 * resolve when `Date.now` has advanced only `ms - 1`, eating the
 * provisioner's 1ms skew margin), and one exact clock removes that
 * disagreement by construction.
 */
type VirtualClock = ReturnType<typeof makeVirtualClock>;

function makeVirtualClock(startMs: number) {
  let nowMs = startMs;
  type Timer = { due: number; seq: number; run: () => void };
  const timers: Timer[] = [];
  let seq = 0;
  const now = () => nowMs;
  const sleep = (ms: number): Promise<void> => {
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      timers.push({ due: nowMs + ms, seq: seq++, run: resolve });
    });
  };
  // A one-shot virtual timer, for the /setup hostname-change delay. Exact:
  // the 1ms phase effect on a 100ms delay cannot move the race boundary.
  const later = (fn: () => void, ms: number): void => {
    timers.push({ due: nowMs + ms, seq: seq++, run: fn });
  };
  const fireDue = (): void => {
    for (;;) {
      let best = -1;
      for (let i = 0; i < timers.length; i++) {
        const t = timers[i]!;
        if (
          t.due <= nowMs &&
          (best === -1 ||
            t.due < timers[best]!.due ||
            (t.due === timers[best]!.due && t.seq < timers[best]!.seq))
        ) {
          best = i;
        }
      }
      if (best === -1) return;
      const [timer] = timers.splice(best, 1);
      timer!.run();
    }
  };
  const nextDueMs = (): number | null =>
    timers.length === 0 ? null : Math.min(...timers.map((t) => t.due));
  const advanceTo = (ms: number): void => {
    nowMs = ms;
  };
  return { now, sleep, later, fireDue, nextDueMs, advanceTo };
}

/**
 * Drive `work` under a virtual clock: advance virtual time to the next
 * due timer only after the microtask queue drains, so the buyers'
 * interleaving is fully deterministic. Throws loudly instead of hanging
 * when the buyers wait on something no virtual timer can release (a
 * real timer or a deadlock), and when virtual time runs past a generous
 * budget without the work finishing.
 */
async function runWithVirtualClock<T>(
  clock: VirtualClock,
  work: () => Promise<T>
): Promise<T> {
  // The whole three-buyer run is ~16s of virtual time (three ~5s skew
  // waits plus visibility delays); 10 minutes is a generous ceiling that
  // still fails fast on a runaway poll loop.
  const VIRTUAL_TIME_BUDGET_MS = 10 * 60 * 1000;
  const startMs = clock.now();
  let settled = false;
  let result: T | undefined;
  let failure: unknown;
  let hasFailure = false;
  const done = Promise.resolve().then(work);
  void done.then(
    (v) => {
      settled = true;
      result = v;
    },
    (e) => {
      settled = true;
      hasFailure = true;
      failure = e;
    }
  );
  // Let the microtask queue (and any real-timer callbacks the buyers
  // queued) run out before touching the clock, so no buyer still has
  // synchronous work to do when virtual time moves.
  const drain = async () => {
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
  };
  for (;;) {
    await drain();
    if (settled) break;
    clock.fireDue();
    await drain();
    if (settled) break;
    const next = clock.nextDueMs();
    if (next === null) {
      throw new Error(
        "virtual clock stalled: the buyers are waiting but no virtual timer is pending; " +
          "a real timer or a hang is holding the test up"
      );
    }
    if (next - startMs > VIRTUAL_TIME_BUDGET_MS) {
      throw new Error(
        `virtual clock budget exceeded: advanced past ${VIRTUAL_TIME_BUDGET_MS}ms without finishing`
      );
    }
    clock.advanceTo(next);
    clock.fireDue();
  }
  if (hasFailure) throw failure;
  return result as T;
}


describe("provisionVpsForBusiness", () => {
  it("runs the full happy path: keypair → upload → purchase → poll → monarx → persist (no Hostinger post-install hook)", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi
        .fn()
        .mockResolvedValueOnce({ id: 42, state: "installing", ipv4: [] })
        .mockResolvedValueOnce({
          id: 42,
          state: "running",
          ipv4: [{ id: 1, address: "1.2.3.4" }]
        })
    });

    const dbInsert = vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });

    const phases: string[] = [];

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: dbInsert },
        onProgress: (p) => { phases.push(p); }
      }
    );

    expect(result).toEqual({
      virtualMachineId: 42,
      publicIp: "1.2.3.4",
      sshUsername: "root",
      sshKey: expect.objectContaining({ id: "row-uuid", business_id: "biz-1" }),
      publicKeyId: 9,
      // No `postInstallScript` was provided in the input above so the
      // attach API was never called → result is `null` and the orchestrator
      // will exclusively rely on its SSH-bootstrap phase. The PIS-attached
      // path is exercised by the dedicated `attaches a Hostinger…` tests
      // further down.
      postInstallScriptId: null,
      hostingerBillingSubscriptionId: null
    });
    expect(phases).toEqual([
      "keypair_generated",
      "public_key_uploaded",
      "purchase_initiated",
      "purchase_completed",
      "vps_running",
      "monarx_installed",
      "ssh_key_persisted"
    ]);

    expect(client.purchaseVirtualMachine).toHaveBeenCalledTimes(1);
    const purchaseArg = client.purchaseVirtualMachine.mock.calls[0][0];
    expect(purchaseArg.item_id).toBe(DEFAULT_TIER_PRICE_ITEM.starter);
    expect(purchaseArg.setup.template_id).toBe(DEFAULT_TEMPLATE_ID);
    expect(purchaseArg.setup.data_center_id).toBe(DEFAULT_US_DATA_CENTER_ID);
    expect(purchaseArg.setup.public_key_ids).toEqual([9]);
    // No `input.postInstallScript` was provided → no attach attempt → no
    // `post_install_script_id` on the setup payload.
    expect(purchaseArg.setup.post_install_script_id).toBeUndefined();
    expect(client.createPostInstallScript).not.toHaveBeenCalled();
    expect(purchaseArg.setup.install_monarx).toBe(false);
    // FQDN required: Hostinger 422s bare labels since Jul 2026 (VPS:2004).
    expect(purchaseArg.setup.hostname).toMatch(/^nc-[A-Za-z0-9-]+\.newcoworker\.com$/);
  });

  it("polls for the VM when the purchase returns a pending payment_initiated order", async () => {
    // The purchase replies with an order and no VM; the VM appears under the
    // hostname we bought it with once payment settles. The list mock returns
    // nothing on the first poll, then the VM wearing the purchase hostname.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockImplementation(async () => {
        const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
        return [
          {
            id: 42,
            state: "initial",
            hostname: purchaseArg.setup.hostname,
            created_at: new Date().toISOString()
          }
        ];
      });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });
    const phases: string[] = [];

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: dbInsert },
        onProgress: (p) => { phases.push(p); }
      }
    );

    expect(result.virtualMachineId).toBe(42);
    expect(result.publicIp).toBe("1.2.3.4");
    expect(listVirtualMachines).toHaveBeenCalledTimes(2);
    expect(phases).toEqual([
      "keypair_generated",
      "public_key_uploaded",
      "purchase_initiated",
      "purchase_pending",
      "purchase_completed",
      "vps_running",
      "monarx_installed",
      "ssh_key_persisted"
    ]);
  });

  it("polls a pending order without a progress hook", async () => {
    // The pending poll's progress emission is optional: a caller with no
    // onProgress must still resolve the order instead of crashing on the
    // missing hook.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockImplementation(async () => {
          const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
          return [
            {
              id: 42,
              state: "initial",
              hostname: purchaseArg.setup.hostname,
              created_at: new Date().toISOString()
            }
          ];
        }),
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: vi.fn().mockResolvedValue({ id: "row-uuid" }) }
      }
    );
    expect(result.virtualMachineId).toBe(42);
  });

  it("throws a reconcilable HostingerApiError when a pending order never produces a VM", async () => {
    const phases: string[] = [];
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockResolvedValue({
        orderId: "o-pending",
        virtualMachines: [],
        status: "payment_initiated",
        subscriptionId: null
      }),
      listVirtualMachines: vi.fn().mockResolvedValue([])
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: { insertVpsSshKey: vi.fn() },
          onProgress: (p) => { phases.push(p); }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      // The orchestrator's fail-but-charge reconciler keys on exactly this
      // shape: HostingerApiError at the purchase endpoint, so it goes and
      // finds the box by hostname instead of abandoning a paid order.
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error & { endpoint?: unknown }).endpoint).toBe(
        "/api/vps/v1/virtual-machines"
      );
      expect((e as Error).message).toMatch(/still payment_initiated/);
      expect((e as Error).message).toMatch(/reconcile before retrying/);
      expect(phases).toContain("purchase_pending");
    }
  });

  it("never picks the tenant's live box when it wears the purchase hostname", async () => {
    // The hostname is fixed per business, so the tenant's LIVE box matches
    // the pending poll on the first try. It is in vps_inventory (assigned
    // to this business), so the poll must skip it even though its
    // created_at looks fresh, and time out instead of handing the live
    // box to the provisioner as if it were the new order's VM.
    const liveCreatedAt = new Date().toISOString();
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockImplementation(async () => {
      const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
      return [
        {
          id: 77,
          state: "running",
          hostname: purchaseArg.setup.hostname,
          created_at: liveCreatedAt
        }
      ];
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      getVirtualMachine: vi.fn()
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockResolvedValue([
              {
                vm_id: 77,
                assigned_business_id: "biz-1",
                state: "assigned"
              }
            ])
          }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error).message).toMatch(/still payment_initiated/);
    }
  });

  it("never picks a prior failed attempt's box when it wears the purchase hostname", async () => {
    // A box from an earlier failed attempt wears the same fixed hostname
    // and is NOT in vps_inventory, so the inventory exclusion cannot save
    // us. Its created_at predates this purchase, so the freshness window
    // (no earlier than 5s before the purchase started) must skip it and
    // the poll must time out instead of adopting the stale box.
    const staleCreatedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockImplementation(async () => {
      const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
      return [
        {
          id: 78,
          state: "running",
          hostname: purchaseArg.setup.hostname,
          created_at: staleCreatedAt
        }
      ];
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      getVirtualMachine: vi.fn()
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error).message).toMatch(/still payment_initiated/);
    }
  });

  it("throws instead of guessing when two fresh VMs match the purchase hostname", async () => {
    const freshCreatedAt = new Date().toISOString();
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockImplementation(async () => {
      const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
      const hostname = purchaseArg.setup.hostname;
      return [
        { id: 81, state: "initial", hostname, created_at: freshCreatedAt },
        { id: 82, state: "initial", hostname, created_at: freshCreatedAt }
      ];
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      getVirtualMachine: vi.fn()
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 10_000
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).message).toMatch(/refusing to guess which VM/);
      expect((e as Error).message).toMatch(/2 fresh VMs match/);
    }
  });

  it("tags the multiple-match refusal as a purchase-endpoint HostingerApiError for orphan recovery", async () => {
    // Same setup as "throws instead of guessing", but asserting the error
    // shape: the orchestrator's fail-but-charge reconciler only runs when
    // the error is a HostingerApiError at the purchase endpoint, so a
    // plain Error here would abandon a paid order instead of adopting it.
    const freshCreatedAt = new Date().toISOString();
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockImplementation(async () => {
      const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
      const hostname = purchaseArg.setup.hostname;
      return [
        { id: 81, state: "initial", hostname, created_at: freshCreatedAt },
        { id: 82, state: "initial", hostname, created_at: freshCreatedAt }
      ];
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      getVirtualMachine: vi.fn()
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 10_000
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error & { endpoint?: unknown }).endpoint).toBe(
        "/api/vps/v1/virtual-machines"
      );
      expect((e as Error).message).toMatch(/refusing to guess which VM/);
    }
  });

  it("matches a payment_initiated VM by its default hostname and runs setup immediately (KYP replay)", async () => {
    // KYP, Nov 27 2026: Hostinger created VM 2206540 at 4:01:04 AM MST with
    // its default hostname (srv2206540.hstgr.cloud) and never ran the
    // purchase-embedded setup, so the hostname-only poll burned the full
    // 25 minutes waiting for a VM wearing nc-<biz>.newcoworker.com that
    // could never appear. The poll must match the unbuilt box (fresh,
    // right plan, default hostname, no template) within one poll and run
    // /setup with the purchase payload immediately, instead of waiting
    // for the hostname to change on its own.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockImplementation(async () => [
        {
          id: 2206540,
          state: "initial",
          hostname: "srv2206540.hstgr.cloud",
          plan: "KVM 1",
          created_at: new Date().toISOString()
        }
      ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi
        .fn()
        .mockResolvedValueOnce({ id: 2206540, state: "installing", ipv4: [] })
        .mockResolvedValueOnce({
          id: 2206540,
          state: "running",
          ipv4: [{ id: 1, address: "1.2.3.4" }]
        })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "2206540",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });
    const phases: string[] = [];

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: {
          insertVpsSshKey: dbInsert,
          listVpsInventory: vi.fn().mockResolvedValue([])
        },
        onProgress: (p) => { phases.push(p); }
      }
    );

    expect(result.virtualMachineId).toBe(2206540);
    expect(result.publicIp).toBe("1.2.3.4");
    // Found within one poll after the empty first list, not after a
    // 25-minute wait for the purchase hostname.
    expect(listVirtualMachines).toHaveBeenCalledTimes(2);
    expect(purchaseVirtualMachine).toHaveBeenCalledTimes(1);
    expect(setupVirtualMachine).toHaveBeenCalledTimes(1);
    const [setupVmId, setupPayload] = setupVirtualMachine.mock.calls[0];
    expect(setupVmId).toBe(2206540);
    expect(setupPayload.hostname).toBe(
      purchaseVirtualMachine.mock.calls[0][0].setup.hostname
    );
    expect(setupPayload.template_id).toBe(DEFAULT_TEMPLATE_ID);
    expect(phases).toEqual([
      "keypair_generated",
      "public_key_uploaded",
      "purchase_initiated",
      "purchase_pending",
      "purchase_completed",
      "vps_running",
      "monarx_installed",
      "ssh_key_persisted"
    ]);
  });

  it("matches a payment_initiated VM with no hostname yet and runs setup immediately (KYP)", async () => {
    // Hostinger may create the payment_initiated box with no hostname at
    // all (not even the default srvNNNNNNN.hstgr.cloud): an unset hostname
    // is the same "setup never ran" tell as the default one, so the poll
    // must match it and run /setup immediately. This also covers the
    // logger's `vm.hostname ?? null` fallback on the setup path.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockImplementation(async () => [
        {
          id: 2206540,
          state: "initial",
          plan: "KVM 1",
          created_at: new Date().toISOString()
        }
      ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi
        .fn()
        .mockResolvedValueOnce({ id: 2206540, state: "installing", ipv4: [] })
        .mockResolvedValueOnce({
          id: 2206540,
          state: "running",
          ipv4: [{ id: 1, address: "1.2.3.4" }]
        })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "2206540",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: {
          insertVpsSshKey: dbInsert,
          listVpsInventory: vi.fn().mockResolvedValue([])
        }
      }
    );

    expect(result.virtualMachineId).toBe(2206540);
    expect(result.publicIp).toBe("1.2.3.4");
    expect(setupVirtualMachine).toHaveBeenCalledTimes(1);
    expect(setupVirtualMachine.mock.calls[0][0]).toBe(2206540);
  });

  it("does not run setup for a pending-order VM that already wears the purchase hostname", async () => {
    // A hostname match means Hostinger applied the purchase-embedded
    // setup; calling /setup again would re-provision a box that is
    // already building. Only the default-hostname (unbuilt) match runs it.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockImplementation(async () => {
      const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
      return [
        {
          id: 42,
          state: "initial",
          hostname: purchaseArg.setup.hostname,
          created_at: new Date().toISOString()
        }
      ];
    });
    const setupVirtualMachine = vi.fn();
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: {
          insertVpsSshKey: vi.fn().mockResolvedValue({ id: "row-uuid" }),
          listVpsInventory: vi.fn().mockResolvedValue([])
        }
      }
    );
    expect(result.virtualMachineId).toBe(42);
    expect(setupVirtualMachine).not.toHaveBeenCalled();
  });

  it("throws instead of guessing when two fresh unbuilt VMs share the default-hostname shape", async () => {
    // Two concurrent purchases (another business, same plan, same
    // seconds) both leave unbuilt default-hostname boxes. With two
    // candidates there is no safe attribution, so fail closed like the
    // hostname multiple-match does and never run setup on either.
    const freshCreatedAt = new Date().toISOString();
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      { id: 2206540, state: "initial", hostname: "srv2206540.hstgr.cloud", plan: "KVM 1", created_at: freshCreatedAt },
      { id: 2206541, state: "initial", hostname: "srv2206541.hstgr.cloud", plan: "KVM 1", created_at: freshCreatedAt }
    ]);
    const setupVirtualMachine = vi.fn();
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn()
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 10_000
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).message).toMatch(/refusing to guess which VM/);
      expect((e as Error).message).toMatch(/2 fresh VMs match/);
      expect(setupVirtualMachine).not.toHaveBeenCalled();
    }
  });

  it("ignores an unbuilt VM whose plan does not match the purchase", async () => {
    // A default-hostname box of the wrong size is another business's
    // order (or another attempt's), not this one. The poll must keep
    // waiting instead of adopting it.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 2206540,
        state: "initial",
        hostname: "srv2206540.hstgr.cloud",
        plan: "KVM 4",
        created_at: new Date().toISOString()
      }
    ]);
    const setupVirtualMachine = vi.fn();
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn()
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).message).toMatch(/still payment_initiated/);
      expect(setupVirtualMachine).not.toHaveBeenCalled();
    }
  });

  it("ignores an unbuilt VM with no plan label", async () => {
    // A plan the API did not report cannot be attributed to this order:
    // normalizeHostingerPlanSlug returns null, so the box is not a
    // candidate and the poll keeps waiting instead of adopting it.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 2206540,
        state: "initial",
        hostname: "srv2206540.hstgr.cloud",
        created_at: new Date().toISOString()
      }
    ]);
    const setupVirtualMachine = vi.fn();
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn()
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).message).toMatch(/still payment_initiated/);
      expect(setupVirtualMachine).not.toHaveBeenCalled();
    }
  });

  it("ignores an unbuilt VM with an unknown plan label", async () => {
    // "KVM 16" normalizes to no known size, so the plan check fails and
    // the box is not a candidate. The unknown slug also exercises the
    // final `kvm8` comparison and the null arm of the plan normalizer.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 2206540,
        state: "initial",
        hostname: "srv2206540.hstgr.cloud",
        plan: "KVM 16",
        created_at: new Date().toISOString()
      }
    ]);
    const setupVirtualMachine = vi.fn();
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn()
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).message).toMatch(/still payment_initiated/);
      expect(setupVirtualMachine).not.toHaveBeenCalled();
    }
  });

  it("ignores a stale unbuilt VM created before the purchase", async () => {
    // A default-hostname box that predates this order is a leftover from
    // an earlier attempt or another business, not this order's VM.
    const staleCreatedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 2206540,
        state: "initial",
        hostname: "srv2206540.hstgr.cloud",
        plan: "KVM 1",
        created_at: staleCreatedAt
      }
    ]);
    const setupVirtualMachine = vi.fn();
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn()
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).message).toMatch(/still payment_initiated/);
      expect(setupVirtualMachine).not.toHaveBeenCalled();
    }
  });

  it("ignores an unbuilt VM already recorded in vps_inventory", async () => {
    // An inventory row means the box belongs to a previous order, even
    // when it still wears a default hostname and looks fresh.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 2206540,
        state: "initial",
        hostname: "srv2206540.hstgr.cloud",
        plan: "KVM 1",
        created_at: new Date().toISOString()
      }
    ]);
    const setupVirtualMachine = vi.fn();
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn()
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockResolvedValue([
              { vm_id: 2206540, assigned_business_id: "biz-0", state: "available" }
            ])
          }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).message).toMatch(/still payment_initiated/);
      expect(setupVirtualMachine).not.toHaveBeenCalled();
    }
  });

  it("waits out a slow setup instead of abandoning the paid box (Scar Fairy)", async () => {
    // Scar Fairy: Hostinger setup can take hours. Once the unbuilt box
    // is matched and /setup runs, a long installing phase must be waited
    // out on the same VM id, never treated as a failure, never retired,
    // and never re-purchased.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 2206540,
        state: "initial",
        hostname: "srv2206540.hstgr.cloud",
        plan: "KVM 1",
        created_at: new Date().toISOString()
      }
    ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const getVirtualMachine = vi
      .fn()
      .mockResolvedValueOnce({ id: 2206540, state: "installing", ipv4: [] })
      .mockResolvedValueOnce({ id: 2206540, state: "installing", ipv4: [] })
      .mockResolvedValueOnce({ id: 2206540, state: "installing", ipv4: [] })
      .mockResolvedValueOnce({
        id: 2206540,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: {
          insertVpsSshKey: vi.fn().mockResolvedValue({ id: "row-uuid" }),
          listVpsInventory: vi.fn().mockResolvedValue([])
        }
      }
    );
    expect(result.virtualMachineId).toBe(2206540);
    expect(result.publicIp).toBe("1.2.3.4");
    expect(purchaseVirtualMachine).toHaveBeenCalledTimes(1);
    expect(setupVirtualMachine).toHaveBeenCalledTimes(1);
    expect(getVirtualMachine).toHaveBeenCalledTimes(4);
  });

  it("emits purchase_pending before the inventory read, so a failing read still leaves a pending row", async () => {
    // The inventory read gates the pending poll. If it fails, the poll
    // never runs, so without an up-front emit no pending row exists and
    // the next retry would buy again. The emit must land the moment the
    // payment_initiated reply comes back, before the read.
    const phases: string[] = [];
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockResolvedValue({
        orderId: "o-pending",
        virtualMachines: [],
        status: "payment_initiated",
        subscriptionId: null
      }),
      listVirtualMachines: vi.fn().mockResolvedValue([])
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockRejectedValue(new Error("inventory db down"))
          },
          onProgress: (p) => { phases.push(p); }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).message).toMatch(/cannot verify the pending Hostinger order/);
      expect(phases).toEqual([
        "keypair_generated",
        "public_key_uploaded",
        "purchase_initiated",
        "purchase_pending"
      ]);
    }
  });

  it("fails closed when the up-front purchase_pending write errors", async () => {
    // The 24 hour no-second-purchase block lives on the pending row. If
    // its write fails and the poll runs anyway, a later failure leaves no
    // row behind and the next retry buys again. Await the write and fail
    // before polling.
    const listVirtualMachines = vi.fn().mockResolvedValue([]);
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockResolvedValue({
        orderId: "o-pending",
        virtualMachines: [],
        status: "payment_initiated",
        subscriptionId: null
      }),
      listVirtualMachines
    });
    const onProgress = vi.fn(async (phase: string) => {
      if (phase === "purchase_pending") throw new Error("progress db down");
    });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: { insertVpsSshKey: vi.fn() },
          onProgress
        }
      )
    ).rejects.toThrow(/purchase_pending write failed/);
    expect(listVirtualMachines).not.toHaveBeenCalled();
  });

  it("re-emits purchase_pending from the poll after a minute so the job heartbeat stays fresh", async () => {
    // The pending poll beats at most once a minute. A settle that takes
    // over a minute must re-emit (carrying the same purchaseStartedAt) so
    // the stuck-job checker never claims the job mid-settle.
    const T0 = Date.now();
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockImplementation(async () => {
        const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
        return [
          {
            id: 42,
            state: "initial",
            hostname: purchaseArg.setup.hostname,
            created_at: new Date(T0 + 30_000).toISOString()
          }
        ];
      });
    // The fake clock jumps 61s once the poll starts ticking (first
    // list-VMs call): the up-front stamps stay at T0, and the poll's
    // first iteration sees T0 + 61s, so its beat re-emits with a positive
    // elapsedMs. Keyed on the list call, not on a now() call count, so
    // the lock wait's own deadline call does not shift the jump.
    const now = vi.fn(() =>
      listVirtualMachines.mock.calls.length === 0 ? T0 : T0 + 61_000
    );
    const progress: Array<{ phase: string; detail: Record<string, unknown> }> = [];
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        // The fake clock jumps 61s for the beat, so the poll window must
        // outlast the jump.
        readyTimeoutMs: 300_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: vi.fn().mockResolvedValue({ id: "row-uuid" }) },
        now,
        onProgress: (phase, detail) => {
          progress.push({ phase, detail });
        }
      }
    );
    expect(result.virtualMachineId).toBe(42);
    const pending = progress.filter((p) => p.phase === "purchase_pending");
    expect(pending).toHaveLength(2);
    expect(pending[0]?.detail).toMatchObject({ orderId: "o-pending", elapsedMs: 0 });
    expect(pending[1]?.detail).toMatchObject({
      orderId: "o-pending",
      purchaseStartedAt: new Date(T0).toISOString()
    });
    expect(pending[1]?.detail.elapsedMs).toBeGreaterThan(0);
  });

  it("skips a VM with no created_at in the pending poll (it cannot be proven fresh)", async () => {
    // Coverage for the created_at fallback in waitForPendingOrderVm: a VM
    // wearing our hostname but carrying no created_at can never be proven
    // to be this order's box, so the poll rides it out until the deadline
    // instead of adopting it.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines: vi.fn().mockImplementation(async () => {
        const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
        return [
          {
            id: 99,
            state: "running",
            hostname: purchaseArg.setup.hostname
          }
        ];
      })
    });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: { insertVpsSshKey: vi.fn() },
          onProgress: vi.fn()
        }
      )
    ).rejects.toThrow(/still payment_initiated/);
  });

  it("ignores VMs wearing another hostname in the pending poll", async () => {
    // Coverage for the hostname-mismatch arm of the pending poll filter:
    // a VM from another tenant's order must never count, even when it is
    // fresh. The poll waits past it until this order's own VM appears.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines: vi
        .fn()
        .mockResolvedValueOnce([
          {
            id: 99,
            state: "running",
            hostname: "someone-else.newcoworker.com",
            created_at: new Date().toISOString()
          }
        ])
        .mockImplementation(async () => {
          const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
          return [
            {
              id: 42,
              state: "initial",
              hostname: purchaseArg.setup.hostname,
              created_at: new Date().toISOString()
            }
          ];
        }),
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 50
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: vi.fn().mockResolvedValue({ id: "row-uuid" }) },
        onProgress: vi.fn()
      }
    );
    expect(result.virtualMachineId).toBe(42);
  });

  it("names an unknown order in the multiple-match refusal when the purchase returned no order id", async () => {
    // Coverage for the orderId fallback in waitForPendingOrderVm: two
    // fresh VMs wearing our hostname with no order id on the purchase
    // must refuse to guess, naming the order unknown.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: null,
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines: vi.fn().mockImplementation(async () => {
        const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
        const fresh = new Date().toISOString();
        return [
          { id: 42, state: "running", hostname: purchaseArg.setup.hostname, created_at: fresh },
          { id: 43, state: "running", hostname: purchaseArg.setup.hostname, created_at: fresh }
        ];
      })
    });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: { insertVpsSshKey: vi.fn() },
          onProgress: vi.fn()
        }
      )
    ).rejects.toThrow(/refusing to guess which VM the pending Hostinger order unknown created/);
  });

  it("rides out transient list-VMs errors in the pending poll until a VM appears", async () => {
    // A 500 then a network failure (HostingerApiError status 0) must not
    // fail the poll: the order is still settling, so the poll keeps going
    // until the deadline and accepts the VM when it finally appears.
    const freshCreatedAt = new Date().toISOString();
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi
      .fn()
      .mockRejectedValueOnce(
        new FakeHostingerApiError("/api/vps/v1/virtual-machines", 500, { message: "boom" })
      )
      .mockRejectedValueOnce(
        new FakeHostingerApiError("/api/vps/v1/virtual-machines", 0, null)
      )
      .mockImplementation(async () => {
        const purchaseArg = purchaseVirtualMachine.mock.calls[0][0];
        return [
          {
            id: 42,
            state: "initial",
            hostname: purchaseArg.setup.hostname,
            created_at: freshCreatedAt
          }
        ];
      });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: {
          insertVpsSshKey: vi.fn().mockResolvedValue({ id: "row-uuid" }),
          listVpsInventory: vi.fn().mockResolvedValue([])
        }
      }
    );
    expect(result.virtualMachineId).toBe(42);
    expect(listVirtualMachines).toHaveBeenCalledTimes(3);
  });

  it("fails fast on a non-transient list-VMs error in the pending poll", async () => {
    // A 422 is not transient: the list call itself is wrong (bad token,
    // bad filter), and retrying it until the deadline would only burn the
    // 25 minute window. Fail immediately so the orchestrator sees the real
    // error.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi
      .fn()
      .mockRejectedValueOnce(
        new FakeHostingerApiError("/api/vps/v1/virtual-machines", 422, {
          message: "unprocessable"
        })
      );
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      getVirtualMachine: vi.fn()
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 10_000
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          }
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error & { status?: unknown }).status).toBe(422);
      expect(listVirtualMachines).toHaveBeenCalledTimes(1);
    }
  });

  it("heartbeats at least every 10 minutes during a 20 minute build", async () => {
    // waitForVpsReady polls a box that takes 20 minutes to reach running.
    // The stuck-job checker kills jobs after 10 minutes of silence, so the
    // wait must emit vps_waiting_ready at most once a minute for the whole
    // build. A fake clock advances on each sleep so the 20 minutes pass
    // without waiting.
    let fakeNow = 0;
    const now = () => fakeNow;
    const sleep = vi.fn().mockImplementation(async (ms: number) => {
      fakeNow += ms;
    });
    let polls = 0;
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockImplementation(async () => {
        polls += 1;
        if (polls < 20) return { id: 42, state: "installing", ipv4: [] };
        return { id: 42, state: "running", ipv4: [{ id: 1, address: "1.2.3.4" }] };
      })
    });
    const beats: number[] = [];
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 60_000,
        readyTimeoutMs: 25 * 60 * 1000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep,
        now,
        db: { insertVpsSshKey: vi.fn().mockResolvedValue({ id: "row-uuid" }) },
        onProgress: (p) => {
          if (p === "vps_waiting_ready") beats.push(fakeNow);
        }
      }
    );
    expect(result.virtualMachineId).toBe(42);
    expect(result.publicIp).toBe("1.2.3.4");
    expect(beats.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < beats.length; i += 1) {
      expect(beats[i] - beats[i - 1]).toBeLessThanOrEqual(10 * 60 * 1000);
    }
  });

  it("uses Hostinger billing subscription lookup when purchase response omits subscription_id", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      }),
      listBillingSubscriptions: vi.fn().mockResolvedValue([
        { id: "billing-other", resource_id: "999" },
        { id: "billing-42", resource_id: "42" }
      ])
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: dbInsert }
      }
    );

    expect(result.hostingerBillingSubscriptionId).toBe("billing-42");
  });

  it("keeps billing subscription id null when lookup finds no matching VPS", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      }),
      listBillingSubscriptions: vi.fn().mockResolvedValue([
        { id: "billing-other", resource_id: "999" }
      ])
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: dbInsert }
      }
    );

    expect(result.hostingerBillingSubscriptionId).toBeNull();
  });


  it("uses Hostinger subscription_id from the purchase response when present", async () => {
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockResolvedValue({
        orderId: "o1",
        virtualMachines: [{ id: 42, state: "initial", subscription_id: "billing-direct" }]
      }),
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      }),
      listBillingSubscriptions: vi.fn()
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: dbInsert }
      }
    );

    expect(result.hostingerBillingSubscriptionId).toBe("billing-direct");
    expect(client.listBillingSubscriptions).not.toHaveBeenCalled();
  });

  it("uses the VM detail subscription_id when the list VM lacks it", async () => {
    // Bugbot (Medium) on merged #2340: the pending path could leave the
    // billing subscription id empty when the purchase-response VM lacked
    // it, even though the VM detail carried it. The detail is now the
    // first source in the chain.
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        subscription_id: "billing-detail",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      }),
      listBillingSubscriptions: vi.fn()
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: dbInsert }
      }
    );

    expect(result.hostingerBillingSubscriptionId).toBe("billing-detail");
    expect(client.listBillingSubscriptions).not.toHaveBeenCalled();
  });

  it("uses the order subscriptionId when the VM and detail lack it", async () => {
    // Third source in the chain: the order itself carries the billing
    // subscription id when neither VM record has it.
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockResolvedValue({
        orderId: "o1",
        subscriptionId: "billing-order",
        virtualMachines: [{ id: 42, state: "initial" }]
      }),
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      }),
      listBillingSubscriptions: vi.fn()
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: dbInsert }
      }
    );

    expect(result.hostingerBillingSubscriptionId).toBe("billing-order");
    expect(client.listBillingSubscriptions).not.toHaveBeenCalled();
  });

  it("uses the standard-tier price-item id when tier=standard", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "r",
      business_id: "b",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: "",
      private_key_pem: "",
      fingerprint_sha256: "",
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });

    await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "standard",
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert }
      }
    );

    // No PIS content was passed → no attach API call → no
    // `post_install_script_id` on the setup payload. The PIS-attach path
    // (with its own happy-path + 403-fallback assertions) is covered by
    // the dedicated tests further down.
    expect(client.purchaseVirtualMachine.mock.calls[0][0].setup.post_install_script_id).toBeUndefined();
    expect(client.purchaseVirtualMachine.mock.calls[0][0].item_id).toBe(
      DEFAULT_TIER_PRICE_ITEM.standard
    );
  });

  it("buys the vps_size-pinned SKU when the pin differs from the tier default (standard on kvm2)", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: "",
      private_key_pem: "",
      fingerprint_sha256: "",
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });

    await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "standard",
        vpsSize: "kvm2",
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert }
      }
    );

    expect(client.purchaseVirtualMachine.mock.calls[0][0].item_id).toBe(
      VPS_SIZE_PRICE_ITEM.kvm2
    );
    // The tier-keyed map is now derived from the size-keyed one; pin the
    // linkage so a future edit can't silently fork the two.
    expect(DEFAULT_TIER_PRICE_ITEM.starter).toBe(VPS_SIZE_PRICE_ITEM.kvm1);
    expect(DEFAULT_TIER_PRICE_ITEM.standard).toBe(VPS_SIZE_PRICE_ITEM.kvm2);
  });

  /**
   * Fleet strategy (Aug 2026): the customer's contract no longer picks the
   * SKU. A 24-month customer used to fund a 24-month box on day one, and
   * Hostinger will not refund us, so that hardware sat behind their own
   * 30-day money-back window at our risk. Term hardware is bought later, by
   * the contract-upgrade sweep, once that exposure has closed.
   */
  const runPurchase = async (
    input: { billingPeriod?: "annual" | "biennial" | "monthly" | null; hostingerTerm?: "1m" | "1y" | "2y" | null }
  ) => {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    await provisionVpsForBusiness(
      { businessId: "biz-term", tier: "starter", pollIntervalMs: 1, ...input },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: vi.fn().mockResolvedValue({ id: "row", business_id: "biz-term" }) }
      }
    );
    return client.purchaseVirtualMachine.mock.calls[0][0].item_id as string;
  };

  it("buys MONTHLY for a contract customer, so no term box sits inside their refund window", async () => {
    expect(await runPurchase({ billingPeriod: "biennial" })).toBe("hostingercom-vps-kvm1-usd-1m");
    expect(await runPurchase({ billingPeriod: "annual" })).toBe("hostingercom-vps-kvm1-usd-1m");
  });

  it("buys the term a caller names explicitly (the contract-upgrade sweep's path)", async () => {
    expect(await runPurchase({ billingPeriod: "biennial", hostingerTerm: "2y" })).toBe(
      "hostingercom-vps-kvm1-usd-2y"
    );
    expect(await runPurchase({ billingPeriod: "biennial", hostingerTerm: "1y" })).toBe(
      "hostingercom-vps-kvm1-usd-1y"
    );
    // An explicit term wins even when it disagrees with the contract: the
    // sweep buys the REMAINING shortfall, not the whole contract term.
    expect(await runPurchase({ billingPeriod: "annual", hostingerTerm: "1m" })).toBe(
      "hostingercom-vps-kvm1-usd-1m"
    );
  });

  it("falls back to monthly when a caller passes a null term", async () => {
    expect(await runPurchase({ billingPeriod: "biennial", hostingerTerm: null })).toBe(
      "hostingercom-vps-kvm1-usd-1m"
    );
  });

  it("an explicit monthly contract (and a null one) buys the monthly SKU", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    await provisionVpsForBusiness(
      { businessId: "biz-term-m", tier: "starter", billingPeriod: "monthly", pollIntervalMs: 1 },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: vi.fn().mockResolvedValue({ id: "row", business_id: "biz-term-m" }) }
      }
    );
    expect(client.purchaseVirtualMachine.mock.calls[0][0].item_id).toBe(
      "hostingercom-vps-kvm1-usd-1m"
    );
  });

  it("attaches a Hostinger post-install script when content is provided (happy path)", async () => {
    const client = makeClientStub({
      createPostInstallScript: vi
        .fn()
        .mockResolvedValue({ id: 9001, name: "newcoworker-biz-1-abc", content: "" }),
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });
    const phases: string[] = [];

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        buildPostInstallScript: () => "#!/bin/bash\necho hi",
        postInstallScriptName: "custom-pis-name",
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert },
        onProgress: (p) => { phases.push(p); }
      }
    );

    expect(client.createPostInstallScript).toHaveBeenCalledWith(
      "custom-pis-name",
      "#!/bin/bash\necho hi"
    );
    expect(client.purchaseVirtualMachine.mock.calls[0][0].setup.post_install_script_id).toBe(9001);
    expect(result.postInstallScriptId).toBe(9001);
    expect(phases).toContain("post_install_script_registered");
  });

  /**
   * Regression, Scar Fairy 2026-08-29. `buildPostInstallScript` used to be a
   * finished STRING built by the caller, so the purchase path could not embed
   * the key it had not yet minted and leaned entirely on Hostinger honouring
   * `setup.public_key_ids`. Hostinger dropped it, VM 1939337 came up without
   * the key, and the provision died on "All configured authentication methods
   * failed" holding a box we had already paid for.
   *
   * Assert the argument the builder RECEIVES, so the key that reaches the
   * script is provably the key we persist and later SSH with.
   */
  it("hands the builder the public half of the keypair it just minted", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const seenByBuilder: string[] = [];
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        buildPostInstallScript: (key) => {
          seenByBuilder.push(key);
          return `#!/bin/bash\n# key=${key.trim()}`;
        },
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert }
      }
    );

    expect(seenByBuilder).toEqual([fakeKeypair.publicKey]);
    // The key handed to the builder is the same one we upload to Hostinger
    // and the same one we persist, so the box, the account, and the row
    // cannot drift apart.
    expect(client.createPublicKey.mock.calls[0][1]).toBe(fakeKeypair.publicKey.trim());
    expect(dbInsert.mock.calls[0][0].public_key).toBe(fakeKeypair.publicKey);
    expect(result.sshKey.public_key).toBe(fakeKeypair.publicKey);
    // And the built content, not some other string, is what gets registered.
    expect(client.createPostInstallScript.mock.calls[0][1]).toContain(
      `# key=${fakeKeypair.publicKey.trim()}`
    );
  });

  it("falls back gracefully when post-install-script attach hits 403 (chicken-and-egg on fresh accounts)", async () => {
    const pisStub = vi
      .fn()
      .mockRejectedValueOnce(
        new FakeHostingerApiError("/api/vps/v1/post-install-scripts", 403, {
          message: "[VPS:2000] Unauthorized"
        })
      );
    const client = makeClientStub({
      createPostInstallScript: pisStub,
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });
    const phases: string[] = [];

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        buildPostInstallScript: () => "#!/bin/bash\necho hi",
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert },
        onProgress: (p) => { phases.push(p); }
      }
    );

    // 403 is swallowed → setup payload omits post_install_script_id and
    // result.postInstallScriptId is null. The orchestrator's SSH-bootstrap
    // pass is what bootstraps the host on this path.
    expect(pisStub).toHaveBeenCalledTimes(1);
    expect(client.purchaseVirtualMachine.mock.calls[0][0].setup.post_install_script_id).toBeUndefined();
    expect(result.postInstallScriptId).toBeNull();
    expect(phases).not.toContain("post_install_script_registered");
    // Provisioning still completed end-to-end.
    expect(phases).toContain("ssh_key_persisted");
  });

  it("retries the post-install-script attach once on timeout and uses the second attempt's id", async () => {
    // status 0 = HostingerClient's timeout/network wrapper. First attempt
    // times out, second succeeds → the PIS still lands and purchase carries
    // its id. (Root cause of the Jul 8 2026 Truly Insurance 5% failure,
    // a single slow POST used to abort the whole provision.)
    const pisStub = vi
      .fn()
      .mockRejectedValueOnce(
        new FakeHostingerApiError("/api/vps/v1/post-install-scripts", 0, null)
      )
      .mockResolvedValueOnce({ id: 9002, name: "pis-retry", content: "" });
    const client = makeClientStub({
      createPostInstallScript: pisStub,
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });
    const phases: string[] = [];

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        buildPostInstallScript: () => "#!/bin/bash\necho hi",
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert },
        onProgress: (p) => { phases.push(p); }
      }
    );

    expect(pisStub).toHaveBeenCalledTimes(2);
    expect(client.purchaseVirtualMachine.mock.calls[0][0].setup.post_install_script_id).toBe(9002);
    expect(result.postInstallScriptId).toBe(9002);
    expect(phases).toContain("post_install_script_registered");
  });

  it("degrades to no-PIS (SSH-bootstrap fallback) when the attach times out twice", async () => {
    const timeoutErr = () =>
      new FakeHostingerApiError("/api/vps/v1/post-install-scripts", 0, null);
    const pisStub = vi
      .fn()
      .mockRejectedValueOnce(timeoutErr())
      .mockRejectedValueOnce(timeoutErr());
    const client = makeClientStub({
      createPostInstallScript: pisStub,
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });
    const phases: string[] = [];

    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        buildPostInstallScript: () => "#!/bin/bash\necho hi",
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert },
        onProgress: (p) => { phases.push(p); }
      }
    );

    // Both attempts timed out → degrade exactly like the 403 path: no
    // post_install_script_id on the setup payload, provision still
    // completes, and the orchestrator's SSH-bootstrap pass does the work.
    expect(pisStub).toHaveBeenCalledTimes(2);
    expect(client.purchaseVirtualMachine.mock.calls[0][0].setup.post_install_script_id).toBeUndefined();
    expect(result.postInstallScriptId).toBeNull();
    expect(phases).not.toContain("post_install_script_registered");
    expect(phases).toContain("ssh_key_persisted");
  });

  it("re-throws non-403 errors from createPostInstallScript", async () => {
    const pisStub = vi
      .fn()
      .mockRejectedValueOnce(
        new FakeHostingerApiError("/api/vps/v1/post-install-scripts", 500, {
          message: "Internal Server Error"
        })
      );
    const client = makeClientStub({ createPostInstallScript: pisStub });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-500",
          tier: "starter",
          buildPostInstallScript: () => "#!/bin/bash\n",
          pollIntervalMs: 1
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn(),
          db: {
            insertVpsSshKey: vi.fn().mockResolvedValue({
              id: "x",
              business_id: "",
              hostinger_vps_id: "",
              hostinger_public_key_id: 0,
              public_key: "",
              private_key_pem: "",
              fingerprint_sha256: "",
              ssh_username: "root",
              created_at: "",
              rotated_at: null
            })
          }
        }
      )
    ).rejects.toThrow(/HTTP 500/);
    // Purchase MUST NOT have happened, non-recoverable Hostinger errors
    // abort before we charge the customer's card.
    expect(client.purchaseVirtualMachine).not.toHaveBeenCalled();
  });

  it("re-throws when createPostInstallScript throws a HostingerApiError with a non-numeric status", async () => {
    // Branch coverage for `errStatus`: we only swallow 403 when the error's
    // `.status` is the *number* 403. A malformed HostingerApiError that
    // surfaces `.status: "403"` (string), which can happen if a future
    // refactor of the client serialises it via JSON round-trip, must NOT
    // hit the 403 fast-path. Instead we re-throw, fail before the purchase,
    // and surface the underlying issue in the orchestrator's `failed` row.
    class StringStatusHostingerError extends Error {
      readonly endpoint = "/api/vps/v1/post-install-scripts";
      readonly status = "403" as unknown as number; /* DELIBERATELY wrong shape */
      readonly body = { message: "bad shape" };
      constructor() {
        super("Hostinger API HTTP <stringly-typed>");
        this.name = "HostingerApiError";
      }
    }
    const pisStub = vi.fn().mockRejectedValueOnce(new StringStatusHostingerError());
    const client = makeClientStub({ createPostInstallScript: pisStub });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-stringly-status",
          tier: "starter",
          buildPostInstallScript: () => "#!/bin/bash\n",
          pollIntervalMs: 1
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn()
        }
      )
    ).rejects.toThrow(/<stringly-typed>/);
    // Stringly-typed status doesn't match the 403 swallow branch → purchase
    // never happens.
    expect(client.purchaseVirtualMachine).not.toHaveBeenCalled();
  });

  it("re-throws non-HostingerApiError errors from createPostInstallScript", async () => {
    // Defense-in-depth: a network-layer Error (not a HostingerApiError) has
    // no `.status`, so the 403 fast-path can't apply. The provisioner
    // should treat it as fatal and bail before charging the card.
    const pisStub = vi.fn().mockRejectedValueOnce(new Error("ECONNRESET"));
    const client = makeClientStub({ createPostInstallScript: pisStub });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-econn",
          tier: "starter",
          buildPostInstallScript: () => "#!/bin/bash\n",
          pollIntervalMs: 1
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn()
        }
      )
    ).rejects.toThrow(/ECONNRESET/);
    expect(client.purchaseVirtualMachine).not.toHaveBeenCalled();
  });

  it("uses a default timestamped script name when postInstallScriptName is omitted", async () => {
    const pisStub = vi
      .fn()
      .mockResolvedValue({ id: 9002, name: "auto", content: "" });
    const client = makeClientStub({
      createPostInstallScript: pisStub,
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "r",
      business_id: "b",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: "",
      private_key_pem: "",
      fingerprint_sha256: "",
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });

    await provisionVpsForBusiness(
      {
        businessId: "biz-default-name",
        tier: "starter",
        buildPostInstallScript: () => "#!/bin/bash\n",
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert }
      }
    );

    expect(pisStub).toHaveBeenCalledWith(
      expect.stringMatching(/^newcoworker-biz-default-name-/),
      "#!/bin/bash\n"
    );
  });

  it("includes payment_method_id and coupons in the purchase when provided", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      }),
      // The named method has to actually be on the account: the pre-charge
      // check refuses an id the purchase would send but Hostinger cannot bill.
      listPaymentMethods: vi
        .fn()
        .mockResolvedValue([usablePaymentMethod({ id: 42333536, is_default: false })])
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "r",
      business_id: "b",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: "",
      private_key_pem: "",
      fingerprint_sha256: "",
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });

    await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        paymentMethodId: 42333536,
        coupons: ["WELCOME5"],
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert }
      }
    );

    const req = client.purchaseVirtualMachine.mock.calls[0][0];
    expect(req.payment_method_id).toBe(42333536);
    expect(req.coupons).toEqual(["WELCOME5"]);
  });

  // Everything from `purchaseVirtualMachine` returning onward runs on a box
  // the account is ALREADY paying for. A bare throw there abandons it, and
  // the orchestrator's fail-but-charge reconciler used to key only on the
  // purchase CALL failing, so this whole window was invisible to it.
  describe("failures after the charge lands", () => {
    async function failAfterPurchase(
      clientDeps: Record<string, unknown>,
      extra: Record<string, unknown> = {}
    ): Promise<unknown> {
      const client = makeClientStub(clientDeps);
      try {
        await provisionVpsForBusiness(
          { businessId: "biz-1", tier: "starter", pollIntervalMs: 1 },
          {
            purchaseLock: makeFakePurchaseLock().lock as never,
            client: client as unknown as HostingerClient,
            generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
            sleep: vi.fn(),
            ...extra
          }
        );
      } catch (err) {
        return err;
      }
      throw new Error("should have thrown");
    }

    it("names the paid VM when the ready-poll gives up", async () => {
      const err = await failAfterPurchase({
        getVirtualMachine: vi
          .fn()
          .mockResolvedValueOnce({ id: 42, state: "installing", ipv4: [] })
          .mockResolvedValueOnce({ id: 42, state: "error", ipv4: [] })
      });
      expect(chargedVirtualMachineId(err)).toBe(42);
      // The operator has to be able to read "money moved" off the message
      // alone: this is what reaches the dashboard row and the ops email.
      expect((err as Error).message).toMatch(/charge has already landed/);
      // The original cause survives for whoever debugs the actual failure.
      expect((err as Error).message).toMatch(/state=error/);
      expect(((err as Error).cause as Error).message).toMatch(/state=error/);
    });

    // The LAST post-purchase step, and the one that matters most: without a
    // persisted key the box is running, paid for, and permanently unreachable
    // by us. KIN's stranded VM 1936826 was exactly this shape, Aug 2026.
    it("names the paid VM when the ssh-key write fails", async () => {
      const err = await failAfterPurchase(
        {
          // Healthy box, so the ready-poll passes and the WRITE is what fails.
          getVirtualMachine: vi
            .fn()
            .mockResolvedValue({ id: 42, state: "running", ipv4: [{ id: 1, address: "1.2.3.4" }] })
        },
        { db: { insertVpsSshKey: vi.fn().mockRejectedValue(new Error("unique index violation")) } }
      );
      expect(chargedVirtualMachineId(err)).toBe(42);
      expect((err as Error).message).toMatch(/charge has already landed/);
      expect((err as Error).message).toMatch(/unique index violation/);
    });

    it("stays null for a failure BEFORE the purchase, where no money moved", async () => {
      const client = makeClientStub({
        createPublicKey: vi.fn().mockRejectedValue(new Error("token lacks public-keys scope"))
      });
      let caught: unknown;
      try {
        await provisionVpsForBusiness(
          { businessId: "biz-1", tier: "starter", pollIntervalMs: 1 },
          {
            purchaseLock: makeFakePurchaseLock().lock as never,
            client: client as unknown as HostingerClient,
            generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
            sleep: vi.fn()
          }
        );
      } catch (err) {
        caught = err;
      }
      expect(client.purchaseVirtualMachine).not.toHaveBeenCalled();
      expect(chargedVirtualMachineId(caught)).toBeNull();
    });

    it("stays null for an unrelated error object", () => {
      expect(chargedVirtualMachineId(new Error("nope"))).toBeNull();
      expect(chargedVirtualMachineId(null)).toBeNull();
      expect(chargedVirtualMachineId("string")).toBeNull();
    });

    // The guard is duck-typed on `name` so it survives the module boundary,
    // which means anything can claim the name. The id is re-validated, so a
    // borrowed name cannot smuggle a bogus VM into an adopt.
    it("stays null when something borrows the name without a usable VM id", () => {
      const borrow = (virtualMachineId: unknown): Error => {
        const e = new Error("borrowed");
        e.name = "PostPurchaseProvisionError";
        return Object.assign(e, { virtualMachineId });
      };
      expect(chargedVirtualMachineId(borrow(undefined))).toBeNull();
      expect(chargedVirtualMachineId(borrow("1936826"))).toBeNull();
      expect(chargedVirtualMachineId(borrow(0))).toBeNull();
      expect(chargedVirtualMachineId(borrow(-1))).toBeNull();
      expect(chargedVirtualMachineId(borrow(12.5))).toBeNull();
      expect(chargedVirtualMachineId(borrow(1936826))).toBe(1936826);
    });

    it("still names the VM when the underlying failure was not an Error", async () => {
      const err = await failAfterPurchase({
        // A rejected non-Error (a bare string from some client path) must not
        // cost us the VM id: that id is the whole point of the wrapper.
        getVirtualMachine: vi.fn().mockRejectedValue("hostinger said no")
      });
      expect(chargedVirtualMachineId(err)).toBe(42);
      expect((err as Error).message).toMatch(/hostinger said no/);
    });
  });

  describe("uploaded SSH key revocation on failure", () => {
    it("revokes the uploaded public key when the purchase fails", async () => {
      const client = makeClientStub({
        purchaseVirtualMachine: vi.fn().mockRejectedValue(new Error("card declined"))
      });
      await expect(
        provisionVpsForBusiness(
          { businessId: "biz-1", tier: "starter", pollIntervalMs: 1, readyTimeoutMs: 10_000 },
          {
            purchaseLock: makeFakePurchaseLock().lock as never,
            client: client as unknown as HostingerClient,
            generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
            sleep: vi.fn().mockResolvedValue(undefined),
            db: { insertVpsSshKey: vi.fn() }
          }
        )
      ).rejects.toThrow(/card declined/);
      // The key was uploaded (id 9) but no DB row references it: the row is
      // only written on success in step 7. Revoke it so the failed attempt
      // leaves no live credential behind.
      expect(client.deletePublicKey).toHaveBeenCalledTimes(1);
      expect(client.deletePublicKey).toHaveBeenCalledWith(9);
    });

    it("revokes the uploaded public key when a post-purchase step fails", async () => {
      const client = makeClientStub({
        getVirtualMachine: vi
          .fn()
          .mockResolvedValueOnce({ id: 42, state: "installing", ipv4: [] })
          .mockResolvedValueOnce({ id: 42, state: "error", ipv4: [] })
      });
      await expect(
        provisionVpsForBusiness(
          { businessId: "biz-1", tier: "starter", pollIntervalMs: 1, readyTimeoutMs: 10_000 },
          {
            purchaseLock: makeFakePurchaseLock().lock as never,
            client: client as unknown as HostingerClient,
            generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
            sleep: vi.fn().mockResolvedValue(undefined),
            db: { insertVpsSshKey: vi.fn() }
          }
        )
      ).rejects.toThrow(/state=error/);
      expect(client.deletePublicKey).toHaveBeenCalledTimes(1);
      expect(client.deletePublicKey).toHaveBeenCalledWith(9);
    });

    it("does not revoke the key when provisioning succeeds", async () => {
      const client = makeClientStub({
        getVirtualMachine: vi.fn().mockResolvedValueOnce({
          id: 42,
          state: "running",
          ipv4: [{ id: 1, address: "1.2.3.4" }]
        })
      });
      await provisionVpsForBusiness(
        { businessId: "biz-1", tier: "starter", pollIntervalMs: 1, readyTimeoutMs: 10_000 },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: vi.fn().mockResolvedValue({
              id: "row-uuid",
              business_id: "biz-1",
              hostinger_vps_id: "42",
              hostinger_public_key_id: 9,
              public_key: fakeKeypair.publicKey,
              private_key_pem: fakeKeypair.privateKeyPem,
              fingerprint_sha256: fakeKeypair.fingerprintSha256,
              ssh_username: "root",
              created_at: "2026-01-01T00:00:00Z",
              rotated_at: null
            })
          }
        }
      );
      expect(client.deletePublicKey).not.toHaveBeenCalled();
    });

    it("still throws the original error when the revoke itself fails", async () => {
      const client = makeClientStub({
        deletePublicKey: vi.fn().mockRejectedValue(new Error("Hostinger 500")),
        purchaseVirtualMachine: vi.fn().mockRejectedValue(new Error("card declined"))
      });
      await expect(
        provisionVpsForBusiness(
          { businessId: "biz-1", tier: "starter", pollIntervalMs: 1, readyTimeoutMs: 10_000 },
          {
            purchaseLock: makeFakePurchaseLock().lock as never,
            client: client as unknown as HostingerClient,
            generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
            sleep: vi.fn().mockResolvedValue(undefined),
            db: { insertVpsSshKey: vi.fn() }
          }
        )
      ).rejects.toThrow(/card declined/);
      expect(client.deletePublicKey).toHaveBeenCalledWith(9);
    });
  });

  it("bails when getVirtualMachine eventually reports state=error", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi
        .fn()
        .mockResolvedValueOnce({ id: 42, state: "installing", ipv4: [] })
        .mockResolvedValueOnce({ id: 42, state: "error", ipv4: [] })
    });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn()
        }
      )
    ).rejects.toThrow(/state=error/);
  });

  // Regression: the poll loop previously only checked state=error, so a VPS
  // that landed in `stopped` (billing decline / manual hPanel stop) or
  // `suspended` (account review) during provisioning would be polled for
  // the full readyTimeout (default 25 min) before failing. Both are
  // terminal from the orchestrator's perspective and must fail fast.
  it.each(["stopped", "suspended"] as const)(
    "bails when getVirtualMachine reports terminal state=%s",
    async (terminalState) => {
      const client = makeClientStub({
        getVirtualMachine: vi
          .fn()
          .mockResolvedValueOnce({ id: 42, state: "installing", ipv4: [] })
          .mockResolvedValueOnce({ id: 42, state: terminalState, ipv4: [] })
      });
      const sleep = vi.fn();
      await expect(
        provisionVpsForBusiness(
          {
            businessId: "biz-1",
            tier: "starter",
            pollIntervalMs: 1,
            // Deliberately very long, the test asserts we bail on the
            // terminal state *before* burning this window.
            readyTimeoutMs: 15 * 60 * 1000
          },
          {
            purchaseLock: makeFakePurchaseLock().lock as never,
            client: client as unknown as HostingerClient,
            generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
            sleep
          }
        )
      ).rejects.toThrow(new RegExp(`state=${terminalState}`));
      // Two polls: installing → terminal. We must NOT have kept polling.
      expect(client.getVirtualMachine).toHaveBeenCalledTimes(2);
    }
  );

  it("bails on timeout when VPS never reports running", async () => {
    // Deterministic clock, following the file's established pattern (a
    // manual fake clock advanced only by sleep): the lock grant is
    // instantaneous in fake time, so the lock-wait subtraction takes
    // nothing off the ready budget and the error names exactly 5ms. The
    // fail-first version of this test had the lock grant cost 1ms of
    // fake wall time, reproducing the main-CI flake (run 47242567211,
    // attempt 1), where a loaded runner's ~1ms lock acquisition made
    // the error name 4ms instead.
    const startMs = Date.parse("2026-11-28T00:00:00.000Z");
    let nowMs = startMs;
    let heldBy: string | null = null;
    const lock = {
      acquire: async ({ businessId }: { businessId: string }) => {
        if (heldBy !== null) return null;
        heldBy = businessId;
        return {
          release: async () => {
            heldBy = null;
          },
          heartbeat: async () => true
        };
      }
    };
    const client = makeClientStub({
      getVirtualMachine: vi
        .fn()
        .mockResolvedValue({ id: 42, state: "installing", ipv4: [] })
    });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 5
        },
        {
          purchaseLock: lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: async (ms: number) => {
            nowMs += ms;
          },
          now: () => nowMs
        }
      )
    ).rejects.toThrow(/not running after 5ms/);
  });

  it("bails when VPS is running but has no public IPv4", async () => {
    // Same deterministic clock as the timeout test above: the lock
    // grant is instantaneous in fake time, so the ready budget stays
    // exactly 5ms and the error names 5ms. This test only asserts the
    // "not running" shape, so it stays green either way.
    const startMs = Date.parse("2026-11-28T00:00:00.000Z");
    let nowMs = startMs;
    let heldBy: string | null = null;
    const lock = {
      acquire: async ({ businessId }: { businessId: string }) => {
        if (heldBy !== null) return null;
        heldBy = businessId;
        return {
          release: async () => {
            heldBy = null;
          },
          heartbeat: async () => true
        };
      }
    };
    const client = makeClientStub({
      getVirtualMachine: vi
        .fn()
        // Running but no IPv4 → falls through the ready check (`firstIpv4` is
        // falsy) and eventually times out. We give a tight timeout so the
        // test finishes fast.
        .mockResolvedValue({ id: 42, state: "running", ipv4: [] })
    });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 5
        },
        {
          purchaseLock: lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: async (ms: number) => {
            nowMs += ms;
          },
          now: () => nowMs
        }
      )
    ).rejects.toThrow(/not running/);
  });

  it("continues (logs + emits no monarx_installed) when Monarx install throws", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      }),
      installMonarx: vi.fn().mockRejectedValue(new Error("monarx unavailable"))
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row",
      business_id: "b",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: "",
      private_key_pem: "",
      fingerprint_sha256: "",
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });
    const phases: string[] = [];

    const res = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert },
        onProgress: (p) => { phases.push(p); }
      }
    );

    expect(res.virtualMachineId).toBe(42);
    expect(phases).not.toContain("monarx_installed");
    expect(phases).toContain("ssh_key_persisted");
  });

  async function runProvisionWithMonarx(installMonarx: ReturnType<typeof vi.fn>) {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      }),
      installMonarx
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row",
      business_id: "b",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: "",
      private_key_pem: "",
      fingerprint_sha256: "",
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });
    const phases: string[] = [];
    const sleep = vi.fn(async (_ms: number) => {});
    const res = await provisionVpsForBusiness(
      { businessId: "biz-1", tier: "starter", pollIntervalMs: 1 },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep,
        db: { insertVpsSshKey: dbInsert },
        onProgress: (phase) => {
          phases.push(phase);
        }
      }
    );
    return { res, phases, sleep, client };
  }

  function monarxLockError() {
    return new FakeHostingerApiError("/api/vps/v1/virtual-machines/42/monarx", 403, {
      message: "[VPS:2047] VPS has unfinished actions. Please wait."
    });
  }

  it("retries Monarx install after a 403 [VPS:2047] unfinished-actions lock", async () => {
    const installMonarx = vi
      .fn()
      .mockRejectedValueOnce(monarxLockError())
      .mockResolvedValueOnce({ id: 2, name: "monarx", state: "initiated" });
    const { res, phases, sleep } = await runProvisionWithMonarx(installMonarx);
    expect(res.virtualMachineId).toBe(42);
    expect(installMonarx).toHaveBeenCalledTimes(2);
    expect(installMonarx).toHaveBeenCalledWith(42);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([5_000]);
    expect(phases).toContain("monarx_installed");
  });

  it("retries Monarx when only the error message names unfinished actions", async () => {
    const lock = new FakeHostingerApiError("/api/vps/v1/virtual-machines/42/monarx", 403, null);
    lock.message = "Hostinger API HTTP 403: VPS has UNFINISHED ACTIONS, please wait";
    const installMonarx = vi
      .fn()
      .mockRejectedValueOnce(lock)
      .mockResolvedValueOnce({ id: 2, name: "monarx", state: "initiated" });
    const { phases, sleep } = await runProvisionWithMonarx(installMonarx);
    expect(installMonarx).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([5_000]);
    expect(phases).toContain("monarx_installed");
  });

  it("continues with a warning after exhausting Monarx [VPS:2047] retries", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const installMonarx = vi.fn().mockRejectedValue(monarxLockError());
      const { res, phases, sleep } = await runProvisionWithMonarx(installMonarx);
      expect(res.virtualMachineId).toBe(42);
      expect(installMonarx).toHaveBeenCalledTimes(5);
      expect(sleep.mock.calls.map((c) => c[0])).toEqual([5_000, 10_000, 20_000, 30_000]);
      expect(phases).not.toContain("monarx_installed");
      expect(phases).toContain("ssh_key_persisted");
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).toContain("Monarx install failed; continuing without malware scanner");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("does not retry Monarx install on non-2047 errors", async () => {
    const cases = [
      new FakeHostingerApiError("/api/vps/v1/virtual-machines/42/monarx", 422, {
        message: "Validation failed"
      }),
      new FakeHostingerApiError("/api/vps/v1/virtual-machines/42/monarx", 500, {
        message: "[VPS:2047] VPS has unfinished actions. Please wait."
      }),
      new FakeHostingerApiError("/api/vps/v1/virtual-machines/42/monarx", 403, {
        message: "Unauthorized"
      }),
      new FakeHostingerApiError("/api/vps/v1/virtual-machines/42/monarx", 403, undefined)
    ];
    for (const failure of cases) {
      const installMonarx = vi.fn().mockRejectedValue(failure);
      const { res, phases, sleep } = await runProvisionWithMonarx(installMonarx);
      expect(res.virtualMachineId).toBe(42);
      expect(installMonarx).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(phases).not.toContain("monarx_installed");
    }
  });

  it("does not retry Monarx when the 403 body cannot be serialized", async () => {
    const failure = new FakeHostingerApiError(
      "/api/vps/v1/virtual-machines/42/monarx",
      403,
      null
    );
    const circular: Record<string, unknown> = { message: "locked" };
    circular.self = circular;
    (failure as { body: unknown }).body = circular;
    const installMonarx = vi.fn().mockRejectedValue(failure);
    const { phases, sleep } = await runProvisionWithMonarx(installMonarx);
    expect(installMonarx).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(phases).not.toContain("monarx_installed");
  });

  it("uses custom templateId/dataCenterId/hostname/itemId overrides", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 99,
        state: "running",
        ipv4: [{ id: 1, address: "9.9.9.9" }]
      }),
      purchaseVirtualMachine: vi.fn().mockResolvedValue({
        orderId: "o2",
        virtualMachines: [{ id: 99, state: "initial" }]
      }),
      // This test overrides itemId to prove the override reaches the payload,
      // so the catalog has to contain it or the pre-charge SKU check refuses.
      listCatalog: vi.fn().mockResolvedValue([
        {
          ...fullVpsCatalogItem(),
          prices: [
            ...fullVpsCatalogItem().prices,
            { id: "custom-price", name: "custom", price: 1, first_period_price: 1 }
          ]
        }
      ])
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row",
      business_id: "b",
      hostinger_vps_id: "99",
      hostinger_public_key_id: 9,
      public_key: "",
      private_key_pem: "",
      fingerprint_sha256: "",
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });

    await provisionVpsForBusiness(
      {
        businessId: "custom-biz",
        tier: "starter",
        itemId: "custom-price",
        templateId: 7,
        dataCenterId: 29,
        // FQDN, not a bare label: Hostinger 422s the latter on the
        // purchase-embedded setup, and the pre-charge check now refuses it.
        hostname: "custom-host.example.com",
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert }
      }
    );

    const req = client.purchaseVirtualMachine.mock.calls[0][0];
    expect(req.item_id).toBe("custom-price");
    expect(req.setup.template_id).toBe(7);
    expect(req.setup.data_center_id).toBe(29);
    expect(req.setup.hostname).toBe("custom-host.example.com");
  });

  it("accepts pollIntervalMs default when omitted (uses injected sleep)", async () => {
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockResolvedValue({
        orderId: "o",
        virtualMachines: [{ id: 66, state: "initial" }]
      }),
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 66,
        state: "running",
        ipv4: [{ id: 1, address: "8.8.8.8" }]
      })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "r",
      business_id: "b",
      hostinger_vps_id: "66",
      hostinger_public_key_id: 9,
      public_key: "",
      private_key_pem: "",
      fingerprint_sha256: "",
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });
    const res = await provisionVpsForBusiness(
      {
        businessId: "biz-default-poll",
        tier: "starter",
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: { insertVpsSshKey: dbInsert }
      }
    );
    expect(res.virtualMachineId).toBe(66);
  });

  it("defaults hostname to 'nc-unknown.newcoworker.com' when businessId has no valid chars", async () => {
    const client = makeClientStub({
      getVirtualMachine: vi.fn().mockResolvedValueOnce({
        id: 1,
        state: "running",
        ipv4: [{ id: 1, address: "1.1.1.1" }]
      })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "r",
      business_id: "",
      hostinger_vps_id: "1",
      hostinger_public_key_id: 9,
      public_key: "",
      private_key_pem: "",
      fingerprint_sha256: "",
      ssh_username: "root",
      created_at: "",
      rotated_at: null
    });
    await provisionVpsForBusiness(
      {
        businessId: "!!!",
        tier: "starter",
        pollIntervalMs: 1
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(),
        db: { insertVpsSshKey: dbInsert }
      }
    );
    expect(client.purchaseVirtualMachine.mock.calls[0][0].setup.hostname).toBe(
      "nc-unknown.newcoworker.com"
    );
  });
});

describe("buildDefaultPostInstallScript", () => {
  it("stays under Hostinger's 48KB limit", () => {
    const s = buildDefaultPostInstallScript();
    expect(s.length).toBeLessThan(48 * 1024);
  });

  it("does not clone or embed a token when no repoUrl is passed", () => {
    const s = buildDefaultPostInstallScript();
    // Default tier is "standard" (now KVM 2, the Jul 2026 default flip),
    // the bootstrap loader emits `TIER='standard' VPS_SIZE='kvm2' bash …`.
    // Must be single-quoted so the values are delivered to bootstrap.sh
    // exactly as-is even if the loader is later sourced from a context that
    // mangles env propagation.
    expect(s).toContain("TIER='standard' VPS_SIZE='kvm2'");
    expect(s).toContain(VPS_REPO_PATH);
    expect(s).toContain(REPO_REQUIRED_ENV);
    expect(s).toContain("private repo was not staged before bootstrap");
    expect(s).toContain("repo not staged yet");
    expect(s.indexOf("repo not staged yet")).toBeLessThan(s.indexOf("apt-get"));
    expect(s).not.toContain("git clone");
    expect(s).not.toContain("GIT_ASKPASS");
    expect(s).not.toContain("github.com");
    expect(s).not.toContain("test_repo_read_token");
    execFileSync("bash", ["-n"], { input: s });
  });

  it("accepts custom repo URL, ref, and tier (vpsSize follows the tier default)", () => {
    const s = buildDefaultPostInstallScript({
      repoUrl: "https://github.com/other/repo.git",
      repoRef: "release",
      tier: "starter"
    });
    expect(s).toContain("REPO_URL='https://github.com/other/repo.git'");
    expect(s).toContain("REPO_REF='release'");
    expect(s).toContain("TIER='starter' VPS_SIZE='kvm1'");
    // An explicit URL is a fork. It must stay anonymous and must not
    // receive the platform token.
    expect(s).not.toContain("test_repo_read_token");
    expect(s).not.toContain("GIT_ASKPASS");
    expect(s).not.toContain(REPO_REQUIRED_ENV);
    expect(s).toContain('git clone --depth=1 --branch "$REPO_REF" "$REPO_URL" "$REPO_PATH"');
    execFileSync("bash", ["-n"], { input: s });
  });

  it("emits an explicit vpsSize pin independently of tier (standard-on-kvm2)", () => {
    const s = buildDefaultPostInstallScript({ tier: "standard", vpsSize: "kvm2" });
    expect(s).toContain("TIER='standard' VPS_SIZE='kvm2'");
  });

  it("resolves a null vpsSize to the tier default", () => {
    const s = buildDefaultPostInstallScript({ tier: "starter", vpsSize: null });
    expect(s).toContain("TIER='starter' VPS_SIZE='kvm1'");
  });

  it("rejects empty or overly long repoRef values", () => {
    // The length guard is a simple sanity check, not a security boundary
    // (the regex already blocks metachars), but we cover both endpoints so
    // future edits can't silently drop the bounds.
    expect(() => buildDefaultPostInstallScript({ repoRef: "" })).toThrow(
      /must be 1-255 chars/
    );
    expect(() =>
      buildDefaultPostInstallScript({ repoRef: "a".repeat(256) })
    ).toThrow(/must be 1-255 chars/);
  });

  it("rejects repoRef values that would enable shell command injection", () => {
    // Bash `$(...)` command substitution inside a double-quoted string was
    // the original vulnerability this guard prevents. Even though the emitter
    // now uses single quotes, we validate up-front so a regression in the
    // emitter can't silently re-open the hole.
    expect(() =>
      buildDefaultPostInstallScript({ repoRef: "main$(rm -rf /)" })
    ).toThrow(/disallowed characters/);
    expect(() =>
      buildDefaultPostInstallScript({ repoRef: "`id`" })
    ).toThrow(/disallowed characters/);
    expect(() =>
      buildDefaultPostInstallScript({ repoRef: "main; echo pwned" })
    ).toThrow(/disallowed characters/);
    expect(() =>
      buildDefaultPostInstallScript({ repoRef: "-foo" })
    ).toThrow(/must not start with/);
  });

  it("rejects repoUrl values that are not http(s) or contain shell metachars", () => {
    expect(() =>
      buildDefaultPostInstallScript({ repoUrl: "file:///etc/passwd" })
    ).toThrow(/must be http/);
    expect(() =>
      buildDefaultPostInstallScript({ repoUrl: "not a url" })
    ).toThrow(/invalid repoUrl/);
    expect(() =>
      buildDefaultPostInstallScript({ repoUrl: "https://evil.com/$(id).git" })
    ).toThrow(/disallowed characters/);
  });

  it("embeds an authorized_keys write when authorizedSshPublicKey is passed (Hostinger drops public_key_ids)", () => {
    // Hostinger's standalone setup/recreate/attach endpoints all silently
    // drop `public_key_ids` on some VMs (VM 1798267 KVM2 experiment,
    // VM 1806097 KVM1 Phase E smoke, recreate reported success twice, key
    // never landed). The PIS-embedded write is the deterministic attach path
    // the adopt flow depends on.
    const pub = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICxxHX3XEbCUn0ZjOJKqqPWw test-comment";
    const s = buildDefaultPostInstallScript({ authorizedSshPublicKey: pub });
    expect(s).toContain("mkdir -p /root/.ssh && chmod 700 /root/.ssh");
    expect(s).toContain(`echo '${pub}' >> /root/.ssh/authorized_keys`);
    expect(s).toContain("chmod 600 /root/.ssh/authorized_keys");
    // The write must land BEFORE the first apt invocation so SSH access
    // never depends on the (slow, failure-prone) package phase.
    expect(s.indexOf("/root/.ssh/authorized_keys")).toBeLessThan(s.indexOf("repo not staged yet"));
    expect(s.indexOf("/root/.ssh/authorized_keys")).toBeLessThan(s.indexOf("apt-get"));
    // Idempotence: re-running the script must not duplicate the key line.
    expect(s).toContain(`grep -qF '${pub}' /root/.ssh/authorized_keys`);
  });

  it("omits the authorized_keys block by default and for empty values", () => {
    expect(buildDefaultPostInstallScript()).not.toContain("authorized_keys");
    expect(
      buildDefaultPostInstallScript({ authorizedSshPublicKey: null })
    ).not.toContain("authorized_keys");
    expect(
      buildDefaultPostInstallScript({ authorizedSshPublicKey: "   " })
    ).not.toContain("authorized_keys");
  });

  it("rejects authorizedSshPublicKey values that are not single-line OpenSSH public keys", () => {
    expect(() =>
      buildDefaultPostInstallScript({
        authorizedSshPublicKey: "ssh-ed25519 AAAA\nssh-ed25519 BBBB"
      })
    ).toThrow(/single line/);
    expect(() =>
      buildDefaultPostInstallScript({
        authorizedSshPublicKey: "-----BEGIN OPENSSH PRIVATE KEY----- xxxx"
      })
    ).toThrow(/not a valid OpenSSH public key/);
    expect(() =>
      buildDefaultPostInstallScript({ authorizedSshPublicKey: "garbage" })
    ).toThrow(/not a valid OpenSSH public key/);
  });

  it("rejects unknown tier values (only starter|standard allowed)", () => {
    expect(() =>
      // @ts-expect-error -- intentionally invalid input, runtime guard catches.
      buildDefaultPostInstallScript({ tier: "enterprise" })
    ).toThrow(/tier must be 'starter' or 'standard'/);
    expect(() =>
      // @ts-expect-error -- intentionally invalid input, runtime guard catches.
      buildDefaultPostInstallScript({ tier: "" })
    ).toThrow(/tier must be 'starter' or 'standard'/);
  });

  it("includes the critical elements: repo staging, deploy script install, full bootstrap delegation", () => {
    const s = buildDefaultPostInstallScript();
    // The slim loader stages /opt/newcoworker-repo (so the orchestrator's
    // VOICE_BRIDGE_SRC rsync source exists) and installs deploy-client.sh
    // BEFORE delegating to the full bootstrap. Then it exec's the full
    // bootstrap with the tier env so heavy work (Docker, Ollama, Rowboat,
    // cloudflared) lives in the tracked repo file rather than this
    // 48KB-bounded inline script.
    expect(s).toContain("/opt/newcoworker-repo");
    expect(s).toContain("/opt/deploy-client.sh");
    expect(s).toContain("/vps/scripts/bootstrap.sh");
    expect(s).toContain("post_install start");
    expect(s).toContain("post_install complete");
  });

  it("uses apt lock-timeout for race protection but does NOT call cloud-init wait (Codex P1 + Bugbot High)", () => {
    // The slim loader runs in TWO places that race the dpkg lock:
    //   1. As Hostinger's first-boot PIS (cloud-init runcmd phase).
    //   2. As the orchestrator's SSH-bootstrap fallback / verify pass.
    // When PIS attaches AND the orchestrator's SSH pass fires while
    // cloud-init's runcmd is still running, both apt-get invocations
    // fight for /var/lib/dpkg/lock-frontend. Under `set -euo pipefail`
    // the loser exits non-zero and aborts provisioning.
    //
    // FIX: defence-in-depth via `-o DPkg::Lock::Timeout=300` on every
    // apt invocation so the loser of the race retries-with-backoff for
    // up to 5 minutes instead of bailing immediately.
    //
    // ANTI-FIX: we DELIBERATELY do NOT include `cloud-init status
    // --wait` in this script's body. On the PIS path, the script IS
    // executed by cloud-init's runcmd; calling `cloud-init status
    // --wait` from inside runcmd self-deadlocks (cloud-init can't
    // signal `done` until runcmd returns, but runcmd is waiting on
    // this wait → infinite hang). The orchestrator's SSH path gates
    // first-boot completion in `buildBootstrapSshCommand` BEFORE this
    // script runs, so a wait here is also redundant on that path.
    // This test pins both invariants together so a future regression
    // that re-adds the wait fails loudly instead of intermittently
    // hanging Hostinger PIS provisions.
    const s = buildDefaultPostInstallScript();
    // Strip shell comments before searching for the executable command:
    // the rationale for NOT calling cloud-init wait is documented in
    // the script header itself, so a naïve `includes()` would match
    // the comment text. We care about the actual command line.
    const codeOnly = s
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(codeOnly).not.toMatch(/(^|\s|;)cloud-init\s+status\s+--wait/);
    expect(s).toContain("DPkg::Lock::Timeout=300");
    // And both apt invocations (update + install) must use the timeout
    // option, a regression that drops it from one would silently
    // re-introduce the race.
    expect(s.match(/apt-get -y -o DPkg::Lock::Timeout=300 update/)).not.toBeNull();
    expect(s.match(/apt-get -y -o DPkg::Lock::Timeout=300 install/)).not.toBeNull();
    // DPkg::Lock::Timeout does NOT cover apt-get update's lists lock on the
    // template's apt (verified empirically Jul 2026 during Amy's cutover:
    // update bailed instantly while Hostinger's maintenance `apt` held
    // /var/lib/apt/lists/lock). Both apt invocations must therefore be
    // preceded by the explicit wait_for_apt lock-drain.
    expect(s).toContain("wait_for_apt() {");
    expect(s).toContain("fuser /var/lib/apt/lists/lock /var/lib/dpkg/lock-frontend");
    expect(s.match(/wait_for_apt\napt-get -y -o DPkg::Lock::Timeout=300 update/)).not.toBeNull();
    expect(s.match(/wait_for_apt\napt-get -y -o DPkg::Lock::Timeout=300 install/)).not.toBeNull();
  });

  it("ignores a server-side token when building the script that lands on the box", () => {
    vi.stubEnv("NEWCOWORKER_REPO_READ_TOKEN", "dedicated_token_value"); // pragma: allowlist secret
    vi.stubEnv("GITHUB_DIGEST_TOKEN", "digest_token_value");
    try {
      const s = buildDefaultPostInstallScript();
      expect(s).not.toContain("dedicated_token_value");
      expect(s).not.toContain("digest_token_value");
      expect(s).not.toContain("GIT_ASKPASS");
      expect(s).not.toContain("github.com");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("term helpers", () => {
  it("maps contract periods onto Hostinger purchase terms", () => {
    expect(hostingerTermForBillingPeriod("biennial")).toBe("2y");
    expect(hostingerTermForBillingPeriod("annual")).toBe("1y");
    expect(hostingerTermForBillingPeriod("monthly")).toBe("1m");
  });

  it("maps terms onto covered months", () => {
    expect(hostingerTermMonths("2y")).toBe(24);
    expect(hostingerTermMonths("1y")).toBe(12);
    expect(hostingerTermMonths("1m")).toBe(1);
  });

  it("builds catalog price-item ids from size + term", () => {
    expect(vpsPriceItemId("kvm2", "2y")).toBe("hostingercom-vps-kvm2-usd-2y");
    expect(vpsPriceItemId("kvm8", "1m")).toBe("hostingercom-vps-kvm8-usd-1m");
  });
});

describe("resolvePriceItemId", () => {
  const catalog = [
    {
      id: "plan-a",
      name: "A",
      category: "VPS",
      prices: [
        { id: "p-a-m", name: "monthly", currency: "USD", price: 1, period: 1, period_unit: "month" },
        { id: "p-a-y", name: "yearly", currency: "USD", price: 10, period: 1, period_unit: "year" }
      ]
    }
  ];

  it("returns monthly price id by default", () => {
    expect(resolvePriceItemId(catalog, "plan-a")).toBe("p-a-m");
  });

  it("returns yearly price id when specified", () => {
    expect(resolvePriceItemId(catalog, "plan-a", "year")).toBe("p-a-y");
  });

  it("returns null when plan is not found", () => {
    expect(resolvePriceItemId(catalog, "nope")).toBeNull();
  });

  it("returns null when the requested period is missing", () => {
    const thin = [{ id: "p", name: "p", category: "VPS", prices: [] }];
    expect(resolvePriceItemId(thin, "p")).toBeNull();
  });
});

describe("deploy-client.sh cloudflared tunnel step (contract)", () => {
  // Read the tracked script directly, the cloudflared step runs on the VPS
  // at provision time, so vitest can only pin its shape, not execute it.
  const script = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "vps", "scripts", "deploy-client.sh"),
    "utf8"
  );

  it("reinstalls cloudflared when the existing unit's token differs (pool adoption)", () => {
    // KYP Ads (Jul 15 2026): an adopted box kept the PREVIOUS tenant's
    // cloudflared unit, so "restart, don't reinstall" left it serving the old
    // tunnel while the new tenant's hostnames 530'd (first owner SMS
    // dead-lettered with rowboat_http_530). The step must compare the unit's
    // baked-in token with the token THIS deploy received and reinstall on
    // mismatch.
    expect(script).toMatch(/EXISTING_TOKEN=\$\(grep -oE -- '--token/);
    expect(script).toMatch(
      /if \[\[ "\$\{EXISTING_TOKEN\}" == "\$\{CLOUDFLARE_TUNNEL_TOKEN\}" \]\]/
    );
    expect(script).toMatch(/cloudflared service uninstall \|\| true/);
    expect(script).toMatch(
      /cloudflared service install "\$\{CLOUDFLARE_TUNNEL_TOKEN\}"/
    );
  });

  it("same-token re-deploys stay a cheap restart (no uninstall)", () => {
    expect(script).toMatch(
      /already installed with this tunnel token; restarting/
    );
  });

  it("acquires flock, writes exit file, and reports terminal progress", () => {
    expect(script).toMatch(/nc-deploy-\$\{BUSINESS_ID\}\.lock/);
    expect(script).toMatch(/nc-deploy-\$\{BUSINESS_ID\}\.exit/);
    expect(script).toMatch(/flock -n 9/);
    expect(script).toMatch(/deploy_client_complete/);
    expect(script).toMatch(/deploy_client_failed/);
    expect(script).toMatch(/trap finish_deploy EXIT/);
  });
});

describe("pre-charge purchase preconditions", () => {
  // Hostinger's purchase endpoint charges and provisions in one call and
  // offers no idempotency key, so the only cheap failures are the ones we can
  // detect before it. Everything here must throw with the card untouched.
  function preconditionClient(overrides: Record<string, unknown> = {}) {
    return {
      listCatalog: vi.fn().mockResolvedValue([fullVpsCatalogItem()]),
      listPaymentMethods: vi.fn().mockResolvedValue([usablePaymentMethod()]),
      ...overrides
    } as unknown as Pick<HostingerClient, "listCatalog" | "listPaymentMethods">;
  }

  it("passes for a healthy account", async () => {
    await expect(
      assertPurchasePreconditions(preconditionClient(), {
        itemId: "hostingercom-vps-kvm2-usd-1m",
        hostname: "nc-056034a7-e84.newcoworker.com"
      })
    ).resolves.toBeUndefined();
  });

  it("rejects a bare-label hostname before the charge", async () => {
    const client = preconditionClient();
    await expect(
      assertPurchasePreconditions(client, {
        itemId: "hostingercom-vps-kvm2-usd-1m",
        hostname: "nc-056034a7-e84"
      })
    ).rejects.toThrow(/is not an FQDN/);
    // Cheapest check first: we did not even ask Hostinger anything.
    expect(client.listCatalog).not.toHaveBeenCalled();
  });

  // The case scripts/hostinger-preflight.ts cannot catch: it only verifies the
  // two MONTHLY ids, while the term-renewal sweep buys 1y and 2y SKUs.
  it("rejects a price item that is not in the live catalog", async () => {
    await expect(
      assertPurchasePreconditions(preconditionClient(), {
        itemId: "hostingercom-vps-kvm2-usd-3y",
        hostname: "nc-056034a7-e84.newcoworker.com"
      })
    ).rejects.toThrow(/not in the live VPS catalog/);
  });

  it("rejects when every payment method is expired or suspended", async () => {
    const client = preconditionClient({
      listPaymentMethods: vi
        .fn()
        .mockResolvedValue([
          usablePaymentMethod({ is_expired: true, is_default: false }),
          usablePaymentMethod({ id: 2, is_suspended: true, is_default: false })
        ])
    });
    await expect(
      assertPurchasePreconditions(client, {
        itemId: "hostingercom-vps-kvm2-usd-1m",
        hostname: "nc-056034a7-e84.newcoworker.com"
      })
    ).rejects.toThrow(/no usable payment method/);
  });

  // Bugbot on #1052: checking "any card is usable" passes an expired DEFAULT
  // sitting beside a healthy spare, and since no production caller sends
  // payment_method_id, the default is exactly what Hostinger bills. The check
  // has to be about the card that will actually be charged.
  it("rejects an expired default even when another card is healthy", async () => {
    const client = preconditionClient({
      listPaymentMethods: vi
        .fn()
        .mockResolvedValue([
          usablePaymentMethod({ id: 1, is_default: true, is_expired: true }),
          usablePaymentMethod({ id: 2, is_default: false })
        ])
    });
    await expect(
      assertPurchasePreconditions(client, {
        itemId: "hostingercom-vps-kvm2-usd-1m",
        hostname: "nc-056034a7-e84.newcoworker.com"
      })
    ).rejects.toThrow(/the default card .* is expired/);
  });

  it("rejects a suspended default", async () => {
    const client = preconditionClient({
      listPaymentMethods: vi
        .fn()
        .mockResolvedValue([usablePaymentMethod({ is_default: true, is_suspended: true })])
    });
    await expect(
      assertPurchasePreconditions(client, {
        itemId: "hostingercom-vps-kvm2-usd-1m",
        hostname: "nc-056034a7-e84.newcoworker.com"
      })
    ).rejects.toThrow(/the default card .* is suspended/);
  });

  it("checks the explicit method when the caller names one, not the default", async () => {
    const methods = [
      usablePaymentMethod({ id: 1, is_default: true }),
      usablePaymentMethod({ id: 2, is_default: false, is_expired: true })
    ];
    const client = preconditionClient({
      listPaymentMethods: vi.fn().mockResolvedValue(methods)
    });
    await expect(
      assertPurchasePreconditions(client, {
        itemId: "hostingercom-vps-kvm2-usd-1m",
        hostname: "nc-056034a7-e84.newcoworker.com",
        paymentMethodId: 2
      })
    ).rejects.toThrow(/method 2 .* is expired/);
    // ...and the healthy explicit method passes even if the default is bad.
    await expect(
      assertPurchasePreconditions(client, {
        itemId: "hostingercom-vps-kvm2-usd-1m",
        hostname: "nc-056034a7-e84.newcoworker.com",
        paymentMethodId: 1
      })
    ).resolves.toBeUndefined();
  });

  // Nothing flagged default and no explicit id: we cannot know which card will
  // be billed, so fall back to the weak assertion rather than block a purchase
  // we have no evidence against.
  it("falls back to any-usable when no card is flagged default", async () => {
    const client = preconditionClient({
      listPaymentMethods: vi
        .fn()
        .mockResolvedValue([
          usablePaymentMethod({ id: 1, is_default: false, is_expired: true }),
          usablePaymentMethod({ id: 2, is_default: false })
        ])
    });
    await expect(
      assertPurchasePreconditions(client, {
        itemId: "hostingercom-vps-kvm2-usd-1m",
        hostname: "nc-056034a7-e84.newcoworker.com"
      })
    ).resolves.toBeUndefined();
  });

  // Bugbot follow-up on #1052: this is not ambiguity. The purchase payload
  // carries that exact payment_method_id, so we know Hostinger is being asked
  // to bill something that does not exist. Refusing beats falling through to
  // "some other card looks fine".
  it("rejects an explicit method that is not on the account", async () => {
    const client = preconditionClient();
    await expect(
      assertPurchasePreconditions(client, {
        itemId: "hostingercom-vps-kvm2-usd-1m",
        hostname: "nc-056034a7-e84.newcoworker.com",
        paymentMethodId: 999
      })
    ).rejects.toThrow(/payment method 999 is not on the account/);
  });
});

describe("isValidHostingerHostname", () => {
  it("requires a dotted FQDN and rejects the shapes Hostinger 422s", () => {
    expect(isValidHostingerHostname("nc-056034a7-e84.newcoworker.com")).toBe(true);
    expect(isValidHostingerHostname(" nc-abc.example.com ")).toBe(true);
    expect(isValidHostingerHostname("nc-056034a7-e84")).toBe(false);
    expect(isValidHostingerHostname("")).toBe(false);
    expect(isValidHostingerHostname("nc-abc-.example.com")).toBe(false);
    // An IP is a valid box ADDRESS but never a hostname to assign, which is
    // why this does not just reuse isValidByosHost.
    expect(isValidHostingerHostname("203.0.113.7")).toBe(false);
    expect(isValidHostingerHostname(`${"a".repeat(250)}.example.com`)).toBe(false);
  });
});

describe("truncateBusinessId", () => {
  // A canonical UUID is safe by luck: slice(0, 12) lands on hex. Any id whose
  // 12-char prefix ends in a hyphen would build an invalid label, and
  // Hostinger answers that with a 422 that still charges us.
  it("never leaves a trailing hyphen for the hostname label", () => {
    expect(truncateBusinessId("056034a7-e84c-444d-8d15-747eeb1fa899")).toBe("056034a7-e84");
    expect(truncateBusinessId("biz-default-")).toBe("biz-default");
    expect(truncateBusinessId("ab--")).toBe("ab");
    expect(truncateBusinessId("---")).toBe("unknown");
    expect(truncateBusinessId("!!!")).toBe("unknown");
  });
});

describe("provisionVpsForBusiness concurrent-purchase attribution (round 1)", () => {
  const PURCHASE_START = Date.parse("2026-11-27T12:00:00Z");
  const CEILING_MS = 10 * 60 * 1000;

  function dbInsertStub() {
    return vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "3000002",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });
  }

  function runningVmStub(id: number) {
    return vi.fn().mockResolvedValue({
      id,
      state: "running",
      ipv4: [{ id: 1, address: "1.2.3.4" }]
    });
  }

  it("never sets up another business's box when a concurrent purchase is unresolved (repro)", async () => {
    // NCPO repro, Nov 27 2026: two concurrent same-plan purchases. Check 1
    // lists only the foreign box (3000001, initial, default hostname, KVM 1,
    // created now); check 2 lists it beside ours (3000002, same shape).
    // Today the poll matches 3000001 on check 1 and runs /setup on it.
    // Expected: 3000001 is never set up. The guard read reports another
    // business's unresolved purchase at the same size, so unbuilt
    // attribution is skipped and the poll keeps waiting instead of guessing.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: 3000001,
          state: "initial",
          hostname: "srv3000001.hstgr.cloud",
          plan: "KVM 1",
          created_at: new Date().toISOString()
        }
      ])
      .mockImplementation(async () => [
        {
          id: 3000001,
          state: "initial",
          hostname: "srv3000001.hstgr.cloud",
          plan: "KVM 1",
          created_at: new Date().toISOString()
        },
        {
          id: 3000002,
          state: "initial",
          hostname: "srv3000002.hstgr.cloud",
          plan: "KVM 1",
          created_at: new Date().toISOString()
        }
      ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const fakeLock = makeFakePurchaseLock();
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: runningVmStub(3000002)
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: dbInsertStub(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          purchaseLock: fakeLock.lock as never,
          listUnresolvedPurchases: vi.fn().mockResolvedValue([
            { businessId: "biz-other", purchaseStartedAtMs: Date.now() }
          ])
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error).message).toMatch(/still payment_initiated/);
    }
    expect(setupVirtualMachine).not.toHaveBeenCalled();
    expect(fakeLock.events).toContain("released:biz-1");
  });

  it("ignores an unbuilt box created after the 10-minute attribution ceiling", async () => {
    // Hostinger history: the VM appeared 17 to 46s after the POST on all 11
    // buys. A same-plan unbuilt box created at purchaseStartedAt + 11 min
    // belongs to a later purchase, not this one, so the poll must not match
    // it and times out instead of running /setup on it.
    let nowMs = PURCHASE_START;
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 3000002,
        state: "initial",
        hostname: "srv3000002.hstgr.cloud",
        plan: "KVM 1",
        created_at: new Date(PURCHASE_START + 11 * 60 * 1000).toISOString()
      }
    ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: runningVmStub(3000002)
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: async (ms: number) => {
            nowMs += ms;
          },
          now: () => nowMs,
          db: {
            insertVpsSshKey: dbInsertStub(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          listUnresolvedPurchases: vi.fn().mockResolvedValue([])
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error).message).toMatch(/still payment_initiated/);
    }
    expect(setupVirtualMachine).not.toHaveBeenCalled();
    expect(PURCHASE_START + CEILING_MS).toBe(PURCHASE_START + 10 * 60 * 1000);
  });

  it("fails closed when the unresolved-purchase guard read fails", async () => {
    // The guard read is the only thing standing between the poll and a
    // foreign box: when it errors, the poll must throw instead of guessing
    // attribution is safe.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 3000002,
        state: "initial",
        hostname: "srv3000002.hstgr.cloud",
        plan: "KVM 1",
        created_at: new Date().toISOString()
      }
    ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: runningVmStub(3000002)
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 10_000
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: dbInsertStub(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          listUnresolvedPurchases: vi.fn().mockRejectedValue(new Error("guard read down"))
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error & { endpoint?: unknown }).endpoint).toBe(
        "/api/vps/v1/virtual-machines"
      );
      expect((e as Error).message).toMatch(/guard read failed/);
    }
    expect(setupVirtualMachine).not.toHaveBeenCalled();
  });

  it("matches by subscription id first when the order response carries one", async () => {
    // Identifier first: when the purchase response carries a subscription
    // id, only a VM carrying that same id can be this order's box. The
    // foreign box (sub-foreign) and ours (sub-ours) are otherwise identical,
    // so without the identifier the poll would fail closed on ambiguity.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: "sub-ours"
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 3000001,
        state: "initial",
        hostname: "srv3000001.hstgr.cloud",
        plan: "KVM 1",
        subscription_id: "sub-foreign",
        created_at: new Date().toISOString()
      },
      {
        id: 3000002,
        state: "initial",
        hostname: "srv3000002.hstgr.cloud",
        plan: "KVM 1",
        subscription_id: "sub-ours",
        created_at: new Date().toISOString()
      }
    ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: runningVmStub(3000002)
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: {
          insertVpsSshKey: dbInsertStub(),
          listVpsInventory: vi.fn().mockResolvedValue([])
        },
        listUnresolvedPurchases: vi.fn().mockResolvedValue([])
      }
    );
    expect(result.virtualMachineId).toBe(3000002);
    expect(setupVirtualMachine).toHaveBeenCalledTimes(1);
    expect(setupVirtualMachine.mock.calls[0][0]).toBe(3000002);
  });

  it("matches nothing when the order carries a subscription id no VM has", async () => {
    // The identifier is present but no listed VM carries it: neither the
    // foreign box nor an unlabelled box can be proven ours, so the poll
    // times out instead of guessing.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: "sub-ours"
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 3000001,
        state: "initial",
        hostname: "srv3000001.hstgr.cloud",
        plan: "KVM 1",
        subscription_id: "sub-foreign",
        created_at: new Date().toISOString()
      }
    ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: runningVmStub(3000001)
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: dbInsertStub(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          listUnresolvedPurchases: vi.fn().mockResolvedValue([])
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error).message).toMatch(/still payment_initiated/);
    }
    expect(setupVirtualMachine).not.toHaveBeenCalled();
  });

  it("second purchaser waits for the lock then succeeds, each business gets its own VM", async () => {
    // Serialization: two concurrent purchases share one account-wide lock.
    // The second waits (bounded) for the first to identify its VM, then
    // buys and identifies its own box. Neither runs /setup on the other's VM.
    const fakeLock = makeFakePurchaseLock();
    const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    async function runOne(businessId: string, vmId: number) {
      const purchaseVirtualMachine = vi.fn().mockResolvedValue({
        orderId: `o-${businessId}`,
        virtualMachines: [],
        status: "payment_initiated",
        subscriptionId: null
      });
      const listVirtualMachines = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockImplementation(async () => [
          {
            id: vmId,
            state: "initial",
            hostname: `srv${vmId}.hstgr.cloud`,
            plan: "KVM 1",
            created_at: new Date().toISOString()
          }
        ]);
      const setupVirtualMachine = vi
        .fn()
        .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
      const client = makeClientStub({
        purchaseVirtualMachine,
        listVirtualMachines,
        setupVirtualMachine,
        getVirtualMachine: runningVmStub(vmId)
      });
      const result = await provisionVpsForBusiness(
        {
          businessId,
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 10_000
        },
        {
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: realSleep,
          db: {
            insertVpsSshKey: dbInsertStub(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          purchaseLock: fakeLock.lock as never,
          listUnresolvedPurchases: vi.fn().mockResolvedValue([])
        }
      );
      return { result, setupVirtualMachine, purchaseVirtualMachine };
    }
    const [first, second] = await Promise.all([
      runOne("biz-a", 3000002),
      runOne("biz-b", 3000003)
    ]);
    expect(first.result.virtualMachineId).toBe(3000002);
    expect(second.result.virtualMachineId).toBe(3000003);
    expect(first.setupVirtualMachine.mock.calls[0][0]).toBe(3000002);
    expect(second.setupVirtualMachine.mock.calls[0][0]).toBe(3000003);
    // Serialized: the second purchase POST happened only after the first
    // released the lock, so the two purchases never overlapped.
    expect(fakeLock.events).toEqual([
      "acquired:biz-a",
      "released:biz-a",
      "acquired:biz-b",
      "released:biz-b"
    ]);
  });

  it("yields instead of failing the tenant when the lock wait times out", async () => {
    // A second purchaser that cannot get the lock within the bounded wait
    // yields: no purchase POST (no charge), the uploaded key is revoked,
    // and the error is a yield, not a purchase failure, so the resumable
    // flow retries instead of reconciling a box that was never bought.
    const neverFreeLock = {
      acquire: async () => null,
      // Not a lock handle: acquire never resolves one, so release/heartbeat
      // are never called. The shape is only here to satisfy the dep type.
      release: async () => {},
      heartbeat: async () => true
    };
    const purchaseVirtualMachine = vi.fn();
    const client = makeClientStub({
      purchaseVirtualMachine,
      getVirtualMachine: runningVmStub(3000002)
    });
    const deletePublicKey = client.deletePublicKey;
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 10_000
        },
        {
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
          db: {
            insertVpsSshKey: dbInsertStub(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          purchaseLock: neverFreeLock as never,
          purchaseLockWaitMs: 50,
          listUnresolvedPurchases: vi.fn().mockResolvedValue([])
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerPurchaseLockYieldError");
      expect((e as Error).message).toMatch(/purchase lock/);
    }
    expect(purchaseVirtualMachine).not.toHaveBeenCalled();
    expect(deletePublicKey).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the purchase lock heartbeat reports the lease lost", async () => {
    // The lock is held into the poll, but the lease is lost mid-poll
    // (heartbeat false): identification is no longer serialized, so the
    // poll throws instead of attributing a box it can no longer claim.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockImplementation(async () => [
        {
          id: 3000002,
          state: "initial",
          hostname: "srv3000002.hstgr.cloud",
          plan: "KVM 1",
          created_at: new Date().toISOString()
        }
      ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const release = vi.fn().mockResolvedValue(undefined);
    const heartbeat = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const heldLock = {
      acquire: async () => ({ release, heartbeat })
    };
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: runningVmStub(3000002)
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 10_000
        },
        {
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: dbInsertStub(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          purchaseLock: heldLock as never,
          listUnresolvedPurchases: vi.fn().mockResolvedValue([])
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error).message).toMatch(/purchase lock lost/);
    }
    expect(setupVirtualMachine).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("provisionVpsForBusiness lock/guard edge branches (round 1 coverage)", () => {
  function dbInsertStub() {
    return vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "3000002",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });
  }

  it("rides out a transient heartbeat failure under the TTL", async () => {
    // A throwing heartbeat is not a lost lease: the TTL still holds it,
    // so the poll logs and keeps waiting instead of failing closed.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockImplementation(async () => [
        {
          id: 3000002,
          state: "initial",
          hostname: "srv3000002.hstgr.cloud",
          plan: "KVM 1",
          created_at: new Date().toISOString()
        }
      ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const heartbeat = vi
      .fn()
      .mockRejectedValueOnce(new Error("heartbeat down"))
      .mockResolvedValue(true);
    const heldLock = {
      acquire: async () => ({
        release: async () => {},
        heartbeat
      })
    };
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 3000002,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: {
          insertVpsSshKey: dbInsertStub(),
          listVpsInventory: vi.fn().mockResolvedValue([])
        },
        purchaseLock: heldLock as never,
        listUnresolvedPurchases: vi.fn().mockResolvedValue([])
      }
    );
    expect(result.virtualMachineId).toBe(3000002);
    expect(heartbeat).toHaveBeenCalled();
  });

  it("still succeeds when the lock release fails (TTL reclaims it)", async () => {
    // A failed release must never mask a successful identification.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 3000002,
        state: "initial",
        hostname: "srv3000002.hstgr.cloud",
        plan: "KVM 1",
        created_at: new Date().toISOString()
      }
    ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const release = vi.fn().mockRejectedValue(new Error("release down"));
    const heldLock = {
      acquire: async () => ({ release, heartbeat: async () => true })
    };
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 3000002,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: {
          insertVpsSshKey: dbInsertStub(),
          listVpsInventory: vi.fn().mockResolvedValue([])
        },
        purchaseLock: heldLock as never,
        listUnresolvedPurchases: vi.fn().mockResolvedValue([])
      }
    );
    expect(result.virtualMachineId).toBe(3000002);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("still matches a hostname box while the guard trips", async () => {
    // The guard only blocks unbuilt attribution: a box wearing this
    // business's own purchase hostname is ours by construction, so a
    // concurrent purchase elsewhere does not block it. Pin: passes on
    // the parent too, the guard dep is ignored there.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 3000002,
        state: "initial",
        hostname: defaultPurchaseHostname("biz-1"),
        template: { id: 1121, name: "Ubuntu 24.04 with Docker" },
        plan: "KVM 1",
        created_at: new Date().toISOString()
      }
    ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 3000002,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: {
          insertVpsSshKey: dbInsertStub(),
          listVpsInventory: vi.fn().mockResolvedValue([])
        },
        listUnresolvedPurchases: vi.fn().mockResolvedValue([
          { businessId: "biz-other", purchaseStartedAtMs: Date.now() }
        ])
      }
    );
    expect(result.virtualMachineId).toBe(3000002);
    // The box wears our hostname, so it already had setup applied: the
    // poll matched it by hostname, not as unbuilt, so no /setup runs.
    expect(setupVirtualMachine).not.toHaveBeenCalled();
  });

  it("rejects a hostname box whose subscription id does not match the order", async () => {
    // Identifier first, on the hostname path too: both boxes wear our
    // purchase hostname, but only 3000002 carries this order's subscription
    // id. 3000001 (another order's id) must never be attributed, even
    // though it matches by hostname and is fresh; without the identifier
    // check both would match and the poll would refuse on ambiguity.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: "sub-ours"
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 3000001,
        state: "initial",
        hostname: defaultPurchaseHostname("biz-1"),
        plan: "KVM 1",
        subscription_id: "sub-foreign",
        created_at: new Date().toISOString()
      },
      {
        id: 3000002,
        state: "initial",
        hostname: defaultPurchaseHostname("biz-1"),
        plan: "KVM 1",
        subscription_id: "sub-ours",
        created_at: new Date().toISOString()
      }
    ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 3000002,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1,
        readyTimeoutMs: 10_000
      },
      {
        purchaseLock: makeFakePurchaseLock().lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn().mockResolvedValue(undefined),
        db: {
          insertVpsSshKey: dbInsertStub(),
          listVpsInventory: vi.fn().mockResolvedValue([])
        },
        listUnresolvedPurchases: vi.fn().mockResolvedValue([])
      }
    );
    expect(result.virtualMachineId).toBe(3000002);
    // 3000002 wears our hostname (not Hostinger's default), so it is not
    // unbuilt and gets no /setup; 3000001 is never attributed at all.
    expect(setupVirtualMachine).not.toHaveBeenCalled();
  });

  it("yields with the default 5-minute wait when no wait is configured", async () => {
    // Covers the PURCHASE_LOCK_WAIT_MS fallback in the yield error: the
    // only other yield test passes an explicit wait, so without this the
    // default branch is never taken. Fake clock: each lock retry sleeps
    // pollIntervalMs and advances the clock by the same amount.
    let nowMs = Date.parse("2026-11-27T12:00:00Z");
    const neverFreeLock = {
      acquire: async () => null,
      release: async () => {},
      heartbeat: async () => true
    };
    const purchaseVirtualMachine = vi.fn();
    const client = makeClientStub({
      purchaseVirtualMachine
    });
    const deletePublicKey = client.deletePublicKey;
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1000,
          readyTimeoutMs: 10_000
        },
        {
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: async (ms: number) => {
            nowMs += ms;
          },
          now: () => nowMs,
          db: {
            insertVpsSshKey: dbInsertStub(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          purchaseLock: neverFreeLock as never,
          listUnresolvedPurchases: vi.fn().mockResolvedValue([])
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerPurchaseLockYieldError");
      expect((e as Error).message).toMatch(/waited 300000ms/);
    }
    expect(purchaseVirtualMachine).not.toHaveBeenCalled();
    expect(deletePublicKey).toHaveBeenCalledTimes(1);
  });

  it("ignores an unbuilt box with no created_at (freshness unprovable)", async () => {
    // A VM with no usable created_at cannot be proven fresh, so it never
    // matches: the poll times out instead of running /setup on it.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const listVirtualMachines = vi.fn().mockResolvedValue([
      {
        id: 3000002,
        state: "initial",
        hostname: "srv3000002.hstgr.cloud",
        plan: "KVM 1"
      }
    ]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 50
        },
        {
          purchaseLock: makeFakePurchaseLock().lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: dbInsertStub(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          listUnresolvedPurchases: vi.fn().mockResolvedValue([])
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error).message).toMatch(/still payment_initiated/);
    }
    expect(setupVirtualMachine).not.toHaveBeenCalled();
  });
});

describe("provisionVpsForBusiness purchase lock required (round 2)", () => {
  function dbInsertStub() {
    return vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "3000002",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });
  }

  it("fails closed without buying when no purchase lock is configured", async () => {
    // The warning-only fallback is gone: without the account-wide lock
    // there is nothing serializing purchases, so the provision refuses
    // before minting a keypair, uploading a key, or charging anything.
    const generateKeypair = vi.fn().mockResolvedValue(fakeKeypair);
    const purchaseVirtualMachine = vi.fn();
    const client = makeClientStub({ purchaseVirtualMachine });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 10_000
        },
        {
          client: client as unknown as HostingerClient,
          generateKeypair,
          sleep: vi.fn().mockResolvedValue(undefined),
          db: {
            insertVpsSshKey: dbInsertStub(),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          purchaseLock: undefined as never,
          listUnresolvedPurchases: vi.fn().mockResolvedValue([])
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).message).toMatch(/purchaseLock is required/);
    }
    expect(generateKeypair).not.toHaveBeenCalled();
    expect(client.createPublicKey).not.toHaveBeenCalled();
    expect(purchaseVirtualMachine).not.toHaveBeenCalled();
  });
});

describe("provisionVpsForBusiness shared-account serialization (round 3)", () => {
  /**
   * NCPO repro, Nov 28 2026: three buyers share one Hostinger account
   * (one VM list for every client). A purchase adds an unbuilt "KVM 1"
   * box with Hostinger's default hostname, visible 30ms later for the
   * first order and 200ms later for the second and third; /setup changes
   * the hostname 100ms after it is accepted. The buyers run in
   * Promise.all with pollIntervalMs 5, through the real
   * createHostingerPurchaseLockStore over an in-memory model of the three
   * RPCs (same WHERE clauses as migration 20261128065050), with
   * listUnresolvedPurchases stubbed to an empty list to isolate the lock.
   * All timing runs on a virtual clock (makeVirtualClock): the sleeps,
   * the visibility delays, the hostname-change delay, the lock lease
   * expiry, and `created_at` all read the same clock, so the
   * interleaving is deterministic and no wall-clock jitter can move a
   * boundary. The harness used real `Date.now()` and real `setTimeout`
   * before this, and main CI run 47242567211 attempt 2 flaked on it: a
   * buyer was matched to another buyer's box (expected 3000003, received
   * 3000002).
   *
   * On 3bcd01b40, biz-b runs /setup on biz-a's box: A releases the lock
   * right after identification, before /setup takes effect, and B's
   * unbuilt window (its purchaseStartedAt minus 5s of skew slack) still
   * covers A's still-unbuilt box. The fix sleeps before the release
   * until the identified box's created_at + 5s + 1ms, so by the time B
   * can claim, B's window starts after A's box was created.
   */
  type SharedBox = {
    id: number;
    state: string;
    hostname: string;
    plan: string;
    created_at: string;
    visibleAtMs: number;
  };

  function makeSharedAccount() {
    const boxes: SharedBox[] = [];
    const events: string[] = [];
    const setupCalls: Array<{ businessId: string; vmId: number }> = [];
    const ownBoxId = new Map<string, number>();
    let nextId = 3000001;
    let purchaseCount = 0;
    // One virtual clock drives the whole harness and the buyers: the
    // lock lease expiry, box visibility, the /setup hostname-change
    // delay, `created_at`, and the buyers' `sleep`/`now`. Real time
    // never enters, so the interleaving is deterministic. The clock is
    // exact: a sleep advances it by the full delay and the lock grant
    // is instantaneous in fake time, so the provisioner's 1ms skew
    // margin holds exactly and no buyer can attribute another buyer's
    // still-unbuilt box.
    const clock = makeVirtualClock(Date.parse("2026-11-28T00:00:00.000Z"));

    // In-memory model of the three lock RPCs (same WHERE clauses as the
    // migration): claim grants only when no unexpired lease is held and
    // mints a per-claim holder id; renew and release only when the holder
    // matches and (for renew) the lease is unexpired.
    let row: { business_id: string; holder_id: string; locked_until: number } | null = null;
    let holderSeq = 0;
    const lockDb = {
      rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
        const nowMs = clock.now();
        if (fn === "try_claim_hostinger_purchase_lock") {
          if (!row || row.locked_until <= nowMs) {
            const holderId = `00000000-0000-4000-8000-${String(++holderSeq).padStart(12, "0")}`;
            row = {
              business_id: params.p_business_id as string,
              holder_id: holderId,
              locked_until: nowMs + (params.p_lease_minutes as number) * 60_000
            };
            events.push(`grant:${params.p_business_id as string}`);
            return { data: holderId, error: null };
          }
          return { data: null, error: null };
        }
        if (fn === "renew_hostinger_purchase_lock") {
          if (
            row &&
            row.business_id === params.p_business_id &&
            row.holder_id === params.p_holder_id &&
            row.locked_until > nowMs
          ) {
            row.locked_until = nowMs + (params.p_lease_minutes as number) * 60_000;
            return { data: true, error: null };
          }
          return { data: false, error: null };
        }
        if (fn === "release_hostinger_purchase_lock") {
          if (
            row &&
            row.business_id === params.p_business_id &&
            row.holder_id === params.p_holder_id
          ) {
            events.push(`release:${params.p_business_id as string}`);
            row = null;
            return { data: true, error: null };
          }
          return { data: false, error: null };
        }
        throw new Error(`unexpected lock rpc ${fn}`);
      })
    };

    function makeBuyerClient(businessId: string) {
      const hostname = defaultPurchaseHostname(businessId);
      return makeClientStub({
        purchaseVirtualMachine: vi.fn(async () => {
          events.push(`purchase:${businessId}`);
          const id = nextId++;
          const visibleDelayMs = purchaseCount === 0 ? 30 : 200;
          purchaseCount++;
          const box: SharedBox = {
            id,
            state: "initial",
            hostname: `srv${id}.hstgr.cloud`,
            plan: "KVM 1",
            created_at: new Date(clock.now()).toISOString(),
            visibleAtMs: clock.now() + visibleDelayMs
          };
          boxes.push(box);
          ownBoxId.set(businessId, id);
          return {
            orderId: `o-${businessId}`,
            virtualMachines: [],
            status: "payment_initiated",
            subscriptionId: null
          };
        }),
        listVirtualMachines: vi.fn(async () =>
          boxes
            .filter((b) => b.visibleAtMs <= clock.now())
            .map((b) => ({ ...b }))
        ),
        setupVirtualMachine: vi.fn(async (vmId: number) => {
          setupCalls.push({ businessId, vmId });
          // /setup changes the hostname 100ms after it is accepted, on
          // the virtual clock so the delay is deterministic.
          clock.later(() => {
            const box = boxes.find((b) => b.id === vmId);
            if (box) box.hostname = hostname;
          }, 100);
          return { id: 1, name: "a", state: "initiated" };
        }),
        getVirtualMachine: vi.fn(async (vmId: number) => {
          const box = boxes.find((b) => b.id === vmId);
          return {
            id: vmId,
            state: "running",
            ipv4: [{ id: 1, address: "1.2.3.4" }],
            hostname: box?.hostname,
            plan: box?.plan,
            created_at: box?.created_at
          };
        })
      });
    }

    async function runBuyer(businessId: string, purchaseLock: unknown) {
      return provisionVpsForBusiness(
        { businessId, tier: "starter", pollIntervalMs: 5, readyTimeoutMs: 60_000 },
        {
          client: makeBuyerClient(businessId) as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: clock.sleep,
          now: clock.now,
          db: {
            insertVpsSshKey: vi.fn().mockResolvedValue({
              id: "row-uuid",
              business_id: businessId,
              hostinger_vps_id: "3000001",
              hostinger_public_key_id: 9,
              public_key: fakeKeypair.publicKey,
              private_key_pem: fakeKeypair.privateKeyPem,
              fingerprint_sha256: fakeKeypair.fingerprintSha256,
              ssh_username: "root",
              created_at: "2026-01-01T00:00:00Z",
              rotated_at: null
            }),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          purchaseLock: purchaseLock as never,
          listUnresolvedPurchases: vi.fn().mockResolvedValue([])
        }
      );
    }

    return { events, setupCalls, ownBoxId, lockDb, runBuyer, clock };
  }

  it("serializes three concurrent buyers: every /setup targets the caller's own box", async () => {
    const shared = makeSharedAccount();
    const store = createHostingerPurchaseLockStore(shared.lockDb as never);
    const buyers = ["biz-a", "biz-b", "biz-c"];
    const results = await runWithVirtualClock(shared.clock, () =>
      Promise.all(buyers.map((b) => shared.runBuyer(b, store)))
    );
    expect(results).toHaveLength(3);
    for (const [i, result] of results.entries()) {
      expect(result.virtualMachineId).toBe(shared.ownBoxId.get(buyers[i]!));
    }
    // Every /setup targeted the caller's own box.
    expect(shared.setupCalls).toHaveLength(3);
    for (const call of shared.setupCalls) {
      expect(call.vmId).toBe(shared.ownBoxId.get(call.businessId));
    }
    // Claim, purchase, release never interleave across buyers: each
    // buyer's span runs grant, then purchase, then release, with no other
    // buyer's grant or purchase inside it.
    let active: string | null = null;
    for (const event of shared.events) {
      const [kind, biz] = event.split(":");
      if (kind === "grant") {
        expect(active).toBeNull();
        active = biz;
      } else if (kind === "purchase") {
        expect(active).toBe(biz);
      } else if (kind === "release") {
        expect(active).toBe(biz);
        active = null;
      }
    }
    expect(active).toBeNull();
  }, 60_000);

  it("control: without serialization the harness catches the race (a buyer sets up another's box)", async () => {
    // Pass-through lock: every claim grants immediately, so the buyers
    // run unserialized. The harness must catch the race: at least one
    // buyer runs /setup on another buyer's box. If this test ever goes
    // green, the serialization test above is vacuous.
    const shared = makeSharedAccount();
    const passThroughLock = {
      acquire: async () => ({
        release: async () => undefined,
        heartbeat: async () => true
      })
    };
    const buyers = ["biz-a", "biz-b", "biz-c"];
    const results = await runWithVirtualClock(shared.clock, () =>
      Promise.all(buyers.map((b) => shared.runBuyer(b, passThroughLock)))
    );
    expect(results).toHaveLength(3);
    expect(shared.setupCalls.length).toBeGreaterThan(0);
    const crossSetups = shared.setupCalls.filter(
      (call) => call.vmId !== shared.ownBoxId.get(call.businessId)
    );
    expect(crossSetups.length).toBeGreaterThan(0);
  }, 60_000);

  it("releases anyway when the skew wait sleep throws", async () => {
    // The skew wait's failure must never mask the outcome: the release
    // still runs and the provision completes. A sleep that throws on
    // long waits (the skew wait is ~5s; the poll interval is 5ms) drives
    // the catch on the completed path, whose response VM carries a fresh
    // created_at.
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockResolvedValue({
        orderId: "o1",
        virtualMachines: [
          { id: 42, state: "initial", created_at: new Date().toISOString() }
        ],
        status: "completed",
        subscriptionId: null
      }),
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const release = vi.fn().mockResolvedValue(undefined);
    const heldLock = {
      acquire: async () => ({ release, heartbeat: async () => true })
    };
    const sleep = vi.fn(async (ms: number) => {
      if (ms > 1000) throw new Error("sleep down");
    });
    const out = await provisionVpsForBusiness(
      { businessId: "biz-1", tier: "starter", pollIntervalMs: 1, readyTimeoutMs: 10_000 },
      {
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep,
        db: {
          insertVpsSshKey: vi.fn().mockResolvedValue({
            id: "row-uuid",
            business_id: "biz-1",
            hostinger_vps_id: "42",
            hostinger_public_key_id: 9,
            public_key: fakeKeypair.publicKey,
            private_key_pem: fakeKeypair.privateKeyPem,
            fingerprint_sha256: fakeKeypair.fingerprintSha256,
            ssh_username: "root",
            created_at: "2026-01-01T00:00:00Z",
            rotated_at: null
          }),
          listVpsInventory: vi.fn().mockResolvedValue([])
        },
        purchaseLock: heldLock as never,
        listUnresolvedPurchases: vi.fn().mockResolvedValue([])
      }
    );
    expect(out.virtualMachineId).toBe(42);
    expect(release).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(expect.any(Number));
  });

  it("fails closed when the heartbeat throws past the lock TTL bound", async () => {
    // Hardening 3: a throwing renew is tolerated only while the last
    // successful claim or renew is within PURCHASE_LOCK_TTL_MS minus 2
    // min. The fake clock advances 10 min per sleep, so the bound
    // (28 min) trips on the fourth poll tick, before the matching VM
    // appears: no /setup, a purchase-lock-lost throw, and a release.
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const startMs = Date.parse("2026-11-28T00:00:00.000Z");
    let nowMs = startMs;
    const matchingVm = {
      id: 3000002,
      state: "initial",
      hostname: "srv3000002.hstgr.cloud",
      plan: "KVM 1",
      created_at: new Date(startMs).toISOString()
    };
    const listVirtualMachines = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockImplementation(async () => [matchingVm]);
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const release = vi.fn().mockResolvedValue(undefined);
    const heartbeat = vi.fn(async () => {
      throw new Error("renew rpc down");
    });
    const heldLock = {
      acquire: async () => ({ release, heartbeat })
    };
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines,
      setupVirtualMachine,
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 3000002,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "3000002",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 25 * 60_000
        },
        {
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn(async () => {
            nowMs += 10 * 60_000;
          }),
          now: () => nowMs,
          db: {
            insertVpsSshKey: dbInsert,
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          purchaseLock: heldLock as never,
          listUnresolvedPurchases: vi.fn().mockResolvedValue([])
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error).message).toMatch(/purchase lock lost/);
    }
    expect(setupVirtualMachine).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("fails closed at the claim-anchored heartbeat bound when the purchase POST takes 3 min", async () => {
    // Hardening A (round 4): the heartbeat failure bound anchors at the
    // claim, not the poll start. The purchase POST takes 3 min here, so
    // the poll starts 3 min after the claim; with the bound anchored at
    // the poll start the poll would run to claim + 31 min on a 30 min
    // lease. The fake clock advances 1 min per sleep, so the bound
    // (TTL minus 2 min, 28 min) trips on the tick at claim + 28 min:
    // purchase-lock-lost, no /setup, and a release.
    const startMs = Date.parse("2026-11-28T00:00:00.000Z");
    let nowMs = startMs;
    const purchaseVirtualMachine = vi.fn().mockImplementation(async () => {
      nowMs += 3 * 60_000;
      return {
        orderId: "o-pending",
        virtualMachines: [],
        status: "payment_initiated",
        subscriptionId: null
      };
    });
    const setupVirtualMachine = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const release = vi.fn().mockResolvedValue(undefined);
    const heartbeat = vi.fn(async () => {
      throw new Error("renew rpc down");
    });
    const heldLock = {
      acquire: async () => ({ release, heartbeat })
    };
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines: vi.fn().mockResolvedValue([]),
      setupVirtualMachine,
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 3000002,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    try {
      await provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1,
          readyTimeoutMs: 25 * 60_000
        },
        {
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn(async () => {
            nowMs += 60_000;
          }),
          now: () => nowMs,
          db: {
            insertVpsSshKey: vi.fn().mockResolvedValue({
              id: "row-uuid",
              business_id: "biz-1",
              hostinger_vps_id: "3000002",
              hostinger_public_key_id: 9,
              public_key: fakeKeypair.publicKey,
              private_key_pem: fakeKeypair.privateKeyPem,
              fingerprint_sha256: fakeKeypair.fingerprintSha256,
              ssh_username: "root",
              created_at: "2026-01-01T00:00:00Z",
              rotated_at: null
            }),
            listVpsInventory: vi.fn().mockResolvedValue([])
          },
          purchaseLock: heldLock as never,
          listUnresolvedPurchases: vi.fn().mockResolvedValue([])
        }
      );
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("HostingerApiError");
      expect((e as Error).message).toMatch(/purchase lock lost/);
    }
    expect(setupVirtualMachine).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(nowMs - startMs).toBeLessThanOrEqual(28 * 60_000);
  });

  it("caps the skew wait at 15s when created_at is an hour ahead", async () => {
    // Hardening B (round 4): the wait before release is created_at + 5s
    // + 1ms with no cap, so a created_at ahead of our clock would sleep
    // inside the lock with no heartbeat. A response VM created an hour
    // ahead must sleep at most 15000ms once, and the lock is still
    // released and the provision completes.
    const sleep = vi.fn(async (_ms: number) => {});
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockResolvedValue({
        orderId: "o1",
        virtualMachines: [
          {
            id: 42,
            state: "initial",
            created_at: new Date(Date.now() + 60 * 60_000).toISOString()
          }
        ],
        status: "completed",
        subscriptionId: null
      }),
      getVirtualMachine: vi.fn().mockResolvedValue({
        id: 42,
        state: "running",
        ipv4: [{ id: 1, address: "1.2.3.4" }]
      })
    });
    const release = vi.fn().mockResolvedValue(undefined);
    const heldLock = {
      acquire: async () => ({ release, heartbeat: async () => true })
    };
    const out = await provisionVpsForBusiness(
      { businessId: "biz-1", tier: "starter", pollIntervalMs: 1, readyTimeoutMs: 10_000 },
      {
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep,
        db: {
          insertVpsSshKey: vi.fn().mockResolvedValue({
            id: "row-uuid",
            business_id: "biz-1",
            hostinger_vps_id: "42",
            hostinger_public_key_id: 9,
            public_key: fakeKeypair.publicKey,
            private_key_pem: fakeKeypair.privateKeyPem,
            fingerprint_sha256: fakeKeypair.fingerprintSha256,
            ssh_username: "root",
            created_at: "2026-01-01T00:00:00Z",
            rotated_at: null
          }),
          listVpsInventory: vi.fn().mockResolvedValue([])
        },
        purchaseLock: heldLock as never,
        listUnresolvedPurchases: vi.fn().mockResolvedValue([])
      }
    );
    expect(out.virtualMachineId).toBe(42);
    expect(release).toHaveBeenCalledTimes(1);
    const sleepMs = sleep.mock.calls.map((call) => call[0] as number);
    expect(sleepMs.length).toBeGreaterThan(0);
    expect(Math.max(...sleepMs)).toBeLessThanOrEqual(15_000);
    expect(sleepMs).toContain(15_000);
  });
});

describe("provisionVpsForBusiness ambiguous purchase POST (round 5)", () => {
  const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  function dbInsertStub() {
    return vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });
  }

  /** The still-unbuilt box buyer 1's POST created before it threw. */
  function unbuiltBox() {
    return {
      id: 3000001,
      state: "initial",
      hostname: "srv3000001.hstgr.cloud",
      plan: "KVM 1",
      created_at: new Date().toISOString()
    };
  }

  async function runBuyer(
    businessId: string,
    client: unknown,
    fakeLock: ReturnType<typeof makeFakePurchaseLock>,
    overrides: {
      sleep?: (ms: number) => Promise<void>;
      purchaseLockWaitMs?: number;
    } = {}
  ) {
    const input: Parameters<typeof provisionVpsForBusiness>[0] = {
      businessId,
      tier: "starter",
      pollIntervalMs: 1,
      readyTimeoutMs: 10_000
    };
    const deps: Parameters<typeof provisionVpsForBusiness>[1] = {
      client: client as unknown as HostingerClient,
      generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
      sleep: overrides.sleep ?? vi.fn().mockResolvedValue(undefined),
      db: {
        insertVpsSshKey: dbInsertStub(),
        listVpsInventory: vi.fn().mockResolvedValue([])
      },
      purchaseLock: fakeLock.lock as never,
      listUnresolvedPurchases: vi.fn().mockResolvedValue([]),
      ...(overrides.purchaseLockWaitMs !== undefined
        ? { purchaseLockWaitMs: overrides.purchaseLockWaitMs }
        : {})
    };
    return provisionVpsForBusiness(input, deps);
  }

  it("holds the purchase lock when the purchase POST throws a network error, so a second buyer cannot adopt the unbuilt box", async () => {
    // Bugbot thread on provision.ts:886 (round 5). The POST may have
    // created the box (network error after Hostinger charged), but
    // identifiedVm is unset and no purchase_pending row exists, so the
    // guard cannot trip. Holding the lock is the only thing stopping the
    // next buyer from matching the still-unbuilt box and running /setup
    // on it.
    const fakeLock = makeFakePurchaseLock();
    const box = unbuiltBox();
    const buyer1 = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockRejectedValue(new Error("socket hang up"))
    });
    await expect(runBuyer("biz-1", buyer1, fakeLock)).rejects.toThrow("socket hang up");
    expect(fakeLock.events).not.toContain("released:biz-1");

    // Buyer 2: the lock is still held, so the claim fails and it yields
    // before ever listing VMs or running /setup on buyer 1's box.
    const buyer2Setup = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const buyer2 = makeClientStub({
      purchaseVirtualMachine: vi.fn(),
      listVirtualMachines: vi.fn().mockResolvedValue([box]),
      setupVirtualMachine: buyer2Setup
    });
    const caught = await runBuyer("biz-2", buyer2, fakeLock, {
      sleep: realSleep,
      purchaseLockWaitMs: 50
    }).catch((e: unknown) => e);
    expect((caught as Error).name).toBe("HostingerPurchaseLockYieldError");
    expect(buyer2.purchaseVirtualMachine).not.toHaveBeenCalled();
    expect(buyer2.listVirtualMachines).not.toHaveBeenCalled();
    expect(buyer2Setup).not.toHaveBeenCalled();
  });

  it("holds the purchase lock when the purchase POST throws a 408", async () => {
    // A 408 is a timeout: Hostinger may have created the box, so it is
    // ambiguous and the lock must be held, unlike a plain 4xx rejection.
    const fakeLock = makeFakePurchaseLock();
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockRejectedValue(
        new FakeHostingerApiError("/api/vps/v1/virtual-machines", 408, { error: "timeout" })
      )
    });
    await expect(runBuyer("biz-1", client, fakeLock)).rejects.toMatchObject({ status: 408 });
    expect(fakeLock.events).not.toContain("released:biz-1");
  });

  it("holds the purchase lock when the purchase POST throws a 5xx", async () => {
    // A 5xx may have created the box (Hostinger errors while still
    // provisioning), so it is ambiguous and the lock must be held.
    const fakeLock = makeFakePurchaseLock();
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockRejectedValue(
        new FakeHostingerApiError("/api/vps/v1/virtual-machines", 500, { error: "boom" })
      )
    });
    await expect(runBuyer("biz-1", client, fakeLock)).rejects.toMatchObject({ status: 500 });
    expect(fakeLock.events).not.toContain("released:biz-1");
  });

  it("releases the purchase lock when the purchase POST throws a plain 4xx rejection", async () => {
    // A 422 means Hostinger rejected the request: no box was created, so
    // there is nothing to protect and the lock releases at once.
    const fakeLock = makeFakePurchaseLock();
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockRejectedValue(
        new FakeHostingerApiError("/api/vps/v1/virtual-machines", 422, {
          errors: { hostname: ["taken"] }
        })
      )
    });
    await expect(runBuyer("biz-1", client, fakeLock)).rejects.toMatchObject({ status: 422 });
    expect(fakeLock.events).toContain("released:biz-1");
  });

  it("holds the purchase lock when the purchase POST throws a 200 with an unparseable reply", async () => {
    // A 200 carrying no usable VM is the unparseable-reply case: the
    // charge may have landed, so the lock is held like any other
    // ambiguous failure even though the status is below 400.
    const fakeLock = makeFakePurchaseLock();
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockRejectedValue(
        new FakeHostingerApiError("/api/vps/v1/virtual-machines", 200, { unexpected: true })
      )
    });
    await expect(runBuyer("biz-1", client, fakeLock)).rejects.toMatchObject({ status: 200 });
    expect(fakeLock.events).not.toContain("released:biz-1");
  });

  it("releases the purchase lock when the pre-charge preconditions fail before the POST", async () => {
    // Nothing was bought and the POST never ran, so there is nothing to
    // protect and the lock releases at once.
    const fakeLock = makeFakePurchaseLock();
    const client = makeClientStub({
      listCatalog: vi.fn().mockResolvedValue([]),
      purchaseVirtualMachine: vi.fn()
    });
    await expect(runBuyer("biz-1", client, fakeLock)).rejects.toThrow(/not in the live VPS catalog/);
    expect(client.purchaseVirtualMachine).not.toHaveBeenCalled();
    expect(fakeLock.events).toContain("released:biz-1");
  });
});

describe("provisionVpsForBusiness lock-wait budget (restack)", () => {
  it("subtracts the lock wait from the ready-poll deadline so lock wait plus poll never exceeds the remaining budget", async () => {
    // Gap 2: the purchase-lock wait runs before the ready poll but was not
    // counted against readyTimeoutMs, so a 5-minute wait plus a full poll
    // could blow the caller's remaining budget. The poll deadline is the
    // ready timeout minus the time actually spent waiting for the lock.
    const startMs = Date.parse("2026-11-28T00:00:00.000Z");
    let nowMs = startMs;
    const lockGrantedAtMs = startMs + 3000;
    const release = vi.fn().mockResolvedValue(undefined);
    const lock = {
      acquire: async () => {
        if (nowMs < lockGrantedAtMs) return null;
        return { release, heartbeat: async () => true };
      }
    };
    const client = makeClientStub({
      getVirtualMachine: vi
        .fn()
        .mockResolvedValue({ id: 42, state: "installing", ipv4: [] })
    });
    const dbInsert = vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1000,
          readyTimeoutMs: 10_000
        },
        {
          purchaseLock: lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn(async (ms: number) => {
            nowMs += ms;
          }),
          now: () => nowMs,
          db: { insertVpsSshKey: dbInsert }
        }
      )
    ).rejects.toThrow(/not running after 7000ms/);
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("provisionVpsForBusiness post-purchase poll floor (restack onto main)", () => {
  // NCPO probe (Nov 28): a 5-minute budget with the lock freeing at 4:59
  // leaves about 1s of poll time, so the POST charges and the poll times
  // out on a paid box instead of yielding. The floor refuses to start a
  // purchase the poll cannot finish: when the ready budget left after the
  // lock wait is below 3 minutes, yield before the POST (no charge, the
  // lock releases, the next tick retries with a fresh chunk budget).
  function makeTimedLock(grantedAtMs: number, now: () => number) {
    const release = vi.fn().mockResolvedValue(undefined);
    const lock = {
      acquire: async () => {
        if (now() < grantedAtMs) return null;
        return { release, heartbeat: async () => true };
      }
    };
    return { lock, release };
  }

  function makeDbInsert() {
    return vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });
  }

  it("yields before the POST when the lock frees with 2 min of ready budget left", async () => {
    const startMs = Date.parse("2026-11-28T00:00:00.000Z");
    let nowMs = startMs;
    const { lock, release } = makeTimedLock(startMs + 3 * 60 * 1000, () => nowMs);
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o1",
      virtualMachines: [{ id: 42, state: "initial" }]
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      getVirtualMachine: vi.fn().mockResolvedValue({ id: 42, state: "installing", ipv4: [] })
    });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1000,
          readyTimeoutMs: 5 * 60 * 1000
        },
        {
          purchaseLock: lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn(async (ms: number) => {
            nowMs += ms;
          }),
          now: () => nowMs,
          db: { insertVpsSshKey: makeDbInsert() }
        }
      )
    ).rejects.toMatchObject({ name: "HostingerPurchaseLockYieldError" });
    expect(purchaseVirtualMachine).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("yields before the POST when the lock frees at 4:59 of a 5-minute budget (NCPO probe)", async () => {
    // The probe exactly: the POST would run with about 1s of poll time
    // left and time out ("still payment_initiated after 1000ms") on a
    // paid box. The floor yields instead, so no charge is made.
    const startMs = Date.parse("2026-11-28T00:00:00.000Z");
    let nowMs = startMs;
    const { lock, release } = makeTimedLock(startMs + 299_000, () => nowMs);
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      listVirtualMachines: vi.fn().mockResolvedValue([]),
      getVirtualMachine: vi.fn()
    });
    await expect(
      provisionVpsForBusiness(
        {
          businessId: "biz-1",
          tier: "starter",
          pollIntervalMs: 1000,
          readyTimeoutMs: 5 * 60 * 1000
        },
        {
          purchaseLock: lock as never,
          client: client as unknown as HostingerClient,
          generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
          sleep: vi.fn(async (ms: number) => {
            nowMs += ms;
          }),
          now: () => nowMs,
          db: { insertVpsSshKey: makeDbInsert() }
        }
      )
    ).rejects.toMatchObject({ name: "HostingerPurchaseLockYieldError" });
    expect(purchaseVirtualMachine).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("buys and polls as today when the ready budget clears the floor", async () => {
    const startMs = Date.parse("2026-11-28T00:00:00.000Z");
    let nowMs = startMs;
    const { lock, release } = makeTimedLock(startMs + 3000, () => nowMs);
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o1",
      virtualMachines: [{ id: 42, state: "initial" }]
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      getVirtualMachine: vi
        .fn()
        .mockResolvedValueOnce({ id: 42, state: "installing", ipv4: [] })
        .mockResolvedValueOnce({
          id: 42,
          state: "running",
          ipv4: [{ id: 1, address: "1.2.3.4" }]
        })
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1000,
        readyTimeoutMs: 10 * 60 * 1000
      },
      {
        purchaseLock: lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(async (ms: number) => {
          nowMs += ms;
        }),
        now: () => nowMs,
        db: { insertVpsSshKey: makeDbInsert() }
      }
    );
    expect(result).toMatchObject({ virtualMachineId: 42, publicIp: "1.2.3.4" });
    expect(purchaseVirtualMachine).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("buys when the ready budget is exactly the 3-minute floor", async () => {
    // The floor is strict: readyTimeout below the minimum yields, exactly
    // at it buys.
    const startMs = Date.parse("2026-11-28T00:00:00.000Z");
    let nowMs = startMs;
    const { lock, release } = makeTimedLock(startMs + 2 * 60 * 1000, () => nowMs);
    const purchaseVirtualMachine = vi.fn().mockResolvedValue({
      orderId: "o1",
      virtualMachines: [{ id: 42, state: "initial" }]
    });
    const client = makeClientStub({
      purchaseVirtualMachine,
      getVirtualMachine: vi
        .fn()
        .mockResolvedValueOnce({ id: 42, state: "installing", ipv4: [] })
        .mockResolvedValueOnce({
          id: 42,
          state: "running",
          ipv4: [{ id: 1, address: "1.2.3.4" }]
        })
    });
    const result = await provisionVpsForBusiness(
      {
        businessId: "biz-1",
        tier: "starter",
        pollIntervalMs: 1000,
        readyTimeoutMs: 5 * 60 * 1000
      },
      {
        purchaseLock: lock as never,
        client: client as unknown as HostingerClient,
        generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
        sleep: vi.fn(async (ms: number) => {
          nowMs += ms;
        }),
        now: () => nowMs,
        db: { insertVpsSshKey: makeDbInsert() }
      }
    );
    expect(result).toMatchObject({ virtualMachineId: 42, publicIp: "1.2.3.4" });
    expect(purchaseVirtualMachine).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("provisionVpsForBusiness pending-write purchase lock hold", () => {
  const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  function dbInsertStub() {
    return vi.fn().mockResolvedValue({
      id: "row-uuid",
      business_id: "biz-1",
      hostinger_vps_id: "42",
      hostinger_public_key_id: 9,
      public_key: fakeKeypair.publicKey,
      private_key_pem: fakeKeypair.privateKeyPem,
      fingerprint_sha256: fakeKeypair.fingerprintSha256,
      ssh_username: "root",
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    });
  }

  /** The still-unbuilt box buyer 1's POST created before the pending write failed. */
  function unbuiltBox() {
    return {
      id: 4000001,
      state: "initial",
      hostname: "srv4000001.hstgr.cloud",
      plan: "KVM 1",
      created_at: new Date().toISOString()
    };
  }

  /** A payment_initiated order: the charge landed, Hostinger returned no VM yet. */
  function paymentInitiatedOrder() {
    return {
      orderId: "o-pending",
      virtualMachines: [],
      status: "payment_initiated",
      subscriptionId: null
    };
  }

  async function runBuyer(
    businessId: string,
    client: unknown,
    fakeLock: ReturnType<typeof makeFakePurchaseLock>,
    overrides: {
      sleep?: (ms: number) => Promise<void>;
      purchaseLockWaitMs?: number;
      readyTimeoutMs?: number;
      onProgress?: Parameters<typeof provisionVpsForBusiness>[1]["onProgress"];
    } = {}
  ) {
    const input: Parameters<typeof provisionVpsForBusiness>[0] = {
      businessId,
      tier: "starter",
      pollIntervalMs: 1,
      readyTimeoutMs: overrides.readyTimeoutMs ?? 10_000
    };
    const deps: Parameters<typeof provisionVpsForBusiness>[1] = {
      client: client as unknown as HostingerClient,
      generateKeypair: vi.fn().mockResolvedValue(fakeKeypair),
      sleep: overrides.sleep ?? vi.fn().mockResolvedValue(undefined),
      db: {
        insertVpsSshKey: dbInsertStub(),
        listVpsInventory: vi.fn().mockResolvedValue([])
      },
      purchaseLock: fakeLock.lock as never,
      listUnresolvedPurchases: vi.fn().mockResolvedValue([]),
      ...(overrides.purchaseLockWaitMs !== undefined
        ? { purchaseLockWaitMs: overrides.purchaseLockWaitMs }
        : {}),
      ...(overrides.onProgress !== undefined ? { onProgress: overrides.onProgress } : {})
    };
    return provisionVpsForBusiness(input, deps);
  }

  it("holds the purchase lock when the purchase_pending write throws, so a second buyer cannot adopt the unbuilt box", async () => {
    // NCPO probe on main. The POST returned a payment_initiated order, so
    // a paid, fresh, still-unbuilt box exists, but the pending write threw
    // and no purchase_pending row exists for listUnresolvedPurchasesAtSize
    // to see, so the guard cannot trip. Holding the lock is the only thing
    // stopping the next buyer from matching the box and running /setup on it.
    const fakeLock = makeFakePurchaseLock();
    const box = unbuiltBox();
    const buyer1 = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockResolvedValue(paymentInitiatedOrder())
    });
    const onProgress: Parameters<typeof provisionVpsForBusiness>[1]["onProgress"] = (phase) => {
      if (phase === "purchase_pending") throw new Error("progress store down");
    };
    await expect(runBuyer("biz-1", buyer1, fakeLock, { onProgress })).rejects.toThrow(
      /cannot record the pending Hostinger order/
    );
    expect(fakeLock.events).not.toContain("released:biz-1");

    // Buyer 2: the lock is still held, so the claim fails and it yields
    // before ever listing VMs or running /setup on buyer 1's box.
    const buyer2Setup = vi
      .fn()
      .mockResolvedValue({ id: 1, name: "a", state: "initiated" });
    const buyer2 = makeClientStub({
      purchaseVirtualMachine: vi.fn(),
      listVirtualMachines: vi.fn().mockResolvedValue([box]),
      setupVirtualMachine: buyer2Setup
    });
    const caught = await runBuyer("biz-2", buyer2, fakeLock, {
      sleep: realSleep,
      purchaseLockWaitMs: 50
    }).catch((e: unknown) => e);
    expect((caught as Error).name).toBe("HostingerPurchaseLockYieldError");
    expect(buyer2.purchaseVirtualMachine).not.toHaveBeenCalled();
    expect(buyer2.listVirtualMachines).not.toHaveBeenCalled();
    expect(buyer2Setup).not.toHaveBeenCalled();
  });

  it("releases the purchase lock when the purchase_pending write succeeds and the poll times out", async () => {
    // The write landed, so a purchase_pending row exists and the
    // reconciler can find the paid box. A later poll timeout is not the
    // pending-write failure, so the lock releases as before.
    const fakeLock = makeFakePurchaseLock();
    const phases: string[] = [];
    const client = makeClientStub({
      purchaseVirtualMachine: vi.fn().mockResolvedValue(paymentInitiatedOrder()),
      listVirtualMachines: vi.fn().mockResolvedValue([])
    });
    const onProgress: Parameters<typeof provisionVpsForBusiness>[1]["onProgress"] = (phase) => {
      phases.push(phase);
    };
    await expect(
      runBuyer("biz-1", client, fakeLock, { onProgress, readyTimeoutMs: 50 })
    ).rejects.toThrow(/still payment_initiated/);
    expect(phases).toContain("purchase_pending");
    expect(fakeLock.events).toContain("released:biz-1");
  });
});
