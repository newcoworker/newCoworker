/**
 * Voice-bridge-only redeploy of the per-tenant media bridge.
 *
 * WHY a dedicated script instead of `scripts/redeploy-deploy-client.ts`:
 * the full deploy-client run rewrites the bridge's `.env` from the caller's
 * environment every time (STREAM_URL_SIGNING_SECRET, SUPABASE_*, GOOGLE_API_KEY,
 * BRIDGE_MEDIA_WSS_ORIGIN, see vps/scripts/deploy-client.sh) AND restarts
 * Rowboat + chat-worker + aiflow-render. Our local `.env` does not carry every
 * per-tenant bridge secret, so a full redeploy could blank them and needlessly
 * bounce the whole stack. This script instead:
 *   - packs vps/voice-bridge from THIS runner's checkout of the intended ref
 *     (default origin/main, override with --ref),
 *   - copies that archive onto the box over SSH stdin and rsyncs it into
 *     /opt/voice-bridge (excluding .env, node_modules, dist), so the existing
 *     STREAM_URL_SIGNING_SECRET / SUPABASE_* / etc. are preserved,
 *   - rewrites GEMINI_LIVE_MODEL when it is still a retired fleet
 *     default (gemini-3.8-live, or the pre-Sep-22
 *     gemini-3.1-flash-live-preview) or blank. An enterprise // pragma: allowlist secret
 *     geminiLiveModel wins. A leftover GEMINI_LIVE_KEEP_MODEL does not
 *     keep gemini-3.8-live, so clearing that pin migrates the tenant on
 *     the next redeploy. GEMINI_LIVE_KEEP_MODEL=1 does keep
 *     gemini-3.1-flash-live-preview, // pragma: allowlist secret
 *   - verifies the contacts-aware bridge code landed (reads the unified
 *     `contacts` table, not the retired `customer_memories`), and
 *   - rebuilds ONLY the voice-bridge container, then health-checks :8090.
 *
 * The box is not a git client for this deploy. It does not fetch, and it does
 * not need a GitHub login. The old remote script fetched origin main on the
 * box and then rsynced that checkout. The https remote has no credentials, so
 * fetch failed with "could not read Username for 'https://github.com'". That
 * fetch was not the last command in an `&&` list, and `set -e` does not abort
 * on that failure, so the script kept going and built whatever tree was
 * already on the box. A ref this runner does not actually have is now a hard
 * error before any SSH. Fetch on the runner yourself if you want a newer
 * main: this script will not fetch, and it will not fall back to the box.
 *
 * This is the redeploy that retires the `customer_memories` compatibility view's
 * job for the bridge: once it runs, the live bridge reads/writes `contacts`
 * directly (post contacts_unify merge).
 *
 * Usage:
 *   tsx debug/redeploy-voice-bridge.ts                       # Amy's business (default)
 *   tsx debug/redeploy-voice-bridge.ts --business-id <uuid>
 *   tsx debug/redeploy-voice-bridge.ts --all                 # every tenant, sequential
 *   tsx debug/redeploy-voice-bridge.ts --all --dry-run       # list targets, do nothing
 *   tsx debug/redeploy-voice-bridge.ts --all --force         # redeploy even mid-call
 *   tsx debug/redeploy-voice-bridge.ts --ref <sha-or-ref>    # a ref this checkout has
 *
 * `--all` is the fleet sweep. It deploys to each tenant's CURRENT box (the
 * newest unrotated key), because a re-provisioned tenant has several rows in
 * `vps_ssh_keys` and deploying to a retired one would report success while
 * the live box kept the old code. This is the gap that made a voice-bridge
 * change look like it needed a hand-rolled loop (PR #1060): `update-all-vps.ts`
 * ships `vps/chat-worker` only and never touches the bridge.
 *
 * Before each box it checks `voice_active_sessions` for calls in progress and
 * SKIPS that tenant if any are live, because the rebuild force-recreates the
 * container and hangs up on whoever is mid-sentence. `--force` overrides.
 * A row that is unended but has not heartbeated in over two hours is a leaked
 * row, not a call: it is warned about and ignored, so a crashed bridge cannot
 * wedge this check into skipping a tenant forever.
 *
 * Exit code: 0 only when every targeted tenant rebuilt cleanly. A skipped
 * tenant exits 1, since it is still running the old bridge.
 */
import { loadEnv, makeHostingerClient, resolveVpsIp } from "./_shared.ts";
import {
  buildVoiceBridgeRemoteScript,
  resolveVoiceBridgeSource,
  runGit,
  voiceBridgeRefFromArgv,
  voiceBridgeRepoRoot,
  type VoiceBridgeSource
} from "./voice-bridge-redeploy-source.ts";

loadEnv();

const DEFAULT_BUSINESS_ID = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const DRY_RUN = process.argv.includes("--dry-run");
const ALL = process.argv.includes("--all");
const FORCE = process.argv.includes("--force");

function parseBusinessId(): string {
  const i = process.argv.indexOf("--business-id");
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env.AIFLOW_SEED_BUSINESS_ID ?? DEFAULT_BUSINESS_ID;
}
const BUSINESS_ID = parseBusinessId();

// Resolve the tree BEFORE any Hostinger or SSH call, including a dry-run.
// A missing ref exits here so we never rsync the copy already on a box.
let source: VoiceBridgeSource;
try {
  source = resolveVoiceBridgeSource(
    voiceBridgeRefFromArgv(process.argv),
    runGit(voiceBridgeRepoRoot())
  );
} catch (err) {
  console.error(
    `[redeploy-voice-bridge] ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
}
console.log(
  `[redeploy-voice-bridge] source ${source.ref} @ ${source.commit} (this runner's checkout; the box is not the git source)`
);
if (source.worktreeDiffers) {
  console.warn(
    `[redeploy-voice-bridge] WARN: vps/voice-bridge in the working tree differs from ${source.commit}. Shipping the committed tree at that ref.`
  );
}
const { parseEnterpriseModels } = await import("../src/lib/plans/enterprise-models.ts");

const { getActiveVpsSshKeyForBusiness, listActiveVpsSshKeys, newestKeyPerBusiness } =
  await import("../src/lib/db/vps-ssh-keys.ts");
const { sshExec } = await import("../src/lib/hostinger/ssh.ts");
const { createSupabaseServiceClient } = await import("../src/lib/supabase/server.ts");
const { VOICE_SESSION_MAX_AGE_MS, partitionVoiceSessions } = await import(
  "../src/lib/telnyx/active-session.ts"
);

type KeyRow = Awaited<ReturnType<typeof getActiveVpsSshKeyForBusiness>>;

// Target selection. `--all` sweeps the fleet; without it the behavior is
// exactly what it always was (one business, default Amy).
//
// listActiveVpsSshKeys returns one row per BOX, and a re-provisioned tenant
// carries several, so the raw list would redeploy retired boxes and report
// success. newestKeyPerBusiness collapses it to the same row the
// single-tenant path resolves. That selection rule is pure and unit-tested in
// tests/vps-ssh-keys.test.ts; this script stays a thin IO wrapper.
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
 * A bridge redeploy runs `docker compose up --force-recreate`, which kills
 * the container and every media stream attached to it: a caller mid-sentence
 * is simply hung up on. `voice_active_sessions` rows are opened when media
 * starts and stamped with `ended_at` when the call finishes, so an unended
 * row is a live call.
 *
 * But "unended" alone is not proof of life. A bridge that is SIGKILLed never
 * runs its close handler, so the row keeps `ended_at = null` forever, and a
 * permanently unended row would block this tenant's redeploys with no error
 * to look at: every run reports a skip, which reads as the safety check
 * working rather than a leak. So we age the rows out through the shared
 * classifier: anything silent past VOICE_SESSION_MAX_AGE_MS (2h, 8x the
 * server-side zombie sweep's window) is reported as leaked and does NOT
 * block. No real call runs two hours.
 *
 * Read-only and best-effort: if the check itself fails we report it and treat
 * the tenant as busy, because "we could not tell" must not be silently
 * downgraded to "safe to drop calls". `--force` overrides.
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

/** Enterprise voice-model pin, or "" when this tenant uses the fleet default. */
async function enterpriseGeminiLiveModel(businessId: string): Promise<string> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("businesses")
    .select("enterprise_models")
    .eq("id", businessId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const row = data as { enterprise_models?: unknown } | null;
  return parseEnterpriseModels(row?.enterprise_models)?.geminiLiveModel ?? "";
}

/**
 * Redeploy ONE tenant, converting any throw into a recorded failure.
 *
 * A fleet sweep must not lose the rest of the fleet to one bad box: an
 * unhandled Hostinger lookup error or SSH timeout would abort the loop
 * mid-run, leaving later tenants untouched AND printing no summary, so the
 * operator cannot tell which boxes were reached. Same containment
 * `update-all-vps.ts` applies per box.
 */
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

  let enterpriseLiveModel = "";
  try {
    enterpriseLiveModel = await enterpriseGeminiLiveModel(businessId);
  } catch (err) {
    console.error(`[fail] could not read enterprise live model: ${errText(err)}`);
    return { businessId, status: "failed", note: `enterprise-models: ${errText(err)}` };
  }
  console.log(
    `Live pin : ${enterpriseLiveModel || "(none; a baked gemini-3.8-live or gemini-3.1-flash-live-preview migrates to gemini-live-1)"}` // pragma: allowlist secret
  );
  const remoteScript = buildVoiceBridgeRemoteScript({
    commit: source.commit,
    archiveBase64: source.archiveBase64,
    enterpriseLiveModel
  });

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
    const res = await sshExec({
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
      `\n[redeploy-voice-bridge] exitCode=${res.exitCode} signal=${res.signal ?? "none"}`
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

// Sequential on purpose: each redeploy streams a full docker build to stdout,
// and interleaving several makes the output unreadable exactly when something
// has gone wrong. The fleet is small enough that wall-clock is not the
// constraint.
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
  console.log(`[redeploy-voice-bridge] ${okCount}/${results.length} redeployed`);
}

// A skip is not a success: a tenant left on old code must not exit 0, or a
// scripted fleet sweep would report "done" with boxes still unpatched.
// Dry-runs are the exception, they intentionally deploy nothing.
const clean = results.every((r) => r.status === "ok" || r.note === "dry-run");
process.exit(clean ? 0 : 1);
