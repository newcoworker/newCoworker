/**
 * Failover sequencing for a fresh temp box.
 *
 * The private-repo download happens before any purchase or recreate, so a
 * missing credential does not buy or rebuild hardware. The SSH bootstrap
 * runs after that hardware is up. A temp redeploy bootstraps again only
 * when the completion marker is missing, so a purchase-time failure does
 * not hand deploy-client an empty disk. The home box is redeployed as-is.
 */

export async function stageFreshBox<T>(deps: {
  fetchArchive: () => Promise<Buffer>;
  prepare: () => Promise<T>;
  afterPrepare: (box: T) => Promise<void>;
  bootstrap: (box: T, archive: Buffer) => Promise<void>;
  /**
   * When this returns a vm id, a bootstrap failure is retagged as a
   * post-purchase error so the failover row keeps that id and does not
   * buy a second box.
   */
  paidVmId?: (box: T) => number | null;
}): Promise<T> {
  const archive = await deps.fetchArchive();
  const box = await deps.prepare();
  await deps.afterPrepare(box);
  try {
    await deps.bootstrap(box, archive);
  } catch (err) {
    const vmId = deps.paidVmId?.(box) ?? null;
    if (vmId === null) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(
      `Provisioning failed after Hostinger created VM ${vmId}, so the charge has already landed: ${detail}`
    );
    wrapped.name = "PostPurchaseProvisionError";
    (wrapped as Error & { virtualMachineId: number }).virtualMachineId = vmId;
    throw wrapped;
  }
  return box;
}

export async function bootstrapUnlessStackPresent(deps: {
  probeExitCode: number;
  fetchArchive: () => Promise<Buffer>;
  bootstrap: (archive: Buffer) => Promise<void>;
}): Promise<"present" | "bootstrapped"> {
  if (deps.probeExitCode === 0) return "present";
  const archive = await deps.fetchArchive();
  await deps.bootstrap(archive);
  return "bootstrapped";
}

/**
 * Hostinger runs an attached post-install script on its own runner, which
 * `cloud-init status --wait` cannot see. Wait for that runner before the
 * SSH bootstrap, or the two copies of bootstrap.sh race. Skip the wait
 * when no script was attached.
 */
export async function bootstrapAfterPostInstall(args: {
  wait: boolean;
  waitForQuiescence: () => Promise<unknown>;
  bootstrap: () => Promise<void>;
}): Promise<void> {
  if (args.wait) await args.waitForQuiescence();
  await args.bootstrap();
}

/**
 * Record a charged VM that never reached the inventory write. A bootstrap
 * failure after that write must not record again: the second upsert stores
 * a null billing subscription id and erases the one just saved.
 */
export async function recordUnrecordedCharge(args: {
  alreadyRecorded: boolean;
  chargedVmId: string | null;
  record: (vmId: number) => Promise<void>;
}): Promise<void> {
  if (args.alreadyRecorded) return;
  if (!args.chargedVmId || !/^\d+$/.test(args.chargedVmId)) return;
  await args.record(Number(args.chargedVmId));
}

export async function redeployFailoverVm<T>(args: {
  vmId: string;
  homeVmId: string;
  redeploy: () => Promise<T>;
  ensureStack: () => Promise<void>;
}): Promise<T> {
  if (args.vmId.trim() !== args.homeVmId.trim()) {
    await args.ensureStack();
  }
  return args.redeploy();
}
