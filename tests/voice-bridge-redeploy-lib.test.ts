import { describe, expect, it } from "vitest";
import {
  buildServiceRemoteScript,
  deploymentCommitSha,
  VPS_SERVICES
} from "@/lib/vps/vps-service-redeploy";

const COMMIT = "d445be7a";
const ARCHIVE = Buffer.from("fake-tar-bytes").toString("base64");

describe("buildServiceRemoteScript", () => {
  it("voice-bridge: embeds commit/archive, preserves .env, health-checks :8090", () => {
    const script = buildServiceRemoteScript(VPS_SERVICES["voice-bridge"], {
      commit: COMMIT,
      archiveBase64: ARCHIVE
    });
    expect(script).toContain(`COMMIT='${COMMIT}'`);
    expect(script).toContain(ARCHIVE);
    expect(script).toContain("/opt/voice-bridge/.env");
    expect(script).toContain("--exclude .env");
    expect(script).toContain('from("contacts")');
    expect(script).toContain(
      "docker compose up -d --build --force-recreate voice-bridge"
    );
    expect(script).toContain("127.0.0.1:8090");
  });

  it("chat-worker: uses container-running check (no HTTP port)", () => {
    const script = buildServiceRemoteScript(VPS_SERVICES["chat-worker"], {
      commit: COMMIT,
      archiveBase64: ARCHIVE
    });
    expect(script).toContain("/opt/chat-worker");
    expect(script).toContain("docker compose ps chat-worker");
    expect(script).not.toContain("curl -fsS");
  });

  it("aiflow-render: health-checks :8080", () => {
    const script = buildServiceRemoteScript(VPS_SERVICES["aiflow-render"], {
      commit: COMMIT,
      archiveBase64: ARCHIVE
    });
    expect(script).toContain("/opt/aiflow-render");
    expect(script).toContain("127.0.0.1:8080");
    expect(script).toContain("click_text_while_present");
  });

  it("rejects unsafe commit SHAs", () => {
    expect(() =>
      buildServiceRemoteScript(VPS_SERVICES["voice-bridge"], {
        commit: "main; rm -rf /",
        archiveBase64: ARCHIVE
      })
    ).toThrow();
  });

  it("rejects non-base64 archives", () => {
    expect(() =>
      buildServiceRemoteScript(VPS_SERVICES["voice-bridge"], {
        commit: COMMIT,
        archiveBase64: "not base64!!!"
      })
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
