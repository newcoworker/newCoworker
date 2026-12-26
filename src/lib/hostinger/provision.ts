/**
 * High-level VPS provisioning for a single tenant business.
 *
 * Composes the raw Hostinger API primitives (`./client.ts`), key material
 * (`./keypair.ts`), and the DB keystore (`../db/vps-ssh-keys.ts`) into a
 * single function the orchestrator can call.
 *
 * Responsibilities (in order):
 *   1. Generate a fresh ed25519 keypair (comment = business id for audit).
 *   2. Upload the public half to Hostinger as a named resource.
 *   3. Try to register a post-install script via Hostinger's
 *      `/api/vps/v1/post-install-scripts`. On accounts that already own a
 *      VPS this returns 200 and we attach `post_install_script_id` to the
 *      setup payload so cloud-init runs the bootstrap at first boot.
 *      Brand-new accounts hit `403 [VPS:2000] Unauthorized` here, that's
 *      expected (chicken-and-egg: you can only register a script after the
 *      account owns at least one VPS), so we swallow the 403 and let the
 *      orchestrator's SSH-bootstrap path run the same script content over
 *      SSH after the VPS reaches `running`. Either path produces the same
 *      end state because the script is idempotent.
 *   4. Purchase a VPS (price item `item_id`), passing a setup payload that
 *      attaches our public key (and the post-install script id if step 3
 *      succeeded).
 *   5. Poll until the VPS reaches `running` and has a public IPv4.
 *   6. Install Monarx (malware scanner).
 *   7. Persist the private key + metadata in `vps_ssh_keys`.
 *
 * Docker Manager is enabled automatically because we purchase the Ubuntu
 * 24.04 + Docker template (id 1121); no API call is required. A separate
 * `createDockerProject` helper is available for callers that want to preload
 * compose projects.
 */

import { logger } from "@/lib/logger";
import {
  HostingerApiError,
  type Action,
  type CatalogItem,
  type HostingerClient,
  type PaymentMethod,
  type PostInstallScript,
  type VirtualMachine,
  type VirtualMachineOrder,
  type VpsPurchaseRequest,
  type VpsSetupRequest
} from "./client";
import { generateSshKeypair, type SshKeypair } from "./keypair";
import { installMonarxWithRetry } from "./monarx";
import {
  acquirePurchaseLockWithWait,
  HostingerPurchaseLockYieldError,
  MIN_POST_PURCHASE_POLL_MS,
  PURCHASE_LOCK_TTL_MS,
  PURCHASE_LOCK_WAIT_MS,
  type HostingerPurchaseLock,
  type HostingerPurchaseLockHandle
} from "./purchase-lock";
import { insertVpsSshKey, type VpsSshKeyRow } from "@/lib/db/vps-ssh-keys";
import type { VpsInventoryRow } from "@/lib/db/vps-inventory";
import { resolveVpsSize, type VpsSize } from "@/lib/vps/size";
import type { BillingPeriod } from "@/lib/plans/tier";
import { trimTrailingChars } from "../../../supabase/functions/_shared/text_trim";

/**
 * Hostinger billing-cycle suffix baked into every VPS price-item id
 * (`hostingercom-vps-<size>-usd-<term>`). Longer terms are dramatically
 * cheaper per month (live catalog, Jul 2026: kvm1 $19.49/mo on 1m renewal vs
 * $6.49/mo first 2y period; kvm2 $24.49 vs $8.99), which is why we move
 * tenants onto them, but only once it is safe to, see
 * {@link DEFAULT_PURCHASE_TERM}.
 */
export type HostingerBillingTerm = "1m" | "1y" | "2y";

/**
 * What a purchase buys when the caller names no term.
 *
 * MONTHLY, always, whatever the customer committed to. Buying a box whose
 * term matched the contract meant a 24-month customer immediately funded a
 * 24-month box, and Hostinger will not refund us (30 days per box AND 180
 * days since the account's last VPS refund), so that hardware sat behind the
 * customer's own 30-day money-back window entirely at our risk.
 *
 * Term hardware is bought later instead, by the contract-upgrade sweep, once
 * the tenant's refund exposure has closed and their box is about to renew.
 * See src/lib/vps/contract-upgrade-sweep.ts. Callers that have already
 * established it is safe (that sweep, and change-plan's term alignment) pass
 * an explicit `hostingerTerm` and bypass this default.
 */
export const DEFAULT_PURCHASE_TERM: HostingerBillingTerm = "1m";

/**
 * Upper bound on attributing an unbuilt VM to this purchase: a candidate
 * counts only when created at/before `purchaseStartedAt + 10 min`.
 *
 * Hostinger history: the VM appeared 17 to 46s after the POST on all 11
 * buys we have timed. A same-plan unbuilt box created later belongs to a
 * later purchase (possibly another business's concurrent one), not this
 * one, so the poll and the reconciler must not match it. The hostname
 * match is exempt: the hostname is derived from our business id, so it
 * is ours by construction whenever it appears. A VM carrying this
 * order's subscription id is likewise exempt: the identifier is proof,
 * the clock is not needed.
 */
export const PURCHASE_ATTRIBUTION_CEILING_MS = 10 * 60 * 1000;

/**
 * Longest the release waits for a fresh box to age past the next buyer's
 * 5s clock-skew window. The wait is created_at + 5s + 1ms, normally zero,
 * but a created_at ahead of our clock would sleep inside the lock with
 * no heartbeat; cap it and release anyway, the guard and the
 * attribution ceiling still protect attribution.
 */
const MAX_SKEW_WAIT_MS = 15_000;

/**
 * Another business's purchase that has started but not yet resolved to a
 * VM: its box could appear as an unbuilt candidate during our poll or
 * reconcile, so unbuilt attribution is skipped while one is open.
 */
export type UnresolvedPurchase = {
  businessId: string;
  /** Wall-clock ms the other purchase started (its first purchase_pending). */
  purchaseStartedAtMs: number;
};

/**
 * Read of other businesses' unresolved purchases at a hardware size.
 * The window bounds the read to purchases whose box could collide with
 * this attribution; the caller excludes its own business. A failed read
 * must throw: callers fail closed on it, never guess attribution is safe.
 */
export type ListUnresolvedPurchases = (opts: {
  vpsSize: VpsSize;
  windowStartMs: number;
  windowEndMs: number;
  excludeBusinessId: string;
}) => Promise<UnresolvedPurchase[]>;

/**
 * Customer contract → the Hostinger term that MATCHES it.
 *
 * No longer the signup default (see {@link DEFAULT_PURCHASE_TERM}). Still
 * the right answer for callers replacing a box that already runs on the
 * customer's contract term, i.e. the term-renewal sweep re-buying at a
 * promotional first-period price, and change-plan aligning a box to a
 * commitment the customer has already had time to reconsider.
 */
export function hostingerTermForBillingPeriod(period: BillingPeriod): HostingerBillingTerm {
  if (period === "biennial") return "2y";
  if (period === "annual") return "1y";
  return "1m";
}

/** Months covered by one Hostinger billing cycle of the given term. */
export function hostingerTermMonths(term: HostingerBillingTerm): number {
  if (term === "2y") return 24;
  if (term === "1y") return 12;
  return 1;
}

/**
 * Price-item id for a hardware size at a billing term. Ids verified against
 * the live catalog (`GET /api/billing/v1/catalog?category=VPS`, Jul 2026);
 * re-verify with `debug/hostinger-term-prices.ts` if Hostinger renames SKUs.
 */
export function vpsPriceItemId(size: VpsSize, term: HostingerBillingTerm): string {
  return `hostingercom-vps-${size}-usd-${term}`;
}

/**
 * Hostinger requires a resolvable-looking FQDN on the purchase-embedded setup:
 * a bare label returns `422 [VPS:2004] Wrong hostname FQDN format` (observed
 * Jul 5 2026, and that 422 still charged us). Same shape as `isValidByosHost`
 * minus its IPv4 arm, which is meaningful for an operator-entered box address
 * but never valid as a hostname we ask Hostinger to assign.
 */
export function isValidHostingerHostname(hostname: string): boolean {
  const trimmed = hostname.trim();
  if (trimmed.length === 0 || trimmed.length > 253) return false;
  return /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(trimmed);
}

/**
 * Fail a purchase before the charge when we can already tell it will 422, or
 * when the card cannot pay for it.
 *
 * Each of these has cost us a real fail-but-charge orphan or is one rename
 * away from doing so, and none of them needs the purchase endpoint to answer:
 *
 * - **Hostname**: see {@link isValidHostingerHostname}.
 * - **SKU**: `vpsPriceItemId` derives `...-usd-1m|1y|2y` from the customer's
 *   contract, but `scripts/hostinger-preflight.ts` only checks the two MONTHLY
 *   ids in `DEFAULT_TIER_PRICE_ITEM`. A renamed annual or biennial SKU passes
 *   preflight and 422s in production, which is exactly the path the
 *   term-renewal sweep buys on.
 * - **Payment method**: the orchestrator never looked at one before charging.
 *   Specifically the card that will ACTUALLY be charged, which is the account
 *   default unless the caller passes `payment_method_id` (no production caller
 *   does). Checking "any card is usable" would pass an expired default sitting
 *   beside a healthy spare and still 402 on the very path this guards. Cannot
 *   catch an issuer-side decline (the Jul 8 and Jul 28 402s), but an expired
 *   or suspended card is knowable in advance.
 */
export async function assertPurchasePreconditions(
  client: Pick<HostingerClient, "listCatalog" | "listPaymentMethods">,
  input: { itemId: string; hostname: string; paymentMethodId?: number }
): Promise<void> {
  if (!isValidHostingerHostname(input.hostname)) {
    throw new Error(
      `Hostinger purchase precondition: hostname "${input.hostname}" is not an FQDN ` +
        "(Hostinger 422s bare labels on the purchase-embedded setup)"
    );
  }

  const catalog = await client.listCatalog("VPS");
  const known = catalog.some((item) => item.prices.some((price) => price.id === input.itemId));
  if (!known) {
    throw new Error(
      `Hostinger purchase precondition: price item ${input.itemId} is not in the live VPS ` +
        "catalog (SKU renamed or retired); re-verify with debug/hostinger-term-prices.ts"
    );
  }

  const methods = await client.listPaymentMethods();

  // An explicit id that is not on the account is not ambiguity, it is a known
  // bad request: the purchase payload carries that exact `payment_method_id`,
  // so Hostinger is being asked to bill something that does not exist. Refuse
  // rather than falling through to "some other card looks fine".
  if (input.paymentMethodId !== undefined) {
    const named = methods.find((m) => m.id === input.paymentMethodId);
    if (!named) {
      throw new Error(
        `Hostinger purchase precondition: payment method ${input.paymentMethodId} is not on ` +
          `the account (${methods.length} on file); the purchase would send it anyway`
      );
    }
    assertMethodUsable(named, `method ${named.id}`);
    return;
  }

  const charged = methods.find((m) => m.is_default);
  if (!charged) {
    // Nothing is flagged default, so we genuinely cannot say which card
    // Hostinger will bill. Fall back to the weakest useful assertion rather
    // than blocking a purchase we have no evidence against.
    const anyUsable = methods.some((m) => !m.is_expired && !m.is_suspended);
    if (!anyUsable) {
      throw new Error(
        "Hostinger purchase precondition: no usable payment method on the account " +
          `(${methods.length} on file, all expired or suspended)`
      );
    }
    return;
  }

  assertMethodUsable(charged, "the default card");
}

/** Throw when the card this purchase will actually be billed to cannot pay. */
function assertMethodUsable(method: PaymentMethod, which: string): void {
  if (!method.is_expired && !method.is_suspended) return;
  throw new Error(
    `Hostinger purchase precondition: ${which} (${method.name}) is ` +
      `${method.is_expired ? "expired" : "suspended"}; that is the card this purchase ` +
      "would be billed to, so it would 402 after Hostinger had already created the VM"
  );
}

/**
 * Historical monthly-term price-item map. Kept for callers that reason in
 * "size only" terms (preflight script, debug tooling); purchase paths now
 * derive the id from the customer's contract via {@link vpsPriceItemId}.
 */
export const VPS_SIZE_PRICE_ITEM: Record<VpsSize, string> = {
  kvm1: vpsPriceItemId("kvm1", "1m"),
  kvm2: vpsPriceItemId("kvm2", "1m"),
  kvm4: vpsPriceItemId("kvm4", "1m"),
  kvm8: vpsPriceItemId("kvm8", "1m")
};

/**
 * Historical tier → price-item mapping. Kept for callers (preflight script,
 * debug tooling) that reason in tier terms; new code should key off
 * {@link VPS_SIZE_PRICE_ITEM} via `resolveVpsSize`.
 */
export const DEFAULT_TIER_PRICE_ITEM: Record<"starter" | "standard", string> = {
  starter: VPS_SIZE_PRICE_ITEM.kvm1,
  standard: VPS_SIZE_PRICE_ITEM.kvm2
};

/** Ubuntu 24.04 with Docker (verified via `GET /api/vps/v1/templates`). */
export const DEFAULT_TEMPLATE_ID = 1121;

/**
 * Boston 2, the only US data center in Hostinger's fleet as of 2026-04-29.
 *
 * The previous Boston DC (id 17) was retired and replaced with `bos2` (id 24).
 * `GET /api/vps/v1/data-centers` is the source of truth, verify with
 * `scripts/hostinger-preflight.ts` whenever Hostinger announces a fleet
 * change. Sending `data_center_id: 17` to the purchase endpoint after the
 * retirement returns HTTP 422 with `{ "errors": { "data_center_id": ["…"] } }`,
 * which surfaces as `Hostinger API HTTP 422` and prevents provisioning.
 */
export const DEFAULT_US_DATA_CENTER_ID = 24;

export type ProvisionVpsForBusinessInput = {
  businessId: string;
  tier: "starter" | "standard";
  /**
   * Hardware pin (`businesses.vps_size`). Omitted/null falls back to the
   * tier default (`DEFAULT_TIER_VPS_SIZE`: starter→kvm1, standard→kvm2).
   * Drives the Hostinger SKU only, entitlements stay on `tier`.
   */
  vpsSize?: VpsSize | null;
  /**
   * Customer contract term. Drives the Hostinger purchase term (biennial →
   * 2-year SKU, annual → 1-year, monthly/omitted → monthly) so the box's
   * per-month cost matches what the customer committed to.
   */
  billingPeriod?: BillingPeriod | null;
  /**
   * Explicit Hostinger purchase term, overriding the `billingPeriod`
   * derivation. This is the axis the fleet strategy turns on: a signup buys
   * `1m` regardless of the customer's contract (so no non-refundable term
   * hardware sits behind an open money-back window), and the
   * contract-upgrade sweep later buys exactly the term that covers the
   * tenant's REMAINING contract, which is not always the term their
   * `billingPeriod` implies. Omitted keeps the legacy derivation.
   */
  hostingerTerm?: HostingerBillingTerm | null;
  /** Override the price-item id (bypasses the size/term derivation). */
  itemId?: string;
  /** Override the template (default: Ubuntu 24.04 with Docker). */
  templateId?: number;
  /** Override the data center (default: Boston, us). */
  dataCenterId?: number;
  /** Hostname assigned to the VPS. Defaults to a deterministic `nc-<biz>` label. */
  hostname?: string;
  /** Optional Hostinger payment method id. Defaults to account default. */
  paymentMethodId?: number;
  /** Optional promo coupons. */
  coupons?: string[];
  /** Poll interval while waiting for VPS to become ready. Default 10s. */
  pollIntervalMs?: number;
  /** Total time budget to wait for VPS readiness. Default 25 min. */
  readyTimeoutMs?: number;
  /**
   * Builds the Hostinger post-install script, given the public half of the
   * keypair this function just minted. When provided we register the result
   * via `POST /api/vps/v1/post-install-scripts` and attach the resulting
   * `post_install_script_id` to the setup payload so it runs at first boot.
   * On 403 (the chicken-and-egg the endpoint hits for accounts without an
   * existing VPS) we fall back to "no script attached", and the
   * orchestrator's SSH-bootstrap path runs the same content after the VPS
   * is up.
   *
   * When omitted we DO NOT attempt the API call (the orchestrator can
   * still choose to SSH-bootstrap on its own).
   *
   * A BUILDER rather than a finished string, because the key it has to
   * embed does not exist until step 1 below runs. Callers used to pass a
   * ready-made script, which meant the purchase path was structurally
   * incapable of embedding the key and depended entirely on Hostinger
   * honouring `setup.public_key_ids`. It does not: see the comment on the
   * setup payload in step 4.
   */
  buildPostInstallScript?: (authorizedSshPublicKey: string) => string;
  /**
   * Optional name for the post-install script resource. Defaults to a
   * timestamped `newcoworker-<biz>-<ts>` so re-provisions don't collide
   * with the previous run's resource in Hostinger's panel.
   */
  postInstallScriptName?: string;
};

export type ProvisionVpsForBusinessResult = {
  /**
   * Generic box id. Hostinger provisions return the numeric VM id; BYOS
   * returns the `byos-<businessId>` sentinel (and OVH will return its
   * service name). The orchestrator stringifies it into
   * `businesses.hostinger_vps_id` either way.
   */
  virtualMachineId: number | string;
  /** Primary IPv4 address (or BYOS/OVH host) for SSH. */
  publicIp: string;
  /** SSH username. Always `root` on a fresh Hostinger VPS. */
  sshUsername: string;
  /** The row we wrote to `vps_ssh_keys`, including the private key PEM. */
  sshKey: VpsSshKeyRow;
  /** Id of the public key resource we registered. Null for providers with no key-resource registry (BYOS). */
  publicKeyId: number | null;
  /**
   * Id of the post-install-script resource we registered, if attaching
   * succeeded. `null` means either the caller didn't provide a script OR
   * the API rejected it (403 chicken-and-egg on a brand-new account).
   * Surfaced to the orchestrator so the SSH-bootstrap fallback can decide
   * how loudly to log.
   */
  postInstallScriptId: number | null;
  /**
   * Hostinger billing subscription id that backs this VPS. Required by the
   * lifecycle engine to cancel the VPS-side billing on user cancel. Pulled
   * from the purchase response; null if Hostinger didn't return it (we'll
   * fall back to a subscriptions-list lookup in that case).
   */
  hostingerBillingSubscriptionId: string | null;
};

export type ProvisionVpsDeps = {
  client: HostingerClient;
  /** Override keypair generation (testing). */
  generateKeypair?: (comment: string) => Promise<SshKeypair>;
  /** Override the sleep/polling primitive (testing). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Override DB writes (testing). Only `insertVpsSshKey` is consumed by
   * {@link provisionVpsForBusiness}; rotation / business-status writes happen
   * in the higher-level orchestrator (`src/lib/provisioning/orchestrate.ts`)
   * and are injected there, not here. Don't add fields to this shape without
   * a caller that actually reads them, stale override hooks give test
   * authors false confidence that their mocks are being exercised.
   */
  db?: {
    insertVpsSshKey?: typeof insertVpsSshKey;
    /**
     * Inventory list for the pending-order poll: any VM id already recorded
     * there belongs to a previous order, never this one. Wired by
     * defaultVpsProvisioner; tests inject a stub. When absent the poll has
     * no exclusion set and relies on the created_at window alone.
     */
    listVpsInventory?: () => Promise<
      Array<Pick<VpsInventoryRow, "vm_id" | "assigned_business_id" | "state">>
    >;
  };
  /** Override the clock (testing). Defaults to Date.now. */
  now?: () => number;
  /**
   * Account-wide purchase lock. REQUIRED: acquired before the purchase POST
   * and held until this purchase's VM is identified, so two concurrent
   * purchases can never attribute the same fresh box. A call without one
   * fails closed at entry instead of buying unserialized: there used to be
   * a warning-only fallback (proceed under the guard + ceiling alone) while
   * the production store needed a migration; the store now exists
   * (src/lib/db/hostinger-purchase-locks.ts) and both production call sites
   * wire it. Tests inject a fake.
   */
  purchaseLock: HostingerPurchaseLock;
  /** Bounded wait for the purchase lock; defaults to PURCHASE_LOCK_WAIT_MS. */
  purchaseLockWaitMs?: number;
  /**
   * Read of other businesses' unresolved purchases at the same size.
   * While one is open, unbuilt attribution is skipped (polling
   * continues; reconcile throws before any side effect). A failed read
   * fails closed. When absent no guard check runs. Tests inject a stub;
   * production wires listUnresolvedPurchasesAtSize.
   */
  listUnresolvedPurchases?: ListUnresolvedPurchases;
  /** Progress hook called after each significant step. */
  onProgress?: (phase: ProvisioningPhase, detail: Record<string, unknown>) => void | Promise<unknown>;
};

export type ProvisioningPhase =
  | "keypair_generated"
  | "public_key_uploaded"
  | "post_install_script_registered"
  | "purchase_initiated"
  | "purchase_pending"
  | "purchase_completed"
  | "vps_waiting_ready"
  | "vps_running"
  | "monarx_installed"
  | "ssh_key_persisted";

export async function provisionVpsForBusiness(
  input: ProvisionVpsForBusinessInput,
  deps: ProvisionVpsDeps
): Promise<ProvisionVpsForBusinessResult> {
  // Fail closed before any side effect: without the account-wide purchase
  // lock there is nothing serializing purchases, so a call that forgot to
  // wire it must never reach the charge. The type makes the dep required;
  // this guards the JS callers and the tests that pass undefined.
  if (!deps.purchaseLock) {
    throw new Error(
      "provisionVpsForBusiness: purchaseLock is required; refusing to buy " +
        "without the account-wide Hostinger purchase lock"
    );
  }
  const {
    client,
    /* c8 ignore next -- production default; tests inject a fake keypair */
    generateKeypair = generateSshKeypair,
    /* c8 ignore next -- production default; tests inject a fake sleep */
    sleep = defaultSleep,
    /* c8 ignore next -- production default; tests inject a fake clock */
    now = Date.now,
    onProgress
  } = deps;
  /* c8 ignore next -- production default; tests inject db.insertVpsSshKey */
  const dbInsert = deps.db?.insertVpsSshKey ?? insertVpsSshKey;

  const vpsSize = resolveVpsSize(input.tier, input.vpsSize);
  // Monthly unless the caller explicitly asked for a term: see
  // DEFAULT_PURCHASE_TERM for why the customer's billingPeriod deliberately
  // does NOT drive this any more.
  const itemId = input.itemId ?? vpsPriceItemId(vpsSize, input.hostingerTerm ?? DEFAULT_PURCHASE_TERM);
  const templateId = input.templateId ?? DEFAULT_TEMPLATE_ID;
  const dataCenterId = input.dataCenterId ?? DEFAULT_US_DATA_CENTER_ID;
  // FQDN required: Hostinger's purchase-embedded setup historically accepted
  // bare labels (`nc-<uuid12>`), but as of Jul 2026 it 422s with
  // "[VPS:2004] Wrong hostname FQDN format" exactly like the standalone
  // setup endpoint always did (see adopt.ts). Same `nc-<uuid12>.<domain>`
  // shape the adopt path uses.
  const hostname = input.hostname ?? defaultPurchaseHostname(input.businessId);
  const pollInterval = input.pollIntervalMs ?? 10_000;
  let readyTimeout = input.readyTimeoutMs ?? 25 * 60 * 1000;
  // The budget the caller asked for, before the lock wait subtracts from
  // it below. The poll floor compares the two: it bites only when an
  // adequate budget was eaten by the wait, not when the caller threaded
  // a short poll on purpose.
  const requestedReadyTimeoutMs = readyTimeout;

  // 1. Keypair, comment includes the businessId for later audit + rotation.
  const keypair = await generateKeypair(`newcoworker-${input.businessId}`);
  onProgress?.("keypair_generated", { fingerprint: keypair.fingerprintSha256 });

  // 2. Upload the public half. Name is businessId-scoped so a key rotation
  //    doesn't collide with the previous one in Hostinger's account panel.
  const keyName = `newcoworker-${input.businessId}-${Date.now().toString(36)}`;
  const publicKeyResource = await client.createPublicKey(keyName, keypair.publicKey.trim());
  onProgress?.("public_key_uploaded", {
    publicKeyId: publicKeyResource.id,
    keyName
  });

  // From here on the uploaded public key has no DB row yet: the row is
  // only written on success in step 7. Any failure below must revoke the
  // key Hostinger is holding, or the failed attempt leaves a live
  // credential behind with nothing pointing at it.
  try {
    // 3. Try to register a Hostinger post-install script (PIS) so cloud-init
    //    runs the bootstrap at first boot, saves the orchestrator from
    //    waiting on sshd to come up before kicking off install. The endpoint
    //    is famously gated for fresh accounts: `POST /post-install-scripts`
    //    returns `403 [VPS:2000] Unauthorized` until the account already
    //    owns at least one VPS (chicken-and-egg). That 403 is expected and
    //    NOT an error, we degrade to "no script attached" and the
    //    orchestrator's SSH-bootstrap path runs the same content over SSH
    //    after the VPS reaches `running`. Both paths converge to the same
    //    final state because the script is idempotent.
    //
    //    Timeouts / network failures (`status: 0` on HostingerApiError) get
    //    ONE retry and then the same degrade: the Jul 8 2026 Truly Insurance
    //    signup died at 5% because Hostinger's API spent minutes answering
    //    normally sub-second calls and this attach, an optimization with a
    //    guaranteed SSH fallback, timed out and was treated as fatal. A
    //    retry covers blips; the degrade covers sustained slowness. The
    //    attach POST only creates a script resource (no money moves), so a
    //    retry after an ambiguous timeout is safe, worst case is a
    //    duplicate timestamped resource in the panel. Every OTHER status
    //    (402/422/5xx…) still throws: those fire before the purchase and
    //    usually indicate an account/token problem the operator must see.
    //
    //    The script we register EMBEDS the public key minted in step 1 as an
    //    authorized_keys write, which is the only deterministic way to get a
    //    key onto the box (see step 4). So a degrade here is no longer a pure
    //    optimisation loss: it drops us back onto `public_key_ids`, which
    //    Hostinger honours only sometimes. It is still not fatal (the account
    //    that 403s owns no VPS, so there is nothing to migrate and nothing to
    //    lose), but it is now logged as the key-attach risk it actually is.
    let postInstallScriptId: number | null = null;
    if (input.buildPostInstallScript) {
      const postInstallScript = input.buildPostInstallScript(keypair.publicKey);
      const scriptName =
        input.postInstallScriptName ??
        `newcoworker-${input.businessId}-${Date.now().toString(36)}`;
      let attempt = 0;
      for (;;) {
        attempt += 1;
        try {
          const created: PostInstallScript = await client.createPostInstallScript(
            scriptName,
            postInstallScript
          );
          postInstallScriptId = created.id;
          onProgress?.("post_install_script_registered", {
            postInstallScriptId,
            scriptName
          });
          break;
        } catch (err) {
          const status = errStatus(err);
          if (status === 403) {
            // Expected on brand-new accounts. Log + continue; SSH-bootstrap
            // will pick up the slack downstream. The account that gets this
            // 403 owns no VPS, so it is by definition a first-ever provision:
            // there is no tenant to strand and nothing to migrate off.
            logger.warn(
              "Hostinger post-install-scripts attach skipped (account not yet eligible, falling back to SSH-bootstrap); " +
                "SSH access now depends on setup.public_key_ids, which Hostinger honours only sometimes",
              {
                businessId: input.businessId,
                scriptName,
                status,
                keyAttachPath: "public_key_ids_only"
              }
            );
            break;
          }
          if (status === 0) {
            // Timeout or network failure. Retry once, then degrade to
            // "no script attached", the SSH-bootstrap phase produces the
            // same end state, so a slow Hostinger API must never kill the
            // provision here.
            if (attempt < 2) {
              logger.warn("Hostinger post-install-scripts attach timed out, retrying once", {
                businessId: input.businessId,
                scriptName,
                attempt
              });
              continue;
            }
            logger.warn(
              "Hostinger post-install-scripts attach timed out twice, skipping (falling back to SSH-bootstrap); " +
                "SSH access now depends on setup.public_key_ids, which Hostinger honours only sometimes",
              {
                businessId: input.businessId,
                scriptName,
                error: errToMessage(err),
                keyAttachPath: "public_key_ids_only"
              }
            );
            break;
          }
          throw err;
        }
      }
    }

    // 4. Purchase the VPS. `post_install_script_id` is included only when step
    //    3 succeeded; on fallback we let the orchestrator do the bootstrap
    //    over SSH.
    //
    //    `public_key_ids` is sent but MUST NOT be trusted as the key-attach
    //    path. Hostinger drops it silently, and it does so on the
    //    purchase-embedded setup too, not just the standalone
    //    setup/recreate/attach endpoints #359 already worked around. Proof:
    //    Scar Fairy's term-renewal migration on 2026-08-29 bought VM 1939337
    //    with `public_key_ids: [568047]`, Hostinger returned success, the box
    //    came up running on the right template, and the key was never in
    //    root's authorized_keys, verified by hand hours later, long past any
    //    cloud-init race. The provision died at 17% on
    //    "All configured authentication methods failed" holding a paid box it
    //    could not log into.
    //
    //    That went unnoticed for months because the purchase reply parser was
    //    broken (#1696): every purchase threw, every box the fleet owned came
    //    in through the adopt/reconcile path instead, and THAT path has
    //    embedded the key in the post-install script since #359. VM 1939337
    //    was the first box in the fleet's history to complete a clean
    //    purchase, and therefore the first to actually rely on
    //    `public_key_ids`. It failed on first contact.
    //
    //    So the deterministic attach is the authorized_keys write inside the
    //    post-install script (step 3). `public_key_ids` stays in the payload
    //    as the free second chance when Hostinger does honour it.
    const setup: VpsSetupRequest = {
      data_center_id: dataCenterId,
      template_id: templateId,
      hostname,
      public_key_ids: [publicKeyResource.id],
      ...(postInstallScriptId !== null
        ? { post_install_script_id: postInstallScriptId }
        : {}),
      // Malware scanner is set up via its own endpoint below rather than the
      // setup payload's `install_monarx` flag, the dedicated endpoint returns
      // an Action we can track, whereas setup-embedded install is fire-and-forget.
      install_monarx: false
    };
    const purchaseReq: VpsPurchaseRequest = {
      item_id: itemId,
      setup,
      ...(input.paymentMethodId !== undefined ? { payment_method_id: input.paymentMethodId } : {}),
      /* c8 ignore next -- empty-coupons branch is trivial guard */
      ...(input.coupons && input.coupons.length > 0 ? { coupons: input.coupons } : {})
    };
    // Serialize purchases at the account level before anything that can
    // charge. Two concurrent purchases can each attribute the same fresh
    // box to themselves: the pending-order poll matches an unbuilt box by
    // plan + creation window, and nothing in that window says whose
    // purchase created it. The lock is held until this purchase's VM is
    // identified (the response VM, or the polled one), then released in
    // the finally below; the guard + ceiling are the second line of
    // defence, not a replacement. A second purchaser waits a bounded time
    // and then yields (no charge, no reconcile) so the resumable flow
    // retries.
    //
    // The lock wait runs before the purchase and the ready poll, so it is
    // part of the caller's ready budget: a 5-minute wait plus a full poll
    // would otherwise blow the remaining budget the caller threaded in.
    // Subtract the time actually spent waiting so lock wait plus poll
    // never exceeds readyTimeoutMs.
    const lockWaitStartedAtMs = now();
    const purchaseLockHandle = await acquirePurchaseLockWithWait(deps.purchaseLock, {
      businessId: input.businessId,
      waitMs: deps.purchaseLockWaitMs ?? PURCHASE_LOCK_WAIT_MS,
      retryMs: pollInterval,
      ttlMs: PURCHASE_LOCK_TTL_MS,
      sleep,
      now
    });
    if (!purchaseLockHandle) {
      throw new HostingerPurchaseLockYieldError(
        input.businessId,
        deps.purchaseLockWaitMs ?? PURCHASE_LOCK_WAIT_MS
      );
    }
    // Stamp the claim time the moment the lock is held: the lease starts
    // at the claim, and the pending-order poll's heartbeat bound anchors
    // here, not at the poll start. The gap between the claim and the poll
    // covers the preconditions plus the purchase POST (up to a 180s
    // timeout), and anchoring at the poll start would let the poll run
    // past the lease on a 30 min TTL.
    const purchaseLockClaimedAtMs = now();
    readyTimeout = Math.max(0, readyTimeout - (now() - lockWaitStartedAtMs));
    // Everything below throws BEFORE the charge. Hostinger's purchase endpoint
    // both charges and provisions in one call, offers no idempotency key, and
    // has repeatedly errored while still creating the VM, so the only cheap
    // failures are the ones we detect on this side of it. Same contract the
    // post-install-script step already holds: no money moves on a throw here.
    let order: VirtualMachineOrder;
    let vm: VirtualMachine;
    // The box this purchase identified (response VM on the completed
    // path, polled VM on the payment_initiated path). The release below
    // waits until it is older than the next buyer's skew window, so a
    // buyer that claims right after this release can never match it as
    // its own unbuilt box.
    let identifiedVm: VirtualMachine | null = null;
    // True once the purchase POST has started. A throw after this point
    // may still have created the box, so the finally below holds the
    // lock when the POST itself threw ambiguously.
    let purchaseStarted = false;
    // The error the purchase POST itself threw, if any. Failures from
    // later steps (a poll timeout, a lost lease) leave this null, so they
    // release as before: the POST returned, the box is known, and the
    // reconciler can find it.
    let purchasePostError: unknown = null;
    // True when the purchase_pending write threw after a payment_initiated
    // order: the charge landed and a fresh, still-unbuilt box exists, but
    // no pending row was recorded, so the guard cannot trip. The finally
    // below holds the lock, same as the ambiguous POST hold.
    let pendingWriteFailed = false;
    // The error the purchase_pending write threw, for the hold warning.
    let pendingWriteError: unknown = null;
    // True only when the VM below came from the pending-order poll: a
    // completed purchase's response VM had its embedded setup applied by
    // Hostinger, so it must never get a second /setup even when the
    // response omits the hostname. Only a polled payment_initiated VM
    // can be unbuilt (KYP: created with the default hostname, no setup).
    let polledForPendingVm = false;
    try {
      // Floor: never start a purchase the poll cannot finish. When the
      // caller budgeted at least the minimum poll window but the lock
      // wait ate it, the POST would charge and the poll would time out,
      // leaving a paid box to the reconciler. Yield instead: the finally
      // below releases the lock (no POST ran, so nothing holds it), no
      // charge is made, and the next tick retries with a fresh chunk
      // budget. The floor applies only when the caller budgeted at least
      // the minimum: a caller that explicitly threads a shorter poll
      // opted into it, and no production caller ever threads less than
      // the 5-minute deploy floor.
      if (
        requestedReadyTimeoutMs >= MIN_POST_PURCHASE_POLL_MS &&
        readyTimeout < MIN_POST_PURCHASE_POLL_MS
      ) {
        throw new HostingerPurchaseLockYieldError(
          input.businessId,
          now() - lockWaitStartedAtMs
        );
      }
      await assertPurchasePreconditions(client, {
        itemId,
        hostname,
        // Same value the purchase payload carries: undefined in production, which
        // means Hostinger bills the account default and that is what gets checked.
        paymentMethodId: input.paymentMethodId
      });

      onProgress?.("purchase_initiated", {
        itemId,
        hostname,
        dataCenterId,
        templateId,
        postInstallScriptId
      });

      // Stamp the purchase start BEFORE the charge: the pending poll only
      // accepts a VM created at/after this moment (5s clock-skew slack), so
      // the tenant's live box and any box from an earlier failed attempt,
      // both of which wear the same fixed hostname, can never be mistaken
      // for this order's VM.
      const purchaseStartedAtMs = now();
      // The client validates the response shape and throws a HostingerApiError
      // carrying the raw body when it cannot find a VM, so there is exactly one
      // place that knows what a purchase reply looks like.
      purchaseStarted = true;
      try {
        order = await client.purchaseVirtualMachine(purchaseReq);
      } catch (err) {
        // Stash the POST failure for the finally below, then rethrow: a
        // throw here may still have created the box, and the finally
        // decides from it whether the lock may release.
        purchasePostError = err;
        throw err;
      }
      vm = order.virtualMachines[0];
      identifiedVm = vm;
      if (order.status === "payment_initiated") {
      // The charge landed but payment has not settled yet, so Hostinger
      // returned an order with no VM. Emit purchase_pending the moment
      // this reply lands, BEFORE the inventory read below: a failing
      // read or a multiple-match must still leave a pending row behind,
      // or the next retry would buy again instead of refusing.
      const pendingEmittedAtMs = now();
      // Await the write before polling: the 24 hour no-second-purchase
      // block lives on this row, and a poll that runs without it leaves a
      // later failure with no row behind, so the next retry buys again.
      // Fail closed when the write errors.
      try {
        await onProgress?.("purchase_pending", {
          orderId: order.orderId,
          hostname,
          elapsedMs: 0,
          // The order's start, stamped on every pending emit so the
          // no-second-purchase refusal and the stale-match cutoff can read
          // the FIRST pending time back (the poll re-emits every minute).
          purchaseStartedAt: new Date(purchaseStartedAtMs).toISOString()
        });
      } catch (err) {
        // Flag the failure before throwing: the charge landed and a fresh,
        // still-unbuilt box exists, but no pending row was recorded, so
        // the finally below holds the lock instead of releasing it.
        pendingWriteFailed = true;
        pendingWriteError = err;
        throw new Error(
          `cannot record the pending Hostinger order for ${input.businessId}: ` +
            `purchase_pending write failed (${errToMessage(err)}); refusing to poll without the 24 hour block`
        );
      }
      // Poll until the VM appears under the hostname we bought it with;
      // the billing subscription id is resolved in step 7 from the VM or
      // a billing-list lookup, as on the completed path. The poll throws
      // a HostingerApiError at the purchase endpoint on timeout, so the
      // orchestrator's fail-but-charge reconciler goes and finds the box
      // by hostname instead of abandoning a paid order.
      //
      // Any VM id already in vps_inventory belongs to a previous order.
      // Read the exclusion set now (fail closed: a poll that cannot tell
      // this order's VM apart from the tenant's live box must not guess).
      const listInventory = deps.db?.listVpsInventory;
      let inventoryVmIds = new Set<number>();
      if (listInventory) {
        try {
          inventoryVmIds = new Set((await listInventory()).map((row) => row.vm_id));
        } catch (err) {
          throw new Error(
            `cannot verify the pending Hostinger order for ${input.businessId}: ` +
              `vps_inventory read failed (${errToMessage(err)}); refusing to guess which VM this order created`
          );
        }
      }
      vm = await waitForPendingOrderVm({
        client,
        businessId: input.businessId,
        hostname,
        orderId: order.orderId,
        orderSubscriptionId:
          typeof order.subscriptionId === "string" ? order.subscriptionId : null,
        pollInterval,
        timeoutMs: readyTimeout,
        sleep,
        onProgress,
        purchaseStartedAtMs,
        inventoryVmIds,
        expectedPlan: vpsSize,
        now,
        lastProgressAtMs: pendingEmittedAtMs,
        purchaseLockHandle,
        lockClaimedAtMs: purchaseLockClaimedAtMs,
        listUnresolvedPurchases: deps.listUnresolvedPurchases
      });
      polledForPendingVm = true;
      identifiedVm = vm;
    }
    } finally {
      // Serialize the release past the 5s clock-skew window. The next
      // buyer's unbuilt window starts at its own purchaseStartedAt minus
      // 5s of slack, so if this box was created less than 5s ago, the
      // next buyer could claim and stamp its start within 5s of this
      // box's created_at, see this still-unbuilt box as its only
      // candidate, and run /setup with its own hostname and key on this
      // box before this purchase's /setup takes effect. Wait until
      // created_at + 5s + 1ms before releasing: normally zero, since the
      // box is already older. A wait failure never masks the outcome.
      if (identifiedVm) {
        const createdAtMs = Date.parse(identifiedVm.created_at ?? "");
        if (Number.isFinite(createdAtMs)) {
          const skewWaitMs = createdAtMs + 5_000 + 1 - now();
          if (skewWaitMs > 0) {
            // Cap the wait: a created_at ahead of our clock would
            // otherwise sleep inside the lock with no heartbeat. Log when
            // the cap applies, then release anyway.
            const cappedSkewWaitMs = Math.min(skewWaitMs, MAX_SKEW_WAIT_MS);
            if (cappedSkewWaitMs < skewWaitMs) {
              logger.warn(
                "provisionVps: skew wait before purchase lock release capped at 15s; releasing anyway",
                {
                  businessId: input.businessId,
                  /* c8 ignore next -- created_at always parsed when the cap applies, so the ?? null fallback here is unreachable; it exists only to satisfy the optional type */
                  createdAt: identifiedVm.created_at ?? null,
                  skewWaitMs
                }
              );
            }
            try {
              await sleep(cappedSkewWaitMs);
            } catch (waitErr) {
              logger.warn(
                "provisionVps: skew wait before purchase lock release failed; releasing anyway",
                {
                  businessId: input.businessId,
                  error: errToMessage(waitErr)
                }
              );
            }
          }
        }
      }
      // A purchase POST that threw ambiguously may still have created the
      // box, and with no identified VM there is nothing else stopping
      // the next buyer from matching the still-unbuilt box and running
      // /setup on it. Hold the lock on purpose and let the lease expire
      // (30 min TTL at most); the orchestrator's fail-but-charge
      // reconciler still runs unchanged. A plain 4xx rejection created
      // no box, so it releases at once. Only the POST's own throw holds:
      // once the POST returned, the box is known (a purchase_pending row
      // exists when a progress hook is present, and the reconciler can
      // find it either way), so a later failure such as a poll timeout
      // or a lost lease releases as before.
      const holdLockOnAmbiguousPost =
        purchaseStarted &&
        purchasePostError !== null &&
        !isDefiniteNonCreationFailure(purchasePostError);
      // A failed pending write leaves a paid, fresh, still-unbuilt box
      // with no purchase_pending row behind, so the guard cannot trip
      // and the next buyer could match it and run /setup on it. Hold
      // the lock on purpose, same as the ambiguous POST hold. Poll
      // timeouts and lost leases still release: by then the box is older
      // than 5s, so another buyer's freshness check already excludes it.
      const holdLockOnPendingWriteFailure = pendingWriteFailed;
      if (holdLockOnAmbiguousPost || holdLockOnPendingWriteFailure) {
        logger.warn(
          holdLockOnPendingWriteFailure
            ? "provisionVps: purchase_pending write failed after a payment_initiated order; holding the purchase lock until the lease expires so no other buyer can adopt the still-unbuilt box"
            : "provisionVps: purchase POST failed ambiguously; holding the purchase lock until the lease expires so no other buyer can adopt a box the POST may have created",
          {
            businessId: input.businessId,
            error: errToMessage(
              holdLockOnPendingWriteFailure ? pendingWriteError : purchasePostError
            )
          }
        );
      } else {
        // The VM is identified (or the attempt failed closed): release the
        // lock so the next purchaser can buy. A failed release must never
        // mask the outcome; the TTL reclaims a leaked lease. The handle is
        // always held here: the lock is required, and a failed claim throws
        // before the try.
        try {
          await purchaseLockHandle.release();
        } catch (releaseErr) {
          logger.warn("provisionVps: purchase lock release failed; the TTL will reclaim it", {
            businessId: input.businessId,
            error: errToMessage(releaseErr)
          });
        }
      }
    }
    onProgress?.("purchase_completed", {
      virtualMachineId: vm.id,
      orderId: order.orderId
    });

    // From here the account is already paying for VM `vm.id`, so no failure may
    // leave quietly: everything below runs inside `postPurchase`, which retags
    // any throw as a PostPurchaseProvisionError carrying the id. That is what
    // lets the orchestrator's fail-but-charge reconciler adopt the box instead
    // of abandoning it, a window it could not see when it keyed only on a
    // failure of the purchase CALL.
    return await postPurchase(vm.id, async () => {
    // KYP: a payment_initiated order's VM is created with Hostinger's
    // default hostname and NO setup, so waiting for `running` would spin
    // until the ready timeout on a box that will never boot itself. Run
    // the same setup payload the purchase carried the moment the poll
    // matches such a box, then wait for it as usual. A box already
    // wearing our hostname had its setup applied by Hostinger and is
    // left alone, as is any VM from a completed purchase response.
    // Inside postPurchase so a setup failure is retagged
    // with the VM id and the reconciler can adopt the paid box.
    if (polledForPendingVm && isUnbuiltHostingerVm(vm)) {
      logger.warn("pending-order VM never had setup run; running /setup now", {
        businessId: input.businessId,
        virtualMachineId: vm.id,
        hostname: vm.hostname ?? null
      });
      await client.setupVirtualMachine(vm.id, setup);
    }
    // 5. Poll for `running` + public IPv4. Hostinger's API returns the VPS
    //    immediately in `initial`/`installing`; we don't get an SSH-ready IP
    //    until it flips to `running`.
    const ready = await waitForVpsReady(client, vm.id, {
      pollInterval,
      readyTimeout,
      sleep,
      onProgress,
      now
    });
    const publicIp = firstIpv4(ready);
    /* c8 ignore next 3 -- waitForVpsReady already enforces firstIpv4; guard is defensive */
    if (!publicIp) {
      throw new Error(`VPS ${vm.id} is running but has no public IPv4`);
    }
    onProgress?.("vps_running", { virtualMachineId: vm.id, publicIp });

    // 6. Install Monarx. We don't await the action to SUCCESS because Monarx
    //    install can take up to 60 minutes per Hostinger's docs; the API call
    //    itself is synchronous (returns an Action id), which is all we need.
    //    installMonarxWithRetry rides out the [VPS:2047] unfinished-actions
    //    lock Hostinger returns while the create action is still settling.
    try {
      await installMonarxWithRetry(client, vm.id, sleep);
      onProgress?.("monarx_installed", { virtualMachineId: vm.id });
    } catch (err) {
      // Non-fatal: Monarx is defense-in-depth, not a gate. Log and continue,
      // ops can retry via POST /api/vps/v1/virtual-machines/{id}/monarx.
      logger.warn("Monarx install failed; continuing without malware scanner", {
        businessId: input.businessId,
        virtualMachineId: vm.id,
        error: errToMessage(err)
      });
    }

    // 7. Persist the keypair so the orchestrator (and later redeploys) can
    //    SSH in. This is the last step, if anything above fails we never
    //    write a key to a VPS that doesn't exist.
    const sshKey = await dbInsert({
      business_id: input.businessId,
      hostinger_vps_id: String(vm.id),
      hostinger_public_key_id: publicKeyResource.id,
      public_key: keypair.publicKey,
      private_key_pem: keypair.privateKeyPem,
      fingerprint_sha256: keypair.fingerprintSha256,
      ssh_username: "root"
    });
    onProgress?.("ssh_key_persisted", { sshKeyId: sshKey.id });

    // Billing subscription id, first source that has one: the ready
    // poll's VM detail (the list VM from the purchase response can lack
    // it while the detail carries it), then the purchase response's VM,
    // then the order itself. If all three are empty we fall back to a
    // subscriptions-list lookup below so the lifecycle engine always has
    // a billing id to cancel.
    const readySubscriptionId =
      typeof ready.subscription_id === "string" ? ready.subscription_id : null;
    const vmSubscriptionId =
      typeof vm.subscription_id === "string" ? vm.subscription_id : null;
    const orderSubscriptionId =
      typeof order.subscriptionId === "string" ? order.subscriptionId : null;
    let hostingerBillingSubscriptionId =
      readySubscriptionId ?? vmSubscriptionId ?? orderSubscriptionId;
    if (!hostingerBillingSubscriptionId) {
      try {
        const subs = await client.listBillingSubscriptions();
        const match = subs.find((s) => s.resource_id === String(vm.id));
        if (match?.id) hostingerBillingSubscriptionId = match.id;
      } catch (err) {
        logger.warn("Hostinger listBillingSubscriptions lookup failed", {
          businessId: input.businessId,
          virtualMachineId: vm.id,
          error: errToMessage(err)
        });
      }
    }

    return {
      virtualMachineId: vm.id,
      publicIp,
      sshUsername: "root",
      sshKey,
      publicKeyId: publicKeyResource.id,
      postInstallScriptId,
      hostingerBillingSubscriptionId
    };
    });
  } catch (err) {
    try {
      await client.deletePublicKey(publicKeyResource.id);
    } catch (deleteErr) {
      // Best-effort: a failed revoke must never mask the failure that
      // is the reason the caller is here.
      logger.warn("provisionVps: failed to revoke the uploaded public key after failure", {
        businessId: input.businessId,
        publicKeyId: publicKeyResource.id,
        error: errToMessage(deleteErr)
      });
    }
    throw err;
  }
}

/**
 * Default post-install / SSH-bootstrap script.
 *
 * The same content runs in two places:
 *   1. As Hostinger's first-boot hook (when {@link provisionVpsForBusiness}
 *      successfully attaches it via `POST /api/vps/v1/post-install-scripts`).
 *   2. As an orchestrator-side SSH exec (fallback when the PIS attach 403'd
 *      on a brand-new account), see `runOrchestrator` in
 *      `src/lib/provisioning/orchestrate.ts`.
 *
 * Both invocations converge to the same end state because the script is
 * idempotent: it stages git+curl, uses the repo the orchestrator already extracted (an explicit repoUrl is cloned anonymously), installs deploy-client.sh
 * to /opt/, and then *delegates the heavy lifting to the FULL
 * `vps/scripts/bootstrap.sh`* in the repo. Keeping the heavy bootstrap in a
 * tracked file (rather than inlining it here) means changes to system
 * hardening / Ollama / Rowboat / cloudflared install land on every new VPS
 * via a normal commit, with no one-off post-install-script churn in
 * Hostinger's API.
 *
 * Hostinger's post-install-script payload is capped at 48KB so this MUST
 * stay slim, bootstrap.sh on the cloned repo is unbounded.
 */

/** Filesystem path of the staged platform repo on a tenant box. */
export const VPS_REPO_PATH = "/opt/newcoworker-repo"; // pragma: allowlist secret
/** One-shot bootstrap script. The SSH command removes it after bash. */
export const VPS_BOOTSTRAP_SCRIPT_PATH = "/tmp/newcoworker-bootstrap.sh"; // pragma: allowlist secret
/**
 * Set only on the orchestrator SSH pass. Hostinger's first-boot hook leaves
 * it unset and exits before apt when the tree is not there yet.
 */
export const REPO_REQUIRED_ENV = "NEWCOWORKER_REPO_REQUIRED"; // pragma: allowlist secret
const BOOT_LOG_TAG = "[newcoworker]"; // pragma: allowlist secret
export function buildDefaultPostInstallScript(opts?: {
  repoUrl?: string;
  repoRef?: string;
  /**
   * Entitlement tier passed through to the full bootstrap (`TIER=…` env).
   * Drives entitlement-side deploy behavior (e.g. the aiflow-render gate in
   * deploy-client.sh). Defaults to `standard`.
   */
  tier?: "starter" | "standard";
  /**
   * Hardware size passed through as `VPS_SIZE=…`. Drives ZRAM, Ollama
   * tuning/model, and which Rowboat compose profile to render. Defaults to
   * the tier's new-provision default via `resolveVpsSize`
   * (`DEFAULT_TIER_VPS_SIZE`: starter→kvm1, standard→kvm2). A KVM2
   * host MUST get `kvm2` or ZRAM swap won't be configured and Ollama will
   * crash-loop with the wrong parallelism settings.
   */
  vpsSize?: VpsSize | null;
  /**
   * When set, the script writes this OpenSSH public key into
   * `/root/.ssh/authorized_keys` before anything else. This is the
   * DETERMINISTIC key-attach path on EVERY flow, purchase included:
   * Hostinger silently drops `public_key_ids` on some VMs, and it does so
   * from every endpoint that accepts it. Standalone setup, recreate, and
   * attach were caught first (VM 1798267 during the KVM2 experiment and
   * VM 1806097 during the KVM1 Phase E smoke, Jul 2026, recreate reported
   * success twice and the key never landed), which is what #359 worked
   * around.
   *
   * The purchase-embedded setup was ASSUMED to be sound and documented
   * here as such, so this stayed opt-in and the purchase path never passed
   * it. That assumption was wrong: VM 1939337 (Scar Fairy, 2026-08-29) was
   * bought with `public_key_ids: [568047]`, came up clean, and never
   * carried the key. Treat an unset value on a purchase path as a bug.
   */
  authorizedSshPublicKey?: string | null;
}): string {
  // The platform repo is private. The script that lands on the box and in
  // Hostinger's post-install storage must not carry a GitHub token: that
  // copy is world-readable on the VM and kept by Hostinger. The orchestrator
  // downloads a tarball with the server-side token and extracts it over SSH
  // before this script runs. An explicit repoUrl is a public fork and stays
  // an anonymous clone.
  const repoUrl = opts?.repoUrl ?? null;
  const repoRef = opts?.repoRef ?? "main";
  const tier = opts?.tier ?? "standard";
  const vpsSize = resolveVpsSize(tier, opts?.vpsSize);
  const authorizedKey = opts?.authorizedSshPublicKey?.trim() || null;

  // Defense-in-depth: reject values that could break out of the bash string
  // even before single-quote escaping runs. `repoUrl` must be an http(s) URL;
  // `repoRef` must look like a git ref (no shell metachars, no spaces, no
  // leading `-` which would be interpreted as a git flag). This complements
  // the single-quote emission below, callers should never reach the script
  // generator with hostile input, but we belt-and-suspenders it because this
  // script runs as root on a fresh VPS.
  if (repoUrl !== null) assertSafeRepoUrl(repoUrl);
  assertSafeRepoRef(repoRef);
  assertSafeTier(tier);
  if (authorizedKey !== null) {
    assertSafeAuthorizedKey(authorizedKey);
  }
  // vpsSize needs no assert: `resolveVpsSize` whitelists to kvm1|kvm2|kvm4|kvm8
  // (any other input, including hostile strings, falls to the tier default).

  const privateRepoGuard = repoUrl
    ? ""
    : `
REPO_PATH="${VPS_REPO_PATH}"
# The tree is delivered by the orchestrator over SSH. Hostinger's first-boot
# hook runs this script before that delivery, with no credential available.
# Exit before apt so cloud-init can finish and SSH can connect. The SSH pass
# sets ${REPO_REQUIRED_ENV}=1, so a missing tree there is a hard failure.
if [[ ! -f "$REPO_PATH/vps/scripts/bootstrap.sh" ]]; then
  if [[ "\${${REPO_REQUIRED_ENV}:-}" == "1" ]]; then
    echo "${BOOT_LOG_TAG} FATAL: private repo was not staged before bootstrap"
    exit 1
  fi
  echo "${BOOT_LOG_TAG} repo not staged yet; the orchestrator delivers it over SSH"
  exit 0
fi
`;
  const forkClone = repoUrl
    ? `
REPO_URL=${bashSingleQuote(repoUrl)}
REPO_REF=${bashSingleQuote(repoRef)}
REPO_PATH="${VPS_REPO_PATH}"
mkdir -p "$(dirname "$REPO_PATH")"
if [[ -d "$REPO_PATH/.git" ]]; then
  git -C "$REPO_PATH" fetch --depth=1 origin "$REPO_REF" || true
  git -C "$REPO_PATH" checkout -B "$REPO_REF" "origin/$REPO_REF" || true
else
  git clone --depth=1 --branch "$REPO_REF" "$REPO_URL" "$REPO_PATH" || \\
    { echo "${BOOT_LOG_TAG} FATAL: repo clone failed, bootstrap cannot proceed"; exit 1; }
fi
`
    : "";

  return `#!/bin/bash
# newCoworker VPS bootstrap (slim loader).
#
# Runs as root via either:
#   * Hostinger's post-install-script hook on first boot, OR
#   * orchestrator SSH-bootstrap fallback on accounts that aren't yet
#     PIS-eligible (see src/lib/hostinger/provision.ts header).
#
# Both paths are idempotent: re-running this script is a no-op except for a
# \`bash bootstrap.sh\` (itself idempotent). An explicit fork URL also git-fetches.
set -euo pipefail
exec > >(tee -a /post_install.log) 2>&1
echo "[newcoworker] post_install start: $(date -Is)"
${
  authorizedKey !== null
    ? `
# Deterministic key attach: Hostinger's setup/recreate/attach endpoints all
# silently drop public_key_ids on some VMs, write the key ourselves, first
# thing, so SSH access never depends on their flaky attach.
mkdir -p /root/.ssh && chmod 700 /root/.ssh
grep -qF ${bashSingleQuote(authorizedKey)} /root/.ssh/authorized_keys 2>/dev/null || \\
  echo ${bashSingleQuote(authorizedKey)} >> /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
`
    : ""
}
${privateRepoGuard}
# Race protection for the dual-path bootstrap (Hostinger PIS + orchestrator
# SSH fallback). When PIS attaches successfully, Hostinger's cloud-init
# executes THIS script via its \`runcmd\` module during first-boot. We
# deliberately do NOT call \`cloud-init status --wait\` here:
#
#   * Under PIS: \`runcmd\` is part of cloud-init's stages. \`cloud-init
#     status --wait\` would block waiting for cloud-init to signal \`done\`,
#     but cloud-init can't reach \`done\` until \`runcmd\` (i.e. this
#     script) returns, a hard self-deadlock the \`|| true\` guard cannot
#     cover (it only catches non-zero exits, not infinite hangs).
#   * Under SSH: the orchestrator's \`buildBootstrapSshCommand\` already
#     prefixes \`cloud-init status --wait\` BEFORE invoking this script,
#     so first-boot is already complete by the time we get here. A second
#     wait would be redundant.
#
# Defence-in-depth instead: \`-o DPkg::Lock::Timeout=300\` tells apt to
# retry-with-backoff for up to 5 minutes when ANY other apt
# (cloud-init's apt module, unattended-upgrades, etc.) holds the lock,
# instead of bailing immediately under \`set -euo pipefail\`. Safe under
# both paths.
#
# DPkg::Lock::Timeout does NOT cover \`apt-get update\`'s
# /var/lib/apt/lists/lock on the apt shipped with our template (verified
# empirically Jul 2026: update bailed instantly while Hostinger's own
# maintenance \`apt\` held the lists lock). Explicitly wait for both apt
# lock files to free before invoking apt at all.
wait_for_apt() {
  local deadline=$((SECONDS + 300))
  while fuser /var/lib/apt/lists/lock /var/lib/dpkg/lock-frontend >/dev/null 2>&1; do
    if (( SECONDS >= deadline )); then
      echo "[newcoworker] apt lock still held after 300s, proceeding (apt will retry via DPkg::Lock::Timeout)"
      break
    fi
    sleep 5
  done
}

export DEBIAN_FRONTEND=noninteractive
wait_for_apt
apt-get -y -o DPkg::Lock::Timeout=300 update
wait_for_apt
apt-get -y -o DPkg::Lock::Timeout=300 install --no-install-recommends git curl ca-certificates

${forkClone}
# Install deploy-client.sh into /opt so the orchestrator's SSH exec finds it
# at a stable path. Done BEFORE running the full bootstrap so a partial
# bootstrap failure still leaves /opt/deploy-client.sh in place, letting
# operators retry deploy-client.sh independently.
if [[ -f "$REPO_PATH/vps/scripts/deploy-client.sh" ]]; then
  install -m 0755 "$REPO_PATH/vps/scripts/deploy-client.sh" /opt/deploy-client.sh
fi

# Hand off to the full bootstrap (system hardening, ZRAM, Docker, Ollama,
# Rowboat compose, cloudflared). \`TIER\` (entitlements) and \`VPS_SIZE\`
# (hardware: ZRAM, Ollama tuning, compose profile) are locked at
# script-generation time so a future bug in the orchestrator can't
# accidentally run a KVM 2 host with the KVM 8 hardware profile (which
# would OOM-kill it).
TIER=${bashSingleQuote(tier)} VPS_SIZE=${bashSingleQuote(vpsSize)} bash "$REPO_PATH/vps/scripts/bootstrap.sh"

echo "[newcoworker] post_install complete: $(date -Is)"
`;
}

/**
 * Wrap `value` in bash single quotes with correct escaping. Inside single
 * quotes bash performs zero interpolation, so the only character that needs
 * handling is the single quote itself, which we close, emit as an escaped
 * literal (`'\''`), and re-open.
 *
 * This is the canonical safe-shell-string pattern; see e.g. Python's
 * `shlex.quote` and Ruby's `Shellwords.escape`.
 */
function bashSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function assertSafeRepoUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`buildDefaultPostInstallScript: invalid repoUrl (not a URL): ${url}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `buildDefaultPostInstallScript: repoUrl must be http(s), got ${parsed.protocol}`
    );
  }
  // Extra safety net: reject any ASCII control or shell metachars even though
  // `bashSingleQuote` would already neutralise them. This turns silent-but-
  // quoted values into loud errors during script build.
  if (/[\s`$\\"';&|<>]/.test(url)) {
    throw new Error(
      `buildDefaultPostInstallScript: repoUrl contains disallowed characters`
    );
  }
}

function assertSafeAuthorizedKey(key: string): void {
  // Single-line OpenSSH public key: `<type> <base64> [comment]`. The value is
  // emitted through bashSingleQuote so shell injection is already neutralised;
  // this validator exists to catch garbage (multi-line PEM blocks, private
  // keys) before it lands in authorized_keys and silently breaks SSH.
  if (/[\r\n]/.test(key)) {
    throw new Error(
      "buildDefaultPostInstallScript: authorizedSshPublicKey must be a single line"
    );
  }
  if (!/^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/=]+( [^\s][^\r\n]*)?$/.test(key)) {
    throw new Error(
      "buildDefaultPostInstallScript: authorizedSshPublicKey is not a valid OpenSSH public key"
    );
  }
}

function assertSafeRepoRef(ref: string): void {
  // Git refs permit a wide range of chars, but for our own repo staging we
  // only ever pass branch/tag names. Restrict to the intersection that is
  // safe everywhere (also no leading `-` to avoid `git checkout -B -foo`
  // being interpreted as a flag).
  if (ref.length === 0 || ref.length > 255) {
    throw new Error("buildDefaultPostInstallScript: repoRef must be 1-255 chars");
  }
  if (ref.startsWith("-")) {
    throw new Error("buildDefaultPostInstallScript: repoRef must not start with '-'");
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(ref)) {
    throw new Error(
      `buildDefaultPostInstallScript: repoRef contains disallowed characters`
    );
  }
}

function assertSafeTier(tier: string): asserts tier is "starter" | "standard" {
  // Defense-in-depth: bootstrap.sh switches behavior on $TIER and the value
  // is interpolated into the slim loader's `TIER=…` env assignment. The
  // single-quote emitter neutralises shell metachars, but a bogus tier
  // string would still flow through to bootstrap.sh and silently mis-tier
  // the VPS (e.g. configuring ZRAM only when TIER=='starter'). Whitelist
  // the two values we support.
  if (tier !== "starter" && tier !== "standard") {
    throw new Error(
      `buildDefaultPostInstallScript: tier must be 'starter' or 'standard', got '${tier}'`
    );
  }
}

/**
 * Poll `listVirtualMachines` for the VM a pending (`payment_initiated`)
 * order creates, matching on the hostname the purchase request carried.
 * Hostinger materializes the VM after payment settles; until then the
 * purchase response carries no VM id, so there is nothing else to key on.
 * The hostname match is the same signature the fail-but-charge reconciler
 * uses, so a VM found here is the box this order paid for.
 *
 * A `payment_initiated` order ALSO matches an unbuilt VM: Hostinger
 * creates the box immediately with its default hostname
 * (`srvNNNNNNN.hstgr.cloud`) and does NOT run the purchase-embedded
 * setup (KYP, Nov 27 2026: VM 2206540 sat unbuilt for 25 minutes while
 * the poll waited for a purchase hostname that could never appear). An
 * unbuilt match needs every discriminator at once: fresh (created
 * at/after the purchase started), absent from `vps_inventory`, the
 * expected plan, still `initial` with no template and a default (or
 * unset) hostname, and the poll fails closed when the hostname and
 * unbuilt matches together number anything but exactly one. The caller
 * runs `/setup` on an unbuilt match before waiting for `running`.
 *
 * Emits `purchase_pending` progress at most once a minute so the job
 * heartbeat stays fresh through a long settle instead of going stale and
 * letting the stuck-job checker start a second run. On timeout throws a
 * `HostingerApiError` at the purchase endpoint: the charge has landed and
 * the orchestrator's reconciler keys on exactly that shape to go find the
 * box by hostname.
 */
/**
 * True when a list-VMs failure is transient: Hostinger 5xx, or a network
 * failure (the client surfaces those as HostingerApiError status 0). A 4xx
 * is a caller/token problem and fails immediately instead of burning the
 * whole poll window on a call that will never succeed.
 */
function isTransientListError(err: unknown): boolean {
  const status = errStatus(err);
  return status !== undefined && (status === 0 || status >= 500);
}

async function waitForPendingOrderVm(args: {
  client: HostingerClient;
  /** Business this purchase is for (guard read + lock logging). */
  businessId: string;
  hostname: string;
  orderId: string | null;
  /**
   * Billing subscription id from the purchase response, when Hostinger
   * returned one. Identifier first: when present, only a VM carrying
   * that same id can be this order's box. Null while payment is still
   * settling (the KYP shape), which is when the ceiling + guard carry
   * the safety instead.
   */
  orderSubscriptionId?: string | null;
  /**
   * Held purchase lock, required: the provisioner always claims it before
   * the purchase POST. Heartbeated every poll iteration; a false return
   * fails closed.
   */
  purchaseLockHandle: HostingerPurchaseLockHandle;
  /**
   * Wall-clock ms the purchase lock was claimed (stamped by the caller
   * the moment acquire returned). The heartbeat failure bound anchors
   * here: the lease starts at the claim, and the preconditions plus the
   * purchase POST run between the claim and this poll, so anchoring at
   * the poll start would let the poll run past the lease.
   */
  lockClaimedAtMs: number;
  /** Unresolved-purchase guard read; when absent no guard check runs. */
  listUnresolvedPurchases?: ListUnresolvedPurchases;
  pollInterval: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  onProgress?: (phase: ProvisioningPhase, detail: Record<string, unknown>) => void | Promise<unknown>;
  /**
   * Wall-clock ms of the purchase call. A VM counts only if its created_at
   * is no earlier than this minus 5s of clock-skew slack.
   */
  purchaseStartedAtMs: number;
  /** VM ids already recorded in vps_inventory; none of them is this order's VM. */
  inventoryVmIds?: Set<number>;
  /**
   * Hardware size this purchase bought. An unbuilt (default-hostname) VM
   * counts only when its plan normalizes to this size: without it a
   * concurrent same-second purchase for another business is
   * indistinguishable from this order's box. Required: the poll cannot
   * attribute an unbuilt box without the plan, and the only caller always
   * knows it.
   */
  expectedPlan: VpsSize;
  now?: () => number;
  /**
   * Wall-clock ms of an already-emitted purchase_pending beat (the
   * up-front emit in provisionVpsForBusiness). The poll's own beat must
   * not double-emit within the first minute.
   */
  lastProgressAtMs?: number;
}): Promise<VirtualMachine> {
  /* c8 ignore next -- unreachable default; provisionVpsForBusiness always passes now */
  const now = args.now ?? Date.now;
  const deadline = now() + args.timeoutMs;
  const earliestCreatedAtMs = args.purchaseStartedAtMs - 5_000;
  // Bound on tolerated heartbeat failures. A throwing renew is transient
  // only while the lease is provably still held: track the last
  // successful claim or renew, and once it is at least the TTL minus 2
  // min old, fail closed with the same "purchase lock lost" error as a
  // false heartbeat. Initialized at the claim time the caller stamped
  // (not the poll start: the preconditions plus the purchase POST run
  // between the two). The bound is inclusive, so a poll landing exactly
  // on it fails closed instead of running one tick past the lease. Without
  // the bound, preconditions plus the 180s purchase timeout plus the
  // 25 min poll can reach 30 min while the poll keeps trusting a dead
  // lease.
  let lastHeartbeatSuccessMs = args.lockClaimedAtMs;
  const purchaseLockLostError = () =>
    new HostingerApiError(
      "/api/vps/v1/virtual-machines",
      200,
      { order_id: args.orderId, hostname: args.hostname, status: "payment_initiated" },
      `Hostinger order for hostname ${args.hostname}: purchase lock lost while waiting for its VM: ` +
        "another purchaser may have claimed the lease. Reconcile before retrying."
    );
  /* c8 ignore next -- unreachable default; provisionVpsForBusiness always passes lastProgressAtMs */
  let lastProgressAt = args.lastProgressAtMs ?? 0;
  for (;;) {
    let vms: VirtualMachine[];
    try {
      vms = await args.client.listVirtualMachines();
    } catch (err) {
      // A transient list failure must not kill a settling order: ride it
      // out until the deadline, the same way the poll rides out a missing
      // VM. Anything else (4xx, auth) fails immediately.
      if (!isTransientListError(err)) throw err;
      logger.warn("pending-order poll: transient list-VMs error, riding it out until the deadline", {
        hostname: args.hostname,
        orderId: args.orderId,
        error: errToMessage(err)
      });
      vms = [];
    }
    // Heartbeat: the lock is what serializes identification. A false
    // return means the lease is gone (expired, or another purchaser
    // claimed it), so fail closed instead of attributing a box we can no
    // longer claim. A throwing heartbeat is transient only while the
    // last successful claim or renew is within the TTL bound: past it,
    // the lease may already have expired under us, so fail closed the
    // same way instead of polling on a dead lease.
    let held = true;
    try {
      held = await args.purchaseLockHandle.heartbeat();
      if (held) lastHeartbeatSuccessMs = now();
    } catch (heartbeatErr) {
      if (now() - lastHeartbeatSuccessMs >= PURCHASE_LOCK_TTL_MS - 2 * 60_000) {
        throw purchaseLockLostError();
      }
      logger.warn("pending-order poll: purchase lock heartbeat failed (transient); continuing under the TTL", {
        hostname: args.hostname,
        orderId: args.orderId,
        error: errToMessage(heartbeatErr)
      });
    }
    if (!held) {
      throw purchaseLockLostError();
    }
    // Guard: while another business has an unresolved purchase at the
    // same size, an unbuilt box cannot be proven ours, so unbuilt
    // attribution is skipped this tick (hostname candidates still count:
    // the hostname is ours by construction). The read fails closed: a
    // guard that cannot be read must not be assumed clear.
    let guardTripped = false;
    if (args.listUnresolvedPurchases) {
      let unresolved: UnresolvedPurchase[];
      try {
        unresolved = await args.listUnresolvedPurchases({
          vpsSize: args.expectedPlan,
          windowStartMs: args.purchaseStartedAtMs - PURCHASE_ATTRIBUTION_CEILING_MS,
          windowEndMs: args.purchaseStartedAtMs + PURCHASE_ATTRIBUTION_CEILING_MS,
          excludeBusinessId: args.businessId
        });
      } catch (guardErr) {
        throw new HostingerApiError(
          "/api/vps/v1/virtual-machines",
          200,
          { order_id: args.orderId, hostname: args.hostname, status: "payment_initiated" },
          `unresolved-purchase guard read failed for ${args.businessId}: ${errToMessage(guardErr)}; refusing to guess which VM this order created`
        );
      }
      guardTripped = unresolved.length > 0;
      if (guardTripped) {
        logger.warn("pending-order poll: another business has an unresolved purchase at the same size; skipping unbuilt attribution", {
          businessId: args.businessId,
          orderId: args.orderId,
          unresolvedBusinessIds: unresolved.map((u) => u.businessId)
        });
      }
    }
    // The hostname is fixed per business, so a hostname match alone proves
    // nothing: the tenant's live box and any box from an earlier failed
    // attempt wear it too. A VM is this order's only when it is fresh
    // (created at/after the purchase started, 5s skew slack), is absent
    // from vps_inventory, and is the ONLY such match. A VM with no usable
    // created_at cannot be proven fresh, so it never matches.
    const fresh = (vm: VirtualMachine): boolean => {
      if (args.inventoryVmIds?.has(vm.id)) return false;
      const createdAtMs = Date.parse(vm.created_at ?? "");
      if (!Number.isFinite(createdAtMs) || createdAtMs < earliestCreatedAtMs) return false;
      return true;
    };
    // Identifier first: when the order carries a subscription id, only a
    // VM carrying that same id can be this order's box. A VM that omits
    // the id (or carries another order's) is never attributed: the poll
    // times out and the reconciler finds the box by hostname instead.
    const hasOrderSubscriptionId =
      typeof args.orderSubscriptionId === "string" && args.orderSubscriptionId.length > 0;
    const matchesOrderSubscription = (vm: VirtualMachine): boolean =>
      hasOrderSubscriptionId && vm.subscription_id === args.orderSubscriptionId;
    const hostnameCandidates = vms.filter((vm) => {
      if (vm.hostname !== args.hostname) return false;
      if (!fresh(vm)) return false;
      if (hasOrderSubscriptionId && !matchesOrderSubscription(vm)) return false;
      return true;
    });
    // KYP: a payment_initiated order's VM wears Hostinger's default
    // hostname until /setup runs, so it never matches by hostname. Match
    // it as unbuilt instead: fresh, right plan, still initial with no
    // template and a default (or unset) hostname, so the caller can run
    // /setup on it immediately instead of burning the poll window.
    const unbuiltCandidates = guardTripped
      ? []
      : vms.filter((vm) => {
          if (!fresh(vm)) return false;
          if (!isUnbuiltHostingerVm(vm)) return false;
          if (normalizeHostingerPlanSlug(vm.plan) !== args.expectedPlan) return false;
          // Identifier first: when the order carries a subscription id,
          // only a VM carrying that same id can be this order's box, so
          // the ceiling never applies. Without the identifier, the
          // ceiling bounds attribution to the window a Hostinger VM
          // actually appears in (17-46s after the POST on all 11 buys;
          // 10 min ceiling).
          if (hasOrderSubscriptionId) return matchesOrderSubscription(vm);
          /* c8 ignore next -- fresh() above already proved created_at parses
             (it returns false on an unparseable date), so the ?? "" fallback
             here is unreachable; it exists only to satisfy the optional type. */
          const createdAtMs = Date.parse(vm.created_at ?? "");
          return (
            Number.isFinite(createdAtMs) &&
            createdAtMs <= args.purchaseStartedAtMs + PURCHASE_ATTRIBUTION_CEILING_MS
          );
        });
    const candidates = [...hostnameCandidates, ...unbuiltCandidates];
    if (candidates.length > 1) {
      // Tag it as a HostingerApiError at the purchase endpoint, like the
      // poll timeout: the charge landed, so the orchestrator's
      // fail-but-charge reconciler must go find the box by hostname
      // instead of abandoning a paid order.
      throw new HostingerApiError(
        "/api/vps/v1/virtual-machines",
        200,
        { order_id: args.orderId, hostname: args.hostname, status: "payment_initiated" },
        `refusing to guess which VM the pending Hostinger order ${args.orderId ?? "unknown"} created for hostname ${args.hostname}: ` +
          `${candidates.length} fresh VMs match (ids ${candidates.map((vm) => vm.id).join(", ")}). Reconcile before retrying.`
      );
    }
    if (candidates.length === 1) return candidates[0] as VirtualMachine;
    const nowMs = now();
    if (nowMs - lastProgressAt >= 60_000) {
      lastProgressAt = nowMs;
      args.onProgress?.("purchase_pending", {
        orderId: args.orderId,
        hostname: args.hostname,
        elapsedMs: args.timeoutMs - (deadline - nowMs),
        // Same order start as the up-front emit: every re-emit carries
        // it so the latest row still names the order's first pending time.
        purchaseStartedAt: new Date(args.purchaseStartedAtMs).toISOString()
      });
    }
    if (nowMs >= deadline) {
      throw new HostingerApiError(
        "/api/vps/v1/virtual-machines",
        200,
        { order_id: args.orderId, hostname: args.hostname, status: "payment_initiated" },
        `Hostinger order for hostname ${args.hostname} is still payment_initiated after ` +
          `${args.timeoutMs}ms: no VM appeared. ` +
          "The charge may still have gone through; reconcile before retrying."
      );
    }
    await args.sleep(args.pollInterval);
  }
}

async function waitForVpsReady(
  client: HostingerClient,
  virtualMachineId: number,
  opts: {
    pollInterval: number;
    readyTimeout: number;
    sleep: (ms: number) => Promise<void>;
    onProgress?: (phase: ProvisioningPhase, detail: Record<string, unknown>) => void | Promise<unknown>;
    now?: () => number;
  }
): Promise<VirtualMachine> {
  /* c8 ignore next -- unreachable default; provisionVpsForBusiness always passes now */
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + opts.readyTimeout;
  // The happy path is initial → installing → running. Anything that lands
  // in `error`, `stopped`, or `suspended` during first-boot is a terminal
  // failure from the orchestrator's perspective:
  //   - error:     Hostinger reports the provision itself failed.
  //   - stopped:   the VPS reached a `stopped` state mid-provision (billing
  //                decline, ToS hold, or the user shut it down through
  //                hPanel). It won't transition to `running` without an
  //                out-of-band action.
  //   - suspended: Hostinger put the account into review. Same deal.
  // Fail fast instead of burning the full `readyTimeout` window (default 25
  // min) polling a VPS that will never become SSH-ready.
  const terminalStates = new Set(["error", "stopped", "suspended"]);
  // The heartbeat starts only after a minute of waiting, so a fast build
  // never emits, and then beats at most once a minute: a 20 minute build
  // produces a heartbeat at least every 10 minutes, so the stuck-job
  // checker (10 min) can never claim a live wait and start a second run.
  let lastProgressAt = startedAt;
  while (now() < deadline) {
    const vm = await client.getVirtualMachine(virtualMachineId);
    if (vm.state === "running" && firstIpv4(vm)) return vm;
    if (terminalStates.has(vm.state)) {
      throw new Error(`VPS ${virtualMachineId} is in state=${vm.state}`);
    }
    const nowMs = now();
    if (nowMs - lastProgressAt >= 60_000) {
      lastProgressAt = nowMs;
      opts.onProgress?.("vps_waiting_ready", {
        virtualMachineId,
        state: vm.state,
        elapsedMs: nowMs - startedAt
      });
    }
    await opts.sleep(opts.pollInterval);
  }
  throw new Error(
    `VPS ${virtualMachineId} not running after ${opts.readyTimeout}ms (polling every ${opts.pollInterval}ms)`
  );
}

function firstIpv4(vm: VirtualMachine): string | undefined {
  if (!vm.ipv4 || !Array.isArray(vm.ipv4) || vm.ipv4.length === 0) return undefined;
  return vm.ipv4[0]?.address;
}

/**
 * Thrown when provisioning fails AFTER Hostinger created and charged for the
 * VM: the ready-poll, the IPv4 guard, or the `vps_ssh_keys` write.
 *
 * Everything before the purchase is free to fail; from the moment
 * `purchaseVirtualMachine` returns, a bare throw abandons a box the account is
 * already paying for. The orchestrator's fail-but-charge reconciler used to
 * key ONLY on a failure of the purchase call itself, so this whole window was
 * invisible to it: the box existed, was paid for, and nothing went looking.
 *
 * Carrying the VM id makes the recovery exact rather than inferred. The
 * reconciler can find a box by hostname and age, but Hostinger has already
 * told us which box this is, so there is nothing to guess.
 */
class PostPurchaseProvisionError extends Error {
  readonly virtualMachineId: number;

  constructor(virtualMachineId: number, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `Provisioning failed after Hostinger created VM ${virtualMachineId}, ` +
        `so the charge has already landed: ${detail}`,
      { cause }
    );
    this.name = "PostPurchaseProvisionError";
    this.virtualMachineId = virtualMachineId;
  }
}

/**
 * Run the steps that follow a successful purchase, retagging any failure with
 * the VM the account is now paying for.
 *
 * A PostPurchaseProvisionError that reaches here again is passed through
 * rather than double-wrapped, so the message stays readable and the id stays
 * the first one recorded.
 */
async function postPurchase<T>(virtualMachineId: number, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    /* c8 ignore next -- defensive: nothing inside `run` throws this today */
    if (err instanceof PostPurchaseProvisionError) throw err;
    throw new PostPurchaseProvisionError(virtualMachineId, err);
  }
}

/**
 * The VM id when this error was thrown after the charge landed, else null.
 *
 * The orchestrator uses it for both halves of the decision: non-null means
 * "reconcile, a paid box is out there", and names the box to adopt.
 *
 * Duck-typed on `name` rather than `instanceof`, for the same reason
 * `isHostingerPurchaseFailure` is: this error crosses a module boundary to
 * reach the orchestrator, and `instanceof` is false whenever the two sides
 * resolve different instances of this module (server vs edge bundles). The
 * id is re-validated here so a shape that only borrows the name cannot smuggle
 * a bogus VM id into an adopt.
 */
export function chargedVirtualMachineId(err: unknown): number | null {
  if (!(err instanceof Error) || err.name !== "PostPurchaseProvisionError") return null;
  const vmId = (err as Error & { virtualMachineId?: unknown }).virtualMachineId;
  return typeof vmId === "number" && Number.isInteger(vmId) && vmId > 0 ? vmId : null;
}

export function truncateBusinessId(id: string): string {
  // Hostinger hostnames must be <= 63 chars per RFC 1035; `nc-` prefix + 12
  // chars of uuid keeps it safely under that and avoids hitting the VM count
  // duplicates on an account since UUID prefixes rarely collide.
  //
  // The trailing-hyphen strip matters: a label may not end in one, and
  // Hostinger answers an invalid hostname with a 422 that STILL charges us. A
  // canonical UUID is safe by luck (slice(0, 12) lands on hex), but any id
  // whose 12-char prefix ends in `-` would build `nc-xxxx-.newcoworker.com`
  // and buy us an orphan. Cheaper to not generate it than to detect it.
  const truncated = trimTrailingChars(
    id.replace(/[^A-Za-z0-9-]/g, "").slice(0, 12),
    "-"
  );
  return truncated || "unknown";
}

/**
 * The hostname a purchase for `businessId` asks Hostinger for.
 *
 * Exported because the fail-but-charge reconciler identifies a stranded box
 * by it: the hostname encodes the business id, so a box wearing this name
 * that no `vps_inventory` row knows about was bought by this business's
 * purchase and nobody else's. Both sides must derive it the same way or the
 * reconciler silently stops matching.
 */
export function defaultPurchaseHostname(businessId: string): string {
  return `nc-${truncateBusinessId(businessId)}.newcoworker.com`;
}

/**
 * True when `hostname` is the one Hostinger assigns to a VM it creates
 * before any setup runs: `srvNNNNNNN.hstgr.cloud` (or an unset hostname).
 *
 * KYP, Nov 27 2026: a `payment_initiated` purchase creates the VM
 * immediately with this default hostname and does NOT run the
 * purchase-embedded setup, so the box never wears our purchase hostname
 * until something calls `/setup` on it. A hostname-only lookup can never
 * see it, which burned the full 25-minute poll window. The default
 * hostname is the tell that setup never ran.
 */
function isDefaultHostingerHostname(hostname: string | undefined | null): boolean {
  if (typeof hostname !== "string" || hostname.trim().length === 0) return true;
  return /^srv\d+\.hstgr\.cloud$/i.test(hostname.trim());
}

/**
 * True when a VM was created by a purchase but its setup never ran:
 * still in `initial`, no template applied, and wearing Hostinger's
 * default hostname (or none). This is the same "never set up" signal
 * `adoptVps` uses to decide to call `/setup` first.
 *
 * Exported for the fail-but-charge reconciler, which needs the same
 * definition so its `hostnameOnly` lookups can find the KYP box.
 */
export function isUnbuiltHostingerVm(
  vm: Pick<VirtualMachine, "state" | "template" | "hostname">
): boolean {
  return vm.state === "initial" && !vm.template && isDefaultHostingerHostname(vm.hostname);
}

/**
 * Normalize Hostinger's human plan label ("KVM 2") to our VpsSize slug
 * ("kvm2"). Mirrors `normalizeHostingerPlan` in
 * `src/lib/provisioning/reconcile-orphans.ts`; kept separate because that
 * module imports this one, so importing it back would be a cycle.
 */
function normalizeHostingerPlanSlug(plan: string | undefined | null): VpsSize | null {
  if (!plan) return null;
  const slug = plan.toLowerCase().replace(/[^a-z0-9]/g, "");
  return slug === "kvm1" || slug === "kvm2" || slug === "kvm4" || slug === "kvm8"
    ? slug
    : null;
}

/* c8 ignore next 3 -- trivial default; tests inject a mock sleep */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/* c8 ignore start -- non-Error rejections from client.installMonarx are defensive */
function errToMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
/* c8 ignore stop */

/**
 * Pull the HTTP status off a thrown error WITHOUT importing the
 * Hostinger client class (avoids an import cycle with the test harness
 * that injects a mock client). Mirrors the `name === "HostingerApiError"`
 * + numeric-status discriminator used in `src/lib/provisioning/orchestrate.ts`'s
 * `describeProvisioningError`.
 */
function errStatus(err: unknown): number | undefined {
  if (err instanceof Error && err.name === "HostingerApiError") {
    const e = err as Error & { status?: unknown };
    return typeof e.status === "number" ? e.status : undefined;
  }
  return undefined;
}

/**
 * True when the error proves Hostinger rejected the purchase outright:
 * an HTTP 4xx other than 408. A plain rejection created no box, so the
 * purchase lock can release at once. Anything else after a started POST
 * is ambiguous (network error, timeout, 5xx, unparseable reply): the box
 * may exist, so the lock is held instead. Duck-typed on `name` plus the
 * numeric status, via {@link errStatus}, for the same duplicate-module
 * reason the yield guard exists.
 */
function isDefiniteNonCreationFailure(err: unknown): boolean {
  const status = errStatus(err);
  return status !== undefined && status >= 400 && status <= 499 && status !== 408;
}

/**
 * Lookup wrapper around {@link CatalogItem} → price-item id so ops can audit
 * what the orchestrator would charge before pulling the trigger.
 */
export function resolvePriceItemId(
  catalog: CatalogItem[],
  planId: string,
  periodUnit: "month" | "year" = "month"
): string | null {
  const plan = catalog.find((c) => c.id === planId);
  if (!plan) return null;
  const price = plan.prices.find((p) => p.period_unit === periodUnit && p.period === 1);
  return price?.id ?? null;
}

