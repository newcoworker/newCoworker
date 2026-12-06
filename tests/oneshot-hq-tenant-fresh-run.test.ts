import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getBusinessConfig, patchBusinessConfig, upsertBusinessConfig } from "@/lib/db/configs";
import { recordOneshotApplied } from "../scripts/oneshot/_ledger";
import {
  HQ_BUSINESS_ID,
  HQ_DEMO_MEMORY_APPENDIX,
  HQ_IDENTITY_MD,
  runOnboardHqTenant,
  type OnboardHqTenantDeps
} from "../scripts/oneshot/onboard-hq-tenant";
import type { orchestrateProvisioning } from "@/lib/provisioning/orchestrate";
import type { BusinessTelnyxSettingsRow } from "@/lib/db/telnyx-routes";
import type { VaultSyncResult } from "@/lib/vps/sync-vault";

/**
 * The fresh-tenant ordering bug, replayed against a fake config store.
 *
 * On a fresh tenant there is no business_configs row. The old script seeded
 * HQ's identity BEFORE provisioning, and patchBusinessConfig creates the
 * row with empty soul, memory and website text when none exists. Setup
 * then writes `existingConfig?.soul_md ?? loadSoulTemplate(...)`, and an
 * empty string wins over the default, so soul and memory stayed blank.
 *
 * This test runs the real apply flow with the real config helpers
 * (patchBusinessConfig, upsertBusinessConfig, getBusinessConfig) against
 * an in-memory store, and a fake provisioning step that mirrors the
 * setup upsert in src/lib/provisioning/orchestrate.ts (the `??` write).
 * It asserts the setup defaults survive the run. With the identity seed
 * before setup it fails: soul_md comes back "".
 */

const SETUP_SOUL =
  "# soul.md\nYou are a professional AI coworker.\n\n## Compliance\nFollow the legal and ethical guardrails that apply to your industry at all times.";
const SETUP_IDENTITY = "# identity.md\nBusiness Name: {{business_name}}";
const SETUP_MEMORY = "# memory.md\nLossless memory DAG initialized.";

type FakeRow = Record<string, unknown>;

type FakeDb = {
  from: (table: string) => unknown;
  configs: Map<string, FakeRow>;
  ledger: FakeRow[];
  calls: Array<{ table: string; op: string; payload?: FakeRow }>;
};

/**
 * Minimal in-memory Supabase stand-in, just the chains the real config
 * helpers and the script use: upsert/update/select/insert with eq and
 * single. Anything else resolves to a bare `{ error: null }`.
 */
function createFakeDb(): FakeDb {
  const configs = new Map<string, FakeRow>();
  const ledger: FakeRow[] = [];
  const calls: FakeDb["calls"] = [];

  const from = (table: string) => {
    const state: {
      op?: "upsert" | "update" | "insert";
      payload?: FakeRow;
      ignoreDuplicates?: boolean;
      eqVal?: unknown;
      single?: boolean;
    } = {};
    const builder: Record<string, unknown> = {
      select: () => builder,
      upsert: (row: FakeRow, opts?: { ignoreDuplicates?: boolean }) => {
        state.op = "upsert";
        state.payload = row;
        state.ignoreDuplicates = opts?.ignoreDuplicates;
        return builder;
      },
      update: (payload: FakeRow) => {
        state.op = "update";
        state.payload = payload;
        return builder;
      },
      insert: (row: FakeRow) => {
        state.op = "insert";
        state.payload = row;
        return builder;
      },
      eq: (_col: string, val: unknown) => {
        state.eqVal = val;
        return builder;
      },
      single: () => {
        state.single = true;
        return builder;
      },
      maybeSingle: () => {
        state.single = true;
        return builder;
      },
      then: (resolve: (value: unknown) => void, reject: (err: unknown) => void) => {
        try {
          resolve(execute());
        } catch (err) {
          reject(err);
        }
      }
    };
    function execute(): unknown {
      calls.push({ table, op: state.op ?? "select", payload: state.payload });
      if (table === "business_configs") {
        if (state.op === "upsert") {
          const key = String(state.payload?.business_id ?? "");
          const existing = configs.get(key);
          if (!(existing && state.ignoreDuplicates)) {
            configs.set(key, { ...(existing ?? {}), ...state.payload });
          }
          const row = configs.get(key) ?? null;
          return state.single ? { data: row, error: null } : { error: null };
        }
        if (state.op === "update") {
          const key = String(state.eqVal ?? "");
          const existing = configs.get(key);
          if (existing) configs.set(key, { ...existing, ...state.payload });
          return { error: null };
        }
        const key = String(state.eqVal ?? "");
        const row = configs.get(key) ?? null;
        return row
          ? { data: row, error: null }
          : { data: null, error: { message: "No rows found" } };
      }
      if (state.op === "insert" && table === "applied_oneshots") {
        ledger.push({ ...(state.payload ?? {}) });
        return { error: null };
      }
      return { error: null };
    }
    return builder;
  };
  return { from, configs, ledger, calls };
}

function flowTestTelnyx(): BusinessTelnyxSettingsRow {
  return {
    business_id: "f1047e50-0000-4000-8000-000000000001",
    telnyx_messaging_profile_id: "profile-1",
    telnyx_sms_from_e164: "+16023131823",
    telnyx_connection_id: "connection-1",
    telnyx_outbound_voice_profile_id: null,
    voice_outbound_dial_headroom: null,
    bridge_media_wss_origin: null,
    bridge_media_path: "/",
    bridge_last_heartbeat_at: null,
    bridge_last_error_at: null,
    bridge_error_message: null,
    telnyx_tcr_brand_id: "brand-1",
    telnyx_tcr_campaign_id: "campaign-1",
    telnyx_messaging_campaign_id: "msg-campaign-1",
    telnyx_messaging_campaign_status: "registered",
    telnyx_messaging_campaign_last_error: null,
    telnyx_messaging_campaign_attached_at: "2026-07-16T00:00:00Z",
    telnyx_messaging_campaign_last_attempt_at: null,
    forward_to_e164: null,
    transfer_enabled: false,
    sms_fallback_enabled: false,
    translator_mode_enabled: false,
    voice_name: null,
    bridge_stale_alert_muted: false,
    staff_sms_assistant_reply_enabled: false,
    staff_sms_forward_to_owner_enabled: false,
    updated_at: "2026-07-16T00:00:00Z"
  };
}

/** Fake provisioning: the setup config upsert, nothing else. */
function fakeProvisioning(fakeDb: FakeDb) {
  return async () => {
    const db = fakeDb as unknown as SupabaseClient;
    const existing = await getBusinessConfig(HQ_BUSINESS_ID, db);
    await upsertBusinessConfig(
      {
        business_id: HQ_BUSINESS_ID,
        soul_md: existing?.soul_md ?? SETUP_SOUL,
        identity_md: existing?.identity_md ?? SETUP_IDENTITY,
        memory_md: existing?.memory_md ?? SETUP_MEMORY,
        website_md: existing?.website_md ?? ""
      },
      db
    );
    return { businessId: HQ_BUSINESS_ID } as unknown as Awaited<
      ReturnType<typeof orchestrateProvisioning>
    >;
  };
}

describe("runOnboardHqTenant: fresh run with no config row", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function buildDeps(fakeDb: FakeDb, over: Partial<OnboardHqTenantDeps> = {}) {
    return {
      db: fakeDb as unknown as SupabaseClient,
      existingBusiness: null,
      existingSub: null,
      existingHqConfig: null,
      flowTestTelnyx: flowTestTelnyx(),
      createBusiness: vi.fn(async () => ({})),
      createSubscription: vi.fn(async () => ({})),
      getBusinessConfig,
      patchBusinessConfig,
      upsertBusinessTelnyxSettings: vi.fn(async () => ({})),
      upsertTelnyxVoiceRoute: vi.fn(async () => ({})),
      orchestrateProvisioning: fakeProvisioning(fakeDb),
      syncVaultToVps: vi.fn(async () => ({ ok: true })),
      recordOneshotApplied,
      scriptPath: "onboard-hq-tenant.ts",
      ...over
    } as unknown as OnboardHqTenantDeps;
  }

  it("saves the setup soul and memory defaults instead of blank strings", async () => {
    const fakeDb = createFakeDb();
    const deps = buildDeps(fakeDb);
    await runOnboardHqTenant(deps);

    const row = fakeDb.configs.get(HQ_BUSINESS_ID);
    expect(row?.soul_md).toBe(SETUP_SOUL);
    expect(row?.memory_md).toContain(SETUP_MEMORY);
    expect(row?.identity_md).toBe(HQ_IDENTITY_MD);
    expect(row?.website_md).toBe("");
  });

  it("seeds HQ identity and appends the demo appendix to the setup memory", async () => {
    const fakeDb = createFakeDb();
    await runOnboardHqTenant(buildDeps(fakeDb));

    const row = fakeDb.configs.get(HQ_BUSINESS_ID);
    expect(row?.identity_md).toBe(HQ_IDENTITY_MD);
    expect(row?.memory_md).toBe(`${SETUP_MEMORY}\n${HQ_DEMO_MEMORY_APPENDIX}`);
  });

  it("creates the business and subscription, moves the DID, and records the ledger", async () => {
    const fakeDb = createFakeDb();
    const deps = buildDeps(fakeDb);
    await runOnboardHqTenant(deps);

    expect(deps.createBusiness).toHaveBeenCalledOnce();
    expect(deps.createSubscription).toHaveBeenCalledOnce();
    expect(deps.upsertBusinessTelnyxSettings).toHaveBeenCalledTimes(2);
    expect(deps.upsertTelnyxVoiceRoute).toHaveBeenCalledOnce();
    expect(fakeDb.ledger).toHaveLength(1);
    expect(fakeDb.ledger[0].business_id).toBe(HQ_BUSINESS_ID);
    expect(fakeDb.calls.some((c) => c.table === "vps_inventory" && c.op === "update")).toBe(true);
  });

  it("leaves an existing config alone on a re-run", async () => {
    const fakeDb = createFakeDb();
    const existing = {
      business_id: HQ_BUSINESS_ID,
      soul_md: SETUP_SOUL,
      identity_md: HQ_IDENTITY_MD,
      memory_md: `${SETUP_MEMORY}\n${HQ_DEMO_MEMORY_APPENDIX}`,
      website_md: "",
      updated_at: "2026-07-16T00:00:00Z"
    };
    fakeDb.configs.set(HQ_BUSINESS_ID, existing);
    const deps = buildDeps(fakeDb, {
      existingBusiness: { id: HQ_BUSINESS_ID } as never,
      existingSub: { status: "active" } as never,
      existingHqConfig: existing as never
    });
    await runOnboardHqTenant(deps);

    expect(deps.createBusiness).not.toHaveBeenCalled();
    expect(deps.createSubscription).not.toHaveBeenCalled();
    const row = fakeDb.configs.get(HQ_BUSINESS_ID);
    expect(row?.soul_md).toBe(SETUP_SOUL);
    expect(row?.identity_md).toBe(HQ_IDENTITY_MD);
    expect(row?.memory_md).toBe(`${SETUP_MEMORY}\n${HQ_DEMO_MEMORY_APPENDIX}`);
  });

  it("replaces the template identity on a retry after provisioning", async () => {
    // Bugbot PRRT_kwDOOKLE_c66XAn5: an interrupted first run leaves the
    // generic template identity provisioning wrote in step 6. On retry the
    // pre-apply snapshot sees that truthy template identity and step 7
    // skips the HQ seed, so HQ keeps the template forever. The retry must
    // treat the template as missing and write HQ_IDENTITY_MD.
    const fakeDb = createFakeDb();
    const existing = {
      business_id: HQ_BUSINESS_ID,
      soul_md: SETUP_SOUL,
      identity_md: SETUP_IDENTITY,
      memory_md: SETUP_MEMORY,
      website_md: "",
      updated_at: "2026-07-16T00:00:00Z"
    };
    fakeDb.configs.set(HQ_BUSINESS_ID, existing);
    const deps = buildDeps(fakeDb, {
      existingBusiness: { id: HQ_BUSINESS_ID } as never,
      existingSub: { status: "active" } as never,
      existingHqConfig: existing as never
    });
    await runOnboardHqTenant(deps);

    const row = fakeDb.configs.get(HQ_BUSINESS_ID);
    expect(row?.identity_md).toBe(HQ_IDENTITY_MD);
    expect(row?.soul_md).toBe(SETUP_SOUL);
    expect(row?.memory_md).toBe(`${SETUP_MEMORY}\n${HQ_DEMO_MEMORY_APPENDIX}`);
  });

  it("refuses to run when the flow-test Telnyx wiring is incomplete", async () => {
    const fakeDb = createFakeDb();
    await expect(
      runOnboardHqTenant(buildDeps(fakeDb, { flowTestTelnyx: null }))
    ).rejects.toThrow("flow-test Telnyx settings incomplete");
  });

  it("pushes the vault to the VPS after step 7, once, with the HQ business id", async () => {
    // Lupe PRRT_kwDOOKLE_c66wgp3: the identity seed and demo appendix run
    // in step 7, after orchestrateProvisioning deployed, so without a
    // sync the live HQ demo line keeps the generic template identity and
    // a memory without the demo appendix until some unrelated
    // vault-touching save happens.
    const fakeDb = createFakeDb();
    const deps = buildDeps(fakeDb);
    await runOnboardHqTenant(deps);

    expect(deps.syncVaultToVps).toHaveBeenCalledTimes(1);
    expect(deps.syncVaultToVps).toHaveBeenCalledWith(HQ_BUSINESS_ID);
    expect(fakeDb.ledger).toHaveLength(1);
  });

  it("fails loudly when the vault sync fails, and records no ledger row", async () => {
    // Like apply-kyp-intake: a failed box re-seed is INCOMPLETE, not
    // applied. The ledger must not mark the onboarding done when the
    // live line never got the HQ identity and demo appendix.
    const fakeDb = createFakeDb();
    const deps = buildDeps(fakeDb, {
      syncVaultToVps: vi.fn(
        async (): Promise<VaultSyncResult> => ({ ok: false, reason: "no_ssh_key" })
      )
    });
    await expect(runOnboardHqTenant(deps)).rejects.toThrow(/vault sync/i);
    expect(fakeDb.ledger).toHaveLength(0);
  });
});
