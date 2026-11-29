/**
 * Advance Hostinger maintenance failovers.
 *
 * The voice-bridge health cron calls this every run. The response returns
 * immediately. A purchase, adopt, or redeploy continues in `after()` so
 * the Edge cron is not held open for a Hostinger poll.
 *
 * This never moves `businesses.hostinger_vps_id` off the home VM. The
 * health cron keeps reading that id, which is the box in maintenance.
 */

import { after } from "next/server";
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, successResponse } from "@/lib/api-response";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { insertSystemLog } from "@/lib/db/system-logs";
import { hasActiveVpsMigrationLock } from "@/lib/db/vps-migration-locks";
import {
  claimSpecificAvailableVps,
  getVpsInventoryByVmId,
  hasPoolRunway,
  recordVpsAssigned,
  releaseVpsToPool
} from "@/lib/db/vps-inventory";
import { getActiveVpsSshKey } from "@/lib/db/vps-ssh-keys";
import {
  getBusinessTelnyxSettings,
  upsertBusinessTelnyxSettings,
  upsertTelnyxVoiceRoute
} from "@/lib/db/telnyx-routes";
import { sendOwnerEmail } from "@/lib/email/client";
import { opsNotificationEmail } from "@/lib/email/templates/ops-vps-deletion";
import {
  HostingerClient,
  DEFAULT_HOSTINGER_BASE_URL,
  type CatalogItem
} from "@/lib/hostinger/client";
import { adoptVpsForBusiness } from "@/lib/hostinger/adopt";
import { createHostingerPurchaseLockStore } from "@/lib/db/hostinger-purchase-locks";
import {
  bootstrapFreshBox,
  bootstrapTargetFromProvision,
  BOOTSTRAP_COMPLETE_PROBE
} from "@/lib/hostinger/fresh-box-bootstrap";
import {
  buildDefaultPostInstallScript,
  defaultPurchaseHostname,
  isValidHostingerHostname,
  provisionVpsForBusiness,
  type ProvisionVpsForBusinessResult
} from "@/lib/hostinger/provision";
import { fetchPrivateRepoTarball } from "@/lib/hostinger/repo-archive";
import { sshExec } from "@/lib/hostinger/ssh";
import { sshExecPinned } from "@/lib/hostinger/ssh-pinned";
import { runWithSshConnectRetry, waitForPostInstallQuiescence } from "@/lib/provisioning/orchestrate";
import { BRIDGE_FRESHNESS_THRESHOLD_MS, resolveBridgeHealthState } from "@/lib/telnyx/bridge-health";
import { isVpsSize, resolveDeployedVpsSize, type VpsSize } from "@/lib/vps/size";
import {
  bootstrapAfterPostInstall,
  bootstrapUnlessStackPresent,
  recordUnrecordedCharge,
  redeployFailoverVm,
  stageFreshBox
} from "@/lib/vps/failover-bootstrap";
import { chargedVmIdFromPurchaseError, runFailoverJob } from "@/lib/vps/failover-job";
import {
  FAILOVER_LEASE_MS,
  applyFailedJob,
  applyReadyJob,
  canReleaseTempBox,
  chooseFailoverPoolVm,
  failoverPurchaseHostname,
  failoverRowFromDb,
  failoverRowToDb,
  parseFailoverSpendPolicy,
  quoteMonthlyPriceCents,
  runFailoverSweep,
  type FailoverCandidate,
  type FailoverPhase,
  type FailoverRow,
  type SweepOutcome
} from "@/lib/vps/maintenance-failover";
import { deployClientBundleDir, packDeployClientTree } from "@/lib/vps/deploy-client-bundle";
import { redeployDeployClientTarget } from "../../../../../scripts/lib/deploy-client-run";
import { hostingerListStatus, interpretHostingerFields, isHostingerMaintenanceState } from "../../../../../supabase/functions/_shared/hostinger_vm_state";

export const runtime = "nodejs";
export const maxDuration = 1800;

type BizRow = {
  id: string;
  tier: string | null;
  vps_size: string | null;
  data_residency_mode: string | null;
};

type Db = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const QUIESCE_CMD = [
  "systemctl stop cloudflared || true",
  "if [ -d /opt/voice-bridge ]; then",
  "  cd /opt/voice-bridge && docker compose stop voice-bridge || true",
  "fi"
].join("\n");

export async function POST(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("VALIDATION_ERROR", "Invalid JSON", 400);
  }
  const candidates = parseCandidates(body);
  if (!candidates) {
    return errorResponse("VALIDATION_ERROR", "candidates must be an array", 400);
  }

  const db = await createSupabaseServiceClient();
  const nowMs = Date.now();
  const openRows = await loadOpenRows(db);
  const leased: FailoverRow[] = [];
  for (const row of openRows) {
    if (await claimLease(db, row.id, nowMs)) leased.push(row);
  }

  const businessIds = new Set<string>();
  for (const candidate of candidates) businessIds.add(candidate.businessId);
  for (const row of leased) businessIds.add(row.businessId);
  const businesses = await loadBusinesses(db, [...businessIds]);

  const client = hostingerClient();
  const loadVmList = cachedVmList(client);
  let catalog: CatalogItem[] | null = null;
  const quoteCents = async (plan: string): Promise<number | null> => {
    if (!isVpsSize(plan)) return null;
    if (!catalog) catalog = await client.listCatalog("VPS");
    return quoteMonthlyPriceCents(catalog, plan);
  };

  const outcomes = await runFailoverSweep({
    candidates: candidates.map((candidate) => ({
      ...candidate,
      plan: deployedPlan(businesses.get(candidate.businessId))
    })),
    openRows: leased,
    nowMs,
    migrationLocked: (businessId) => hasActiveVpsMigrationLock(businessId, db),
    insertOpen: (candidate) => insertOpen(db, candidate, nowMs),
    deps: {
      claimPool: (args) => claimPool(db, client, args, loadVmList),
      policyFor: (plan) =>
        parseFailoverSpendPolicy(
          {
            spendCapCents: process.env.FAILOVER_SPEND_CAP_CENTS,
            windowCapCents: process.env.FAILOVER_WINDOW_CAP_CENTS,
            allowlistedPlans: process.env.FAILOVER_ALLOWLISTED_PLANS
          },
          plan
        ),
      quoteCents,
      windowSpentCents: () => windowSpentCents(db, nowMs),
      repointToTemp: (row) => repointToTemp(db, row),
      restoreHomeRouting: (row) => restoreHomeRouting(db, row),
      heartbeatFreshSince: (businessId, sinceIso) => heartbeatFreshSince(db, businessId, sinceIso),
      readVmState: (vmId) => readVmState(client, vmId, loadVmList),
      releaseTemp: (row) => releaseTemp(db, row)
    }
  });

  for (const outcome of outcomes) {
    if (!outcome.row) continue;
    outcome.row.lockedUntil = null;
    const patch = failoverRowToDb(outcome.row);
    delete patch.id;
    const { error } = await db.from("vps_failovers").update(patch).eq("id", outcome.row.id);
    if (error) throw new Error(`vps_failovers save: ${error.message}`);
  }

  await notifyOutcomes(db, outcomes);

  for (const outcome of outcomes) {
    if (!outcome.startJob || !outcome.row) continue;
    const row = outcome.row;
    const kind = outcome.startJob;
    const biz = businesses.get(row.businessId);
    after(async () => {
      const jobDb = await createSupabaseServiceClient();
      try {
        const result = await runFailoverJob(
          {
            kind,
            businessId: row.businessId,
            homeVmId: row.homeVmId,
            tempVmId: row.tempVmId,
            plan: row.plan
          },
          {
            purchase: (plan) => purchaseTemp(jobDb, client, row.businessId, biz, plan),
            adopt: (vmId) => adoptTemp(client, row.businessId, biz, vmId, row.plan),
            redeploy: (vmId) =>
              redeployFailoverVm({
                vmId,
                homeVmId: row.homeVmId,
                ensureStack: () => ensureTempStack(client, biz, vmId, row.plan),
                redeploy: () => redeployVm(row.businessId, biz, vmId, row.plan)
              }),
            quiesce: (vmId) => quiesceVm(client, vmId)
          }
        );
        const ready = applyReadyJob(row, {
          tempVmId: result.tempVmId,
          spendCents: result.spendCents,
          origin: result.origin
        });
        await finishJob(jobDb, row.id, ready);
      } catch (err) {
        const charged = chargedVmIdFromPurchaseError(err);
        const detail = err instanceof Error && err.message ? err.message : "job_threw";
        await finishJob(jobDb, row.id, applyFailedJob(row, detail, charged));
      }
    });
  }

  return successResponse({
    outcomes: outcomes.map((outcome) => {
      const phase: FailoverPhase | "skipped" = outcome.phase;
      return {
        business_id: outcome.businessId,
        phase,
        reason: outcome.reason,
        job: outcome.startJob
      };
    })
  });
}

function parseCandidates(body: unknown): FailoverCandidate[] | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const raw = (body as { candidates?: unknown }).candidates;
  if (!Array.isArray(raw)) return null;
  const out: FailoverCandidate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as {
      businessId?: unknown;
      vmId?: unknown;
      vmState?: unknown;
      streak?: unknown;
    };
    const businessId = typeof rec.businessId === "string" ? rec.businessId.trim() : "";
    const vmId = typeof rec.vmId === "string" ? rec.vmId.trim() : "";
    if (!businessId || !vmId) continue;
    const streak = typeof rec.streak === "number" && Number.isFinite(rec.streak) ? rec.streak : null;
    out.push({
      businessId,
      vmId,
      vmState: typeof rec.vmState === "string" ? rec.vmState : null,
      streak,
      plan: ""
    });
  }
  return out;
}

function hostingerClient(): HostingerClient {
  return new HostingerClient({
    baseUrl: process.env.HOSTINGER_API_BASE_URL || DEFAULT_HOSTINGER_BASE_URL,
    token: process.env.HOSTINGER_API_TOKEN ?? ""
  });
}

function tierOf(raw: string | null | undefined): "starter" | "standard" | "enterprise" {
  if (raw === "starter" || raw === "enterprise") return raw;
  return "standard";
}

function deployedPlan(biz: BizRow | undefined): string {
  return resolveDeployedVpsSize(tierOf(biz?.tier), biz?.vps_size ?? null);
}

function provisionTier(biz: BizRow | undefined): "starter" | "standard" {
  return biz?.tier === "starter" ? "starter" : "standard";
}

async function loadOpenRows(db: Db): Promise<FailoverRow[]> {
  const { data, error } = await db
    .from("vps_failovers")
    .select("*")
    .not("phase", "in", "(completed,failed)");
  if (error) throw new Error(`vps_failovers open: ${error.message}`);
  const rows: FailoverRow[] = [];
  for (const raw of (data ?? []) as Record<string, unknown>[]) {
    const row = failoverRowFromDb(raw);
    if (row) rows.push(row);
  }
  return rows;
}

async function loadBusinesses(db: Db, ids: string[]): Promise<Map<string, BizRow>> {
  const map = new Map<string, BizRow>();
  if (ids.length === 0) return map;
  const { data, error } = await db
    .from("businesses")
    .select("id, tier, vps_size, data_residency_mode")
    .in("id", ids);
  if (error) throw new Error(`failover businesses: ${error.message}`);
  for (const row of (data ?? []) as BizRow[]) map.set(row.id, row);
  return map;
}

async function claimLease(db: Db, id: string, nowMs: number): Promise<boolean> {
  const nowIso = new Date(nowMs).toISOString();
  const until = new Date(nowMs + FAILOVER_LEASE_MS).toISOString();
  const { data, error } = await db
    .from("vps_failovers")
    .update({ locked_until: until, updated_at: nowIso })
    .eq("id", id)
    .or(`locked_until.is.null,locked_until.lt."${nowIso}"`)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`vps_failovers lease: ${error.message}`);
  return Boolean(data);
}

async function insertOpen(
  db: Db,
  candidate: FailoverCandidate,
  nowMs: number
): Promise<FailoverRow | "conflict"> {
  const nowIso = new Date(nowMs).toISOString();
  const { data, error } = await db
    .from("vps_failovers")
    .insert({
      business_id: candidate.businessId,
      home_vm_id: candidate.vmId,
      plan: candidate.plan,
      phase: "seek",
      detail: "",
      locked_until: new Date(nowMs + FAILOVER_LEASE_MS).toISOString(),
      created_at: nowIso,
      updated_at: nowIso
    })
    .select("*")
    .single();
  if (error) {
    if (error.code === "23505") return "conflict";
    throw new Error(`vps_failovers insert: ${error.message}`);
  }
  const row = failoverRowFromDb(data as Record<string, unknown>);
  if (!row) throw new Error("vps_failovers insert unreadable");
  return row;
}

async function claimPool(
  db: Db,
  client: HostingerClient,
  args: { businessId: string; plan: string; excludeVmId: string },
  loadVmList: () => Promise<unknown>
): Promise<string | null> {
  if (!isVpsSize(args.plan)) return null;
  const { data, error } = await db
    .from("vps_inventory")
    .select("vm_id, expires_at")
    .eq("state", "available")
    .eq("plan", args.plan)
    .limit(20);
  if (error) throw new Error(`failover pool: ${error.message}`);
  const home = args.excludeVmId.trim();
  const eligible = ((data ?? []) as Array<{ vm_id: number; expires_at: string | null }>).filter(
    (row) => hasPoolRunway(row.expires_at) && String(row.vm_id) !== home
  );
  const states: { vmId: string; state: string | null }[] = [];
  for (const row of eligible) {
    states.push({
      vmId: String(row.vm_id),
      state: await readVmState(client, String(row.vm_id), loadVmList)
    });
  }
  const chosen = chooseFailoverPoolVm({ homeVmId: home, candidates: states });
  if (!chosen) return null;
  const claimed = await claimSpecificAvailableVps(Number(chosen), args.businessId, db);
  return claimed ? String(claimed.vm_id) : null;
}

async function windowSpentCents(db: Db, nowMs: number): Promise<number> {
  const since = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await db
    .from("vps_failovers")
    .select("spend_cents")
    .gte("updated_at", since);
  if (error) throw new Error(`failover window spend: ${error.message}`);
  let sum = 0;
  for (const row of (data ?? []) as Array<{ spend_cents: number | null }>) {
    if (typeof row.spend_cents === "number" && Number.isFinite(row.spend_cents)) sum += row.spend_cents;
  }
  return sum;
}

function cachedVmList(client: HostingerClient): () => Promise<unknown> {
  let pending: Promise<unknown> | null = null;
  return () => {
    if (!pending) {
      pending = client.listVirtualMachines().catch(() => null);
    }
    return pending;
  };
}

async function readVmState(
  client: HostingerClient,
  vmId: string,
  loadVmList: () => Promise<unknown>
): Promise<string | null> {
  const vmNum = /^\d+$/.test(vmId) ? Number.parseInt(vmId, 10) : Number.NaN;
  if (!Number.isFinite(vmNum) || vmNum <= 0) return null;
  try {
    const vm = await client.getVirtualMachine(vmNum);
    let status = (vm as { status?: unknown }).status;
    if (!isHostingerMaintenanceState(typeof status === "string" ? status : null)) {
      const fromList = hostingerListStatus(await loadVmList(), String(vmNum));
      if (isHostingerMaintenanceState(fromList)) status = fromList;
    }
    const read = interpretHostingerFields({ state: vm.state, status });
    return read.state;
  } catch {
    return null;
  }
}

type RouteRow = { to_e164: string; media_wss_origin: string | null; media_path: string | null };

async function loadRoutes(db: Db, businessId: string): Promise<RouteRow[]> {
  const { data, error } = await db
    .from("telnyx_voice_routes")
    .select("to_e164, media_wss_origin, media_path")
    .eq("business_id", businessId);
  if (error) throw new Error(`failover routes: ${error.message}`);
  return (data ?? []) as RouteRow[];
}

async function repointToTemp(
  db: Db,
  row: FailoverRow
): Promise<{ origin: string; homeMedia: string | null; homeRoute: string | null }> {
  const routes = await loadRoutes(db, row.businessId);
  const settings = await getBusinessTelnyxSettings(row.businessId, db);
  const homeMedia = settings?.bridge_media_wss_origin ?? null;
  const homeRoute = routes.find((route) => (route.media_wss_origin ?? "").trim())?.media_wss_origin ?? null;
  const origin = (homeRoute ?? homeMedia ?? "").trim();
  if (origin) {
    for (const route of routes) {
      await upsertTelnyxVoiceRoute(
        {
          toE164: route.to_e164,
          businessId: row.businessId,
          mediaWssOrigin: origin,
          mediaPath: route.media_path || "/voice/stream"
        },
        db
      );
    }
    await upsertBusinessTelnyxSettings({ businessId: row.businessId, bridgeMediaWssOrigin: origin }, db);
  }
  return { origin, homeMedia, homeRoute };
}

async function restoreHomeRouting(db: Db, row: FailoverRow): Promise<void> {
  const routes = await loadRoutes(db, row.businessId);
  if (row.homeRouteOrigin) {
    for (const route of routes) {
      await upsertTelnyxVoiceRoute(
        {
          toE164: route.to_e164,
          businessId: row.businessId,
          mediaWssOrigin: row.homeRouteOrigin,
          mediaPath: route.media_path || "/voice/stream"
        },
        db
      );
    }
  }
  if (row.homeMediaOrigin) {
    await upsertBusinessTelnyxSettings(
      { businessId: row.businessId, bridgeMediaWssOrigin: row.homeMediaOrigin },
      db
    );
  }
}

async function heartbeatFreshSince(db: Db, businessId: string, sinceIso: string): Promise<boolean> {
  const settings = await getBusinessTelnyxSettings(businessId, db);
  const at = settings?.bridge_last_heartbeat_at ?? null;
  if (resolveBridgeHealthState(at, new Date(), BRIDGE_FRESHNESS_THRESHOLD_MS) !== "healthy") return false;
  const ts = Date.parse(at ?? "");
  const since = Date.parse(sinceIso);
  return Number.isFinite(ts) && Number.isFinite(since) && ts >= since;
}

async function releaseTemp(
  db: Db,
  row: FailoverRow
): Promise<{ ok: boolean; detail: string }> {
  const temp = (row.tempVmId ?? "").trim();
  const vmNum = /^\d+$/.test(temp) ? Number.parseInt(temp, 10) : Number.NaN;
  if (!Number.isFinite(vmNum) || !isVpsSize(row.plan)) {
    return { ok: false, detail: "release_refused" };
  }
  const inventory = await getVpsInventoryByVmId(vmNum, db);
  if (
    !canReleaseTempBox({
      businessId: row.businessId,
      homeVmId: row.homeVmId,
      tempVmId: temp,
      assignedBusinessId: inventory?.assigned_business_id ?? null
    })
  ) {
    return { ok: false, detail: "release_refused" };
  }
  await releaseVpsToPool({ vmId: vmNum, plan: row.plan, notes: "maintenance failover returned" }, db);
  return { ok: true, detail: "pooled" };
}

async function rememberAssigned(
  db: Db,
  vmId: number,
  plan: VpsSize,
  businessId: string,
  hostname: string,
  billingId: string | null
): Promise<void> {
  await recordVpsAssigned(
    {
      vmId,
      plan,
      businessId,
      hostname,
      ...(billingId ? { hostingerBillingSubscriptionId: billingId } : {}),
      notes: "maintenance failover temp box"
    },
    db
  );
}

async function purchaseTemp(
  db: Db,
  client: HostingerClient,
  businessId: string,
  biz: BizRow | undefined,
  plan: string
): Promise<{ vmId: string; spendCents: number }> {
  if (!isVpsSize(plan)) throw new Error("bad_plan");
  const hostname = failoverPurchaseHostname(defaultPurchaseHostname(businessId));
  if (!isValidHostingerHostname(hostname)) throw new Error("invalid_failover_hostname");
  const tier = provisionTier(biz);
  let recorded = false;
  try {
    const result = await stageFreshBox({
      fetchArchive: () => fetchPrivateRepoTarball(),
      prepare: () =>
        provisionVpsForBusiness(
          {
            businessId,
            tier,
            vpsSize: plan,
            hostingerTerm: "1m",
            hostname,
            buildPostInstallScript: (authorizedSshPublicKey) =>
              buildDefaultPostInstallScript({ tier, vpsSize: plan, authorizedSshPublicKey })
          },
          { client, purchaseLock: createHostingerPurchaseLockStore() }
        ),
      afterPrepare: async (box) => {
        const vmNum = Number(box.virtualMachineId);
        if (!Number.isFinite(vmNum)) throw new Error("purchase_vm_id_unreadable");
        await rememberAssigned(
          db,
          vmNum,
          plan,
          businessId,
          hostname,
          box.hostingerBillingSubscriptionId
        );
        recorded = true;
      },
      bootstrap: (box, archive) => bootstrapProvisionedBox(box, tier, plan, archive),
      paidVmId: (box) => {
        const vmNum = Number(box.virtualMachineId);
        return Number.isInteger(vmNum) && vmNum > 0 ? vmNum : null;
      }
    });
    const cents = quoteMonthlyPriceCents(await client.listCatalog("VPS"), plan) ?? 0;
    return { vmId: String(result.virtualMachineId), spendCents: cents };
  } catch (err) {
    const charged = chargedVmIdFromPurchaseError(err);
    try {
      await recordUnrecordedCharge({
        alreadyRecorded: recorded,
        chargedVmId: charged,
        record: (vmId) => rememberAssigned(db, vmId, plan, businessId, hostname, null)
      });
    } catch (assignErr) {
      console.error("failover inventory record after charge failed", assignErr);
    }
    throw err;
  }
}

async function adoptTemp(
  client: HostingerClient,
  businessId: string,
  biz: BizRow | undefined,
  vmId: string,
  plan: string
): Promise<void> {
  if (!isVpsSize(plan)) throw new Error("bad_plan");
  const vmNum = /^\d+$/.test(vmId) ? Number.parseInt(vmId, 10) : Number.NaN;
  if (!Number.isFinite(vmNum)) throw new Error("bad_temp_vm");
  const tier = provisionTier(biz);
  await stageFreshBox({
    fetchArchive: () => fetchPrivateRepoTarball(),
    prepare: () =>
      adoptVpsForBusiness(
        {
          businessId,
          tier,
          vpsSize: plan,
          virtualMachineId: vmNum
        },
        { client }
      ),
    afterPrepare: async () => {},
    bootstrap: (box, archive) => bootstrapProvisionedBox(box, tier, plan, archive)
  });
}

async function bootstrapProvisionedBox(
  box: ProvisionVpsForBusinessResult,
  tier: "starter" | "standard",
  vpsSize: VpsSize,
  archive: Buffer
): Promise<void> {
  const target = bootstrapTargetFromProvision(box);
  const remoteExec = (args: {
    host: string;
    username: string;
    privateKeyPem: string;
    command: string;
    stdin?: string;
  }) =>
    sshExecPinned(target.sshKeyRow, {
      host: args.host,
      username: args.username,
      privateKeyPem: args.privateKeyPem,
      command: args.command,
      ...(args.stdin !== undefined ? { stdin: args.stdin } : {})
    });
  await bootstrapAfterPostInstall({
    wait: box.postInstallScriptId !== null,
    waitForQuiescence: () =>
      waitForPostInstallQuiescence({
        host: target.host,
        username: target.username,
        privateKeyPem: target.privateKeyPem,
        sshKeyRow: target.sshKeyRow,
        remoteExec
      }),
    bootstrap: () =>
      runWithSshConnectRetry(() =>
        bootstrapFreshBox({
          ...target,
          tier,
          vpsSize,
          repoArchive: archive,
          remoteExec
        })
      )
  });
}

async function ensureTempStack(
  client: HostingerClient,
  biz: BizRow | undefined,
  vmId: string,
  plan: string
): Promise<void> {
  if (!isVpsSize(plan)) throw new Error("bad_plan");
  const vmNum = /^\d+$/.test(vmId) ? Number.parseInt(vmId, 10) : Number.NaN;
  if (!Number.isFinite(vmNum)) throw new Error("bad_temp_vm");
  const [vm, key] = await Promise.all([client.getVirtualMachine(vmNum), getActiveVpsSshKey(vmId)]);
  const ip = vm.ipv4?.find((addr) => addr?.address)?.address ?? "";
  if (!ip || !key?.private_key_pem) throw new Error(!ip ? "missing_ip" : "missing_ssh_key");
  const username = key.ssh_username?.trim() || "root";
  const tier = provisionTier(biz);
  const probe = await sshExec({
    host: ip,
    username,
    privateKeyPem: key.private_key_pem,
    command: BOOTSTRAP_COMPLETE_PROBE,
    timeoutMs: 60_000
  });
  const remoteExec = (args: {
    host: string;
    username: string;
    privateKeyPem: string;
    command: string;
    stdin?: string;
  }) =>
    sshExecPinned(key, {
      host: args.host,
      username: args.username,
      privateKeyPem: args.privateKeyPem,
      command: args.command,
      ...(args.stdin !== undefined ? { stdin: args.stdin } : {})
    });
  await bootstrapUnlessStackPresent({
    probeExitCode: probe.exitCode,
    fetchArchive: () => fetchPrivateRepoTarball(),
    bootstrap: (archive) =>
      bootstrapAfterPostInstall({
        wait: true,
        waitForQuiescence: () =>
          waitForPostInstallQuiescence({
            host: ip,
            username,
            privateKeyPem: key.private_key_pem,
            sshKeyRow: key,
            remoteExec
          }),
        bootstrap: () =>
          runWithSshConnectRetry(() =>
            bootstrapFreshBox({
              host: ip,
              username,
              privateKeyPem: key.private_key_pem,
              tier,
              vpsSize: plan,
              repoArchive: archive,
              sshKeyRow: key,
              remoteExec
            })
          )
      })
  });
}

async function redeployVm(
  businessId: string,
  biz: BizRow | undefined,
  vmId: string,
  plan: string
): Promise<{ ok: boolean; detail: string; origin: string | null }> {
  const bundle = await packDeployClientTree(deployClientBundleDir(), process.env);
  const result = await redeployDeployClientTarget(
    {
      businessId,
      hostingerVpsId: vmId,
      tier: biz?.tier ?? "standard",
      vpsSize: biz?.vps_size ?? (isVpsSize(plan) ? plan : null),
      dataResidencyMode: biz?.data_residency_mode ?? null
    },
    bundle.commit,
    process.env.HOSTINGER_API_TOKEN ?? "",
    bundle
  );
  if (!result.ok) return { ok: false, detail: result.detail || "redeploy_failed", origin: null };
  return { ok: true, detail: "redeployed", origin: null };
}

async function quiesceVm(
  client: HostingerClient,
  vmId: string
): Promise<{ ok: boolean; detail: string }> {
  const vmNum = /^\d+$/.test(vmId) ? Number.parseInt(vmId, 10) : Number.NaN;
  if (!Number.isFinite(vmNum)) return { ok: false, detail: "bad_temp_vm" };
  const [vm, key] = await Promise.all([
    client.getVirtualMachine(vmNum),
    getActiveVpsSshKey(vmId)
  ]);
  const ip = vm.ipv4?.find((addr) => addr?.address)?.address ?? "";
  if (!ip || !key?.private_key_pem) return { ok: false, detail: !ip ? "missing_ip" : "missing_ssh_key" };
  const result = await sshExec({
    host: ip,
    username: key.ssh_username?.trim() || "root",
    privateKeyPem: key.private_key_pem,
    command: QUIESCE_CMD,
    timeoutMs: 60_000
  });
  if (result.exitCode !== 0) return { ok: false, detail: `exit_${result.exitCode}` };
  return { ok: true, detail: "quiesced" };
}

async function finishJob(db: Db, id: string, row: FailoverRow): Promise<void> {
  const patch = failoverRowToDb(row);
  delete patch.id;
  const { error } = await db.from("vps_failovers").update(patch).eq("id", id).eq("detail", "job:running");
  if (error) console.error("failover job finish failed", error.message);
}

async function notifyOutcomes(db: Db, outcomes: SweepOutcome[]): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY ?? "";
  const to = opsNotificationEmail();
  for (const outcome of outcomes) {
    if (!outcome.email) continue;
    try {
      await insertSystemLog(
        {
          businessId: outcome.businessId,
          source: "voice",
          level: "warn",
          event: "vps_maintenance_failover",
          message: outcome.email.subject,
          payload: {
            step: outcome.email.step,
            phase: outcome.phase,
            home_vm_id: outcome.row?.homeVmId ?? null,
            temp_vm_id: outcome.row?.tempVmId ?? null
          }
        },
        db
      );
    } catch (err) {
      console.error("failover system log failed", err);
    }
    if (!apiKey) {
      console.error("failover email unconfigured", outcome.email.step);
      continue;
    }
    try {
      await sendOwnerEmail(apiKey, to, outcome.email.subject, { text: outcome.email.text });
    } catch (err) {
      console.error("failover email failed", err);
    }
  }
}
