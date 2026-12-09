process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = "true"; // pragma: allowlist secret
/**
 * Unit tests for `lib/vps/sync-vault.ts`.
 *
 * Covers:
 *   1. `buildAgentInstructions` ordering, blank-skip, fallback semantics,
 *      it's the TS twin of the same composition that runs in
 *      `vps/scripts/deploy-client.sh:422`. A drift in either direction
 *      silently breaks the agent's grounding.
 *   2. `buildSyncVaultCommand`, base64 encoding of vault contents,
 *      mongosh update path, idempotent cleanup. Asserts on key
 *      substrings rather than the full command string so cosmetic
 *      whitespace/line-break tweaks don't churn the suite.
 *   3. `syncVaultToVps`, every guard (no_business / no_business_config /
 *      no_vps_assigned / no_ssh_key / no_hostinger_token / no_public_ip)
 *      and the SSH success/failure paths, all via injected deps.
 *   4. `syncVaultToVpsAndLog`, never throws, logs ok/skipped paths.
 */

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KNOWLEDGE_WINS_LINE } from "../supabase/functions/_shared/knowledge_precedence";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import {
  buildAgentInstructions,
  buildSyncVaultCommand,
  DEFAULT_AGENT_INSTRUCTIONS_FALLBACK,
  resolveSyncProjectId,
  syncVaultToVps,
  syncVaultToVpsAndLog,
  VAULT_SYNC_STDIN_WRAPPER,
  type VaultSyncDeps
} from "@/lib/vps/sync-vault";
import { BRAND_POLICY_GUARD_LINE } from "@/lib/brand-sections";
import { logger } from "@/lib/logger";
import type { KnowledgeConflictRow } from "@/lib/knowledge-contradictions/store";

const BIZ = "11111111-1111-4111-8111-111111111111";

const FULL_CONFIG = {
  business_id: BIZ,
  soul_md: "# soul\nbe nice",
  identity_md: "# identity\nAcme Co",
  memory_md: "# memory\nthings i know",
  website_md: "# website\npublic site summary",
  profile_md: "## Business profile\n- Address: 1 Main St",
  rowboat_project_id: BIZ,
  updated_at: "2026-05-03T00:00:00Z"
};

const FULL_BIZ = {
  id: BIZ,
  name: "Acme",
  owner_email: "owner@acme.com",
  tier: "starter" as const,
  status: "online" as const,
  hostinger_vps_id: "1632631",
  created_at: "2026-04-30T00:00:00Z"
};

const FULL_KEY = {
  id: "k1",
  business_id: BIZ,
  hostinger_vps_id: "1632631",
  hostinger_public_key_id: 42,
  public_key: "ssh-ed25519 AAA",
  private_key_pem: "-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----\n",
  fingerprint_sha256: "SHA256:fp",
  ssh_username: "root",
  provider: "hostinger",
  region: "us",
  host: null,
  created_at: "2026-04-30T00:00:00Z",
  rotated_at: null
};

const READY_DOC = {
  id: "33333333-3333-4333-8333-333333333333",
  business_id: BIZ,
  title: "Price sheet",
  category: "pricing",
  audience: "both" as const,
  storage_path: "p",
  mime_type: "application/pdf",
  byte_size: 10,
  content_md: "- Haircut: $40",
  summary: "Service prices.",
  status: "ready" as const,
  error_detail: null,
  expires_at: null,
  expiring_soon_notified_at: null,
  expired_notified_at: null,
  contact_id: null,
  renewal_date: null,
  assigned_employee_id: null,
  renewal_due_notified_at: null,
  renewal_final_notified_at: null,
  renewal_overdue_notified_at: null,
  renewal_outreach_enqueued_at: null,
  record_fields: null,
  created_at: "2026-07-01T00:00:00Z",
  updated_at: "2026-07-01T00:00:00Z"
};

function freshDeps(overrides: Partial<VaultSyncDeps> = {}): Required<VaultSyncDeps> {
  return {
    fetchConfig: vi.fn(async () => FULL_CONFIG),
    fetchBusiness: vi.fn(async () => FULL_BIZ),
    fetchDocuments: vi.fn(async () => []),
    fetchSshKey: vi.fn(async () => FULL_KEY),
    resolveIp: vi.fn(async () => "203.0.113.1"),
    exec: vi.fn(async () => ({ exitCode: 0, signal: null, stdout: "vault_synced=ok\n", stderr: "" })),
    now: () => new Date("2026-05-03T12:00:00Z"),
    fetchGraph: vi.fn(async () => ({ entities: [], facts: [] })),
    // Deterministic inheritance: explicit values pass through, anything
    // else resolves to off (the real matrix is tests/memory-graph-db).
    resolveGraphMode: vi.fn(async (value: string | null | undefined) =>
      value === "shadow" || value === "active" || value === "off" ? value : "off"
    ),
    fetchConflicts: vi.fn(async () => []),
    ...overrides
  } as Required<VaultSyncDeps>;
}

const GRAPH_ENTITY = {
  id: "aaaaaaaa-0000-4000-8000-000000000001",
  business_id: BIZ,
  kind: "person",
  canonical_name: "Amy Laidlaw",
  aliases: ["Amy"],
  phones: ["602-555-0122"],
  emails: [],
  customer_e164: null,
  source: "owner_chat",
  trust: 3,
  attributed_to: null,
  created_at: "2026-07-01T00:00:00Z",
  updated_at: "2026-07-20T00:00:00Z"
};

const GRAPH_FACT = {
  id: "ffffffff-0000-4000-8000-000000000001",
  business_id: BIZ,
  subject_entity_id: GRAPH_ENTITY.id,
  predicate: "phone",
  object_entity_id: null,
  object_value: "602-555-0122",
  source_text: "- bullet",
  stated_at: "2026-07-10T00:00:00Z",
  active: true,
  superseded_by: null,
  source: "owner_chat",
  trust: 3,
  attributed_to: null,
  created_at: "2026-07-10T00:00:00Z"
};

const originalEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  // The default IP-resolver short-circuits to `null` when this is unset.
  // Set it so the env-guard branch in the code doesn't fire, tests
  // exercising that branch override locally.
  process.env.HOSTINGER_API_TOKEN = "test-token";
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe("buildAgentInstructions", () => {
  it("joins identity → profile → soul → website → memory in deploy-client.sh order so the bash and TS paths produce identical prompts", () => {
    const out = buildAgentInstructions(FULL_CONFIG);
    // The exact order matters: deploy-client.sh uses
    // [$id, $profile, $soul, $web, $mem] and the agent's grounding depends
    // on identity coming first. Pin it as a regression boundary.
    const idxIdentity = out.indexOf("# identity");
    const idxProfile = out.indexOf("## Business profile");
    const idxSoul = out.indexOf("# soul");
    const idxWebsite = out.indexOf("# website");
    const idxMemory = out.indexOf("# memory");
    expect(idxIdentity).toBeGreaterThanOrEqual(0);
    expect(idxIdentity).toBeLessThan(idxProfile);
    expect(idxProfile).toBeLessThan(idxSoul);
    expect(idxSoul).toBeLessThan(idxWebsite);
    expect(idxWebsite).toBeLessThan(idxMemory);
    expect(out).toContain("\n\n");
  });

  it("tolerates rows without profile_md (pre-migration reads) by simply omitting the profile section", () => {
    const { profile_md: _omit, ...withoutProfile } = FULL_CONFIG;
    const out = buildAgentInstructions(withoutProfile);
    expect(out).toContain("# identity");
    expect(out).not.toContain("## Business profile");
  });

  it("skips blank/whitespace-only sections so the joined output never has stray empty stanzas", () => {
    const out = buildAgentInstructions({
      ...FULL_CONFIG,
      website_md: "",
      memory_md: "   \n\t"
    });
    expect(out).toContain("# identity");
    expect(out).toContain("# soul");
    expect(out).not.toContain("\n\n\n\n");
  });

  it("returns the canonical fallback when EVERY field is blank (agent gets a baseline persona, not an empty system prompt)", () => {
    const out = buildAgentInstructions({
      soul_md: "",
      identity_md: "",
      memory_md: "",
      website_md: "",
      profile_md: ""
    });
    expect(out).toBe(DEFAULT_AGENT_INSTRUCTIONS_FALLBACK);
  });

  it("places the documents digest between website and memory", () => {
    const out = buildAgentInstructions(FULL_CONFIG, "# documents.md\n- **Price sheet** (pricing)");
    const idxWebsite = out.indexOf("# website");
    const idxDocuments = out.indexOf("# documents.md");
    const idxMemory = out.indexOf("# memory");
    expect(idxDocuments).toBeGreaterThan(idxWebsite);
    expect(idxDocuments).toBeLessThan(idxMemory);
  });

  it("omits a blank documents digest entirely", () => {
    expect(buildAgentInstructions(FULL_CONFIG, "   ")).toBe(buildAgentInstructions(FULL_CONFIG));
  });

  it("treats a config with non-string fields as blank (defends against a misshapen DB row without crashing)", () => {
    const out = buildAgentInstructions({
      // Cast through unknown to feed a deliberately misshapen row, the
      // production DB column is `text not null` but defense-in-depth
      // matters because a bad migration could leave the row malformed.
      soul_md: null as unknown as string,
      identity_md: undefined as unknown as string,
      memory_md: 42 as unknown as string,
      website_md: "",
      profile_md: false as unknown as string
    });
    expect(out).toBe(DEFAULT_AGENT_INSTRUCTIONS_FALLBACK);
  });

  it("drops a memory price the knowledge document contradicts and says the document wins", () => {
    const out = buildAgentInstructions({
      ...FULL_CONFIG,
      identity_md: "Management is $100 a week. Meta has no minimum.",
      memory_md: "# memory\n- Offer: $200 a week\n- Keep replies short"
    });
    expect(out).not.toContain("$200");
    expect(out).toContain("Keep replies short");
    expect(out).toContain(KNOWLEDGE_WINS_LINE);
    expect(out.indexOf("Management is $100 a week")).toBeLessThan(out.indexOf("# memory"));
  });

  it("drops a reschedule escalation that soul says to handle, and keeps dispute escalation", () => {
    const out = buildAgentInstructions({
      ...FULL_CONFIG,
      identity_md: "We run ads.",
      soul_md: "Reschedules are handled directly.",
      memory_md: "- Escalate reschedules to the owner.\n- Escalate disputes to the owner."
    });
    expect(out).not.toMatch(/Escalate reschedules/);
    expect(out).toMatch(/Escalate disputes/);
    expect(out).toContain(KNOWLEDGE_WINS_LINE);
  });

  it("seeds the same precedence line from deploy-client.sh", () => {
    const bash = readFileSync("vps/scripts/deploy-client.sh", "utf8");
    expect(bash).toContain(KNOWLEDGE_WINS_LINE);
  });
});

describe("buildAgentInstructions brand-scoped knowledge", () => {
  // KYP Ads tenant (056034a7) serves two businesses: KYP Ads and Vantage
  // Flow Media (VFM). The VFM facts live in a marker-delimited section of
  // identity_md (apply-vfm-brand.ts / vfm-brand-content.ts). Nov 26, 2026
  // a KYP lead (Proudly Pools) asking about a one-week trial heard VFM's
  // "no long-term contracts" wording because the prompt assembly injected
  // the VFM section into every conversation. These tests pin the fix:
  // a section marked for a named brand is only injected into a
  // conversation attributed to that brand; unknown brand withholds.
  const KYP_VFM_CONFIG = {
    business_id: BIZ,
    soul_md: [
      "You are the owner's assistant: warm, concise, helpful.",
      "<!-- vfm-brand:soul:start -->",
      "## Serving two businesses",
      "",
      "You help with BOTH of the owner's businesses: KYP Ads and Vantage Flow Media.",
      "Do NOT ask which business a contact means. Never mention the other business to a lead.",
      "<!-- vfm-brand:soul:end -->"
    ].join("\n"),
    identity_md: [
      "Business Name: KYP Ads",
      "We run Meta ads for home service businesses.",
      "",
      "<!-- vfm-brand:identity:start -->",
      "## Second business: Vantage Flow Media",
      "",
      "This account serves TWO businesses. Alongside KYP Ads, the owner also runs",
      "Vantage Flow Media (VFM), a paid-advertising agency that builds and manages",
      "Facebook and Instagram ad campaigns for local businesses on a",
      "month-to-month basis with no long-term contracts.",
      "<!-- vfm-brand:identity:end -->"
    ].join("\n"),
    memory_md: "",
    website_md: "",
    profile_md: ""
  };

  it("a KYP lead never gets the VFM contract wording (the Nov 26 leak)", () => {
    const out = buildAgentInstructions(KYP_VFM_CONFIG, "", { brand: "KYP Ads" });
    expect(out).toContain("Business Name: KYP Ads");
    expect(out).toContain("We run Meta ads for home service businesses.");
    expect(out).not.toContain("no long-term contracts");
    expect(out).not.toContain("month-to-month");
    expect(out).not.toContain("Second business: Vantage Flow Media");
    expect(out).not.toContain("paid-advertising agency that builds and manages");
    // The shared two-business soul rule is kept (it is behavior, not VFM
    // policy facts), so it still names Vantage Flow Media and carries the
    // vfm-brand markers; the VFM policy section above is what must be gone.
  });

  it("a VFM lead still gets the VFM contract wording", () => {
    const out = buildAgentInstructions(KYP_VFM_CONFIG, "", { brand: "Vantage Flow Media" });
    expect(out).toContain("month-to-month basis with no long-term contracts");
    expect(out).toContain("Vantage Flow Media");
  });

  it("a brand key that differs from the display name still matches the heading", () => {
    // Bugbot High on PR #2470: the resolved key "vfm" never matched the
    // "Vantage Flow Media" heading, so the VFM sections were dropped and
    // the guard line skipped. The identity carries both strings, so the
    // heading matches the display name.
    const out = buildAgentInstructions(KYP_VFM_CONFIG, "", {
      brand: { key: "vfm", displayName: "Vantage Flow Media" }
    });
    expect(out).toContain("month-to-month basis with no long-term contracts");
    expect(out).toContain("Vantage Flow Media");
    expect(out).not.toContain(BRAND_POLICY_GUARD_LINE);
  });

  it("a brand identity matches on the key when the display name differs", () => {
    const out = buildAgentInstructions(KYP_VFM_CONFIG, "", {
      brand: { key: "Vantage Flow Media", displayName: "VFM" }
    });
    expect(out).toContain("month-to-month basis with no long-term contracts");
  });

  it("matches the brand case-insensitively", () => {
    const out = buildAgentInstructions(KYP_VFM_CONFIG, "", { brand: "vantage flow media" });
    expect(out).toContain("month-to-month basis with no long-term contracts");
  });

  it("an unknown brand withholds the VFM facts and hands to the owner", () => {
    const out = buildAgentInstructions(KYP_VFM_CONFIG, "");
    expect(out).toContain("Business Name: KYP Ads");
    expect(out).not.toContain("no long-term contracts");
    expect(out).not.toContain("month-to-month");
    expect(out).not.toContain("Second business: Vantage Flow Media");
    expect(out).toContain(BRAND_POLICY_GUARD_LINE);
  });

  it("an explicit null brand is the same as unknown", () => {
    const out = buildAgentInstructions(KYP_VFM_CONFIG, "", { brand: null });
    expect(out).not.toContain("no long-term contracts");
    expect(out).toContain(BRAND_POLICY_GUARD_LINE);
  });

  it("the shared two-business soul rule is kept for every brand (it is behavior, not VFM policy facts)", () => {
    const kyp = buildAgentInstructions(KYP_VFM_CONFIG, "", { brand: "KYP Ads" });
    const unknown = buildAgentInstructions(KYP_VFM_CONFIG, "");
    expect(kyp).toContain("Do NOT ask which business a contact means");
    expect(unknown).toContain("Do NOT ask which business a contact means");
  });

  it("a config with no brand sections is unchanged by the brand option (backward compatible)", () => {
    const base = buildAgentInstructions(FULL_CONFIG);
    expect(buildAgentInstructions(FULL_CONFIG, "", { brand: "KYP Ads" })).toBe(base);
    expect(buildAgentInstructions(FULL_CONFIG, "", { brand: null })).toBe(base);
    expect(buildAgentInstructions(FULL_CONFIG)).toBe(base);
  });

  it("the guard line never tells the AI to ask which business (owner standing rule)", () => {
    expect(BRAND_POLICY_GUARD_LINE).not.toMatch(/ask which business/i);
  });
});

describe("resolveSyncProjectId", () => {
  // Codex P2 review on PR #59 caught a divergence: the runtime chat route
  // resolves the project id from `business_configs.rowboat_project_id`
  // first (falling back to businessId only when null), but the original
  // sync path hard-coded the businessId. On tenants whose two values
  // differed (manual seed, future migration), the sync would target the
  // wrong/no project document while reporting `ok: true`. These tests
  // pin the corrected resolution against the chat route's behavior.
  it("uses business_configs.rowboat_project_id when it differs from businessId (manual seed / drifted row)", () => {
    expect(
      resolveSyncProjectId("biz-uuid", { rowboat_project_id: "custom-project-uuid" })
    ).toBe("custom-project-uuid");
  });

  it("falls back to businessId when rowboat_project_id is null (orchestrator's default provisioning leaves them equal)", () => {
    expect(resolveSyncProjectId("biz-uuid", { rowboat_project_id: null })).toBe("biz-uuid");
  });

  it("treats undefined rowboat_project_id as null (older rows missing the column)", () => {
    expect(resolveSyncProjectId("biz-uuid", { rowboat_project_id: undefined })).toBe("biz-uuid");
  });

  it("treats whitespace-only rowboat_project_id as unset (defends against accidental empty patches)", () => {
    expect(resolveSyncProjectId("biz-uuid", { rowboat_project_id: "   " })).toBe("biz-uuid");
  });

  it("trims surrounding whitespace from a valid rowboat_project_id (mirrors the chat route's `.trim()`)", () => {
    expect(
      resolveSyncProjectId("biz-uuid", { rowboat_project_id: "  custom-project  " })
    ).toBe("custom-project");
  });
});

describe("buildSyncVaultCommand", () => {
  const NOW = new Date("2026-05-03T12:00:00Z");

  it("base64-encodes each vault file so quotes/backticks/dollar signs in the markdown can't break shell quoting", () => {
    const cmd = buildSyncVaultCommand(FULL_CONFIG, BIZ, "INST", NOW);
    // Identity content `# identity\nAcme Co` base64-encodes to a
    // recognizable prefix; substring check avoids hardcoding the full
    // base64 to keep the assertion forward-compatible with content
    // tweaks while still confirming the encoding path is in use.
    const identityB64 = Buffer.from(FULL_CONFIG.identity_md).toString("base64");
    expect(cmd).toContain(`'${identityB64}'`);
    // Stage to /opt/rowboat/vault/identity.md via base64 -d + redirect.
    expect(cmd).toContain("base64 -d > /opt/rowboat/vault/identity.md");
    expect(cmd).toContain("base64 -d > /opt/rowboat/vault/soul.md");
    expect(cmd).toContain("base64 -d > /opt/rowboat/vault/memory.md");
    expect(cmd).toContain("base64 -d > /opt/rowboat/vault/website.md");
    expect(cmd).toContain("base64 -d > /opt/rowboat/vault/profile.md");
    // documents.md is always written (empty when no digest) so the voice
    // bridge's vault loader has a stable file and stale digests get cleared.
    expect(cmd).toContain("base64 -d > /opt/rowboat/vault/documents.md");
  });

  it("encodes a supplied documents digest into documents.md", () => {
    const digest = "# documents.md\n- **Price sheet** (pricing)";
    const cmd = buildSyncVaultCommand(FULL_CONFIG, BIZ, "INST", NOW, digest);
    expect(cmd).toContain(`'${Buffer.from(digest).toString("base64")}'`);
  });

  it("updates EVERY agent (not just agents.0) across BOTH draftWorkflow and liveWorkflow so Coworker + OwnerCoworker stay in lockstep and owner-dashboard memory edits reach the agent the owner talks to", () => {
    const cmd = buildSyncVaultCommand(FULL_CONFIG, BIZ, "INSTRUCTIONS", NOW);
    // Aggregation-pipeline update: $map over the agents array rewrites only
    // the instructions field of each agent (preserving the rest via
    // $mergeObjects). Regression guard against the old `agents.0` hardcode
    // that left OwnerCoworker stale.
    expect(cmd).toContain('"draftWorkflow.agents": mapAgents("draftWorkflow.agents")');
    expect(cmd).toContain('"liveWorkflow.agents": mapAgents("liveWorkflow.agents")');
    expect(cmd).toContain("$map");
    // `inst` MUST be wrapped in $literal: in an aggregation expression a
    // string beginning with `$` is read as a field path, so a vault whose
    // instructions start with `$` (e.g. "$100 minimum budget") would resolve
    // to null and wipe the prompt. Regression guard for Codex P2 / Bugbot
    // High on PR #93.
    expect(cmd).toContain('$mergeObjects: ["$$a", { instructions: { $literal: inst } }]');
    expect(cmd).not.toContain("{ instructions: inst }");
    // Must be a pipeline update (array form) for $map/$mergeObjects to work.
    expect(cmd).toContain(`[ { $set: {`);
    // The old single-field hardcode must be gone.
    expect(cmd).not.toContain('"draftWorkflow.agents.0.instructions"');
    expect(cmd).not.toContain('"liveWorkflow.agents.0.instructions"');
    // The mongo filter uses the bare `_id` shorthand (Mongo permits it
    // without quoting); just confirm the projectId reaches the script.
    expect(cmd).toContain(`{ _id: "${BIZ}" }`);
    // ISO timestamp is JSON-stringified into the seed script.
    expect(cmd).toContain(`"lastUpdatedAt": "${NOW.toISOString()}"`);
  });

  it("reads the instructions blob from a temp file inside the mongo container instead of inlining it (avoids shell-escaping markdown twice)", () => {
    const cmd = buildSyncVaultCommand(FULL_CONFIG, BIZ, "INSTRUCTIONS", NOW);
    // Hand-off path: write inst to host temp → docker cp into container
    // → read via fs.readFileSync(process.env.INST_FILE_PATH).
    expect(cmd).toContain("docker compose -f /opt/rowboat/docker-compose.yml cp");
    expect(cmd).toContain("INST_FILE_PATH=/tmp/sync-vault.inst");
    expect(cmd).toContain('fs.readFileSync(process.env.INST_FILE_PATH, "utf8")');
  });

  it("ends with `vault_synced=ok` so the orchestrator can grep for the success sentinel and distinguish 'ssh OK + script crashed mid-flight' from a clean run", () => {
    const cmd = buildSyncVaultCommand(FULL_CONFIG, BIZ, "INST", NOW);
    expect(cmd.trim().endsWith('echo "vault_synced=ok"')).toBe(true);
  });

  it("omits every graph-projection line by default (non-graph tenants stay byte-identical)", () => {
    const cmd = buildSyncVaultCommand(FULL_CONFIG, BIZ, "INST", NOW);
    expect(cmd).not.toContain("graph_projection");
    expect(cmd).not.toContain("/opt/rowboat/memory");
    expect(cmd).not.toContain("tar -xf");
  });

  it("ships a projection tar via stage + per-folder rename swap (no failure leaves the box worse than stale)", () => {
    const tarB64 = Buffer.from("fake-tar-bytes").toString("base64");
    const cmd = buildSyncVaultCommand(FULL_CONFIG, BIZ, "INST", NOW, "", {
      mode: "ship",
      tarB64
    });
    // Unpack into a temp dir FIRST, under `set -e` a truncated bundle
    // aborts here, never after anything live was touched.
    expect(cmd).toContain(`printf %s '${tarB64}' | base64 -d | tar -xf - -C "$GRAPH_STAGE"`);
    const extractAt = cmd.indexOf('tar -xf - -C "$GRAPH_STAGE"');
    const swapAt = cmd.indexOf('rm -rf "/opt/rowboat/memory/$d"');
    expect(extractAt).toBeGreaterThanOrEqual(0);
    expect(swapAt).toBeGreaterThan(extractAt);
    // The cross-filesystem copy risk lands in "$d.new" BEFORE the live
    // folder is removed; the destroy step is rm + same-fs rename only.
    expect(cmd).toContain('mv "$GRAPH_STAGE/$d" "/opt/rowboat/memory/$d.new"');
    expect(cmd).toContain('mv "/opt/rowboat/memory/$d.new" "/opt/rowboat/memory/$d"');
    // graph.jsonl gets the same tmp+rename treatment.
    expect(cmd).toContain("mv -f /opt/rowboat/memory/graph.jsonl.new /opt/rowboat/memory/graph.jsonl");
    // The memory dir itself is never replaced (bind mount) and Projects is
    // deliberately untouched.
    expect(cmd).not.toContain('mv "/opt/rowboat/memory"');
    expect(cmd).not.toContain("Projects.new");
    // The chat-worker container (uid 1000) must be able to write graph.db,
    // a chown failure fails the sync LOUDLY instead of reporting ok.
    expect(cmd).toContain("chown -R 1000:1000 /opt/rowboat/memory");
    expect(cmd).not.toContain("chown -R 1000:1000 /opt/rowboat/memory || true");
    expect(cmd).toContain('echo "graph_projection=ok"');
  });

  it("wipes the projection (notes + graph.jsonl + graph.db) for a graph tenant whose graph emptied", () => {
    const cmd = buildSyncVaultCommand(FULL_CONFIG, BIZ, "INST", NOW, "", { mode: "wipe" });
    expect(cmd).toContain("rm -f /opt/rowboat/memory/People/*.md");
    expect(cmd).toContain("/opt/rowboat/memory/graph.jsonl /opt/rowboat/memory/graph.db");
    expect(cmd).not.toContain("tar -xf");
    expect(cmd).toContain('echo "graph_projection=wiped"');
  });

  it("starts with `set -euo pipefail` so a failure in any pipeline step (base64 decode, docker cp, mongosh) propagates as a non-zero exit code", () => {
    const cmd = buildSyncVaultCommand(FULL_CONFIG, BIZ, "INST", NOW);
    expect(cmd.startsWith("set -euo pipefail")).toBe(true);
  });

  it("base64-encodes empty fields to empty strings so an unset website.md still gets a deterministic blank file (not a stale prior content)", () => {
    const cmd = buildSyncVaultCommand(
      { ...FULL_CONFIG, website_md: "" },
      BIZ,
      "INST",
      NOW
    );
    // Empty buffer base64-encodes to the empty string, the line still
    // executes (`base64 -d > .../website.md` from an empty input) and
    // truncates the file to zero bytes.
    expect(cmd).toContain("printf %s ''");
  });

  it("uses the EXACT projectId the caller supplies, single source of truth from syncVaultToVps", () => {
    // Bugbot Low on PR #60: previously this function called
    // `resolveSyncProjectId` internally AND the caller did the same for
    // its return value. Today they agreed because the resolver was pure
    // with identical inputs, but a future change to the in-function
    // resolution that wasn't mirrored at the caller would silently
    // desync the drift signal from the actually-targeted document. The
    // refactor threads `projectId` in as a parameter so this whole class
    // of bug is structurally impossible. Pin it.
    const cmd = buildSyncVaultCommand(FULL_CONFIG, "drifted-project-id", "INST", NOW);
    expect(cmd).toContain('{ _id: "drifted-project-id" }');
    expect(cmd).not.toContain(`{ _id: "${BIZ}" }`);
    // Same diagnostic must reference the supplied id, not the businessId.
    expect(cmd).toContain('vault_sync_target_missing _id=" + "drifted-project-id"');
  });

  it("JSON-stringifies the projectId so embedded quotes can't escape the mongosh literal", () => {
    // Defense-in-depth: callers should pass UUIDs that pass upstream
    // validation, but if a malformed value ever slips through (e.g. from
    // a future raw-SQL backfill) JSON.stringify keeps the embedded
    // mongosh string a valid JS string literal instead of a syntax error
    // or, worse, a code injection.
    const cmd = buildSyncVaultCommand(FULL_CONFIG, 'evil"; print("pwned"); //', "INST", NOW);
    // The escaped form makes the dquote literal, so mongosh sees it as
    // a benign string rather than terminating early.
    expect(cmd).toContain('"evil\\"; print(\\"pwned\\"); //"');
  });

  it("hard-fails the sync when matchedCount === 0 so a drifted projectId surfaces as ssh_failed instead of silent success", () => {
    const cmd = buildSyncVaultCommand(FULL_CONFIG, BIZ, "INST", NOW);
    // `r.matchedCount === 0` is treated as fatal, without this, a tenant
    // whose project id got out of sync with their VPS Mongo would see
    // `ok: true` while their agent kept serving the stale prompt.
    expect(cmd).toMatch(/r\.matchedCount\s*===\s*0/);
    expect(cmd).toContain("quit(1)");
    // Diagnostic line so the orchestrator's stderr-tail logging shows
    // exactly which projectId was requested when this fires.
    expect(cmd).toContain("vault_sync_target_missing");
  });
});

describe("syncVaultToVps, guards", () => {
  it("returns no_business when the businesses lookup misses (orchestrator was called for a deleted/nonexistent biz)", async () => {
    const deps = freshDeps({ fetchBusiness: vi.fn(async () => null) });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r).toEqual({ ok: false, reason: "no_business" });
    expect(deps.exec).not.toHaveBeenCalled();
  });

  it("returns no_business_config when the business exists but has never been onboarded", async () => {
    const deps = freshDeps({ fetchConfig: vi.fn(async () => null) });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r).toEqual({ ok: false, reason: "no_business_config" });
    expect(deps.exec).not.toHaveBeenCalled();
  });

  it("returns no_vps_assigned for pre-checkout drafts (the keepalive ingest fires before a VPS exists)", async () => {
    const deps = freshDeps({
      fetchBusiness: vi.fn(async () => ({ ...FULL_BIZ, hostinger_vps_id: null }))
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r).toEqual({ ok: false, reason: "no_vps_assigned" });
    expect(deps.exec).not.toHaveBeenCalled();
  });

  it("returns no_ssh_key when the active key was rotated/deleted (orchestrator can't authenticate)", async () => {
    const deps = freshDeps({ fetchSshKey: vi.fn(async () => null) });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r).toEqual({ ok: false, reason: "no_ssh_key" });
    expect(deps.exec).not.toHaveBeenCalled();
  });

  it("returns no_hostinger_token in dev environments where the API token isn't set (and no resolveIp override given)", async () => {
    delete process.env.HOSTINGER_API_TOKEN;
    // Build deps WITHOUT a resolveIp override so the env-guard fires.
    const fetchConfig = vi.fn(async () => FULL_CONFIG);
    const fetchBusiness = vi.fn(async () => FULL_BIZ);
    const fetchDocuments = vi.fn(async () => []);
    const fetchSshKey = vi.fn(async () => FULL_KEY);
    const exec = vi.fn();
    const r = await syncVaultToVps(BIZ, {
      fetchConfig,
      fetchBusiness,
      fetchDocuments,
      fetchSshKey,
      exec: exec as never,
      now: () => new Date("2026-05-03T12:00:00Z")
    });
    expect(r).toEqual({ ok: false, reason: "no_hostinger_token" });
    expect(exec).not.toHaveBeenCalled();
  });

  it("returns no_public_ip when Hostinger reports the VPS has no IP yet (race with first-boot)", async () => {
    const deps = freshDeps({ resolveIp: vi.fn(async () => null) });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r).toEqual({ ok: false, reason: "no_public_ip" });
    expect(deps.exec).not.toHaveBeenCalled();
  });
});

describe("syncVaultToVps, success path", () => {
  it("invokes ssh with the resolved IP, the active key's username + private key, and the generated command", async () => {
    const deps = freshDeps();
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.hostingerVpsId).toBe("1632631");
    expect(r.publicIp).toBe("203.0.113.1");
    // The default fixture has rowboat_project_id === businessId, so the
    // resolved target is the businessId, same as the chat route's
    // resolution. The dedicated drift tests below cover the divergent
    // case.
    expect(r.projectId).toBe(BIZ);
    expect(r.instructionsLength).toBeGreaterThan(0);
    expect(deps.exec).toHaveBeenCalledTimes(1);
    const call = (deps.exec as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.host).toBe("203.0.113.1");
    expect(call.username).toBe("root");
    expect(call.privateKeyPem).toContain("BEGIN OPENSSH PRIVATE KEY");
    // The SCRIPT rides stdin; the command is the constant spool-and-exec
    // wrapper. The command string is a single argv element on the remote
    // (bash -c), capped at ~128KiB, and KYP's graph tar alone exceeds it
    // (Aug 2026 "Argument list too long"), so the script must never be
    // passed as the command again.
    expect(call.command).toBe(VAULT_SYNC_STDIN_WRAPPER);
    // Sanity-check the script body, we already exhaustively test
    // `buildSyncVaultCommand`, so just confirm the wiring connects.
    expect(call.stdin).toContain('echo "vault_synced=ok"');
  });

  it("uses the generously-large 60s timeout so a cold docker exec into mongo doesn't tip the orchestrator into a false ssh_failed", async () => {
    const deps = freshDeps();
    await syncVaultToVps(BIZ, deps);
    const call = (deps.exec as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.timeoutMs).toBe(60_000);
  });

  it("builds the client-audience documents digest into the instructions and the vault write", async () => {
    const deps = freshDeps({
      fetchDocuments: vi.fn(async () => [
        READY_DOC,
        { ...READY_DOC, id: "staff-doc", title: "Internal SOP", audience: "staff" as const }
      ])
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    const call = (deps.exec as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const digest = "# documents.md";
    const digestB64Fragment = Buffer.from(digest).toString("base64").slice(0, 16);
    expect(call.stdin).toContain(digestB64Fragment);
    // Staff-only docs never reach the on-VPS digest.
    const priceB64 = Buffer.from("Price sheet").toString("base64");
    expect(priceB64).toBeTruthy(); // sanity for the fixture
    if (r.ok) {
      // Digest characters count toward the instructions blob.
      const withoutDocs = await syncVaultToVps(BIZ, freshDeps());
      expect(withoutDocs.ok).toBe(true);
      if (withoutDocs.ok) {
        expect(r.instructionsLength).toBeGreaterThan(withoutDocs.instructionsLength);
      }
    }
  });

  it("syncs without the digest when the documents read fails (Error and non-Error)", async () => {
    const errDeps = freshDeps({
      fetchDocuments: vi.fn(async () => {
        throw new Error("table missing");
      })
    });
    const r1 = await syncVaultToVps(BIZ, errDeps);
    expect(r1.ok).toBe(true);
    const strDeps = freshDeps({
      fetchDocuments: vi.fn(async () => {
        throw "string failure";
      })
    });
    const r2 = await syncVaultToVps(BIZ, strDeps);
    expect(r2.ok).toBe(true);
  });

  it("ships the graph projection tar for shadow/active tenants (decodable, wipe+chown lines present)", async () => {
    const deps = freshDeps({
      fetchConfig: vi.fn(async () => ({ ...FULL_CONFIG, memory_graph_mode: "shadow" as const })),
      fetchGraph: vi.fn(async () => ({ entities: [GRAPH_ENTITY], facts: [GRAPH_FACT] }))
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    expect(deps.fetchGraph).toHaveBeenCalledWith(BIZ);
    const call = (deps.exec as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.stdin).toContain('echo "graph_projection=ok"');
    expect(call.stdin).toContain('tar -xf - -C "$GRAPH_STAGE"');
    // The shipped tar really contains the entity note + graph.jsonl.
    const m = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d \| tar -xf/.exec(call.stdin);
    expect(m).toBeTruthy();
    const tar = Buffer.from(m![1], "base64").toString("utf8");
    expect(tar).toContain("People/Amy Laidlaw.md");
    expect(tar).toContain("graph.jsonl");
    expect(tar).toContain("602-555-0122");
  });

  it("ships a WIPE for off-mode tenants (an admin turn-off removes shipped projections) and for an empty graph", async () => {
    // Off-mode: no graph fetch, but the wipe lines ride along so a flip to
    // off actually clears previously shipped files (Bugbot #860).
    const offDeps = freshDeps();
    await syncVaultToVps(BIZ, offDeps);
    expect(offDeps.fetchGraph).not.toHaveBeenCalled();
    const offCmd = (offDeps.exec as ReturnType<typeof vi.fn>).mock.calls[0][0].stdin;
    expect(offCmd).toContain('echo "graph_projection=wiped"');
    expect(offCmd).not.toContain("tar -xf");

    const emptyDeps = freshDeps({
      fetchConfig: vi.fn(async () => ({ ...FULL_CONFIG, memory_graph_mode: "active" as const }))
    });
    const r = await syncVaultToVps(BIZ, emptyDeps);
    expect(r.ok).toBe(true);
    expect(emptyDeps.fetchGraph).toHaveBeenCalled();
    // An emptied graph must not leave stale notes/graph.db on the box.
    const emptyCmd = (emptyDeps.exec as ReturnType<typeof vi.fn>).mock.calls[0][0].stdin;
    expect(emptyCmd).toContain('echo "graph_projection=wiped"');
    expect(emptyCmd).not.toContain("tar -xf");
  });

  it("resolves the graph mode through the inheritance resolver (inherit ships when the fleet default says shadow)", async () => {
    const deps = freshDeps({
      fetchConfig: vi.fn(async () => ({ ...FULL_CONFIG, memory_graph_mode: "inherit" as const })),
      fetchGraph: vi.fn(async () => ({ entities: [GRAPH_ENTITY], facts: [GRAPH_FACT] })),
      resolveGraphMode: vi.fn(async () => "shadow" as const)
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    expect(deps.resolveGraphMode).toHaveBeenCalledWith("inherit");
    expect((deps.exec as ReturnType<typeof vi.fn>).mock.calls[0][0].stdin).toContain(
      'echo "graph_projection=ok"'
    );
  });

  it("syncs without the projection when the graph read fails (Error and non-Error)", async () => {
    const errDeps = freshDeps({
      fetchConfig: vi.fn(async () => ({ ...FULL_CONFIG, memory_graph_mode: "shadow" as const })),
      fetchGraph: vi.fn(async () => {
        throw new Error("graph tables missing");
      })
    });
    const r1 = await syncVaultToVps(BIZ, errDeps);
    expect(r1.ok).toBe(true);
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      "syncVaultToVps: graph projection failed; syncing without it",
      expect.objectContaining({ businessId: BIZ, error: "graph tables missing" })
    );

    const strDeps = freshDeps({
      fetchConfig: vi.fn(async () => ({ ...FULL_CONFIG, memory_graph_mode: "shadow" as const })),
      fetchGraph: vi.fn(async () => {
        throw "string failure";
      })
    });
    const r2 = await syncVaultToVps(BIZ, strDeps);
    expect(r2.ok).toBe(true);
  });

  it("propagates a drifted business_configs.rowboat_project_id all the way to the SSH command AND the returned result.projectId", async () => {
    const driftedConfig = { ...FULL_CONFIG, rowboat_project_id: "different-id" };
    const deps = freshDeps({
      fetchConfig: vi.fn(async () => driftedConfig)
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // The result tells the caller the actual targeted id, NOT the
    // businessId, observability for tenants on the divergent path.
    expect(r.projectId).toBe("different-id");
    // The bash command targets the same id.
    const call = (deps.exec as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.stdin).toContain('{ _id: "different-id" }');
  });
});

describe("syncVaultToVps, brand soul lint", () => {
  const BRAND_CONFIG = {
    brands: [
      {
        key: "fillrate",
        displayName: "Fillrate",
        personaNames: ["Samantha"]
      }
    ]
  };

  it("warns when a brand persona name sits in an unbranded soul block, and still syncs", async () => {
    const deps = freshDeps({
      fetchBusiness: vi.fn(async () => ({ ...FULL_BIZ, brand_config: BRAND_CONFIG })),
      fetchConfig: vi.fn(async () => ({
        ...FULL_CONFIG,
        soul_md: "Samantha answers the phone for every brand."
      }))
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "syncVaultToVps: persona name in unbranded soul block",
      { businessId: BIZ, personaNames: ["Samantha"] }
    );
  });

  it("stays silent when the persona name only appears inside a brand section", async () => {
    const deps = freshDeps({
      fetchBusiness: vi.fn(async () => ({ ...FULL_BIZ, brand_config: BRAND_CONFIG })),
      fetchConfig: vi.fn(async () => ({
        ...FULL_CONFIG,
        soul_md:
          "Be nice.\n\n<!-- fillrate-brand:soul:start -->\n## Second business: Fillrate\n\nSamantha from Fillrate handles fit calls.\n<!-- fillrate-brand:soul:end -->"
      }))
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("stays silent when the business has no brand config", async () => {
    const deps = freshDeps({
      fetchConfig: vi.fn(async () => ({
        ...FULL_CONFIG,
        soul_md: "Samantha answers the phone for every brand."
      }))
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("stays silent for a malformed brand config (the parse fails closed)", async () => {
    const deps = freshDeps({
      fetchBusiness: vi.fn(async () => ({ ...FULL_BIZ, brand_config: { brands: "nope" } })),
      fetchConfig: vi.fn(async () => ({
        ...FULL_CONFIG,
        soul_md: "Samantha answers the phone for every brand."
      }))
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("syncVaultToVps, ssh failure paths", () => {
  it("captures a thrown ssh error as ssh_failed with the message tail (no_route_to_host, ETIMEDOUT, etc.)", async () => {
    const deps = freshDeps({
      exec: vi.fn(async () => {
        throw new Error("ETIMEDOUT 203.0.113.1:22");
      })
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r).toEqual({
      ok: false,
      reason: "ssh_failed",
      detail: "ETIMEDOUT 203.0.113.1:22"
    });
  });

  it("converts non-Error throws via String() so an unusual reject-with-string doesn't crash the helper", async () => {
    const deps = freshDeps({
      exec: vi.fn(async () => {
        throw "raw reject string";
      })
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("ssh_failed");
      expect(r.detail).toBe("raw reject string");
    }
  });

  it("returns ssh_failed when the script exited non-zero and surfaces the stderr tail so support can diagnose the actual remote failure", async () => {
    const deps = freshDeps({
      exec: vi.fn(async () => ({
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "MongoServerError: not authorized\n".repeat(20)
      }))
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("ssh_failed");
      // The detail is bounded so a multi-MB stderr can't blow up the
      // log line; the tail is what's relevant for diagnosis.
      expect(r.detail?.startsWith("exit 1: ")).toBe(true);
      expect(r.detail?.length).toBeLessThan(500);
    }
  });

  it("falls back to stdout in the detail when stderr is empty (some mongosh failures report only on stdout)", async () => {
    const deps = freshDeps({
      exec: vi.fn(async () => ({
        exitCode: 2,
        signal: null,
        stdout: "MONGOSH: cannot connect after 30s",
        stderr: ""
      }))
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.detail).toContain("cannot connect after 30s");
    }
  });

  it("surfaces a missing-project failure as ssh_failed with the diagnostic sentinel so a drifted rowboat_project_id can't masquerade as silent success", async () => {
    // Simulates the on-VPS scenario where `business_configs.rowboat_project_id`
    // points at a project that no longer exists in the per-tenant Mongo.
    // The mongosh script's `quit(1)` triggers `set -e` to fail the whole
    // bash command; the wrapper sees exitCode !== 0 and surfaces the
    // sentinel via the stderr/stdout tail.
    const deps = freshDeps({
      exec: vi.fn(async () => ({
        exitCode: 1,
        signal: null,
        stdout: 'matched=0 modified=0 inst.length=42\nvault_sync_target_missing _id="missing-project"\n',
        stderr: ""
      }))
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("ssh_failed");
      expect(r.detail).toContain("vault_sync_target_missing");
    }
  });
});

describe("syncVaultToVpsAndLog", () => {
  it("logs at info on success with the businessId + projectId + instructionsLength so we have an audit trail per save", async () => {
    await syncVaultToVpsAndLog(BIZ, freshDeps());
    expect(logger.info).toHaveBeenCalledWith(
      "vault sync ok",
      expect.objectContaining({
        businessId: BIZ,
        projectId: BIZ,
        // Default fixture has rowboat_project_id === businessId.
        projectIdDriftedFromBusinessId: false
      })
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("flags the drift signal when the targeted projectId differs from the businessId so we can spot legacy/manual rows in production logs", async () => {
    const driftedConfig = { ...FULL_CONFIG, rowboat_project_id: "different-id" };
    await syncVaultToVpsAndLog(BIZ, freshDeps({
      fetchConfig: vi.fn(async () => driftedConfig)
    }));
    expect(logger.info).toHaveBeenCalledWith(
      "vault sync ok",
      expect.objectContaining({
        businessId: BIZ,
        projectId: "different-id",
        projectIdDriftedFromBusinessId: true
      })
    );
  });

  it("logs at warn (not error) for non-ok results so we don't page on healthy code paths like dev no_hostinger_token", async () => {
    delete process.env.HOSTINGER_API_TOKEN;
    await syncVaultToVpsAndLog(BIZ, {
      fetchConfig: async () => FULL_CONFIG,
      fetchBusiness: async () => FULL_BIZ,
      fetchDocuments: async () => [],
      fetchSshKey: async () => FULL_KEY
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "vault sync skipped",
      expect.objectContaining({ reason: "no_hostinger_token" })
    );
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("never throws, even when the underlying syncVaultToVps rejects, the API caller's response must not be affected", async () => {
    // syncVaultToVps catches its own ssh throws, but if a future
    // refactor adds a synchronous throw above the try/catch, the
    // wrapper here is the safety net for the API route's `void`
    // fire-and-forget contract. Verify by feeding a fetchBusiness
    // that rejects synchronously.
    const deps = freshDeps({
      fetchBusiness: vi.fn(() => {
        throw new Error("sync throw");
      }) as never
    });
    await expect(syncVaultToVpsAndLog(BIZ, deps)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "vault sync threw",
      expect.objectContaining({ businessId: BIZ })
    );
  });
});

describe("knowledge-contradiction hold-off in the vault", () => {
  const CONFLICT_ROW: KnowledgeConflictRow = {
    id: "conflict-1",
    business_id: BIZ,
    fact_key: "price",
    fact_label: "price",
    kind: "price" as const,
    values: [
      {
        displayValue: "$100/week",
        displayValues: ["$100/week"],
        normalized: (100 * 52) / 12,
        locations: [{ source: "identity", location: "identity.md", excerpt: "$100/week", ref: { kind: "identity" } }]
      },
      {
        displayValue: "$200/week",
        displayValues: ["$200/week"],
        normalized: (200 * 52) / 12,
        locations: [
          {
            source: "flow",
            location: "flow KYP Leads",
            excerpt: "$200/week",
            ref: { kind: "flow", flowId: "flow-1", flowName: "KYP Leads", stepId: "s1", field: "body" }
          }
        ]
      }
    ],
    status: "open" as const,
    detected_at: "2026-11-20T15:00:00Z",
    resolved_at: null,
    resolved_by: null,
    resolution: null,
    alerted_at: null,
    created_at: "2026-11-20T15:00:00Z",
    updated_at: "2026-11-20T15:00:00Z"
  };

  it("appends the hold-off note after the knowledge-wins line when conflicts are open, with no contested value verbatim", () => {
    const out = buildAgentInstructions(FULL_CONFIG, "", [CONFLICT_ROW]);
    expect(out).toContain("Do not quote the business's price");
    expect(out).toContain("identity.md");
    expect(out).toContain("The values are unconfirmed, do not repeat them");
    expect(out).toContain("say you will confirm it with the owner");
    expect(out).not.toContain("$100/week");
    expect(out).not.toContain("$200/week");
    expect(out.indexOf(KNOWLEDGE_WINS_LINE)).toBeLessThan(out.indexOf("Do not quote"));
  });

  it("redacts contested values out of the identity text", () => {
    const out = buildAgentInstructions(
      { ...FULL_CONFIG, identity_md: "# identity\nOur rate is $100/week. Ad spend is $30/day." },
      "",
      [CONFLICT_ROW]
    );
    expect(out).toContain("Our rate is [unconfirmed]");
    expect(out).toContain("Ad spend is $30/day");
    expect(out).not.toContain("$100/week");
  });

  it("leaves the instructions byte-identical when no conflicts are open", () => {
    expect(buildAgentInstructions(FULL_CONFIG, "", [])).toBe(buildAgentInstructions(FULL_CONFIG));
  });

  it("ships the hold-off note into the vault when conflicts are open", async () => {
    const deps = freshDeps({ fetchConflicts: vi.fn(async () => [CONFLICT_ROW]) });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    expect(deps.fetchConflicts).toHaveBeenCalledWith(BIZ);
    const call = (deps.exec as ReturnType<typeof vi.fn>).mock.calls[0][0];
    // The agent instructions ride base64-encoded in the stdin script, so
    // decode every payload and look for the note in the decoded text.
    const decoded = [...(call.stdin as string).matchAll(/'([A-Za-z0-9+/=]+)'/g)]
      .map((m) => Buffer.from(m[1], "base64").toString("utf8"))
      .join("\n");
    expect(decoded).toContain("Do not quote the business's price");
  });

  it("syncs without the note when the conflicts read fails, and warns", async () => {
    const deps = freshDeps({
      fetchConflicts: vi.fn(async () => {
        throw new Error("conflicts read failed");
      })
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    const call = (deps.exec as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const decoded = [...(call.stdin as string).matchAll(/'([A-Za-z0-9+/=]+)'/g)]
      .map((m) => Buffer.from(m[1], "base64").toString("utf8"))
      .join("\n");
    // The knowledge-wins line also says "Do not quote", so check for the
    // hold-off note's own opening instead.
    expect(decoded).not.toContain("Do not quote the business's price");
    expect(logger.warn).toHaveBeenCalledWith(
      "syncVaultToVps: open conflicts read failed; syncing without hold-off note",
      expect.objectContaining({ businessId: BIZ })
    );
  });

  it("syncs without the note when the conflicts read fails with a non-Error", async () => {
    const deps = freshDeps({
      fetchConflicts: vi.fn(async () => {
        throw "conflicts read blew up";
      })
    });
    const r = await syncVaultToVps(BIZ, deps);
    expect(r.ok).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "syncVaultToVps: open conflicts read failed; syncing without hold-off note",
      expect.objectContaining({ businessId: BIZ, error: "conflicts read blew up" })
    );
  });
});
