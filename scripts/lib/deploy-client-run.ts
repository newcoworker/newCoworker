/**
 * One tenant's full deploy-client redeploy.
 *
 * Shared by `scripts/redeploy-deploy-client.ts` and the admin ops worker.
 * The caller supplies the packed `vps/` tree (git archive on a laptop,
 * the deployment bundle on the server). This module does not fetch git
 * and does not read a local .env.
 */
import { getActiveVpsSshKey, getActiveVpsSshKeyForBusiness } from "@/lib/db/vps-ssh-keys";
import {
  getBusinessTelnyxSettings,
  getTelnyxVoiceRouteForBusiness
} from "@/lib/db/telnyx-routes";
import {
  getActiveGatewayTokenForBusiness,
  issueGatewayToken,
  listActiveGatewayTokensForBusiness,
  markGatewayTokenDeployed
} from "@/lib/db/vps-gateway-tokens";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { resolveResidencyBackupPassphraseForDeploy } from "@/lib/residency/backup-keys";
import { getBusiness } from "@/lib/db/businesses";
import {
  parseEnterpriseModels,
  type EnterpriseModels
} from "@/lib/plans/enterprise-models";
import { deployLiveModelEnv } from "../../vps/voice-bridge/src/live-model";
import { cloudflareTunnelProvisionerFromEnv } from "@/lib/cloudflare/tunnel";
import { quoteShellEnvValue } from "@/lib/provisioning/orchestrate";
import { resolveDeployedVpsSize } from "@/lib/vps/size";
import { sshExecPinned } from "@/lib/hostinger/ssh-pinned";
import { buildDeployClientRemoteScript } from "./deploy-client-remote-script";
import {
  resolveTenantVpsPublicIp,
  type TenantVpsRedeployResult,
  type TenantVpsTarget
} from "./redeploy-tenant-vps";

/**
 * Must stay aligned with `runOrchestrator` deploy phase (orchestrate.ts ~822).
 *
 * `gatewayToken` is the PER-TENANT gateway token for this box (resolved/minted by
 * the caller), NOT the shared platform `ROWBOAT_GATEWAY_TOKEN` env value, the box's
 * `ROWBOAT_GATEWAY_TOKEN`, its Rowboat tool-call JWT secret, and its outbound API key
 * are all this unique token, so a redeploy rotates the box onto its own secret instead
 * of re-stamping the shared one.
 */
function buildDeployEnvPrefix(
  businessId: string,
  deployTier: "starter" | "standard",
  deployVpsSize: "kvm1" | "kvm2" | "kvm4" | "kvm8",
  bridgeMediaWssOrigin: string,
  gatewayToken: string,
  repoRef: string,
  dataResidencyEnabled: boolean,
  dataApiTokens: string,
  residencyBackupPassphrase: string,
  residencyBackupDestination: string,
  modelOverrides: EnterpriseModels | null,
  tunnelToken?: string | null
): string {
  const bashQuote = quoteShellEnvValue;
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"; // pragma: allowlist secret
  const progressUrl = `${appUrl.replace(/\/$/, "")}/api/provisioning/progress`;
  // No new secret on the box: the per-tenant token is already its ROWBOAT_GATEWAY_TOKEN,
  // so the in-deploy progress callback authenticates via the inbound binding.
  const progressToken = process.env.PROVISIONING_PROGRESS_TOKEN ?? gatewayToken;
  const liveDeploy = deployLiveModelEnv({
    enterpriseLiveModel: modelOverrides?.geminiLiveModel,
    envLiveModel: process.env.GEMINI_LIVE_MODEL
  });

  const explicitTunnel = typeof tunnelToken === "string" ? tunnelToken.trim() : "";
  const pairs: Array<[string, string]> = [
    ["BUSINESS_ID", businessId],
    ["TIER", deployTier],
    // Hardware profile (Ollama fallback model selection). Without this a
    // redeploy of a standard-tenant-on-kvm2 box would fall back to the tier
    // default and pull the KVM8 model onto 8GB hardware.
    ["VPS_SIZE", deployVpsSize],
    // Logged by deploy-client.sh. The tree that gets built is the archive
    // this script unpacked, not a checkout of this value. The remote script
    // sets SKIP_STAGED_REPO_GIT_REFRESH=1 so deploy-client.sh does not replace
    // that tree.
    ["NEWCOWORKER_REPO_REF", repoRef], // pragma: allowlist secret
    ["SUPABASE_URL", process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? ""],
    ["SUPABASE_SERVICE_KEY", process.env.SUPABASE_SERVICE_ROLE_KEY ?? ""],
    ["ROWBOAT_GATEWAY_TOKEN", gatewayToken],
    ["NOTIFICATIONS_WEBHOOK_TOKEN", process.env.NOTIFICATIONS_WEBHOOK_TOKEN ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? ""],
    ["TELNYX_API_KEY", process.env.TELNYX_API_KEY ?? ""],
    ["TELNYX_MESSAGING_PROFILE_ID", process.env.TELNYX_MESSAGING_PROFILE_ID ?? ""],
    ["TELNYX_SMS_FROM_E164", process.env.TELNYX_SMS_FROM_E164 ?? ""],
    ["STREAM_URL_SIGNING_SECRET", process.env.STREAM_URL_SIGNING_SECRET ?? ""],
    ["BRIDGE_MEDIA_WSS_ORIGIN", bridgeMediaWssOrigin],
    // Tenant boxes get the PRODUCTION Gemini key. Since the Jul 2026 key
    // split (docs/GEMINI-SPEND.md), the laptop .env's GOOGLE_API_KEY is the
    // INTERNAL engineering key (CI/debug/e2e spend) and the tenant key lives
    // in GOOGLE_API_KEY_TENANTS, prefer it so a fleet redeploy can never
    // stamp the internal key onto a customer box (which would misattribute
    // tenant spend as engineering spend in AI Studio).
    ["GOOGLE_API_KEY", process.env.GOOGLE_API_KEY_TENANTS ?? process.env.GOOGLE_API_KEY ?? ""],
    ["GEMINI_LIVE_MODEL", liveDeploy.model],
    ["GEMINI_LIVE_KEEP_MODEL", liveDeploy.keepModel],
    // Prebuilt Gemini Live voice: per-BOX ops override only. The tenant's choice
    // lives in `business_telnyx_settings.voice_name`, read per call by the bridge
    // (no redeploy). Blank falls through to the platform default in the bridge.
    ["VOICE_NAME", process.env.VOICE_NAME ?? ""],
    ["GEMINI_LIVE_ENABLED", process.env.GEMINI_LIVE_ENABLED ?? ""],
    ["VOICE_TRANSCRIPTION_ENABLED", process.env.VOICE_TRANSCRIPTION_ENABLED ?? ""],
    // Optional per-box Gemini Live session cap (ms); blank preserves the value
    // already on the box (deploy-client.sh ladder), else the 14-min default.
    ["GEMINI_LIVE_SESSION_MAX_MS", process.env.GEMINI_LIVE_SESSION_MAX_MS ?? ""],
    ["GEMINI_ROWBOAT_MODEL", process.env.GEMINI_ROWBOAT_MODEL ?? ""],
    ["OWNER_CHAT_MODEL", modelOverrides?.ownerChatModel ?? process.env.OWNER_CHAT_MODEL ?? ""],
    ["SMS_CHAT_MODEL", modelOverrides?.smsChatModel ?? process.env.SMS_CHAT_MODEL ?? ""],
    ["APP_BASE_URL", process.env.APP_BASE_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? ""],
    // Same bridge-only auto-reload bearer as runOrchestrator. Not the cron
    // secret. Blank keeps whatever deploy-client.sh already wrote on the box.
    ["VOICE_BRIDGE_SMS_RELOAD_SECRET", process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET ?? ""],
    ["VOICE_BRIDGE_SRC", process.env.VOICE_BRIDGE_SRC ?? ""],
    ["AIFLOW_RENDER_TOKEN", process.env.AIFLOW_RENDER_TOKEN ?? ""],
    // Mirror the orchestrator's residency gate: deploy-client.sh tears the
    // data-api stack down when this is not exactly "true", so a fleet
    // redeploy that omitted it would stop an opted-in enterprise tenant's
    // datastore.
    ["DATA_RESIDENCY_ENABLED", dataResidencyEnabled ? "true" : ""],
    // Every non-revoked per-tenant token (rotation overlap window).
    ["DATA_API_TOKENS", dataApiTokens],
    ["RESIDENCY_BACKUP_PASSPHRASE", residencyBackupPassphrase],
    // central = ciphertext to central Storage; onbox = dumps stay on the box.
    ["RESIDENCY_BACKUP_DESTINATION", residencyBackupDestination],
    ["CLOUDFLARE_TUNNEL_TOKEN", explicitTunnel || (process.env.CLOUDFLARE_TUNNEL_TOKEN ?? "")],
    ["PROVISIONING_PROGRESS_URL", progressUrl],
    ["PROVISIONING_PROGRESS_TOKEN", progressToken],
    ["INTERNAL_CRON_SECRET", process.env.INTERNAL_CRON_SECRET ?? ""]
  ];

  return pairs.map(([k, v]) => `${k}=${bashQuote(v)}`).join(" ");
}

function deployTierFromBusinessTier(tier: string): "starter" | "standard" {
  return tier === "starter" ? "starter" : "standard";
}

/**
 * BRIDGE_MEDIA_WSS_ORIGIN: optional platform-wide override, else per-tenant
 * DB (matches telnyx-voice-inbound resolution).
 */
async function resolveBridgeMediaWssOrigin(businessId: string): Promise<string> {
  const globalOverride = process.env.BRIDGE_MEDIA_WSS_ORIGIN?.trim();
  if (globalOverride) return globalOverride;
  const db = await createSupabaseServiceClient();
  const [route, settings] = await Promise.all([
    getTelnyxVoiceRouteForBusiness(businessId, db),
    getBusinessTelnyxSettings(businessId, db)
  ]);
  const fromRoute = route?.media_wss_origin?.trim() ?? "";
  if (fromRoute) return fromRoute;
  return settings?.bridge_media_wss_origin?.trim() ?? "";
}

const DEPLOY_SSH_TIMEOUT_MS = 900_000;

export async function redeployDeployClientTarget(
  target: TenantVpsTarget,
  ref: string,
  hostingerToken: string,
  source: {
    commit: string;
    archiveBase64: string;
    ref?: string;
    worktreeDiffers?: boolean;
  },
  options?: { tunnelToken?: string | null }
): Promise<TenantVpsRedeployResult> {
  // Two keys exist during maintenance failover (home and temp). The newest
  // key for the business can be the other box. Prefer the key for this VM.
  const key =
    (await getActiveVpsSshKey(target.hostingerVpsId)) ??
    (await getActiveVpsSshKeyForBusiness(target.businessId));
  if (!key) {
    return { ...target, ok: false, detail: "no_active_ssh_key" };
  }
  const publicIp = await resolveTenantVpsPublicIp(
    target.hostingerVpsId,
    hostingerToken,
    "[redeploy-deploy-client]"
  );
  if (!publicIp) {
    return { ...target, ok: false, detail: "no_public_ip" };
  }
  // Per-tenant gateway token: reuse the business's existing (pending or confirmed)
  // token, or mint a fresh PENDING one, and inject IT as the box's
  // ROWBOAT_GATEWAY_TOKEN. After a successful deploy we CONFIRM it
  // (`markGatewayTokenDeployed`), which revokes any older token and flips
  // outbound/JWT verification onto the per-tenant secret, mirroring
  // orchestrate.ts. This is what lets a redeploy ROTATE a legacy box off the
  // shared platform token onto its own unique one, and keeps a routine fleet
  // redeploy from ever re-stamping the shared token over a rotated tenant.
  const existing = await getActiveGatewayTokenForBusiness(target.businessId);
  const gatewayToken =
    existing ?? (await issueGatewayToken(target.businessId, { label: "vps-redeploy" }));
  const tier = deployTierFromBusinessTier(target.tier);
  // Deployed-box resolver: an unpinned starter is a legacy KVM2 box, not the
  // new kvm1 default, the redeploy profile must match the actual hardware.
  const vpsSize = resolveDeployedVpsSize(tier, target.vpsSize);
  const bridgeOrigin = await resolveBridgeMediaWssOrigin(target.businessId);
  // Same gate as orchestrate.ts: REAL tier + data_residency_mode past
  // 'supabase'. Forwarded so a routine fleet roll preserves (or correctly
  // tears down) the tenant's data-api stack.
  const dataResidencyEnabled =
    target.tier === "enterprise" &&
    (target.dataResidencyMode ?? "supabase") !== "supabase";
  // Designated models + voice (enterprise): mirror the orchestrator so a
  // fleet redeploy APPLIES saved per-tenant overrides, the admin UI
  // promises "applies at next redeploy", and this path is the redeploy.
  let modelOverrides: EnterpriseModels | null = null;
  if (target.tier === "enterprise") {
    const bizForModels = await getBusiness(target.businessId);
    modelOverrides = parseEnterpriseModels(
      (bizForModels as { enterprise_models?: unknown } | null)?.enterprise_models
    );
  }
  // Bearer list mirrors the orchestrator: every non-revoked token, with the
  // token this deploy stamps guaranteed present.
  let dataApiTokens = "";
  let residencyBackupPassphrase = "";
  let residencyBackupDestination = "central";
  if (dataResidencyEnabled) {
    const activeTokens = await listActiveGatewayTokensForBusiness(target.businessId);
    dataApiTokens = (
      activeTokens.includes(gatewayToken) ? activeTokens : [gatewayToken, ...activeTokens]
    ).join(",");
    // Custody-aware: customer_held resolves to "" and deploy-client
    // uninstalls the platform backup timer (customer owns DR).
    residencyBackupPassphrase = await resolveResidencyBackupPassphraseForDeploy(
      target.businessId
    );
    const biz = await getBusiness(target.businessId);
    residencyBackupDestination =
      biz?.residency_backup_destination === "onbox" ? "onbox" : "central";
  }
  // Reconcile the tunnel ingress with the residency gate. The redeploy path
  // is how an admin residency flip reaches an EXISTING box, and cloudflared
  // (config_src=cloudflare) picks ingress changes up remotely, without this
  // an enable leaves no data-* route and a disable leaves a public route
  // pointing at a stopped service. PUT /configurations replaces the whole
  // ingress array, so dataEnabled:false naturally drops the data rule; the
  // provisioner is idempotent for the app/voice/render hostnames. Best-effort:
  // a CF hiccup must not block the fleet roll (same posture as orchestrate).
  const tunnelProvisioner = cloudflareTunnelProvisionerFromEnv();
  if (tunnelProvisioner) {
    try {
      await tunnelProvisioner({
        businessId: target.businessId,
        renderEnabled: tier !== "starter",
        dataEnabled: dataResidencyEnabled
      });
    } catch (err) {
      process.stderr.write(
        `[redeploy-deploy-client] tunnel ingress reconcile failed for ${target.businessId} (continuing): ${err instanceof Error ? err.message : String(err)}\n`
      );
    }
  }
  const envPrefix = buildDeployEnvPrefix(
    target.businessId,
    tier,
    vpsSize,
    bridgeOrigin,
    gatewayToken,
    ref,
    dataResidencyEnabled,
    dataApiTokens,
    residencyBackupPassphrase,
    residencyBackupDestination,
    modelOverrides,
    options?.tunnelToken
  );
  const command = buildDeployClientRemoteScript({
    commit: source.commit,
    archiveBase64: source.archiveBase64,
    envPrefix
  });
  try {
    // Host-key pinning (G7): strict against the key row's recorded
    // fingerprint, TOFU-capture on a row that has none yet.
    // bash -s + stdin: the archive is larger than the remote argv cap.
    const result = await sshExecPinned(key, {
      host: publicIp,
      port: 22,
      username: key.ssh_username,
      privateKeyPem: key.private_key_pem,
      command: "bash -s",
      stdin: command,
      timeoutMs: DEPLOY_SSH_TIMEOUT_MS
    });
    const stdoutTail = (result.stdout || "").split("\n").slice(-20).join("\n");
    if (result.exitCode === 0) {
      // Non-fatal on failure: the box already serves the new (still-pending) secret,
      // which inbound JWT verification accepts; a later redeploy reuses + re-confirms.
      try {
        await markGatewayTokenDeployed(target.businessId, gatewayToken);
      } catch (err) {
        process.stderr.write(
          `[redeploy-deploy-client] gateway-token confirm failed for ${target.businessId} (deploy OK, left pending): ${err instanceof Error ? err.message : String(err)}\n`
        );
      }
      return { ...target, ok: true, publicIp, exitCode: 0, stdoutTail };
    }
    return {
      ...target,
      ok: false,
      publicIp,
      exitCode: result.exitCode,
      detail: `ssh exit ${result.exitCode}`,
      stdoutTail: `${stdoutTail}\n--stderr--\n${(result.stderr || "").slice(-1200)}`
    };
  } catch (err) {
    return {
      ...target,
      ok: false,
      publicIp,
      detail: err instanceof Error ? err.message : String(err)
    };
  }
}

