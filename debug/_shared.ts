/**
 * Shared helpers for the one-shot operational/debug scripts in this folder.
 *
 * These scripts run locally via `tsx` against the LIVE fleet, they read the
 * repo's `.env` for Supabase + Hostinger credentials, look up each tenant's
 * VPS SSH key, resolve its public IP, and run remote commands over SSH. They
 * are intentionally NOT part of the app bundle and NOT covered by the test
 * suite (coverage is scoped to `src/lib/**`). See debug/README.md.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { VpsSshKeyRow } from "../src/lib/db/vps-ssh-keys.ts";
import { HostingerClient, DEFAULT_HOSTINGER_BASE_URL } from "../src/lib/hostinger/client.ts";

/**
 * Locate the repo-root `.env`.
 *
 * The obvious answer, `cwd/.env`, is wrong inside a git worktree, and the
 * repo's own workflow requires worktrees: `.env` is gitignored, so it exists
 * only in the main checkout. A script run from a worktree would silently see
 * no credentials and report "not configured" or an empty result. Fall back to
 * the main checkout, which is the parent of the shared git common dir.
 */
function resolveEnvPath(): string | null {
  const candidates = [process.cwd()];
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    if (commonDir) candidates.push(path.dirname(commonDir));
  } catch {
    // Not a git checkout, or no git on PATH: cwd is the only candidate.
  }
  return candidates.map((dir) => path.resolve(dir, ".env")).find((p) => fs.existsSync(p)) ?? null;
}

/**
 * Load the repo-root `.env` into process.env WITHOUT clobbering anything
 * already present in the real environment (so `FOO=bar tsx debug/x.ts` still
 * wins). The src/lib helpers read process.env lazily at call time, so this
 * must run before importing/calling them.
 */
export function loadEnv(): void {
  const envPath = resolveEnvPath();
  if (!envPath) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!m) continue;
    const [, k, vRaw] = m;
    if (process.env[k] === undefined) {
      process.env[k] = vRaw.replace(/^["']|["']$/g, "");
    }
  }
}

/**
 * The Postgres URL for a script that needs a SESSION connection, with the
 * `sslmode=` stripped.
 *
 * Two traps this closes, both found on 2026-08-06:
 *
 * 1. The transaction pooler silently drops session settings. Callers connect
 *    with `options: "-c default_transaction_read_only=on"`, which is the only
 *    thing standing between a debug script and a write against production.
 *    Supavisor in transaction mode (port 6543, `pgbouncer=true`) does not
 *    carry that startup parameter, so the connection SUCCEEDS with the guard
 *    quietly missing. `DIRECT_DATABASE_URL` is the session pooler (5432) and
 *    is correct; `DATABASE_URL` is the transaction pooler and is not, yet it
 *    was the fallback both readers used. Refuse it by name instead.
 *
 * 2. The region drifts. Several local `.env` entries pointed at
 *    `aws-1-us-east-1` while this project lives in `us-east-2`. That one is
 *    self-announcing (the pooler answers "Tenant or user not found"), so it
 *    needs no guard here, but it is why the fallback above was reachable at
 *    all: whoever fixes a broken DIRECT_DATABASE_URL by deleting it lands
 *    straight on the unsafe one.
 *
 * `sslmode=` is stripped because pg treats it as verify-full and rejects
 * Supabase's self-signed chain, so callers pass an explicit `ssl` option and
 * need it to win.
 */
export function sessionDbUrl(): string {
  const direct = process.env.DIRECT_DATABASE_URL ?? "";
  const raw = direct || process.env.DATABASE_URL || "";
  if (!raw) {
    throw new Error(
      "DIRECT_DATABASE_URL not set (run from a checkout that resolves .env). " +
        "It is the SESSION pooler on port 5432, e.g. " +
        "postgresql://postgres.<ref>:<pw>@aws-1-us-east-2.pooler.supabase.com:5432/postgres"
    );
  }
  if (!direct) {
    // Only reachable when DIRECT_DATABASE_URL is missing and DATABASE_URL is
    // standing in. Allowed only when it is genuinely a session connection.
    const isTransactionPooler = /:6543\b/.test(raw) || /[?&]pgbouncer=true\b/.test(raw);
    if (isTransactionPooler) {
      throw new Error(
        "DIRECT_DATABASE_URL is not set and DATABASE_URL is the TRANSACTION pooler " +
          "(port 6543 / pgbouncer=true), which silently ignores the read-only session " +
          "guard this script relies on. Set DIRECT_DATABASE_URL to the session pooler " +
          "on port 5432 (aws-1-us-east-2 for this project)."
      );
    }
  }
  return raw.replace(/([?&])sslmode=[^&]*&?/, "$1").replace(/[?&]$/, "");
}

/** A Hostinger API client built from the env (HOSTINGER_API_TOKEN, optional base URL). */
export function makeHostingerClient(): HostingerClient {
  return new HostingerClient({
    baseUrl: process.env.HOSTINGER_API_BASE_URL ?? DEFAULT_HOSTINGER_BASE_URL,
    token: process.env.HOSTINGER_API_TOKEN ?? ""
  });
}

/**
 * Resolve a VPS's current public IPv4 from its SSH-key row via the Hostinger
 * API. Throws if the VM has no IPv4 (still provisioning / destroyed).
 */
export async function resolveVpsIp(
  client: HostingerClient,
  key: Pick<VpsSshKeyRow, "hostinger_vps_id">
): Promise<string> {
  const vm = await client.getVirtualMachine(Number(key.hostinger_vps_id));
  const ip = vm.ipv4?.[0]?.address;
  if (!ip) throw new Error(`no IPv4 for vps ${key.hostinger_vps_id}`);
  return ip;
}

export { UPDATE_WORKER_REMOTE } from "../src/lib/vps/update-worker-command.ts";
