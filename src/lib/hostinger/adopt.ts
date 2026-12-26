/**
 * Adopt an ALREADY-OWNED Hostinger VPS for a tenant business (no purchase).
 *
 * The VPS reuse pool (fleet economics Phase B, `vps_inventory`) exists
 * because Hostinger's refund policy makes canceled boxes sunk cost: 30 days
 * per box AND >180 days since the account's last VPS refund. Adoption turns
 * that sunk cost back into inventory, the orchestrator claims a pooled box
 * of the right size and calls this instead of `provisionVpsForBusiness`.
 *
 * The sequence is the one `debug/provision-kvm2-smoke.ts --adopt-vm` and
 * `debug/migrate-vps-size.ts --adopt-vm` proved empirically (July 2026):
 *
 *   1. Reuse the VM's existing `vps_ssh_keys` row when one is active (a
 *      prior partial adopt already uploaded the public half, the table
 *      enforces one active row per VPS), otherwise mint + upload + persist.
 *   2. Register the bootstrap as a post-install script WITH THE PUBLIC KEY
 *      EMBEDDED (authorized_keys write, first thing): Hostinger's setup,
 *      recreate, AND attach endpoints all silently drop `public_key_ids` on
 *      some VMs (VM 1798267 in the KVM2 experiment; VM 1806097 in the KVM1
 *      Phase E smoke, two recreates reported success, key never landed).
 *      The PIS-embedded write is the only deterministic attach. No 403
 *      fallback on PIS registration: an account that owns an adoptable VPS
 *      is past the "no VPS yet" chicken-and-egg that gates this endpoint
 *      for new accounts.
 *   3. `setup` only if the box is stuck in `initial` (never set up).
 *   4. `recreate` with the same payload, standalone setup 422s on
 *      bare-label hostnames and IGNORES `public_key_ids`; recreate is what
 *      runs the PIS (and with it the embedded key write). We still PROBE
 *      ssh auth and re-run the recreate once before failing. Exception:
 *      skip the recreate when the box is a verified fresh purchase (a VM
 *      our order just created, never pooled, never had a tenant, so there
 *      is nothing to wipe) or a same-business retry, AND the key already
 *      authenticates; a failed probe still recreates.
 *   5. Wait for the box's own post-install run to go quiescent (Hostinger
 *      runs the PIS through its own runner, not cloud-init, so the
 *      orchestrator's `cloud-init status --wait` can't see it), otherwise
 *      the orchestrator's SSH bootstrap races it on the apt lock.
 *   6. Monarx (non-fatal) + billing-subscription lookup, mirroring
 *      `provisionVpsForBusiness`.
 *
 * Returns the same shape as `provisionVpsForBusiness` so the orchestrator's
 * downstream phases (SSH bootstrap, tunnel, DID, deploy) are identical.
 */

import { logger } from "@/lib/logger";
import type { HostingerClient, VpsSetupRequest } from "./client";
import { generateSshKeypair } from "./keypair";
import { installMonarxWithRetry } from "./monarx";
import { sshExec } from "./ssh";
import {
  getActiveVpsSshKey,
  insertVpsSshKey,
  reassignVpsSshKeyBusiness,
  rotateVpsSshKey,
  updateVpsSshKeyHostKeyFingerprint,
  type VpsSshKeyRow
} from "@/lib/db/vps-ssh-keys";
import { clearVpsNeverRenew, getVpsInventoryByVmId } from "@/lib/db/vps-inventory";
import {
  buildDefaultPostInstallScript,
  DEFAULT_TEMPLATE_ID,
  DEFAULT_US_DATA_CENTER_ID,
  type ProvisionVpsForBusinessResult
} from "./provision";
import { resolveVpsSize, vpsSizeFromHostingerPlan, type VpsSize } from "@/lib/vps/size";

export type AdoptVpsForBusinessInput = {
  businessId: string;
  tier: "starter" | "standard";
  vpsSize?: VpsSize | null;
  /** The pooled Hostinger VM to adopt. */
  virtualMachineId: number;
  /**
   * True when the caller verified this VM is a fresh purchase our order
   * just created (reconciler-matched: created after the order, absent from
   * inventory, wearing our purchase hostname), so it never had a tenant and
   * there is no previous tenant data to wipe. The recreate is then skipped
   * only when the freshly minted key already authenticates (see step 4);
   * a failed probe still recreates. Pooled boxes must never set this.
   */
  freshPurchase?: boolean;
  /** Poll interval while waiting for state transitions. Default 10s. */
  pollIntervalMs?: number;
  /** Time budget for each setup/recreate wait. Default 25 min. */
  readyTimeoutMs?: number;
};

export type AdoptVpsDeps = {
  client: HostingerClient;
  /** Override keypair generation (testing). */
  generateKeypair?: typeof generateSshKeypair;
  /** Override the sleep primitive (testing). */
  sleep?: (ms: number) => Promise<void>;
  /** Override the clock (testing, the wait loops use deadlines). */
  now?: () => number;
  db?: {
    insertVpsSshKey?: typeof insertVpsSshKey;
    getActiveVpsSshKey?: typeof getActiveVpsSshKey;
    reassignVpsSshKeyBusiness?: typeof reassignVpsSshKeyBusiness;
    rotateVpsSshKey?: typeof rotateVpsSshKey;
    updateVpsSshKeyHostKeyFingerprint?: typeof updateVpsSshKeyHostKeyFingerprint;
    getVpsInventoryByVmId?: typeof getVpsInventoryByVmId;
    clearVpsNeverRenew?: typeof clearVpsNeverRenew;
  };
  /**
   * SSH auth probe: true when the key authenticates on the host. Production
   * default runs `true` over SSH; auth failures are NOT connect errors, so
   * the orchestrator's connect-retry loop would never surface them.
   */
  sshAuthProbe?: (host: string, privateKeyPem: string) => Promise<boolean>;
  /**
   * Post-install quiescence probe: true when the box's own PIS run (and
   * apt/dpkg) are idle. Production default greps for the PIS loader's
   * long-lived `tee -a /post_install.log` plus apt-get/dpkg.
   */
  pisQuiescentProbe?: (host: string, privateKeyPem: string) => Promise<boolean>;
  /**
   * Progress hook for the long waits (setup/recreate readiness). The
   * orchestrator wires it to the job heartbeat so a slow build never looks
   * stuck. Optional: a caller with no hook still adopts the box.
   */
  onProgress?: (phase: "vps_waiting_ready", detail: Record<string, unknown>) => void;
};

/* c8 ignore start -- production-only SSH probes; tests inject fakes */
async function defaultSshAuthProbe(host: string, privateKeyPem: string): Promise<boolean> {
  try {
    await sshExec({ host, username: "root", privateKeyPem, command: "true" });
    return true;
  } catch {
    return false;
  }
}

async function defaultPisQuiescentProbe(host: string, privateKeyPem: string): Promise<boolean> {
  try {
    const res = await sshExec({
      host,
      username: "root",
      privateKeyPem,
      // The [e] class stops pgrep -f from matching this probe's own command
      // line (which contains the literal pattern). Bare `apt` is matched
      // too: Hostinger's own maintenance runs `apt` (not `apt-get`), and a
      // July 2026 Amy-cutover bootstrap failed on its lists lock after the
      // probe reported idle.
      command:
        "if pgrep -f 'te[e] -a /post_install.log' >/dev/null || pgrep -x apt >/dev/null || pgrep -x apt-get >/dev/null || pgrep -x dpkg >/dev/null; then echo busy; else echo idle; fi"
    });
    return (res.stdout ?? "").includes("idle");
  } catch {
    // Transient SSH blip, treat as "still busy" and let the caller retry.
    return false;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
/* c8 ignore stop */

export async function adoptVpsForBusiness(
  input: AdoptVpsForBusinessInput,
  deps: AdoptVpsDeps
): Promise<ProvisionVpsForBusinessResult> {
  const {
    client,
    /* c8 ignore next 4 -- production defaults; tests inject fakes */
    generateKeypair = generateSshKeypair,
    sleep = defaultSleep,
    now = Date.now,
    sshAuthProbe = defaultSshAuthProbe,
    /* c8 ignore next -- production default; tests inject a fake probe */
    pisQuiescentProbe = defaultPisQuiescentProbe,
    onProgress
  } = deps;
  /* c8 ignore next 7 -- production defaults; tests inject db overrides */
  const dbInsert = deps.db?.insertVpsSshKey ?? insertVpsSshKey;
  const dbGetKey = deps.db?.getActiveVpsSshKey ?? getActiveVpsSshKey;
  const dbReassign = deps.db?.reassignVpsSshKeyBusiness ?? reassignVpsSshKeyBusiness;
  const dbRotate = deps.db?.rotateVpsSshKey ?? rotateVpsSshKey;
  const dbClearHostKeyPin =
    deps.db?.updateVpsSshKeyHostKeyFingerprint ?? updateVpsSshKeyHostKeyFingerprint;
  const dbGetInventory = deps.db?.getVpsInventoryByVmId ?? getVpsInventoryByVmId;
  const dbClearNeverRenew = deps.db?.clearVpsNeverRenew ?? clearVpsNeverRenew;

  const vmId = input.virtualMachineId;
  const vpsSize = resolveVpsSize(input.tier, input.vpsSize);
  const pollInterval = input.pollIntervalMs ?? 10_000;
  const readyTimeout = input.readyTimeoutMs ?? 25 * 60 * 1000;

  // 1. Key material: reuse the VM's active row (one active row per VPS is
  //    enforced by a partial unique index, a second insert would violate
  //    it) or mint + upload + persist a fresh pair.
  const existingKey = await dbGetKey(String(vmId));
  let sshKeyRow: VpsSshKeyRow;
  let publicKeyId: number;
  // True only when the active key row was minted by a PRIOR ADOPT ATTEMPT
  // FOR THIS SAME BUSINESS, the one case where a running box with our key
  // attached is known to be a freshly recreated image (safe to skip the
  // destructive recreate below). A key row inherited from a previous tenant
  // must never unlock that fast path: the disk still holds their data.
  let sameBusinessRetry = false;
  // True only when THIS attempt minted the key below. On failure the minted
  // key is rotated out (see the catch at the end of this function): a row
  // minted by a prior attempt, or inherited from a previous tenant, belongs
  // to someone else and must never be invalidated by this attempt's failure.
  let mintedThisAttempt = false;
  if (existingKey?.hostinger_public_key_id && existingKey.private_key_pem) {
    // The keypair follows the BOX, but the row must follow the TENANT:
    // business-scoped lookups (backup/restore, admin console) resolve keys
    // via business_id, so a row left pointing at the previous tenant would
    // strand the new one (or leak SSH access under the old tenant's id).
    sameBusinessRetry = existingKey.business_id === input.businessId;
    sshKeyRow = sameBusinessRetry
      ? existingKey
      : await dbReassign(existingKey.id, input.businessId);
    publicKeyId = existingKey.hostinger_public_key_id;
    logger.info("adoptVps: reusing existing key row", {
      businessId: input.businessId,
      virtualMachineId: vmId,
      publicKeyId,
      sameBusinessRetry
    });
  } else {
    // An active row that exists but is unusable (missing public-key id or
    // private key) must be rotated out first: the one-active-row-per-VPS
    // partial unique index would reject the replacement insert, aborting
    // the adopt and pushing the signup onto the purchase path for a box we
    // could have repaired in place.
    if (existingKey) {
      await dbRotate(existingKey.id);
    }
    const keypair = await generateKeypair(`newcoworker-${input.businessId}`);
    const pubKey = await client.createPublicKey(
      `newcoworker-${input.businessId}-${Date.now().toString(36)}`,
      keypair.publicKey.trim()
    );
    publicKeyId = pubKey.id;
    sshKeyRow = await dbInsert({
      business_id: input.businessId,
      hostinger_vps_id: String(vmId),
      hostinger_public_key_id: pubKey.id,
      public_key: keypair.publicKey,
      private_key_pem: keypair.privateKeyPem,
      fingerprint_sha256: keypair.fingerprintSha256,
      ssh_username: "root"
    });
    mintedThisAttempt = true;
  }
  const privateKeyPem = sshKeyRow.private_key_pem;

  // Any failure from here on leaves the key minted in step 1 as the
  // box's active key row. Rotate it out so a later attempt mints fresh
  // instead of finding the row, assuming the key is attached, and
  // skipping the recreate that wipes the disk. Only a key minted by
  // THIS attempt is rotated: a reused row belongs to a prior attempt.
  try {
    // 2. Bootstrap as a post-install script (no 403 fallback, see header).
    //    The public key is EMBEDDED in the script because Hostinger's
    //    setup/recreate/attach endpoints drop `public_key_ids` on some VMs;
    //    the PIS write is the deterministic attach path (see header #2).
    const script = await client.createPostInstallScript(
      `newcoworker-${input.businessId}-${Date.now().toString(36)}`,
      buildDefaultPostInstallScript({
        tier: input.tier,
        vpsSize,
        authorizedSshPublicKey: sshKeyRow.public_key
      })
    );

    const setupPayload: VpsSetupRequest = {
      data_center_id: DEFAULT_US_DATA_CENTER_ID,
      template_id: DEFAULT_TEMPLATE_ID,
      // Standalone setup validates hostname as an FQDN (bare labels 422).
      hostname: `nc-${input.businessId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 12)}.newcoworker.com`,
      public_key_ids: [publicKeyId],
      post_install_script_id: script.id,
      install_monarx: false
    };

    const waitRunning = async (phase: string): Promise<string> => {
      const deadline = now() + readyTimeout;
      // The heartbeat starts only after a minute of waiting, so a fast
      // transition never emits, and then beats at most once a minute: a 20
      // minute build produces a heartbeat at least every 10 minutes, so the
      // stuck-job checker (10 min) can never claim a live adopt and start
      // a second run.
      let lastProgressAt = now();
      for (;;) {
        const vm = await client.getVirtualMachine(vmId);
        const ip = vm.ipv4?.[0]?.address;
        if (vm.state === "running" && ip) return ip;
        if (vm.state === "error" || vm.state === "suspended") {
          throw new Error(`adoptVps: VM ${vmId} entered terminal state=${vm.state} during ${phase}`);
        }
        if (now() > deadline) {
          throw new Error(`adoptVps: VM ${vmId} not running after ${readyTimeout}ms in ${phase}`);
        }
        const nowMs = now();
        if (nowMs - lastProgressAt >= 60_000) {
          lastProgressAt = nowMs;
          onProgress?.("vps_waiting_ready", {
            virtualMachineId: vmId,
            phase,
            state: vm.state
          });
        }
        await sleep(pollInterval);
      }
    };

    // 3. A box stuck in `initial` was never set up, run setup first.
    //    Track whether THIS attempt ran setup: the freshPurchase fast
    //    path below is honored only for a box this attempt set up.
    const initialState = (await client.getVirtualMachine(vmId)).state;
    let ranSetupThisAttempt = false;
    if (initialState === "initial") {
      await client.setupVirtualMachine(vmId, setupPayload);
      ranSetupThisAttempt = true;
      await waitRunning("setup");
    }

    const sshAuthOk = async (host: string): Promise<boolean> => {
      // sshd can lag `running` by ~a minute; give auth three probes.
      for (let i = 0; i < 3; i += 1) {
        if (await sshAuthProbe(host, privateKeyPem)) return true;
        await sleep(30_000);
      }
      return false;
    };

    const recreateOnce = async (): Promise<string> => {
      // The VM can report its PRE-recreate state for a few polls after the
      // recreate call; wait for it to LEAVE that state before waiting for it
      // to come back, or a stale running+IP gets treated as ready mid-rebuild.
      const preRecreateState = (await client.getVirtualMachine(vmId)).state;
      await client.recreateVirtualMachine(vmId, setupPayload);
      const leaveDeadline = now() + 3 * 60 * 1000;
      for (;;) {
        const vm = await client.getVirtualMachine(vmId);
        if (vm.state !== preRecreateState) break;
        if (now() > leaveDeadline) {
          logger.warn("adoptVps: VM never left pre-recreate state, assuming transition missed", {
            virtualMachineId: vmId,
            preRecreateState
          });
          break;
        }
        await sleep(5_000);
      }
      return waitRunning("recreate");
    };

    // 4. Skip the destructive recreate ONLY when a previous adopt attempt FOR
    //    THIS SAME BUSINESS already attached our key (the box is a freshly
    //    recreated image; the orchestrator's idempotent SSH bootstrap
    //    follows), OR when the caller verified this is a fresh purchase our
    //    order just created AND this attempt proves it: the key was minted
    //    by THIS attempt (no reused row) and this attempt ran /setup
    //    because the box was initial (never pooled, never had a tenant, so
    //    there is no previous tenant data to wipe). The flag alone proves
    //    nothing: the already-paid adoptVmId site passes freshPurchase for
    //    VMs taken from inventory rows that were never reconciler-verified,
    //    and a reused key row may belong to a previous tenant. In both
    //    cases the key must already authenticate: the probe is the safety
    //    net, and a failed probe still recreates. A key inherited from a
    //    previous tenant authenticating is NOT sufficient, skipping
    //    recreate there would hand the new tenant the previous tenant's
    //    live filesystem. Otherwise recreate (which wipes the disk),
    //    probe, retry once.
    const freshPurchaseVerified =
      input.freshPurchase === true && mintedThisAttempt && ranSetupThisAttempt;
    const preState = await client.getVirtualMachine(vmId);
    const preIp = preState.ipv4?.[0]?.address ?? null;
    let publicIp: string;
    if (
      (sameBusinessRetry || freshPurchaseVerified) &&
      preState.state === "running" &&
      preIp &&
      (await sshAuthOk(preIp))
    ) {
      logger.info("adoptVps: key from this business's prior attempt already attached, skipping recreate", {
        virtualMachineId: vmId
      });
      publicIp = preIp;
    } else {
      publicIp = await recreateOnce();
      // Recreate re-images the disk, which regenerates SSH host keys, a pin
      // captured from the previous image on a REUSED key row would hard-fail
      // every strict connection afterwards (G7). Clear it so the
      // orchestrator's bootstrap re-captures on first connect.
      if (sshKeyRow.host_key_fingerprint) {
        await dbClearHostKeyPin(sshKeyRow.id, null);
        sshKeyRow = { ...sshKeyRow, host_key_fingerprint: null };
      }
      if (!(await sshAuthOk(publicIp))) {
        logger.warn("adoptVps: key did not attach on first recreate, retrying once", {
          virtualMachineId: vmId
        });
        publicIp = await recreateOnce();
        if (!(await sshAuthOk(publicIp))) {
          throw new Error(`adoptVps: VM ${vmId} SSH key still not attached after recreate retry`);
        }
      }
    }

    // 5. Wait for the box's own PIS run to finish before handing the host to
    //    the orchestrator's SSH bootstrap (apt lock contention otherwise).
    //    Heartbeat at most once a minute, like waitRunning: a 25 minute
    //    quiescence wait with no progress would let the stuck-job checker
    //    claim the job and start a second run.
    const quiescenceDeadline = now() + 25 * 60 * 1000;
    let lastQuiescenceProgressAt = now();
    for (;;) {
      if (await pisQuiescentProbe(publicIp, privateKeyPem)) break;
      if (now() > quiescenceDeadline) {
        logger.warn("adoptVps: post-install quiescence wait timed out, proceeding", {
          virtualMachineId: vmId
        });
        break;
      }
      const nowMs = now();
      if (nowMs - lastQuiescenceProgressAt >= 60_000) {
        lastQuiescenceProgressAt = nowMs;
        onProgress?.("vps_waiting_ready", {
          virtualMachineId: vmId,
          phase: "quiescence"
        });
      }
      await sleep(15_000);
    }

    // 6. Monarx is defense-in-depth, not a gate, mirror provisionVpsForBusiness
    //    (including the [VPS:2047] unfinished-actions retry).
    try {
      await installMonarxWithRetry(client, vmId, sleep);
    } catch (err) {
      logger.warn("adoptVps: Monarx install failed; continuing", {
        virtualMachineId: vmId,
        error: err instanceof Error ? err.message : String(err)
      });
    }

    // The VM detail endpoint's `subscription_id` is the reliable mapping,
    // Hostinger's subscriptions LIST stopped returning `resource_id` (verified
    // against the live API Jul 2026), so the historical find-by-resource_id is
    // kept only as a fallback for older API surfaces that still populate it.
    let hostingerBillingSubscriptionId: string | null = null;
    // The VM detail's plan label is the PHYSICAL hardware truth (inventory
    // rows can carry a mislabel, which is what never_renew exists for), so
    // capture it here for the never_renew decision below.
    let physicalPlan: VpsSize | null = null;
    try {
      const vm = await client.getVirtualMachine(vmId);
      if (typeof vm.subscription_id === "string" && vm.subscription_id.length > 0) {
        hostingerBillingSubscriptionId = vm.subscription_id;
      }
      physicalPlan = vpsSizeFromHostingerPlan(vm.plan);
    } catch (err) {
      logger.warn("adoptVps: VM detail lookup for billing subscription failed", {
        virtualMachineId: vmId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    if (!hostingerBillingSubscriptionId) {
      try {
        const subs = await client.listBillingSubscriptions();
        hostingerBillingSubscriptionId = subs.find((s) => s.resource_id === String(vmId))?.id ?? null;
      } catch (err) {
        logger.warn("adoptVps: billing subscription lookup failed", {
          virtualMachineId: vmId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    // Pooled boxes are parked with auto-renew OFF (they lapse at period end
    // unless adopted). Now that a live tenant depends on this box, re-enable
    // auto-renew, otherwise Hostinger deletes the VM out from under them at
    // the paid period's end. Best-effort with a loud log: a failure here is
    // an ops follow-up (flip it in hPanel), not an adopt abort.
    //
    // EXCEPTION: a box flagged `never_renew` in vps_inventory (sunk-cost
    // hardware that must lapse no matter what, e.g. KVM8 srv1632631 pooled
    // under the kvm2 label) keeps auto-renew OFF: re-enabling would start
    // billing the platform for hardware the tenant's price doesn't cover. The
    // daily billing-posture cron nags ops to migrate the tenant to its correct
    // size (debug/migrate-vps-size.ts) before the paid period ends.
    //
    // CARVE-OUT (V9, reopens #1044's decision): the flag also lands on
    // ORDINARY boxes, e.g. a same-size box stranded in the pool by a
    // migration. When the VM detail's physical plan matches the size being
    // adopted, the sunk-cost rationale is void: renewal bills exactly what
    // this adoption's price covers, and leaving it OFF lapses the box under
    // the tenant. Live precedent: vm 1864812 claimed for a NEW paying tenant
    // on 2026-08-24 with renewal OFF, repaired by hand the next day. Clear the
    // flag FIRST, then fall through to the normal re-enable; on a mismatched
    // or unreadable physical plan the flag stands and the cron keeps nagging.
    let neverRenew = false;
    try {
      neverRenew = (await dbGetInventory(vmId))?.never_renew === true;
    } catch (err) {
      // Fail toward tenant safety: with the flag unknowable, re-enable renewal
      // so the box can't lapse under the tenant. The posture cron reads the
      // flag on its next run and surfaces the conflict for a manual flip.
      logger.warn("adoptVps: never_renew lookup failed, proceeding with auto-renew re-enable", {
        virtualMachineId: vmId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    if (neverRenew && physicalPlan === vpsSize) {
      try {
        // Order matters: clear the flag BEFORE enabling renewal, otherwise a
        // posture-cron pass could see never_renew + auto-renew ON and nag ops
        // to disable renewal again. If the clear fails, keep the consistent
        // (flag on, renew off) state and its existing daily nag.
        await dbClearNeverRenew(vmId);
        neverRenew = false;
        logger.info(
          "adoptVps: cleared never_renew on plan-matched box, proceeding with auto-renew re-enable",
          { virtualMachineId: vmId, physicalPlan, vpsSize, hostingerBillingSubscriptionId }
        );
      } catch (err) {
        logger.error(
          "adoptVps: FAILED to clear never_renew on plan-matched box, auto-renew stays OFF; clear the flag and enable renewal manually (the billing-posture cron will nag daily)",
          {
            virtualMachineId: vmId,
            physicalPlan,
            vpsSize,
            hostingerBillingSubscriptionId,
            error: err instanceof Error ? err.message : String(err)
          }
        );
      }
    }
    if (neverRenew) {
      logger.warn(
        "adoptVps: box is flagged never_renew, auto-renew stays OFF; migrate this tenant to its correct size before the paid period ends (the billing-posture cron will nag daily)",
        { virtualMachineId: vmId, physicalPlan, vpsSize, hostingerBillingSubscriptionId }
      );
    } else if (hostingerBillingSubscriptionId) {
      try {
        await client.enableBillingAutoRenewal(hostingerBillingSubscriptionId);
        logger.info("adoptVps: billing auto-renew re-enabled for adopted box", {
          virtualMachineId: vmId,
          hostingerBillingSubscriptionId
        });
      } catch (err) {
        logger.error(
          "adoptVps: FAILED to re-enable auto-renew on adopted box, enable it in hPanel or the VM lapses at period end",
          {
            virtualMachineId: vmId,
            hostingerBillingSubscriptionId,
            error: err instanceof Error ? err.message : String(err)
          }
        );
      }
    } else {
      logger.error(
        "adoptVps: no billing subscription id resolved, verify auto-renew is ON in hPanel or the adopted VM lapses at period end",
        { virtualMachineId: vmId }
      );
    }

    return {
      virtualMachineId: vmId,
      publicIp,
      sshUsername: "root",
      sshKey: sshKeyRow,
      publicKeyId,
      postInstallScriptId: script.id,
      hostingerBillingSubscriptionId
    };
  } catch (err) {
    if (mintedThisAttempt) {
      try {
        await dbRotate(sshKeyRow.id);
      } catch (rotateErr) {
        // Best-effort: a failed rotate must never mask the failure that
        // is the reason the caller is here.
        logger.warn("adoptVps: failed to rotate the minted key after failure", {
          businessId: input.businessId,
          virtualMachineId: vmId,
          error: rotateErr instanceof Error ? rotateErr.message : String(rotateErr)
        });
      }
    }
    throw err;
  }
}
