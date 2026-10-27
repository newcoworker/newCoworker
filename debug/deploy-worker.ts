/**
 * Deploy one chat-worker ref to a SINGLE tenant's VPS.
 *
 * The ref (default `origin/main`) must already exist in this checkout.
 * This script packs `vps/chat-worker` and `vps/scripts/heartbeat.sh` from
 * that commit and sends the archive over SSH stdin. The box does not
 * fetch. A missing ref exits before any Hostinger or SSH call. For a
 * fleet-wide rollout use debug/update-all-vps.ts instead.
 *
 * Usage:
 *   tsx debug/deploy-worker.ts <businessId>
 *   tsx debug/deploy-worker.ts <businessId> --dry-run
 *   tsx debug/deploy-worker.ts --ref <sha> <businessId>
 *
 * Defaults to business 621a5b0d (the first/only live tenant) when no id is
 * passed.
 */
import { loadEnv, makeHostingerClient, resolveVpsIp } from "./_shared.ts";
import {
  chatWorkerRefFromArgv,
  chatWorkerRepoRoot,
  resolveChatWorkerSource,
  runGit,
  type ChatWorkerSource
} from "./chat-worker-redeploy-source.ts";
import { redeployVpsService, VPS_SERVICES } from "../src/lib/vps/vps-service-redeploy.ts";

loadEnv();

const DRY_RUN = process.argv.includes("--dry-run");

function businessIdFromArgv(argv: readonly string[]): string {
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--ref") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    return arg;
  }
  return "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
}
const BUSINESS_ID = businessIdFromArgv(process.argv);

// Resolve the tree BEFORE any Hostinger or SSH call, including a dry-run.
let source: ChatWorkerSource;
try {
  source = resolveChatWorkerSource(chatWorkerRefFromArgv(process.argv), runGit(chatWorkerRepoRoot()));
} catch (err) {
  console.error(`[deploy] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
console.log(
  `[deploy] source ${source.ref} @ ${source.commit} (this runner's checkout; the box is not the git source)`
);
if (source.worktreeDiffers) {
  console.warn(
    `[deploy] WARN: vps/chat-worker or vps/scripts/heartbeat.sh in the working tree differs from ${source.commit}. Shipping the committed tree at that ref.`
  );
}

const { getActiveVpsSshKeyForBusiness } = await import("../src/lib/db/vps-ssh-keys.ts");

const key = await getActiveVpsSshKeyForBusiness(BUSINESS_ID);
if (!key) throw new Error(`no active ssh key for business ${BUSINESS_ID}`);

const client = makeHostingerClient();
const ip = await resolveVpsIp(client, key);
console.log(
  `[deploy] business=${BUSINESS_ID} vpsId=${key.hostinger_vps_id} ip=${ip} user=${key.ssh_username}`
);
if (DRY_RUN) {
  console.log("[deploy] dry-run, skipping SSH");
  process.exit(0);
}

const res = await redeployVpsService({
  spec: VPS_SERVICES["chat-worker"],
  target: {
    host: ip,
    username: key.ssh_username || "root",
    privateKeyPem: key.private_key_pem
  },
  source: { commit: source.commit, archiveBase64: source.archiveBase64 },
  timeoutMs: 12 * 60 * 1000,
  onLog: (chunk) => process.stdout.write(chunk)
});
console.log(`\n[deploy] ok=${res.ok} commit=${res.commit}`);
process.exit(res.ok ? 0 : 1);
