import { describe, expect, it } from "vitest";
import {
  buildVoiceBridgeRemoteScript,
  deploymentCommitSha
} from "@/lib/vps/voice-bridge-redeploy";

const COMMIT = "d445be7a";
const ARCHIVE = Buffer.from("fake-tar-bytes").toString("base64");

describe("buildVoiceBridgeRemoteScript", () => {
  it("embeds the commit and archive, preserves .env, and health-checks", () => {
    const script = buildVoiceBridgeRemoteScript({ commit: COMMIT, archiveBase64: ARCHIVE });
    expect(script).toContain(`COMMIT='${COMMIT}'`);
    expect(script).toContain(ARCHIVE);
    // .env must exist or we abort (never deploy secrets-less)
    expect(script).toContain("/opt/voice-bridge/.env");
    // rsync preserves secrets and build artifacts
    expect(script).toContain("--exclude .env");
    expect(script).toContain("--exclude node_modules");
    // contacts-awareness guard survives
    expect(script).toContain('from("contacts")');
    // rebuilds only the voice-bridge container
    expect(script).toContain("docker compose up -d --build --force-recreate");
    // health-checks :8090 with retries
    expect(script).toContain("127.0.0.1:8090");
  });

  it("rejects unsafe commit SHAs", () => {
    expect(() =>
      buildVoiceBridgeRemoteScript({
        commit: "main; rm -rf /",
        archiveBase64: ARCHIVE
      })
    ).toThrow();
  });

  it("rejects non-base64 archives", () => {
    expect(() =>
      buildVoiceBridgeRemoteScript({ commit: COMMIT, archiveBase64: "not base64!!!" })
    ).toThrow();
  });
});

describe("deploymentCommitSha", () => {
  it("returns unknown when no env is set", () => {
    const prev = process.env.VERCEL_GIT_COMMIT_SHA;
    delete process.env.VERCEL_GIT_COMMIT_SHA;
    delete process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA;
    expect(deploymentCommitSha()).toBe("unknown");
    if (prev !== undefined) process.env.VERCEL_GIT_COMMIT_SHA = prev;
  });
});
