import { describe, expect, it, vi } from "vitest";
import {
  REPO_REQUIRED_ENV,
  VPS_BOOTSTRAP_SCRIPT_PATH,
  VPS_REPO_PATH
} from "@/lib/hostinger/provision";
import {
  bootstrapFreshBox,
  bootstrapTargetFromProvision,
  buildBootstrapSshCommand
} from "@/lib/hostinger/fresh-box-bootstrap";
import type { ProvisionVpsForBusinessResult } from "@/lib/hostinger/provision";

describe("buildBootstrapSshCommand", () => {
  it("spools stdin before the cloud-init wait when a repo archive is staged", () => {
    const command = buildBootstrapSshCommand("abc", true);
    const catAt = command.indexOf('cat > "$archive_spool"');
    const waitAt = command.indexOf("cloud-init status --wait");
    const tarAt = command.indexOf("tar -xz");
    expect(catAt).toBeGreaterThanOrEqual(0);
    expect(waitAt).toBeGreaterThan(catAt);
    expect(tarAt).toBeGreaterThan(waitAt);
    expect(command).toContain("archive_spool=$(mktemp)");
    expect(command).toContain("{ cloud-init status --wait 2>/dev/null || true; }");
    expect(command).toContain(`base64 -d < "$archive_spool" | tar -xz --strip-components=1 -C ${VPS_REPO_PATH}`);
    expect(command).toContain('stage_status=$?; rm -f "$archive_spool"');
    expect(command).toContain('[ "$stage_status" -eq 0 ]');
    expect(command).toContain(`${REPO_REQUIRED_ENV}=1`);
    expect(command).toContain(`rm -f ${VPS_BOOTSTRAP_SCRIPT_PATH}`);
    expect(command).toContain("bootstrap_status=$?");
    expect(command).toContain("exit $bootstrap_status");
  });

  it("does not read stdin when there is no archive to stage", () => {
    const command = buildBootstrapSshCommand("abc", false);
    expect(command.startsWith("cloud-init status --wait 2>/dev/null || true; ")).toBe(true);
    expect(command).not.toContain("cat >");
    expect(command).not.toContain("tar -xz");
    expect(command).toContain("printf '%s' 'abc'");
    expect(command).toContain(`${REPO_REQUIRED_ENV}=1`);
  });
});

describe("bootstrapFreshBox", () => {
  const box = {
    host: "203.0.113.10",
    username: "root",
    privateKeyPem: "pem",
    tier: "standard" as const,
    vpsSize: "kvm2" as const,
    repoArchive: Buffer.from("tar-bytes"),
    sshKeyRow: { id: "key-1", host_key_fingerprint: null }
  };

  it("sends the archive on stdin and keeps it out of the command", async () => {
    const remoteExec = vi.fn().mockResolvedValue({
      exitCode: 0,
      signal: null,
      stdout: "ok",
      stderr: ""
    });
    await bootstrapFreshBox({ ...box, remoteExec });
    const call = remoteExec.mock.calls[0][0] as { command: string; stdin?: string; sshKeyRow?: { id: string } };
    expect(call.stdin).toBe(box.repoArchive.toString("base64"));
    expect(call.command).not.toContain("tar-bytes");
    expect(call.command.indexOf('cat > "$archive_spool"')).toBeLessThan(
      call.command.indexOf("cloud-init status --wait")
    );
    expect(call.sshKeyRow).toEqual(box.sshKeyRow);
    expect(call.command).toContain("tar -xz");
  });

  it("omits the key row when the caller has none", async () => {
    const remoteExec = vi.fn().mockResolvedValue({
      exitCode: 0,
      signal: null,
      stdout: "",
      stderr: ""
    });
    const { sshKeyRow: _ignored, ...withoutKey } = box;
    await bootstrapFreshBox({ ...withoutKey, remoteExec });
    const call = remoteExec.mock.calls[0][0] as { sshKeyRow?: unknown };
    expect(call.sshKeyRow).toBeUndefined();
  });

  it("reads the ssh target from a provision result", () => {
    const result = {
      virtualMachineId: 7,
      publicIp: "203.0.113.9",
      sshUsername: "root",
      sshKey: { id: "k", private_key_pem: "pem", host_key_fingerprint: null },
      publicKeyId: null,
      postInstallScriptId: null,
      hostingerBillingSubscriptionId: null
    } as ProvisionVpsForBusinessResult;
    expect(bootstrapTargetFromProvision(result)).toEqual({
      host: "203.0.113.9",
      username: "root",
      privateKeyPem: "pem",
      sshKeyRow: result.sshKey
    });
  });

  it("throws the remote tail when bootstrap exits non-zero", async () => {
    const remoteExec = vi.fn().mockResolvedValue({
      exitCode: 5,
      signal: null,
      stdout: "stdout-tail",
      stderr: "stderr-tail"
    });
    await expect(bootstrapFreshBox({ ...box, remoteExec })).rejects.toThrow(
      /VPS bootstrap failed \(exit 5\): stderr-tail/
    );
  });

  it("uses stdout when stderr is empty, and a placeholder when both are empty", async () => {
    const remoteExec = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 2, signal: null, stdout: "only-out", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 3, signal: null, stdout: "", stderr: "" });
    await expect(bootstrapFreshBox({ ...box, remoteExec })).rejects.toThrow(/only-out/);
    await expect(bootstrapFreshBox({ ...box, remoteExec })).rejects.toThrow(/<no output>/);
  });
});
