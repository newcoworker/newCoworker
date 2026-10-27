/**
 * Roll a chat-worker ref out to EVERY active VPS instance.
 *
 * The ref (default `origin/main`) must already exist in this checkout.
 * This script packs `vps/chat-worker` and `vps/scripts/heartbeat.sh` from
 * that commit and sends the archive over SSH stdin. The box does not
 * fetch. A missing ref exits before any Hostinger or SSH call, including
 * a dry-run, so we never rsync the tree already on a box.
 *
 * Usage:
 *   tsx debug/update-all-vps.ts                 # update all, sequential
 *   tsx debug/update-all-vps.ts --concurrency=3 # update all, 3 at a time
 *   tsx debug/update-all-vps.ts --dry-run       # list targets, do nothing
 *   tsx debug/update-all-vps.ts --ref <sha>     # a ref this checkout has
 *
 * Exit code: 0 only when every VPS updated cleanly; 1 if any failed (the
 * per-VPS failures are summarized at the end so one bad box doesn't hide the
 * rest).
 *
 * Co-tenanted boxes (src/lib/vps/shared-hardware.ts) are called out in the
 * log but never skipped: a worker update touches only /opt/chat-worker
 * (plus the heartbeat script) and is safe on shared hardware. The note
 * exists so that when such a box behaves oddly afterwards, the operator
 * knows what else is on it.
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

function parseConcurrency(): number {
  const arg = process.argv.find((a) => a.startsWith("--concurrency="));
  if (!arg) return 1;
  const n = Number(arg.split("=")[1]);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}
const CONCURRENCY = parseConcurrency();
const DRY_RUN = process.argv.includes("--dry-run");

// Resolve the tree BEFORE any Hostinger or SSH call, including a dry-run.
// A missing ref exits here so we never rsync the copy already on a box.
let source: ChatWorkerSource;
try {
  source = resolveChatWorkerSource(chatWorkerRefFromArgv(process.argv), runGit(chatWorkerRepoRoot()));
} catch (err) {
  console.error(`[update-all] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
console.log(
  `[update-all] source ${source.ref} @ ${source.commit} (this runner's checkout; the box is not the git source)`
);
if (source.worktreeDiffers) {
  console.warn(
    `[update-all] WARN: vps/chat-worker or vps/scripts/heartbeat.sh in the working tree differs from ${source.commit}. Shipping the committed tree at that ref.`
  );
}

const { listActiveVpsSshKeys } = await import("../src/lib/db/vps-ssh-keys.ts");
const { sharedHardwareFor } = await import("../src/lib/vps/shared-hardware.ts");

const keys = await listActiveVpsSshKeys();
console.log(`[update-all] found ${keys.length} active VPS instance(s)`);
if (keys.length === 0) process.exit(0);

const client = makeHostingerClient();

type Outcome = { businessId: string; vpsId: string; ip?: string; ok: boolean; detail: string };

async function updateOne(key: (typeof keys)[number]): Promise<Outcome> {
  const base = { businessId: key.business_id, vpsId: key.hostinger_vps_id };
  let ip: string;
  try {
    ip = await resolveVpsIp(client, key);
  } catch (err) {
    return { ...base, ok: false, detail: `ip-resolve-failed: ${(err as Error).message}` };
  }

  console.log(`\n========== ${key.business_id} (vps ${key.hostinger_vps_id} @ ${ip}) ==========`);
  // A worker update only replaces /opt/chat-worker (and the heartbeat
  // script), so this is a note and not a prompt. It matters when the box
  // misbehaves afterwards: the operator should know a second product's
  // service is competing for the same RAM and core before reading the
  // symptom as ours.
  const shared = sharedHardwareFor(key.business_id);
  if (shared) {
    console.log(
      `[update-all] NOTE: co-tenanted box, also runs ` +
        `${shared.coTenants.map((c) => `${c.name} [${c.product}]`).join("; ")}`
    );
  }
  if (DRY_RUN) {
    console.log("[update-all] dry-run, skipping SSH");
    return { ...base, ip, ok: true, detail: "dry-run" };
  }

  try {
    const res = await redeployVpsService({
      spec: VPS_SERVICES["chat-worker"],
      target: {
        host: ip,
        username: key.ssh_username || "root",
        privateKeyPem: key.private_key_pem
      },
      source: { commit: source.commit, archiveBase64: source.archiveBase64 },
      timeoutMs: 12 * 60 * 1000,
      onLog: (chunk) => process.stdout.write(prefix(key.business_id, chunk))
    });
    return {
      ...base,
      ip,
      ok: res.ok,
      detail: res.ok ? "ok" : res.outputTail?.slice(-200) || "failed"
    };
  } catch (err) {
    return { ...base, ip, ok: false, detail: `ssh-failed: ${(err as Error).message}` };
  }
}

function prefix(businessId: string, chunk: string): string {
  const tag = `[${businessId.slice(0, 8)}] `;
  return chunk.replace(/\n(?!$)/g, `\n${tag}`);
}

// Simple fixed-size worker pool: pull from a shared index so at most
// CONCURRENCY updates run at once.
const results: Outcome[] = [];
let cursor = 0;
async function worker(): Promise<void> {
  for (;;) {
    const i = cursor++;
    if (i >= keys.length) return;
    results[i] = await updateOne(keys[i]);
  }
}
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, keys.length) }, () => worker()));

console.log("\n================ SUMMARY ================");
let failed = 0;
for (const r of results) {
  const status = r.ok ? "OK  " : "FAIL";
  if (!r.ok) failed++;
  console.log(`  [${status}] ${r.businessId} (vps ${r.vpsId}${r.ip ? ` @ ${r.ip}` : ""}), ${r.detail}`);
}
console.log(`[update-all] ${results.length - failed}/${results.length} succeeded`);
process.exit(failed === 0 ? 0 : 1);
