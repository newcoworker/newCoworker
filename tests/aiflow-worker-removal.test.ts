import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * PR #2132 provisioned a per-tenant VPS aiflow-worker that wrote a
 * service-role key into /opt/aiflow-worker/.env on every new tenant box.
 * That worker is removed: no VPS provisions it, no redeploy route serves
 * it, and no registry or tracing entry names it. AiFlow runs keep going
 * through the central Edge Function.
 *
 * These tests pin the removal. They deliberately match the hyphenated
 * worker name only, so the unrelated aiflow-render service (different
 * name, different directory, different route) is untouched by every
 * assertion here.
 */

const repoRoot = join(__dirname, "..");

function readRepoFile(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), "utf8");
}

describe("aiflow-worker removal", () => {
  it("deploy-client.sh has no aiflow-worker block or env knobs", () => {
    const text = readRepoFile("vps/scripts/deploy-client.sh");
    expect(text).not.toContain("aiflow-worker");
    expect(text).not.toContain("AIFLOW_WORKER_");
    expect(text).not.toContain("/opt/aiflow-worker");
    expect(text).not.toContain("aiflow_worker_ready");
  });

  it("the redeploy route registry has no aiflow-worker entry", () => {
    const text = readRepoFile("src/lib/vps/vps-service-redeploy.ts");
    expect(text).not.toContain("aiflow-worker");
    expect(text).not.toContain("/opt/aiflow-worker");
  });

  it("next.config has no redeploy-aiflow-worker tracing entry", () => {
    const text = readRepoFile("next.config.ts");
    expect(text).not.toContain("redeploy-aiflow-worker");
    expect(text).not.toContain("vps/aiflow-worker");
  });

  it("the redeploy-aiflow-worker route file is gone", () => {
    expect(
      existsSync(
        join(
          repoRoot,
          "src/app/api/admin/vps/[businessId]/redeploy-aiflow-worker/route.ts"
        )
      )
    ).toBe(false);
  });

  it("vps/aiflow-worker holds only the retained HEARTBEAT.md reference", () => {
    const dir = join(repoRoot, "vps/aiflow-worker");
    expect(readdirSync(dir).sort()).toEqual(["HEARTBEAT.md"]);
    expect(readRepoFile("vps/aiflow-worker/HEARTBEAT.md")).toContain(
      "Retained as design reference only"
    );
  });

  it("the neighboring services this PR must not touch are still wired", () => {
    const deployText = readRepoFile("vps/scripts/deploy-client.sh");
    expect(deployText).toContain("/opt/voice-bridge/.env");
    expect(deployText).toContain('CHAT_WORKER_DEST="/opt/chat-worker"');
    expect(deployText).toContain("chat_worker_ready");
    expect(deployText).toContain("/opt/rowboat/.env");
    expect(deployText).toContain("data_api_ready");
    const registryText = readRepoFile("src/lib/vps/vps-service-redeploy.ts");
    expect(registryText).toContain('"voice-bridge"');
    expect(registryText).toContain('"chat-worker"');
    expect(registryText).toContain('"aiflow-render"');
    const nextText = readRepoFile("next.config.ts");
    expect(nextText).toContain("redeploy-aiflow-render");
    expect(nextText).toContain("redeploy-voice-bridge");
    expect(nextText).toContain("redeploy-chat-worker");
  });
});
