import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/hostinger/repo-archive", () => ({
  fetchPrivateRepoTarball: vi.fn(async () => null)
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    readFileSync: vi.fn().mockImplementation(actual.readFileSync)
  };
});

vi.mock("@/lib/provisioning/progress", () => ({
  recordProvisioningProgress: vi.fn().mockResolvedValue({
    id: "00000000-0000-4000-8000-000000000099",
    business_id: "00000000-0000-4000-8000-000000000001",
    task_type: "provisioning",
    status: "thinking",
    log_payload: {}
  }),
  hasPriorOpsNewSignupAlert: vi.fn().mockResolvedValue(false),
  // Detached deploy poll: default to terminal success so hermetic tests that
  // only stub remoteExec with okExec() still complete without a real exit file.
  getLatestProvisioningStatus: vi.fn().mockResolvedValue({
    percent: 100,
    phase: "deploy_client_complete",
    updatedAt: "2026-01-01T00:00:00.000Z",
    logStatus: "thinking"
  }),
  // No purchase-lifecycle row by default, so the no-second-purchase
  // refusal stays out of the way unless a test injects one.
  getLatestPurchaseStatus: vi.fn().mockResolvedValue(null),
  // No other business has an unresolved purchase by default, so the
  // pending-order poll's guard stays clear unless a test injects one.
  listUnresolvedPurchasesAtSize: vi.fn().mockResolvedValue([])
}));

import {
  formatFailButChargeRecoveryMessage,
  formatHostingerErrorBody,
  defaultVpsProvisioner,
  orchestrateProvisioning,
  remainingDeployDeadlineMs
} from "@/lib/provisioning/orchestrate";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import { ORPHAN_RECONCILE_MAX_CONSECUTIVE_FAILURES } from "@/lib/provisioning/reconcile-orphans";
import {
  recordProvisioningProgress,
  hasPriorOpsNewSignupAlert
} from "@/lib/provisioning/progress";
import * as fs from "fs";
import type { ProvisionVpsForBusinessResult } from "@/lib/hostinger/provision";
import {
  REPO_REQUIRED_ENV,
  VPS_BOOTSTRAP_SCRIPT_PATH,
  VPS_REPO_PATH
} from "@/lib/hostinger/provision";
import { fetchPrivateRepoTarball } from "@/lib/hostinger/repo-archive";
import { HostingerPurchaseLockYieldError } from "@/lib/hostinger/purchase-lock";
import type { SshExecResult } from "@/lib/hostinger/ssh";

vi.mock("@/lib/db/businesses", () => ({
  updateBusinessStatus: vi.fn().mockResolvedValue(undefined),
  updateBusinessVpsSize: vi.fn().mockResolvedValue(undefined),
  getBusiness: vi.fn().mockResolvedValue({
    business_type: "real_estate",
    status: "offline",
    hostinger_vps_id: null
  })
}));

// Per-tenant gateway token now resolves from the DB during provisioning: read
// the active token, or mint + persist one BEFORE the deploy (it doubles as the
// in-deploy progress-callback bearer). The reader echoes the shared env token so
// the deploy-command assertion (ROWBOAT_GATEWAY_TOKEN=mock_gateway_token) stays
// deterministic; when the env is unset the reader returns null so the mint path
// runs with a fixed persisted value.
vi.mock("@/lib/residency/backup-keys", () => ({
  // Escrow resolve hits the DB only on the residency path; deterministic
  // here ("" would mean customer_held custody, see the dedicated test).
  resolveResidencyBackupPassphraseForDeploy: vi.fn(async () => "escrowed-backup-pass")
}));

vi.mock("@/lib/db/vps-gateway-tokens", () => ({
  getActiveGatewayTokenForBusiness: vi.fn(async () => process.env.ROWBOAT_GATEWAY_TOKEN ?? null),
  issueGatewayToken: vi.fn(async () => "minted-per-tenant-tok"),
  markGatewayTokenDeployed: vi.fn(async () => undefined),
  // Residency-only bearer list (DATA_API_TOKENS). Empty by default: only the
  // residency tests exercise it, overriding per-test.
  listActiveGatewayTokensForBusiness: vi.fn(async () => [])
}));

vi.mock("@/lib/db/configs", () => ({
  upsertBusinessConfig: vi.fn().mockResolvedValue({}),
  getBusinessConfig: vi.fn().mockResolvedValue(null)
}));

vi.mock("@/lib/telnyx/messaging", () => ({
  getTelnyxMessagingForBusiness: vi.fn().mockResolvedValue({
    apiKey: "mock_telnyx_key",
    messagingProfileId: "mock_prof"
  }),
  sendTelnyxSms: vi.fn().mockResolvedValue({ id: "telnyx-msg-mock", channel: "sms" })
}));

// The live-SMS durable log (sms_outbound_log) writes through the service
// client; capture inserts so tests can assert the owner notice is logged.
// The rpc stub answers the Hostinger purchase lock claim/renew/release:
// defaultVpsProvisioner wires the real store, and the claim must grant
// for the two tests that drive the real provisioner. The claim returns
// the per-claim holder id (a uuid string); renew and release answer true.
const outboundLogInsert = vi.fn().mockResolvedValue({ error: null });
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn().mockResolvedValue({
    from: vi.fn(() => ({ insert: outboundLogInsert })),
    rpc: vi.fn(async (fn: string) => ({
      data:
        fn === "try_claim_hostinger_purchase_lock"
          ? "11111111-1111-4111-8111-111111111111"
          : true,
      error: null
    }))
  })
}));

vi.mock("@/lib/email/client", () => ({
  sendOwnerEmail: vi.fn().mockResolvedValue({ id: "email-mock" })
}));

vi.mock("@/lib/email/ops-notify", () => ({
  sendOpsNewSignupEmail: vi.fn().mockResolvedValue(true),
  sendOpsDeployFailedEmail: vi.fn().mockResolvedValue(true)
}));

vi.mock("@/lib/db/subscriptions", () => ({
  getSubscription: vi.fn().mockResolvedValue(null),
  persistHostingerBillingIdOnLiveSubscription: vi.fn().mockResolvedValue(false)
}));

import { persistHostingerBillingIdOnLiveSubscription } from "@/lib/db/subscriptions";

vi.mock("@/lib/email/tenant-mailbox", () => ({
  ensureTenantMailbox: vi.fn().mockResolvedValue({
    business_id: "b",
    local_part: "biz",
    personalized: false,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z"
  })
}));

// The orchestrator's default VpsPool is wired to these accessors (fleet
// economics Phase B). Tests that don't inject `vpsPool` fall through to the
// default, which must never reach a real database: claim finds nothing (→
// purchase path, the pre-pool behavior) and the bookkeeping writes no-op.
vi.mock("@/lib/db/vps-inventory", () => ({
  claimAvailableVps: vi.fn().mockResolvedValue(null),
  countAssignedVpsForBusiness: vi.fn().mockResolvedValue(0),
  claimSpecificAvailableVps: vi.fn().mockResolvedValue(null),
  recordVpsAssigned: vi.fn().mockResolvedValue(undefined),
  releaseVpsToPool: vi.fn().mockResolvedValue(undefined),
  retireVps: vi.fn().mockResolvedValue(undefined),
  // Consumed only by the default orphanReconciler closure (never invoked in
  // tests, every reconciliation test injects its own reconciler).
  listVpsInventory: vi.fn().mockResolvedValue([]),
  listVpsInventoryForBusiness: vi.fn().mockResolvedValue([])
}));

// The default provisioner persists the minted SSH key through the real
// insertVpsSshKey; stub it so filter tests never touch Supabase. Adopt
// tests inject their own db stub, so this default is never reached there.
vi.mock("@/lib/db/vps-ssh-keys", () => ({
  insertVpsSshKey: vi.fn().mockResolvedValue({
    id: "row-uuid",
    business_id: "biz-1",
    hostinger_vps_id: "42",
    hostinger_public_key_id: 9,
    public_key: "ssh-ed25519 AAA test\n",
    private_key_pem: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n",
    fingerprint_sha256: "SHA256:abcdef",
    ssh_username: "root",
    created_at: "2026-01-01T00:00:00Z",
    rotated_at: null
  })
}));

// Adopt-time stale-tenant cascade (admin release-to-pool flow). Mocked
// wholesale so orchestrator tests never load @/lib/auth transitively; its
// own behavior is covered in stale-tenant-cleanup.test.ts.
vi.mock("@/lib/provisioning/stale-tenant-cleanup", () => ({
  cleanupStaleTenantsForVm: vi.fn().mockResolvedValue({ deletedBusinessIds: [] })
}));

vi.mock("@/lib/db/telnyx-routes", () => ({
  getTelnyxVoiceRouteForBusiness: vi.fn().mockResolvedValue(null),
  // The provisioning-live SMS sends from the tenant's OWN DID only (no
  // shared env sender exists), default a from-number so the legacy
  // send-path tests keep exercising the send.
  getBusinessTelnyxSettings: vi
    .fn()
    .mockResolvedValue({ telnyx_sms_from_e164: "+15559990000" }),
  // tendlc-attach.ts persists per-business 10DLC status via this helper,
  // the orchestrator dynamically imports tendlc-attach.ts after a successful
  // DID assign, so we have to provide a stub or every did-assign test path
  // throws "is not a function" inside the success branch.
  setBusinessMessagingCampaignStatus: vi.fn().mockResolvedValue(undefined),
  // Tenant voice infra persists the dedicated profile id through this
  // helper right before the DID order.
  upsertBusinessTelnyxSettings: vi.fn().mockResolvedValue({})
}));

import { updateBusinessStatus, updateBusinessVpsSize, getBusiness } from "@/lib/db/businesses";
import {
  getActiveGatewayTokenForBusiness,
  issueGatewayToken,
  listActiveGatewayTokensForBusiness,
  markGatewayTokenDeployed
} from "@/lib/db/vps-gateway-tokens";
import { upsertBusinessConfig, getBusinessConfig } from "@/lib/db/configs";
import {
  getBusinessTelnyxSettings,
  getTelnyxVoiceRouteForBusiness,
  upsertBusinessTelnyxSettings
} from "@/lib/db/telnyx-routes";
import { ensureTenantMailbox } from "@/lib/email/tenant-mailbox";
import { cleanupStaleTenantsForVm } from "@/lib/provisioning/stale-tenant-cleanup";

function makeVpsStub(
  vpsId = "42",
  publicIp = "1.2.3.4",
  privateKeyPem = "PEM",
  /**
   * `null` = SSH-bootstrap fallback path (PIS attach 403'd OR not eligible).
   * `number` = Hostinger PIS attached + presumed running at first boot. The
   * orchestrator runs SSH-bootstrap as a verify pass either way, so most
   * tests don't care; opt-in by passing a number when asserting on the
   * `vps_bootstrapping` / `vps_bootstrapped` progress copy.
   */
  postInstallScriptId: number | null = null
): ProvisionVpsForBusinessResult {
  return {
    virtualMachineId: Number(vpsId) || 42,
    publicIp,
    sshUsername: "root",
    sshKey: {
      id: "row",
      business_id: "b",
      hostinger_vps_id: vpsId,
      hostinger_public_key_id: 9,
      public_key: "ssh-ed25519 AAA",
      private_key_pem: privateKeyPem,
      fingerprint_sha256: "SHA256:abc",
      ssh_username: "root",
      provider: "hostinger",
      region: "us",
      host: null,
      created_at: "2026-01-01T00:00:00Z",
      rotated_at: null
    },
    publicKeyId: 9,
    postInstallScriptId,
    hostingerBillingSubscriptionId: null
  };
}

function expectDeployHasEnv(cmd: string, key: string, value: string): void {
  if (value === "") {
    expect(cmd).toContain(`${key}=''`);
    return;
  }
  const singleQuoted = `'${value.replace(/'/g, "'\\''")}'`;
  expect(
    cmd.includes(`${key}=${singleQuoted}`) || cmd.includes(`${key}=${value}`),
    `expected ${key}=… in command`
  ).toBe(true);
}

function okExec(): SshExecResult {
  return { exitCode: 0, signal: null, stdout: "ok", stderr: "" };
}

/**
 * The orchestrator now makes TWO SSH calls per successful provision:
 *   call 0, bootstrap (`buildDefaultPostInstallScript()` over SSH)
 *   call 1, deploy (`/opt/deploy-client.sh` over SSH)
 *
 * Tests that inspect "the deploy command" used to index `mock.calls[0][0]`.
 * Use this helper so the intent (deploy-call inspection) survives a future
 * reorder, and so a stale call-0 hit can't silently start asserting against
 * the bootstrap command.
 */
function deployCallArg(remoteExec: ReturnType<typeof vi.fn>): {
  host: string;
  username: string;
  privateKeyPem: string;
  command: string;
} {
  const found = remoteExec.mock.calls.find((args: unknown[]) => {
    const first = args[0] as { command?: unknown } | undefined;
    return typeof first?.command === "string" && first.command.includes("/opt/deploy-client.sh");
  });
  if (!found) {
    throw new Error(
      "deployCallArg: no /opt/deploy-client.sh invocation recorded on remoteExec"
    );
  }
  return found[0];
}

describe("provisioning/orchestrate", () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    process.env = {
      ...OLD_ENV,
      HOSTINGER_API_TOKEN: "mock_hostinger_token",
      ROWBOAT_GATEWAY_TOKEN: "mock_gateway_token",
      RESEND_API_KEY: "mock_resend_key",
      NEXT_PUBLIC_APP_URL: "http://localhost:3000",
      NEXT_PUBLIC_SUPABASE_URL: "https://mock.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "mock_service_role",
      TELNYX_API_KEY: "mock_telnyx",
      TELNYX_MESSAGING_PROFILE_ID: "mock_prof",
      // Required by assertPlatformTelnyxDefaults() before the
      // orchestrator places a number order. The May 2026 outage
      // (number ordered with `connection_id: ""`, calls failed with
      // "the call could not be completed") was the symptom of THIS
      // value being unset in production. Tests for the assertion
      // path delete it explicitly below.
      TELNYX_CONNECTION_ID: "mock_conn"
    };
    // Same hermeticity defences as before: scrub any CF / bridge-origin
    // env the dev shell may have leaked in so the fallback/asserts stay
    // truthful per-test.
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_TUNNEL_TOKEN;
    delete process.env.CLOUDFLARE_TUNNEL_ZONE;
    delete process.env.CLOUDFLARE_TUNNEL_SERVICE_URL;
    delete process.env.BRIDGE_MEDIA_WSS_ORIGIN;
    // VOICE_TRANSCRIPTION_ENABLED is read by the deploy-command builder
    // (orchestrate.ts ~498) and falls back to "" when unset. Without
    // this scrub, a developer who has the var exported in their local
    // shell sees the LHS-of-`??` branch covered every test but the RHS
    // (empty fallback) never. CI catches it as a branch-coverage gap.
    // The "deploy command forwards voice-bridge env when set" test
    // re-sets the var explicitly, which keeps the populated branch
    // covered.
    delete process.env.VOICE_TRANSCRIPTION_ENABLED;
    // Same scrub rationale as VOICE_TRANSCRIPTION_ENABLED: the deploy-command
    // builder reads GEMINI_LIVE_SESSION_MAX_MS ?? "" and a leaked shell export
    // would leave the empty-fallback branch uncovered.
    delete process.env.GEMINI_LIVE_SESSION_MAX_MS;
    // Same scrub: a leaked shell export would hide the empty-fallback branch
    // of VOICE_BRIDGE_SMS_RELOAD_SECRET ?? "".
    delete process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET;
    vi.clearAllMocks();
    vi.mocked(getBusiness).mockResolvedValue({
      business_type: "real_estate",
      status: "offline",
      hostinger_vps_id: null
    } as never);
    vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValue(null);
    vi.mocked(hasPriorOpsNewSignupAlert).mockResolvedValue(false);
  });

  afterEach(() => {
    process.env = OLD_ENV;
  });

  it("orchestrateProvisioning returns vpsId and tunnelUrl from injected vpsProvisioner", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());

    const result = await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter", ownerEmail: "owner@test.com" },
      { vpsProvisioner, remoteExec }
    );

    expect(result.vpsId).toBe("123");
    expect(result.tunnelUrl).toContain(".newcoworker.com");
    expect(vpsProvisioner).toHaveBeenCalledWith({
      businessId: "biz-uuid-1",
      tier: "starter",
      vpsSize: "kvm1",
      billingPeriod: null,
   hostingerTerm: null
    });
  });

  it("stamps the Hostinger billing id on the live subscription after provision", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue({
      ...makeVpsStub("123"),
      hostingerBillingSubscriptionId: "hsub-1"
    });
    const remoteExec = vi.fn().mockResolvedValue(okExec());

    await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter", ownerEmail: "owner@test.com" },
      {
        vpsProvisioner,
        remoteExec,
        // The billing id on the stub is what this test is about, and it
        // also arms the paid-through lookup. That defaults to a live
        // Hostinger list call. Main CI 33892657463 timed both of these
        // cases out at 15s on that network hop; the same suite on the PR
        // was green. Inject, the way the pool-expiry cases already do.
        resolvePaidThrough: async () => null,
        sleep: async () => undefined
      }
    );

    expect(persistHostingerBillingIdOnLiveSubscription).toHaveBeenCalledWith("biz-uuid-1", "hsub-1");
  });

  it("logs and still returns success when the Hostinger billing-id stamp fails", async () => {
    vi.mocked(persistHostingerBillingIdOnLiveSubscription).mockRejectedValueOnce(new Error("db down"));
    const vpsProvisioner = vi.fn().mockResolvedValue({
      ...makeVpsStub("123"),
      hostingerBillingSubscriptionId: "hsub-1"
    });
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const hermetic = {
      vpsProvisioner,
      remoteExec,
      resolvePaidThrough: async () => null,
      sleep: async () => undefined
    };

    const result = await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter", ownerEmail: "owner@test.com" },
      hermetic
    );

    expect(result.vpsId).toBe("123");

    vi.mocked(persistHostingerBillingIdOnLiveSubscription).mockRejectedValueOnce("db down");
    const result2 = await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter", ownerEmail: "owner@test.com" },
      hermetic
    );
    expect(result2.vpsId).toBe("123");
  });

  // Migrations pass the moment their route budget started, not a precomputed
  // duration, because purchase, boot and SSH bootstrap all happen inside
  // orchestrate before the deploy poll. The remaining budget can therefore only
  // be worked out here, at the poll. Asserting the helper alone stays green
  // when orchestrateProvisioning drops the timestamp on the way into
  // runOrchestrator: the poll then keeps the flat 28-minute signup deadline.
  it("honors the caller's budget start as the deploy poll deadline", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    // 12 minutes of the 30-minute route budget already spent. What is left
    // for the poll is 10 minutes (30 - 12 - 8 reserve), not the 28 default.
    const startedAt = 1_000_000;
    const elapsedMs = 12 * 60 * 1000;
    const pollNow = startedAt + elapsedMs;
    const expectedDeadlineMs = 10 * 60 * 1000;
    expect(remainingDeployDeadlineMs(elapsedMs)).toBe(expectedDeadlineMs);
    let reads = 0;
    const now = () => {
      reads += 1;
      // Budget math and the deadline stamp both happen before the loop.
      // A dropped timestamp skips the budget read, so those two stay at
      // pollNow either way.
      if (reads <= 2) return pollNow;
      // 11 minutes later is past a 10-minute remaining budget and still
      // inside the 28-minute default.
      if (reads < 40) return pollNow + 11 * 60 * 1000;
      // If the timestamp was dropped, jump past 28 minutes so the poll
      // ends instead of spinning on the signup deadline.
      return pollNow + 30 * 60 * 1000;
    };

    const result = await orchestrateProvisioning(
      {
        businessId: "biz-uuid-1",
        tier: "standard",
        ownerEmail: "owner@test.com",
        deployBudgetStartedAtMs: startedAt
      },
      {
        vpsProvisioner,
        remoteExec,
        now,
        sleep: async () => undefined,
        // Never a finished deploy, so the poll can only end on its deadline.
        latestProvisioningStatus: async () => null
      }
    );

    expect(result.vpsId).toBe("123");
    expect(result.deploySucceeded).toBe(false);
    expect(recordProvisioningProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "deploy_failed",
        message: `deploy-client.sh did not finish within ${expectedDeadlineMs}ms`
      })
    );
  });

  // KYP, Nov 27 2026: the migration's ready wait is bounded by the remaining
  // route budget, so the sweep can yield and resume on the next watchdog tick
  // instead of blocking inside the 1800s route. The bound must reach the
  // provisioner: a dropped value silently restores the flat ready timeout.
  it("threads readyTimeoutMs through acquireVps to the provisioner", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());

    await orchestrateProvisioning(
      {
        businessId: "biz-uuid-1",
        tier: "standard",
        ownerEmail: "owner@test.com",
        readyTimeoutMs: 600_000
      },
      { vpsProvisioner, remoteExec, sleep: async () => undefined }
    );

    expect(vpsProvisioner).toHaveBeenCalledWith(
      expect.objectContaining({ readyTimeoutMs: 600_000 })
    );
  });

  // Same path with the real clock, which is what production uses.
  it("falls back to the real clock for the deploy budget when no now is injected", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("124"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());

    const result = await orchestrateProvisioning(
      {
        businessId: "biz-uuid-1",
        tier: "standard",
        ownerEmail: "owner@test.com",
        deployBudgetStartedAtMs: Date.now()
      },
      { vpsProvisioner, remoteExec, sleep: async () => undefined }
    );

    expect(result.vpsId).toBe("124");
  });

  it("reuses an existing per-tenant token without re-persisting it", async () => {
    vi.mocked(getActiveGatewayTokenForBusiness).mockResolvedValueOnce("existing-per-tenant-tok");
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "standard", ownerEmail: "o@test.com" },
      { vpsProvisioner, remoteExec }
    );
    const cmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(cmd, "ROWBOAT_GATEWAY_TOKEN", "existing-per-tenant-tok");
    // Existing token: nothing new is minted or persisted.
    expect(issueGatewayToken).not.toHaveBeenCalled();
  });

  it("mints a PENDING token before deploy, injects it, and confirms it after", async () => {
    delete process.env.ROWBOAT_GATEWAY_TOKEN;
    vi.mocked(getActiveGatewayTokenForBusiness).mockResolvedValueOnce(null);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "standard", ownerEmail: "o@test.com" },
      { vpsProvisioner, remoteExec }
    );
    const cmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(cmd, "ROWBOAT_GATEWAY_TOKEN", "minted-per-tenant-tok");
    expect(issueGatewayToken).toHaveBeenCalledWith(
      "biz-uuid-1",
      expect.objectContaining({ label: "provisioning" })
    );
    // Confirmed only after a successful deploy.
    expect(markGatewayTokenDeployed).toHaveBeenCalledWith("biz-uuid-1", "minted-per-tenant-tok");
  });

  it("does NOT abort when the post-deploy confirm fails (deploy already succeeded)", async () => {
    delete process.env.ROWBOAT_GATEWAY_TOKEN;
    vi.mocked(getActiveGatewayTokenForBusiness).mockResolvedValueOnce(null);
    vi.mocked(markGatewayTokenDeployed).mockRejectedValueOnce(new Error("rpc boom"));
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    // The deploy succeeded; a confirm failure must be swallowed (logged) rather
    // than throwing and stranding the tenant before status update.
    await expect(
      orchestrateProvisioning(
        { businessId: "biz-uuid-1", tier: "standard", ownerEmail: "o@test.com" },
        { vpsProvisioner, remoteExec }
      )
    ).resolves.not.toThrow();
    expect(markGatewayTokenDeployed).toHaveBeenCalled();
  });

  it("swallows a non-Error confirm rejection too (String(err) branch)", async () => {
    delete process.env.ROWBOAT_GATEWAY_TOKEN;
    vi.mocked(getActiveGatewayTokenForBusiness).mockResolvedValueOnce(null);
    vi.mocked(markGatewayTokenDeployed).mockRejectedValueOnce("plain-string-failure");
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await expect(
      orchestrateProvisioning(
        { businessId: "biz-uuid-1", tier: "standard", ownerEmail: "o@test.com" },
        { vpsProvisioner, remoteExec }
      )
    ).resolves.not.toThrow();
  });

  it("does NOT confirm the token when the deploy fails", async () => {
    delete process.env.ROWBOAT_GATEWAY_TOKEN;
    vi.mocked(getActiveGatewayTokenForBusiness).mockResolvedValueOnce(null);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
    const remoteExec = vi.fn(async (args: { command?: string }): Promise<SshExecResult> =>
      String(args?.command ?? "").includes("/opt/deploy-client.sh")
        ? { exitCode: 1, signal: null, stdout: "", stderr: "boom" }
        : okExec()
    );
    await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "standard", ownerEmail: "o@test.com" },
      { vpsProvisioner, remoteExec }
    );
    // Token was minted (pending) but never confirmed, so a retry reuses it.
    expect(issueGatewayToken).toHaveBeenCalled();
    expect(markGatewayTokenDeployed).not.toHaveBeenCalled();
  });

  it("records deploy_exception when detached deploy throws", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "standard", ownerEmail: "o@test.com" },
      {
        vpsProvisioner,
        remoteExec,
        latestProvisioningStatus: async () => {
          throw new Error("progress db down");
        },
        sleep: async () => undefined
      }
    );
    expect(recordProvisioningProgress).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "deploy_exception", status: "error" })
    );
    expect(markGatewayTokenDeployed).not.toHaveBeenCalled();
  });

  it("records deploy_exception for non-Error throws too", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "standard", ownerEmail: "o@test.com" },
      {
        vpsProvisioner,
        remoteExec,
        latestProvisioningStatus: async () => {
          throw "progress string down";
        },
        sleep: async () => undefined
      }
    );
    expect(recordProvisioningProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "deploy_exception",
        message: "progress string down"
      })
    );
  });

  it("aborts provisioning when the per-tenant token lookup fails", async () => {
    vi.mocked(getActiveGatewayTokenForBusiness).mockRejectedValueOnce(new Error("db down"));
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await expect(
      orchestrateProvisioning(
        { businessId: "biz-uuid-1", tier: "standard", ownerEmail: "o@test.com" },
        { vpsProvisioner, remoteExec }
      )
    ).rejects.toThrow(/db down/);
    // Bootstrap may have run, but the deploy step must not have.
    const ranDeploy = remoteExec.mock.calls.some((c) =>
      String((c[0] as { command?: string } | undefined)?.command ?? "").includes("/opt/deploy-client.sh")
    );
    expect(ranDeploy).toBe(false);
    expect(issueGatewayToken).not.toHaveBeenCalled();
  });

  it("starter tier forwards to provisioner with tier='starter' and default kvm1 hardware", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("s1"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-kvm1", tier: "starter" },
      { vpsProvisioner, remoteExec }
    );
    expect(vpsProvisioner).toHaveBeenCalledWith({
      businessId: "biz-kvm1",
      tier: "starter",
      vpsSize: "kvm1",
      billingPeriod: null,
   hostingerTerm: null
    });
  });

  it("warns but never refuses when the box is co-tenanted", async () => {
    // Provisioning is the recovery path, so this must stay a warning. What it
    // owes the operator is naming what a re-image would take down with it.
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("hq1"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await orchestrateProvisioning(
        { businessId: HQ_BUSINESS_ID, tier: "standard", vpsSize: "kvm1" },
        { vpsProvisioner, remoteExec }
      );
      const warned = consoleError.mock.calls
        .map((c) => String(c[0]))
        .filter((line) => line.includes("Provisioning a CO-TENANTED box"));
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain("jobarms-render");
      expect(warned[0]).toContain("1806097");
    } finally {
      consoleError.mockRestore();
    }
    // The provision itself ran: warning only, no refusal.
    expect(vpsProvisioner).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: HQ_BUSINESS_ID, vpsSize: "kvm1" })
    );
  });

  it("standard tier forwards to provisioner with tier='standard' and default kvm2 hardware", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("s2"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-std-default", tier: "standard" },
      { vpsProvisioner, remoteExec }
    );
    expect(vpsProvisioner).toHaveBeenCalledWith({
      businessId: "biz-std-default",
      tier: "standard",
      vpsSize: "kvm2",
      billingPeriod: null,
   hostingerTerm: null
    });
  });

  it("an explicit vps_size pin overrides the tier default (standard on kvm8) and lands in bootstrap + deploy env", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("s3"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-std-kvm8", tier: "standard", vpsSize: "kvm8" },
      { vpsProvisioner, remoteExec }
    );
    expect(vpsProvisioner).toHaveBeenCalledWith({
      businessId: "biz-std-kvm8",
      tier: "standard",
      vpsSize: "kvm8",
      billingPeriod: null,
   hostingerTerm: null
    });
    // Bootstrap (call 0) carries the pinned hardware profile: the slim
    // loader is base64-embedded, so decode it before asserting.
    const bootstrapCall = remoteExec.mock.calls[0][0] as { command: string };
    const b64 = /printf '%s' '([^']+)'/.exec(bootstrapCall.command)?.[1] ?? "";
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    expect(decoded).toContain("TIER='standard' VPS_SIZE='kvm8' bash");
    // Deploy env carries the hardware profile for deploy-client.sh.
    const cmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(cmd, "VPS_SIZE", "kvm8");
    expectDeployHasEnv(cmd, "TIER", "standard");
  });

  it("a corrupt vps_size value falls back to the tier default instead of failing", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("s4"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-corrupt", tier: "starter", vpsSize: "kvm999" },
      { vpsProvisioner, remoteExec }
    );
    expect(vpsProvisioner).toHaveBeenCalledWith({
      businessId: "biz-corrupt",
      tier: "starter",
      vpsSize: "kvm1",
      billingPeriod: null,
   hostingerTerm: null
    });
  });

  it("calls updateBusinessStatus twice (offline then online)", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter" },
      { vpsProvisioner, remoteExec }
    );
    expect(updateBusinessStatus).toHaveBeenCalledTimes(2);
    expect(updateBusinessStatus).toHaveBeenNthCalledWith(1, "biz-uuid-1", "offline", "42");
    expect(updateBusinessStatus).toHaveBeenNthCalledWith(2, "biz-uuid-1", "online", "42");
  });

  it("persists the resolved vps_size pin only after hostinger_vps_id points at the new box", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter" },
      { vpsProvisioner, remoteExec }
    );
    expect(updateBusinessVpsSize).toHaveBeenCalledWith("biz-uuid-1", "kvm1");
    // Pin write must come AFTER updateBusinessStatus("offline", newVpsId),
    // never while hostinger_vps_id still references the previous box.
    const statusOrder = vi.mocked(updateBusinessStatus).mock.invocationCallOrder[0];
    const pinOrder = vi.mocked(updateBusinessVpsSize).mock.invocationCallOrder[0];
    expect(pinOrder).toBeGreaterThan(statusOrder);

    vi.mocked(updateBusinessVpsSize).mockClear();
    await orchestrateProvisioning(
      { businessId: "biz-uuid-2", tier: "standard", vpsSize: "kvm2" },
      { vpsProvisioner, remoteExec }
    );
    expect(updateBusinessVpsSize).toHaveBeenCalledWith("biz-uuid-2", "kvm2");
  });

  it("fails the provision when the vps_size pin write fails (no silent unpinned kvm1)", async () => {
    // An unpinned kvm1 box would be treated as legacy kvm2/kvm8 hardware:
    // over-cap SMS would route to a local model that doesn't exist and fleet
    // redeploys would push an Ollama profile onto it. Surfacing the error (and
    // letting the provision retry) beats completing with a wrong-hardware pin.
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    vi.mocked(updateBusinessVpsSize).mockRejectedValueOnce(new Error("db blip"));
    await expect(
      orchestrateProvisioning(
        { businessId: "biz-uuid-1", tier: "starter" },
        { vpsProvisioner, remoteExec }
      )
    ).rejects.toThrow("db blip");
  });

  it("calls upsertBusinessConfig with no legacy Inworld columns", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "standard" },
      { vpsProvisioner, remoteExec }
    );
    expect(upsertBusinessConfig).toHaveBeenCalledTimes(1);
    const call = vi.mocked(upsertBusinessConfig).mock.calls[0][0];
    expect(call).not.toHaveProperty("inworld_agent_id");
  });

  it("bakes an enterprise custom compliance module into the provisioned soul", async () => {
    vi.mocked(getBusiness).mockResolvedValueOnce({
      business_type: "real_estate",
      tier: "enterprise",
      compliance_module: {
        customPrompt: "Never quote settlement amounts on any channel.",
        forbiddenTerms: ["merger"]
      }
    } as never);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());

    await orchestrateProvisioning(
      { businessId: "biz-comp-mod", tier: "enterprise" },
      { vpsProvisioner, remoteExec }
    );

    const call = vi.mocked(upsertBusinessConfig).mock.calls[0][0] as { soul_md: string };
    expect(call.soul_md).toContain("CUSTOM_COMPLIANCE_MODULE_START");
    expect(call.soul_md).toContain("Never quote settlement amounts on any channel.");
    expect(call.soul_md).toContain("- merger");
    // Platform guardrail still present, the module is additive.
    expect(call.soul_md).toContain("## Compliance");
  });

  it("preserves existing website_md when re-provisioning so the onboarding crawl is not wiped", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValueOnce({
      business_id: "biz-uuid-1",
      soul_md: "# s",
      identity_md: "# i",
      memory_md: "# m",
      website_md: "# crawled\nImportant business context",
      updated_at: "2026-04-20T00:00:00Z"
    } as never);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());

    await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "standard" },
      { vpsProvisioner, remoteExec }
    );

    const call = vi.mocked(upsertBusinessConfig).mock.calls[0][0];
    expect(call.website_md).toBe("# crawled\nImportant business context");
  });

  it("defaults website_md to empty string when no prior config exists", async () => {
    vi.mocked(getBusinessConfig).mockResolvedValueOnce(null as never);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());

    await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "standard" },
      { vpsProvisioner, remoteExec }
    );

    const call = vi.mocked(upsertBusinessConfig).mock.calls[0][0];
    expect(call.website_md).toBe("");
  });

  it("uses quoteEnv override when injected", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-quote-inject", tier: "starter" },
      { vpsProvisioner, remoteExec, quoteEnv: (v) => `<<${v}>>` }
    );
    const cmd = deployCallArg(remoteExec).command;
    expect(cmd).toContain("BUSINESS_ID=<<biz-quote-inject>>");
  });

  it("deploy command quotes empty strings for missing optional env vars", async () => {
    delete process.env.TELNYX_API_KEY;
    delete process.env.TELNYX_MESSAGING_PROFILE_ID;
    delete process.env.TELNYX_SMS_FROM_E164;
    delete process.env.STREAM_URL_SIGNING_SECRET;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_LIVE_MODEL;
    delete process.env.GEMINI_LIVE_ENABLED;
    delete process.env.GEMINI_ROWBOAT_MODEL;
    delete process.env.OWNER_CHAT_MODEL;
    delete process.env.APP_BASE_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.VOICE_BRIDGE_SRC;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.NOTIFICATIONS_WEBHOOK_TOKEN;
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-empty-env", tier: "starter" },
      { vpsProvisioner, remoteExec }
    );
    const cmd = deployCallArg(remoteExec).command;
    expect(cmd).toContain("TELNYX_API_KEY=''");
    expect(cmd).toContain("TELNYX_MESSAGING_PROFILE_ID=''");
    expect(cmd).toContain("TELNYX_SMS_FROM_E164=''");
    expect(cmd).toContain("STREAM_URL_SIGNING_SECRET=''");
    expect(cmd).toContain("BRIDGE_MEDIA_WSS_ORIGIN=''");
    expect(cmd).toContain("GOOGLE_API_KEY=''");
    expect(cmd).toContain("GEMINI_LIVE_MODEL=''");
    expect(cmd).toContain("GEMINI_LIVE_ENABLED=''");
    expect(cmd).toContain("GEMINI_LIVE_SESSION_MAX_MS=''");
    expect(cmd).toContain("GEMINI_ROWBOAT_MODEL=''");
    expect(cmd).toContain("OWNER_CHAT_MODEL=''");
    expect(cmd).toContain("APP_BASE_URL=''");
    expect(cmd).toContain("VOICE_BRIDGE_SRC=''");
    expect(cmd).toContain("VOICE_BRIDGE_SMS_RELOAD_SECRET=''");
    expect(cmd).toContain("SUPABASE_SERVICE_KEY=''");
    expect(cmd).toContain("NOTIFICATIONS_WEBHOOK_TOKEN=''");
  });

  it("skips SMS notification when neither ownerPhone nor TELNYX_OWNER_PHONE is set", async () => {
    delete process.env.TELNYX_OWNER_PHONE;
    const { sendTelnyxSms } = await import("@/lib/telnyx/messaging");
    vi.mocked(sendTelnyxSms).mockClear();
    const result = await orchestrateProvisioning(
      { businessId: "biz-no-phone", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.vpsId).toBe("42");
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("sends the live SMS FROM the tenant's own DID (never a shared env sender)", async () => {
    const { sendTelnyxSms } = await import("@/lib/telnyx/messaging");
    vi.mocked(sendTelnyxSms).mockClear();
    await orchestrateProvisioning(
      { businessId: "biz-own-did", tier: "starter", ownerPhone: "+15145550118" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendTelnyxSms).toHaveBeenCalledWith(
      expect.objectContaining({ fromE164: "+15559990000" }),
      "+15145550118",
      expect.stringContaining("Your New Coworker is live!"),
      // Quota-reserved (Nov 6 2026 hard-stop): counted against the pool
      // and refused at the monthly cap.
      { meterBusinessId: "biz-own-did" }
    );
    // The owner notice must land in sms_outbound_log (source owner_notify) so
    // it renders in the dashboard Texts owner thread like AiFlow notices do
    // (KYP Ads, Jul 14 2026: delivered but invisible in the dashboard).
    expect(outboundLogInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: "biz-own-did",
        to_e164: "+15145550118",
        from_e164: "+15559990000",
        source: "owner_notify",
        telnyx_message_id: "telnyx-msg-mock",
        channel: "sms"
      })
    );
  });

  it("suppressOwnerNotify skips owner email and SMS even when phone/email are set", async () => {
    const { sendTelnyxSms } = await import("@/lib/telnyx/messaging");
    const { sendOwnerEmail } = await import("@/lib/email/client");
    vi.mocked(sendTelnyxSms).mockClear();
    vi.mocked(sendOwnerEmail).mockClear();
    vi.mocked(outboundLogInsert).mockClear();
    await orchestrateProvisioning(
      {
        businessId: "biz-suppress-notify",
        tier: "starter",
        ownerPhone: "+15145550118",
        ownerEmail: "redacted16@example.com",
        suppressOwnerNotify: true
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendTelnyxSms).not.toHaveBeenCalled();
    expect(sendOwnerEmail).not.toHaveBeenCalled();
    expect(outboundLogInsert).not.toHaveBeenCalled();
  });

  // The ops "[ops] New signup live" alert is gated on deploySucceeded, but the
  // owner "Your New Coworker is live!" email and SMS were not. On a failed
  // signup deploy the customer was told they were live and ops was told
  // nothing. The stuck-alert scan is what pages ops for this case (business
  // online with percent < 100).
  it("does not tell the owner they are live when the deploy failed", async () => {
    const { sendTelnyxSms } = await import("@/lib/telnyx/messaging");
    const { sendOwnerEmail } = await import("@/lib/email/client");
    vi.mocked(sendTelnyxSms).mockClear();
    vi.mocked(sendOwnerEmail).mockClear();

    const result = await orchestrateProvisioning(
      {
        businessId: "biz-deploy-failed",
        tier: "starter",
        ownerPhone: "+15145550118",
        ownerEmail: "redacted16@example.com"
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec()),
        latestProvisioningStatus: async () => {
          throw new Error("deploy poll down");
        },
        sleep: async () => undefined
      }
    );

    expect(result.deploySucceeded).toBe(false);
    expect(sendOwnerEmail).not.toHaveBeenCalled();
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("alerts ops, and only ops, when the signup deploy fails", async () => {
    // The V17 fix above suppresses the owner's "you're live" email/SMS on a
    // failed deploy, but nothing told OPS either: the ops new-signup alert
    // is gated on deploySucceeded, a signup job is marked succeeded on a
    // normal return (no watchdog retry), and the stuck scan excludes
    // error-status rows from its band check. This pins the direct ops
    // alert as the one place a human learns about a failed signup deploy.
    const { sendOpsDeployFailedEmail, sendOpsNewSignupEmail } = await import(
      "@/lib/email/ops-notify"
    );
    const { sendOwnerEmail } = await import("@/lib/email/client");
    const { sendTelnyxSms } = await import("@/lib/telnyx/messaging");
    vi.mocked(sendOpsDeployFailedEmail).mockClear();
    vi.mocked(sendOpsNewSignupEmail).mockClear();
    vi.mocked(sendOwnerEmail).mockClear();
    vi.mocked(sendTelnyxSms).mockClear();

    await orchestrateProvisioning(
      {
        businessId: "biz-deploy-failed-ops",
        tier: "starter",
        ownerPhone: "+15145550118",
        ownerEmail: "redacted16@example.com",
        notifyOpsNewSignup: true
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec()),
        latestProvisioningStatus: async () => {
          throw new Error("deploy poll down");
        },
        sleep: async () => undefined
      }
    );

    expect(sendOpsDeployFailedEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-deploy-failed-ops",
        virtualMachineId: "42",
        phase: "deploy_exception",
        reason: "deploy poll down"
      })
    );
    // Admin only: no customer-facing notice of any kind, and no false
    // "new signup live" ops email either.
    expect(sendOwnerEmail).not.toHaveBeenCalled();
    expect(sendTelnyxSms).not.toHaveBeenCalled();
    expect(sendOpsNewSignupEmail).not.toHaveBeenCalled();
  });

  it("the ops deploy-failed alert names the failure site and the business", async () => {
    const { sendOpsDeployFailedEmail } = await import("@/lib/email/ops-notify");
    vi.mocked(sendOpsDeployFailedEmail).mockClear();
    vi.mocked(getBusiness).mockResolvedValue({
      name: "Acme Plumbing",
      business_type: "real_estate",
      status: "offline",
      hostinger_vps_id: null
    } as never);

    await orchestrateProvisioning(
      { businessId: "biz-deploy-failed-named", tier: "starter", ownerEmail: "o@test.com" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("43")),
        remoteExec: vi.fn().mockResolvedValue(okExec()),
        // The deploy client's own progress row reports failure, the
        // non-exception site (deploy_failed rather than deploy_exception).
        latestProvisioningStatus: async () => ({ phase: "deploy_client_failed" }) as never,
        sleep: async () => undefined
      }
    );

    expect(sendOpsDeployFailedEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        businessName: "Acme Plumbing",
        virtualMachineId: "43",
        phase: "deploy_failed",
        reason: "deploy_client_failed"
      })
    );
  });

  it("a failed outbound-log insert never fails provisioning (SMS already went out)", async () => {
    const { sendTelnyxSms } = await import("@/lib/telnyx/messaging");
    vi.mocked(sendTelnyxSms).mockClear();
    outboundLogInsert.mockResolvedValueOnce({ error: { message: "insert down" } });
    const result = await orchestrateProvisioning(
      { businessId: "biz-log-fail", tier: "starter", ownerPhone: "+15145550118" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.vpsId).toBe("42");
    expect(sendTelnyxSms).toHaveBeenCalledTimes(1);
  });

  it("tolerates a non-Error throw from the outbound-log write", async () => {
    const { sendTelnyxSms } = await import("@/lib/telnyx/messaging");
    vi.mocked(sendTelnyxSms).mockClear();
    outboundLogInsert.mockRejectedValueOnce("string boom");
    const result = await orchestrateProvisioning(
      { businessId: "biz-log-throw", tier: "starter", ownerPhone: "+15145550118" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.vpsId).toBe("42");
    expect(sendTelnyxSms).toHaveBeenCalledTimes(1);
  });

  it("skips the live SMS when the tenant has no DID to send from (no env fallback by design)", async () => {
    // The env-fallback sender once pointed at ANOTHER tenant's business
    // number (Jul 14 2026), a tenant without their own DID must skip, not
    // borrow a sender.
    const { sendTelnyxSms } = await import("@/lib/telnyx/messaging");
    vi.mocked(sendTelnyxSms).mockClear();
    vi.mocked(getBusinessTelnyxSettings).mockResolvedValueOnce(null as never);
    const result = await orchestrateProvisioning(
      { businessId: "biz-no-did", tier: "starter", ownerPhone: "+15145550118" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.vpsId).toBe("42");
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("falls back to the coerced onboarding phone for the SMS recipient", async () => {
    // KYP Ads (Jul 14 2026): checkout provisions pass no ownerPhone, and the
    // owner's onboarding phone is free-form ("514-555-0118"). The recipient
    // must resolve to the OWNER's number, not the platform ops phone.
    delete process.env.TELNYX_OWNER_PHONE;
    const { sendTelnyxSms } = await import("@/lib/telnyx/messaging");
    vi.mocked(sendTelnyxSms).mockClear();
    vi.mocked(getBusiness).mockResolvedValue({
      business_type: "real_estate",
      phone: "514-555-0118"
    } as never);
    try {
      await orchestrateProvisioning(
        { businessId: "biz-onboard-phone", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec())
        }
      );
      expect(sendTelnyxSms).toHaveBeenCalledWith(
        expect.anything(),
        "+15145550118",
        expect.stringContaining("Your New Coworker is live!"),
        expect.objectContaining({ meterBusinessId: "biz-onboard-phone" })
      );
      expect(vi.mocked(sendTelnyxSms).mock.calls[0][3]).not.toHaveProperty("meterMode");
    } finally {
      vi.mocked(getBusiness).mockResolvedValue({ business_type: "real_estate" } as never);
    }
  });

  it("skips owner email when no reachable address is on file (never ADMIN_EMAIL)", async () => {
    process.env.ADMIN_EMAIL = "admin@example.com";
    const { sendOwnerEmail } = await import("@/lib/email/client");
    vi.mocked(sendOwnerEmail).mockClear();
    const result = await orchestrateProvisioning(
      { businessId: "biz-no-email", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.vpsId).toBe("42");
    expect(sendOwnerEmail).not.toHaveBeenCalled();
  });

  it("sends the live owner email from the business row when input ownerEmail is omitted", async () => {
    process.env.ADMIN_EMAIL = "admin@example.com";
    const { getBusiness } = await import("@/lib/db/businesses");
    vi.mocked(getBusiness).mockResolvedValue({
      business_type: "real_estate",
      status: "offline",
      owner_email: "scar@example.com",
      name: "Scar Fairy"
    } as never);
    const { sendOwnerEmail } = await import("@/lib/email/client");
    vi.mocked(sendOwnerEmail).mockClear();
    await orchestrateProvisioning(
      { businessId: "biz-webhook-path", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendOwnerEmail).toHaveBeenCalledWith(
      expect.any(String),
      "scar@example.com",
      expect.stringContaining("live"),
      expect.any(Object)
    );
    vi.mocked(getBusiness).mockResolvedValue({ business_type: "real_estate" } as never);
  });

  it("skips owner email when owner_email is still the pending onboarding sentinel", async () => {
    process.env.ADMIN_EMAIL = "admin@example.com";
    const { getBusiness } = await import("@/lib/db/businesses");
    vi.mocked(getBusiness).mockResolvedValue({
      business_type: "real_estate",
      status: "offline",
      owner_email: "pending+biz-webhook-path@onboarding.local"
    } as never);
    const { sendOwnerEmail } = await import("@/lib/email/client");
    vi.mocked(sendOwnerEmail).mockClear();
    await orchestrateProvisioning(
      { businessId: "biz-webhook-path", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendOwnerEmail).not.toHaveBeenCalled();
    vi.mocked(getBusiness).mockResolvedValue({ business_type: "real_estate" } as never);
  });

  it("does not fail provisioning when recording ops alert sent throws", async () => {
    vi.mocked(recordProvisioningProgress).mockImplementation(async (params) => {
      if (params.phase === "ops_new_signup_alert_sent") {
        throw new Error("log insert down");
      }
      return {
        id: "00000000-0000-4000-8000-000000000099",
        business_id: params.businessId,
        task_type: "provisioning",
        status: "thinking",
        log_payload: {}
      } as never;
    });
    await expect(
      orchestrateProvisioning(
        {
          businessId: "biz-ops-log-fail",
          tier: "starter",
          ownerEmail: "owner@test.com",
          notifyOpsNewSignup: true
        },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec())
        }
      )
    ).resolves.toMatchObject({ vpsId: "42" });
  });

  it("does not fail provisioning when recording ops alert sent rejects non-Error", async () => {
    vi.mocked(recordProvisioningProgress).mockImplementation(async (params) => {
      if (params.phase === "ops_new_signup_alert_sent") {
        throw "log weird";
      }
      return {
        id: "00000000-0000-4000-8000-000000000099",
        business_id: params.businessId,
        task_type: "provisioning",
        status: "thinking",
        log_payload: {}
      } as never;
    });
    await expect(
      orchestrateProvisioning(
        {
          businessId: "biz-ops-log-weird",
          tier: "starter",
          ownerEmail: "owner@test.com",
          notifyOpsNewSignup: true
        },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec())
        }
      )
    ).resolves.toMatchObject({ vpsId: "42" });
  });

  it("retries recording ops alert sent after a transient log failure", async () => {
    let opsLogAttempts = 0;
    vi.mocked(recordProvisioningProgress).mockImplementation(async (params) => {
      if (params.phase === "ops_new_signup_alert_sent") {
        opsLogAttempts += 1;
        if (opsLogAttempts === 1) {
          throw new Error("transient log insert");
        }
      }
      return {
        id: "00000000-0000-4000-8000-000000000099",
        business_id: params.businessId,
        task_type: "provisioning",
        status: "thinking",
        log_payload: {}
      } as never;
    });
    await orchestrateProvisioning(
      {
        businessId: "biz-ops-log-retry",
        tier: "starter",
        ownerEmail: "owner@test.com",
        notifyOpsNewSignup: true
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(opsLogAttempts).toBe(2);
  });

  it("does not send ops new-signup email unless notifyOpsNewSignup is set", async () => {
    const { sendOpsNewSignupEmail } = await import("@/lib/email/ops-notify");
    vi.mocked(sendOpsNewSignupEmail).mockClear();
    await orchestrateProvisioning(
      { businessId: "biz-plan-change", tier: "standard", ownerEmail: "owner@test.com" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("100")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendOpsNewSignupEmail).not.toHaveBeenCalled();
  });

  it("does not record ops alert sent when the email send fails", async () => {
    const { sendOpsNewSignupEmail } = await import("@/lib/email/ops-notify");
    vi.mocked(sendOpsNewSignupEmail).mockResolvedValueOnce(false);
    vi.mocked(recordProvisioningProgress).mockClear();
    await orchestrateProvisioning(
      {
        businessId: "biz-ops-send-fail",
        tier: "starter",
        ownerEmail: "owner@test.com",
        notifyOpsNewSignup: true
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(recordProvisioningProgress).not.toHaveBeenCalledWith(
      expect.objectContaining({ phase: "ops_new_signup_alert_sent" })
    );
    expect(sendOpsNewSignupEmail).toHaveBeenCalled();
  });

  it("sends ops new-signup email on first provision but not on reprovision", async () => {
    const { getBusiness } = await import("@/lib/db/businesses");
    const { sendOpsNewSignupEmail } = await import("@/lib/email/ops-notify");
    vi.mocked(sendOpsNewSignupEmail).mockClear();
    vi.mocked(hasPriorOpsNewSignupAlert).mockResolvedValue(false);

    vi.mocked(getBusiness).mockResolvedValue({
      business_type: "real_estate",
      status: "offline",
      hostinger_vps_id: null,
      owner_email: "owner@test.com",
      name: "Acme"
    } as never);
    await orchestrateProvisioning(
      {
        businessId: "biz-first",
        tier: "starter",
        ownerEmail: "owner@test.com",
        notifyOpsNewSignup: true
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendOpsNewSignupEmail).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-first", ownerEmail: "owner@test.com" })
    );
    expect(recordProvisioningProgress).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-first", phase: "ops_new_signup_alert_sent" })
    );

    vi.mocked(sendOpsNewSignupEmail).mockClear();
    vi.mocked(hasPriorOpsNewSignupAlert).mockResolvedValue(true);
    vi.mocked(getBusiness).mockResolvedValue({
      business_type: "real_estate",
      status: "online",
      hostinger_vps_id: "42",
      owner_email: "owner@test.com",
      name: "Acme"
    } as never);
    await orchestrateProvisioning(
      {
        businessId: "biz-first",
        tier: "starter",
        ownerEmail: "owner@test.com",
        notifyOpsNewSignup: true
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("43")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendOpsNewSignupEmail).not.toHaveBeenCalled();
    vi.mocked(getBusiness).mockResolvedValue({ business_type: "real_estate" } as never);
  });

  it("sends ops new-signup email when a retry succeeds after a prior failed deploy", async () => {
    const { getBusiness } = await import("@/lib/db/businesses");
    const { sendOpsNewSignupEmail } = await import("@/lib/email/ops-notify");
    vi.mocked(sendOpsNewSignupEmail).mockClear();
    vi.mocked(hasPriorOpsNewSignupAlert).mockResolvedValue(false);
    vi.mocked(getBusiness).mockResolvedValue({
      business_type: "real_estate",
      status: "online",
      hostinger_vps_id: "42",
      owner_email: "owner@test.com",
      name: "Acme"
    } as never);
    await orchestrateProvisioning(
      {
        businessId: "biz-retry",
        tier: "starter",
        ownerEmail: "owner@test.com",
        notifyOpsNewSignup: true
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendOpsNewSignupEmail).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-retry", ownerEmail: "owner@test.com" })
    );
    vi.mocked(getBusiness).mockResolvedValue({ business_type: "real_estate" } as never);
  });

  it("does not send ops new-signup email when deploy fails", async () => {
    const { getBusiness } = await import("@/lib/db/businesses");
    const { sendOpsNewSignupEmail } = await import("@/lib/email/ops-notify");
    vi.mocked(sendOpsNewSignupEmail).mockClear();

    vi.mocked(getBusiness).mockResolvedValue({
      business_type: "real_estate",
      status: "offline",
      hostinger_vps_id: null,
      owner_email: "owner@test.com",
      name: "Acme"
    } as never);
    await orchestrateProvisioning(
      {
        businessId: "biz-deploy-fail",
        tier: "starter",
        ownerEmail: "owner@test.com",
        notifyOpsNewSignup: true
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn(async (args: { command?: string }): Promise<SshExecResult> =>
          String(args?.command ?? "").includes("/opt/deploy-client.sh")
            ? { exitCode: 1, signal: null, stdout: "", stderr: "boom" }
            : okExec()
        )
      }
    );
    expect(sendOpsNewSignupEmail).not.toHaveBeenCalled();
    vi.mocked(getBusiness).mockResolvedValue({ business_type: "real_estate" } as never);
  });

  it("ops new-signup email omits pending owner sentinel from ownerEmail field", async () => {
    const { getBusiness } = await import("@/lib/db/businesses");
    const { sendOpsNewSignupEmail } = await import("@/lib/email/ops-notify");
    vi.mocked(sendOpsNewSignupEmail).mockClear();
    vi.mocked(getBusiness).mockResolvedValue({
      business_type: "real_estate",
      status: "offline",
      hostinger_vps_id: null,
      owner_email: "pending+abc@onboarding.local",
      name: "Acme"
    } as never);
    await orchestrateProvisioning(
      { businessId: "biz-pending", tier: "starter", notifyOpsNewSignup: true },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendOpsNewSignupEmail).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-pending", ownerEmail: null })
    );
    vi.mocked(getBusiness).mockResolvedValue({ business_type: "real_estate" } as never);
  });

  it("still sends ops new-signup email when hasPriorOpsNewSignupAlert lookup fails", async () => {
    const { getBusiness } = await import("@/lib/db/businesses");
    const { sendOpsNewSignupEmail } = await import("@/lib/email/ops-notify");
    vi.mocked(hasPriorOpsNewSignupAlert).mockRejectedValueOnce(new Error("logs db down"));
    vi.mocked(getBusiness).mockResolvedValue({
      business_type: "real_estate",
      status: "offline",
      hostinger_vps_id: null,
      owner_email: "owner@test.com",
      name: "Acme"
    } as never);
    vi.mocked(sendOpsNewSignupEmail).mockClear();
    await orchestrateProvisioning(
      {
        businessId: "biz-prior-lookup-fail",
        tier: "starter",
        ownerEmail: "owner@test.com",
        notifyOpsNewSignup: true
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendOpsNewSignupEmail).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-prior-lookup-fail" })
    );
    vi.mocked(getBusiness).mockResolvedValue({ business_type: "real_estate" } as never);
  });

  it("still sends ops new-signup email when hasPriorOpsNewSignupAlert rejects non-Error", async () => {
    const { sendOpsNewSignupEmail } = await import("@/lib/email/ops-notify");
    vi.mocked(hasPriorOpsNewSignupAlert).mockRejectedValueOnce("weird");
    vi.mocked(sendOpsNewSignupEmail).mockClear();
    await orchestrateProvisioning(
      {
        businessId: "biz-prior-lookup-weird",
        tier: "starter",
        ownerEmail: "owner@test.com",
        notifyOpsNewSignup: true
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendOpsNewSignupEmail).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-prior-lookup-weird" })
    );
  });

  it("still sends ops new-signup email when route/subscription lookups fail", async () => {
    const { getBusiness } = await import("@/lib/db/businesses");
    const { getSubscription } = await import("@/lib/db/subscriptions");
    const { sendOpsNewSignupEmail } = await import("@/lib/email/ops-notify");
    vi.mocked(getBusiness).mockResolvedValue({
      business_type: "real_estate",
      status: "offline",
      hostinger_vps_id: null,
      owner_email: "owner@test.com",
      name: "Acme"
    } as never);
    vi.mocked(getTelnyxVoiceRouteForBusiness).mockRejectedValueOnce(new Error("route db down"));
    vi.mocked(getSubscription).mockRejectedValueOnce(new Error("sub db down"));
    vi.mocked(sendOpsNewSignupEmail).mockClear();
    await orchestrateProvisioning(
      {
        businessId: "biz-lookup-fail",
        tier: "starter",
        ownerEmail: "owner@test.com",
        notifyOpsNewSignup: true
      },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(sendOpsNewSignupEmail).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-lookup-fail", didE164: null, billingPeriod: null })
    );
    vi.mocked(getBusiness).mockResolvedValue({ business_type: "real_estate" } as never);
    vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValue(null);
    vi.mocked(getSubscription).mockResolvedValue(null);
  });

  it("does not abort the deploy when AI-mailbox reservation fails (Error and non-Error)", async () => {
    vi.mocked(ensureTenantMailbox).mockRejectedValueOnce(new Error("mailbox db down"));
    const result = await orchestrateProvisioning(
      { businessId: "biz-mailbox-fail", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.vpsId).toBe("42");
    expect(ensureTenantMailbox).toHaveBeenCalledWith("biz-mailbox-fail");

    // Non-Error rejection exercises the String(err) fallback branch.
    vi.mocked(ensureTenantMailbox).mockRejectedValueOnce("mailbox weird");
    const result2 = await orchestrateProvisioning(
      { businessId: "biz-mailbox-fail-2", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result2.vpsId).toBe("42");
  });

  it("deploy command forwards voice-bridge env when set", async () => {
    process.env.GOOGLE_API_KEY = "sk-live-abc";
    process.env.GEMINI_LIVE_MODEL = "gemini-3.1-flash-live-preview";
    process.env.GEMINI_LIVE_ENABLED = "false";
    // VOICE_TRANSCRIPTION_ENABLED is set here so the populated branch of
    // its `?? ""` nullish-coalescing is exercised; the other deploy-env
    // tests in this file leave the var unset, which already covers the
    // empty-fallback branch.
    process.env.VOICE_TRANSCRIPTION_ENABLED = "true";
    // Per-box session cap override (the HQ demo line pins 5 minutes).
    process.env.GEMINI_LIVE_SESSION_MAX_MS = "300000";
    process.env.VOICE_BRIDGE_SRC = "/opt/newcoworker-repo/vps/voice-bridge";
    process.env.VOICE_NAME = "Puck";
    process.env.SMS_CHAT_MODEL = "gemini-2.5-flash-lite";
    process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET = "bridge-reload-secret";
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-bridge", tier: "standard" },
      { vpsProvisioner, remoteExec }
    );
    const cmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(cmd, "GOOGLE_API_KEY", "sk-live-abc");
    expectDeployHasEnv(cmd, "GEMINI_LIVE_MODEL", "gemini-3.1-flash-live-preview");
    expectDeployHasEnv(cmd, "GEMINI_LIVE_ENABLED", "false");
    expectDeployHasEnv(cmd, "VOICE_TRANSCRIPTION_ENABLED", "true");
    expectDeployHasEnv(cmd, "GEMINI_LIVE_SESSION_MAX_MS", "300000");
    expectDeployHasEnv(cmd, "VOICE_BRIDGE_SRC", "/opt/newcoworker-repo/vps/voice-bridge");
    expectDeployHasEnv(cmd, "VOICE_NAME", "Puck");
    expectDeployHasEnv(cmd, "SMS_CHAT_MODEL", "gemini-2.5-flash-lite");
    expectDeployHasEnv(cmd, "VOICE_BRIDGE_SMS_RELOAD_SECRET", "bridge-reload-secret");
  });

  it("per-tenant enterprise model overrides win over platform env", async () => {
    process.env.GEMINI_LIVE_MODEL = "gemini-3.1-flash-live-preview";
    process.env.OWNER_CHAT_MODEL = "gemini-2.5-flash-lite";
    process.env.SMS_CHAT_MODEL = "gemini-2.5-flash-lite";
    process.env.VOICE_NAME = "Puck";
    // Once-scoped so the module-level default row keeps serving later tests.
    vi.mocked(getBusiness).mockResolvedValueOnce({
      business_type: "real_estate",
      tier: "enterprise",
      enterprise_models: {
        ownerChatModel: "gemini-3.1-pro",
        smsChatModel: "gemini-3.1-flash",
        geminiLiveModel: "gemini-3.2-flash-live-preview"
      }
    } as never);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-ent-models", tier: "enterprise" },
      { vpsProvisioner, remoteExec }
    );
    const cmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(cmd, "OWNER_CHAT_MODEL", "gemini-3.1-pro");
    expectDeployHasEnv(cmd, "SMS_CHAT_MODEL", "gemini-3.1-flash");
    expectDeployHasEnv(cmd, "GEMINI_LIVE_MODEL", "gemini-3.2-flash-live-preview");
    // VOICE_NAME is no longer an enterprise_models override: the tenant's voice
    // lives in business_telnyx_settings.voice_name and is read per call, so the
    // box env stays whatever the platform set (a per-box ops override only).
    expectDeployHasEnv(cmd, "VOICE_NAME", "Puck");
  });

  it("deploy command includes Telnyx env and gateway token", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-env", tier: "starter" },
      { vpsProvisioner, remoteExec }
    );
    const cmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(cmd, "TELNYX_API_KEY", "mock_telnyx");
    expectDeployHasEnv(cmd, "TELNYX_MESSAGING_PROFILE_ID", "mock_prof");
    expectDeployHasEnv(cmd, "ROWBOAT_GATEWAY_TOKEN", "mock_gateway_token");
    expectDeployHasEnv(cmd, "TIER", "starter");
    expect(cmd).not.toContain("INWORLD_AGENT_ID");
    expect(cmd).not.toContain("OPENCLAW_GATEWAY_TOKEN");
  });

  it("SSH exec is invoked with host/username/privateKey from the vpsProvisioner result", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("100", "9.9.9.9", "MY_PEM"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-ssh-args", tier: "starter" },
      { vpsProvisioner, remoteExec }
    );
    const arg = deployCallArg(remoteExec);
    expect(arg.host).toBe("9.9.9.9");
    expect(arg.username).toBe("root");
    expect(arg.privateKeyPem).toBe("MY_PEM");
    expect(arg.command).toContain("/opt/deploy-client.sh");
  });

  it("continues even when email notification fails", async () => {
    const { sendOwnerEmail } = await import("@/lib/email/client");
    vi.mocked(sendOwnerEmail).mockRejectedValueOnce(new Error("SMTP error"));
    const result = await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter", ownerEmail: "owner@test.com" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.vpsId).toBe("42");
  });

  it("continues even when SMS notification fails", async () => {
    const { sendTelnyxSms } = await import("@/lib/telnyx/messaging");
    vi.mocked(sendTelnyxSms).mockRejectedValueOnce(new Error("Telnyx error"));
    const result = await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter", ownerPhone: "+15550001111" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.vpsId).toBe("42");
  });

  it("covers non-Error thrown from email notification", async () => {
    const { sendOwnerEmail } = await import("@/lib/email/client");
    vi.mocked(sendOwnerEmail).mockRejectedValueOnce("non-error-string");
    const result = await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter", ownerEmail: "owner@test.com" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.tunnelUrl).toBeTruthy();
  });

  it("covers non-Error thrown from SMS notification", async () => {
    const { sendTelnyxSms } = await import("@/lib/telnyx/messaging");
    vi.mocked(sendTelnyxSms).mockRejectedValueOnce("non-error-sms");
    const result = await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter", ownerPhone: "+15550001111" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.tunnelUrl).toBeTruthy();
  });

  // Deploy-failure tests: bootstrap (call 0) must succeed so the orchestrator
  // reaches the deploy phase, then deploy (call 1) exhibits the failure being
  // asserted. Bootstrap failure is FATAL and is covered separately below.
  it("continues when deploy remoteExec returns non-zero exit code", async () => {
    const remoteExec = vi
      .fn()
      .mockResolvedValueOnce(okExec())
      .mockResolvedValueOnce({ exitCode: 1, signal: null, stdout: "", stderr: "deploy failed" });
    const result = await orchestrateProvisioning(
      { businessId: "biz-fail-exec", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec
      }
    );
    expect(result.vpsId).toBe("42");
  });

  it("continues when deploy remoteExec non-zero with empty stderr/stdout", async () => {
    const remoteExec = vi
      .fn()
      .mockResolvedValueOnce(okExec())
      .mockResolvedValueOnce({ exitCode: 1, signal: null, stdout: "", stderr: "" });
    const result = await orchestrateProvisioning(
      { businessId: "biz-fail-exec-empty", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec
      }
    );
    expect(result.vpsId).toBe("42");
  });

  it("continues when deploy remoteExec throws an Error", async () => {
    const remoteExec = vi
      .fn()
      .mockResolvedValueOnce(okExec())
      .mockRejectedValueOnce(new Error("SSH timeout"));
    const result = await orchestrateProvisioning(
      { businessId: "biz-err-exec", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec
      }
    );
    expect(result.vpsId).toBe("42");
  });

  it("continues when deploy remoteExec throws a non-Error value", async () => {
    const remoteExec = vi
      .fn()
      .mockResolvedValueOnce(okExec())
      .mockRejectedValueOnce("network error");
    const result = await orchestrateProvisioning(
      { businessId: "biz-throw-exec", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec
      }
    );
    expect(result.vpsId).toBe("42");
  });

  it("passes NOTIFICATIONS_WEBHOOK_TOKEN env through to deploy command", async () => {
    process.env.NOTIFICATIONS_WEBHOOK_TOKEN = "webhook-test-token";
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-token-test", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec
      }
    );
    expectDeployHasEnv(
      deployCallArg(remoteExec).command,
      "NOTIFICATIONS_WEBHOOK_TOKEN",
      "webhook-test-token"
    );
  });

  it("falls back NOTIFICATIONS_WEBHOOK_TOKEN to SUPABASE_SERVICE_ROLE_KEY", async () => {
    delete process.env.NOTIFICATIONS_WEBHOOK_TOKEN;
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key-fallback";
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-fallback", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec
      }
    );
    expectDeployHasEnv(
      deployCallArg(remoteExec).command,
      "NOTIFICATIONS_WEBHOOK_TOKEN",
      "service-key-fallback"
    );
  });

  it("enterprise tier provisions on the standard box profile with default kvm8 hardware", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("e1"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-enterprise", tier: "enterprise" },
      { vpsProvisioner, remoteExec }
    );
    // The box tier narrows to STANDARD (compose stack, Ollama model
    // selection) while the hardware default is the enterprise kvm8.
    expect(vpsProvisioner).toHaveBeenCalledWith({
      businessId: "biz-enterprise",
      tier: "standard",
      vpsSize: "kvm8",
      billingPeriod: null,
   hostingerTerm: null
    });
    const bootstrapCall = remoteExec.mock.calls[0][0] as { command: string };
    const b64 = /printf '%s' '([^']+)'/.exec(bootstrapCall.command)?.[1] ?? "";
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    expect(decoded).toContain("TIER='standard' VPS_SIZE='kvm8' bash");
    const cmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(cmd, "TIER", "standard");
    expectDeployHasEnv(cmd, "VPS_SIZE", "kvm8");
  });

  it("enterprise honors an explicit vps_size pin over the kvm8 default", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("e2"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-enterprise-2", tier: "enterprise", vpsSize: "kvm2" },
      { vpsProvisioner, remoteExec }
    );
    expect(vpsProvisioner).toHaveBeenCalledWith({
      businessId: "biz-enterprise-2",
      tier: "standard",
      vpsSize: "kvm2",
      billingPeriod: null,
   hostingerTerm: null
    });
  });

  it("enterprise publishes the render tunnel hostname (standard-plus entitlement)", async () => {
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("e3"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const cfStub = vi.fn().mockResolvedValue({
      tunnelId: "t-ent",
      token: "PER_TENANT_TOKEN",
      hostname: "biz-ent.newcoworker.com",
      voiceHostname: "voice-biz-ent.newcoworker.com",
      renderHostname: "render-biz-ent.newcoworker.com"
    });
    await orchestrateProvisioning(
      { businessId: "biz-ent", tier: "enterprise" },
      { vpsProvisioner, remoteExec, cloudflareTunnel: cfStub }
    );
    expect(cfStub).toHaveBeenCalledWith({
      businessId: "biz-ent",
      renderEnabled: true,
      dataEnabled: false
    });
  });

  it("enterprise with residency past 'supabase' publishes the data hostname + deploy flag", async () => {
    // The gate keys on the REAL tier from the business row (the box tier is
    // narrowed to standard) plus the enterprise-only data_residency_mode.
    vi.mocked(getBusiness).mockResolvedValueOnce({
      business_type: "real_estate",
      tier: "enterprise",
      data_residency_mode: "dual"
    } as never);
    vi.mocked(listActiveGatewayTokensForBusiness).mockResolvedValueOnce([
      "mock_gateway_token",
      "old-rotated-token"
    ]);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("e4"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const cfStub = vi.fn().mockResolvedValue({
      tunnelId: "t-res",
      token: "PER_TENANT_TOKEN",
      hostname: "biz-res.newcoworker.com",
      voiceHostname: "voice-biz-res.newcoworker.com",
      renderHostname: "render-biz-res.newcoworker.com",
      dataHostname: "data-biz-res.newcoworker.com"
    });
    await orchestrateProvisioning(
      { businessId: "biz-res", tier: "enterprise" },
      { vpsProvisioner, remoteExec, cloudflareTunnel: cfStub }
    );
    expect(cfStub).toHaveBeenCalledWith({
      businessId: "biz-res",
      renderEnabled: true,
      dataEnabled: true
    });
    // deploy-client.sh gets the stack gate so the box stands the containers up.
    const cmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(cmd, "DATA_RESIDENCY_ENABLED", "true");
    // Bearer list = every non-revoked token, with the deploy token guaranteed
    // present. The mocked list already contains it, so no prepend happens.
    expectDeployHasEnv(cmd, "DATA_API_TOKENS", "mock_gateway_token,old-rotated-token");
    // Escrowed backup passphrase reaches the box for the encrypted-dump timer.
    expectDeployHasEnv(cmd, "RESIDENCY_BACKUP_PASSPHRASE", "escrowed-backup-pass");
    // Default destination: ciphertext uploads to central Storage.
    expectDeployHasEnv(cmd, "RESIDENCY_BACKUP_DESTINATION", "central");
  });

  it("residency_backup_destination='onbox' reaches the box (in-region ciphertext)", async () => {
    vi.mocked(getBusiness).mockResolvedValueOnce({
      business_type: "real_estate",
      tier: "enterprise",
      data_residency_mode: "vps",
      residency_backup_destination: "onbox"
    } as never);
    vi.mocked(listActiveGatewayTokensForBusiness).mockResolvedValueOnce(["mock_gateway_token"]);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("e9"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-res-onbox", tier: "enterprise", ownerEmail: "o@test.com" },
      { vpsProvisioner, remoteExec }
    );
    const cmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(cmd, "RESIDENCY_BACKUP_DESTINATION", "onbox");
  });

  it("prepends the deploy token to DATA_API_TOKENS when the DB list lacks it", async () => {
    // Covers the rotation race where this deploy just minted a token the
    // list read predates, the data-api must still accept it.
    vi.mocked(getBusiness).mockResolvedValueOnce({
      business_type: "real_estate",
      tier: "enterprise",
      data_residency_mode: "vps"
    } as never);
    vi.mocked(listActiveGatewayTokensForBusiness).mockResolvedValueOnce(["stale-token"]);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("e7"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-res-rot", tier: "enterprise" },
      { vpsProvisioner, remoteExec }
    );
    expectDeployHasEnv(
      deployCallArg(remoteExec).command,
      "DATA_API_TOKENS",
      "mock_gateway_token,stale-token"
    );
  });

  it("enterprise still in 'supabase' mode gets no data hostname and an empty deploy flag", async () => {
    vi.mocked(getBusiness).mockResolvedValueOnce({
      business_type: "real_estate",
      tier: "enterprise",
      data_residency_mode: "supabase"
    } as never);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("e5"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const cfStub = vi.fn().mockResolvedValue({
      tunnelId: "t-res2",
      token: "PER_TENANT_TOKEN",
      hostname: "biz-res2.newcoworker.com",
      voiceHostname: "voice-biz-res2.newcoworker.com",
      renderHostname: "render-biz-res2.newcoworker.com"
    });
    await orchestrateProvisioning(
      { businessId: "biz-res2", tier: "enterprise" },
      { vpsProvisioner, remoteExec, cloudflareTunnel: cfStub }
    );
    expect(cfStub).toHaveBeenCalledWith({
      businessId: "biz-res2",
      renderEnabled: true,
      dataEnabled: false
    });
    const offCmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(offCmd, "DATA_RESIDENCY_ENABLED", "");
    // No escrow mint for non-residency deploys, the passphrase stays empty.
    expectDeployHasEnv(offCmd, "RESIDENCY_BACKUP_PASSPHRASE", "");
  });

  it("enterprise with NO residency column (pre-migration row) defaults to supabase mode", async () => {
    vi.mocked(getBusiness).mockResolvedValueOnce({
      business_type: "real_estate",
      tier: "enterprise"
    } as never);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("e6"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const cfStub = vi.fn().mockResolvedValue({
      tunnelId: "t-res3",
      token: "PER_TENANT_TOKEN",
      hostname: "biz-res3.newcoworker.com",
      voiceHostname: "voice-biz-res3.newcoworker.com",
      renderHostname: "render-biz-res3.newcoworker.com"
    });
    await orchestrateProvisioning(
      { businessId: "biz-res3", tier: "enterprise" },
      { vpsProvisioner, remoteExec, cloudflareTunnel: cfStub }
    );
    expect(cfStub).toHaveBeenCalledWith({
      businessId: "biz-res3",
      renderEnabled: true,
      dataEnabled: false
    });
  });

  it("a non-enterprise tenant never gets the data plane even with a stray residency mode", async () => {
    // Defense-in-depth: the DB gate blocks non-enterprise forward flips, but
    // the orchestrator re-checks the tier so a corrupt row can't leak a
    // data hostname onto a standard box.
    vi.mocked(getBusiness).mockResolvedValueOnce({
      business_type: "real_estate",
      tier: "standard",
      data_residency_mode: "vps"
    } as never);
    const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("s9"));
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const cfStub = vi.fn().mockResolvedValue({
      tunnelId: "t-std9",
      token: "PER_TENANT_TOKEN",
      hostname: "biz-std9.newcoworker.com",
      voiceHostname: "voice-biz-std9.newcoworker.com",
      renderHostname: "render-biz-std9.newcoworker.com"
    });
    await orchestrateProvisioning(
      { businessId: "biz-std9", tier: "standard" },
      { vpsProvisioner, remoteExec, cloudflareTunnel: cfStub }
    );
    expect(cfStub).toHaveBeenCalledWith({
      businessId: "biz-std9",
      renderEnabled: true,
      dataEnabled: false
    });
  });

  it("falls back RESEND_API_KEY to '' when unset but ownerEmail provided", async () => {
    delete process.env.RESEND_API_KEY;
    const result = await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter", ownerEmail: "direct@test.com" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.tunnelUrl).toBeTruthy();
  });

  it("falls back ROWBOAT_GATEWAY_TOKEN and NEXT_PUBLIC_APP_URL when unset", async () => {
    delete process.env.ROWBOAT_GATEWAY_TOKEN;
    delete process.env.NEXT_PUBLIC_APP_URL;
    const result = await orchestrateProvisioning(
      { businessId: "biz-uuid-1", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.tunnelUrl).toBeTruthy();
  });

  it("falls back SUPABASE_URL to empty string when unset", async () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-no-supabase-url", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec
      }
    );
    expect(deployCallArg(remoteExec).command).toContain("SUPABASE_URL=''");
  });

  it("per-tenant tunnel: uses CF provisioner token + hostname when injected", async () => {
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const cfStub = vi.fn().mockResolvedValue({
      tunnelId: "tun-42",
      token: "PER_TENANT_TOKEN",
      hostname: "biz-cf.newcoworker.com",
      voiceHostname: "voice-biz-cf.newcoworker.com"
    });
    const result = await orchestrateProvisioning(
      { businessId: "biz-cf", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec,
        cloudflareTunnel: cfStub
      }
    );
    // Starter tier: render sidecar is NOT deployed, so the tunnel must not
    // publish a render hostname for it.
    expect(cfStub).toHaveBeenCalledWith({
      businessId: "biz-cf",
      renderEnabled: false,
      dataEnabled: false
    });
    expect(result.tunnelUrl).toBe("https://biz-cf.newcoworker.com");
    const cmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(cmd, "CLOUDFLARE_TUNNEL_TOKEN", "PER_TENANT_TOKEN");
    expectDeployHasEnv(cmd, "BRIDGE_MEDIA_WSS_ORIGIN", "wss://voice-biz-cf.newcoworker.com");
  });

  it("per-tenant tunnel: enables the render hostname on non-starter (standard) tiers", async () => {
    process.env.AIFLOW_RENDER_TOKEN = "RENDER_BEARER";
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const cfStub = vi.fn().mockResolvedValue({
      tunnelId: "tun-43",
      token: "PER_TENANT_TOKEN_STD",
      hostname: "biz-std.newcoworker.com",
      voiceHostname: "voice-biz-std.newcoworker.com",
      renderHostname: "render-biz-std.newcoworker.com"
    });
    await orchestrateProvisioning(
      { businessId: "biz-std", tier: "standard" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec,
        cloudflareTunnel: cfStub
      }
    );
    expect(cfStub).toHaveBeenCalledWith({
      businessId: "biz-std",
      renderEnabled: true,
      dataEnabled: false
    });
    // The shared render bearer must reach the VPS deploy command.
    expectDeployHasEnv(deployCallArg(remoteExec).command, "AIFLOW_RENDER_TOKEN", "RENDER_BEARER");
  });

  it("per-tenant tunnel: falls back to env CLOUDFLARE_TUNNEL_TOKEN when provisioner throws", async () => {
    process.env.CLOUDFLARE_TUNNEL_TOKEN = "SHARED_ENV_TOKEN";
    process.env.BRIDGE_MEDIA_WSS_ORIGIN = "wss://shared-voice.example.com";
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const cfStub = vi.fn().mockRejectedValue(new Error("Invalid API Token"));
    const result = await orchestrateProvisioning(
      { businessId: "biz-cf-fail", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec,
        cloudflareTunnel: cfStub
      }
    );
    expect(result.tunnelUrl).toBe("https://biz-cf-fail.newcoworker.com");
    const cmd = deployCallArg(remoteExec).command;
    expectDeployHasEnv(cmd, "CLOUDFLARE_TUNNEL_TOKEN", "SHARED_ENV_TOKEN");
    expectDeployHasEnv(cmd, "BRIDGE_MEDIA_WSS_ORIGIN", "wss://shared-voice.example.com");
  });

  it("per-tenant tunnel: stringifies non-Error rejections before logging", async () => {
    process.env.CLOUDFLARE_TUNNEL_TOKEN = "SHARED_ENV_TOKEN_NONERR";
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const cfStub = vi.fn().mockRejectedValue("cf-exploded-as-string");
    const result = await orchestrateProvisioning(
      { businessId: "biz-cf-nonerr", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec,
        cloudflareTunnel: cfStub
      }
    );
    expect(result.tunnelUrl).toBe("https://biz-cf-nonerr.newcoworker.com");
    expectDeployHasEnv(
      deployCallArg(remoteExec).command,
      "CLOUDFLARE_TUNNEL_TOKEN",
      "SHARED_ENV_TOKEN_NONERR"
    );
  });

  it("per-tenant tunnel: disables provisioner via explicit null dep", async () => {
    process.env.CLOUDFLARE_API_TOKEN = "would-explode-if-used";
    process.env.CLOUDFLARE_ACCOUNT_ID = "acct-id";
    process.env.CLOUDFLARE_TUNNEL_TOKEN = "LEGACY_TOKEN";
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    const result = await orchestrateProvisioning(
      { businessId: "biz-cf-null", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec,
        cloudflareTunnel: null
      }
    );
    expect(result.tunnelUrl).toBe("https://biz-cf-null.newcoworker.com");
    expectDeployHasEnv(
      deployCallArg(remoteExec).command,
      "CLOUDFLARE_TUNNEL_TOKEN",
      "LEGACY_TOKEN"
    );
  });

  // Regression: dotenv parses `CLOUDFLARE_TUNNEL_ZONE=` (the form documented
  // in `.env.example` for "leave at default") as the empty string, which `??`
  // treats as defined and would yield the malformed `"<biz>."` hostname when
  // the tunnel provisioner is disabled. Coercing blank to undefined before
  // the fallback keeps the hostname well-formed.
  it.each(["", "   ", "\t\n"])(
    "per-tenant tunnel: blank CLOUDFLARE_TUNNEL_ZONE (%j) falls back to newcoworker.com without producing a malformed hostname",
    async (blankValue) => {
      process.env.CLOUDFLARE_TUNNEL_ZONE = blankValue;
      const result = await orchestrateProvisioning(
        { businessId: "biz-blank-zone", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          cloudflareTunnel: null
        }
      );
      expect(result.tunnelUrl).toBe("https://biz-blank-zone.newcoworker.com");
      expect(result.tunnelUrl).not.toMatch(/\.\s*$/);
      expect(result.tunnelUrl).not.toBe("https://biz-blank-zone.");
    }
  );

  it("per-tenant tunnel: explicit non-blank CLOUDFLARE_TUNNEL_ZONE is honored (and trimmed) by the null-provisioner fallback", async () => {
    process.env.CLOUDFLARE_TUNNEL_ZONE = "  custom.example.com  ";
    const result = await orchestrateProvisioning(
      { businessId: "biz-custom-zone", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec()),
        cloudflareTunnel: null
      }
    );
    expect(result.tunnelUrl).toBe("https://biz-custom-zone.custom.example.com");
  });

  it("loads default soul/identity templates when readFileSync throws", async () => {
    vi.mocked(fs.readFileSync)
      .mockImplementationOnce(() => {
        throw new Error("ENOENT: no such file");
      })
      .mockImplementationOnce(() => {
        throw new Error("ENOENT: no such file");
      });

    const result = await orchestrateProvisioning(
      { businessId: "biz-uuid-fallback", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec: vi.fn().mockResolvedValue(okExec())
      }
    );
    expect(result.tunnelUrl).toBeTruthy();
  });

  it("falls back to env BRIDGE_MEDIA_WSS_ORIGIN when tunnel provisioner is disabled (null) + env set", async () => {
    process.env.BRIDGE_MEDIA_WSS_ORIGIN = "wss://legacy-shared.example.com";
    const remoteExec = vi.fn().mockResolvedValue(okExec());
    await orchestrateProvisioning(
      { businessId: "biz-null-wss", tier: "starter" },
      {
        vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
        remoteExec,
        cloudflareTunnel: null
      }
    );
    expectDeployHasEnv(
      deployCallArg(remoteExec).command,
      "BRIDGE_MEDIA_WSS_ORIGIN",
      "wss://legacy-shared.example.com"
    );
  });

  describe("DID auto-provisioning", () => {
    it("is skipped by default (no env flag, no injected provisioner)", async () => {
      delete process.env.TELNYX_AUTO_PURCHASE_DID;
      const didProvisioner = vi.fn();
      await orchestrateProvisioning(
        { businessId: "biz-no-did", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec())
        }
      );
      expect(didProvisioner).not.toHaveBeenCalled();
    });

    it("runs when env flag is set + injected provisioner supplied", async () => {
      const didProvisioner = vi
        .fn()
        .mockResolvedValue({ toE164: "+15550001111" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          businessId: "biz-did",
          search: expect.objectContaining({ countryCode: "US" })
        })
      );
    });

    it("creates tenant voice infra first and orders the DID onto the tenant app", async () => {
      const biz = {
        name: "Amy Laidlaw Real Estate",
        tier: "standard",
        phone: null,
        enterprise_limits: null
      } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const tenantVoiceInfra = vi.fn().mockResolvedValue({
        connectionId: "app-tenant-1",
        outboundVoiceProfileId: "prof-tenant-1"
      });
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550001111" });
      await orchestrateProvisioning(
        { businessId: "biz-did-infra", tier: "standard" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner,
          tenantVoiceInfra
        }
      );
      // Tier standard resolves the plan's promise of 10 concurrent calls.
      expect(tenantVoiceInfra).toHaveBeenCalledWith({
        businessId: "biz-did-infra",
        businessName: "Amy Laidlaw Real Estate",
        maxConcurrentCalls: 10
      });
      // BOTH ids are cached before the order (a half-write can never name a
      // different app than the one the order used)...
      expect(vi.mocked(upsertBusinessTelnyxSettings)).toHaveBeenCalledWith({
        businessId: "biz-did-infra",
        telnyxConnectionId: "app-tenant-1",
        telnyxOutboundVoiceProfileId: "prof-tenant-1"
      });
      // ...and the number order lands on the TENANT app, not the platform one.
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          platformDefaults: expect.objectContaining({ connectionId: "app-tenant-1" })
        })
      );
    });

    it("clamps tenant voice infra to 2 calls when the box being provisioned is a kvm1", async () => {
      const biz = {
        name: "Small Box",
        tier: "standard",
        phone: null,
        enterprise_limits: null
      } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const tenantVoiceInfra = vi.fn().mockResolvedValue({
        connectionId: "app-tenant-kvm1",
        outboundVoiceProfileId: "prof-tenant-kvm1"
      });
      await orchestrateProvisioning(
        { businessId: "biz-kvm1-cap", tier: "standard", vpsSize: "kvm1" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner: vi.fn().mockResolvedValue({ toE164: "+15550003333" }),
          tenantVoiceInfra
        }
      );
      expect(tenantVoiceInfra).toHaveBeenCalledWith(
        expect.objectContaining({ maxConcurrentCalls: 2 })
      );
    });

    it("degrades to the shared platform app when tenant infra creation fails", async () => {
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const tenantVoiceInfra = vi.fn().mockRejectedValue(new Error("telnyx 502"));
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550002222" });
      await orchestrateProvisioning(
        { businessId: "biz-did-degrade", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner,
          tenantVoiceInfra
        }
      );
      expect(tenantVoiceInfra).toHaveBeenCalled();
      // Provisioning did NOT abort: the DID went out on the platform default.
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          platformDefaults: expect.objectContaining({ connectionId: "mock_conn" })
        })
      );
    });

    it("degrades to the platform app when the settings write fails (override never applied)", async () => {
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      vi.mocked(upsertBusinessTelnyxSettings).mockRejectedValueOnce(new Error("db down"));
      const tenantVoiceInfra = vi.fn().mockResolvedValue({
        connectionId: "app-tenant-x",
        outboundVoiceProfileId: "prof-tenant-x"
      });
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550005555" });
      await orchestrateProvisioning(
        { businessId: "biz-did-upsert-fail", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner,
          tenantVoiceInfra
        }
      );
      // The write failed BEFORE the override, so the catch's claim is true:
      // the order really did ride the shared platform app.
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          platformDefaults: expect.objectContaining({ connectionId: "mock_conn" })
        })
      );
    });

    it("keeps the tenant app when only the cosmetic progress write fails", async () => {
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const tenantVoiceInfra = vi.fn().mockResolvedValue({
        connectionId: "app-tenant-y",
        outboundVoiceProfileId: "prof-tenant-y"
      });
      // Fail ONLY the tenant_voice_infra progress write: every other phase's
      // progress call must keep succeeding or the run dies long before the
      // DID step. Implementation restored in finally (clearAllMocks clears
      // calls, not implementations, so a leak would poison later tests).
      const progressMock = vi.mocked(recordProvisioningProgress);
      progressMock.mockImplementation(async (args: { phase?: string }) => {
        if (args?.phase === "tenant_voice_infra") throw new Error("progress table busy");
        return {
          id: "00000000-0000-4000-8000-000000000099",
          business_id: "00000000-0000-4000-8000-000000000001",
          task_type: "provisioning",
          status: "thinking",
          log_payload: {}
        } as never;
      });
      try {
        const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550006666" });
        await orchestrateProvisioning(
          { businessId: "biz-did-progress-fail", tier: "starter" },
          {
            vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
            remoteExec: vi.fn().mockResolvedValue(okExec()),
            didProvisioner,
            tenantVoiceInfra
          }
        );
        expect(didProvisioner).toHaveBeenCalledWith(
          expect.objectContaining({
            platformDefaults: expect.objectContaining({ connectionId: "app-tenant-y" })
          })
        );
      } finally {
        progressMock.mockImplementation(async () => ({
          id: "00000000-0000-4000-8000-000000000099",
          business_id: "00000000-0000-4000-8000-000000000001",
          task_type: "provisioning",
          status: "thinking",
          log_payload: {}
        }) as never);
      }
    });

    it("degrades on a non-Error infra rejection too", async () => {
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const tenantVoiceInfra = vi.fn().mockRejectedValue("telnyx string reject");
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550004444" });
      await orchestrateProvisioning(
        { businessId: "biz-did-degrade-2", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner,
          tenantVoiceInfra
        }
      );
      expect(didProvisioner).toHaveBeenCalled();
    });

    it("skips tenant voice infra when tests force-skip it with null", async () => {
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550003333" });
      await orchestrateProvisioning(
        { businessId: "biz-did-skip-infra", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner,
          tenantVoiceInfra: null
        }
      );
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          platformDefaults: expect.objectContaining({ connectionId: "mock_conn" })
        })
      );
    });

    it("derives search.areaCode from the owner's onboarding phone (local number)", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      // Env defaults are present but should be OVERRIDDEN by the local code.
      process.env.TELNYX_DEFAULT_AREA_CODE = "212";
      process.env.TELNYX_DEFAULT_STATE = "NY";
      // getBusiness is loaded once during the run; the DID phase reuses that
      // businessRow to derive the local area code.
      const biz = { business_type: "real_estate", phone: "(602) 555-0100" } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+16025550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-local", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          // Local area code wins, and the contradictory env state filter is
          // dropped so the two filters can't zero out the search.
          search: expect.objectContaining({ areaCode: "602", administrativeArea: undefined })
        })
      );
    });

    it("buys a Canadian number on the CA messaging profile for a Canadian tenant", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      process.env.TELNYX_MESSAGING_PROFILE_ID_CA = "mock_prof_ca";
      const biz = { business_type: "insurance", phone: "(416) 456-0696" } as never; // Toronto
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+14165550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-ca", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          // Number purchased in Canada, biased to the owner's area code, and
          // wired to the CA-whitelisted messaging profile so outbound SMS to
          // Canadian leads doesn't 40309 (the Truly Insurance incident).
          search: expect.objectContaining({ countryCode: "CA", areaCode: "416" }),
          platformDefaults: expect.objectContaining({ messagingProfileId: "mock_prof_ca" })
        })
      );
      delete process.env.TELNYX_MESSAGING_PROFILE_ID_CA;
    });

    it("searches ANY Canadian number for a timezone-classified Canadian tenant (US env defaults never applied)", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      process.env.TELNYX_DEFAULT_AREA_CODE = "212";
      process.env.TELNYX_DEFAULT_STATE = "NY";
      // Non-NANP phone → no derivable area code; Canadian by timezone. The
      // primary search must not be "US area 212 in country CA", which would
      // zero out inventory and (with no localAreaCode) never retry.
      const biz = {
        business_type: "insurance",
        phone: "+447911123456",
        timezone: "America/Toronto"
      } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+16475550101" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-ca-tz", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          search: { countryCode: "CA", areaCode: undefined, administrativeArea: undefined }
        })
      );
    });

    it("still provisions a Canadian tenant when TELNYX_MESSAGING_PROFILE_ID_CA is unset (loud warn, default profile)", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      delete process.env.TELNYX_MESSAGING_PROFILE_ID_CA;
      const biz = { business_type: "insurance", phone: "6474494244" } as never; // Toronto
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+16475550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-ca-noenv", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          search: expect.objectContaining({ countryCode: "CA" }),
          platformDefaults: expect.objectContaining({ messagingProfileId: "mock_prof" })
        })
      );
    });

    it("broadens a Canadian no-inventory retry to any CA number (never the US env defaults)", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      process.env.TELNYX_MESSAGING_PROFILE_ID_CA = "mock_prof_ca";
      process.env.TELNYX_DEFAULT_AREA_CODE = "212";
      process.env.TELNYX_DEFAULT_STATE = "NY";
      const biz = { business_type: "insurance", phone: "(519) 555-0119" } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const { OrderAndAssignError } = await import("@/lib/telnyx/assign-did");
      const didProvisioner = vi
        .fn()
        .mockRejectedValueOnce(new OrderAndAssignError("no_numbers_available", "none local"))
        .mockResolvedValueOnce({ toE164: "+14375550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-ca-retry", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledTimes(2);
      expect(didProvisioner.mock.calls[0][0].search).toMatchObject({
        countryCode: "CA",
        areaCode: "519"
      });
      // Retry must not reuse the US-centric 212/NY defaults against a CA
      // country search, broaden to any Canadian number.
      expect(didProvisioner.mock.calls[1][0].search.countryCode).toBe("CA");
      expect(didProvisioner.mock.calls[1][0].search.areaCode).toBeUndefined();
      expect(didProvisioner.mock.calls[1][0].search.administrativeArea).toBeUndefined();
      delete process.env.TELNYX_MESSAGING_PROFILE_ID_CA;
    });

    it("provisions a Mexican tenant on the MX messaging profile with a US number", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      process.env.TELNYX_MESSAGING_PROFILE_ID_MX = "mock_prof_mx";
      // +52 owner: no NANP area code derivable, so the owner_local tier
      // silently (and intentionally) drops out of the cascade.
      const biz = { business_type: "real_estate", phone: "+52 55 1234 5678" } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+16025550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-mx", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          // v1 keeps Mexican tenants on a US +1 DID (no +52 purchase, no
          // Telnyx regulatory-document plumbing; WhatsApp is the local
          // channel), but the MX-whitelisted messaging profile is what lets
          // that US number text +52 without a Telnyx 40309.
          search: expect.objectContaining({ countryCode: "US" }),
          platformDefaults: expect.objectContaining({ messagingProfileId: "mock_prof_mx" })
        })
      );
      delete process.env.TELNYX_MESSAGING_PROFILE_ID_MX;
    });

    it("still provisions a timezone-classified Mexican tenant when TELNYX_MESSAGING_PROFILE_ID_MX is unset (loud warn, default profile)", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      delete process.env.TELNYX_MESSAGING_PROFILE_ID_MX;
      const biz = {
        business_type: "real_estate",
        phone: "+447911123456",
        timezone: "America/Mexico_City"
      } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+16025550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-mx-noenv", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          search: expect.objectContaining({ countryCode: "US" }),
          platformDefaults: expect.objectContaining({ messagingProfileId: "mock_prof" })
        })
      );
    });

    it("falls back to TELNYX_DEFAULT_AREA_CODE when the owner phone is not a NANP number", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      process.env.TELNYX_DEFAULT_AREA_CODE = "212";
      process.env.TELNYX_DEFAULT_STATE = "NY";
      const biz = { business_type: "real_estate", phone: "+447911123456" } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+12125550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-intl", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          search: expect.objectContaining({ areaCode: "212", administrativeArea: "NY" })
        })
      );
    });

    it("retries with the default area code when no number is available in the local area code", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      process.env.TELNYX_DEFAULT_AREA_CODE = "212";
      process.env.TELNYX_DEFAULT_STATE = "NY";
      const biz = { business_type: "real_estate", phone: "(602) 555-0100" } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const { OrderAndAssignError } = await import("@/lib/telnyx/assign-did");
      const didProvisioner = vi
        .fn()
        .mockRejectedValueOnce(new OrderAndAssignError("no_numbers_available", "none local"))
        .mockResolvedValueOnce({ toE164: "+12125550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const result = await orchestrateProvisioning(
        { businessId: "biz-did-retry", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledTimes(2);
      // First attempt used the owner's local area code…
      expect(didProvisioner.mock.calls[0][0].search.areaCode).toBe("602");
      // …the retry fell back to the platform default (+ its state filter).
      expect(didProvisioner.mock.calls[1][0].search.areaCode).toBe("212");
      expect(didProvisioner.mock.calls[1][0].search.administrativeArea).toBe("NY");
      expect(result.vpsId).toBe("42");
      // The number actually came from the fallback area code, so the
      // did_assigned progress must NOT claim it's local.
      const didAssigned = vi
        .mocked(recordProvisioningProgress)
        .mock.calls.map((c) => c[0])
        .find((p) => p.phase === "did_assigned");
      expect(didAssigned?.message).not.toContain("local area code");
    });

    it("retry broadens to any US number when the default area code equals the local one", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      // Platform default is the SAME NPA the owner is in, so reusing it would
      // re-run the identical (failed) search instead of broadening.
      process.env.TELNYX_DEFAULT_AREA_CODE = "602";
      process.env.TELNYX_DEFAULT_STATE = "AZ";
      const biz = { business_type: "real_estate", phone: "(602) 555-0100" } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const { OrderAndAssignError } = await import("@/lib/telnyx/assign-did");
      const didProvisioner = vi
        .fn()
        .mockRejectedValueOnce(new OrderAndAssignError("no_numbers_available", "none local"))
        .mockResolvedValueOnce({ toE164: "+15125550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const result = await orchestrateProvisioning(
        { businessId: "biz-did-broaden", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledTimes(2);
      expect(didProvisioner.mock.calls[0][0].search.areaCode).toBe("602");
      // The retry drops the area-code + state filters so it can pull any US
      // number instead of re-running the identical failed search.
      expect(didProvisioner.mock.calls[1][0].search.areaCode).toBeUndefined();
      expect(didProvisioner.mock.calls[1][0].search.administrativeArea).toBeUndefined();
      expect(result.vpsId).toBe("42");
    });

    it("puts the signup-requested area code first, ahead of the owner-derived one", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      process.env.TELNYX_DEFAULT_AREA_CODE = "212";
      process.env.TELNYX_DEFAULT_STATE = "NY";
      const biz = {
        business_type: "insurance_agency",
        phone: "(416) 456-0696",
        preferred_area_code: "519"
      } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15195550119" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-requested", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledTimes(1);
      // 519 is Ontario: the spec must be CA-scoped or Telnyx returns nothing
      // (the Jul 8 2026 Truly Insurance lesson).
      expect(didProvisioner.mock.calls[0][0].search).toEqual({
        countryCode: "CA",
        areaCode: "519",
        administrativeArea: undefined
      });
      const didAssigned = vi
        .mocked(recordProvisioningProgress)
        .mock.calls.map((c) => c[0])
        .find((p) => p.phase === "did_assigned");
      expect(didAssigned?.message).toContain("requested area code 519");
    });

    it("cascades requested → owner-local → platform default → any on sold-out tiers", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      process.env.TELNYX_DEFAULT_AREA_CODE = "212";
      process.env.TELNYX_DEFAULT_STATE = "NY";
      // US owner phone (602 = Phoenix): the tenant is NOT Canadian, so the
      // default-country tiers stay US, but the REQUESTED 519 tier is still
      // CA-scoped by its NPA. (A Canadian-phone tenant never falls back to
      // US tiers at all, see the Canadian cascade tests above.)
      const biz = {
        business_type: "insurance_agency",
        phone: "(602) 555-0100",
        preferred_area_code: "519"
      } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const { OrderAndAssignError } = await import("@/lib/telnyx/assign-did");
      const soldOut = () => new OrderAndAssignError("no_numbers_available", "sold out");
      const didProvisioner = vi
        .fn()
        .mockRejectedValueOnce(soldOut()) // requested 519
        .mockRejectedValueOnce(soldOut()) // owner 602
        .mockRejectedValueOnce(soldOut()) // platform default 212
        .mockResolvedValueOnce({ toE164: "+15550001111" }); // any US
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const result = await orchestrateProvisioning(
        { businessId: "biz-did-cascade", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledTimes(4);
      expect(didProvisioner.mock.calls[0][0].search).toEqual({
        countryCode: "CA",
        areaCode: "519",
        administrativeArea: undefined
      });
      expect(didProvisioner.mock.calls[1][0].search).toEqual({
        countryCode: "US",
        areaCode: "602",
        administrativeArea: undefined
      });
      expect(didProvisioner.mock.calls[2][0].search).toEqual({
        countryCode: "US",
        areaCode: "212",
        administrativeArea: "NY"
      });
      expect(didProvisioner.mock.calls[3][0].search).toEqual({
        countryCode: "US",
        areaCode: undefined,
        administrativeArea: undefined
      });
      expect(result.vpsId).toBe("42");
      // The number came from the any-tier, no locality claims.
      const didAssigned = vi
        .mocked(recordProvisioningProgress)
        .mock.calls.map((c) => c[0])
        .find((p) => p.phase === "did_assigned");
      expect(didAssigned?.message).not.toContain("area code");
    });

    it("dedupes the owner tier when the requested area code matches it", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      process.env.TELNYX_DEFAULT_AREA_CODE = "212";
      process.env.TELNYX_DEFAULT_STATE = "NY";
      const biz = {
        business_type: "real_estate",
        phone: "(602) 555-0100",
        preferred_area_code: "602"
      } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const { OrderAndAssignError } = await import("@/lib/telnyx/assign-did");
      const didProvisioner = vi
        .fn()
        .mockRejectedValueOnce(new OrderAndAssignError("no_numbers_available", "sold out"))
        .mockResolvedValueOnce({ toE164: "+12125550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-dedupe", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      // 602 tried ONCE (as `requested`), then straight to the platform
      // default, no duplicate owner-tier search of the same NPA.
      expect(didProvisioner).toHaveBeenCalledTimes(2);
      expect(didProvisioner.mock.calls[0][0].search.areaCode).toBe("602");
      expect(didProvisioner.mock.calls[1][0].search.areaCode).toBe("212");
    });

    it("ignores an invalid stored preferred_area_code (defense against bad rows)", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      process.env.TELNYX_DEFAULT_AREA_CODE = "305";
      process.env.TELNYX_DEFAULT_STATE = "FL";
      const biz = {
        business_type: "real_estate",
        phone: "(602) 555-0100",
        preferred_area_code: "1abc"
      } as never;
      vi.mocked(getBusiness).mockResolvedValueOnce(biz);
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+16025550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-badpref", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      // Falls straight to the owner-derived tier.
      expect(didProvisioner.mock.calls[0][0].search.areaCode).toBe("602");
      const didAssigned = vi
        .mocked(recordProvisioningProgress)
        .mock.calls.map((c) => c[0])
        .find((p) => p.phase === "did_assigned");
      expect(didAssigned?.message).toContain("local area code 602");
    });

    it("surfaces the error when even the any-country tier has no inventory", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      delete process.env.TELNYX_DEFAULT_AREA_CODE;
      delete process.env.TELNYX_DEFAULT_STATE;
      vi.mocked(getBusiness).mockResolvedValueOnce(null as never);
      const { OrderAndAssignError } = await import("@/lib/telnyx/assign-did");
      const didProvisioner = vi
        .fn()
        .mockRejectedValue(new OrderAndAssignError("no_numbers_available", "nothing at all"));
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const result = await orchestrateProvisioning(
        { businessId: "biz-did-nothing", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      // Plan is just the `any` spec; its failure records the error phase and
      // the deploy continues (DID assignment is non-blocking).
      expect(didProvisioner).toHaveBeenCalledTimes(1);
      expect(result.vpsId).toBe("42");
      const failed = vi
        .mocked(recordProvisioningProgress)
        .mock.calls.map((c) => c[0])
        .find((p) => p.phase === "did_provisioning_failed");
      expect(failed?.message).toContain("no_numbers_available");
    });

    it("falls back to env area code when the business row is missing (no phone to derive from)", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      process.env.TELNYX_DEFAULT_AREA_CODE = "305";
      process.env.TELNYX_DEFAULT_STATE = "FL";
      // No business row at all → nothing to derive a local area code from, so
      // the search falls back to the platform default (exercises the
      // `businessRow?.phone` short-circuit).
      vi.mocked(getBusiness).mockResolvedValueOnce(null as never);
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+13055550100" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const result = await orchestrateProvisioning(
        { businessId: "biz-did-norow", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          search: expect.objectContaining({ areaCode: "305", administrativeArea: "FL" })
        })
      );
      expect(result.vpsId).toBe("42");
    });

    it("survives a thrown 10DLC attach (catch path: log warn + record `thinking` progress, don't fail orchestrator)", async () => {
      // Force the attach helper's internal DB write to throw, the
      // orchestrator catch block at orchestrate.ts:727-740 must absorb
      // it, log a warning, record the "Will retry" progress message, and
      // proceed to subsequent phases. If the catch path regressed, this
      // test would surface a thrown error escaping orchestrateProvisioning.
      const { setBusinessMessagingCampaignStatus } = await import(
        "@/lib/db/telnyx-routes"
      );
      vi.mocked(setBusinessMessagingCampaignStatus).mockRejectedValueOnce(
        new Error("simulated db write failure")
      );

      const didProvisioner = vi
        .fn()
        .mockResolvedValue({ toE164: "+15550009999" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-did-attach-throws", tier: "starter" },
          {
            vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
            remoteExec: vi.fn().mockResolvedValue(okExec()),
            didProvisioner
          }
        )
      ).resolves.not.toThrow();
      // Reset to the default mock so subsequent tests aren't poisoned.
      // mockResolvedValue is type-checked against the original signature,
      // so cast through `any`, we only need the test mock to not throw.
      vi.mocked(setBusinessMessagingCampaignStatus).mockResolvedValue(
        undefined as never
      );
    });

    it("falls back search.countryCode to 'US' when TELNYX_DEFAULT_COUNTRY is unset", async () => {
      delete process.env.TELNYX_DEFAULT_COUNTRY;
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550004444" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-fallback-country", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({
          search: expect.objectContaining({ countryCode: "US" })
        })
      );
    });

    it("skips when business already has a DID", async () => {
      const didProvisioner = vi.fn();
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce({
        to_e164: "+15551239999",
        business_id: "biz-already",
        media_wss_origin: null,
        media_path: "/voice/stream",
        created_at: "2026-01-01T00:00:00Z"
      });
      await orchestrateProvisioning(
        { businessId: "biz-already", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).not.toHaveBeenCalled();
    });

    it("surfaces OrderAndAssignError.reason but does not abort the deploy", async () => {
      const { OrderAndAssignError } = await import("@/lib/telnyx/assign-did");
      const didProvisioner = vi
        .fn()
        .mockRejectedValue(new OrderAndAssignError("no_numbers_available", "oof"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const result = await orchestrateProvisioning(
        { businessId: "biz-did-fail", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec,
          didProvisioner
        }
      );
      expect(result.vpsId).toBe("42");
      expect(remoteExec).toHaveBeenCalled();
    });

    it("stringifies generic Error failures in DID provisioning", async () => {
      const didProvisioner = vi.fn().mockRejectedValue(new Error("Telnyx down"));
      const result = await orchestrateProvisioning(
        { businessId: "biz-did-generic", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(result.vpsId).toBe("42");
    });

    it("stringifies non-Error rejections in DID provisioning", async () => {
      const didProvisioner = vi.fn().mockRejectedValue("telnyx-string-error");
      const result = await orchestrateProvisioning(
        { businessId: "biz-did-nonerr", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(result.vpsId).toBe("42");
    });

    it("runs via env flag alone when didProvisioner is undefined (falls back to default factory)", async () => {
      // We can't actually fire the default factory without hitting Telnyx; the
      // default branch is guarded by `c8 ignore` because we never want to run
      // it in a unit test. Exercise the *flag* path here by setting the env
      // and also injecting the provisioner so the flow uses our stub.
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550002222" });
      await orchestrateProvisioning(
        { businessId: "biz-did-envflag", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).toHaveBeenCalled();
    });

    it("does spread a concrete bridgeMediaWssOrigin from env into platformDefaults", async () => {
      process.env.BRIDGE_MEDIA_WSS_ORIGIN = "wss://shared-voice.example.com";
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550008888" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-env-origin", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          cloudflareTunnel: null,
          didProvisioner
        }
      );
      expect(didProvisioner.mock.calls[0][0].platformDefaults.bridgeMediaWssOrigin).toBe(
        "wss://shared-voice.example.com"
      );
    });

    it("does not spread an empty bridgeMediaWssOrigin into platformDefaults", async () => {
      // Regression: orchestrate initialised bridgeMediaWssOrigin = "" and
      // spread it onto readPlatformTelnyxDefaults(), clobbering the
      // `undefined` default. Downstream `?? null` fallbacks don't catch
      // "", so it used to be persisted as an empty origin and produce a
      // malformed wss:// URL for the inbound-voice edge function.
      delete process.env.BRIDGE_MEDIA_WSS_ORIGIN;
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550007777" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-did-empty-origin", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          // Disable the tunnel provisioner so bridgeMediaWssOrigin stays "".
          cloudflareTunnel: null,
          didProvisioner
        }
      );
      const call = didProvisioner.mock.calls[0][0];
      // platformDefaults should NOT carry a bridgeMediaWssOrigin key at all
      // when there's no concrete origin. Either "undefined" or "not set" is
      // acceptable; an empty string is the failure mode we guard against.
      expect(call.platformDefaults.bridgeMediaWssOrigin ?? null).toBeNull();
      expect(call.platformDefaults.bridgeMediaWssOrigin).not.toBe("");
    });

    it("does not abort the deploy when getTelnyxVoiceRouteForBusiness throws", async () => {
      // Regression: the route lookup used to sit outside the try/catch, so a
      // transient Supabase error would abort orchestrateProvisioning before
      // the deploy phase. The fix moves the lookup inside the catch so the
      // DID provisioning phase stays non-blocking.
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550003333" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockRejectedValueOnce(
        new Error("supabase is down")
      );
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const result = await orchestrateProvisioning(
        { businessId: "biz-did-db-fail", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec,
          didProvisioner
        }
      );
      // Deploy still ran (that's the whole point of the fix).
      expect(result.vpsId).toBe("42");
      expect(remoteExec).toHaveBeenCalled();
      // And the DID provisioner itself was NOT called, because the failure
      // happened before we got that far, the phase logs "failed, assign
      // manually" and moves on.
      expect(didProvisioner).not.toHaveBeenCalled();
    });

    it("skips when didProvisioner is explicitly null regardless of env flag", async () => {
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockClear();
      await orchestrateProvisioning(
        { businessId: "biz-did-null", tier: "starter", notifyOpsNewSignup: true },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner: null
        }
      );
      // DID auto-order is skipped, but signup provisioning still reads the
      // assigned route once at the end for the ops new-signup email.
      expect(vi.mocked(getTelnyxVoiceRouteForBusiness)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(getTelnyxVoiceRouteForBusiness)).toHaveBeenCalledWith("biz-did-null");
    });

    it("refuses to call didProvisioner when TELNYX_CONNECTION_ID is missing, root cause of the May 2026 unwired-DID outage", async () => {
      // The bug: orchestrate.ts spread readPlatformTelnyxDefaults() into
      // platformDefaults; if connectionId was undefined the order went
      // through anyway and Telnyx filed the number with `connection_id: ""`,
      // producing "the call could not be completed" on every inbound call.
      // The assertion guard converts that silent regression into a loud
      // throw (caught by the orchestrator's existing try/catch which
      // logs "DID provisioning failed, assign manually" and continues
      // the deploy without burning a real number order).
      delete process.env.TELNYX_CONNECTION_ID;
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550009999" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const result = await orchestrateProvisioning(
        { businessId: "biz-no-conn", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec,
          didProvisioner
        }
      );
      // Critical: the provisioner was NEVER called, so we didn't pay
      // Telnyx for an unwired number.
      expect(didProvisioner).not.toHaveBeenCalled();
      // Deploy still completes, the assertion is a soft-fail at the
      // DID phase, same shape as OrderAndAssignError handling.
      expect(result.vpsId).toBe("42");
      expect(remoteExec).toHaveBeenCalled();
    });

    it("refuses when TELNYX_MESSAGING_PROFILE_ID is missing, SMS would route nowhere even if voice were wired", async () => {
      delete process.env.TELNYX_MESSAGING_PROFILE_ID;
      process.env.TELNYX_AUTO_PURCHASE_DID = "true";
      const didProvisioner = vi.fn().mockResolvedValue({ toE164: "+15550001010" });
      vi.mocked(getTelnyxVoiceRouteForBusiness).mockResolvedValueOnce(null);
      await orchestrateProvisioning(
        { businessId: "biz-no-prof", tier: "starter" },
        {
          vpsProvisioner: vi.fn().mockResolvedValue(makeVpsStub("42")),
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          didProvisioner
        }
      );
      expect(didProvisioner).not.toHaveBeenCalled();
    });
  });

  describe("SSH bootstrap (always-on safety net for Hostinger first-boot PIS)", () => {
    /**
     * Why this exists: Hostinger's `/api/vps/v1/post-install-scripts` is the
     * preferred bootstrap path because it runs concurrently with cloud-init
     * and saves the orchestrator from waiting on sshd. But the endpoint
     * returns `403 [VPS:2000] Unauthorized` until the account already owns
     * at least one VPS, a chicken-and-egg that can't be resolved at the
     * purchase call for brand-new accounts. The orchestrator handles BOTH
     * cases by ALWAYS running an SSH-bootstrap pass after the VPS hits
     * `running`: it re-executes the same idempotent script content, so on
     * a PIS-eligible account it's a fast verify (apt-cache warm, repo
     * already cloned) and on a fresh account it's the only bootstrap.
     * These tests pin that "always-on" contract so a future refactor can't
     * silently regress to the PIS-only path that hangs new accounts.
     */
    it("invokes remoteExec twice: bootstrap (call 0) then deploy (call 1)", async () => {
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      await orchestrateProvisioning(
        { businessId: "biz-bootstrap-order", tier: "starter" },
        { vpsProvisioner, remoteExec }
      );
      expect(remoteExec).toHaveBeenCalledTimes(2);
      const bootstrapCmd = remoteExec.mock.calls[0][0].command as string;
      const deployCmd = remoteExec.mock.calls[1][0].command as string;
      // Bootstrap ships the script as base64 to dodge heredoc/quoting issues.
      expect(bootstrapCmd).toContain("base64 -d");
      expect(bootstrapCmd).toContain("/tmp/newcoworker-bootstrap.sh");
      // Codex P1 fix: bootstrap MUST wait for cloud-init's runcmd to finish
      // before doing anything that touches apt. Without this, a successful
      // PIS attach + concurrent SSH-bootstrap race the dpkg lock and the
      // SSH side fails under `set -euo pipefail`. The wait is also a
      // belt-and-braces no-op when cloud-init isn't installed (handled by
      // the `2>/dev/null || true`).
      expect(bootstrapCmd).toContain("cloud-init status --wait");
      expect(bootstrapCmd).toContain("|| true");
      // Deploy is the existing /opt/deploy-client.sh path with env injection.
      expect(deployCmd).toContain("/opt/deploy-client.sh");
      // The script is removed after bash. Staging is skipped when the
      // archive double returns null, which is the default in this file.
      expect(bootstrapCmd).toContain(`rm -f ${VPS_BOOTSTRAP_SCRIPT_PATH}`);
      expect(bootstrapCmd).toContain(`${REPO_REQUIRED_ENV}=1`);
      expect(bootstrapCmd).not.toContain("tar -xz");
      expect(bootstrapCmd).not.toContain("cat >");
    });

    it("does not buy or adopt a box when the private repo cannot be downloaded", async () => {
      vi.mocked(fetchPrivateRepoTarball).mockRejectedValueOnce(
        new Error("repo tarball HTTP 503")
      );
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-no-archive", tier: "starter" },
          { vpsProvisioner, remoteExec }
        )
      ).rejects.toThrow(/repo tarball HTTP 503/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(remoteExec).not.toHaveBeenCalled();
    });

    it("extracts the repo tarball over SSH stdin and does not put the bytes in the command", async () => {
      const bytes = Buffer.from("not-a-token");
      vi.mocked(fetchPrivateRepoTarball).mockResolvedValueOnce(bytes);
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      await orchestrateProvisioning(
        { businessId: "biz-archive", tier: "starter" },
        { vpsProvisioner, remoteExec }
      );
      const first = remoteExec.mock.calls[0][0] as { command: string; stdin?: string };
      const catAt = first.command.indexOf('cat > "$archive_spool"');
      const waitAt = first.command.indexOf("cloud-init status --wait");
      const tarAt = first.command.indexOf("tar -xz");
      expect(catAt).toBeGreaterThanOrEqual(0);
      expect(waitAt).toBeGreaterThan(catAt);
      expect(tarAt).toBeGreaterThan(waitAt);
      expect(first.command).toContain(`--strip-components=1 -C ${VPS_REPO_PATH}`);
      expect(first.command).toContain(`${REPO_REQUIRED_ENV}=1`);
      expect(first.command).toContain(`rm -f ${VPS_BOOTSTRAP_SCRIPT_PATH}`);
      expect(first.command).toContain("bootstrap_status=$?");
      expect(first.command).toContain('rm -f "$archive_spool"');
      expect(first.stdin).toBe(bytes.toString("base64"));
      expect(first.command).not.toContain("not-a-token");
      expect(first.command).not.toContain(bytes.toString("base64"));
    });

    it("records `vps_bootstrapping` then `vps_bootstrapped` progress rows", async () => {
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      await orchestrateProvisioning(
        { businessId: "biz-bootstrap-progress", tier: "starter" },
        { vpsProvisioner, remoteExec }
      );

      const phases = recordMock.mock.calls.map((c) => c[0].phase);
      const bootstrapStartIdx = phases.indexOf("vps_bootstrapping");
      const bootstrapDoneIdx = phases.indexOf("vps_bootstrapped");
      expect(bootstrapStartIdx).toBeGreaterThan(-1);
      expect(bootstrapDoneIdx).toBeGreaterThan(bootstrapStartIdx);
      // Bootstrap must come AFTER vps_provisioned and BEFORE config_upserted.
      const provisionedIdx = phases.indexOf("vps_provisioned");
      const configIdx = phases.indexOf("config_upserted");
      expect(bootstrapStartIdx).toBeGreaterThan(provisionedIdx);
      expect(bootstrapDoneIdx).toBeLessThan(configIdx);
    });

    it("aborts provisioning with a `failed` row when bootstrap exits non-zero", async () => {
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
      // Bootstrap fails with a non-zero exit; the test asserts that the
      // orchestrator does NOT continue to deploy and DOES record a terminal
      // failed row (top-level catch).
      const remoteExec = vi.fn().mockResolvedValueOnce({
        exitCode: 5,
        signal: null,
        stdout: "",
        stderr: "apt-get update failed: lock file in use"
      });

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-bootstrap-fail", tier: "starter" },
          { vpsProvisioner, remoteExec }
        )
      ).rejects.toThrow(/VPS bootstrap failed.*exit 5/);

      // Deploy must not have been attempted.
      expect(remoteExec).toHaveBeenCalledTimes(1);
      const failed = recordMock.mock.calls.map((c) => c[0]).find((p) => p.phase === "failed");
      expect(failed?.status).toBe("error");
      expect(failed?.message).toMatch(/VPS bootstrap failed/);
    });

    it("aborts with empty-output fallback message when bootstrap exits non-zero with no output", async () => {
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
      const remoteExec = vi.fn().mockResolvedValueOnce({
        exitCode: 7,
        signal: null,
        stdout: "",
        stderr: ""
      });
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-bootstrap-silent-fail", tier: "starter" },
          { vpsProvisioner, remoteExec }
        )
      ).rejects.toThrow(/<no output>/);
    });

    it("retries SSH connection on connection-refused / handshake errors and proceeds on eventual success", async () => {
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
      // Bootstrap connection refused twice, then succeeds on the third attempt.
      // Deploy then succeeds. Total remoteExec invocations: 4 (3 bootstrap + 1 deploy).
      const remoteExec = vi.fn();
      remoteExec.mockRejectedValueOnce(new Error("connect ECONNREFUSED 1.2.3.4:22"));
      remoteExec.mockRejectedValueOnce(new Error("Connection refused"));
      remoteExec.mockResolvedValueOnce(okExec()); // bootstrap success
      remoteExec.mockResolvedValueOnce(okExec()); // deploy success

      const sleep = vi.fn().mockResolvedValue(undefined);

      const result = await orchestrateProvisioning(
        { businessId: "biz-bootstrap-retry", tier: "starter" },
        { vpsProvisioner, remoteExec, sleep }
      );

      expect(result.vpsId).toBe("42");
      expect(remoteExec).toHaveBeenCalledTimes(4);
      // Two connect errors → two backoff sleeps. Per `runWithSshConnectRetry`
      // defaults: 5000ms × 1, 5000ms × 2.
      expect(sleep).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenNthCalledWith(1, 5000);
      expect(sleep).toHaveBeenNthCalledWith(2, 10000);
    });

    it("does NOT retry on non-connect errors during bootstrap (fails fast)", async () => {
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
      const remoteExec = vi.fn().mockRejectedValueOnce(new Error("some unrelated failure"));
      const sleep = vi.fn().mockResolvedValue(undefined);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-bootstrap-no-retry", tier: "starter" },
          { vpsProvisioner, remoteExec, sleep }
        )
      ).rejects.toThrow(/some unrelated failure/);

      expect(remoteExec).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it("gives up after maxAttempts and surfaces the last connect error", async () => {
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
      // Every bootstrap attempt rejects with a connect error → exhaust retries.
      const remoteExec = vi.fn().mockRejectedValue(new Error("ETIMEDOUT"));
      const sleep = vi.fn().mockResolvedValue(undefined);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-bootstrap-exhausted", tier: "starter" },
          { vpsProvisioner, remoteExec, sleep }
        )
      ).rejects.toThrow(/ETIMEDOUT/);

      // Default maxAttempts is 6; sleeps happen between attempts (so 5 sleeps).
      expect(remoteExec).toHaveBeenCalledTimes(6);
      expect(sleep).toHaveBeenCalledTimes(5);
    });

    it("classifies handshake / kex errors as connect-retryable", async () => {
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
      const remoteExec = vi.fn();
      remoteExec.mockRejectedValueOnce(new Error("Handshake failed: kex algorithm mismatch"));
      remoteExec.mockResolvedValueOnce(okExec()); // bootstrap success
      remoteExec.mockResolvedValueOnce(okExec()); // deploy success
      const sleep = vi.fn().mockResolvedValue(undefined);

      await orchestrateProvisioning(
        { businessId: "biz-handshake", tier: "starter" },
        { vpsProvisioner, remoteExec, sleep }
      );
      expect(remoteExec).toHaveBeenCalledTimes(3);
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    it("does NOT retry on non-Error throws (e.g. string rejection)", async () => {
      // Defense-in-depth: if a non-Error value is thrown, isSshConnectError
      // returns false (we can't safely inspect a `.message` property on a
      // string/number/null), so the orchestrator surfaces immediately rather
      // than burning the retry budget on an unrecognizable failure.
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42"));
      const remoteExec = vi.fn().mockRejectedValueOnce("string-thrown");
      const sleep = vi.fn().mockResolvedValue(undefined);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-string-throw", tier: "starter" },
          { vpsProvisioner, remoteExec, sleep }
        )
      ).rejects.toBe("string-thrown");
      expect(remoteExec).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    /**
     * PIS-attached path: when `provisionVpsForBusiness` successfully
     * registered a Hostinger post-install-script, the orchestrator's
     * SSH-bootstrap message reads "Verifying" instead of "Bootstrapping".
     * This pins the dashboard copy so an observer can tell whether a
     * provision used the fast PIS path or fell back to SSH-only.
     */
    it("vps_bootstrapping/_bootstrapped messages reflect PIS attached when postInstallScriptId is set", async () => {
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();
      const vpsProvisioner = vi
        .fn()
        .mockResolvedValue(makeVpsStub("42", "1.2.3.4", "PEM", 7777));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      await orchestrateProvisioning(
        { businessId: "biz-pis-attached", tier: "starter" },
        { vpsProvisioner, remoteExec }
      );

      const calls = recordMock.mock.calls.map((c) => c[0]);
      const start = calls.find((p) => p.phase === "vps_bootstrapping");
      const done = calls.find((p) => p.phase === "vps_bootstrapped");
      expect(start?.message).toMatch(/Verifying VPS bootstrap.*PIS attached.*7777/);
      expect(done?.message).toMatch(/PIS id=7777.*SSH re-run/);
    });

    /**
     * The post-install quiescence wait sits between "VPS provisioned" and the
     * SSH bootstrap whenever a PIS is attached, because Hostinger runs that
     * script through its own runner and `cloud-init status --wait` cannot see
     * it. When the probe cannot settle the question, the provision must go
     * ahead anyway: the bootstrap is the step allowed to fail, and it is the
     * one whose error names the real problem.
     *
     * Driven here through an auth rejection that outlives the grace window,
     * which is the outcome Scar Fairy's stranded box produced on 2026-08-29.
     * The first remoteExec call rejects and every later one succeeds, so the
     * bootstrap still runs and still reports.
     */
    it("bootstraps anyway when the post-install quiescence probe cannot confirm idle", async () => {
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();
      const vpsProvisioner = vi
        .fn()
        .mockResolvedValue(makeVpsStub("42", "1.2.3.4", "PEM", 8888));
      // Discriminate by COMMAND, not call order: `now` is shared with the
      // orphan-scan deadline, so counting calls is brittle. The probe always
      // fails auth; everything else succeeds.
      const remoteExec = vi.fn(async (args: { command: string }) => {
        if (args.command.includes("/post_install.log")) {
          throw new Error(
            "sshExec: connection error: All configured authentication methods failed"
          );
        }
        return okExec();
      });
      // The clock advances only when the wait sleeps, so the grace window
      // expires in virtual time instead of real minutes.
      let clock = 0;
      const sleep = vi.fn(async () => {
        clock += 60_000;
      });

      await orchestrateProvisioning(
        { businessId: "biz-pis-quiescence", tier: "starter" },
        { vpsProvisioner, remoteExec, sleep, now: () => clock }
      );

      const calls = recordMock.mock.calls.map((c) => c[0]);
      // The provision continued past the probe and completed the bootstrap.
      expect(calls.find((p) => p.phase === "vps_bootstrapped")?.message).toMatch(
        /PIS id=8888.*SSH re-run/
      );
      const commands = remoteExec.mock.calls.map((c) => c[0].command);
      // It waited (more than one probe) rather than giving up on the first
      // auth rejection, and then still ran the bootstrap.
      expect(commands.filter((c) => c.includes("/post_install.log")).length).toBeGreaterThan(1);
      expect(commands[0]).toContain("/post_install.log");
      // The bootstrap ran, and ran AFTER the wait it is supposed to follow.
      const bootstrapAt = commands.findIndex((c) => c.includes("newcoworker-bootstrap.sh"));
      const lastProbeAt = commands.map((c) => c.includes("/post_install.log")).lastIndexOf(true);
      expect(bootstrapAt).toBeGreaterThan(lastProbeAt);
    });

    /**
     * PIS-skipped path (default for fresh accounts): message reads
     * "Bootstrapping" and explicitly mentions the SSH-only fallback.
     */
    it("vps_bootstrapping/_bootstrapped messages reflect SSH-only fallback when postInstallScriptId is null", async () => {
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("42")); // null PIS
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      await orchestrateProvisioning(
        { businessId: "biz-pis-fallback", tier: "starter" },
        { vpsProvisioner, remoteExec }
      );

      const calls = recordMock.mock.calls.map((c) => c[0]);
      const start = calls.find((p) => p.phase === "vps_bootstrapping");
      const done = calls.find((p) => p.phase === "vps_bootstrapped");
      expect(start?.message).toMatch(/Bootstrapping VPS over SSH.*PIS not eligible/);
      expect(done?.message).toMatch(/SSH-only fallback path/);
    });
  });

  describe("adopt-first VPS acquisition (vps_inventory pool)", () => {
    function makePool(overrides: Record<string, unknown> = {}) {
      return {
        claim: vi.fn().mockResolvedValue(null),
        claimSpecific: vi.fn().mockResolvedValue(null),
        record: vi.fn().mockResolvedValue(undefined),
        release: vi.fn().mockResolvedValue(undefined),
        retire: vi.fn().mockResolvedValue(undefined),
        ...overrides
      };
    }

    const claimedRow = {
      vm_id: 1800985,
      hostname: "srv1800985.hstgr.cloud",
      plan: "kvm1",
      state: "assigned",
      hostinger_billing_subscription_id: null,
      assigned_business_id: "biz-pool-1",
      acquired_at: "2026-07-01T00:00:00Z",
      assigned_at: "2026-07-04T00:00:00Z",
      notes: null,
      updated_at: "2026-07-04T00:00:00Z",
      never_renew: false
    };

    it("adopts a pooled box instead of purchasing and records the assignment", async () => {
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const adopted = {
        ...makeVpsStub("1800985"),
        hostingerBillingSubscriptionId: "hsub-adopted"
      };
      const vpsAdopter = vi.fn().mockResolvedValue(adopted);
      const vpsProvisioner = vi.fn();
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-1", tier: "starter" },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec }
      );

      expect(result.vpsId).toBe("1800985");
      expect(pool.claim).toHaveBeenCalledWith("kvm1", "biz-pool-1");
      expect(vpsAdopter).toHaveBeenCalledWith({
        businessId: "biz-pool-1",
        tier: "starter",
        vpsSize: "kvm1",
        virtualMachineId: 1800985
      });
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(pool.record).toHaveBeenCalledWith(
        expect.objectContaining({
          vmId: 1800985,
          plan: "kvm1",
          businessId: "biz-pool-1",
          hostingerBillingSubscriptionId: "hsub-adopted"
        })
      );
      expect(pool.retire).not.toHaveBeenCalled();
    });

    it("keeps the pool row's billing id when adopt's own lookup came back null", async () => {
      // A transient failure in adoptVps's best-effort sub-id lookup must not
      // ERASE the id the pool row already carries: recordVpsAssigned writes
      // `?? null`, the daily expiry refresh skips null-id rows forever, and
      // the runway floor then hides a paid box from every future claim.
      const claimedWithSub = { ...claimedRow, hostinger_billing_subscription_id: "hsub-pool-known" };
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedWithSub) });
      const adopted = { ...makeVpsStub("1800985"), hostingerBillingSubscriptionId: null };
      const vpsAdopter = vi.fn().mockResolvedValue(adopted);
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      await orchestrateProvisioning(
        { businessId: "biz-pool-1", tier: "starter" },
        { vpsProvisioner: vi.fn(), vpsAdopter, vpsPool: pool, remoteExec }
      );
      expect(pool.record).toHaveBeenCalledWith(
        expect.objectContaining({ hostingerBillingSubscriptionId: "hsub-pool-known" })
      );
    });

  it("purchases when the pool is empty and records the new box as assigned", async () => {
      const pool = makePool();
      const vpsAdopter = vi.fn();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      await orchestrateProvisioning(
        { businessId: "biz-pool-2", tier: "standard" },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec }
      );

      expect(vpsAdopter).not.toHaveBeenCalled();
      expect(vpsProvisioner).toHaveBeenCalledWith({
        businessId: "biz-pool-2",
        tier: "standard",
        vpsSize: "kvm2",
        billingPeriod: null,
   hostingerTerm: null
      });
      expect(pool.record).toHaveBeenCalledWith(
        expect.objectContaining({
          vmId: 123,
          plan: "kvm2",
          businessId: "biz-pool-2",
          // The purchased Hostinger term is recorded for pool triage, no
          // billingPeriod on the input means the monthly SKU was bought.
          notes: "purchased for biz-pool-2 (1m term)"
        })
      );
    });

    // Runway is what adopt-first ranks on, and unknown expiry sorts LAST, so
    // a box we just bought has to record its paid-through immediately rather
    // than waiting for the daily billing-posture cron to fill the column.
    it("stamps the purchased box's paid-through onto the inventory row", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue({
        ...makeVpsStub("124"),
        hostingerBillingSubscriptionId: "hbs-new"
      });
      const resolvePaidThrough = vi.fn().mockResolvedValue("2026-09-14T11:01:08Z");

      await orchestrateProvisioning(
        { businessId: "biz-pool-exp", tier: "standard" },
        {
          vpsProvisioner,
          vpsAdopter: vi.fn(),
          vpsPool: pool,
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          resolvePaidThrough
        }
      );

      expect(resolvePaidThrough).toHaveBeenCalledWith("hbs-new");
      expect(pool.record).toHaveBeenCalledWith(
        expect.objectContaining({ vmId: 124, expiresAt: "2026-09-14T11:01:08Z" })
      );
    });

    it("omits expiresAt when the paid-through cannot be resolved", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue({
        ...makeVpsStub("125"),
        hostingerBillingSubscriptionId: "hbs-new"
      });

      await orchestrateProvisioning(
        { businessId: "biz-pool-exp-2", tier: "standard" },
        {
          vpsProvisioner,
          vpsAdopter: vi.fn(),
          vpsPool: pool,
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          resolvePaidThrough: vi.fn().mockResolvedValue(null)
        }
      );

      expect(pool.record.mock.calls[0][0]).not.toHaveProperty("expiresAt");
    });

    // Adopting does not change a box's paid-through, and the pool row
    // already carries it. Omitting the key is what stops the adopt-time
    // bookkeeping write from blanking the runway of the box it just claimed.
    it("adopt bookkeeping never touches expires_at", async () => {
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      await orchestrateProvisioning(
        { businessId: "biz-pool-1", tier: "starter" },
        {
          vpsProvisioner: vi.fn(),
          vpsAdopter: vi.fn().mockResolvedValue({
            ...makeVpsStub("1800985"),
            hostingerBillingSubscriptionId: "hsub-adopted"
          }),
          vpsPool: pool,
          remoteExec: vi.fn().mockResolvedValue(okExec())
        }
      );
      expect(pool.record.mock.calls[0][0]).not.toHaveProperty("expiresAt");
    });

    it("skipPoolAdopt refuses the purchase when a dead attempt left a SECOND assigned row", async () => {
      // The V1 residual: a migration killed between percent 15 (purchase
      // done and recorded) and 40 (the safe-resume floor) falls through to a
      // full re-run with skip_pool_adopt, and the old code purchased AGAIN
      // (max_attempts 3 allows two extra boxes per incident). Auto-reclaim
      // is unsafe (the live box is itself an assigned row and adopt
      // recreates hardware) and a recency window is wrong in both
      // directions, so the signature is the ROW COUNT: the invariant is one
      // assigned row per business, and the dead attempt recorded a second.
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn();
      const vpsProvisioner = vi.fn();
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const countAssignedFor = vi.fn().mockResolvedValue(2);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-own-retry", tier: "starter", skipPoolAdopt: true },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, countAssignedFor }
        )
      ).rejects.toThrow(/refusing another VPS purchase/);
      expect(countAssignedFor).toHaveBeenCalledWith("biz-own-retry");
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(vpsAdopter).not.toHaveBeenCalled();
      // The available pool stays untouched under skipPoolAdopt.
      expect(pool.claim).not.toHaveBeenCalled();
    });

    it("adopts a named already-paid vm and does not purchase, even with two assigned rows", async () => {
      const paid = {
        ...claimedRow,
        vm_id: 2071799,
        hostname: "srv2071799.hstgr.cloud",
        plan: "kvm2",
        hostinger_billing_subscription_id: "hbs-paid"
      };
      const pool = makePool({
        claimSpecific: vi.fn().mockResolvedValue(paid)
      });
      const vpsAdopter = vi.fn().mockResolvedValue({
        ...makeVpsStub("2071799"),
        hostingerBillingSubscriptionId: null
      });
      const vpsProvisioner = vi.fn();
      const countAssignedFor = vi.fn().mockResolvedValue(2);

      const result = await orchestrateProvisioning(
        {
          businessId: "biz-adopt-paid",
          tier: "standard",
          skipPoolAdopt: true,
          adoptVmId: 2071799
        },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          countAssignedFor
        }
      );

      expect(result.vpsId).toBe("2071799");
      expect(pool.claimSpecific).toHaveBeenCalledWith(2071799, "biz-adopt-paid");
      expect(vpsAdopter).toHaveBeenCalledWith({
        businessId: "biz-adopt-paid",
        tier: "standard",
        vpsSize: "kvm2",
        virtualMachineId: 2071799,
        // Already-paid term box: a reconciled orphan this purchase just
        // created, so the adopt may skip the destructive recreate when the
        // key already authenticates.
        freshPurchase: true
      });
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(countAssignedFor).not.toHaveBeenCalled();
      expect(pool.claim).not.toHaveBeenCalled();
      expect(pool.retire).not.toHaveBeenCalled();
      expect(pool.record).toHaveBeenCalledWith(
        expect.objectContaining({
          vmId: 2071799,
          businessId: "biz-adopt-paid",
          hostingerBillingSubscriptionId: "hbs-paid",
          notes: "adopted already-paid term box 2071799 for biz-adopt-paid"
        })
      );
    });

    it("leaves the paid box in inventory when adopting it fails", async () => {
      const paid = { ...claimedRow, vm_id: 2071799 };
      const pool = makePool({
        claimSpecific: vi.fn().mockResolvedValue(paid)
      });
      const vpsAdopter = vi.fn().mockRejectedValueOnce("adopt string boom");
      const vpsProvisioner = vi.fn();
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };

      await expect(
        orchestrateProvisioning(
          {
            businessId: "biz-adopt-fail",
            tier: "starter",
            skipPoolAdopt: true,
            adoptVmId: 2071799
          },
          {
            vpsProvisioner,
            vpsAdopter,
            vpsPool: pool,
            remoteExec: vi.fn(),
            countAssignedFor: vi.fn().mockResolvedValue(2),
            hostinger: hostinger as never
          }
        )
      ).rejects.toThrow(/left in inventory/);
      expect(pool.retire).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(pool.claim).not.toHaveBeenCalled();
    });

    it("does not purchase when the named box cannot be claimed", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn();
      const vpsAdopter = vi.fn();

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-adopt-unclaimed", tier: "starter", adoptVmId: 2071799 },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec: vi.fn() }
        )
      ).rejects.toThrow(/did not complete/);
      expect(pool.claimSpecific).toHaveBeenCalledWith(2071799, "biz-adopt-unclaimed");
      expect(pool.retire).not.toHaveBeenCalled();
      expect(vpsAdopter).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();

      const throwing = makePool({
        claimSpecific: vi.fn().mockRejectedValueOnce(new Error("claim db down"))
      });
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-adopt-claim-down", tier: "starter", adoptVmId: 2071799 },
          {
            vpsProvisioner,
            vpsAdopter,
            vpsPool: throwing,
            remoteExec: vi.fn()
          }
        )
      ).rejects.toThrow(/left in inventory/);
      expect(throwing.retire).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("refuses the named adopt when the pool is disabled, and does not purchase", async () => {
      const vpsProvisioner = vi.fn();
      const vpsAdopter = vi.fn();
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-adopt-nopool", tier: "starter", adoptVmId: 2071799 },
          { vpsProvisioner, vpsAdopter, vpsPool: null, remoteExec: vi.fn() }
        )
      ).rejects.toThrow(/already-paid vm 2071799 was not adopted/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(vpsAdopter).not.toHaveBeenCalled();
    });

    it("skipPoolAdopt refuses a purchase when an unassigned notes-only orphan names this business", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn();
      const listInventoryFor = vi.fn().mockResolvedValue([
        {
          vm_id: 2071799,
          hostname: null,
          plan: "kvm2",
          state: "available",
          hostinger_billing_subscription_id: null,
          assigned_business_id: null,
          acquired_at: "2026-10-17T17:40:00Z",
          assigned_at: null,
          notes: "orphaned purchase reconciled for biz-notes-orphan",
          never_renew: false,
          expires_at: null,
          updated_at: "2026-10-17T17:40:00Z"
        }
      ]);
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-notes-orphan", tier: "starter", skipPoolAdopt: true },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec: vi.fn(),
            countAssignedFor: vi.fn().mockResolvedValue(1),
            listInventoryFor
          }
        )
      ).rejects.toThrow(/paid orphan/);
      expect(listInventoryFor).toHaveBeenCalledWith("biz-notes-orphan");
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(pool.claim).not.toHaveBeenCalled();
    });

    it("skipPoolAdopt still purchases when the only tied rows are the live box, a retired note, or someone else", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("780"));
      const businessId = "biz-notes-clear";
      const listInventoryFor = vi.fn().mockResolvedValue([
        {
          vm_id: 1,
          hostname: null,
          plan: "kvm2",
          state: "retired",
          hostinger_billing_subscription_id: null,
          assigned_business_id: null,
          acquired_at: "2026-10-01T00:00:00Z",
          assigned_at: null,
          notes: `orphaned purchase reconciled for ${businessId}`,
          never_renew: false,
          expires_at: null,
          updated_at: "2026-10-01T00:00:00Z"
        },
        {
          vm_id: 2,
          hostname: null,
          plan: "kvm2",
          state: "assigned",
          hostinger_billing_subscription_id: null,
          assigned_business_id: businessId,
          acquired_at: "2026-09-01T00:00:00Z",
          assigned_at: "2026-09-01T00:00:00Z",
          notes: `purchased for ${businessId}`,
          never_renew: false,
          expires_at: null,
          updated_at: "2026-09-01T00:00:00Z"
        },
        {
          vm_id: 3,
          hostname: null,
          plan: "kvm2",
          state: "available",
          hostinger_billing_subscription_id: null,
          assigned_business_id: null,
          acquired_at: "2026-10-02T00:00:00Z",
          assigned_at: null,
          notes: null,
          never_renew: false,
          expires_at: null,
          updated_at: "2026-10-02T00:00:00Z"
        },
        {
          vm_id: 4,
          hostname: null,
          plan: "kvm2",
          state: "available",
          hostinger_billing_subscription_id: null,
          assigned_business_id: null,
          acquired_at: "2026-10-03T00:00:00Z",
          assigned_at: null,
          notes: "orphaned purchase reconciled for someone-else",
          never_renew: false,
          expires_at: null,
          updated_at: "2026-10-03T00:00:00Z"
        },
        {
          vm_id: 5,
          hostname: null,
          plan: "kvm2",
          state: "available",
          hostinger_billing_subscription_id: null,
          assigned_business_id: null,
          acquired_at: "2026-08-01T00:00:00Z",
          assigned_at: null,
          notes: `returned by upgrade_switch of business ${businessId}; auto-renew off`,
          never_renew: false,
          expires_at: null,
          updated_at: "2026-08-01T00:00:00Z"
        },
        {
          vm_id: 6,
          hostname: null,
          plan: "kvm2",
          state: "available",
          hostinger_billing_subscription_id: null,
          assigned_business_id: businessId,
          acquired_at: "2026-08-02T00:00:00Z",
          assigned_at: null,
          notes: `orphaned purchase reconciled for ${businessId}`,
          never_renew: false,
          expires_at: null,
          updated_at: "2026-08-02T00:00:00Z"
        }
      ]);
      const result = await orchestrateProvisioning(
        { businessId, tier: "starter", skipPoolAdopt: true },
        {
          vpsProvisioner,
          vpsAdopter: vi.fn(),
          vpsPool: pool,
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          countAssignedFor: vi.fn().mockResolvedValue(1),
          listInventoryFor
        }
      );
      expect(result.vpsId).toBe("780");
      expect(vpsProvisioner).toHaveBeenCalled();
    });

    it("skipPoolAdopt purchases normally with one assigned row (a first attempt's live box)", async () => {
      // A same-day change-plan term alignment must NOT be refused: the
      // tenant's live box is one assigned row, however recently acquired.
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("778"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const result = await orchestrateProvisioning(
        { businessId: "biz-own-none", tier: "starter", skipPoolAdopt: true },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec,
          countAssignedFor: vi.fn().mockResolvedValue(1)
        }
      );
      expect(result.vpsId).toBe("778");
      expect(pool.claim).not.toHaveBeenCalled();
      expect(vpsAdopter).not.toHaveBeenCalled();

      // Zero rows (nothing ever recorded) purchases too: the refusal needs
      // the POSITIVE two-row signature, never a missing read.
      const vpsProvisioner2 = vi.fn().mockResolvedValue(makeVpsStub("779"));
      const result2 = await orchestrateProvisioning(
        { businessId: "biz-own-none-2", tier: "starter", skipPoolAdopt: true },
        {
          vpsProvisioner: vpsProvisioner2,
          vpsAdopter,
          vpsPool: makePool(),
          remoteExec,
          countAssignedFor: vi.fn().mockResolvedValue(0)
        }
      );
      expect(result2.vpsId).toBe("779");
    });

    it("skipPoolAdopt forces a term purchase past an available pooled box (change-plan term alignment)", async () => {
      // A pooled same-size box IS available, but the caller (the change-plan
      // term-alignment migration) must land on a term-priced PURCHASE, a
      // pooled monthly lapser would defeat the point of the move. The term
      // is now named EXPLICITLY by that caller: since Aug 2026 the purchase
      // default is monthly, so relying on billingPeriod alone would have
      // silently stopped aligning.
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("777"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        {
          businessId: "biz-pool-skip",
          tier: "starter",
          billingPeriod: "biennial",
          hostingerTerm: "2y",
          skipPoolAdopt: true
        },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec }
      );

      expect(result.vpsId).toBe("777");
      expect(pool.claim).not.toHaveBeenCalled();
      expect(vpsAdopter).not.toHaveBeenCalled();
      expect(vpsProvisioner).toHaveBeenCalledWith({
        businessId: "biz-pool-skip",
        tier: "starter",
        vpsSize: "kvm1",
        billingPeriod: "biennial",
        hostingerTerm: "2y"
      });
      // The new box is still recorded as assigned inventory, tagged with
      // the 2-year term it was bought at.
      expect(pool.record).toHaveBeenCalledWith(
        expect.objectContaining({
          vmId: 777,
          businessId: "biz-pool-skip",
          notes: "purchased for biz-pool-skip (2y term)"
        })
      );
    });

    // The signup default: a contract customer's box is bought MONTHLY, and
    // the inventory note records that rather than the contract they signed.
    it("tags a contract customer's purchased box as a monthly term", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("778"));

      await orchestrateProvisioning(
        { businessId: "biz-pool-monthly", tier: "starter", billingPeriod: "biennial" },
        {
          vpsProvisioner,
          vpsAdopter: vi.fn(),
          vpsPool: pool,
          remoteExec: vi.fn().mockResolvedValue(okExec())
        }
      );

      expect(vpsProvisioner).toHaveBeenCalledWith(
        expect.objectContaining({ billingPeriod: "biennial", hostingerTerm: null })
      );
      expect(pool.record).toHaveBeenCalledWith(
        expect.objectContaining({ notes: "purchased for biz-pool-monthly (1m term)" })
      );
    });

    it("falls back to purchase when the pool claim itself throws", async () => {
      const pool = makePool({ claim: vi.fn().mockRejectedValue(new Error("pool db down")) });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-3", tier: "starter" },
        { vpsProvisioner, vpsAdopter: vi.fn(), vpsPool: pool, remoteExec }
      );

      expect(result.vpsId).toBe("123");
      expect(vpsProvisioner).toHaveBeenCalled();
    });

    it("stringifies a non-Error pool claim failure and still purchases", async () => {
      const pool = makePool({ claim: vi.fn().mockRejectedValue("claim string boom") });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-3b", tier: "starter" },
        { vpsProvisioner, vpsAdopter: vi.fn(), vpsPool: pool, remoteExec }
      );
      expect(result.vpsId).toBe("123");
    });

    it("retires the claimed box and purchases when the adopt fails", async () => {
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockRejectedValue(new Error("recreate 422"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      // Proven bad box: the VM reached running, so retire + purchase.
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-4", tier: "starter" },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
      );

      expect(result.vpsId).toBe("123");
      expect(pool.retire).toHaveBeenCalledWith(
        1800985,
        expect.stringContaining("adopt failed for biz-pool-4: recreate 422")
      );
      // The replacement purchase is still recorded as inventory.
      expect(pool.record).toHaveBeenCalledWith(
        expect.objectContaining({ vmId: 123, businessId: "biz-pool-4" })
      );
    });

    it("stringifies a non-Error adopt failure in the retire reason", async () => {
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockRejectedValue("adopt string boom");
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      // Proven bad box: the VM reached running, so retire + purchase.
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };

      await orchestrateProvisioning(
        { businessId: "biz-pool-4b", tier: "starter" },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
      );
      expect(pool.retire).toHaveBeenCalledWith(
        1800985,
        expect.stringContaining("adopt string boom")
      );
    });

    it("continues to purchase when the retire after a failed adopt also fails", async () => {
      const pool = makePool({
        claim: vi.fn().mockResolvedValue(claimedRow),
        retire: vi.fn().mockRejectedValue(new Error("retire boom"))
      });
      const vpsAdopter = vi.fn().mockRejectedValue(new Error("adopt boom"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      // Proven bad box: the VM reached running, so retire + purchase.
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-5", tier: "starter" },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
      );
      expect(result.vpsId).toBe("123");
    });

    it("stringifies a non-Error retire failure and still purchases", async () => {
      const pool = makePool({
        claim: vi.fn().mockResolvedValue(claimedRow),
        retire: vi.fn().mockRejectedValue("retire string boom")
      });
      const vpsAdopter = vi.fn().mockRejectedValue(new Error("adopt boom"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      // Proven bad box: the VM reached running, so retire + purchase.
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-5b", tier: "starter" },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
      );
      expect(result.vpsId).toBe("123");
    });

    it("keeps a still-building box in inventory and fails instead of retiring and buying again", async () => {
      // The pooled box was mid-build when the adopt's ready wait timed
      // out. It is not broken, it is unfinished: retiring it would throw
      // away a paid box that is still coming up, and buying a replacement
      // would leave two boxes. Fail the job with a clear message instead.
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi
        .fn()
        .mockRejectedValue(
          new Error("adoptVps: VM 1800985 not running after 1500000ms in setup")
        );
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      // The timeout message alone proves the box was still building, so no
      // state lookup runs; stub the client anyway so the test never touches
      // the live Hostinger API.
      const hostinger = {
        getVirtualMachine: vi.fn().mockRejectedValue(new Error("lookup down"))
      };

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-6", tier: "starter" },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
        )
      ).rejects.toThrow(/still building/);
      expect(pool.retire).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("keeps the box when the adopt fails while the VM state is still installing", async () => {
      // Same rule via the state check: the adopt failed on a setup error,
      // not a timeout, but the box is still installing, so it is unfinished
      // rather than broken.
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockRejectedValue(new Error("setup 422"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "installing" })
      };

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-7", tier: "starter" },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
        )
      ).rejects.toThrow(/still building/);
      expect(pool.retire).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("still retires the box when the adopt fails after the VM reached running", async () => {
      // The state check must not over-fire: a box that reached running and
      // then failed adopt is genuinely broken, so retire + purchase as
      // before.
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockRejectedValue(new Error("setup 422"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-8", tier: "starter" },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
      );
      expect(result.vpsId).toBe("123");
      expect(pool.retire).toHaveBeenCalledWith(
        1800985,
        expect.stringContaining("setup 422")
      );
    });

    it("retires the box when the adopt fails and the VM state lookup 404s (the box is gone)", async () => {
      // Coverage for the 404 branch in readVmStateForAdoptFailure: a
      // HostingerApiError with status 404 from the state lookup means the
      // box is gone, so the adopt failure is retirable and the job buys
      // fresh instead of keeping a dead box.
      class FakeHostingerApiError extends Error {
        readonly endpoint = "/api/vps/v1/virtual-machines/1800985";
        readonly status = 404;
        readonly body = { message: "not found" };
        constructor() {
          super("Hostinger API HTTP 404: not found");
          this.name = "HostingerApiError";
        }
      }
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockRejectedValue(new Error("setup 422"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const hostinger = {
        getVirtualMachine: vi.fn().mockRejectedValue(new FakeHostingerApiError())
      };

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-8b", tier: "starter" },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
      );
      expect(result.vpsId).toBe("123");
      expect(pool.retire).toHaveBeenCalledWith(
        1800985,
        expect.stringContaining("setup 422")
      );
    });

    it("keeps the box when the adopt error is a non-404 HostingerApiError and the state lookup fails", async () => {
      // Coverage for the status !== 404 arm of isHostingerNotFound: a 500
      // adopt error does not prove the box is gone, and with the state
      // lookup down the box is unproven, so keep it and fail, never retire
      // or buy.
      class FakeHostingerApiError extends Error {
        readonly endpoint = "/api/vps/v1/virtual-machines/1800985";
        readonly status = 500;
        readonly body = { message: "internal error" };
        constructor() {
          super("Hostinger API HTTP 500");
          this.name = "HostingerApiError";
        }
      }
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockRejectedValue(new FakeHostingerApiError());
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const hostinger = {
        getVirtualMachine: vi.fn().mockRejectedValue(new Error("lookup down"))
      };

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-8c", tier: "starter" },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
        )
      ).rejects.toThrow(/still building/);
      expect(pool.retire).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("keeps the box when the adopt fails with a non-Error rejection", async () => {
      // Coverage for the non-Error arm of isHostingerNotFound: a string
      // rejection is not a HostingerApiError, so the box is unproven and
      // must be kept, never retired or bought past.
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockRejectedValue("adopt string boom");
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const hostinger = {
        getVirtualMachine: vi.fn().mockRejectedValue("lookup string down")
      };

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-8d", tier: "starter" },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
        )
      ).rejects.toThrow(/still building/);
      expect(pool.retire).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("keeps the box when the adopt fails and the VM state lookup rejects", async () => {
      // An unknown state (the lookup errored) must not retire the box:
      // retiring on an unknown state could throw away a paid box that is
      // still building, and buying a replacement leaves two boxes.
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockRejectedValue(new Error("setup 422"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const hostinger = {
        getVirtualMachine: vi.fn().mockRejectedValue(new Error("lookup down"))
      };

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-9a", tier: "starter" },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
        )
      ).rejects.toThrow(/still building/);
      expect(pool.retire).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("keeps the box when the adopt fails while the VM state is recreating", async () => {
      // A recreating box is mid-build, not broken: same keep-and-fail rule
      // as initial/installing.
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockRejectedValue(new Error("setup 422"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "recreating" })
      };

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-9b", tier: "starter" },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, remoteExec, hostinger: hostinger as never }
        )
      ).rejects.toThrow(/still building/);
      expect(pool.retire).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("refuses to buy when a reconciled orphan note names the business, even without skipPoolAdopt", async () => {
      // The reconciler-note refusal used to run only on the skipPoolAdopt
      // (term-renewal) path. A retry after a pending timeout is the same
      // shape on the non-renewal path: the paid box is pooled unassigned
      // with the reconciler's note, and buying again would leave two boxes.
      // Refuse on every path.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const listInventoryFor = vi.fn().mockResolvedValue([
        {
          vm_id: 1800999,
          state: "available",
          assigned_business_id: null,
          notes: "orphaned purchase reconciled for biz-pool-9"
        }
      ]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-9", tier: "starter" },
          { vpsProvisioner, vpsAdopter: vi.fn(), vpsPool: pool, remoteExec, listInventoryFor }
        )
      ).rejects.toThrow(/refusing another VPS purchase.*paid orphan/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("refuses to buy while a Hostinger order for the business is still settling", async () => {
      // The purchase_pending progress row records the unsettled order (its
      // id and hostname) against the business. A retry that runs before it
      // settles must refuse instead of buying a second box.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date().toISOString()
      });
      // The fresh window now runs the orphan reconcile, so inject an empty
      // one: the test must never reach the production reconciler (a live
      // Hostinger call).
      const orphanReconciler = vi.fn().mockResolvedValue([]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-10", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler
          }
        )
      ).rejects.toThrow(/still payment_initiated/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("never claims from the pool while a Hostinger order is still settling", async () => {
      // Bugbot (High) on merged #2340: the pool adopt ran before the
      // pending-order check, so a signup retry with a fresh
      // purchase_pending row claimed a pooled box instead of refusing.
      // The refusal now runs above tryAdoptFromPool.
      const pool = makePool({
        claim: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1800999 })
      });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1800999"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date().toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-20", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter,
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler
          }
        )
      ).rejects.toThrow(/still payment_initiated/);
      expect(pool.claim).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("buys again when the pending-order row is stale", async () => {
      // A purchase_pending row older than a day is a dead order, not a
      // settling one: the refusal must not brick the tenant forever.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      });
      // No orphan behind the stale row: the reconciler finds nothing, so
      // the purchase proceeds. Inject it explicitly so the test never
      // reaches the production reconciler (a live Hostinger call).
      const orphanReconciler = vi.fn().mockResolvedValue([]);

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-11", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter: vi.fn(),
          vpsPool: pool,
          remoteExec,
          latestPurchaseStatus,
          orphanReconciler
        }
      );
      expect(result.vpsId).toBe("123");
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
    });

    it("buys again when the latest purchase completed", async () => {
      // A purchase_completed row means the order settled: the 24h refusal
      // must lift so the next purchase is unblocked. This only works when
      // the provisioner's onProgress records purchase_completed at all.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_completed",
        updatedAt: new Date().toISOString()
      });

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-14", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter: vi.fn(),
          vpsPool: pool,
          remoteExec,
          latestPurchaseStatus
        }
      );
      expect(result.vpsId).toBe("123");
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
    });

    it("defaultVpsProvisioner records purchase_completed progress", async () => {
      // Item 4: the provisioner's onProgress filter dropped
      // purchase_completed, so getLatestPurchaseStatus never saw a completed
      // row and the 24h refusal never lifted. Drive the real provisioner
      // with a stubbed client and assert the completed row is recorded.
      const client = {
        createPublicKey: vi.fn().mockResolvedValue({ id: 9, name: "k", key: "ssh-ed25519 AAA k" }),
        createPostInstallScript: vi.fn().mockResolvedValue({ id: 555, name: "pis", content: "#!/bin/bash" }),
        purchaseVirtualMachine: vi.fn().mockResolvedValue({
          orderId: "o1",
          virtualMachines: [{ id: 42, state: "initial" }]
        }),
        deletePublicKey: vi.fn().mockResolvedValue(undefined),
        getVirtualMachine: vi.fn().mockResolvedValue({
          id: 42,
          state: "running",
          ipv4: [{ id: 1, address: "1.2.3.4" }]
        }),
        installMonarx: vi.fn().mockResolvedValue({ id: 1, name: "a", state: "initiated" }),
        listCatalog: vi.fn().mockResolvedValue([
          {
            id: "hostingercom-vps",
            name: "VPS",
            category: "VPS",
            prices: ["kvm1", "kvm2", "kvm4", "kvm8"].flatMap((size) =>
              ["1m", "1y", "2y"].map((term) => ({
                id: `hostingercom-vps-${size}-usd-${term}`,
                name: `${size} ${term}`,
                price: 2449,
                first_period_price: 1399,
                period: 1,
                period_unit: "month",
                currency: "USD"
              }))
            )
          }
        ]),
        listPaymentMethods: vi.fn().mockResolvedValue([
          {
            id: 1,
            name: "Visa",
            identifier: "4242",
            payment_method: "card",
            is_default: true,
            is_expired: false,
            is_suspended: false
          }
        ])
      };
      vi.mocked(recordProvisioningProgress).mockClear();

      const provisioner = defaultVpsProvisioner(client as never);
      const result = await provisioner({ businessId: "biz-pool-15", tier: "starter", vpsSize: "kvm1" });
      expect(result.virtualMachineId).toBe(42);
      expect(recordProvisioningProgress).toHaveBeenCalledWith(
        expect.objectContaining({
          businessId: "biz-pool-15",
          phase: "purchase_completed",
          percent: 13,
          message: expect.stringContaining("o1")
        })
      );
    });

    it("defaultVpsProvisioner records a vps_waiting_ready heartbeat during a slow ready wait", async () => {
      // Coverage for the waiting arm of the provisioner's onProgress
      // handler: a box that takes over a minute to reach running must beat
      // vps_waiting_ready at 14% through the real provisioner, or the
      // stuck-job checker would claim the job mid-wait.
      //
      // Fake timers must be on before the provisioner starts, because
      // provisionVpsForBusiness binds `now` to Date.now at entry. The real
      // keypair mint runs on libuv, and advancing fake timers never lets
      // it finish, so the mint is stubbed for this test with a
      // real-shaped key.
      const keypairMod = await import("@/lib/hostinger/keypair");
      const keySpy = vi.spyOn(keypairMod, "generateSshKeypair").mockResolvedValue({
        publicKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEmQqJqwCDG5IdNqoV5XTREIsOU4MwHTm3PgV4Xh1B42 newcoworker-biz-1\n",
        privateKeyPem: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n",
        fingerprintSha256: "SHA256:test"
      });
      let polls = 0;
      const client = {
        createPublicKey: vi.fn().mockResolvedValue({ id: 9, name: "k", key: "ssh-ed25519 AAA k" }),
        createPostInstallScript: vi.fn().mockResolvedValue({ id: 555, name: "pis", content: "#!/bin/bash" }),
        purchaseVirtualMachine: vi.fn().mockResolvedValue({
          orderId: "o1",
          virtualMachines: [{ id: 42, state: "initial" }]
        }),
        deletePublicKey: vi.fn().mockResolvedValue(undefined),
        getVirtualMachine: vi.fn().mockImplementation(async () => {
          polls += 1;
          if (polls < 8) return { id: 42, state: "installing", ipv4: [] };
          return { id: 42, state: "running", ipv4: [{ id: 1, address: "1.2.3.4" }] };
        }),
        installMonarx: vi.fn().mockResolvedValue({ id: 1, name: "a", state: "initiated" }),
        listCatalog: vi.fn().mockResolvedValue([
          {
            id: "hostingercom-vps",
            name: "VPS",
            category: "VPS",
            prices: ["kvm1", "kvm2", "kvm4", "kvm8"].flatMap((size) =>
              ["1m", "1y", "2y"].map((term) => ({
                id: `hostingercom-vps-${size}-usd-${term}`,
                name: `${size} ${term}`,
                price: 2449,
                first_period_price: 1399,
                period: 1,
                period_unit: "month",
                currency: "USD"
              }))
            )
          }
        ]),
        listPaymentMethods: vi.fn().mockResolvedValue([
          {
            id: 1,
            name: "Visa",
            identifier: "4242",
            payment_method: "card",
            is_default: true,
            is_expired: false,
            is_suspended: false
          }
        ])
      };
      vi.mocked(recordProvisioningProgress).mockClear();
      vi.useFakeTimers();
      try {
        const provisioner = defaultVpsProvisioner(client as never);
        const pending = provisioner({ businessId: "biz-pool-15w", tier: "starter", vpsSize: "kvm1" });
        await vi.advanceTimersByTimeAsync(80_000);
        const result = await pending;
        expect(result.virtualMachineId).toBe(42);
        expect(recordProvisioningProgress).toHaveBeenCalledWith(
          expect.objectContaining({
            businessId: "biz-pool-15w",
            phase: "vps_waiting_ready",
            percent: 14,
            message: expect.stringContaining("Waiting for Hostinger VM 42")
          })
        );
      } finally {
        vi.useRealTimers();
        keySpy.mockRestore();
      }
    });

    it("adopts the stale pending order's box instead of buying again", async () => {
      // The purchase_pending row is 48h old, so the refusal expired. But
      // the order's box may still exist: one reconciler pass finds it
      // (created after the pending row, our hostname, right size) and the
      // provision adopts THAT box by id instead of purchasing. The
      // pending-order check now runs before the pool adopt, so the stale
      // branch claims the specific VM and returns before any pool claim.
      const pool = makePool({
        claim: vi.fn().mockResolvedValue(null),
        claimSpecific: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1863856 })
      });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const pendingAt = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: pendingAt
      });
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1863856,
          plan: "kvm1",
          createdAtMs: Date.parse(pendingAt) + 60 * 1000,
          hostingerBillingSubscriptionId: "hsub-9"
        }
      ]);

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-16", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec,
          latestPurchaseStatus,
          orphanReconciler
        }
      );
      expect(result.vpsId).toBe("1863856");
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-pool-16");
      // Stale pending-order orphan: a reconciled box this purchase just
      // created, so the adopt may skip the destructive recreate when the
      // key already authenticates.
      expect(vpsAdopter).toHaveBeenCalledWith({
        businessId: "biz-pool-16",
        tier: "starter",
        vpsSize: "kvm1",
        virtualMachineId: 1863856,
        freshPurchase: true
      });
      // The stale branch adopts by id and returns before the pool adopt
      // runs, so no pool claim happens.
      expect(pool.claim).not.toHaveBeenCalled();
      expect(orphanReconciler).toHaveBeenCalledWith(
        expect.objectContaining({
          hostnameOnly: true,
          // KYP: the stale scan attributes an unbuilt default-hostname box
          // by plan + order-start floor.
          expectedPlan: "kvm1",
          minCreatedAtMs: Date.parse(pendingAt) - 5_000,
          // Ceiling: a box created more than 10 min after the order
          // started belongs to a later purchase, not this one.
          maxCreatedAtMs: Date.parse(pendingAt) + 10 * 60 * 1000
        })
      );
    });

    it("buys again when the stale pending order's box is gone", async () => {
      // Same expired row, but the reconciler finds nothing: fall through
      // to the purchase as today.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([]);

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-17", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter: vi.fn(),
          vpsPool: pool,
          remoteExec,
          latestPurchaseStatus,
          orphanReconciler
        }
      );
      expect(result.vpsId).toBe("123");
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
    });

    it("buys again when the pending row's time is unparsable (the refusal cannot be evaluated)", async () => {
      // Coverage for the else path of the stale-scan gate: a pending row
      // whose updatedAt is not a date can neither prove the order is
      // still settling nor bound the scan, so the scan is skipped and the
      // purchase proceeds as if the refusal had expired.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: "not-a-date"
      });
      const orphanReconciler = vi.fn().mockResolvedValue([]);

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-17b", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter: vi.fn(),
          vpsPool: pool,
          remoteExec,
          latestPurchaseStatus,
          orphanReconciler
        }
      );
      expect(result.vpsId).toBe("123");
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
      expect(orphanReconciler).not.toHaveBeenCalled();
    });

    it("refuses to buy when the stale pending order's box cannot be claimed", async () => {
      // NCPO r3 add-on item 1: a stale match whose claim returns null must
      // fail the job, never fall through to a purchase (0 purchases). The
      // box was found, so buying another is forbidden.
      const pool = makePool({ claimSpecific: vi.fn().mockResolvedValue(null) });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1863856,
          plan: "kvm1",
          createdAtMs: Date.now() - 48 * 60 * 60 * 1000 + 60 * 1000,
          hostingerBillingSubscriptionId: "hsub-9"
        }
      ]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-18", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler
          }
        )
      ).rejects.toThrow(/refusing another VPS purchase/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("refuses to buy when the stale pending order's box fails adopt on a running box", async () => {
      // NCPO r3 add-on item 1: the stale box is found and claimed, but the
      // adopt fails on a box that already reached running (proven bad, left
      // in inventory with retireOnFailure false). Fail, do not buy another.
      const pool = makePool({
        claimSpecific: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1863856 })
      });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const vpsAdopter = vi.fn().mockRejectedValue(new Error("recreate 422"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1863856,
          plan: "kvm1",
          createdAtMs: Date.now() - 48 * 60 * 60 * 1000 + 60 * 1000,
          hostingerBillingSubscriptionId: "hsub-9"
        }
      ]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-18b", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter,
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler,
            hostinger: hostinger as never
          }
        )
      ).rejects.toThrow(/refusing another VPS purchase/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-pool-18b");
    });

    it("refuses to buy when the stale pending-order orphan scan errors", async () => {
      // NCPO r3 add-on item 1: a scan failure must throw instead of buying
      // blind past a box the scan may have found.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockRejectedValue(new Error("reconciler down"));

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-18c", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler
          }
        )
      ).rejects.toThrow(/refusing another VPS purchase/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("stringifies a non-Error stale pending-order orphan scan failure", async () => {
      // Coverage for the String(err) arm of the orphan-scan refusal: a
      // string rejection still fails the job with the rejection text in
      // the message instead of buying blind.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockRejectedValue("scan string down");

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-18g", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler
          }
        )
      ).rejects.toThrow(/stale pending-order orphan scan failed \(scan string down\)/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("fails instead of buying when the stale box adopt times out while still building", async () => {
      // Coverage for the still-building throw in tryAdoptSpecificVm: the
      // stale box was found and claimed, but the adopt's ready wait timed
      // out, so the box is unfinished, not broken. Fail the job, keep the
      // box, buy nothing.
      const pool = makePool({
        claimSpecific: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1863856 })
      });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const vpsAdopter = vi
        .fn()
        .mockRejectedValue(
          new Error("adoptVps: VM 1863856 not running after 1500000ms in setup")
        );
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1863856,
          plan: "kvm1",
          createdAtMs: Date.now() - 48 * 60 * 60 * 1000 + 60 * 1000,
          hostingerBillingSubscriptionId: "hsub-9"
        }
      ]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-18d", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter,
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler
          }
        )
      ).rejects.toThrow(/still building/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(pool.retire).not.toHaveBeenCalled();
    });

    it("fails instead of buying when the stale box adopt fails while the VM is still installing", async () => {
      // Same still-building throw via the state check: the adopt error
      // itself does not say the box was building, but the VM state lookup
      // reports installing, so the box is unfinished.
      const pool = makePool({
        claimSpecific: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1863856 })
      });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const vpsAdopter = vi.fn().mockRejectedValue(new Error("setup 422"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "installing" })
      };
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1863856,
          plan: "kvm1",
          createdAtMs: Date.now() - 48 * 60 * 60 * 1000 + 60 * 1000,
          hostingerBillingSubscriptionId: "hsub-9"
        }
      ]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-18e", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter,
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler,
            hostinger: hostinger as never
          }
        )
      ).rejects.toThrow(/still building/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(pool.retire).not.toHaveBeenCalled();
    });

    it("adopts the oldest stale pending-order box when two match", async () => {
      // Coverage for the stale-match sort: with two boxes from the same
      // order window, the earliest created one is this order's box.
      const pool = makePool({
        claim: vi.fn().mockResolvedValue(null),
        claimSpecific: vi.fn().mockImplementation((vmId: number) =>
          Promise.resolve({ ...claimedRow, vm_id: vmId })
        )
      });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1863857,
          plan: "kvm1",
          createdAtMs: Date.now() - 48 * 60 * 60 * 1000 + 2 * 60 * 1000,
          hostingerBillingSubscriptionId: "hsub-10"
        },
        {
          vmId: 1863856,
          plan: "kvm1",
          createdAtMs: Date.now() - 48 * 60 * 60 * 1000 + 60 * 1000,
          hostingerBillingSubscriptionId: "hsub-9"
        }
      ]);

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-18f", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec,
          latestPurchaseStatus,
          orphanReconciler
        }
      );
      expect(result.vpsId).toBe("1863856");
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-pool-18f");
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("adopts a stale pending-order box with no billing subscription id", async () => {
      // Coverage for the billing-id fallback in the stale branch: a match
      // carrying no subscription id still adopts, passing null through.
      const pool = makePool({
        claim: vi.fn().mockResolvedValue(null),
        claimSpecific: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1863856 })
      });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1863856,
          plan: "kvm1",
          createdAtMs: Date.now() - 48 * 60 * 60 * 1000 + 60 * 1000
        }
      ]);

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-18h", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec,
          latestPurchaseStatus,
          orphanReconciler
        }
      );
      expect(result.vpsId).toBe("1863856");
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-pool-18h");
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("adopts the fresh pending order's box instead of refusing", async () => {
      // Bugbot (Medium) on merged #2340: a retry inside 24h refused
      // instead of adopting. Inside the window the same hostname-scoped
      // reconcile runs, and the order's box is adopted by id.
      const pool = makePool({
        claim: vi.fn().mockResolvedValue(null),
        claimSpecific: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1863856 })
      });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const pendingAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: pendingAt
      });
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1863856,
          plan: "kvm1",
          createdAtMs: Date.now() - 55 * 60 * 1000
        }
      ]);

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-21", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec,
          latestPurchaseStatus,
          orphanReconciler
        }
      );
      expect(result.vpsId).toBe("1863856");
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-pool-21");
      // Fresh pending-order orphan: a reconciled box this purchase just
      // created, so the adopt may skip the destructive recreate when the
      // key already authenticates.
      expect(vpsAdopter).toHaveBeenCalledWith({
        businessId: "biz-pool-21",
        tier: "starter",
        vpsSize: "kvm1",
        virtualMachineId: 1863856,
        freshPurchase: true
      });
      expect(orphanReconciler).toHaveBeenCalledWith(
        expect.objectContaining({
          hostnameOnly: true,
          // KYP: the fresh scan attributes an unbuilt default-hostname box
          // by plan + order-start floor.
          expectedPlan: "kvm1",
          minCreatedAtMs: Date.parse(pendingAt) - 5_000,
          // Ceiling: a box created more than 10 min after the order
          // started belongs to a later purchase, not this one.
          maxCreatedAtMs: Date.parse(pendingAt) + 10 * 60 * 1000
        })
      );
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("refuses when the fresh pending-order box has not appeared", async () => {
      // No reconciled box inside the window: the retry still refuses
      // instead of buying again.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-22", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler
          }
        )
      ).rejects.toThrow(/still payment_initiated/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(orphanReconciler).toHaveBeenCalled();
    });

    it("refuses when the fresh pending-order orphan scan errors", async () => {
      // A scan failure inside the window falls through to the
      // still-settling refusal: refusing buys nothing either way.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockRejectedValue(new Error("scan boom"));

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-23", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler
          }
        )
      ).rejects.toThrow(/still payment_initiated/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(orphanReconciler).toHaveBeenCalled();
    });

    it("refuses when the fresh pending-order orphan scan rejects a non-Error", async () => {
      // The fresh-branch scan-failure warning stringifies a non-Error
      // rejection: the warn names the rejection text, and the job still
      // falls through to the still-settling refusal.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockRejectedValue("scan boom");
      const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(
          orchestrateProvisioning(
            { businessId: "biz-pool-28", tier: "starter" },
            {
              vpsProvisioner,
              vpsAdopter: vi.fn(),
              vpsPool: pool,
              remoteExec,
              latestPurchaseStatus,
              orphanReconciler
            }
          )
        ).rejects.toThrow(/still payment_initiated/);
        const warned = consoleWarn.mock.calls
          .map((c) => String(c[0]))
          .filter((line) => line.includes("fresh pending-order orphan scan failed"));
        expect(warned).toHaveLength(1);
        expect(warned[0]).toContain("scan boom");
        expect(warned[0]).toContain("refusing as still settling");
      } finally {
        consoleWarn.mockRestore();
      }
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(orphanReconciler).toHaveBeenCalled();
    });

    it("refuses when the fresh pending-order box cannot be adopted", async () => {
      // The box is reconciled but the claim is lost: the retry fails the
      // job instead of falling through to a purchase.
      const pool = makePool({
        claim: vi.fn().mockResolvedValue(null),
        claimSpecific: vi.fn().mockResolvedValue(null)
      });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1863856,
          plan: "kvm1",
          createdAtMs: Date.now() - 55 * 60 * 1000
        }
      ]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-24", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter,
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler
          }
        )
      ).rejects.toThrow(/could not be adopted/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-pool-24");
    });

    it("adopts the oldest fresh pending-order box", async () => {
      // Two boxes match the order: the oldest (first created) is the
      // order's box, not the newer one.
      const pool = makePool({
        claim: vi.fn().mockResolvedValue(null),
        claimSpecific: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1863856 })
      });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1863857,
          plan: "kvm1",
          createdAtMs: Date.now() - 54 * 60 * 1000
        },
        {
          vmId: 1863856,
          plan: "kvm1",
          createdAtMs: Date.now() - 55 * 60 * 1000
        }
      ]);

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-25", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec,
          latestPurchaseStatus,
          orphanReconciler
        }
      );
      expect(result.vpsId).toBe("1863856");
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-pool-25");
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("refuses inside the window when no orphan reconciler is wired", async () => {
      // Coverage for the fresh-branch reconcile gate: with no reconciler
      // there is no box to adopt, so the retry still refuses.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date().toISOString()
      });

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-26", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler: null
          }
        )
      ).rejects.toThrow(/still payment_initiated/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("refuses inside the window when there is no pool to adopt from", async () => {
      // Coverage for the fresh-branch reconcile gate: with no pool the
      // reconcile cannot run, so the retry still refuses.
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockResolvedValue({
        phase: "purchase_pending",
        updatedAt: new Date().toISOString()
      });
      const orphanReconciler = vi.fn().mockResolvedValue([]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-27", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: null,
            remoteExec,
            latestPurchaseStatus,
            orphanReconciler
          }
        )
      ).rejects.toThrow(/still payment_initiated/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(orphanReconciler).not.toHaveBeenCalled();
    });

    it("adopts the business's kept box by id before claiming or buying", async () => {
      // NCPO r3 add-on item 3: the item-2 keep rule leaves a pooled box
      // assigned to the business; a later signup retry must adopt THAT
      // box by id instead of claiming or buying another.
      const keptRow = {
        ...claimedRow,
        vm_id: 1863856,
        assigned_business_id: "biz-pool-19",
        plan: "kvm1"
      };
      const pool = makePool({
        claimSpecific: vi.fn().mockResolvedValue(keptRow),
        claim: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1800999 })
      });
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-19", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec,
          listInventoryFor: vi.fn().mockResolvedValue([keptRow])
        }
      );

      expect(result.vpsId).toBe("1863856");
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-pool-19");
      expect(vpsAdopter).toHaveBeenCalledWith({
        businessId: "biz-pool-19",
        tier: "starter",
        vpsSize: "kvm1",
        virtualMachineId: 1863856
      });
      expect(pool.claim).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("adopts the oldest kept box when the business has two", async () => {
      // Coverage for the kept-box sort: with two kept boxes, the one
      // assigned first is adopted, even when it is listed second.
      const olderRow = {
        ...claimedRow,
        vm_id: 1863856,
        assigned_business_id: "biz-pool-19s",
        plan: "kvm1",
        assigned_at: "2026-07-01T00:00:00Z"
      };
      const newerRow = {
        ...claimedRow,
        vm_id: 1863857,
        assigned_business_id: "biz-pool-19s",
        plan: "kvm1",
        assigned_at: "2026-07-04T00:00:00Z"
      };
      const pool = makePool({
        claimSpecific: vi.fn().mockImplementation((vmId: number) =>
          Promise.resolve(vmId === 1863856 ? olderRow : newerRow)
        ),
        claim: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1800999 })
      });
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-19s", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec,
          listInventoryFor: vi.fn().mockResolvedValue([newerRow, olderRow])
        }
      );

      expect(result.vpsId).toBe("1863856");
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-pool-19s");
      expect(vpsAdopter).toHaveBeenCalledWith({
        businessId: "biz-pool-19s",
        tier: "starter",
        vpsSize: "kvm1",
        virtualMachineId: 1863856
      });
      expect(pool.claim).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("treats a kept box with no assigned_at as the oldest", async () => {
      // Coverage for the assigned_at fallback in the kept-box sort: a row
      // with no assigned_at sorts as empty, so it is adopted before a
      // dated row.
      const undatedRow = {
        ...claimedRow,
        vm_id: 1863856,
        assigned_business_id: "biz-pool-19z",
        plan: "kvm1",
        assigned_at: null
      };
      const datedRow = {
        ...claimedRow,
        vm_id: 1863857,
        assigned_business_id: "biz-pool-19z",
        plan: "kvm1",
        assigned_at: "2026-07-04T00:00:00Z"
      };
      const pool = makePool({
        claimSpecific: vi.fn().mockImplementation((vmId: number) =>
          Promise.resolve(vmId === 1863856 ? undatedRow : datedRow)
        ),
        claim: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1800999 })
      });
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-19z", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec,
          listInventoryFor: vi.fn().mockResolvedValue([datedRow, undatedRow])
        }
      );

      expect(result.vpsId).toBe("1863856");
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-pool-19z");
      expect(pool.claim).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("adopts the first-listed kept box when two have no assigned_at", async () => {
      // Coverage for both sides of the kept-box sort fallback: with two
      // undated rows the comparator takes the empty fallback for both
      // operands, the keys tie, and the stable sort keeps the first-listed
      // row.
      const firstRow = {
        ...claimedRow,
        vm_id: 1863856,
        assigned_business_id: "biz-pool-19y",
        plan: "kvm1",
        assigned_at: null
      };
      const secondRow = {
        ...claimedRow,
        vm_id: 1863857,
        assigned_business_id: "biz-pool-19y",
        plan: "kvm1",
        assigned_at: null
      };
      const pool = makePool({
        claimSpecific: vi.fn().mockImplementation((vmId: number) =>
          Promise.resolve(vmId === 1863856 ? firstRow : secondRow)
        ),
        claim: vi.fn().mockResolvedValue({ ...claimedRow, vm_id: 1800999 })
      });
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-19y", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec,
          listInventoryFor: vi.fn().mockResolvedValue([firstRow, secondRow])
        }
      );

      expect(result.vpsId).toBe("1863856");
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-pool-19y");
      expect(pool.claim).not.toHaveBeenCalled();
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("refuses to buy when the kept box adopt returns null", async () => {
      // Coverage for the kept-box adopt-null throw: the kept box was found
      // and claimed, but the adopt failed on a box that already reached
      // running (proven bad, left in inventory with retireOnFailure
      // false). Fail the job, do not buy another.
      const keptRow = {
        ...claimedRow,
        vm_id: 1863856,
        assigned_business_id: "biz-pool-19n",
        plan: "kvm1"
      };
      const pool = makePool({
        claimSpecific: vi.fn().mockResolvedValue(keptRow)
      });
      const vpsAdopter = vi.fn().mockRejectedValue(new Error("recreate 422"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-19n", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter,
            vpsPool: pool,
            remoteExec,
            listInventoryFor: vi.fn().mockResolvedValue([keptRow]),
            hostinger: hostinger as never
          }
        )
      ).rejects.toThrow(/refusing another VPS purchase/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
      expect(pool.claim).not.toHaveBeenCalled();
    });

    it("does not adopt the business's live box as a kept box", async () => {
      // The kept-box rule must never adopt the tenant's current box:
      // adopt recreates hardware, so the live id is excluded and the
      // normal pool path runs instead.
      vi.mocked(getBusiness).mockResolvedValue({
        business_type: "real_estate",
        status: "online",
        hostinger_vps_id: "1800985"
      } as never);
      const liveRow = { ...claimedRow, vm_id: 1800985, assigned_business_id: "biz-pool-19b" };
      const pool = makePool({ claim: vi.fn().mockResolvedValue(liveRow) });
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1800985"));
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-19b", tier: "starter" },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          remoteExec,
          listInventoryFor: vi.fn().mockResolvedValue([liveRow])
        }
      );

      expect(result.vpsId).toBe("1800985");
      expect(pool.claimSpecific).not.toHaveBeenCalled();
      expect(pool.claim).toHaveBeenCalledWith("kvm1", "biz-pool-19b");
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("fails closed when the pre-purchase inventory read errors", async () => {
      // The inventory read is the reconciler-note refusal: if it cannot be
      // read, buying could leave two boxes. Fail the job instead of
      // degrading to a purchase.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-12", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec,
            listInventoryFor: vi.fn().mockRejectedValue(new Error("inventory db down"))
          }
        )
      ).rejects.toThrow(/refusing another VPS purchase/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("stringifies a non-Error pre-purchase inventory read failure", async () => {
      // Coverage for the String(err) arm of the inventory-lookup refusal:
      // a string rejection still fails closed with the rejection text in
      // the message.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-12b", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec,
            listInventoryFor: vi.fn().mockRejectedValue("inventory string down")
          }
        )
      ).rejects.toThrow(/inventory lookup failed \(inventory string down\)/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("fails closed when the pre-purchase latest-purchase read errors", async () => {
      // The latest-purchase read is the still-settling refusal: if it
      // cannot be read, buying could leave two boxes. Fail the job
      // instead of degrading to a purchase.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockRejectedValue(new Error("progress db down"));

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-13", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus
          }
        )
      ).rejects.toThrow(/refusing another VPS purchase/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("stringifies a non-Error pre-purchase latest-purchase read failure", async () => {
      // Coverage for the String(err) arm of the latest-purchase refusal:
      // a string rejection still fails closed with the rejection text in
      // the message.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const latestPurchaseStatus = vi.fn().mockRejectedValue("progress string down");

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-pool-13b", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            remoteExec,
            latestPurchaseStatus
          }
        )
      ).rejects.toThrow(/latest-purchase lookup failed \(progress string down\)/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("continues when post-adopt inventory bookkeeping fails", async () => {
      const pool = makePool({
        claim: vi.fn().mockResolvedValue(claimedRow),
        record: vi.fn().mockRejectedValue(new Error("record boom"))
      });
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1800985"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-6", tier: "starter" },
        { vpsProvisioner: vi.fn(), vpsAdopter, vpsPool: pool, remoteExec }
      );
      expect(result.vpsId).toBe("1800985");
    });

    it("stringifies a non-Error post-adopt bookkeeping failure", async () => {
      const pool = makePool({
        claim: vi.fn().mockResolvedValue(claimedRow),
        record: vi.fn().mockRejectedValue("record string boom")
      });
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1800985"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-6b", tier: "starter" },
        { vpsProvisioner: vi.fn(), vpsAdopter, vpsPool: pool, remoteExec }
      );
      expect(result.vpsId).toBe("1800985");
    });

    it("continues when post-purchase inventory bookkeeping fails", async () => {
      const pool = makePool({ record: vi.fn().mockRejectedValue(new Error("record boom")) });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-7", tier: "starter" },
        { vpsProvisioner, vpsAdopter: vi.fn(), vpsPool: pool, remoteExec }
      );
      expect(result.vpsId).toBe("123");
    });

    it("stringifies a non-Error post-purchase bookkeeping failure", async () => {
      const pool = makePool({ record: vi.fn().mockRejectedValue("record string boom") });
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-7b", tier: "starter" },
        { vpsProvisioner, vpsAdopter: vi.fn(), vpsPool: pool, remoteExec }
      );
      expect(result.vpsId).toBe("123");
    });

    it("runs the stale-tenant cascade after a successful adopt (admin release-to-pool flow)", async () => {
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1800985"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      await orchestrateProvisioning(
        { businessId: "biz-pool-cascade", tier: "starter" },
        { vpsProvisioner: vi.fn(), vpsAdopter, vpsPool: pool, remoteExec }
      );

      expect(cleanupStaleTenantsForVm).toHaveBeenCalledWith({
        vmId: 1800985,
        newBusinessId: "biz-pool-cascade"
      });
    });

    it("does NOT run the stale-tenant cascade on the purchase path", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      await orchestrateProvisioning(
        { businessId: "biz-pool-no-cascade", tier: "starter" },
        { vpsProvisioner, vpsAdopter: vi.fn(), vpsPool: pool, remoteExec }
      );

      expect(cleanupStaleTenantsForVm).not.toHaveBeenCalled();
    });

    it("continues the provision when the stale-tenant cascade throws (Error)", async () => {
      vi.mocked(cleanupStaleTenantsForVm).mockRejectedValueOnce(new Error("cleanup boom"));
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1800985"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-cascade-fail", tier: "starter" },
        { vpsProvisioner: vi.fn(), vpsAdopter, vpsPool: pool, remoteExec }
      );

      expect(result.vpsId).toBe("1800985");
    });

    it("stringifies a non-Error stale-tenant cascade failure and continues", async () => {
      vi.mocked(cleanupStaleTenantsForVm).mockRejectedValueOnce("cleanup string boom");
      const pool = makePool({ claim: vi.fn().mockResolvedValue(claimedRow) });
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1800985"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-cascade-nonerr", tier: "starter" },
        { vpsProvisioner: vi.fn(), vpsAdopter, vpsPool: pool, remoteExec }
      );

      expect(result.vpsId).toBe("1800985");
    });

    it("skips the pool entirely when vpsPool is null (break-glass)", async () => {
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("123"));
      const vpsAdopter = vi.fn();
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-pool-8", tier: "starter" },
        { vpsProvisioner, vpsAdopter, vpsPool: null, remoteExec }
      );

      expect(result.vpsId).toBe("123");
      expect(vpsAdopter).not.toHaveBeenCalled();
    });
  });

  describe("fail-but-charge orphan reconciliation", () => {
    function makePool(overrides: Record<string, unknown> = {}) {
      return {
        claim: vi.fn().mockResolvedValue(null),
        claimSpecific: vi.fn().mockImplementation(async (vmId: number, businessId: string) => ({
          vm_id: vmId,
          hostname: `srv${vmId}.hstgr.cloud`,
          plan: "kvm1",
          state: "assigned",
          hostinger_billing_subscription_id: "hsub-claimed",
          assigned_business_id: businessId,
          acquired_at: "2026-07-08T22:52:20Z",
          assigned_at: "2026-07-08T22:57:37Z",
          notes: null,
          updated_at: "2026-07-08T22:57:37Z",
          never_renew: false
        })),
        record: vi.fn().mockResolvedValue(undefined),
        release: vi.fn().mockResolvedValue(undefined),
        retire: vi.fn().mockResolvedValue(undefined),
        ...overrides
      };
    }
    class FakePurchaseError extends Error {
      readonly endpoint = "/api/vps/v1/virtual-machines";
      readonly status = 402;
      readonly body = { message: "Card payment could not be completed" };
      constructor() {
        super("Hostinger API HTTP 402: Card payment could not be completed");
        this.name = "HostingerApiError";
      }
    }

    const orphanRow = {
      vm_id: 1815606,
      hostname: "srv1815606.hstgr.cloud",
      plan: "kvm1",
      state: "assigned",
      hostinger_billing_subscription_id: "hsub-orphan",
      assigned_business_id: "biz-orphan-adopt",
      acquired_at: "2026-07-08T22:52:20Z",
      assigned_at: "2026-07-08T22:57:37Z",
      notes: null,
      updated_at: "2026-07-08T22:57:37Z"
    };

    it("adopts the reconciled orphan when the purchase fails-but-charges (self-heal)", async () => {
      // First claim (adopt-first, pool empty) misses; second claim (after
      // reconciliation pooled the orphan) hits.
      const pool = makePool({
        claim: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(orphanRow)
      });
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const vpsAdopter = vi.fn().mockResolvedValue({
        ...makeVpsStub("1815606"),
        hostingerBillingSubscriptionId: "hsub-orphan"
      });
      const orphanReconciler = vi
        .fn()
        .mockResolvedValue([{ vmId: 1815606, plan: "kvm1", createdAtMs: Date.now() }]);
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-orphan-adopt", tier: "starter" },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, orphanReconciler, remoteExec }
      );

      expect(result.vpsId).toBe("1815606");
      expect(orphanReconciler).toHaveBeenCalledTimes(1);
      expect(vpsAdopter).toHaveBeenCalledWith(
        expect.objectContaining({ virtualMachineId: 1815606 })
      );
      // Only ONE purchase attempt, the whole point is not buying twice.
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
    });

    it("rethrows a purchase-lock yield before the fail-but-charge branch", async () => {
      // A yield means no purchase POST ran, so no charge was made and
      // there is nothing to reconcile: the error must surface unchanged
      // so the resumable flow retries, not route through the orphan
      // reconciler as if a box had been paid for.
      const pool = makePool();
      const vpsProvisioner = vi
        .fn()
        .mockRejectedValueOnce(new HostingerPurchaseLockYieldError("biz-yield", 300_000));
      const vpsAdopter = vi.fn();
      const orphanReconciler = vi.fn().mockResolvedValue([]);
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-yield", tier: "starter" },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, orphanReconciler, remoteExec }
        )
      ).rejects.toThrow(/purchase lock/);
      expect(orphanReconciler).not.toHaveBeenCalled();
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
    });

    it("rethrows a duck-typed purchase-lock yield before the fail-but-charge branch", async () => {
      // Bugbot thread on orchestrate.ts:2382 (round 5). Same as above,
      // but the yield comes from a duplicate module instance: same name,
      // different class identity. An instanceof check misses it and the
      // error falls into the fail-but-charge branch, reconciling a box
      // that was never bought.
      const pool = makePool();
      const duckYield = new Error(
        "Hostinger purchase lock: biz-yield waited 1ms for the account-wide purchase lock and is yielding"
      );
      duckYield.name = "HostingerPurchaseLockYieldError";
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(duckYield);
      const vpsAdopter = vi.fn();
      const orphanReconciler = vi.fn().mockResolvedValue([]);
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const caught = await orchestrateProvisioning(
        { businessId: "biz-yield", tier: "starter" },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, orphanReconciler, remoteExec }
      ).catch((e: unknown) => e);
      expect((caught as Error).name).toBe("HostingerPurchaseLockYieldError");
      expect(orphanReconciler).not.toHaveBeenCalled();
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
    });

    it("rethrows the still-building error when the recovery adopt times out", async () => {
      // Coverage for the still-building rethrow in the fail-but-charge
      // recovery: the purchase charged, the reconciler found the box, but
      // the adopt's ready wait timed out, so the box is unfinished. That
      // clear message must surface, not the original purchase error.
      const pool = makePool({
        claim: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(orphanRow)
      });
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const vpsAdopter = vi
        .fn()
        .mockRejectedValue(
          new Error("adoptVps: VM 1815606 not running after 1500000ms in setup")
        );
      const orphanReconciler = vi
        .fn()
        .mockResolvedValue([{ vmId: 1815606, plan: "kvm1", createdAtMs: Date.now() }]);
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-adopt", tier: "starter" },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, orphanReconciler, remoteExec }
        )
      ).rejects.toThrow(/still building/);
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
      expect(pool.retire).not.toHaveBeenCalled();
    });

    it("rethrows the original purchase error when the reconciler finds nothing", async () => {
      // Retries until the orphan-scan budget elapses, then surfaces the 402.
      let t = 0;
      const sleep = vi.fn().mockImplementation(async (ms: number) => {
        t += ms;
      });
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi.fn().mockResolvedValue([]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-none", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            orphanReconciler,
            remoteExec: vi.fn(),
            sleep,
            now: () => t
          }
        )
      ).rejects.toThrow(/HTTP 402/);
      expect(orphanReconciler.mock.calls.length).toBeGreaterThan(1);
    });

    it("rethrows when the reconciled orphan's size does not match the requested size", async () => {
      // Wrong-size orphans stay pooled; the scan keeps looking for a size
      // match until the budget expires, then the original 402 surfaces.
      let t = 0;
      const sleep = vi.fn().mockImplementation(async (ms: number) => {
        t += ms;
      });
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      // Orphan is a kvm8; the starter provision needs kvm1, no adopt.
      const orphanReconciler = vi
        .fn()
        .mockResolvedValue([{ vmId: 999, plan: "kvm8", createdAtMs: 0 }]);
      const vpsAdopter = vi.fn();

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-mismatch", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter,
            vpsPool: pool,
            orphanReconciler,
            remoteExec: vi.fn(),
            sleep,
            now: () => t
          }
        )
      ).rejects.toThrow(/HTTP 402/);
      expect(vpsAdopter).not.toHaveBeenCalled();
    });

    it("does NOT reconcile on non-purchase-endpoint Hostinger failures", async () => {
      class FakePisError extends Error {
        readonly endpoint = "/api/vps/v1/post-install-scripts";
        readonly status = 500;
        readonly body = null;
        constructor() {
          super("Hostinger API HTTP 500");
          this.name = "HostingerApiError";
        }
      }
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePisError());
      const orphanReconciler = vi.fn();

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-wrong-endpoint", tier: "starter" },
          { vpsProvisioner, vpsAdopter: vi.fn(), vpsPool: pool, orphanReconciler, remoteExec: vi.fn() }
        )
      ).rejects.toThrow(/HTTP 500/);
      expect(orphanReconciler).not.toHaveBeenCalled();
    });

    it("does NOT reconcile on generic (non-Hostinger) purchase errors", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new Error("kapow"));
      const orphanReconciler = vi.fn();

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-generic-err", tier: "starter" },
          { vpsProvisioner, vpsAdopter: vi.fn(), vpsPool: pool, orphanReconciler, remoteExec: vi.fn() }
        )
      ).rejects.toThrow("kapow");
      expect(orphanReconciler).not.toHaveBeenCalled();
    });

    // A failure AFTER the purchase call returned (ready-poll timeout, the IPv4
    // guard, the ssh-key write) leaves the account paying for a box just as
    // surely as a 402 does. The gate used to key only on the purchase CALL
    // failing, so this whole window walked away from paid hardware.
    class FakePostChargeError extends Error {
      readonly virtualMachineId: number;
      constructor(vmId: number, detail: string) {
        super(`Provisioning failed after Hostinger created VM ${vmId}, so the charge has already landed: ${detail}`);
        this.name = "PostPurchaseProvisionError";
        this.virtualMachineId = vmId;
      }
    }

    it("reconciles a failure that happened AFTER the charge landed", async () => {
      const pool = makePool();
      const vpsProvisioner = vi
        .fn()
        .mockRejectedValueOnce(new FakePostChargeError(1936826, "VPS 1936826 not running 25 min into setup"));
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1936826,
          plan: "kvm1",
          hostingerBillingSubscriptionId: "hsub-post-charge",
          createdAtMs: Date.now()
        }
      ]);
      const vpsAdopter = vi.fn().mockResolvedValue({
        ...makeVpsStub("1936826"),
        hostingerBillingSubscriptionId: "hsub-post-charge"
      });

      const result = await orchestrateProvisioning(
        { businessId: "biz-post-charge", tier: "starter", skipPoolAdopt: true },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          orphanReconciler,
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          sleep: vi.fn().mockResolvedValue(undefined)
        }
      );

      expect(orphanReconciler).toHaveBeenCalledTimes(1);
      expect(result.vpsId).toBe("1936826");
      expect(pool.claimSpecific).toHaveBeenCalledWith(1936826, "biz-post-charge");
      // One purchase, then the paid box adopted; never a second purchase.
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
    });

    // Hostinger already told us which VM the charge bought, so the size and
    // age heuristics have nothing to infer. Here a same-size decoy sorts
    // FIRST by created-at, and the named box must still win.
    it("adopts the VM the failure named, over an older same-size orphan", async () => {
      const pool = makePool();
      const vpsProvisioner = vi
        .fn()
        .mockRejectedValueOnce(new FakePostChargeError(1936826, "ssh key write failed"));
      const orphanReconciler = vi.fn().mockResolvedValue([
        { vmId: 1800985, plan: "kvm1", hostingerBillingSubscriptionId: "hsub-decoy", createdAtMs: 1 },
        {
          vmId: 1936826,
          plan: "kvm1",
          hostingerBillingSubscriptionId: "hsub-ours",
          createdAtMs: Date.now()
        }
      ]);
      const vpsAdopter = vi.fn().mockResolvedValue({
        ...makeVpsStub("1936826"),
        hostingerBillingSubscriptionId: "hsub-ours"
      });

      await orchestrateProvisioning(
        { businessId: "biz-named", tier: "starter", skipPoolAdopt: true },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          orphanReconciler,
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          sleep: vi.fn().mockResolvedValue(undefined)
        }
      );

      expect(pool.claimSpecific).toHaveBeenCalledWith(1936826, "biz-named");
      expect(pool.claimSpecific).not.toHaveBeenCalledWith(1800985, expect.anything());
    });

    // Bugbot, High: the created-at ceiling is stamped when the failure
    // SURFACED, so after a 25-minute ready-poll it is 25 minutes wide, and a
    // concurrent business's same-size fail-but-charge sits inside it. Before
    // the named-only selection, that decoy was adopted: a box someone else had
    // just paid for, handed to this tenant.
    it("never adopts a concurrent business's box when ours never pools", async () => {
      const pool = makePool();
      const vpsProvisioner = vi
        .fn()
        .mockRejectedValueOnce(new FakePostChargeError(1936826, "not running 25 min into setup"));
      // Only the decoy ever appears; our named box never does.
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1800985,
          plan: "kvm1",
          hostingerBillingSubscriptionId: "hsub-someone-else",
          createdAtMs: Date.now()
        }
      ]);
      let t = 0;
      const sleep = vi.fn().mockImplementation(async (ms: number) => {
        t += ms;
      });

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-concurrent", tier: "starter", skipPoolAdopt: true },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            orphanReconciler,
            remoteExec: vi.fn().mockResolvedValue(okExec()),
            sleep,
            now: () => t
          }
        )
      ).rejects.toThrow(/not running 25 min into setup/);
      expect(pool.claimSpecific).not.toHaveBeenCalled();
      expect(pool.claim).not.toHaveBeenCalled();
      // And it kept WAITING for our box rather than stopping on the decoy.
      expect(orphanReconciler.mock.calls.length).toBeGreaterThan(1);
    });

    // Same setup, but our box materializes a pass later. The wait must still
    // be open for it, which it is not if a decoy can end the loop.
    it("keeps waiting past a decoy until the named box materializes", async () => {
      const pool = makePool();
      const vpsProvisioner = vi
        .fn()
        .mockRejectedValueOnce(new FakePostChargeError(1936826, "not running 25 min into setup"));
      const decoy = {
        vmId: 1800985,
        plan: "kvm1",
        hostingerBillingSubscriptionId: "hsub-someone-else",
        createdAtMs: Date.now()
      };
      const ours = {
        vmId: 1936826,
        plan: "kvm1",
        hostingerBillingSubscriptionId: "hsub-ours",
        createdAtMs: Date.now()
      };
      const orphanReconciler = vi
        .fn()
        .mockResolvedValueOnce([decoy])
        .mockResolvedValue([decoy, ours]);
      const vpsAdopter = vi.fn().mockResolvedValue({
        ...makeVpsStub("1936826"),
        hostingerBillingSubscriptionId: "hsub-ours"
      });
      let t = 0;
      const sleep = vi.fn().mockImplementation(async (ms: number) => {
        t += ms;
      });

      const result = await orchestrateProvisioning(
        { businessId: "biz-late-box", tier: "starter", skipPoolAdopt: true },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          orphanReconciler,
          remoteExec: vi.fn().mockResolvedValue(okExec()),
          sleep,
          now: () => t
        }
      );

      expect(result.vpsId).toBe("1936826");
      expect(pool.claimSpecific).toHaveBeenCalledWith(1936826, "biz-late-box");
      expect(pool.claimSpecific).not.toHaveBeenCalledWith(1800985, expect.anything());
    });

    // A named box that came back the wrong plan must not put this tenant on
    // the wrong hardware. It stays pooled as spare capacity of its real size.
    it("refuses the named box when its plan is not the size we asked for", async () => {
      const pool = makePool();
      const vpsProvisioner = vi
        .fn()
        .mockRejectedValueOnce(new FakePostChargeError(1936826, "ssh key write failed"));
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1936826,
          plan: "kvm8",
          hostingerBillingSubscriptionId: "hsub-wrong-size",
          createdAtMs: Date.now()
        }
      ]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-wrong-size", tier: "starter", skipPoolAdopt: true },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            orphanReconciler,
            remoteExec: vi.fn().mockResolvedValue(okExec()),
            sleep: vi.fn().mockResolvedValue(undefined)
          }
        )
      ).rejects.toThrow(/ssh key write failed/);
      expect(pool.claimSpecific).not.toHaveBeenCalled();
    });

    // The named box has to have been POOLED to be adoptable. A box the
    // reconciler refused (terminal `error` state, say) is not recoverable
    // here, and the original failure is what the operator must see.
    it("surfaces the original error when the named VM was not poolable", async () => {
      const pool = makePool();
      const err = new FakePostChargeError(1936826, "VM 1936826 entered terminal state=error");
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(err);
      const orphanReconciler = vi.fn().mockResolvedValue([]);
      // Drive the scan budget off an injected clock. With an instant sleep and
      // a real one, the 5-minute budget spins until the worker runs out of
      // memory instead of ending the test.
      let t = 0;
      const sleep = vi.fn().mockImplementation(async (ms: number) => {
        t += ms;
      });

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-unpoolable", tier: "starter", skipPoolAdopt: true },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            orphanReconciler,
            remoteExec: vi.fn().mockResolvedValue(okExec()),
            sleep,
            now: () => t
          }
        )
      ).rejects.toThrow(/terminal state=error/);
      expect(orphanReconciler).toHaveBeenCalled();
      expect(pool.claimSpecific).not.toHaveBeenCalled();
    });

    it("skipPoolAdopt: adopts the SPECIFIC term orphan (not an arbitrary pooled box)", async () => {
      // Change-plan term alignment must land on the term-bought box. After a
      // fail-but-charge, that box IS the reconciled orphan, claim + adopt it
      // by id rather than aborting or claiming an unrelated monthly lapser.
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi.fn().mockResolvedValue([
        {
          vmId: 1863856,
          plan: "kvm1",
          hostingerBillingSubscriptionId: "hsub-term",
          createdAtMs: Date.now()
        }
      ]);
      const vpsAdopter = vi.fn().mockResolvedValue({
        ...makeVpsStub("1863856"),
        hostingerBillingSubscriptionId: "hsub-term"
      });
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const sleep = vi.fn().mockResolvedValue(undefined);

      const result = await orchestrateProvisioning(
        { businessId: "biz-orphan-skip", tier: "starter", skipPoolAdopt: true },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, orphanReconciler, remoteExec, sleep }
      );

      expect(result.vpsId).toBe("1863856");
      expect(orphanReconciler).toHaveBeenCalledTimes(1);
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-orphan-skip");
      expect(vpsAdopter).toHaveBeenCalledWith(
        expect.objectContaining({ virtualMachineId: 1863856, freshPurchase: true })
      );
      // Must NOT use the oldest-available pool claim (could hand back a monthly box).
      expect(pool.claim).not.toHaveBeenCalled();
      expect(pool.record).toHaveBeenCalledWith(
        expect.objectContaining({
          vmId: 1863856,
          notes: expect.stringContaining("fail-but-charge term orphan")
        })
      );
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
    });

    it("skipPoolAdopt: prefers the oldest matching orphan after the purchase stamp", async () => {
      // Two concurrent same-size fail-but-charges: the earlier materialization
      // belongs to the earlier purchase.
      let t = 1_000_000;
      const sleep = vi.fn().mockResolvedValue(undefined);
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi.fn().mockResolvedValue([
        { vmId: 222, plan: "kvm1", createdAtMs: 999_000 },
        { vmId: 111, plan: "kvm1", createdAtMs: 996_000 }
      ]);
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("111"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-orphan-oldest", tier: "starter", skipPoolAdopt: true },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          orphanReconciler,
          remoteExec,
          sleep,
          now: () => t
        }
      );

      expect(result.vpsId).toBe("111");
      expect(pool.claimSpecific).toHaveBeenCalledWith(111, "biz-orphan-oldest");
    });

    it("skipPoolAdopt: retries past an unrelated older same-size orphan", async () => {
      // Bugbot: an older fail-but-charge of the same size must not end the
      // wait before THIS purchase's VM materializes.
      let t = 1_000_000;
      const sleep = vi.fn().mockImplementation(async (ms: number) => {
        t += ms;
      });
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi
        .fn()
        .mockResolvedValueOnce([
          { vmId: 111, plan: "kvm1", createdAtMs: 100_000 } // older than purchase - 5s
        ])
        .mockResolvedValueOnce([
          { vmId: 111, plan: "kvm1", createdAtMs: 100_000 },
          { vmId: 1863856, plan: "kvm1", createdAtMs: 999_000 }
        ]);
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-orphan-stale", tier: "starter", skipPoolAdopt: true },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          orphanReconciler,
          remoteExec,
          sleep,
          now: () => t
        }
      );

      expect(result.vpsId).toBe("1863856");
      expect(orphanReconciler).toHaveBeenCalledTimes(2);
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-orphan-stale");
    });

    it("skipPoolAdopt: retries the orphan scan when the first pass finds nothing", async () => {
      // Amy Laidlaw Jul 28 2026: Hostinger 402'd then materialized the VM ~58s later.
      let t = 0;
      const sleep = vi.fn().mockImplementation(async (ms: number) => {
        t += ms;
      });
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ vmId: 1863856, plan: "kvm1", createdAtMs: 30_000 }]);
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      const result = await orchestrateProvisioning(
        { businessId: "biz-orphan-retry", tier: "starter", skipPoolAdopt: true },
        {
          vpsProvisioner,
          vpsAdopter,
          vpsPool: pool,
          orphanReconciler,
          remoteExec,
          sleep,
          now: () => t
        }
      );

      expect(result.vpsId).toBe("1863856");
      expect(orphanReconciler).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalled();
    });

    it("skipPoolAdopt: rethrows when the specific orphan adopt also fails", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi
        .fn()
        .mockResolvedValue([{ vmId: 1863856, plan: "kvm1", createdAtMs: Date.now() }]);
      const vpsAdopter = vi.fn().mockRejectedValueOnce(new Error("setup 422"));
      const sleep = vi.fn().mockResolvedValue(undefined);
      // Proven bad box: the VM reached running, so retire + HTTP 402.
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-skip-fail", tier: "starter", skipPoolAdopt: true },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, orphanReconciler, remoteExec: vi.fn(), sleep, hostinger: hostinger as never }
        )
      ).rejects.toThrow(/HTTP 402/);
      expect(pool.claimSpecific).toHaveBeenCalledWith(1863856, "biz-orphan-skip-fail");
      expect(pool.retire).toHaveBeenCalledWith(1863856, expect.stringContaining("setup 422"));
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
    });

    it("skipPoolAdopt: continues when pool record fails after specific adopt", async () => {
      const pool = makePool({
        record: vi.fn().mockRejectedValueOnce(new Error("record boom"))
      });
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi
        .fn()
        .mockResolvedValue([{ vmId: 1863856, plan: "kvm1", createdAtMs: Date.now() }]);
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const sleep = vi.fn().mockResolvedValue(undefined);

      const result = await orchestrateProvisioning(
        { businessId: "biz-orphan-record-fail", tier: "starter", skipPoolAdopt: true },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, orphanReconciler, remoteExec, sleep }
      );
      expect(result.vpsId).toBe("1863856");
    });

    it("skipPoolAdopt: continues when stale-tenant cleanup fails after specific adopt", async () => {
      vi.mocked(cleanupStaleTenantsForVm).mockRejectedValueOnce(new Error("cleanup boom"));
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi
        .fn()
        .mockResolvedValue([{ vmId: 1863856, plan: "kvm1", createdAtMs: Date.now() }]);
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1863856"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const sleep = vi.fn().mockResolvedValue(undefined);

      const result = await orchestrateProvisioning(
        { businessId: "biz-orphan-cleanup-fail", tier: "starter", skipPoolAdopt: true },
        { vpsProvisioner, vpsAdopter, vpsPool: pool, orphanReconciler, remoteExec, sleep }
      );
      expect(result.vpsId).toBe("1863856");
    });

    it("skipPoolAdopt: continues when retire fails after specific adopt failure", async () => {
      const pool = makePool({
        retire: vi.fn().mockRejectedValueOnce(new Error("retire boom"))
      });
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi
        .fn()
        .mockResolvedValue([{ vmId: 1863856, plan: "kvm1", createdAtMs: Date.now() }]);
      const vpsAdopter = vi.fn().mockRejectedValueOnce(new Error("setup 422"));
      const sleep = vi.fn().mockResolvedValue(undefined);
      // Proven bad box: the VM reached running, so retire + HTTP 402.
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-retire-fail", tier: "starter", skipPoolAdopt: true },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, orphanReconciler, remoteExec: vi.fn(), sleep, hostinger: hostinger as never }
        )
      ).rejects.toThrow(/HTTP 402/);
      expect(pool.retire).toHaveBeenCalled();
    });

    it("skipPoolAdopt: rethrows when specific claim loses the race", async () => {
      const pool = makePool({
        claimSpecific: vi.fn().mockResolvedValue(null)
      });
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi
        .fn()
        .mockResolvedValue([{ vmId: 1863856, plan: "kvm1", createdAtMs: Date.now() }]);
      const sleep = vi.fn().mockResolvedValue(undefined);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-claim-race", tier: "starter", skipPoolAdopt: true },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            orphanReconciler,
            remoteExec: vi.fn(),
            sleep
          }
        )
      ).rejects.toThrow(/HTTP 402/);
      expect(pool.claimSpecific).toHaveBeenCalled();
    });

    it("skipPoolAdopt: rethrows when specific claim throws", async () => {
      const pool = makePool({
        claimSpecific: vi.fn().mockRejectedValueOnce(new Error("claim db down"))
      });
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi
        .fn()
        .mockResolvedValue([{ vmId: 1863856, plan: "kvm1", createdAtMs: Date.now() }]);
      const sleep = vi.fn().mockResolvedValue(undefined);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-claim-throw", tier: "starter", skipPoolAdopt: true },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            orphanReconciler,
            remoteExec: vi.fn(),
            sleep
          }
        )
      ).rejects.toThrow(/HTTP 402/);
    });

    it("skipPoolAdopt: stringifies non-Error failures in specific-adopt side paths", async () => {
      const sleep = vi.fn().mockResolvedValue(undefined);
      const remoteExec = vi.fn().mockResolvedValue(okExec());

      // claimSpecific throws a string
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-claim-str", tier: "starter", skipPoolAdopt: true },
          {
            vpsProvisioner: vi.fn().mockRejectedValueOnce(new FakePurchaseError()),
            vpsAdopter: vi.fn(),
            vpsPool: makePool({
              claimSpecific: vi.fn().mockRejectedValueOnce("claim string boom")
            }),
            orphanReconciler: vi
              .fn()
              .mockResolvedValue([{ vmId: 1, plan: "kvm1", createdAtMs: Date.now() }]),
            remoteExec: vi.fn(),
            sleep
          }
        )
      ).rejects.toThrow(/HTTP 402/);

      // record throws a string after successful adopt
      const poolRecord = makePool({
        record: vi.fn().mockRejectedValueOnce("record string boom")
      });
      const r1 = await orchestrateProvisioning(
        { businessId: "biz-orphan-record-str", tier: "starter", skipPoolAdopt: true },
        {
          vpsProvisioner: vi.fn().mockRejectedValueOnce(new FakePurchaseError()),
          vpsAdopter: vi.fn().mockResolvedValue(makeVpsStub("2")),
          vpsPool: poolRecord,
          orphanReconciler: vi
            .fn()
            .mockResolvedValue([{ vmId: 2, plan: "kvm1", createdAtMs: Date.now() }]),
          remoteExec,
          sleep
        }
      );
      expect(r1.vpsId).toBe("2");

      // cleanup throws a string
      vi.mocked(cleanupStaleTenantsForVm).mockRejectedValueOnce("cleanup string boom");
      const r2 = await orchestrateProvisioning(
        { businessId: "biz-orphan-cleanup-str", tier: "starter", skipPoolAdopt: true },
        {
          vpsProvisioner: vi.fn().mockRejectedValueOnce(new FakePurchaseError()),
          vpsAdopter: vi.fn().mockResolvedValue(makeVpsStub("3")),
          vpsPool: makePool(),
          orphanReconciler: vi
            .fn()
            .mockResolvedValue([{ vmId: 3, plan: "kvm1", createdAtMs: Date.now() }]),
          remoteExec,
          sleep
        }
      );
      expect(r2.vpsId).toBe("3");

      // adopt fails with string; retire also throws string
      // Proven bad box: the VM reached running, so retire + HTTP 402.
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-retire-str", tier: "starter", skipPoolAdopt: true },
          {
            vpsProvisioner: vi.fn().mockRejectedValueOnce(new FakePurchaseError()),
            vpsAdopter: vi.fn().mockRejectedValueOnce("setup string boom"),
            vpsPool: makePool({
              retire: vi.fn().mockRejectedValueOnce("retire string boom")
            }),
            orphanReconciler: vi
              .fn()
              .mockResolvedValue([{ vmId: 4, plan: "kvm1", createdAtMs: Date.now() }]),
            remoteExec: vi.fn(),
            sleep,
            hostinger: hostinger as never
          }
        )
      ).rejects.toThrow(/HTTP 402/);
    });

    // Defense in depth. Scan failures are handled inside the poll now, so the
    // outer catch only fires if the wait itself breaks. It still must not mask
    // the purchase error the operator actually needs to see.
    it("surfaces the original purchase error when the orphan wait itself breaks", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi.fn().mockResolvedValue([]);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-wait-broken", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            orphanReconciler,
            remoteExec: vi.fn(),
            sleep: async () => {
              throw new Error("timer subsystem gone");
            }
          }
        )
      ).rejects.toThrow(/HTTP 402/);
    });

    // The recovery row is bookkeeping: if writing it fails, the provision it
    // describes still succeeded and must not be turned into a failure.
    it("still returns the adopted box when recording the recovery fails", async () => {
      const pool = makePool({
        claim: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(orphanRow)
      });
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const vpsAdopter = vi.fn().mockResolvedValue(makeVpsStub("1815606"));
      const orphanReconciler = vi
        .fn()
        .mockResolvedValue([{ vmId: 1815606, plan: "kvm1", createdAtMs: Date.now() }]);
      // Fail only the recovery row, not every progress write, or the provision
      // dies at its "started" row and proves nothing.
      const realProgress = vi.mocked(recordProvisioningProgress).getMockImplementation();
      vi.mocked(recordProvisioningProgress).mockImplementation(async (params) => {
        if (params.phase === "purchase_fail_but_charge_recovered") throw new Error("logs down");
        return realProgress
          ? realProgress(params)
          : ({} as Awaited<ReturnType<typeof recordProvisioningProgress>>);
      });

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-record-fail", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter,
            vpsPool: pool,
            orphanReconciler,
            remoteExec: vi.fn().mockResolvedValue(okExec()),
            sleep: async () => undefined
          }
        )
      ).resolves.toBeDefined();
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
    });

    // A scan failure no longer ends the wait on the first throw, so an
    // always-down list API is retried a bounded number of times before the
    // original purchase error surfaces. The no-op sleep keeps that bounded
    // retry from spending its real 30s interval here.
    it("surfaces the original purchase error when the reconciler itself throws", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi.fn().mockRejectedValue(new Error("hostinger list also down"));

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-reconcile-fail", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            orphanReconciler,
            remoteExec: vi.fn(),
            sleep: async () => undefined
          }
        )
      ).rejects.toThrow(/HTTP 402/);
      // Retried, not abandoned on the first failure.
      expect(orphanReconciler).toHaveBeenCalledTimes(
        ORPHAN_RECONCILE_MAX_CONSECUTIVE_FAILURES
      );
    });

    it("stringifies a non-Error reconciler rejection and surfaces the original error", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const orphanReconciler = vi.fn().mockRejectedValue("reconcile string boom");

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-reconcile-nonerr", tier: "starter" },
          {
            vpsProvisioner,
            vpsAdopter: vi.fn(),
            vpsPool: pool,
            orphanReconciler,
            remoteExec: vi.fn(),
            sleep: async () => undefined
          }
        )
      ).rejects.toThrow(/HTTP 402/);
    });

    it("rethrows when the post-reconcile adopt also fails (orphan retired, no loop)", async () => {
      const pool = makePool({
        claim: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(orphanRow)
      });
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());
      const vpsAdopter = vi.fn().mockRejectedValueOnce(new Error("setup 422"));
      const orphanReconciler = vi
        .fn()
        .mockResolvedValue([{ vmId: 1815606, plan: "kvm1", createdAtMs: Date.now() }]);
      // Proven bad box: the VM reached running, so retire + HTTP 402.
      const hostinger = {
        getVirtualMachine: vi.fn().mockResolvedValue({ state: "running" })
      };

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-adopt-fail", tier: "starter" },
          { vpsProvisioner, vpsAdopter, vpsPool: pool, orphanReconciler, remoteExec: vi.fn(), hostinger: hostinger as never }
        )
      ).rejects.toThrow(/HTTP 402/);
      // The bad orphan was retired, and crucially NO second purchase happened.
      expect(pool.retire).toHaveBeenCalledWith(1815606, expect.stringContaining("setup 422"));
      expect(vpsProvisioner).toHaveBeenCalledTimes(1);
    });

    it("disables reconciliation entirely when orphanReconciler is null", async () => {
      const pool = makePool();
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakePurchaseError());

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-orphan-disabled", tier: "starter" },
          { vpsProvisioner, vpsAdopter: vi.fn(), vpsPool: pool, orphanReconciler: null, remoteExec: vi.fn() }
        )
      ).rejects.toThrow(/HTTP 402/);
    });
  });

  describe("failure recording", () => {
    /**
     * Regression for the production failure where `redacted07@example.com`
     * sat at "Provisioning started 5%" forever after the Hostinger API
     * returned 403 on `POST /api/vps/v1/post-install-scripts` (token missing
     * the post-install-scripts scope). The orchestrator's vpsProvisioner
     * call was unprotected, so the throw bubbled up to the webhook caller
     * and the dashboard, which polls the latest `coworker_logs` row,
     * never saw a terminal failure. The fix wraps the orchestrator body
     * in a top-level try/catch that records a `phase: "failed"` row with
     * `status: "error"` so `shouldMountProvisioningWidget` flips into its
     * terminal-failure UI.
     */
    it("records a `failed` progress row with status:error when vpsProvisioner throws", async () => {
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();

      const boom = new Error("kapow");
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(boom);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-fail-1", tier: "starter" },
          { vpsProvisioner, remoteExec: vi.fn() }
        )
      ).rejects.toThrow("kapow");

      const failed = recordMock.mock.calls
        .map((c) => c[0])
        .find((p) => p.phase === "failed");
      expect(failed).toBeDefined();
      expect(failed?.status).toBe("error");
      expect(failed?.businessId).toBe("biz-fail-1");
      expect(failed?.message).toMatch(/kapow/);
      // The first row recorded is still the `started` row at 5%, the
      // catch block doesn't suppress the upfront recording, only adds
      // a terminal `failed` row after.
      expect(recordMock.mock.calls[0][0].phase).toBe("started");
    });

    it("records a non-terminal thinking row when vpsProvisioner yields the purchase lock", async () => {
      // A yield is not a failure: another purchase holds the lock, so
      // the dashboard must keep showing the provision in progress, not
      // a terminal failure. The top-level catch writes a thinking row
      // ("Waiting for another Hostinger purchase to finish; will retry
      // automatically") and rethrows, so the job stays running and the
      // watchdog re-claims it on a later tick.
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();

      const vpsProvisioner = vi
        .fn()
        .mockRejectedValueOnce(
          new HostingerPurchaseLockYieldError("biz-yield-1", 300_000)
        );

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-yield-1", tier: "starter" },
          { vpsProvisioner, remoteExec: vi.fn() }
        )
      ).rejects.toBeInstanceOf(HostingerPurchaseLockYieldError);

      const rows = recordMock.mock.calls.map((c) => c[0]);
      expect(rows.find((p) => p.phase === "failed")).toBeUndefined();
      const waiting = rows.find((p) =>
        p.message?.includes("Waiting for another Hostinger purchase to finish")
      );
      expect(waiting).toBeDefined();
      expect(waiting?.status).toBe("thinking");
      expect(waiting?.businessId).toBe("biz-yield-1");
    });

    it("records a non-terminal thinking row for a duck-typed purchase-lock yield", async () => {
      // Bugbot thread on orchestrate.ts:1329 (round 5). Same as above,
      // but the yield comes from a duplicate module instance: same name,
      // different class identity. An instanceof check misses it and the
      // top-level catch records a terminal failed row instead of the
      // thinking row, taking the job out of the watchdog's retry set.
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();

      const duckYield = new Error(
        "Hostinger purchase lock: biz-yield-1 waited 1ms for the account-wide purchase lock and is yielding"
      );
      duckYield.name = "HostingerPurchaseLockYieldError";
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(duckYield);

      const caught = await orchestrateProvisioning(
        { businessId: "biz-yield-1", tier: "starter" },
        { vpsProvisioner, remoteExec: vi.fn() }
      ).catch((e: unknown) => e);
      expect((caught as Error).name).toBe("HostingerPurchaseLockYieldError");

      const rows = recordMock.mock.calls.map((c) => c[0]);
      expect(rows.find((p) => p.phase === "failed")).toBeUndefined();
      const waiting = rows.find((p) =>
        p.message?.includes("Waiting for another Hostinger purchase to finish")
      );
      expect(waiting).toBeDefined();
      expect(waiting?.status).toBe("thinking");
      expect(waiting?.businessId).toBe("biz-yield-1");
    });

    it("does not mask the yield when the thinking-row write itself fails", async () => {
      // Companion to the failed-row tests above, for the yield branch:
      // the first call (the upfront `started` row) succeeds, the second
      // (the catch-block thinking row) blows up. The orchestrator must
      // still surface the original yield to the caller.
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();

      recordMock.mockResolvedValueOnce({} as never);
      recordMock.mockRejectedValueOnce(new Error("supabase down"));

      const vpsProvisioner = vi
        .fn()
        .mockRejectedValueOnce(
          new HostingerPurchaseLockYieldError("biz-yield-2", 300_000)
        );

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-yield-2", tier: "starter" },
          { vpsProvisioner, remoteExec: vi.fn() }
        )
      ).rejects.toBeInstanceOf(HostingerPurchaseLockYieldError);
    });

    it("stringifies non-Error rejections from the thinking-row write", async () => {
      // Covers the `String(logErr)` half of the guard inside the
      // yield catch-block's logger.warn.
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();

      recordMock.mockResolvedValueOnce({} as never);
      recordMock.mockRejectedValueOnce("supabase string-thrown");

      const vpsProvisioner = vi
        .fn()
        .mockRejectedValueOnce(
          new HostingerPurchaseLockYieldError("biz-yield-3", 300_000)
        );

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-yield-3", tier: "starter" },
          { vpsProvisioner, remoteExec: vi.fn() }
        )
      ).rejects.toBeInstanceOf(HostingerPurchaseLockYieldError);
    });

    it("includes endpoint, status, and body in the failure message when the error is a HostingerApiError", async () => {
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();

      // We don't import HostingerApiError directly to keep this test
      // decoupled from the client module shape. The orchestrator's
      // `describeProvisioningError` checks `err.name === "HostingerApiError"`
      // duck-typed for the same reason, see the docstring there.
      class FakeHostingerApiError extends Error {
        readonly endpoint = "/api/vps/v1/post-install-scripts";
        readonly status = 403;
        readonly body = {
          message: "[VPS:2000] Unauthorized",
          correlation_id: "abc-123"
        };
        constructor() {
          super("Hostinger API HTTP 403: [VPS:2000] Unauthorized");
          this.name = "HostingerApiError";
        }
      }

      const vpsProvisioner = vi.fn().mockRejectedValueOnce(new FakeHostingerApiError());

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-fail-2", tier: "standard" },
          { vpsProvisioner, remoteExec: vi.fn() }
        )
      ).rejects.toThrow(/HTTP 403/);

      const failed = recordMock.mock.calls
        .map((c) => c[0])
        .find((p) => p.phase === "failed");
      expect(failed?.message).toContain("/api/vps/v1/post-install-scripts");
      expect(failed?.message).toContain("403");
      expect(failed?.message).toContain("[VPS:2000] Unauthorized");
    });

    it("does not mask the original error when the failure-row write itself fails", async () => {
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();

      // First call (the upfront `started` row) succeeds, second call (the
      // catch-block `failed` row) blows up. The orchestrator must still
      // surface the *original* error to the caller, losing the original
      // error to a logging-time failure is the bug we're guarding against.
      recordMock.mockResolvedValueOnce({} as never);
      recordMock.mockRejectedValueOnce(new Error("supabase down"));

      const original = new Error("the real failure");
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(original);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-fail-3", tier: "starter" },
          { vpsProvisioner, remoteExec: vi.fn() }
        )
      ).rejects.toThrow("the real failure");
    });

    it("stringifies non-Error rejections from the failure-row write", async () => {
      // Companion to the previous test: covers the `String(logErr)` half
      // of the `logErr instanceof Error ? logErr.message : String(logErr)`
      // guard inside the catch-block's logger.warn. Without this, a
      // non-Error rejection (string, number, undefined) from the
      // coworker_logs insert would fall through `instanceof Error` checks
      // upstream and could surface as `[object Object]` in logs.
      const recordMock = vi.mocked(recordProvisioningProgress);
      recordMock.mockClear();

      recordMock.mockResolvedValueOnce({} as never);
      recordMock.mockRejectedValueOnce("supabase string-thrown");

      const original = new Error("real failure 2");
      const vpsProvisioner = vi.fn().mockRejectedValueOnce(original);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-fail-4", tier: "starter" },
          { vpsProvisioner, remoteExec: vi.fn() }
        )
      ).rejects.toThrow("real failure 2");
    });
  });

  describe("provider axis (BYOS / OVH)", () => {
    it("byos enterprise: provisions via the injected provisioner and never touches the Hostinger pool", async () => {
      vi.mocked(getBusiness).mockResolvedValue({
        business_type: "real_estate",
        tier: "enterprise",
        vps_provider: "byos",
        data_residency_mode: "dual"
      } as never);
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("777"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const vpsPool = {
        claim: vi.fn(),
        claimSpecific: vi.fn(),
        record: vi.fn(),
        release: vi.fn(),
        retire: vi.fn()
      };

      const result = await orchestrateProvisioning(
        { businessId: "biz-byos-1", tier: "enterprise", ownerEmail: "o@test.com" },
        { vpsProvisioner, remoteExec, vpsPool }
      );

      expect(result.vpsId).toBe("777");
      // The vps_inventory pool is Hostinger stock: a BYOS provision must
      // neither adopt from it nor record into it.
      expect(vpsPool.claim).not.toHaveBeenCalled();
      expect(vpsPool.record).not.toHaveBeenCalled();
    });

    it("rejects a non-hostinger provider on a non-enterprise tenant (tier gate)", async () => {
      vi.mocked(getBusiness).mockResolvedValue({
        business_type: "real_estate",
        tier: "standard",
        vps_provider: "byos"
      } as never);
      const vpsProvisioner = vi.fn();

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-byos-2", tier: "standard" },
          { vpsProvisioner, remoteExec: vi.fn() }
        )
      ).rejects.toThrow(/Enterprise plan features/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("byos with residency still 'supabase' is refused before anything is purchased (compliance gate)", async () => {
      vi.mocked(getBusiness).mockResolvedValue({
        business_type: "real_estate",
        tier: "enterprise",
        vps_provider: "byos",
        data_residency_mode: "supabase"
      } as never);
      const vpsProvisioner = vi.fn();
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-byos-res", tier: "enterprise" },
          { vpsProvisioner, remoteExec: vi.fn() }
        )
      ).rejects.toThrow(/Flip data residency to 'dual' first/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("canada-region (ovh/ca) placements are also residency-gated", async () => {
      vi.mocked(getBusiness).mockResolvedValue({
        business_type: "real_estate",
        tier: "enterprise",
        vps_provider: "ovh",
        vps_region: "ca"
        // data_residency_mode missing → 'supabase'
      } as never);
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-ovh-res", tier: "enterprise" },
          { vpsProvisioner: vi.fn(), remoteExec: vi.fn() }
        )
      ).rejects.toThrow(/Canadian-region box/);
    });

    it("a HIPAA tenant on the default Hostinger fleet is refused before anything is purchased", async () => {
      // Hostinger's hosting agreement excludes HIPAA outright, so this must
      // fail closed rather than standing up a box PHI would land on.
      vi.mocked(getBusiness).mockResolvedValue({
        business_type: "real_estate",
        tier: "enterprise",
        vps_provider: "hostinger",
        data_residency_mode: "vps",
        hipaa_mode: true
      } as never);
      const vpsProvisioner = vi.fn();
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-hipaa-hostinger", tier: "enterprise" },
          { vpsProvisioner, remoteExec: vi.fn() }
        )
      ).rejects.toThrow(/no Business Associate Agreement covers/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("a HIPAA tenant on BYOS with residency still 'supabase' is refused", async () => {
      vi.mocked(getBusiness).mockResolvedValue({
        business_type: "real_estate",
        tier: "enterprise",
        vps_provider: "byos",
        data_residency_mode: "supabase",
        hipaa_mode: true
      } as never);
      const vpsProvisioner = vi.fn();
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-hipaa-res", tier: "enterprise" },
          { vpsProvisioner, remoteExec: vi.fn() }
        )
      ).rejects.toThrow(/Flip data residency to 'dual' first/);
      expect(vpsProvisioner).not.toHaveBeenCalled();
    });

    it("a valid HIPAA placement passes the gate and fails only for the missing provisioner", async () => {
      vi.mocked(getBusiness).mockResolvedValue({
        business_type: "real_estate",
        tier: "enterprise",
        vps_provider: "byos",
        data_residency_mode: "dual",
        hipaa_mode: true
      } as never);
      // Proves the gate is not over-refusing: an eligible placement with
      // residency on gets PAST both compliance checks and dies later for the
      // unrelated missing-provisioner reason.
      await expect(
        orchestrateProvisioning(
          { businessId: "biz-hipaa-byos", tier: "enterprise" },
          { remoteExec: vi.fn(), vpsPool: null }
        )
      ).rejects.toThrow(/No default VPS provisioner for provider 'byos'/);
    });

    it("byos without an injected provisioner fails loudly instead of buying a Hostinger box", async () => {
      vi.mocked(getBusiness).mockResolvedValue({
        business_type: "real_estate",
        tier: "enterprise",
        vps_provider: "byos",
        data_residency_mode: "dual"
      } as never);

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-byos-3", tier: "enterprise" },
          { remoteExec: vi.fn(), vpsPool: null }
        )
      ).rejects.toThrow(/No default VPS provisioner for provider 'byos'.*SSH-handover/);
    });

    it("ovh without an injected provisioner routes to the lazy OVH default (env-gated)", async () => {
      vi.mocked(getBusiness).mockResolvedValue({
        business_type: "real_estate",
        tier: "enterprise",
        vps_provider: "ovh"
      } as never);
      // No OVH_* env in the test process: the lazy default constructs the
      // client on first call and fails THIS provision loudly with the
      // missing-env message (instead of silently buying a Hostinger box).
      delete process.env.OVH_APP_KEY;
      delete process.env.OVH_APP_SECRET;
      delete process.env.OVH_CONSUMER_KEY;

      await expect(
        orchestrateProvisioning(
          { businessId: "biz-ovh-1", tier: "enterprise" },
          { remoteExec: vi.fn(), vpsPool: null }
        )
      ).rejects.toThrow(/OVH client requires OVH_APP_KEY/);
    });

    it("ovh with an injected provisioner provisions without touching the Hostinger pool", async () => {
      vi.mocked(getBusiness).mockResolvedValue({
        business_type: "real_estate",
        tier: "enterprise",
        vps_provider: "ovh"
      } as never);
      const vpsProvisioner = vi.fn().mockResolvedValue(makeVpsStub("888"));
      const remoteExec = vi.fn().mockResolvedValue(okExec());
      const vpsPool = {
        claim: vi.fn(),
        claimSpecific: vi.fn(),
        record: vi.fn(),
        release: vi.fn(),
        retire: vi.fn()
      };

      const result = await orchestrateProvisioning(
        { businessId: "biz-ovh-2", tier: "enterprise", ownerEmail: "o@test.com" },
        { vpsProvisioner, remoteExec, vpsPool }
      );
      expect(result.vpsId).toBe("888");
      expect(vpsPool.claim).not.toHaveBeenCalled();
      expect(vpsPool.record).not.toHaveBeenCalled();
    });
  });
});

describe("formatHostingerErrorBody", () => {
  // The raw body is where the cause actually lives: a status alone does not
  // tell you WHICH field Hostinger rejected. It used to be captured by
  // describeProvisioningError and then dropped, surviving only in a
  // console-only logger call, which is why the Jul 29 KYP fail-but-charge has
  // no queryable record of whether it was a 402, a 422, or our own timeout.
  it("renders the body so the cause lands in a queryable log", () => {
    expect(formatHostingerErrorBody({ errors: { hostname: ["bad FQDN"] } })).toBe(
      '{"errors":{"hostname":["bad FQDN"]}}'
    );
    expect(formatHostingerErrorBody("plain text body")).toBe("plain text body");
  });

  it("returns null for bodies that carry nothing", () => {
    expect(formatHostingerErrorBody(null)).toBeNull();
    expect(formatHostingerErrorBody(undefined)).toBeNull();
    expect(formatHostingerErrorBody({})).toBeNull();
    expect(formatHostingerErrorBody("")).toBeNull();
  });

  // provisioning_jobs.last_error truncates at 1000 chars, so this has to stay
  // small enough to leave room for the message itself.
  it("bounds a long body", () => {
    const rendered = formatHostingerErrorBody({ msg: "x".repeat(5000) });
    expect(rendered).not.toBeNull();
    expect(rendered!.length).toBe(303);
    expect(rendered!.endsWith("...")).toBe(true);
  });

  // A circular body must not take down the error path that is reporting a
  // different failure.
  it("returns null rather than throwing on an unserializable body", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(formatHostingerErrorBody(circular)).toBeNull();
  });
});

describe("formatFailButChargeRecoveryMessage", () => {
  it("names the endpoint, the adopted box, and the raw cause", () => {
    expect(
      formatFailButChargeRecoveryMessage(
        {
          message: "Hostinger API HTTP 402: Card payment could not be completed",
          endpoint: "/api/vps/v1/virtual-machines",
          status: 402,
          body: { message: "declined" }
        },
        1869876
      )
    ).toBe(
      "Hostinger /api/vps/v1/virtual-machines → HTTP 402 failed but the box was created " +
        "and charged anyway; adopted VM 1869876 instead of buying another. " +
        '(Hostinger API HTTP 402: Card payment could not be completed) body={"message":"declined"}'
    );
  });

  // A client-side abort has no endpoint/status pair, and that case is the one
  // we most want on the record: it means WE gave up on a purchase that may
  // well have succeeded.
  it("falls back to a generic label when there is no endpoint or status", () => {
    expect(formatFailButChargeRecoveryMessage({ message: "timed out after 30000ms" }, "1869876")).toBe(
      "Hostinger purchase failed but the box was created and charged anyway; " +
        "adopted VM 1869876 instead of buying another. (timed out after 30000ms)"
    );
  });
});
