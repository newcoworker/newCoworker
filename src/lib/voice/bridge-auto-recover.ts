/**
 * Restart the per-tenant voice-bridge container over SSH.
 *
 * Same command the plan-change cutover uses. The health cron cannot SSH
 * from an Edge function, so the internal route calls this. It does not
 * poll the heartbeat: the next health check sees whether the bridge
 * came back. A non-zero exit, a missing IP, or a missing key is a
 * failure so the caller can fall back to a Hostinger VM restart.
 */
import { VOICE_BRIDGE_RESTART_CMD } from "@/lib/provisioning/voice-bridge-cutover";

export type BridgeRestartDeps = {
  getVmIp: (vmId: number) => Promise<string | null>;
  getSshKey: (
    hostingerVpsId: string
  ) => Promise<{ private_key_pem: string; ssh_username?: string | null } | null>;
  remoteExec: (args: {
    host: string;
    username: string;
    privateKeyPem: string;
    command: string;
    timeoutMs: number;
  }) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
};

export async function restartVoiceBridgeContainer(
  vmId: string,
  deps: BridgeRestartDeps
): Promise<{ ok: boolean; detail: string }> {
  const vmNum = /^\d+$/.test(vmId) ? Number.parseInt(vmId, 10) : Number.NaN;
  if (!Number.isFinite(vmNum) || vmNum <= 0) {
    return { ok: false, detail: "non_numeric_vm_id" };
  }
  try {
    const [ip, key] = await Promise.all([deps.getVmIp(vmNum), deps.getSshKey(vmId)]);
    if (!ip || !key?.private_key_pem) {
      return { ok: false, detail: !ip ? "missing_ip" : "missing_ssh_key" };
    }
    const username = key.ssh_username?.trim() || "root";
    const execResult = await deps.remoteExec({
      host: ip,
      username,
      privateKeyPem: key.private_key_pem,
      command: VOICE_BRIDGE_RESTART_CMD,
      timeoutMs: 60_000
    });
    if (execResult.exitCode !== 0) {
      return { ok: false, detail: `exit_${execResult.exitCode}` };
    }
    return { ok: true, detail: "restarted" };
  } catch (err) {
    const detail = err instanceof Error && err.message ? err.message : "restart_threw";
    return { ok: false, detail };
  }
}
