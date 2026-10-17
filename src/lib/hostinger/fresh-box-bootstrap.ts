/**
 * SSH bootstrap of a fresh Hostinger box.
 *
 * The private repo is a tarball on stdin. That stdin is spooled to a temp
 * file BEFORE `cloud-init status --wait`, because the wait can sit for
 * minutes and any earlier read of the pipe truncates the archive. The
 * `{ ... || true; }` group keeps a missing cloud-init binary non-fatal
 * without swallowing a failed `cat`.
 */

import {
  buildDefaultPostInstallScript,
  REPO_REQUIRED_ENV,
  VPS_BOOTSTRAP_SCRIPT_PATH,
  VPS_REPO_PATH,
  type ProvisionVpsForBusinessResult
} from "@/lib/hostinger/provision";
import type { SshExecResult } from "@/lib/hostinger/ssh";
import type { HostKeyPinnable } from "@/lib/hostinger/ssh-pinned";
import type { VpsSize } from "@/lib/vps/size";

export type FreshBoxExec = (args: {
  host: string;
  username: string;
  privateKeyPem: string;
  command: string;
  stdin?: string;
  sshKeyRow?: HostKeyPinnable;
}) => Promise<SshExecResult>;

function runBootstrapScript(bootstrapB64: string): string {
  return (
    `printf '%s' '${bootstrapB64}' ` +
    `| base64 -d > ${VPS_BOOTSTRAP_SCRIPT_PATH} ` +
    `&& chmod +x ${VPS_BOOTSTRAP_SCRIPT_PATH} ` +
    `&& ${REPO_REQUIRED_ENV}=1 bash ${VPS_BOOTSTRAP_SCRIPT_PATH}; ` +
    `bootstrap_status=$?; rm -f ${VPS_BOOTSTRAP_SCRIPT_PATH}; exit $bootstrap_status`
  );
}

export function buildBootstrapSshCommand(bootstrapB64: string, stageArchive: boolean): string {
  const runScript = runBootstrapScript(bootstrapB64);
  if (!stageArchive) {
    return `cloud-init status --wait 2>/dev/null || true; ` + runScript;
  }
  return (
    `archive_spool=$(mktemp) && cat > "$archive_spool" && { cloud-init status --wait 2>/dev/null || true; } && ` +
    `rm -rf ${VPS_REPO_PATH} && mkdir -p ${VPS_REPO_PATH} && ` +
    `base64 -d < "$archive_spool" | tar -xz --strip-components=1 -C ${VPS_REPO_PATH}; ` +
    `stage_status=$?; rm -f "$archive_spool"; [ "$stage_status" -eq 0 ] && ` +
    runScript
  );
}

/**
 * Extract the server-side tarball and run the slim loader. The caller
 * already downloaded the archive. A non-zero remote exit throws.
 */
export async function bootstrapFreshBox(args: {
  host: string;
  username: string;
  privateKeyPem: string;
  tier: "starter" | "standard";
  vpsSize: VpsSize;
  repoArchive: Buffer;
  remoteExec: FreshBoxExec;
  sshKeyRow?: HostKeyPinnable;
}): Promise<void> {
  const script = buildDefaultPostInstallScript({ tier: args.tier, vpsSize: args.vpsSize });
  const b64 = Buffer.from(script, "utf8").toString("base64");
  const result = await args.remoteExec({
    host: args.host,
    username: args.username,
    privateKeyPem: args.privateKeyPem,
    command: buildBootstrapSshCommand(b64, true),
    stdin: args.repoArchive.toString("base64"),
    ...(args.sshKeyRow ? { sshKeyRow: args.sshKeyRow } : {})
  });
  if (result.exitCode !== 0) {
    const tail = (result.stderr || result.stdout || "").slice(-2000);
    throw new Error(`VPS bootstrap failed (exit ${result.exitCode}): ${tail || "<no output>"}`);
  }
}

/** Marker the slim loader prints only after the full bootstrap returns. */
export const BOOTSTRAP_COMPLETE_PROBE = "grep -q 'post_install complete' /post_install.log";

export function bootstrapTargetFromProvision(result: ProvisionVpsForBusinessResult): {
  host: string;
  username: string;
  privateKeyPem: string;
  sshKeyRow: HostKeyPinnable;
} {
  return {
    host: result.publicIp,
    username: result.sshUsername,
    privateKeyPem: result.sshKey.private_key_pem,
    sshKeyRow: result.sshKey
  };
}
