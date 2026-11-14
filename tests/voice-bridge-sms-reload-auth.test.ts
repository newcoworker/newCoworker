import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { assertCronAuth } from "@/lib/cron-auth";
import { assertVoiceBridgeSmsReloadAuth } from "@/lib/voice-bridge-sms-reload-auth";

const ROOT = join(__dirname, "..");
const ORIGINAL_RELOAD = process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET;
const ORIGINAL_CRON = process.env.INTERNAL_CRON_SECRET;

function req(auth?: string): Request {
  return new Request("https://app.example.com/api/internal/usage-pack-auto-reload-now", {
    method: "POST",
    headers: auth ? { authorization: auth } : {}
  });
}

function filesUnder(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next" || name === "dist") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) filesUnder(path, acc);
    else if (/\.(ts|tsx|sh)$/.test(name)) acc.push(path);
  }
  return acc;
}

beforeEach(() => {
  process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET = "bridge-only-token";
});

afterEach(() => {
  if (ORIGINAL_RELOAD === undefined) delete process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET;
  else process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET = ORIGINAL_RELOAD;
  if (ORIGINAL_CRON === undefined) delete process.env.INTERNAL_CRON_SECRET;
  else process.env.INTERNAL_CRON_SECRET = ORIGINAL_CRON;
});

describe("assertVoiceBridgeSmsReloadAuth", () => {
  it("returns false when no secret is configured", () => {
    delete process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET;
    expect(assertVoiceBridgeSmsReloadAuth(req("Bearer bridge-only-token"))).toBe(false);
  });

  it("returns false without an authorization header", () => {
    expect(assertVoiceBridgeSmsReloadAuth(req())).toBe(false);
  });

  it("returns false for a mismatched token", () => {
    expect(assertVoiceBridgeSmsReloadAuth(req("Bearer wrong"))).toBe(false);
  });

  it("returns true for the matching bearer token", () => {
    expect(assertVoiceBridgeSmsReloadAuth(req("Bearer bridge-only-token"))).toBe(true);
  });

  it("is not accepted as the cron secret", () => {
    process.env.INTERNAL_CRON_SECRET = "cron-secret-value";
    const bridge = req("Bearer bridge-only-token");
    expect(assertVoiceBridgeSmsReloadAuth(bridge)).toBe(true);
    expect(assertCronAuth(bridge)).toBe(false);
    expect(assertCronAuth(req("Bearer cron-secret-value"))).toBe(true);
  });
});

describe("VOICE_BRIDGE_SMS_RELOAD_SECRET scope", () => {
  const secretFiles = new Set([
    "src/lib/voice-bridge-sms-reload-auth.ts",
    "src/app/api/internal/usage-pack-auto-reload-now/route.ts",
    "src/lib/provisioning/orchestrate.ts",
    "src/lib/admin/ops-redact.ts",
    "scripts/lib/deploy-client-run.ts",
    "scripts/redeploy-deploy-client.ts",
    "vps/scripts/deploy-client.sh",
    "vps/voice-bridge/src/index.ts",
    "vps/voice-bridge/src/telnyx-call-actions.ts"
  ]);
  const authFiles = new Set([
    "src/lib/voice-bridge-sms-reload-auth.ts",
    "src/app/api/internal/usage-pack-auto-reload-now/route.ts"
  ]);

  it("names the secret and the checker only on the one endpoint and the deploy path", () => {
    const roots = ["src", "scripts", "supabase/functions", "vps"].map((dir) => join(ROOT, dir));
    const hits: string[] = [];
    const authHits: string[] = [];
    for (const root of roots) {
      for (const path of filesUnder(root)) {
        const rel = relative(ROOT, path);
        if (rel.startsWith("tests/")) continue;
        const text = readFileSync(path, "utf8");
        if (text.includes("VOICE_BRIDGE_SMS_RELOAD_SECRET") && !secretFiles.has(rel)) hits.push(rel);
        if (text.includes("assertVoiceBridgeSmsReloadAuth") && !authFiles.has(rel)) authHits.push(rel);
      }
    }
    expect(hits).toEqual([]);
    expect(authHits).toEqual([]);
  });
});
