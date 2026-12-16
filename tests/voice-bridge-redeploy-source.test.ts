import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildVoiceBridgeRemoteScript,
  resolveVoiceBridgeSource,
  runGit,
  voiceBridgeRefFromArgv,
  voiceBridgeRepoRoot
} from "../debug/voice-bridge-redeploy-source";

type GitRunResult = {
  status: number;
  stdout: Buffer;
  stderr: string;
};

type GitRunner = (args: readonly string[]) => GitRunResult;

/**
 * The fleet voice-bridge redeploy used to `git fetch` on each box. The boxes
 * have an https GitHub remote and no credentials, so fetch failed with
 * "could not read Username for 'https://github.com'" and, because that fetch
 * was not the last command in an `&&` list, `set -e` did not stop the script.
 * rsync then copied the checkout already on the box and docker built it.
 *
 * These tests pin the replacement: the tree comes from the runner's own
 * checkout of the named ref, a missing ref fails before any box is touched,
 * and the script the box runs does not invoke git.
 */

const COMMIT = "a".repeat(40);
const CONTACTS = 'db.from("contacts")\n';

function result(status: number, stdout: string | Buffer, stderr = ""): GitRunResult {
  return {
    status,
    stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
    stderr
  };
}

function recordingGit(overrides: Partial<Record<string, GitRunResult>> = {}): {
  git: GitRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const git: GitRunner = (args) => {
    calls.push([...args]);
    const cmd = args[0] ?? "";
    if (overrides[cmd]) return overrides[cmd];
    if (cmd === "rev-parse") return result(0, `${COMMIT}\n`);
    if (cmd === "show") return result(0, CONTACTS);
    if (cmd === "archive") return result(0, Buffer.from("tar-bytes"));
    if (cmd === "diff") return result(0, "");
    if (cmd === "ls-files") return result(0, "");
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
  return { git, calls };
}

describe("voiceBridgeRefFromArgv", () => {
  it("defaults to origin/main, the ref the old box fetch asked GitHub for", () => {
    expect(voiceBridgeRefFromArgv(["node", "redeploy-voice-bridge.ts", "--all", "--dry-run"])).toBe(
      "origin/main"
    );
  });

  it("reads --ref when the runner names a commit it already has", () => {
    expect(voiceBridgeRefFromArgv(["--ref", COMMIT, "--all"])).toBe(COMMIT);
    expect(voiceBridgeRefFromArgv(["--ref", "HEAD"])).toBe("HEAD");
  });

  it("rejects a missing value, an option, and anything unsafe to hand to git", () => {
    expect(() => voiceBridgeRefFromArgv(["--ref"])).toThrow(/--ref requires/);
    expect(() => voiceBridgeRefFromArgv(["--ref", "--dry-run"])).toThrow(/--ref requires/);
    expect(() => voiceBridgeRefFromArgv(["--ref", "origin/main;touch /tmp/x"])).toThrow(/unsafe git ref/);
    expect(() => voiceBridgeRefFromArgv(["--ref", "--upload-pack=evil"])).toThrow(/--ref requires/);
    expect(() => voiceBridgeRefFromArgv(["--ref", "main..other"])).toThrow(/unsafe git ref/);
  });
});

describe("resolveVoiceBridgeSource", () => {
  it("archives vps/voice-bridge at the commit the runner already has", () => {
    const { git, calls } = recordingGit();
    const source = resolveVoiceBridgeSource("origin/main", git);
    expect(source).toEqual({
      ref: "origin/main",
      commit: COMMIT,
      archiveBase64: Buffer.from("tar-bytes").toString("base64"),
      worktreeDiffers: false
    });
    expect(calls.map((args) => args.join(" "))).toEqual([
      "rev-parse --verify --end-of-options origin/main^{commit}",
      `show ${COMMIT}:vps/voice-bridge/src/index.ts`,
      `archive --format=tar ${COMMIT} vps/voice-bridge`,
      `diff --quiet ${COMMIT} -- vps/voice-bridge`,
      "ls-files --others --exclude-standard -- vps/voice-bridge"
    ]);
    expect(calls.some((args) => args[0] === "fetch")).toBe(false);
  });

  it("fails when the runner does not have the ref, and does not build an archive", () => {
    const { git, calls } = recordingGit({
      "rev-parse": result(128, "", "fatal: Needed a single revision")
    });
    expect(() => resolveVoiceBridgeSource("origin/main", git)).toThrow(
      /does not have git ref "origin\/main"[\s\S]*Refusing to deploy/
    );
    expect(calls.map((args) => args[0])).toEqual(["rev-parse"]);
  });

  it("fails when rev-parse does not return a commit sha", () => {
    const { git } = recordingGit({ "rev-parse": result(0, "not-a-sha\n") });
    expect(() => resolveVoiceBridgeSource("HEAD", git)).toThrow(/did not return a commit sha/);
  });

  it("fails when that commit has no voice-bridge source, before archiving", () => {
    const { git, calls } = recordingGit({
      show: result(128, "", "fatal: path does not exist")
    });
    expect(() => resolveVoiceBridgeSource("HEAD", git)).toThrow(
      new RegExp(`${COMMIT} has no vps/voice-bridge/src/index.ts`)
    );
    expect(calls.map((args) => args[0])).toEqual(["rev-parse", "show"]);
  });

  it("fails when the committed bridge does not read contacts, before archiving", () => {
    const { git, calls } = recordingGit({ show: result(0, "customer_memories only\n") });
    expect(() => resolveVoiceBridgeSource("HEAD", git)).toThrow(/does not read the contacts table/);
    expect(calls.map((args) => args[0])).not.toContain("archive");
  });

  it("fails when git archive returns nothing", () => {
    const { git } = recordingGit({ archive: result(0, Buffer.alloc(0)) });
    expect(() => resolveVoiceBridgeSource("HEAD", git)).toThrow(/git archive/);
    const failed = recordingGit({ archive: result(1, Buffer.alloc(0), "fatal: not a tree") });
    expect(() => resolveVoiceBridgeSource("HEAD", failed.git)).toThrow(/not a tree/);
  });

  it("reports a dirty working tree without shipping it", () => {
    const dirty = recordingGit({ diff: result(1, "") });
    expect(resolveVoiceBridgeSource("HEAD", dirty.git).worktreeDiffers).toBe(true);
    const untracked = recordingGit({
      "ls-files": result(0, "vps/voice-bridge/scratch.ts\n")
    });
    expect(resolveVoiceBridgeSource("HEAD", untracked.git).worktreeDiffers).toBe(true);
  });

  it("fails when the working-tree comparison itself fails", () => {
    const diff = recordingGit({ diff: result(129, "", "bad diff") });
    expect(() => resolveVoiceBridgeSource("HEAD", diff.git)).toThrow(/working tree/);
    const untracked = recordingGit({ "ls-files": result(1, "", "bad ls") });
    expect(() => resolveVoiceBridgeSource("HEAD", untracked.git)).toThrow(/untracked/);
  });

  it("refuses an unsafe ref before running git", () => {
    const { git, calls } = recordingGit();
    expect(() => resolveVoiceBridgeSource("origin/main && true", git)).toThrow(/unsafe git ref/);
    expect(calls).toEqual([]);
  });

  it("reads the real checkout: the archive is git archive of that commit, not the box", () => {
    const root = voiceBridgeRepoRoot();
    const source = resolveVoiceBridgeSource("HEAD", runGit(root));
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(source.ref).toBe("HEAD");
    const expected = execFileSync("git", ["archive", "--format=tar", source.commit, "vps/voice-bridge"], {
      cwd: root,
      maxBuffer: 16 * 1024 * 1024
    });
    expect(Buffer.from(source.archiveBase64, "base64").equals(expected)).toBe(true);
    const script = buildVoiceBridgeRemoteScript(source);
    expect(script).toContain(source.commit);
    expect(script.split("\n").some((line) => /^\s*git\b/.test(line))).toBe(false);
  });

  it("fails for real when the named ref is not in this checkout", () => {
    expect(() =>
      resolveVoiceBridgeSource("not-a-real-ref-voice-bridge-5eed", runGit(voiceBridgeRepoRoot()))
    ).toThrow(/Refusing to deploy/);
  });
});

describe("buildVoiceBridgeRemoteScript", () => {
  const archiveBase64 = Buffer.from("tar-bytes").toString("base64");

  it("installs the runner archive and never asks the box to fetch", () => {
    const script = buildVoiceBridgeRemoteScript({ commit: COMMIT, archiveBase64 });
    expect(script).toContain("set -euo pipefail");
    expect(script).toContain(COMMIT);
    expect(script).toContain(archiveBase64);
    expect(script).toContain('from("contacts")');
    expect(script).toContain("--exclude .env");
    expect(script).toContain("--exclude node_modules");
    expect(script).toContain("--exclude dist");
    expect(script).toContain("docker compose up -d --build --force-recreate");
    expect(script).toContain("http://127.0.0.1:8090/");
    expect(script).toContain('"$DEST/.env"');
    expect(script.split("\n").some((line) => /^\s*git\b/.test(line))).toBe(false);
    expect(script).not.toContain("github.com");
    expect(script).not.toContain("/opt/newcoworker-repo");
    expect(script).not.toContain("&&");
    expect(script).toContain("planPreservedLiveModelEnv");
    expect(script).toContain('"$current_model" = "gemini-3.8-live"');
    expect(script).toContain('"$current_model" = "gemini-3.1-flash-live-preview"'); // pragma: allowlist secret
    expect(script).toContain('"$current_keep" = "1"');
    expect(script).not.toContain('"$keep_model" = "1"');
    expect(script).toContain('next_model="gemini-live-1"');
    expect(script).toContain("ENTERPRISE_LIVE_MODEL=''");
  });

  it("embeds an enterprise live pin and refuses a value that could break the script", () => {
    const script = buildVoiceBridgeRemoteScript({
      commit: COMMIT,
      archiveBase64,
      enterpriseLiveModel: "gemini-3.8-live"
    });
    expect(script).toContain("ENTERPRISE_LIVE_MODEL='gemini-3.8-live'");
    expect(script).toContain('"$ENTERPRISE_LIVE_MODEL" = "gemini-3.8-live"');
    expect(script).toContain('"$ENTERPRISE_LIVE_MODEL" = "gemini-3.1-flash-live-preview"'); // pragma: allowlist secret
    expect(() =>
      buildVoiceBridgeRemoteScript({
        commit: COMMIT,
        archiveBase64,
        enterpriseLiveModel: "gemini-live-1'; touch /tmp/x"
      })
    ).toThrow(/refusing to embed/);
  });

  it("migrates a baked preview id in the shell, and keeps it when KEEP=1 or an enterprise pin is set", () => {
    const full = buildVoiceBridgeRemoteScript({ commit: COMMIT, archiveBase64 });
    const start = full.indexOf('current_model=""');
    const end = full.indexOf('echo "GEMINI_LIVE_MODEL=');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const shell = full.slice(start, end);
    expect(shell).toContain("current_keep=");
    expect(shell).not.toContain("&&");

    function migrated(
      envBody: string,
      enterprise = ""
    ): { model: string; keep: string; text: string } {
      const dir = mkdtempSync(join(tmpdir(), "live-model-env-"));
      const envFile = join(dir, ".env");
      writeFileSync(envFile, envBody);
      execFileSync("bash", ["-c", `set -euo pipefail\n${shell}\n`], {
        env: { ...process.env, ENV_FILE: envFile, ENTERPRISE_LIVE_MODEL: enterprise }
      });
      const text = readFileSync(envFile, "utf8");
      const read = (key: string) => {
        const line = text
          .split("\n")
          .filter((row) => row.startsWith(`${key}=`))
          .at(-1);
        return line ? line.slice(key.length + 1) : "";
      };
      return { model: read("GEMINI_LIVE_MODEL"), keep: read("GEMINI_LIVE_KEEP_MODEL"), text };
    }

    const bakedPreview = migrated(
      "STREAM_URL_SIGNING_SECRET=kept\nGEMINI_LIVE_MODEL=gemini-3.1-flash-live-preview\n" // pragma: allowlist secret
    );
    expect(bakedPreview).toMatchObject({ model: "gemini-live-1", keep: "" });
    expect(bakedPreview.text).toContain("STREAM_URL_SIGNING_SECRET=kept");
    expect(
      migrated(
        'GEMINI_LIVE_MODEL="gemini-3.1-flash-live-preview"\nGEMINI_LIVE_KEEP_MODEL=1\n' // pragma: allowlist secret
      )
    ).toMatchObject({ model: "gemini-3.1-flash-live-preview", keep: "1" }); // pragma: allowlist secret
    expect(
      migrated("GEMINI_LIVE_MODEL=gemini-3.8-live\nGEMINI_LIVE_KEEP_MODEL=1\n")
    ).toMatchObject({ model: "gemini-live-1", keep: "" });
    expect(
      migrated("GEMINI_LIVE_MODEL=gemini-live-1\n", "gemini-3.1-flash-live-preview") // pragma: allowlist secret
    ).toMatchObject({ model: "gemini-3.1-flash-live-preview", keep: "1" }); // pragma: allowlist secret
    expect(migrated("GEMINI_LIVE_MODEL=gemini-4-live\n")).toMatchObject({
      model: "gemini-4-live",
      keep: ""
    });
  });

  it("rejects a commit or archive that could break out of the remote script", () => {
    expect(() => buildVoiceBridgeRemoteScript({ commit: "abc", archiveBase64 })).toThrow(/commit sha/);
    expect(() =>
      buildVoiceBridgeRemoteScript({ commit: `${COMMIT}; rm -rf /`, archiveBase64 })
    ).toThrow(/commit sha/);
    expect(() => buildVoiceBridgeRemoteScript({ commit: COMMIT, archiveBase64: "not base64" })).toThrow(
      /base64/
    );
    expect(() => buildVoiceBridgeRemoteScript({ commit: COMMIT, archiveBase64: "" })).toThrow(/base64/);
  });
});

describe("redeploy-voice-bridge script", () => {
  const text = readFileSync(join(__dirname, "../debug/redeploy-voice-bridge.ts"), "utf8");

  it("ships the runner archive over stdin and does not fetch on the box", () => {
    expect(text).toContain("resolveVoiceBridgeSource");
    expect(text).toContain('command: "bash -s"');
    expect(text).toContain("stdin: remoteScript");
    expect(text).not.toMatch(/git -C/);
    expect(text).not.toMatch(/\bgit\s+fetch\b/);
    expect(text).not.toContain("/opt/newcoworker-repo");
  });
});

describe("runGit", () => {
  it("returns a non-zero status when git cannot run in that directory", () => {
    const ran = runGit("/nonexistent/voice-bridge-redeploy-root")(["rev-parse", "HEAD"]);
    expect(ran.status).not.toBe(0);
    expect(ran.stderr.length).toBeGreaterThan(0);
  });

  it("can extract the archived tree with tar, the same way the box will", () => {
    const source = resolveVoiceBridgeSource("HEAD", runGit(voiceBridgeRepoRoot()));
    const extracted = spawnSync("tar", ["-xO", "-f", "-", "vps/voice-bridge/src/index.ts"], {
      input: Buffer.from(source.archiveBase64, "base64"),
      maxBuffer: 16 * 1024 * 1024
    });
    expect(extracted.status).toBe(0);
    expect(extracted.stdout.toString("utf8")).toContain('from("contacts")');
  });
});
