/**
 * Render-only redeploy of the per-tenant AiFlow render service (headless
 * Chromium) to a ref this runner already has (default `origin/main`).
 *
 * WHY a dedicated script instead of `scripts/redeploy-deploy-client.ts`:
 * the full deploy-client run rewrites the render container's `.env` from the
 * caller's environment every time (`AIFLOW_RENDER_TOKEN=${AIFLOW_RENDER_TOKEN:-}`,
 * see vps/scripts/deploy-client.sh) AND restarts voice-bridge + chat-worker.
 * Before 2026-07-21 the local `.env` did NOT carry AIFLOW_RENDER_TOKEN, so
 * every full redeploy from a laptop BLANKED the render service's bearer,
 * which is exactly how the whole fleet ended up answering /render (and /pdf)
 * unauthenticated. The token now lives in the local `.env` (synced from the
 * Vercel app env, same value as the Supabase Edge secret), so full redeploys
 * write it correctly again; this script remains the light-touch path:
 *   - packs vps/aiflow-render from THIS runner's checkout of the intended ref
 *     (the box is not a git client: full client deploys remove `.git`, and
 *     the https remote has no credentials),
 *   - extracts that archive into /opt/aiflow-render (excluding .env and
 *     node_modules), so the existing AIFLOW_RENDER_TOKEN / AIFLOW_PLATFORM_URL
 *     / AIFLOW_GATEWAY_TOKEN are preserved untouched,
 *   - verifies the Clever-engine code, the dry-run responder, demo mode, and
 *     the ReferralExchange announcement dismisser all landed, and
 *   - rebuilds ONLY the aiflow-render container.
 *
 * Usage:
 *   tsx debug/redeploy-aiflow-render.ts                       # Amy's business (default)
 *   tsx debug/redeploy-aiflow-render.ts --business-id <uuid>
 *   tsx debug/redeploy-aiflow-render.ts --all                 # every current box
 *   tsx debug/redeploy-aiflow-render.ts --dry-run             # resolve target only
 *   tsx debug/redeploy-aiflow-render.ts --ref <sha-or-ref>    # a ref this checkout has
 *
 * `--all` deploys to each tenant's CURRENT box (the newest unrotated key).
 * A live voice call skips that tenant: recreating a container on a busy box
 * is the fleet rule, and `--force` overrides it. A skip is not a success.
 *
 * `--seed-token`: additionally REPLACE the AIFLOW_RENDER_TOKEN line in the
 * box's EXISTING /opt/aiflow-render/.env with the caller's env value before
 * the rebuild, the remediation for boxes whose bearer was blanked by a
 * pre-2026-07-21 full redeploy (empty token = the sidecar's auth middleware
 * never enforces). Requires AIFLOW_RENDER_TOKEN in the caller env; the value
 * is single-quoted into the remote script and only ever echoed as a length.
 *   tsx debug/redeploy-aiflow-render.ts --business-id <uuid> --seed-token
 *
 * Starter-tier override (EXPERIMENT): deploy-client.sh never writes
 * /opt/aiflow-render/.env on TIER=starter boxes (render is policy-gated off
 * KVM2), so the missing-.env guard below aborts. `--init-env` bypasses the
 * gate by seeding a minimal .env from the caller's environment
 * (AIFLOW_RENDER_TOKEN required; APP_BASE_URL / ROWBOAT_GATEWAY_TOKEN
 * optional), mirroring the exact block deploy-client.sh writes on standard
 * boxes. Only for capability experiments (e.g. the KVM2 render-contention
 * test); production starter boxes stay render-free by policy.
 *   AIFLOW_RENDER_TOKEN=<token> tsx debug/redeploy-aiflow-render.ts --business-id <cloneId> --init-env
 *
 * Exit code: 0 only when every targeted tenant rebuilt cleanly. A skipped
 * tenant exits 1, since it is still running the old render service.
 */
import { loadEnv, makeHostingerClient, resolveVpsIp } from "./_shared.ts";
import {
  aiflowRenderRefFromArgv,
  aiflowRenderRepoRoot,
  buildAiflowRenderRemoteScript,
  resolveAiflowRenderSource,
  runGit,
  type AiflowRenderSource
} from "./aiflow-render-redeploy-source.ts";

loadEnv();

const DEFAULT_BUSINESS_ID = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const DRY_RUN = process.argv.includes("--dry-run");
const INIT_ENV = process.argv.includes("--init-env");
const SEED_TOKEN = process.argv.includes("--seed-token");
const ALL = process.argv.includes("--all");
const FORCE = process.argv.includes("--force");

function parseBusinessId(): string {
  const i = process.argv.indexOf("--business-id");
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env.AIFLOW_SEED_BUSINESS_ID ?? DEFAULT_BUSINESS_ID;
}
const BUSINESS_ID = parseBusinessId();

/** shlex-style single-quote so env values can't break out of the remote script. */
function bashSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// Optional starter-tier bootstrap: seed the .env deploy-client.sh would have
// written on a render-capable tier (see the AIRENV_EOF block in
// vps/scripts/deploy-client.sh). Values are single-quoted at build time so
// the remote shell never interpolates them.
function buildInitEnvBlock(): string {
  const renderToken = process.env.AIFLOW_RENDER_TOKEN ?? "";
  if (!renderToken) {
    console.error(
      "--init-env requires AIFLOW_RENDER_TOKEN in the environment (the render bearer the worker authenticates with)"
    );
    process.exit(1);
  }
  const platformUrl = process.env.APP_BASE_URL ?? "";
  const gatewayToken = process.env.ROWBOAT_GATEWAY_TOKEN ?? "";
  return `
if [ ! -f "$DEST/.env" ]; then
  echo "== --init-env: seeding $DEST/.env (starter-tier experiment override) =="
  mkdir -p "$DEST"
  printf 'PORT=8080\\nAIFLOW_RENDER_TOKEN=%s\\nAIFLOW_PLATFORM_URL=%s\\nAIFLOW_GATEWAY_TOKEN=%s\\n' \\
    ${bashSingleQuote(renderToken)} ${bashSingleQuote(platformUrl)} ${bashSingleQuote(gatewayToken)} > "$DEST/.env"
  chmod 600 "$DEST/.env"
fi
`;
}

// --seed-token: replace the AIFLOW_RENDER_TOKEN line in the EXISTING .env
// (other lines untouched) so a bearer blanked by an old full redeploy is
// restored and the sidecar's auth middleware starts enforcing. Single-quoted
// at build time; the remote never echoes the value (length only).
function buildSeedTokenBlock(): string {
  const renderToken = process.env.AIFLOW_RENDER_TOKEN ?? "";
  if (!renderToken) {
    console.error(
      "--seed-token requires AIFLOW_RENDER_TOKEN in the environment (the render bearer the worker authenticates with)"
    );
    process.exit(1);
  }
  return `
if [ -f "$DEST/.env" ]; then
  echo "== --seed-token: replacing AIFLOW_RENDER_TOKEN in $DEST/.env (redacted) =="
  grep -v '^AIFLOW_RENDER_TOKEN=' "$DEST/.env" > "$DEST/.env.tmp" || true
  printf 'AIFLOW_RENDER_TOKEN=%s\\n' ${bashSingleQuote(renderToken)} >> "$DEST/.env.tmp"
  chmod 600 "$DEST/.env.tmp"
  mv "$DEST/.env.tmp" "$DEST/.env"
fi
`;
}

// Resolve the tree BEFORE any Hostinger or SSH call, including a dry-run.
// A missing ref exits here so we never rsync the copy already on a box.
// --init-env / --seed-token need the caller env, so resolve those before the
// archive too: a dry-run must not SSH, but it also must not hide a missing token.
let source: AiflowRenderSource;
try {
  source = resolveAiflowRenderSource(
    aiflowRenderRefFromArgv(process.argv),
    runGit(aiflowRenderRepoRoot())
  );
} catch (err) {
  console.error(
    `[redeploy-aiflow-render] ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
}
console.log(
  `[redeploy-aiflow-render] source ${source.ref} @ ${source.commit} (this runner's checkout; the box is not the git source)`
);
if (source.worktreeDiffers) {
  console.warn(
    `[redeploy-aiflow-render] WARN: vps/aiflow-render in the working tree differs from ${source.commit}. Shipping the committed tree at that ref.`
  );
}

const remoteScript = buildAiflowRenderRemoteScript(source, {
  beforeEnvCheck: INIT_ENV ? buildInitEnvBlock() : "",
  afterEnvCheck: SEED_TOKEN ? buildSeedTokenBlock() : ""
});

const { getActiveVpsSshKeyForBusiness, listActiveVpsSshKeys, newestKeyPerBusiness } =
  await import("../src/lib/db/vps-ssh-keys.ts");
const { sshExecPinned } = await import("../src/lib/hostinger/ssh-pinned.ts");
const { createSupabaseServiceClient } = await import("../src/lib/supabase/server.ts");
const { VOICE_SESSION_MAX_AGE_MS, partitionVoiceSessions } = await import(
  "../src/lib/telnyx/active-session.ts"
);

type KeyRow = Awaited<ReturnType<typeof getActiveVpsSshKeyForBusiness>>;

let targets: NonNullable<KeyRow>[];
if (ALL) {
  targets = newestKeyPerBusiness(await listActiveVpsSshKeys());
  if (targets.length === 0) {
    console.error("No active VPS SSH keys: nothing to redeploy.");
    process.exit(1);
  }
  console.log(`Targets  : ${targets.length} tenant(s) (--all)\n`);
} else {
  const one = await getActiveVpsSshKeyForBusiness(BUSINESS_ID);
  if (!one) {
    console.error(`No active VPS SSH key for business ${BUSINESS_ID}`);
    process.exit(1);
  }
  targets = [one];
}

/**
 * Calls actually in progress on this tenant right now.
 *
 * The render container is not the voice bridge, but the fleet rule is the
 * same: do not recreate a container while a call is live. An unended row
 * with no heartbeat for over two hours is a leak, not a call, and does not
 * block. If the read itself fails, treat the tenant as busy.
 */
async function liveCallCount(businessId: string): Promise<number | null> {
  try {
    const db = await createSupabaseServiceClient();
    const { data, error } = await db
      .from("voice_active_sessions")
      .select("call_control_id, ended_at, last_seen_at, media_started_at")
      .eq("business_id", businessId)
      .is("ended_at", null);
    if (error) throw new Error(error.message);
    const { live, stale } = partitionVoiceSessions(data ?? []);
    if (stale.length > 0) {
      console.warn(
        `  [warn] ignoring ${stale.length} leaked voice_active_sessions row(s) with no heartbeat ` +
          `for over ${Math.round(VOICE_SESSION_MAX_AGE_MS / 60_000)} minutes ` +
          `(e.g. ${stale[0].call_control_id}). The 5-minute maintenance sweep should have ` +
          `reaped these: check the voice_maintenance_sweep telemetry event.`
      );
    }
    return live.length;
  } catch (err) {
    console.error(
      `  [warn] could not read voice_active_sessions: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
}

const client = makeHostingerClient();
const results: Array<{ businessId: string; status: "ok" | "failed" | "skipped"; note?: string }> =
  [];

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function redeployOne(key: NonNullable<KeyRow>): Promise<(typeof results)[number]> {
  const businessId = key.business_id;

  let ip: string;
  try {
    ip = await resolveVpsIp(client, key);
  } catch (err) {
    console.error(`\n========== ${businessId} (vps ${key.hostinger_vps_id}) ==========`);
    console.error(`[fail] could not resolve the box's IP: ${errText(err)}`);
    return { businessId, status: "failed", note: `ip-resolve-failed: ${errText(err)}` };
  }

  console.log(`\n========== ${businessId} (vps ${key.hostinger_vps_id} @ ${ip}) ==========`);
  console.log(`User     : ${key.ssh_username || "root"}`);
  console.log(`Commit   : ${source.commit} (runner checkout, not a fetch on this box)`);

  if (DRY_RUN) {
    console.log("[dry-run] target resolved; not connecting.");
    return { businessId, status: "skipped", note: "dry-run" };
  }

  if (!FORCE) {
    const live = await liveCallCount(businessId);
    if (live === null || live > 0) {
      const why =
        live === null ? "could not check for calls in progress" : `${live} call(s) in progress`;
      console.log(`[skip] ${why}. Re-run for this tenant later, or pass --force.`);
      return { businessId, status: "skipped", note: why };
    }
  }

  try {
    const res = await sshExecPinned(key, {
      host: ip,
      username: key.ssh_username || "root",
      privateKeyPem: key.private_key_pem,
      command: "bash -s",
      stdin: remoteScript,
      timeoutMs: 12 * 60 * 1000,
      onStdout: (c) => process.stdout.write(c),
      onStderr: (c) => process.stderr.write(c)
    });
    console.log(
      `\n[redeploy-aiflow-render] exitCode=${res.exitCode} signal=${res.signal ?? "none"}`
    );
    return res.exitCode === 0
      ? { businessId, status: "ok" }
      : {
          businessId,
          status: "failed",
          note: `exitCode=${res.exitCode} signal=${res.signal ?? "none"}`
        };
  } catch (err) {
    console.error(`\n[fail] ssh failed for ${businessId}: ${errText(err)}`);
    return { businessId, status: "failed", note: `ssh-failed: ${errText(err)}` };
  }
}

for (const key of targets) {
  results.push(await redeployOne(key));
}

if (ALL || results.length > 1) {
  console.log("\n================ SUMMARY ================");
  for (const r of results) {
    const label = r.status === "ok" ? "OK  " : r.status === "failed" ? "FAIL" : "SKIP";
    console.log(`  [${label}] ${r.businessId}${r.note ? `: ${r.note}` : ""}`);
  }
  const okCount = results.filter((r) => r.status === "ok").length;
  console.log(`[redeploy-aiflow-render] ${okCount}/${results.length} redeployed`);
}

const clean = results.every((r) => r.status === "ok" || r.note === "dry-run");
process.exit(clean ? 0 : 1);
