import { describe, expect, it, vi } from "vitest";
import { restartVoiceBridgeContainer } from "@/lib/voice/bridge-auto-recover";
import { VOICE_BRIDGE_RESTART_CMD } from "@/lib/provisioning/voice-bridge-cutover";

const KEY = { private_key_pem: "pem", ssh_username: "ops" };

type ExecArgs = {
  host: string;
  username: string;
  privateKeyPem: string;
  command: string;
  timeoutMs: number;
};

function deps(overrides: Partial<{
  ip: string | null;
  key: { private_key_pem: string; ssh_username?: string | null } | null;
  exitCode: number;
  getVmIp: () => Promise<string | null>;
  getSshKey: () => Promise<{ private_key_pem: string; ssh_username?: string | null } | null>;
  remoteExec: (args: ExecArgs) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}> = {}) {
  const remoteExec = vi.fn(async (_args: ExecArgs) => ({
    exitCode: overrides.exitCode ?? 0,
    stdout: "",
    stderr: ""
  }));
  if (overrides.remoteExec) remoteExec.mockImplementation(overrides.remoteExec);
  return {
    remoteExec,
    getVmIp: overrides.getVmIp
      ? vi.fn(overrides.getVmIp)
      : vi.fn(async () => (overrides.ip === undefined ? "203.0.113.5" : overrides.ip)),
    getSshKey: overrides.getSshKey
      ? vi.fn(overrides.getSshKey)
      : vi.fn(async () => (overrides.key === undefined ? KEY : overrides.key))
  };
}

function execUsername(remoteExec: { mock: { calls: Array<[ExecArgs]> } }): string {
  const call = remoteExec.mock.calls[0];
  if (!call) throw new Error("ssh was not called");
  return call[0].username;
}

describe("restartVoiceBridgeContainer", () => {
  it("refuses a vm id that is not a positive integer", async () => {
    const d = deps();
    await expect(restartVoiceBridgeContainer("abc", d)).resolves.toEqual({
      ok: false,
      detail: "non_numeric_vm_id"
    });
    await expect(restartVoiceBridgeContainer("0", d)).resolves.toEqual({
      ok: false,
      detail: "non_numeric_vm_id"
    });
    expect(d.getVmIp).not.toHaveBeenCalled();
  });

  it("restarts over SSH with the cutover command and a trimmed username", async () => {
    const d = deps({ key: { private_key_pem: "pem", ssh_username: "  ops  " } });
    await expect(restartVoiceBridgeContainer("42", d)).resolves.toEqual({
      ok: true,
      detail: "restarted"
    });
    expect(d.getVmIp).toHaveBeenCalledWith(42);
    expect(d.getSshKey).toHaveBeenCalledWith("42");
    expect(d.remoteExec).toHaveBeenCalledWith({
      host: "203.0.113.5",
      username: "ops",
      privateKeyPem: "pem",
      command: VOICE_BRIDGE_RESTART_CMD,
      timeoutMs: 60_000
    });
  });

  it("defaults a blank username to root", async () => {
    const d = deps({ key: { private_key_pem: "pem", ssh_username: "   " } });
    await restartVoiceBridgeContainer("7", d);
    expect(execUsername(d.remoteExec)).toBe("root");
  });

  it("defaults a missing username to root", async () => {
    const d = deps({ key: { private_key_pem: "pem", ssh_username: null } });
    await restartVoiceBridgeContainer("7", d);
    expect(execUsername(d.remoteExec)).toBe("root");
  });

  it("reports a missing IP without SSHing", async () => {
    const d = deps({ ip: null });
    await expect(restartVoiceBridgeContainer("7", d)).resolves.toEqual({
      ok: false,
      detail: "missing_ip"
    });
    expect(d.remoteExec).not.toHaveBeenCalled();
  });

  it("reports a missing key or an empty private key", async () => {
    const missing = deps({ key: null });
    await expect(restartVoiceBridgeContainer("7", missing)).resolves.toEqual({
      ok: false,
      detail: "missing_ssh_key"
    });
    const empty = deps({ key: { private_key_pem: "", ssh_username: "ops" } });
    await expect(restartVoiceBridgeContainer("7", empty)).resolves.toEqual({
      ok: false,
      detail: "missing_ssh_key"
    });
  });

  it("reports a non-zero exit", async () => {
    const d = deps({ exitCode: 7 });
    await expect(restartVoiceBridgeContainer("7", d)).resolves.toEqual({
      ok: false,
      detail: "exit_7"
    });
  });

  it("returns the error message when SSH throws an Error", async () => {
    const d = deps({
      remoteExec: async () => {
        throw new Error("ssh down");
      }
    });
    await expect(restartVoiceBridgeContainer("7", d)).resolves.toEqual({
      ok: false,
      detail: "ssh down"
    });
  });

  it("uses a fallback detail when the throw is not an Error with a message", async () => {
    const blank = deps({
      remoteExec: async () => {
        throw new Error("");
      }
    });
    await expect(restartVoiceBridgeContainer("7", blank)).resolves.toEqual({
      ok: false,
      detail: "restart_threw"
    });
    const text = deps({
      getVmIp: async () => {
        throw "reset";
      }
    });
    await expect(restartVoiceBridgeContainer("7", text)).resolves.toEqual({
      ok: false,
      detail: "restart_threw"
    });
  });
});
