import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/hostinger/ssh", () => ({ sshExec: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn() };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    promises: {
      ...actual.promises,
      readFile: vi.fn(),
      unlink: vi.fn()
    }
  };
});

import { redeployVpsService, VPS_SERVICES } from "@/lib/vps/vps-service-redeploy";
import {
  sshExec,
  type SshExecOptions,
  type SshExecResult
} from "@/lib/hostinger/ssh";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";

const TARGET = {
  host: "203.0.113.10",
  username: "root",
  privateKeyPem: "key"
};

// The stale-code guard reads one marker file per service (each service's
// codeMarker.file under its sourceDir); every other readFile call is the
// packed tar archive. The mock must return marker content for the former
// and archive bytes for the latter, or packServiceSource throws.
const MARKER_FILES = Object.values(VPS_SERVICES).map((s) => s.codeMarker.file);
const MARKER_CONTENT =
  'from("contacts") MEMORY_CAPTURE click_text_while_present';

function isMarkerFile(p: string): boolean {
  return MARKER_FILES.some((f) => p.endsWith(`/${f}`));
}

function markerThen(tar: Buffer) {
  return ((path: unknown) =>
    isMarkerFile(String(path))
      ? Promise.resolve(MARKER_CONTENT)
      : Promise.resolve(tar)) as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fs.readFile).mockImplementation(
    markerThen(Buffer.from("fake-tar-bytes"))
  );
  // redeployVpsService takes the commit from the environment; "unknown" is
  // rejected by buildServiceRemoteScript's hex-sha guard.
  process.env.VERCEL_GIT_COMMIT_SHA = "abc1234";
  vi.mocked(fs.unlink).mockResolvedValue(undefined as never);
  vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
    const cb = args[args.length - 1] as (err: null, stdout: string, stderr: string) => void;
    cb(null, "", "");
  }) as never);
  vi.mocked(sshExec).mockResolvedValue({
    exitCode: 0,
    signal: null,
    stdout: "done",
    stderr: ""
  });
});

describe("redeployVpsService", () => {
  it("packs, builds script, and runs via ssh", async () => {
    const onLog = vi.fn();
    // Make sshExec invoke the onStdout callback to cover onChunk.
    vi.mocked(sshExec).mockImplementation(
      async (opts: SshExecOptions): Promise<SshExecResult> => {
        opts.onStdout?.("out-chunk");
        opts.onStderr?.("err-chunk");
        return { exitCode: 0, signal: null, stdout: "done", stderr: "" };
      }
    );
    const result = await redeployVpsService({
      spec: VPS_SERVICES["voice-bridge"],
      target: TARGET,
      onLog
    });
    expect(result.ok).toBe(true);
    expect(result.commit).toBeDefined();
    expect(result.archiveSha256).toBeDefined();
    expect(vi.mocked(execFile)).toHaveBeenCalled();
    expect(vi.mocked(sshExec)).toHaveBeenCalledTimes(1);
    const sshArgs = vi.mocked(sshExec).mock.calls[0][0] as { stdin: string };
    expect(sshArgs.stdin).toContain("voice-bridge");
    expect(onLog).toHaveBeenCalledWith("out-chunk");
    expect(onLog).toHaveBeenCalledWith("err-chunk");
  });

  it("returns failure when ssh fails", async () => {
    vi.mocked(sshExec).mockResolvedValue({
      exitCode: 1,
      signal: null,
      stdout: "",
      stderr: "ssh error"
    });
    const result = await redeployVpsService({
      spec: VPS_SERVICES["chat-worker"],
      target: TARGET
    });
    expect(result.ok).toBe(false);
  });

  it("throws when archive is empty", async () => {
    // Marker read must still succeed so the failure under test is the empty
    // archive, not the stale-code guard.
    vi.mocked(fs.readFile).mockImplementation(markerThen(Buffer.from("")));
    await expect(
      redeployVpsService({
        spec: VPS_SERVICES["aiflow-render"],
        target: TARGET
      })
    ).rejects.toThrow("empty");
  });

  it("refuses a source dir outside vps", async () => {
    await expect(
      redeployVpsService({
        spec: { ...VPS_SERVICES["voice-bridge"], sourceDir: "src/lib" },
        target: TARGET
      })
    ).rejects.toThrow('unsafe VPS source dir "src/lib"');
  });

  it("refuses a source dir that climbs out of vps", async () => {
    await expect(
      redeployVpsService({
        spec: { ...VPS_SERVICES["voice-bridge"], sourceDir: "vps/../src" },
        target: TARGET
      })
    ).rejects.toThrow('unsafe VPS source dir "vps/../src"');
  });

  it("throws when marker file is missing", async () => {
    vi.mocked(fs.readFile).mockImplementation(((path: unknown) =>
      isMarkerFile(String(path))
        ? Promise.reject(new Error("ENOENT"))
        : Promise.resolve(Buffer.from("fake-tar-bytes"))) as never);
    await expect(
      redeployVpsService({
        spec: VPS_SERVICES["voice-bridge"],
        target: TARGET
      })
    ).rejects.toThrow(
      /not found in this deployment bundle[\s\S]*next\.config\.ts outputFileTracingIncludes/
    );
  });

  it("still succeeds when removing the temp archive fails", async () => {
    vi.mocked(fs.unlink).mockRejectedValue(new Error("unlink failed"));
    const result = await redeployVpsService({
      spec: VPS_SERVICES["voice-bridge"],
      target: TARGET
    });
    expect(result.ok).toBe(true);
  });

  it("throws when marker is missing from source", async () => {
    vi.mocked(fs.readFile).mockImplementation(((path: unknown) =>
      isMarkerFile(String(path))
        ? Promise.resolve('{"name":"x"} no marker here')
        : Promise.resolve(Buffer.from("fake-tar-bytes"))) as never);
    await expect(
      redeployVpsService({
        spec: VPS_SERVICES["voice-bridge"],
        target: TARGET
      })
    ).rejects.toThrow("missing its code marker");
  });
});
