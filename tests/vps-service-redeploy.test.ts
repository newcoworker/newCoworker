import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/hostinger/ssh", () => ({ sshExec: vi.fn() }));

import { packUstar } from "@/lib/vps/ustar";
import {
  redeployVpsService,
  VPS_SERVICES,
  type VpsServiceSpec
} from "@/lib/vps/vps-service-redeploy";
import {
  sshExec,
  type SshExecOptions,
  type SshExecResult
} from "@/lib/hostinger/ssh";
import { promises as fs } from "node:fs";

const TARGET = {
  host: "203.0.113.10",
  username: "root",
  privateKeyPem: "key"
};

beforeEach(() => {
  vi.clearAllMocks();
  // redeployVpsService takes the commit from the environment; "unknown" is
  // rejected by buildServiceRemoteScript's hex-sha guard.
  process.env.VERCEL_GIT_COMMIT_SHA = "abc1234";
  vi.mocked(sshExec).mockResolvedValue({
    exitCode: 0,
    signal: null,
    stdout: "done",
    stderr: ""
  });
});

function archiveFromStdin(stdin: string): Buffer {
  const begin = "<<'VPS_SERVICE_ARCHIVE_EOF'\n";
  const start = stdin.indexOf(begin);
  if (start < 0) throw new Error("archive heredoc missing");
  const body = stdin.slice(start + begin.length);
  const end = body.indexOf("\nVPS_SERVICE_ARCHIVE_EOF");
  if (end < 0) throw new Error("archive heredoc end missing");
  return Buffer.from(body.slice(0, end), "base64");
}

function tarList(archive: Buffer): string[] {
  const dir = mkdtempSync(join(tmpdir(), "ustar-list-"));
  try {
    const tarPath = join(dir, "src.tar");
    writeFileSync(tarPath, archive);
    return execFileSync("tar", ["-tf", tarPath], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type HeaderInfo = {
  name: string;
  prefix: string;
  typeflag: string;
  mode: number;
  size: number;
};

function readHeaders(archive: Buffer): { headers: HeaderInfo[]; endOffset: number } {
  const headers: HeaderInfo[] = [];
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const name = block.subarray(0, 100).toString("utf8").split("\0")[0] ?? "";
    const prefix = block.subarray(345, 500).toString("utf8").split("\0")[0] ?? "";
    const typeflag = String.fromCharCode(block[156] ?? 0);
    const mode = Number.parseInt(
      (block.subarray(100, 108).toString("utf8").split("\0")[0] ?? "").trim(),
      8
    );
    const size = Number.parseInt(
      (block.subarray(124, 136).toString("utf8").split("\0")[0] ?? "").trim(),
      8
    );
    headers.push({ name, prefix, typeflag, mode, size });
    offset += 512;
    if (typeflag !== "5") offset += Math.ceil(size / 512) * 512;
  }
  return { headers, endOffset: offset };
}

function extractArchive(archive: Buffer): { dest: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ustar-out-"));
  const tarPath = join(dir, "src.tar");
  const dest = join(dir, "tree");
  writeFileSync(tarPath, archive);
  execFileSync("mkdir", ["-p", dest]);
  execFileSync("tar", ["-xp", "-f", tarPath, "-C", dest]);
  return {
    dest,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

describe("redeployVpsService", () => {
  it("packs, builds script, and runs via ssh", async () => {
    const onLog = vi.fn();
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
    expect(result.commit).toBe("abc1234");
    expect(result.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(vi.mocked(sshExec)).toHaveBeenCalledTimes(1);
    const sshArgs = vi.mocked(sshExec).mock.calls[0][0] as { stdin: string };
    expect(sshArgs.stdin).toContain("voice-bridge");
    const archive = archiveFromStdin(sshArgs.stdin);
    expect(createHash("sha256").update(archive).digest("hex")).toBe(result.archiveSha256);
    expect(tarList(archive).some((entry) => entry.replace(/\/$/, "") === "vps/voice-bridge/src/index.ts")).toBe(
      true
    );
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
    expect(result.outputTail).toBe("exitCode=1");
  });

  it("keeps the remote output when a rebuild exits non-zero", async () => {
    vi.mocked(sshExec).mockImplementation(async (opts: SshExecOptions) => {
      opts.onStdout?.("compose failed");
      return { exitCode: 2, signal: null, stdout: "", stderr: "" };
    });
    const result = await redeployVpsService({
      spec: VPS_SERVICES["chat-worker"],
      target: TARGET
    });
    expect(result.ok).toBe(false);
    expect(result.outputTail).toContain("compose failed");
  });

  it("packs chat-worker plus heartbeat.sh and does not ask the box to git fetch", async () => {
    const result = await redeployVpsService({
      spec: VPS_SERVICES["chat-worker"],
      target: TARGET
    });
    expect(result.ok).toBe(true);
    expect(result.outputTail).toBe("");
    const sshArgs = vi.mocked(sshExec).mock.calls[0]?.[0];
    expect(sshArgs?.command).toBe("bash -s");
    const stdin = sshArgs?.stdin ?? "";
    expect(stdin).toContain("MEMORY_CAPTURE");
    expect(stdin).toContain("reconcile capture env");
    expect(stdin).not.toContain("git fetch");
    expect(stdin).not.toContain("FETCH_HEAD");
    const names = tarList(archiveFromStdin(stdin));
    expect(names).toContain("vps/chat-worker/worker.mjs");
    expect(names).toContain("vps/scripts/heartbeat.sh");
  });

  it("ships a caller-supplied archive and does not read the service tree", async () => {
    const archiveBase64 = Buffer.from("caller-tar").toString("base64");
    const commit = "b".repeat(40);
    const result = await redeployVpsService({
      spec: { ...VPS_SERVICES["chat-worker"], sourceDir: "vps/does-not-exist-chat-worker" },
      target: TARGET,
      source: { commit, archiveBase64 }
    });
    expect(result.ok).toBe(true);
    expect(result.commit).toBe(commit);
    expect(result.archiveSha256).toBe(createHash("sha256").update(Buffer.from("caller-tar")).digest("hex"));
    const stdin = vi.mocked(sshExec).mock.calls[0]?.[0].stdin ?? "";
    expect(stdin).toContain(commit);
    expect(stdin).toContain(archiveBase64);
  });

  it("rejects an unsafe supplied archive before SSH", async () => {
    await expect(
      redeployVpsService({
        spec: VPS_SERVICES["chat-worker"],
        target: TARGET,
        source: { commit: "not a sha", archiveBase64: Buffer.from("x").toString("base64") }
      })
    ).rejects.toThrow(/unsafe commit/);
    await expect(
      redeployVpsService({
        spec: VPS_SERVICES["chat-worker"],
        target: TARGET,
        source: { commit: "c".repeat(40), archiveBase64: "not base64!!!" }
      })
    ).rejects.toThrow(/not base64/);
    expect(vi.mocked(sshExec)).not.toHaveBeenCalled();
  });

  it("throws when archive is empty", async () => {
    const root = await mkdtemp(join(process.cwd(), "vps", "ustar-test-"));
    const sourceDir = `vps/${basename(root)}`;
    try {
      await writeFile(join(root, "marker.txt"), "PACK_MARKER");
      await writeFile(join(root, ".env"), "secret");
      await expect(
        redeployVpsService({
          spec: {
            ...VPS_SERVICES["aiflow-render"],
            sourceDir,
            codeMarker: { file: "marker.txt", marker: "PACK_MARKER" },
            extraExcludes: ["marker.txt"]
          },
          target: TARGET
        })
      ).rejects.toThrow(
        "failed to pack aiflow-render source: packed aiflow-render archive is empty"
      );
      expect(vi.mocked(sshExec)).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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
    await expect(
      redeployVpsService({
        spec: {
          ...VPS_SERVICES["voice-bridge"],
          codeMarker: { file: "no-such-marker.ts", marker: "x" }
        },
        target: TARGET
      })
    ).rejects.toThrow(
      /not found in this deployment bundle[\s\S]*next\.config\.ts outputFileTracingIncludes/
    );
  });

  it("throws when marker is missing from source", async () => {
    await expect(
      redeployVpsService({
        spec: {
          ...VPS_SERVICES["voice-bridge"],
          codeMarker: { file: "src/index.ts", marker: "MARKER_NOT_IN_SOURCE_9f3a" }
        },
        target: TARGET
      })
    ).rejects.toThrow("missing its code marker");
  });

  it("wraps a non-Error packing failure with the service key", async () => {
    const root = await mkdtemp(join(process.cwd(), "vps", "ustar-test-"));
    const sourceDir = `vps/${basename(root)}`;
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "index.ts"), 'from("contacts")');
    const spy = vi.spyOn(fs, "readdir").mockRejectedValueOnce("disk exploded");
    try {
      await expect(
        redeployVpsService({
          spec: { ...VPS_SERVICES["voice-bridge"], sourceDir },
          target: TARGET
        })
      ).rejects.toThrow("failed to pack voice-bridge source: disk exploded");
    } finally {
      spy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to pack a symlink", async () => {
    const root = await mkdtemp(join(process.cwd(), "vps", "ustar-test-"));
    const sourceDir = `vps/${basename(root)}`;
    try {
      await mkdir(join(root, "src"));
      await writeFile(join(root, "src", "index.ts"), 'from("contacts")');
      await symlink("src/index.ts", join(root, "alias.ts"));
      await expect(
        redeployVpsService({
          spec: { ...VPS_SERVICES["voice-bridge"], sourceDir },
          target: TARGET
        })
      ).rejects.toThrow(
        new RegExp(`failed to pack voice-bridge source: refusing to pack non-regular file ${sourceDir}/alias.ts`)
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a path the ustar prefix field cannot hold", async () => {
    const root = await mkdtemp(join(process.cwd(), "vps", "ustar-test-"));
    const sourceDir = `vps/${basename(root)}`;
    try {
      await mkdir(join(root, "src"));
      await writeFile(join(root, "src", "index.ts"), 'from("contacts")');
      await writeFile(join(root, `${"f".repeat(101)}.txt`), "too-long");
      await expect(
        redeployVpsService({
          spec: { ...VPS_SERVICES["voice-bridge"], sourceDir },
          target: TARGET
        })
      ).rejects.toThrow(/failed to pack voice-bridge source: tar path is too long for ustar/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses an extra file that is unsafe, duplicated, missing, not a file, or empty", async () => {
    const root = await mkdtemp(join(process.cwd(), "vps", "ustar-extra-"));
    const sourceDir = `vps/${basename(root)}`;
    const spec = {
      ...VPS_SERVICES["voice-bridge"],
      sourceDir,
      codeMarker: { file: "marker.txt", marker: "PACK_MARKER" }
    };
    try {
      await writeFile(join(root, "marker.txt"), "PACK_MARKER");
      await expect(
        redeployVpsService({ spec: { ...spec, extraFiles: ["not-vps/file.sh"] }, target: TARGET })
      ).rejects.toThrow(/unsafe VPS extra file/);
      await expect(
        redeployVpsService({ spec: { ...spec, extraFiles: ["vps/foo/../secret.sh"] }, target: TARGET })
      ).rejects.toThrow(/unsafe VPS extra file/);
      await expect(
        redeployVpsService({ spec: { ...spec, extraFiles: ["vps/foo/"] }, target: TARGET })
      ).rejects.toThrow(/unsafe VPS extra file/);
      await expect(
        redeployVpsService({ spec: { ...spec, extraFiles: [sourceDir] }, target: TARGET })
      ).rejects.toThrow(/Refusing to pack it twice/);
      await expect(
        redeployVpsService({ spec: { ...spec, extraFiles: [`${sourceDir}/marker.txt`] }, target: TARGET })
      ).rejects.toThrow(/Refusing to pack it twice/);
      await expect(
        redeployVpsService({
          spec: { ...spec, extraFiles: ["vps/scripts/no-such-heartbeat-9f3a.sh"] },
          target: TARGET
        })
      ).rejects.toThrow(/not found in this deployment bundle/);
      await expect(
        redeployVpsService({ spec: { ...spec, extraFiles: ["vps/scripts"] }, target: TARGET })
      ).rejects.toThrow(/refusing to pack non-regular file/);
      const emptyName = `empty-${basename(root)}.sh`;
      await writeFile(join(process.cwd(), "vps", emptyName), "");
      try {
        await expect(
          redeployVpsService({ spec: { ...spec, extraFiles: [`vps/${emptyName}`] }, target: TARGET })
        ).rejects.toThrow(/is empty/);
      } finally {
        await rm(join(process.cwd(), "vps", emptyName), { force: true });
      }
      expect(vi.mocked(sshExec)).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("service archive round trip", () => {
  it("extracts with system tar: paths, contents, modes, excludes, and long names", async () => {
    const root = await mkdtemp(join(process.cwd(), "vps", "ustar-test-"));
    const sourceDir = `vps/${basename(root)}`;
    const longDir = "d".repeat(80);
    const longFile = `${"f".repeat(40)}.txt`;
    const spec: VpsServiceSpec = {
      key: "voice-bridge",
      sourceDir,
      destDir: "/opt/voice-bridge",
      container: "voice-bridge",
      healthPort: 8090,
      codeMarker: { file: "src/index.ts", marker: "PACK_MARKER" },
      extraExcludes: [
        `${sourceDir}/skip-whole.txt`,
        "notes/drop.txt",
        "src/nested"
      ]
    };
    try {
      await mkdir(join(root, "src", longDir), { recursive: true });
      await mkdir(join(root, "src", "nested"), { recursive: true });
      await mkdir(join(root, "keep"));
      await mkdir(join(root, "notes"));
      await mkdir(join(root, "notnode_modules"));
      await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
      await mkdir(join(root, "dist"));
      await mkdir(join(root, ".git"));
      await writeFile(join(root, "src", "index.ts"), "PACK_MARKER\n");
      await writeFile(join(root, "src", "run.sh"), "#!/bin/sh\necho hi\n");
      await chmod(join(root, "src", "run.sh"), 0o755);
      await writeFile(join(root, "src", "empty.txt"), "");
      await writeFile(join(root, "src", "block.txt"), "B".repeat(512));
      await writeFile(join(root, "src", "odd.txt"), "hello");
      await chmod(join(root, "src", "odd.txt"), 0o666);
      await writeFile(join(root, "src", longDir, longFile), "LONG_OK");
      await writeFile(join(root, "src", "nested", "secret.txt"), "UNIQUE_NESTED_SECRET");
      await writeFile(join(root, "src", "nested-ok.txt"), "nested-ok");
      await writeFile(join(root, "keep", "plain.txt"), "plain");
      await chmod(join(root, "keep", "plain.txt"), 0o640);
      await chmod(join(root, "keep"), 0o707);
      await writeFile(join(root, "aaa.txt"), "a");
      await writeFile(join(root, "zzz.txt"), "z");
      await writeFile(join(root, ".gitignore"), "node_modules\n");
      await writeFile(join(root, ".env"), "UNIQUE_ENV_SECRET");
      await writeFile(join(root, ".git", "config"), "UNIQUE_GIT_SECRET");
      await writeFile(join(root, "node_modules", "pkg", "x.js"), "UNIQUE_NM_SECRET");
      await writeFile(join(root, "dist", "out.js"), "UNIQUE_DIST_SECRET");
      await writeFile(join(root, "notnode_modules", "a.txt"), "keep-nm");
      await writeFile(join(root, "notes", "drop.txt"), "UNIQUE_DROP_SECRET");
      await writeFile(join(root, "notes", "drop.txt.bak"), "drop-bak");
      await writeFile(join(root, "notes", "keep.txt"), "notes-keep");
      await mkdir(join(root, "other", "notes"), { recursive: true });
      await writeFile(join(root, "other", "notes", "drop.txt"), "UNIQUE_DROP_SECRET_2");
      await writeFile(join(root, "skip-whole.txt"), "UNIQUE_SKIP_SECRET");

      const first = await redeployVpsService({ spec, target: TARGET });
      const second = await redeployVpsService({ spec, target: TARGET });
      expect(first.archiveSha256).toBe(second.archiveSha256);

      const stdin = vi.mocked(sshExec).mock.calls[0][0].stdin ?? "";
      const archive = archiveFromStdin(stdin);
      expect(createHash("sha256").update(archive).digest("hex")).toBe(first.archiveSha256);
      expect(archive.includes(Buffer.from("UNIQUE_ENV_SECRET"))).toBe(false);
      expect(archive.includes(Buffer.from("UNIQUE_GIT_SECRET"))).toBe(false);
      expect(archive.includes(Buffer.from("UNIQUE_NM_SECRET"))).toBe(false);
      expect(archive.includes(Buffer.from("UNIQUE_DIST_SECRET"))).toBe(false);
      expect(archive.includes(Buffer.from("UNIQUE_DROP_SECRET"))).toBe(false);
      expect(archive.includes(Buffer.from("UNIQUE_NESTED_SECRET"))).toBe(false);
      expect(archive.includes(Buffer.from("UNIQUE_SKIP_SECRET"))).toBe(false);

      const { headers, endOffset } = readHeaders(archive);
      expect(archive.length - endOffset).toBe(1024);
      expect(archive.subarray(endOffset).every((byte) => byte === 0)).toBe(true);
      expect(archive.includes(Buffer.from("././@LongLink"))).toBe(false);
      const longMember = headers.find((item) => item.name === longFile);
      expect(longMember).toBeDefined();
      expect(longMember?.prefix.endsWith(longDir)).toBe(true);
      expect(headers.some((item) => item.typeflag === "5" && item.name.endsWith("keep"))).toBe(true);
      expect(headers.find((item) => item.name.endsWith("/run.sh"))?.mode).toBe(0o755);
      expect(headers.every((item) => item.name.length <= 100 && item.prefix.length <= 155)).toBe(true);

      const listing = tarList(archive);
      const normalized = listing.map((entry) => entry.replace(/\/$/, ""));
      const sorted = [...normalized].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      expect(normalized).toEqual(sorted);
      const segments = (entry: string) => entry.split("/");
      expect(listing.some((entry) => segments(entry).includes("node_modules"))).toBe(false);
      expect(listing.some((entry) => segments(entry).includes("dist"))).toBe(false);
      expect(listing.some((entry) => segments(entry).includes(".git"))).toBe(false);
      expect(listing.some((entry) => segments(entry).includes(".env"))).toBe(false);
      expect(normalized).toContain(`${sourceDir}/.gitignore`);
      expect(normalized).toContain(`${sourceDir}/notnode_modules/a.txt`);
      expect(normalized).toContain(`${sourceDir}/notes/drop.txt.bak`);
      expect(normalized).toContain(`${sourceDir}/src/nested-ok.txt`);
      expect(normalized).not.toContain(`${sourceDir}/notes/drop.txt`);
      expect(normalized).not.toContain(`${sourceDir}/other/notes/drop.txt`);
      expect(normalized).not.toContain(`${sourceDir}/skip-whole.txt`);
      expect(normalized).not.toContain(`${sourceDir}/src/nested/secret.txt`);
      expect(normalized).toContain(`${sourceDir}/src/${longDir}/${longFile}`);

      const extracted = extractArchive(archive);
      try {
        const read = (rel: string) => readFileSync(join(extracted.dest, rel));
        const modeOf = (rel: string) => statSync(join(extracted.dest, rel)).mode & 0o777;
        expect(read(`${sourceDir}/src/index.ts`).toString("utf8")).toBe("PACK_MARKER\n");
        expect(read(`${sourceDir}/src/run.sh`).toString("utf8")).toBe("#!/bin/sh\necho hi\n");
        expect(modeOf(`${sourceDir}/src/run.sh`)).toBe(0o755);
        const packedMtime = Math.floor(statSync(join(root, "src", "run.sh")).mtimeMs / 1000);
        expect(Math.floor(statSync(join(extracted.dest, sourceDir, "src", "run.sh")).mtimeMs / 1000)).toBe(
          packedMtime
        );
        expect(read(`${sourceDir}/src/empty.txt`).length).toBe(0);
        expect(read(`${sourceDir}/src/block.txt`).equals(Buffer.from("B".repeat(512)))).toBe(true);
        expect(read(`${sourceDir}/src/odd.txt`).toString("utf8")).toBe("hello");
        expect(modeOf(`${sourceDir}/src/odd.txt`)).toBe(0o666);
        expect(read(`${sourceDir}/keep/plain.txt`).toString("utf8")).toBe("plain");
        expect(modeOf(`${sourceDir}/keep/plain.txt`)).toBe(0o640);
        expect(modeOf(`${sourceDir}/keep`)).toBe(0o707);
        expect(read(`${sourceDir}/src/${longDir}/${longFile}`).toString("utf8")).toBe("LONG_OK");
        expect(read(`${sourceDir}/notnode_modules/a.txt`).toString("utf8")).toBe("keep-nm");
      } finally {
        extracted.cleanup();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("packUstar", () => {
  it("stores a 100-byte name with no prefix and extracts it", () => {
    const name = "n".repeat(100);
    const archive = packUstar([{ path: name, mode: 0o644, data: Buffer.from("z") }]);
    expect(archive.subarray(0, 100)).toEqual(Buffer.from(name));
    expect(archive.subarray(257, 263).toString("utf8")).toBe("ustar\0");
    expect(archive.subarray(263, 265).toString("utf8")).toBe("00");
    const extracted = extractArchive(archive);
    try {
      expect(readFileSync(join(extracted.dest, name)).toString("utf8")).toBe("z");
    } finally {
      extracted.cleanup();
    }
  });

  it("uses the prefix field for a path over 100 bytes and extracts it", () => {
    const prefix = "p".repeat(155);
    const name = "n".repeat(100);
    const full = `${prefix}/${name}`;
    const archive = packUstar([{ path: full, mode: 0o755, data: Buffer.from("boundary") }]);
    expect(archive.subarray(0, 100)).toEqual(Buffer.from(name));
    expect(archive.subarray(345, 500)).toEqual(Buffer.from(prefix));
    const split = `aa/${"b".repeat(90)}/${"c".repeat(20)}.txt`;
    const second = packUstar([{ path: split, mode: 0o644, data: Buffer.from("split") }]);
    const extracted = extractArchive(second);
    try {
      expect(readFileSync(join(extracted.dest, split)).toString("utf8")).toBe("split");
      expect((statSync(join(extracted.dest, split)).mode & 0o777) === 0o644).toBe(true);
    } finally {
      extracted.cleanup();
    }
    const boundary = extractArchive(archive);
    try {
      expect(readFileSync(join(boundary.dest, full)).toString("utf8")).toBe("boundary");
      expect(statSync(join(boundary.dest, full)).mode & 0o777).toBe(0o755);
    } finally {
      boundary.cleanup();
    }
  });

  it("sorts entries and treats equal paths as ties", () => {
    const archive = packUstar([
      { path: "b.txt", mode: 0o644, data: Buffer.from("b") },
      { path: "a.txt", mode: 0o644, data: Buffer.from("a") },
      { path: "a.txt", mode: 0o644, data: Buffer.from("a2") }
    ]);
    expect(tarList(archive).filter((entry) => !entry.endsWith("/"))).toEqual(["a.txt", "a.txt", "b.txt"]);
    const onlyDir = packUstar([{ path: "empty-dir", mode: 0o755 }]);
    expect(readHeaders(onlyDir).headers[0]).toMatchObject({
      name: "empty-dir",
      typeflag: "5",
      mode: 0o755,
      size: 0
    });
  });

  it("rejects an empty path, a NUL, and paths that do not fit", () => {
    expect(() => packUstar([{ path: "", mode: 0o644, data: Buffer.from("") }])).toThrow(/tar path is empty/);
    expect(() => packUstar([{ path: "a\0b", mode: 0o644, data: Buffer.from("x") }])).toThrow(/NUL/);
    expect(() =>
      packUstar([{ path: "f".repeat(101), mode: 0o644, data: Buffer.from("x") }])
    ).toThrow(/too long for ustar/);
    expect(() =>
      packUstar([
        {
          path: `${"p".repeat(156)}/${"n".repeat(100)}`,
          mode: 0o644,
          data: Buffer.from("x")
        }
      ])
    ).toThrow(/too long for ustar/);
  });

  it("does not shell out to tar from the redeploy module", () => {
    const src = readFileSync(join(process.cwd(), "src/lib/vps/vps-service-redeploy.ts"), "utf8");
    expect(src).not.toContain("child_process");
    expect(src).not.toContain("execFile");
    expect(src).not.toContain("available on Vercel");
  });
});
